import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AnalyzeInput, AnalyzeResult } from "../shared/analyze";
import { inferFields, type InferResult } from "../shared/infer";
import { renderTemplate, WorkflowError } from "../shared/workflows";
import { paseoHome } from "./store";
import { DEFAULT_WORKFLOW_CONFIG } from "./workflows";
import { loadLaunchOptions } from "./launch";

import { t } from "../shared/text";

type Paseo = PluginHandlerContext["paseo"];
type ListProjects = NonNullable<Parameters<typeof loadLaunchOptions>[2]>;

const TIMEOUT_MS = 20_000;
// A short note can still name a bug or a goal; one word cannot. Below this the local guess is the whole answer.
const MIN_BODY_LENGTH = 8;
const MAX_TITLE = 60;
const MAX_ERROR_CHARS = 400;

const workTypes = ["requirement", "bug", "chore"] as const;
const priorities = ["normal", "high"] as const;

/** What the helper agent must answer; the daemon passes it to providers that support structured output. */
const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    title: { type: "string" },
    workType: { type: "string", enum: [...workTypes] },
    priority: { type: "string", enum: [...priorities] },
    poolName: { type: ["string", "null"] },
  },
  required: ["title", "workType", "priority", "poolName"],
  additionalProperties: false,
};

/** Tolerant of a fenced answer; everything else is a failure and falls back to local inference. */
const aiSuggestionSchema = z.object({
  title: z.string().optional(),
  workType: z.enum(workTypes),
  priority: z.enum(priorities),
  poolName: z.string().nullable().optional(),
});

export interface AnalyzeAgentRequest {
  cwd: string;
  background: true;
  autoArchive: true;
  config: { provider: string; modeId?: string; thinkingOptionId?: string };
  outputSchema: Record<string, unknown>;
  prompt: string;
}

export interface AnalyzeAgentHandle {
  waitForFinish(timeoutMs?: number): Promise<{ status?: string; lastMessage?: string | null; error?: string | null }>;
}

export interface AnalyzeDeps {
  /** Where the background agent runs. */
  cwd: string;
  createAgent(request: AnalyzeAgentRequest): Promise<AnalyzeAgentHandle | null>;
  /** Called before the agent is created (the real adapter makes `cwd`). */
  prepare?(): Promise<void>;
  /** The configured `templates.analyze` text; defaults to the shipped template. */
  template?: string;
  /** Overall budget for creating the helper agent and waiting for its answer; defaults to TIMEOUT_MS. */
  timeoutMs?: number;
}

function promptFor(input: AnalyzeInput, template: string): string {
  const body = input.body.trim() || input.title?.trim() || "-";
  const pools = input.pools.map(pool => pool.name).join("、") || "-";
  const current = input.title?.trim() ? t("analyze.current", { title: input.title.trim() }) : t("analyze.none");
  try {
    return renderTemplate(template, { pools, current, heading: t("analyze.heading"), body, title: input.title ?? "" });
  } catch (error) {
    if (error instanceof WorkflowError) throw new Error(error.message);
    throw error;
  }
}

function parseMessage(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    throw new Error(t("analyze.invalidJson"));
  }
}

