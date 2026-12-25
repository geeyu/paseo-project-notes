import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { withTimeout } from "./timeout";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AnalyzeInput } from "../shared/analyze";
import {
  compareReportBodySchema,
  designLifecycleStateSchema,
  isUserResolvedDecision,
  type DesignLifecycleState,
  type DesignWorkflowFile,
  type StateEvidence,
} from "../shared/canvas/design";
import { designRef, parseDesignRef } from "../shared/links";
import type { ReconcileActionItem, ReconcileReport } from "../shared/reconcile";
import {
  fieldsSchema,
  INBOX_PROJECT_ID,
  statusSchema,
  taskSnapshotSchema,
  workTypeSchema,
  type BoardItem,
  type LockableTaskField,
  type TaskSnapshot,
} from "../shared/schema";
import { t } from "../shared/text";
import type { AnalyzeAgentHandle, AnalyzeAgentRequest } from "./analyze";
import * as canvasStore from "./canvas/store";
import { keyFromDirectory } from "./canvas/paths";
import {
  designLibraryRoot,
  listDesigns,
  readDesignMeta,
  readDesignState,
  updateDesignMeta,
  type DesignMeta,
} from "./design-library";
import type { LinkStore } from "./links";
import type { WorkspaceStateBus } from "./state-bus";
import { pluginDataRoot, type BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";

const execFileAsync = promisify(execFile);

type Paseo = PluginHandlerContext["paseo"];

const DEFAULT_DEBOUNCE_MS = 2_500;
const GIT_TIMEOUT_MS = 2_500;
const LLM_TIMEOUT_MS = 25_000;
const MAX_TRANSCRIPT_CHARS = 3_600;
const EXPLICIT_SIGNAL_RE =
  /拍板|定稿|确认了|没问题.*(?:开始|开干|施工|写代码|实施)|按方案|开干|开始施工|开始写|上线了|已上线|发版|发测试|验收通过|合并|收工|写交接|交接|入板|建卡|记进看板|approve|lgtm|ship it|merged|delivered/i;

export interface GitProbe {
  branch: string | null;
  headCommit: string | null;
  changedFiles: number;
  changedPaths: string[];
  repoName: string | null;
}

export interface TurnExcerpt {
  role: "user" | "assistant";
  text: string;
}

export interface WorkspaceProbe {
  workspaceId: string;
  agentId: string | null;
  cwd: string | null;
  repoId: string | null;
  git: GitProbe | null;
  commitChanged: boolean;
  excerpts: TurnExcerpt[];
  linkedTasks: BoardItem[];
  linkedDesigns: Array<{
    designId: string;
    key: string;
    slug: string;
    dir: string;
    title: string;
    workflow: DesignWorkflowFile;
  }>;
}

const llmDecisionUpdateSchema = z.object({
  decisionId: z.string().min(1).max(64),
  status: z.enum(["resolved", "converged", "dropped"]),
  chosenOptionId: z.string().max(64).nullable().optional(),
  resolutionNote: z.string().min(1).max(400),
  evidenceQuote: z.string().max(300).optional(),
});

const llmDesignUpdateSchema = z.object({
  designId: z.string().min(1).max(260),
  targetState: z.enum(["approved", "implementing", "delivered"]).nullable().optional(),
  reason: z.string().min(1).max(400),
  evidenceQuote: z.string().max(300).optional(),
  convergeRemainingOpen: z.boolean().optional(),
  decisionUpdates: z.array(llmDecisionUpdateSchema).max(20).optional(),
});

const llmSnapshotSchema = z.object({
  goal: z.string().max(300).optional(),
  authorityRefs: z.array(z.string().max(240)).max(8).optional(),
  completed: z.array(z.string().max(240)).max(6).optional(),
  nextSteps: z.array(z.string().max(240)).max(6).optional(),
  pitfalls: z.array(z.string().max(240)).max(4).optional(),
  verified: z.string().max(300).optional(),
});

const llmTaskUpdateSchema = z.object({
  taskId: z.string().uuid(),
  title: z.string().trim().min(1).max(160).optional(),
  poolId: z.string().max(512).nullable().optional(),
  status: statusSchema.optional(),
  workType: workTypeSchema.optional(),
  snapshot: llmSnapshotSchema.optional(),
  reason: z.string().max(300).optional(),
});

const llmTaskCreateSchema = z.object({
  title: z.string().trim().min(1).max(160),
  poolId: z.string().max(512).nullable().optional(),
  workType: workTypeSchema.default("requirement"),
  priority: z.enum(["normal", "high"]).default("normal"),
  summary: z.string().max(1000).default(""),
  snapshot: llmSnapshotSchema.optional(),
  reason: z.string().max(300).optional(),
});

export const reconcilePlanSchema = z.object({
  shouldRegisterTask: z.boolean().default(false),
  taskCreate: llmTaskCreateSchema.nullable().optional(),
  taskUpdates: z.array(llmTaskUpdateSchema).max(10).default([]),
  designUpdates: z.array(llmDesignUpdateSchema).max(10).default([]),
});
export type ReconcilePlan = z.infer<typeof reconcilePlanSchema>;

const RECONCILE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    shouldRegisterTask: { type: "boolean" },
    taskCreate: {
      type: ["object", "null"],
      properties: {
        title: { type: "string" },
        poolId: { type: ["string", "null"] },
        workType: { type: "string", enum: ["requirement", "bug", "chore"] },
        priority: { type: "string", enum: ["normal", "high"] },
        summary: { type: "string" },
        reason: { type: "string" },
        snapshot: {
          type: "object",
          properties: {
            goal: { type: "string" },
            authorityRefs: { type: "array", items: { type: "string" } },
            completed: { type: "array", items: { type: "string" } },
            nextSteps: { type: "array", items: { type: "string" } },
            pitfalls: { type: "array", items: { type: "string" } },
            verified: { type: "string" },
          },
        },
      },
      required: ["title", "workType", "priority", "summary"],
    },
    taskUpdates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          title: { type: "string" },
          poolId: { type: ["string", "null"] },
          status: { type: "string", enum: ["todo", "doing", "done"] },
          workType: { type: "string", enum: ["requirement", "bug", "chore"] },
          reason: { type: "string" },
          snapshot: {
            type: "object",
            properties: {
              goal: { type: "string" },
              authorityRefs: { type: "array", items: { type: "string" } },
              completed: { type: "array", items: { type: "string" } },
              nextSteps: { type: "array", items: { type: "string" } },
              pitfalls: { type: "array", items: { type: "string" } },
              verified: { type: "string" },
            },
          },
        },
        required: ["taskId"],
      },
    },
    designUpdates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          designId: { type: "string" },
          targetState: { type: ["string", "null"], enum: ["approved", "implementing", "delivered", null] },
          reason: { type: "string" },
          evidenceQuote: { type: "string" },
          convergeRemainingOpen: { type: "boolean" },
          decisionUpdates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                decisionId: { type: "string" },
                status: { type: "string", enum: ["resolved", "converged", "dropped"] },
                chosenOptionId: { type: ["string", "null"] },
                resolutionNote: { type: "string" },
                evidenceQuote: { type: "string" },
              },
              required: ["decisionId", "status", "resolutionNote"],
            },
          },
        },
        required: ["designId", "reason"],
      },
    },
  },
  required: ["shouldRegisterTask", "taskUpdates", "designUpdates"],
  additionalProperties: false,
};

