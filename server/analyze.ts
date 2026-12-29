import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AnalyzeInput, AnalyzeResult } from "../shared/analyze";
import { inferFields, type InferResult } from "../shared/infer";
import { renderTemplate, WorkflowError } from "../shared/workflows";
import { paseoHome, pluginDataRoot } from "./store";
import { DEFAULT_WORKFLOW_CONFIG } from "./workflows";
import { loadLaunchOptions } from "./launch";
import { budget, providerCatalog } from "./launch-presets";

import { withTimeout } from "./timeout";
import { t } from "../shared/text";
import {
  cleanupBackgroundAgent,
  type AnalyzeAgentHandle,
  type AnalyzeAgentRequest,
} from "./agent-cleanup";

export { cleanupBackgroundAgent, type AnalyzeAgentHandle, type AnalyzeAgentRequest };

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

  let handle: AnalyzeAgentHandle | null = null;
  let createTimedOut = false;
  let cleanedUp = false;
  const cleanupOnce = async () => {
    if (cleanedUp || !handle) return;
    cleanedUp = true;
    await withTimeout(cleanupBackgroundAgent(handle), 1_000).catch(() => undefined);
  };
  try {
    await deps.prepare?.();
    // A helper agent that never starts must not hold the dialog open; if it resolves late, clean it up immediately.
    const createPromise = deps.createAgent({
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
    });
    void createPromise.then(lateHandle => {
      if (createTimedOut && lateHandle) void cleanupBackgroundAgent(lateHandle);
    }).catch(() => undefined);

    try {
      handle = await withTimeout(createPromise, timeoutMs, t("analyze.timeout"));
    } catch (error) {
      createTimedOut = true;
      throw error;
    }
    // No usable agent: the local answer is already complete.
    if (!handle) return { suggestion: local, source: "local" };

    const outcome = await handle.waitForFinish(timeoutMs);
    if (outcome.status === "timeout") {
      await cleanupOnce();
      throw new Error(t("analyze.timeout"));
    }
    if (outcome.status === "error" || outcome.status === "permission") {
      if (outcome.status === "permission") await cleanupOnce();
      throw new Error(outcome.error || t("analyze.failed"));
    }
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
    await cleanupOnce();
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
    cwd = join(pluginDataRoot(), "analyze"),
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

interface MetadataGenerationProviderEntry {
  provider: string;
  model?: string;
  thinkingOptionId?: string;
}

function extractMetadataGenerationProviders(raw: unknown): MetadataGenerationProviderEntry[] {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as {
    daemon?: { metadataGeneration?: { providers?: unknown } };
    metadataGeneration?: { providers?: unknown };
  };
  const list = obj.daemon?.metadataGeneration?.providers ?? obj.metadataGeneration?.providers;
  if (!Array.isArray(list)) return [];
  const out: MetadataGenerationProviderEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const entry = item as { provider?: unknown; model?: unknown; thinkingOptionId?: unknown };
    if (typeof entry.provider !== "string" || !entry.provider.trim()) continue;
    out.push({
      provider: entry.provider.trim(),
      ...(typeof entry.model === "string" && entry.model.trim() ? { model: entry.model.trim() } : {}),
      ...(typeof entry.thinkingOptionId === "string" && entry.thinkingOptionId.trim()
        ? { thinkingOptionId: entry.thinkingOptionId.trim() }
        : {}),
    });
  }
  return out;
}

async function readMetadataGenerationProviders(paseo: Paseo): Promise<MetadataGenerationProviderEntry[]> {
  const api = paseo as unknown as {
    config?: { get?: () => Promise<{ config?: unknown }> };
    daemon?: { config?: unknown; getConfig?: () => Promise<unknown> };
  };
  try {
    if (typeof api.config?.get === "function") {
      const res = await api.config.get();
      const fromConfig = extractMetadataGenerationProviders(res?.config ?? res);
      if (fromConfig.length > 0) return fromConfig;
    }
  } catch { /* fallback below */ }
  try {
    if (api.daemon) {
      const daemonCfg = typeof api.daemon.getConfig === "function" ? await api.daemon.getConfig() : api.daemon.config;
      const fromDaemon = extractMetadataGenerationProviders(daemonCfg);
      if (fromDaemon.length > 0) return fromDaemon;
    }
  } catch { /* fallback below */ }
  try {
    const disk: unknown = JSON.parse(await readFile(join(paseoHome(), "config.json"), "utf8"));
    return extractMetadataGenerationProviders(disk);
  } catch {
    return [];
  }
}

/**
 * Resolves a ready background analysis agent with 3-tier fallback so background AI organization
 * works even when the user never manually configured `daemon.agentProfiles`:
 * 1) Paseo daemon `metadataGeneration.providers` matching a ready provider
 * 2) Configured `options.agents` preset matching a ready provider (validating `preset.model` against live models)
 * 3) Any ready provider in `options.providers` with available models (preferring `isDefault` or first model)
 */
export async function resolveAnalysisAgent(paseo: Paseo, listProjects: ListProjects, projectId: string) {
  let options = await loadLaunchOptions(paseo, projectId, listProjects);
  // Inbox notes have no folder of their own; use the first registered Paseo project's provider catalog,
  // or probe the plugin data directory directly when zero projects are registered.
  if (!options.project) {
    const fallback = (await listProjects().catch(() => [])).find(project => project.projectRootPath.trim());
    if (fallback) {
      options = await loadLaunchOptions(paseo, fallback.projectId, listProjects);
    } else if (paseo.providers && typeof paseo.providers.snapshot === "function") {
      const fallbackDir = pluginDataRoot();
      await mkdir(fallbackDir, { recursive: true }).catch(() => undefined);
      const providers = await providerCatalog(paseo, fallbackDir, budget(12_000)).catch(() => []);
      options = { ...options, providers };
    }
  }

  const readyProviders = options.providers.filter(provider => provider.status === "ready" && provider.models.length > 0);
  if (readyProviders.length === 0) return undefined;

  const pickForProvider = (
    provider: (typeof readyProviders)[number],
    requestedModel?: string | null,
    requestedModeId?: string | null,
    requestedThinkingOptionId?: string | null,
  ) => {
    const modelEntry = (requestedModel ? provider.models.find(m => m.id === requestedModel) : undefined)
      ?? provider.models.find(m => m.isDefault)
      ?? provider.models[0];
    if (!modelEntry) return undefined;
    const modeId = requestedModeId ?? provider.defaultModeId ?? undefined;
    const thinkingOptionId = requestedThinkingOptionId
      && (modelEntry.thinkingOptions.length === 0 || modelEntry.thinkingOptions.some(opt => opt.id === requestedThinkingOptionId))
      ? requestedThinkingOptionId
      : undefined;
    return {
      provider: provider.id,
      model: modelEntry.id,
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    };
  };

  // Tier 1: Paseo daemon metadataGeneration ready provider
  const metaProviders = await readMetadataGenerationProviders(paseo);
  for (const candidate of metaProviders) {
    const provider = readyProviders.find(p => p.id === candidate.provider);
    if (!provider) continue;
    const picked = pickForProvider(provider, candidate.model, undefined, candidate.thinkingOptionId);
    if (picked) return picked;
  }

  // Tier 2: Ready preset from options.agents with model validation
  for (const preset of options.agents) {
    const provider = readyProviders.find(p => p.id === preset.provider);
    if (!provider) continue;
    const picked = pickForProvider(provider, preset.model, preset.modeId, preset.thinkingOptionId);
    if (picked) return picked;
  }

  // Tier 3: Fallback to the first ready provider's default or first model
  return pickForProvider(readyProviders[0]!);
}
