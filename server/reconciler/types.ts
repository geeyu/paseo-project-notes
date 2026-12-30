import { z } from "zod";
import type { AnalyzeInput } from "../../shared/analyze";
import { extractDesignAuthorityTarget, isDuplicateLinkedDesignRef, sanitizeAuthorityRefs } from "../../shared/authority-refs";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import {
  statusSchema,
  taskSnapshotSchema,
  workTypeSchema,
  type BoardItem,
  type LockableTaskField,
  type TaskSnapshot,
  type TaskStatus,
} from "../../shared/schema";
import type { TurnDigestTimelineData } from "../../shared/space-checklist-schema";
import type { AnalyzeAgentHandle, AnalyzeAgentRequest } from "../analyze";
import type { LinkStore } from "../links";
import type { PaseoHostGateway } from "../paseo-host-gateway";
import type { WorkspaceStateBus } from "../state-bus";
import type { BoardStore } from "../store";
import type { TaxonomyStore } from "../taxonomy";
import type { PaseoWorkspaceSyncHost } from "../workspace-sync";

export type Paseo = PaseoWorkspaceSyncHost;

export interface ReconcilerPaseoRuntime {
  workspaces?: {
    list?: (opts?: unknown) => Promise<{
      entries?: Array<{
        id: string;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
        projectId?: string | null;
        metadata?: Record<string, unknown> | null;
      }>;
    }>;
    ref?: (id: string) => {
      directory?: string | null;
      current?: () => {
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
        projectId?: string | null;
        metadata?: Record<string, unknown> | null;
      } | null;
      refresh?: () => Promise<{
        workspaceDirectory?: string | null;
        directory?: string | null;
        projectRootPath?: string | null;
        projectId?: string | null;
        metadata?: Record<string, unknown> | null;
      } | null | undefined>;
      metadata?: Record<string, unknown> | null;
    } | null | undefined;
  };
  agents?: {
    list?: (opts?: unknown) => Promise<{
      entries?: Array<{
        agent: {
          id: string;
          workspaceId?: string | null;
          cwd?: string | null;
          background?: boolean;
          status?: string | null;
          labels?: Record<string, string> | null;
          updatedAt?: string | null;
          metadata?: Record<string, unknown> | null;
        };
      }>;
    }>;
    ref?: (id: string) => {
      metadata?: Record<string, unknown> | null;
      current?: () => {
        status?: string | null;
        cwd?: string | null;
        labels?: Record<string, string> | null;
        metadata?: Record<string, unknown> | null;
      } | null;
      refresh?: () => Promise<unknown> | unknown;
      get?: () => Promise<unknown> | unknown;
      timeline?: { refetch?: (opts: unknown) => unknown; append?: (item: unknown) => Promise<unknown> };
      setMetadata?: (patch: Record<string, unknown>) => Promise<unknown>;
    } | null | undefined;
    create?: (req: AnalyzeAgentRequest) => Promise<AnalyzeAgentHandle | null>;
  };
}

export const DEFAULT_DEBOUNCE_MS = 2_500;
export const GIT_TIMEOUT_MS = 2_500;
export const AUTO_LLM_TIMEOUT_MS = 30_000;
export const MANUAL_LLM_TIMEOUT_MS = 45_000;
export const MAX_TRANSCRIPT_CHARS = 6_400;
export const MAX_ERROR_CHARS = 380;

export const EXPLICIT_SIGNAL_RE =
  /拍板|定稿|确认了|没问题.*(?:开始|开干|施工|写代码|实施)|按方案|开干|开始施工|开始写|上线了|已上线|发版|发测试|验收通过|合并|收工|写交接|交接|入板|建卡|记进看板|approve|lgtm|ship it|merged|delivered/i;

export const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__\/.*|.*(?:\.(?:test|spec)\.[^/]+|_test\.go|_test\.py|test_[^/]+\.py|Tests?\.(?:java|kt|cs|swift)))$/i;