/** A helper agent that never starts must not hold the dialog open; the caller falls back to local inference. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(t("analyze.timeout"))), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function uniqueName<T extends { id: string; name: string }>(entries: readonly T[], name: string | null | undefined): T | null {
  const wanted = name?.trim();
  if (!wanted) return null;
  const hits = entries.filter(entry => entry.name.trim() === wanted);
  return hits.length === 1 ? hits[0]! : null;
}

/** Local first; a helper agent may improve it, but any failure still answers the local guess. */
export async function analyzeWithDeps(input: AnalyzeInput, deps: AnalyzeDeps): Promise<AnalyzeResult> {
  const local = inferFields(input);
  // A title can stand in for an empty body: it is what the person wrote and what the card is called.
  const content = input.body.trim() || input.title?.trim() || "";
  if (!input.agent || content.length < MIN_BODY_LENGTH) return { suggestion: local, source: "local" };
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;

  try {
    await deps.prepare?.();
    const handle = await withTimeout(deps.createAgent({
      cwd: deps.cwd,
      background: true,
      autoArchive: true,
      config: {
        provider: `${input.agent.provider}/${input.agent.model}`,
        ...(input.agent.modeId ? { modeId: input.agent.modeId } : {}),
        ...(input.agent.thinkingOptionId ? { thinkingOptionId: input.agent.thinkingOptionId } : {}),
      },
      outputSchema: OUTPUT_SCHEMA,
      prompt: promptFor(input, deps.template ?? DEFAULT_WORKFLOW_CONFIG.templates.analyze),
    }), timeoutMs);
    // No usable agent: the local answer is already complete.
    if (!handle) return { suggestion: local, source: "local" };

    const outcome = await handle.waitForFinish(timeoutMs);
    if (outcome.status === "timeout") throw new Error(t("analyze.timeout"));
    if (outcome.status === "error" || outcome.status === "permission") throw new Error(outcome.error || t("analyze.failed"));
    if (!outcome.lastMessage) throw new Error(t("analyze.empty"));

    const parsed = aiSuggestionSchema.parse(parseMessage(outcome.lastMessage));
    // A defect the text states outright stays a defect: the model may refine fields, but it never downgrades one.
    const workType = local.workType === "bug" ? "bug" : parsed.workType;
    const pool = uniqueName(input.pools, parsed.poolName);
    const suggestion: InferResult = {
      title: Array.from((parsed.title ?? "").trim()).slice(0, MAX_TITLE).join("").trim() || local.title,
      workType,
      priority: parsed.priority,
      tags: [],
      poolId: pool?.id ?? null,
    };
    return { suggestion, source: "ai" };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    const chars = Array.from(text);
    return { suggestion: local, source: "local", error: chars.length <= MAX_ERROR_CHARS ? text : `${chars.slice(0, MAX_ERROR_CHARS - 1).join("")}…` };
  }
}

/** Paseo adapter: only this layer waits for the daemon and owns the helper agent's directory. */
export class AnalyzeService {
  private readonly cwd: string;

  constructor(
    private readonly paseo: Paseo,
    cwd = join(paseoHome(), "plugin-data", "project-notes", "analyze"),
    private readonly resolveAgent?: () => Promise<AnalyzeInput["agent"]>,
    private readonly resolveTemplate?: () => Promise<string>,
  ) {
    this.cwd = cwd;
  }

  async analyze(input: AnalyzeInput, timeoutMs?: number): Promise<AnalyzeResult> {
    // An explicit preset wins; otherwise the caller's project picks the first ready Agent profile.
    const agent = input.agent ?? await this.resolveAgent?.().catch(() => null);
    const template = await this.resolveTemplate?.().catch(() => undefined) ?? DEFAULT_WORKFLOW_CONFIG.templates.analyze;
    return analyzeWithDeps({ ...input, ...(agent ? { agent } : {}) }, {
      cwd: this.cwd,
      template,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      prepare: async () => { await mkdir(this.cwd, { recursive: true }); },
      createAgent: request => this.paseo.agents.create(request),
    });
  }
}

/** The first ready Agent profile of the note's project; a launch dialog's own pick never reaches the background job. */
export async function resolveAnalysisAgent(paseo: Paseo, listProjects: ListProjects, projectId: string) {
  let options = await loadLaunchOptions(paseo, projectId, listProjects);
  // 随手记 has no folder of its own; its analysis still runs in the plugin's own directory, so any project's
  // provider catalogue can choose the agent.
  if (!options.project) {
    const fallback = (await listProjects()).find(project => project.projectRootPath.trim());
    if (!fallback) return undefined;
    options = await loadLaunchOptions(paseo, fallback.projectId, listProjects);
  }
  const preset = options.agents.find(agent => options.providers.some(provider => provider.id === agent.provider && provider.status === "ready" && provider.models.length > 0));
  if (!preset) return undefined;
  const provider = options.providers.find(value => value.id === preset.provider)!;
  const model = preset.model ?? provider.models.find(value => value.isDefault)?.id ?? provider.models[0]?.id;
  if (!model) return undefined;
  return { provider: preset.provider, model, ...(preset.modeId ?? provider.defaultModeId ? { modeId: preset.modeId ?? provider.defaultModeId ?? undefined } : {}), ...(preset.thinkingOptionId ? { thinkingOptionId: preset.thinkingOptionId } : {}) };
}