export interface ReconcilerDeps {
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  stateBus?: WorkspaceStateBus;
  env?: Record<string, string | undefined>;
  now?: () => number;
  debounceMs?: number;
  resolveAgent?: (paseo: Paseo) => Promise<AnalyzeInput["agent"] | undefined>;
  createBackgroundAgent?: (paseo: Paseo, req: AnalyzeAgentRequest) => Promise<AnalyzeAgentHandle | null>;
  probeGit?: (cwd: string) => Promise<GitProbe | null>;
  /** Optional custom planner override for deterministic testing without spawning a background LLM. */
  planWithLlm?: (probe: WorkspaceProbe, pools: ReadonlyArray<{ id: string; name: string; repoIds: string[] }>, paseo?: Paseo) => Promise<ReconcilePlan | null>;
  /** Optional launch record lookup so legacy launch-only bindings are also visible during reconciliation. */
  launchTaskIdsForWorkspace?: (workspaceId: string) => Promise<string[]>;
}

/** Runs lightweight git status + HEAD probes with a short timeout; returns null outside a git repo. */
export async function defaultProbeGit(cwd: string): Promise<GitProbe | null> {
  if (!cwd || cwd.startsWith("pn:")) return null;
  try {
    const opts = { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 512 * 1024 };
    const [headRes, branchRes, statusRes] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--short=12", "HEAD"], opts).catch(() => null),
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts).catch(() => null),
      execFileAsync("git", ["status", "--porcelain"], opts).catch(() => null),
    ]);
    if (!headRes && !statusRes) return null;
    const headCommit = headRes?.stdout?.trim() || null;
    const branch = branchRes?.stdout?.trim() || null;
    const lines = (statusRes?.stdout ?? "").split("\n").map(l => l.trimEnd()).filter(Boolean);
    const changedPaths = lines
      .map(line => line.slice(3).trim())
      .filter(Boolean)
      .slice(0, 30);
    return {
      branch,
      headCommit,
      changedFiles: lines.length,
      changedPaths,
      repoName: path.basename(cwd) || null,
    };
  } catch {
    return null;
  }
}

function parseJsonResponse(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  const slice = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate;
  return JSON.parse(slice);
}

function buildReconcilePrompt(
  probe: WorkspaceProbe,
  pools: ReadonlyArray<{ id: string; name: string; repoIds: string[] }>,
): string {
  const poolLines = pools.map(p => `- id=${p.id} name="${p.name}" repos=[${p.repoIds.join(",")}]`).join("\n") || "(none)";
  const taskLines = probe.linkedTasks.map(task => {
    const locked = (task.lockedFields ?? []).join(",");
    return `- taskId=${task.id} status=${task.status} workType=${task.workType ?? "requirement"} poolId=${task.poolId ?? "null"} origin=${task.origin ?? "user"} locked=[${locked}] title="${task.title}"`;
  }).join("\n") || "(no linked tasks)";
  const designLines = probe.linkedDesigns.map(design => {
    const open = design.workflow.decisions.filter(d => d.status === "open");
    const openStr = open.map(d => {
      const opts = d.options.map(o => `${o.id}:${o.label}${o.recommended ? "(recommended)" : ""}`).join(" / ");
      return `    * decisionId=${d.id} title="${d.title}" options=[${opts}]`;
    }).join("\n");
    return `- designId=${design.designId} state=${design.workflow.state} userLockedState=${Boolean(design.workflow.userLockedState)} title="${design.title}" openDecisions=${open.length}${openStr ? `\n${openStr}` : ""}`;
  }).join("\n") || "(no linked designs)";
  const gitStr = probe.git
    ? `repo=${probe.git.repoName ?? "-"} branch=${probe.git.branch ?? "-"} HEAD=${probe.git.headCommit ?? "-"} commitChanged=${probe.commitChanged} changedFiles=${probe.git.changedFiles} sample=[${probe.git.changedPaths.slice(0, 10).join(", ")}]`
    : "(not a git directory)";
  const transcript = probe.excerpts
    .map(ex => `[${ex.role}]: ${ex.text}`)
    .join("\n\n")
    .slice(-MAX_TRANSCRIPT_CHARS);

  return [
    "You are Paseo's background project StateReconciler. Emit strict structured JSON grounded only in objective evidence; never guess or fabricate. Write human-facing titles/reasons in the same language as the user's conversation.",
    "",
    "Strict Rules:",
    "1. NO SPAM TASKS: Set shouldRegisterTask=true ONLY when this Space has no linked active task AND substantive engineering work is underway (>=2 changed source files, a new commit, or active implementation of a design). Pure Q&A, reading articles, data lookup, or tiny tweaks MUST set shouldRegisterTask=false.",
    "2. RESPECT HUMAN LOCKS: Never include any field listed in a task's `locked=[...]` inside `taskUpdates`. Never include any design with `userLockedState=true` inside `designUpdates`.",
    "3. CONVERGE DESIGNS & DECISIONS:",
    "   - If the user clearly approved a plan/option or instructed implementation in the transcript, mark matching open decisions as `resolved` (with `evidenceQuote` quoting the user) and advance `in_review`/`drafting` designs to `approved` or `implementing`.",
    "   - If the transcript or git evidence confirms implementation is complete, verified, or merged, advance the design to `delivered` with `convergeRemainingOpen=true`.",
    "4. COMPACT HANDOVER SNAPSHOT: When a task makes real progress, emit a pointer-only `snapshot` (<=20 lines: `goal`, `authorityRefs` holding only designIds / OpenViking URIs / file paths without copying full specs, plus concise `completed`, `nextSteps`, `pitfalls`, `verified`).",
    "5. ACCURATE POOL ROUTING: Choose `poolId` strictly from the available pools list below, disambiguating shared repositories by domain semantics.",
    "",
    `## Workspace\nworkspaceId=${probe.workspaceId} cwd=${probe.cwd ?? "-"} repoId=${probe.repoId ?? "-"}\nGit: ${gitStr}`,
    "",
    `## Available Pools\n${poolLines}`,
    "",
    `## Linked Tasks\n${taskLines}`,
    "",
    `## Linked Designs\n${designLines}`,
    "",
    `## Recent Excerpts\n${transcript || "(none)"}`,
  ].join("\n");
}

function lockedSetOf(task: BoardItem): Set<LockableTaskField> {
  return new Set(task.lockedFields ?? []);
}