export const TEST_SKIP_LINE_RE =
  /(?:\b(?:it|test|describe|suite|context|specify)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bt\.Skip(?:f|Now)?\s*\(|@pytest\.mark\.skip\b|unittest\.skip\b|#\[ignore\])/i;

export const DOC_OR_RESEARCH_RE =
  /(?:^|\b)(?:docs?|documentation|research|spike|investigation|rfc|design-only)(?:\b|$)|调研|文档|方案调研|设计评审/i;

export const READ_ONLY_TOOL_RE =
  /^(?:read_file|view_file|read|cat|grep|grep_search|find|find_by_name|list_dir|list|ls|glob|search|tree|pm_overview|pm_query|pm_get|web_search|read_url|search_web)$/i;

export interface GitProbe {
  branch: string | null;
  headCommit: string | null;
  changedFiles: number;
  changedPaths: string[];
  recentCommits?: string[];
  repoName: string | null;
}

export interface TurnExcerpt {
  role: "user" | "assistant";
  text: string;
}

/** Zero-token deterministic verification facts gathered prior to Stage 2B LLM reconciliation. */
export interface DeterministicVerificationFacts {
  hasEffectiveCodeChange: boolean;
  hasNewCommit: boolean;
  hasGitDiff: boolean;
  lastToolCallFailed: boolean;
  /** Whether the latest execution/verification tool call (bash/exec/test/build/edit) failed; never cleared by read-only tools. */
  lastExecFailed: boolean;
  lastFailureDetail: string | null;
  deletedTestFiles: string[];
  addedTestSkips: Array<{ file: string; line: string }>;
  expectsCodeChangeLabel: boolean | null;
}

export interface LinkedDesignProbe {
  designId: string;
  key: string;
  slug: string;
  dir: string;
  title: string;
  workflow: DesignWorkflowFile;
}

export interface WorkspaceProbe {
  workspaceId: string;
  agentId: string | null;
  agentLabels?: Record<string, string> | null;
  agentMetadata?: Record<string, unknown> | null;
  workspaceMetadata?: Record<string, unknown> | null;
  skippedBotSession?: boolean;
  cwd: string | null;
  repoId: string | null;
  git: GitProbe | null;
  commitChanged: boolean;
  deterministicFacts?: DeterministicVerificationFacts;
  excerpts: TurnExcerpt[];
  linkedTasks: BoardItem[];
  linkedDesigns: LinkedDesignProbe[];
}

export interface PoolSummary {
  id: string;
  name: string;
  repoIds: string[];
}

export interface WorkspaceRunOutcome {
  taskTransitions: TurnDigestTimelineData["taskTransitions"];
  designTransitions: TurnDigestTimelineData["designTransitions"];
  newSummaryText: string | null;
}

export const llmDecisionUpdateSchema = z.object({
  decisionId: z.string().min(1).max(64),
  status: z.enum(["resolved", "converged", "dropped"]),
  chosenOptionId: z.string().max(64).nullable().optional(),
  resolutionNote: z.string().min(1).max(400),
  evidenceQuote: z.string().max(300).optional(),
});

export const llmDesignUpdateSchema = z.object({
  designId: z.string().min(1).max(260),
  targetState: z.enum(["implementing", "delivered"]).nullable().optional(),
  reason: z.string().min(1).max(400),
  evidenceQuote: z.string().max(300).optional(),
  convergeRemainingOpen: z.boolean().optional(),
  decisionUpdates: z.array(llmDecisionUpdateSchema).max(20).optional(),
});

export const llmSnapshotSchema = z.object({
  goal: z.string().max(300).optional(),
  authorityRefs: z.array(z.string().max(240)).max(8).optional().describe("Human-readable PRD/spec docs (.md, spec/*.yaml, .proto), external URLs (https://), or viking:// URIs ONLY. NEVER pass source code files (.ts/.tsx/.go/.py) or git commits."),
  completed: z.array(z.string().max(240)).max(6).optional(),
  nextSteps: z.array(z.string().max(240)).max(6).optional(),
  pitfalls: z.array(z.string().max(240)).max(4).optional(),
  verified: z.string().max(300).optional(),
});

export const llmTaskUpdateSchema = z.object({
  taskId: z.string().uuid(),
  title: z.string().trim().min(1).max(160).optional(),
  poolId: z.string().max(512).nullable().optional(),
  status: statusSchema.optional(),
  workType: workTypeSchema.optional(),
  autoSummary: z.string().max(300).optional(),
  snapshot: llmSnapshotSchema.optional(),
  reason: z.string().max(300).optional(),
});

export const llmTaskCreateSchema = z.object({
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
  summaryText: z.string().max(400).optional(),
  taskUpdates: z.array(llmTaskUpdateSchema).max(10).default([]),
  designUpdates: z.array(llmDesignUpdateSchema).max(10).default([]),
});
export type ReconcilePlan = z.infer<typeof reconcilePlanSchema>;

export const RECONCILE_OUTPUT_SCHEMA: Record<string, unknown> = (() => {
  const { $schema: _schema, ...json } = z.toJSONSchema(reconcilePlanSchema, {
    target: "draft-07",
    io: "output",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  return json;
})();

export type SemanticPlanResult =
  | { status: "applied"; plan: ReconcilePlan }
  | { status: "unavailable"; error: string }
  | { status: "failed"; error: string }
  | { status: "skipped"; error?: string };

export interface ReconcilerDeps {
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  stateBus?: WorkspaceStateBus;
  designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  hostGateway?: PaseoHostGateway;
  env?: Record<string, string | undefined>;
  now?: () => number;
  debounceMs?: number;
  resolveAgent?: (paseo: Paseo) => Promise<AnalyzeInput["agent"] | undefined>;
  createBackgroundAgent?: (paseo: Paseo, req: AnalyzeAgentRequest) => Promise<AnalyzeAgentHandle | null>;
  probeGit?: (cwd: string) => Promise<GitProbe | null>;
  /** Optional deterministic verification probe override for testing without real git/timeline fixtures. */
  probeDeterministicFacts?: (probe: WorkspaceProbe) => Promise<Partial<DeterministicVerificationFacts> | null | undefined>;
  /** Optional custom planner override for deterministic testing without spawning a background LLM. */
  planWithLlm?: (probe: WorkspaceProbe, pools: ReadonlyArray<PoolSummary>, paseo?: Paseo) => Promise<ReconcilePlan | null>;
  /** Optional launch record lookup so legacy launch-only bindings are also visible during reconciliation. */
  launchTaskIdsForWorkspace?: (workspaceId: string) => Promise<string[]>;
  /** Optional task transition callback (e.g. TaskLifecycle) invoked whenever reconciliation transitions or undoes a task status. */
  onTaskTransition?: (event: { itemId: string; previousStatus: TaskStatus; nextStatus: TaskStatus; paseo?: Paseo }) => void;
}

export type StateReconcilerDeps = ReconcilerDeps;

export function clipError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const chars = Array.from(text.trim());
  return chars.length <= MAX_ERROR_CHARS ? text.trim() : `${chars.slice(0, MAX_ERROR_CHARS - 1).join("")}…`;
}

export function lockedSetOf(task: BoardItem): Set<LockableTaskField> {
  return new Set(task.lockedFields ?? []);
}

export function mergeSnapshot(
  existing: TaskSnapshot | null | undefined,
  incoming: z.infer<typeof llmSnapshotSchema> | undefined,
  git: GitProbe | null,
  designIds: readonly string[],
  nowIso: string,
): TaskSnapshot | null {
  if (!incoming && !git && !existing) return null;
  // Designs live on the entity link graph (`links.task_designs` -> top Design card), never duplicated into `authorityRefs`.
  // Strip any legacy source-code paths, bare commit strings, and redundant design refs already linked to this task.
  const linkedDesignIdentities = designIds.map(id => {
    const parsed = extractDesignAuthorityTarget(id);
    if (parsed) return { key: parsed.key, slug: parsed.slug };
    const [k, s] = id.includes("/") ? id.split("/", 2) : [null, id];
    return { key: k || null, slug: s || id };
  });
  const { kept: sanitizedRefs } = sanitizeAuthorityRefs([
    ...(existing?.authorityRefs ?? []),
    ...(incoming?.authorityRefs ?? []),
  ]);
  const dedupedRefs = sanitizedRefs.filter(ref => !isDuplicateLinkedDesignRef(ref, linkedDesignIdentities));
  return taskSnapshotSchema.parse({
    updatedAt: nowIso,
    ...(incoming?.goal ?? existing?.goal ? { goal: incoming?.goal ?? existing?.goal } : {}),
    ...(dedupedRefs.length > 0 ? { authorityRefs: dedupedRefs } : {}),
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