function mergeSnapshot(
  existing: TaskSnapshot | null | undefined,
  incoming: z.infer<typeof llmSnapshotSchema> | undefined,
  git: GitProbe | null,
  designIds: readonly string[],
  nowIso: string,
): TaskSnapshot | null {
  if (!incoming && !git && !existing) return null;
  const refs = new Set<string>(existing?.authorityRefs ?? []);
  for (const id of designIds) refs.add(`design:${id}`);
  for (const r of incoming?.authorityRefs ?? []) if (r.trim()) refs.add(r.trim());
  return taskSnapshotSchema.parse({
    updatedAt: nowIso,
    ...(incoming?.goal ?? existing?.goal ? { goal: incoming?.goal ?? existing?.goal } : {}),
    ...(refs.size > 0 ? { authorityRefs: [...refs].slice(0, 8) } : {}),
    ...(git?.repoName ?? existing?.repo ? { repo: git?.repoName ?? existing?.repo } : {}),
    ...(git?.branch ?? existing?.branch ? { branch: git?.branch ?? existing?.branch } : {}),
    ...(git?.headCommit ?? existing?.headCommit ? { headCommit: git?.headCommit ?? existing?.headCommit } : {}),
    ...(incoming?.completed ?? existing?.completed ? { completed: (incoming?.completed ?? existing?.completed)!.slice(0, 6) } : {}),
    ...(incoming?.nextSteps ?? existing?.nextSteps ? { nextSteps: (incoming?.nextSteps ?? existing?.nextSteps)!.slice(0, 6) } : {}),
    ...(incoming?.pitfalls ?? existing?.pitfalls ? { pitfalls: (incoming?.pitfalls ?? existing?.pitfalls)!.slice(0, 4) } : {}),
    ...(incoming?.verified ?? existing?.verified ? { verified: incoming?.verified ?? existing?.verified } : {}),
    source: "reconciler",
  });
}

/**
 * Only structured `compare` verification reports with explicit `pass` / `pass_with_notes` verdicts
 * qualify as objective delivery-verification proof. Static design-phase quality gate reports
 * (`r-quality-gate`, HTML/Markdown drafts, or `blocked` compare verdicts) are strictly excluded.
 */
function hasPassedVerifyEvidence(reports: ReadonlyArray<{ id?: string; kind: string; format: string; file: string }>, dir: string): Promise<{ passed: boolean; summary?: string }> {
  return (async () => {
    for (const report of reports) {
      if (report.id === "r-quality-gate" || report.format !== "compare") continue;
      const raw = await readFile(path.join(dir, report.file), "utf8").catch(() => null);
      if (!raw) continue;
      try {
        const parsed = compareReportBodySchema.safeParse(JSON.parse(raw));
        if (parsed.success && (parsed.data.verdict === "pass" || parsed.data.verdict === "pass_with_notes")) {
          return { passed: true, summary: parsed.data.summary.trim().slice(0, 300) };
        }
      } catch { /* ignore malformed */ }
    }
    return { passed: false };
  })();
}

/**
 * Event-driven background reconciliation loop for `paseo-project-notes`.
 * Keeps Tasks, Designs, Decisions, and Handover Snapshots automatically aligned with objective
 * engineering reality without distracting foreground coding agents or creating chat spam.
 */
export class StateReconciler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Map<string, Promise<ReconcileReport>>();
  private readonly rerunQueued = new Map<string, { workspaceId: string; agentId?: string; turnId?: string | null; trigger: string; paseo?: Paseo }>();
  private readonly lastHeadByWorkspace = new Map<string, string>();
  private stopped = false;

  constructor(private readonly deps: ReconcilerDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  /** Debounced, single-flight async trigger from `agent.turn.after` / `workspace.archive.after`. */
  scheduleWorkspace(input: {
    workspaceId: string;
    agentId?: string;
    turnId?: string | null;
    trigger: string;
    paseo?: Paseo;
  }): void {
    if (this.stopped || !input.workspaceId) return;
    const key = input.workspaceId;
    if (this.inFlight.has(key)) {
      this.rerunQueued.set(key, input);
      return;
    }
    const existingTimer = this.timers.get(key);
    if (existingTimer) clearTimeout(existingTimer);
    const delay = this.deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    if (delay <= 0) {
      this.launchWorkspaceRun(input);
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (this.stopped) return;
      this.launchWorkspaceRun(input);
    }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timers.set(key, timer);
  }

  private launchWorkspaceRun(input: {
    workspaceId: string;
    agentId?: string;
    turnId?: string | null;
    trigger: string;
    paseo?: Paseo;
  }): void {
    const key = input.workspaceId;
    const run = this.executeWorkspaceReconcile({
      workspaceId: input.workspaceId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      trigger: input.trigger,
      paseo: input.paseo,
      dryRun: false,
    })
      .catch((error): ReconcileReport => {
        console.error(`[project-notes] reconcile workspace ${key} failed:`, error);
        return {
          scope: "workspace",
          dryRun: false,
          checkedTasks: 0,
          checkedDesigns: 0,
          changedCount: 0,
          skippedReason: error instanceof Error ? error.message.slice(0, 180) : String(error).slice(0, 180),
          actions: [],
          ranAt: new Date(this.now()).toISOString(),
        };
      })
      .finally(() => {
        if (this.inFlight.get(key) === run) this.inFlight.delete(key);
        const queued = this.rerunQueued.get(key);
        if (queued && !this.stopped) {
          this.rerunQueued.delete(key);
          this.launchWorkspaceRun(queued);
        }
      });
    this.inFlight.set(key, run);
  }

  /** Called immediately when a task transitions to `done` so linked designs converge to `delivered` without waiting for a turn. */
  async onTaskCompleted(taskId: string, options: { commit?: string; summary?: string } = {}): Promise<ReconcileActionItem[]> {
    if (this.stopped) return [];
    const actions: ReconcileActionItem[] = [];
    const nowIso = new Date(this.now()).toISOString();
    const [boards, linkIndex] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      this.deps.links.snapshotIndex().catch(() => null),
    ]);
    if (!linkIndex) return actions;
    const task = boards.flatMap(b => b.items).find(i => i.id === taskId && i.deletedAt === null);
    if (!task || task.status !== "done") return actions;
    const linkedDesigns = linkIndex.designsByTask.get(taskId) ?? [];
    if (!linkedDesigns.length) return actions;
    const root = designLibraryRoot(this.env());
    const taskById = new Map(boards.flatMap(b => b.items).filter(i => i.deletedAt === null).map(i => [i.id, i]));
    const touchedWorkspaces = new Set<string>(linkIndex.spacesByTask.get(taskId) ?? []);

    for (const ref of linkedDesigns) {
      const parsed = parseDesignRef(ref.designId);
      if (!parsed) continue;
      // Only auto-deliver when every active task linked to this design is done.
      const peerTaskIds = (linkIndex.tasksByDesign.get(ref.designId) ?? []).map(t => t.taskId);
      const hasUnfinishedPeer = peerTaskIds.some(id => {
        const peer = taskById.get(id);
        return peer && peer.status !== "done";
      });
      if (hasUnfinishedPeer) continue;
      const dir = path.join(root, parsed.key, parsed.slug);
      const state = await readDesignState(dir).catch(() => null);
      if (!state) continue;
      const wf = state.workflow;
      if (wf.userLockedState) continue;
      const needsDelivery = wf.state === "in_review" || wf.state === "approved" || wf.state === "implementing";
      const hasOpen = wf.decisions.some(d => d.status === "open");
      if (!needsDelivery && !(wf.state === "delivered" && hasOpen)) continue;
      const customSummary = options.summary?.trim() || "";
      const res = await canvasStore.reconcileDesignWorkflow(
        dir,
        parsed.slug,
        {
          targetState: "delivered",
          actor: "reconciler",
          reason: customSummary || t("reconciler.taskCompletedReason", { title: task.title }),
          evidence: {
            taskId: task.id,
            ...(options.commit ?? task.snapshot?.headCommit ? { commit: options.commit ?? task.snapshot?.headCommit } : {}),
          },
          delivery: {
            taskId: task.id,
            ...(options.commit ?? task.snapshot?.headCommit ? { commit: options.commit ?? task.snapshot?.headCommit } : {}),
            ...(task.snapshot?.branch ? { branch: task.snapshot.branch } : {}),
            summary: customSummary || t("reconciler.taskCompletedDeliverySummary", { title: task.title }),
          },
          convergeRemainingOpen: true,
        },
        nowIso,
        parsed.key,
        this.env(),
      ).catch(() => null);
      if (res?.changed) {
        actions.push({
          entity: "design",
          id: ref.designId,
          title: parsed.slug,
          action: "transitioned",
          from: wf.state,
          to: "delivered",
          reason: res.settledDecisionIds.length
            ? t("reconciler.taskCompletedAutoDeliveredWithDecisions", { title: task.title, count: res.settledDecisionIds.length })
            : t("reconciler.taskCompletedAutoDelivered", { title: task.title }),
          applied: true,
        });
        for (const wsId of linkIndex.spacesByDesign.get(ref.designId) ?? []) touchedWorkspaces.add(wsId);
      }
    }
    if (actions.length > 0) {
      this.deps.stateBus?.emit([...touchedWorkspaces, "*"], "reconciled");
    }
    return actions;
  }

  /** Reconciles one active Space against real git diff, conversation turns, and linked Tasks/Designs. */
  async reconcileWorkspace(input: {
    workspaceId: string;
    agentId?: string;
    turnId?: string | null;
    trigger?: string;
    paseo?: Paseo;
    dryRun?: boolean;
  }): Promise<ReconcileReport> {
    if (this.stopped) {
      return {
        scope: "workspace",
        dryRun: Boolean(input.dryRun),
        checkedTasks: 0,
        checkedDesigns: 0,
        changedCount: 0,
        skippedReason: "stopped",
        actions: [],
        ranAt: new Date(this.now()).toISOString(),
      };
    }
    if (input.dryRun) {
      return this.executeWorkspaceReconcile(input);
    }
    // Serialize non-dry-run workspace reconciliations through `inFlight` so manual RPCs never race with background hooks
    // and `stop()` reliably drains every active writer.
    const key = input.workspaceId;
    const prev = this.inFlight.get(key);
    const run = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(() =>
      this.stopped
        ? {
            scope: "workspace" as const,
            dryRun: false,
            checkedTasks: 0,
            checkedDesigns: 0,
            changedCount: 0,
            skippedReason: "stopped",
            actions: [],
            ranAt: new Date(this.now()).toISOString(),
          }
        : this.executeWorkspaceReconcile(input),
    );
    this.inFlight.set(key, run);
    try {
      return await run;
    } finally {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
    }
  }

  private async executeWorkspaceReconcile(input: {
    workspaceId: string;
    agentId?: string;
    turnId?: string | null;
    trigger?: string;
    paseo?: Paseo;
    dryRun?: boolean;
  }): Promise<ReconcileReport> {
    const nowIso = new Date(this.now()).toISOString();
    const dryRun = Boolean(input.dryRun);
    const probe = await this.probeWorkspace(input.workspaceId, input.agentId, input.paseo);

    // Stage 1: zero-cost signal gate. Pure chat/reading/single-query turns short-circuit at 0 LLM cost.
    const hasActiveTasks = probe.linkedTasks.some(task => task.status !== "done");
    const hasOpenDesigns = probe.linkedDesigns.some(
      d => d.workflow.state !== "delivered" || d.workflow.decisions.some(dec => dec.status === "open"),
    );
    const hasCodeChange = Boolean(probe.git && (probe.git.changedFiles >= 2 || probe.commitChanged));
    const latestUser = [...probe.excerpts].reverse().find(e => e.role === "user")?.text ?? "";
    const hasExplicitSignal = Boolean(
      latestUser && EXPLICIT_SIGNAL_RE.test(latestUser) && (probe.git || probe.linkedDesigns.length > 0 || probe.linkedTasks.length > 0),
    );
    const forceProbe = input.trigger === "manual" || input.trigger === "workspace.archive.after";

    if (!forceProbe && !hasActiveTasks && !hasOpenDesigns && !hasCodeChange && !hasExplicitSignal) {
      return {
        scope: "workspace",
        dryRun,
        checkedTasks: probe.linkedTasks.length,
        checkedDesigns: probe.linkedDesigns.length,
        changedCount: 0,
        skippedReason: "no_engineering_signal",
        actions: [],
        ranAt: nowIso,
      };
    }

    const actions: ReconcileActionItem[] = [];
    const tax = await this.deps.taxonomy.read().catch(() => null);
    const pools = tax?.pools ?? [];

    // Stage 2A: deterministic high-confidence rules (zero hallucination, works even without LLM).
    await this.applyDeterministicWorkspaceRules(probe, dryRun, nowIso, actions);

    // Stage 2B: background LLM semantic reconciliation (only when justified and background agent is available).
    const needSemantic = hasCodeChange || hasOpenDesigns || hasActiveTasks || hasExplicitSignal;
    if (needSemantic) {
      const plan = await this.runSemanticPlanner(probe, pools, input.paseo);
      if (plan) {
        await this.applyReconcilePlan(probe, plan, pools, dryRun, nowIso, input.turnId ?? undefined, actions);
      }
    }

    if (!dryRun && actions.some(a => a.applied)) {
      this.deps.stateBus?.emit([input.workspaceId, "*"], "reconciled");
    }

    return {
      scope: "workspace",
      dryRun,
      checkedTasks: probe.linkedTasks.length,
      checkedDesigns: probe.linkedDesigns.length,
      changedCount: actions.filter(a => a.action !== "skipped").length,
      actions,
      ranAt: nowIso,
    };
  }

  /**
   * Stock-wide deterministic reconciliation across every active Design and Task.
   * Safe to run with `dryRun: true` first to preview every stale card/design before applying.
   */
  async reconcileAll(options: { dryRun?: boolean } = {}): Promise<ReconcileReport> {
    const nowIso = new Date(this.now()).toISOString();
    const dryRun = Boolean(options.dryRun);
    const actions: ReconcileActionItem[] = [];
    const root = designLibraryRoot(this.env());

    const [boards, entries, meta, linkIndex] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      listDesigns({ root }).catch(() => []),
      readDesignMeta(this.env()).catch(() => ({} as Record<string, DesignMeta>)),
      this.deps.links.snapshotIndex(),
    ]);

    const allTasks = boards.flatMap(b => b.items).filter(item => item.deletedAt === null && item.kind === "task");
    const taskById = new Map(allTasks.map(item => [item.id, item]));
    const activeDesigns = entries.filter(e => e.key !== "reports" && !meta[designRef(e.key, e.slug)]?.archived);
    const touchedWorkspaces = new Set<string>();

    for (const entry of activeDesigns) {
      const ref = designRef(entry.key, entry.slug);
      const dir = path.join(root, entry.key, entry.slug);
      const state = await readDesignState(dir).catch(() => null);
      if (!state) continue;
      const wf = state.workflow;
      if (wf.userLockedState) continue;

      const linkedTaskIds = new Set<string>((linkIndex.tasksByDesign.get(ref) ?? []).map(t => t.taskId));
      const metaNoteId = meta[ref]?.noteId ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
      if (metaNoteId && taskById.has(metaNoteId)) linkedTaskIds.add(metaNoteId);
      const linkedTasks = [...linkedTaskIds].map(id => taskById.get(id)).filter((t): t is BoardItem => Boolean(t));

      const openDecisions = wf.decisions.filter(d => d.status === "open");
      const autoConvergeableOpen = openDecisions.filter(d => d.actor !== "user");
      const openCount = openDecisions.length;
      const verifyProof = await hasPassedVerifyEvidence(state.reports, dir);
      const allLinkedTasksDone = linkedTasks.length > 0 && linkedTasks.every(t => t.status === "done");
      const anyLinkedTaskDoing = linkedTasks.some(t => t.status === "doing");
      const latestDoneTask = linkedTasks
        .filter(t => t.status === "done")
        .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt))[0];
      const latestDoneAt = latestDoneTask?.completedAt ?? latestDoneTask?.updatedAt ?? "";
      // Never auto-deliver a design actively being revised (v1.1 revising after v1.0 shipped) or a fresh drafting stub
      // without objective verification proof.
      const eligibleForDelivery = wf.state === "approved"
        || wf.state === "implementing"
        || (wf.state === "in_review" && (verifyProof.passed || (allLinkedTasksDone && (!latestDoneAt || wf.updatedAt <= latestDoneAt))))
        || (wf.state === "drafting" && verifyProof.passed);

      // Rule 1: Linked tasks are all `done` OR design has a passed structured compare verify report → `delivered` + converge open decisions.
      if ((allLinkedTasksDone || verifyProof.passed) && eligibleForDelivery && (wf.state !== "delivered" || autoConvergeableOpen.length > 0)) {
        const reason = allLinkedTasksDone
          ? t("reconciler.allLinkedTasksDoneReason", { title: latestDoneTask?.title ?? "" })
          : (verifyProof.summary || t("reconciler.verifiedReportReason"));
        const evidence: StateEvidence = {
          ...(latestDoneTask ? { taskId: latestDoneTask.id } : {}),
          ...(latestDoneTask?.snapshot?.headCommit ? { commit: latestDoneTask.snapshot.headCommit } : {}),
          note: reason,
        };
        let settledCount = openCount;
        if (!dryRun) {
          const res = await canvasStore.reconcileDesignWorkflow(
            dir,
            entry.slug,
            {
              targetState: "delivered",
              actor: "reconciler",
              reason,
              evidence,
              delivery: {
                ...(latestDoneTask ? { taskId: latestDoneTask.id } : {}),
                ...(latestDoneTask?.snapshot?.headCommit ? { commit: latestDoneTask.snapshot.headCommit } : {}),
                summary: reason,
              },
              convergeRemainingOpen: true,
            },
            nowIso,
            entry.key,
            this.env(),
          ).catch(() => null);
          if (!res?.changed) continue;
          settledCount = res.settledDecisionIds.length;
          for (const wsId of linkIndex.spacesByDesign.get(ref) ?? []) touchedWorkspaces.add(wsId);
        }
        actions.push({
          entity: "design",
          id: ref,
          title: entry.title,
          action: wf.state !== "delivered" ? "transitioned" : "converged",
          from: wf.state,
          to: "delivered",
          reason: settledCount > 0
            ? t("reconciler.reasonWithConvergedDecisions", { reason, count: settledCount })
            : reason,
          applied: !dryRun,
        });
        continue;
      }

      // Rule 2: Design is already `approved` or `delivered` with lingering `openDecisions` (never auto-re-converge human-reopened decisions).
      if ((wf.state === "approved" || wf.state === "delivered") && autoConvergeableOpen.length > 0) {
        const reason = wf.state === "delivered"
          ? t("reconciler.convergeDeliveredReason")
          : t("reconciler.convergeApprovedReason");
        let appliedOk = true;
        if (!dryRun) {
          const res = await canvasStore.reconcileDesignWorkflow(
            dir,
            entry.slug,
            {
              targetState: wf.state,
              actor: "reconciler",
              reason,
              decisionUpdates: autoConvergeableOpen.map(d => {
                const recommended = d.options.find(o => o.recommended);
                return {
                  decisionId: d.id,
                  status: "converged" as const,
                  chosenOptionId: recommended?.id ?? d.options[0]?.id ?? null,
                  resolutionNote: recommended
                    ? t("reconciler.convergeResolutionAdoptedRecommended", { reason, label: recommended.label })
                    : reason,
                };
              }),
            },
            nowIso,
            entry.key,
            this.env(),
          ).catch(() => null);
          appliedOk = Boolean(res?.changed);
          if (appliedOk) {
            for (const wsId of linkIndex.spacesByDesign.get(ref) ?? []) touchedWorkspaces.add(wsId);
          }
        }
        if (appliedOk) {
          actions.push({
            entity: "decision",
            id: ref,
            title: entry.title,
            action: "converged",
            from: `${autoConvergeableOpen.length} open`,
            to: `${openCount - autoConvergeableOpen.length} open`,
            reason,
            applied: !dryRun,
          });
        }
      }

      // Rule 3: Design is `approved` and has an actively `doing` linked task → `implementing`.
      if (wf.state === "approved" && anyLinkedTaskDoing) {
        const doingTask = linkedTasks.find(t => t.status === "doing")!;
        const reason = t("reconciler.linkedTaskDoingReason", { title: doingTask.title });
        if (!dryRun) {
          const res = await canvasStore.reconcileDesignWorkflow(
            dir,
            entry.slug,
            {
              targetState: "implementing",
              actor: "reconciler",
              reason,
              evidence: { taskId: doingTask.id },
            },
            nowIso,
            entry.key,
            this.env(),
          ).catch(() => null);
          if (!res?.changed) continue;
          for (const wsId of linkIndex.spacesByDesign.get(ref) ?? []) touchedWorkspaces.add(wsId);
        }
        actions.push({
          entity: "design",
          id: ref,
          title: entry.title,
          action: "transitioned",
          from: "approved",
          to: "implementing",
          reason,
          applied: !dryRun,
        });
      }
    }

    // Rule 4: Non-done tasks whose linked designs are all already `delivered` (and have verified delivery proof) → mark task `done` if status not user-locked.
    for (const task of allTasks) {
      if (task.status === "done") continue;
      if (lockedSetOf(task).has("status")) continue;
      const designLinks = linkIndex.designsByTask.get(task.id) ?? [];
      if (!designLinks.length) continue;
      let allDelivered = true;
      let verifiedDelivery = false;
      for (const link of designLinks) {
        const parsed = parseDesignRef(link.designId);
        if (!parsed) { allDelivered = false; break; }
        const dir = path.join(root, parsed.key, parsed.slug);
        const state = await readDesignState(dir).catch(() => null);
        if (!state) { allDelivered = false; break; }
        const proof = await hasPassedVerifyEvidence(state.reports, dir);
        const isDeliveredNow = state.workflow.state === "delivered"
          || (dryRun && proof.passed && !state.workflow.userLockedState && state.workflow.state !== "revising");
        if (!isDeliveredNow) { allDelivered = false; break; }
        if (proof.passed || state.workflow.delivery?.commit) verifiedDelivery = true;
      }
      if (allDelivered && verifiedDelivery) {
        const reason = t("reconciler.allDesignsDeliveredReason");
        if (!dryRun) {
          const written = await this.deps.boards.write({
            projectId: task.projectId,
            requestId: `reconcile-task-${randomUUID()}`,
            operation: {
              type: "update",
              id: task.id,
              expectedRevision: task.revision,
              fields: { status: "done" },
            },
          }).catch(() => null);
          if (!written) continue;
          for (const wsId of linkIndex.spacesByTask.get(task.id) ?? []) touchedWorkspaces.add(wsId);
        }
        actions.push({
          entity: "task",
          id: task.id,
          title: task.title,
          action: "transitioned",
          from: task.status,
          to: "done",
          reason,
          applied: !dryRun,
        });
      }
    }

    if (!dryRun && actions.some(a => a.applied)) {
      this.deps.stateBus?.emit([...touchedWorkspaces, "*"], "reconciled");
    }

    return {
      scope: "all",
      dryRun,
      checkedTasks: allTasks.length,
      checkedDesigns: activeDesigns.length,
      changedCount: actions.length,
      actions,
      ranAt: nowIso,
    };
  }

  private async probeWorkspace(workspaceId: string, agentId: string | undefined, paseo: Paseo | undefined): Promise<WorkspaceProbe> {
    const [boards, linkIndex, legacyTaskIds] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      this.deps.links.snapshotIndex(),
      this.deps.launchTaskIdsForWorkspace ? this.deps.launchTaskIdsForWorkspace(workspaceId).catch(() => []) : Promise.resolve([]),
    ]);
    const allItems = boards.flatMap(b => b.items).filter(item => item.deletedAt === null && item.kind === "task");
    const taskById = new Map(allItems.map(item => [item.id, item]));

    const taskIdSet = new Set<string>([...(linkIndex.tasksBySpace.get(workspaceId) ?? []), ...legacyTaskIds]);
    const linkedTasks = [...taskIdSet]
      .map(id => taskById.get(id))
      .filter((t): t is BoardItem => Boolean(t))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    let cwd: string | null = null;
    let repoId: string | null = null;
    let resolvedAgentId = agentId ?? null;
    const excerpts: TurnExcerpt[] = [];

    if (paseo) {
      try {
        const wsList = await withTimeout(paseo.workspaces.list({ page: { limit: 200 } }), 4_000).catch(() => null);
        const ws = wsList?.entries.find(e => e.id === workspaceId);
        if (ws) {
          cwd = ws.workspaceDirectory ?? ws.projectRootPath ?? null;
          repoId = ws.projectId ?? null;
        }
      } catch { /* ignore */ }

      if (!resolvedAgentId) {
        try {
          const agents = await withTimeout(paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }), 4_000).catch(() => null);
          const candidate = agents?.entries
            .map(e => e.agent)
            .filter(a => a.workspaceId === workspaceId && !a.background && !a.labels?.["paseo.parent-agent-id"])
            .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
          if (candidate) {
            resolvedAgentId = candidate.id;
            if (!cwd && candidate.cwd) cwd = candidate.cwd;
          }
        } catch { /* ignore */ }
      }

      if (resolvedAgentId) {
        try {
          const page = await withTimeout(
            Promise.resolve(paseo.agents.ref(resolvedAgentId).timeline.refetch({ direction: "tail", limit: 16, projection: "projected" })),
            5_000,
          ) as { entries?: unknown[]; rows?: unknown[] } | null;
          for (const row of page?.entries ?? page?.rows ?? []) {
            const item = (row as { item?: { type?: unknown; text?: unknown } } | null)?.item;
            if (item?.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
              excerpts.push({ role: "user", text: item.text.trim().slice(0, 800) });
            } else if (item?.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
              excerpts.push({ role: "assistant", text: item.text.trim().slice(0, 600) });
            }
          }
        } catch { /* ignore timeline fetch error */ }
      }
    }

    const git = cwd ? await (this.deps.probeGit ?? defaultProbeGit)(cwd) : null;
    const prevHead = this.lastHeadByWorkspace.get(workspaceId);
    const commitChanged = Boolean(git?.headCommit && prevHead && git.headCommit !== prevHead);
    if (git?.headCommit) {
      if (this.lastHeadByWorkspace.size >= 256 && !this.lastHeadByWorkspace.has(workspaceId)) {
        const oldest = this.lastHeadByWorkspace.keys().next().value;
        if (oldest) this.lastHeadByWorkspace.delete(oldest);
      }
      this.lastHeadByWorkspace.set(workspaceId, git.headCommit);
    }

    // Collect designs attached to this Space or its linked tasks. Directory-key matches (`cwdKey`) are only
    // included when they are NOT already owned by another unrelated task, preventing cross-task hijacking in shared repos.
    const designRefSet = new Set<string>(linkIndex.designsBySpace.get(workspaceId) ?? []);
    for (const task of linkedTasks) {
      for (const link of linkIndex.designsByTask.get(task.id) ?? []) designRefSet.add(link.designId);
    }
    const root = designLibraryRoot(this.env());
    const allDesigns = await listDesigns({ root }).catch(() => []);
    const cwdKey = cwd && !cwd.startsWith("pn:") ? keyFromDirectory(cwd) : null;
    const meta = await readDesignMeta(this.env()).catch(() => ({} as Record<string, DesignMeta>));
    const linkedDesigns: WorkspaceProbe["linkedDesigns"] = [];
    for (const entry of allDesigns) {
      if (entry.key === "reports") continue;
      const ref = designRef(entry.key, entry.slug);
      if (meta[ref]?.archived) continue;
      const directMatch = designRefSet.has(ref);
      const cwdMatch = Boolean(cwdKey) && entry.key === cwdKey;
      if (!directMatch && !cwdMatch) continue;
      if (!directMatch && cwdMatch) {
        const ownerTaskIds = new Set<string>((linkIndex.tasksByDesign.get(ref) ?? []).map(t => t.taskId));
        if (meta[ref]?.noteId) ownerTaskIds.add(meta[ref]!.noteId!);
        const ownedElsewhere = [...ownerTaskIds].some(id => !taskIdSet.has(id));
        if (ownedElsewhere) continue;
      }
      const dir = path.join(root, entry.key, entry.slug);
      const state = await readDesignState(dir).catch(() => null);
      if (!state) continue;
      linkedDesigns.push({ designId: ref, key: entry.key, slug: entry.slug, dir, title: entry.title, workflow: state.workflow });
    }

    return {
      workspaceId,
      agentId: resolvedAgentId,
      cwd,
      repoId,
      git,
      commitChanged,
      excerpts: excerpts.slice(-8),
      linkedTasks,
      linkedDesigns,
    };
  }

  private async applyDeterministicWorkspaceRules(
    probe: WorkspaceProbe,
    dryRun: boolean,
    nowIso: string,
    actions: ReconcileActionItem[],
  ): Promise<void> {
    const hasWork = Boolean(probe.git && (probe.git.changedFiles >= 1 || probe.commitChanged));

    // 1. Active coding in Space advances linked `todo` task → `doing` (respecting user lock).
    if (hasWork) {
      for (const task of probe.linkedTasks) {
        if (task.status !== "todo" || lockedSetOf(task).has("status")) continue;
        const snapshot = mergeSnapshot(task.snapshot, undefined, probe.git, probe.linkedDesigns.map(d => d.designId), nowIso);
        if (!dryRun) {
          const written = await this.deps.boards.write({
            projectId: task.projectId,
            requestId: `reconcile-doing-${randomUUID()}`,
            operation: {
              type: "update",
              id: task.id,
              expectedRevision: task.revision,
              fields: { status: "doing", ...(snapshot ? { snapshot } : {}) },
            },
          }).catch(() => null);
          if (!written) continue;
          task.status = "doing";
          task.revision += 1;
        }
        const changedFiles = probe.git?.changedFiles ?? 0;
        actions.push({
          entity: "task",
          id: task.id,
          title: task.title,
          action: "transitioned",
          from: "todo",
          to: "doing",
          reason: probe.commitChanged
            ? t("reconciler.workspaceChangesWithCommitToDoing", { count: changedFiles })
            : t("reconciler.workspaceChangesToDoing", { count: changedFiles }),
          applied: !dryRun,
        });
      }
    }

    // 2. Active coding advances linked `approved` design → `implementing` (unless user locked).
    if (hasWork) {
      for (const design of probe.linkedDesigns) {
        if (design.workflow.state !== "approved" || design.workflow.userLockedState) continue;
        const reason = t("reconciler.workspaceCodingImplementing", { count: probe.git?.changedFiles ?? 0 });
        if (!dryRun) {
          const res = await canvasStore.reconcileDesignWorkflow(
            design.dir,
            design.slug,
            {
              targetState: "implementing",
              actor: "reconciler",
              reason,
              evidence: {
                ...(probe.git?.headCommit ? { commit: probe.git.headCommit } : {}),
                filesChanged: probe.git?.changedFiles ?? 0,
              },
            },
            nowIso,
            design.key,
            this.env(),
          ).catch(() => null);
          if (!res?.changed) continue;
          design.workflow = res.workflow;
        }
        actions.push({
          entity: "design",
          id: design.designId,
          title: design.title,
          action: "transitioned",
          from: "approved",
          to: "implementing",
          reason,
          applied: !dryRun,
        });
      }
    }
  }

  private async runSemanticPlanner(
    probe: WorkspaceProbe,
    pools: ReadonlyArray<{ id: string; name: string; repoIds: string[] }>,
    paseo: Paseo | undefined,
  ): Promise<ReconcilePlan | null> {
    if (this.deps.planWithLlm) {
      return this.deps.planWithLlm(probe, pools, paseo).catch(() => null);
    }
    if (!paseo || !this.deps.resolveAgent) return null;
    if (!probe.excerpts.length) return null;
    const agent = await this.deps.resolveAgent(paseo).catch(() => undefined);
    if (!agent) return null;

    const cwd = path.join(pluginDataRoot(this.env()), "reconcile");
    await mkdir(cwd, { recursive: true }).catch(() => undefined);
    const req: AnalyzeAgentRequest = {
      cwd,
      background: true,
      autoArchive: true,
      config: {
        provider: `${agent.provider}/${agent.model}`,
        ...(agent.modeId ? { modeId: agent.modeId } : {}),
        ...(agent.thinkingOptionId ? { thinkingOptionId: agent.thinkingOptionId } : {}),
      },
      outputSchema: RECONCILE_OUTPUT_SCHEMA,
      prompt: buildReconcilePrompt(probe, pools),
    };
    try {
      const create = this.deps.createBackgroundAgent ?? ((p, r) => p.agents.create(r));
      const handle = await withTimeout(create(paseo, req), LLM_TIMEOUT_MS);
      if (!handle) return null;
      const outcome = await handle.waitForFinish(LLM_TIMEOUT_MS);
      if (outcome.status === "timeout" || outcome.status === "error" || !outcome.lastMessage) return null;
      return reconcilePlanSchema.parse(parseJsonResponse(outcome.lastMessage));
    } catch {
      return null;
    }
  }

  private async applyReconcilePlan(
    probe: WorkspaceProbe,
    plan: ReconcilePlan,
    pools: ReadonlyArray<{ id: string; name: string; repoIds: string[] }>,
    dryRun: boolean,
    nowIso: string,
    turnId: string | undefined,
    actions: ReconcileActionItem[],
  ): Promise<void> {
    const validPoolIds = new Set(pools.map(p => p.id));
    const poolById = new Map(pools.map(p => [p.id, p]));
    const designIds = probe.linkedDesigns.map(d => d.designId);

    // 1. Auto-register task only when Space currently has zero active tasks and plan explicitly requests it.
    const hasActiveTask = probe.linkedTasks.some(t => t.status !== "done");
    if (plan.shouldRegisterTask && plan.taskCreate && !hasActiveTask) {
      const rawPool = plan.taskCreate.poolId;
      const poolId = rawPool && validPoolIds.has(rawPool)
        ? rawPool
        : (probe.repoId ? pools.find(p => p.repoIds.includes(probe.repoId!))?.id ?? null : null);
      const repoId = probe.repoId ?? (poolId ? poolById.get(poolId)?.repoIds[0] ?? null : null);
      const snapshot = mergeSnapshot(null, plan.taskCreate.snapshot, probe.git, designIds, nowIso);
      const fields = fieldsSchema.parse({
        kind: "task",
        title: plan.taskCreate.title,
        body: plan.taskCreate.summary || "",
        status: "doing",
        priority: plan.taskCreate.priority,
        pinned: false,
        poolId,
        repoId,
        workType: plan.taskCreate.workType,
        origin: "auto",
        ...(snapshot ? { snapshot } : {}),
      });
      if (!dryRun) {
        const written = await this.deps.boards.write({
          projectId: INBOX_PROJECT_ID,
          requestId: `reconcile-create-${randomUUID()}`,
          operation: { type: "create", fields },
        });
        // Only adopt unowned designs from this Space (never hijack designs already owned by prior completed tasks).
        const [metaNow, idxNow] = await Promise.all([
          readDesignMeta(this.env()).catch(() => ({} as Record<string, DesignMeta>)),
          this.deps.links.snapshotIndex(),
        ]);
        const unownedDesigns = probe.linkedDesigns.filter(d => {
          const hasTaskLink = (idxNow.tasksByDesign.get(d.designId)?.length ?? 0) > 0;
          const hasNoteMeta = Boolean(metaNow[d.designId]?.noteId);
          return !hasTaskLink && !hasNoteMeta;
        });
        await this.deps.links.link({
          relation: "space_task",
          fromType: "space",
          fromId: probe.workspaceId,
          toType: "task",
          toId: written.itemId,
        }).catch(() => undefined);
        for (const design of unownedDesigns) {
          await this.deps.links.link({
            relation: "design_task",
            fromType: "design",
            fromId: design.designId,
            toType: "task",
            toId: written.itemId,
            role: "primary",
          }).catch(() => undefined);
          await updateDesignMeta(design.key, design.slug, {
            noteId: written.itemId,
            ...(poolId ? { poolId } : {}),
          }, this.env()).catch(() => undefined);
        }
        actions.push({
          entity: "task",
          id: written.itemId,
          title: fields.title,
          action: "created",
          to: "doing",
          reason: plan.taskCreate.reason?.trim() || t("reconciler.autoRegisterTaskReason"),
          applied: true,
        });
      } else {
        actions.push({
          entity: "task",
          id: "(new)",
          title: fields.title,
          action: "created",
          to: "doing",
          reason: plan.taskCreate.reason?.trim() || t("reconciler.autoRegisterTaskDryRunReason"),
          applied: false,
        });
      }
    }

    // 2. Apply guarded task updates (strictly honoring `lockedFields`).
    const taskById = new Map(probe.linkedTasks.map(t => [t.id, t]));
    for (const upd of plan.taskUpdates) {
      const task = taskById.get(upd.taskId);
      if (!task) continue;
      const locked = lockedSetOf(task);
      const patch: Record<string, unknown> = {};
      const changes: string[] = [];

      if (upd.title && upd.title !== task.title && !locked.has("title") && task.origin === "auto") {
        patch.title = upd.title;
        changes.push(`title->${upd.title}`);
      }
      if (upd.poolId !== undefined && upd.poolId !== task.poolId && !locked.has("poolId") && task.origin === "auto") {
        if (upd.poolId === null || validPoolIds.has(upd.poolId)) {
          patch.poolId = upd.poolId;
          const nextPool = upd.poolId ? poolById.get(upd.poolId) : null;
          if (nextPool && !locked.has("repoId") && (!task.repoId || !nextPool.repoIds.includes(task.repoId))) {
            patch.repoId = nextPool.repoIds[0] ?? null;
          }
          changes.push(`pool->${nextPool?.name ?? "inbox"}`);
        }
      }
      if (upd.workType && upd.workType !== task.workType && !locked.has("workType") && task.origin === "auto") {
        // Never downgrade a bug automatically.
        if (!(task.workType === "bug" && upd.workType !== "bug")) {
          patch.workType = upd.workType;
          changes.push(`workType->${upd.workType}`);
        }
      }
      if (upd.status && upd.status !== task.status && !locked.has("status")) {
        patch.status = upd.status;
        changes.push(`status:${task.status}->${upd.status}`);
      }
      if (upd.snapshot) {
        const merged = mergeSnapshot(task.snapshot, upd.snapshot, probe.git, designIds, nowIso);
        if (merged) {
          patch.snapshot = merged;
          changes.push("snapshot updated");
        }
      }
      if (!Object.keys(patch).length) continue;

      if (!dryRun) {
        const latestBoard = await this.deps.boards.read(task.projectId).catch(() => null);
        const fresh = latestBoard?.items.find(i => i.id === task.id && !i.deletedAt);
        if (!fresh) continue;
        // Re-check locks on the latest revision so concurrent human edits always win.
        const freshLocked = lockedSetOf(fresh);
        for (const field of ["title", "poolId", "repoId", "workType", "status"] as const) {
          if (freshLocked.has(field)) delete patch[field];
        }
        if (!Object.keys(patch).length) continue;
        const written = await this.deps.boards.write({
          projectId: fresh.projectId,
          requestId: `reconcile-upd-${randomUUID()}`,
          operation: {
            type: "update",
            id: fresh.id,
            expectedRevision: fresh.revision,
            fields: fieldsSchema.partial().parse(patch),
          },
        }).catch(() => null);
        if (!written) continue;
      }
      actions.push({
        entity: "task",
        id: task.id,
        title: (patch.title as string | undefined) ?? task.title,
        action: patch.status ? "transitioned" : "updated",
        ...(patch.status ? { from: task.status, to: patch.status as string } : {}),
        reason: upd.reason || changes.join(", "),
        applied: !dryRun,
      });
    }

    // 3. Apply guarded design lifecycle & decision convergence updates.
    const designById = new Map(probe.linkedDesigns.map(d => [d.designId, d]));
    for (const upd of plan.designUpdates) {
      const design = designById.get(upd.designId);
      if (!design || design.workflow.userLockedState) continue;
      const targetState = upd.targetState ? designLifecycleStateSchema.parse(upd.targetState) : undefined;
      const decisionUpdates = (upd.decisionUpdates ?? []).filter(du => {
        const current = design.workflow.decisions.find(d => d.id === du.decisionId);
        return Boolean(current && !isUserResolvedDecision(current));
      });
      const stateWillChange = Boolean(targetState && targetState !== design.workflow.state);
      if (!stateWillChange && !decisionUpdates.length && !(upd.convergeRemainingOpen && targetState === "delivered")) continue;

      const evidence: StateEvidence = {
        ...(turnId ? { turnId } : {}),
        ...(upd.evidenceQuote ? { quote: upd.evidenceQuote } : {}),
        ...(probe.git?.headCommit ? { commit: probe.git.headCommit } : {}),
        ...(probe.git ? { filesChanged: probe.git.changedFiles } : {}),
      };
      if (!dryRun) {
        const res = await canvasStore.reconcileDesignWorkflow(
          design.dir,
          design.slug,
          {
            ...(targetState ? { targetState } : {}),
            actor: "reconciler",
            reason: upd.reason,
            evidence,
            ...(targetState === "delivered" ? {
              delivery: {
                ...(probe.git?.headCommit ? { commit: probe.git.headCommit } : {}),
                ...(probe.git?.branch ? { branch: probe.git.branch } : {}),
                summary: upd.reason,
              },
            } : {}),
            decisionUpdates: decisionUpdates.map(du => ({
              decisionId: du.decisionId,
              status: du.status,
              ...(du.chosenOptionId !== undefined ? { chosenOptionId: du.chosenOptionId } : {}),
              resolutionNote: du.resolutionNote,
              ...(du.evidenceQuote ? { evidence: { ...evidence, quote: du.evidenceQuote } } : {}),
            })),
            convergeRemainingOpen: Boolean(upd.convergeRemainingOpen && targetState === "delivered"),
          },
          nowIso,
          design.key,
          this.env(),
        ).catch(() => null);
        if (!res?.changed) continue;
      }
      actions.push({
        entity: "design",
        id: design.designId,
        title: design.title,
        action: stateWillChange ? "transitioned" : "converged",
        from: design.workflow.state,
        to: targetState ?? design.workflow.state,
        reason: upd.reason,
        applied: !dryRun,
      });
    }
  }

  /** Cancels pending debounce timers and waits for in-flight runs during plugin unload. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.rerunQueued.clear();
    this.lastHeadByWorkspace.clear();
    await Promise.allSettled([...this.inFlight.values()]);
  }
}
