import { randomUUID } from "node:crypto";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { effectiveItemPoolId, sanitizeDisplayTitle } from "../shared/display-labels";
import { NO_REPO_ID, type LaunchReceipt, type LaunchRecord, type OrchestrateInput } from "../shared/launch";
import { AGENT_META_KEYS } from "../shared/space-checklist-schema";
import type { WorkflowConfig } from "../shared/workflows";
import { AdminService, resolveTaskId, type AdminContext, type AdminServiceDeps } from "./admin-service";
import { keyFromDirectory } from "./canvas/paths";
import { agentLabels } from "./canvas/repo";
import { resolvePluginDirs } from "./canvas/tools";
import { fetchDaemonWorkspace, invalidateDaemonWorkspaceCache } from "./daemon-rpc";
import type { DeferredSend } from "./deferred-send";
import { checkWorkspaceArchiveSafety, type GitWorkspaceCheckResult } from "./git-gate";
import type { LaunchService } from "./launch";
import { countActiveTasksForSpace } from "./lifecycle";
import type { LinkStore } from "./links";
import type { PromptStore } from "./prompt-store";
import { assertWorkspaceArchived, type SpacesService } from "./spaces";
import type { WorkspaceStateBus } from "./state-bus";
import type { BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";
import { withTimeout } from "./timeout";

type Paseo = PluginHandlerContext["paseo"];

export const ORCHESTRATION_TOOL_NAMES = [
  "pm_dispatch",
  "pm_launch_status",
  "pm_space_action",
] as const;

export const LABEL_IM_CONNECTION = "im/connection";
export const LABEL_IM_SUBAGENT = "im/subagent";
export const LABEL_IM_POLICY_PROFILE = "im/policy-profile";
export const LABEL_PASEO_ROLE = "paseo.role";
export const LABEL_DISPATCH_DEPTH = "paseo.dispatch-depth";
export const LABEL_MANAGED_BY = "paseo.managed-by";
export const LABEL_ORCHESTRATOR_BOT_ID = "paseo.orchestrator-bot-id";
export const LABEL_NOTIFY_OWNER = "paseo.notify.owner";
export const LABEL_WAKE_OWNER = "paseo.wake.owner";
export const LABEL_TASK_REF = "paseo.task-ref";
export const LABEL_TASK_TITLE = "paseo.task-title";
export const LABEL_EXPECTS_CODE_CHANGE = "paseo.expects-code-change";

export const RESTRICTED_IM_POLICY_PROFILES = new Set(["ops_triage_readonly", "standard"]);

const DISPATCH_SETTLE_TIMEOUT_MS = 12_000;
const DISPATCH_POLL_INTERVAL_MS = 25;
const AGENT_INSPECT_TIMEOUT_MS = 3_000;
const STRICT_NONNEG_INT_RE = /^\d+$/;

export function isImSubagent(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  return Boolean(labels?.[LABEL_IM_SUBAGENT]?.trim());
}

export function isRestrictedImSession(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  if (!labels) return false;
  const profile = labels[LABEL_IM_POLICY_PROFILE]?.trim();
  // Fail closed unconditionally on restricted IM profiles regardless of any `paseo.role` label.
  return Boolean(profile && RESTRICTED_IM_POLICY_PROFILES.has(profile));
}

export function isBotControlSession(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  if (!labels) return false;
  return Boolean(labels[LABEL_IM_CONNECTION]?.trim()) || labels[LABEL_PASEO_ROLE] === "orchestrator";
}

export function isBotManagedWorker(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  if (!labels) return false;
  return labels[LABEL_MANAGED_BY] === "paseo-bot" || labels[LABEL_WAKE_OWNER] === "trigger-bus";
}

/**
 * Authoritative injection & runtime gate for orchestrator-only tools (P0-7 / P1-6 strict):
 * - caller must NOT be an IM subagent (`im/subagent`) or restricted IM profile (`ops_triage_readonly` / `standard`),
 * - caller must be an authorized orchestrator (`im/connection` or `paseo.role === "orchestrator"`), AND
 * - `paseo.dispatch-depth` must either be `undefined` (depth 0) OR strictly match `/^\d+$/` with numeric value `0`.
 *   Any `""`, `"   "`, `"-1"`, `"0.5"`, `"NaN"`, or `>= 1` fails closed (`false`).
 */
export function isAuthorizedOrchestrator(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  if (!labels) return false;
  if (isImSubagent(labels)) return false;
  if (isRestrictedImSession(labels)) return false;
  const hasIm = Boolean(labels[LABEL_IM_CONNECTION]?.trim());
  const isOrchestratorRole = labels[LABEL_PASEO_ROLE] === "orchestrator";
  if (!hasIm && !isOrchestratorRole) return false;
  if (!Object.prototype.hasOwnProperty.call(labels, LABEL_DISPATCH_DEPTH) || labels[LABEL_DISPATCH_DEPTH] === undefined) {
    return true;
  }
  const rawDepth = labels[LABEL_DISPATCH_DEPTH];
  if (typeof rawDepth !== "string" || !STRICT_NONNEG_INT_RE.test(rawDepth)) return false;
  return Number(rawDepth) === 0;
}

/** Synthesizes authoritative server-managed labels for a dispatched task session. Never trusts LLM input. */
export function buildManagedDispatchLabels(args: {
  callerLabels: Readonly<Record<string, string>>;
  itemId: string;
  taskTitle?: string | null;
  expectsCodeChange?: boolean;
}): Record<string, string> {
  const callerBotId = args.callerLabels[LABEL_IM_CONNECTION]?.trim() || null;
  const cleanTitle = sanitizeDisplayTitle(args.taskTitle, { allowPlaceholder: false, maxLength: 48 });
  return {
    ...(callerBotId
      ? {
          [LABEL_MANAGED_BY]: "paseo-bot",
          [LABEL_ORCHESTRATOR_BOT_ID]: callerBotId,
          [LABEL_NOTIFY_OWNER]: "paseo-bot",
        }
      : {}),
    [LABEL_WAKE_OWNER]: "trigger-bus",
    [LABEL_DISPATCH_DEPTH]: "1",
    [LABEL_TASK_REF]: args.itemId,
    ...(cleanTitle ? { [LABEL_TASK_TITLE]: cleanTitle } : {}),
    ...(args.expectsCodeChange !== undefined
      ? { [LABEL_EXPECTS_CODE_CHANGE]: args.expectsCodeChange ? "true" : "false" }
      : {}),
  };
}

// ---- Strict Zod input schemas (NEVER expose `labels` to the LLM) ---------------------

export const pmDispatchInputSchema = z.object({
  itemId: z.string().trim().min(1).max(160).optional().describe("Existing task UUID (or unique 8+ hex prefix) to dispatch"),
  createTask: z.object({
    title: z.string().trim().min(1).max(160),
    body: z.string().max(32_000).optional(),
    projectId: z.string().max(512).nullable().optional(),
    repoId: z.string().max(512).nullable().optional(),
    parentId: z.string().trim().min(1).max(160).nullable().optional(),
    workType: z.enum(["requirement", "bug", "chore"]).optional(),
    priority: z.enum(["normal", "high"]).optional(),
  }).optional().describe("Create a new task via AdminService first when itemId is omitted"),
  workflow: z.string().max(100).optional().describe("Workflow id (defaults to configured default workflow)"),
  stage: z.string().max(100).optional().describe("Workflow stage id"),
  profileId: z.string().max(512).optional().describe("Explicit Paseo agent profile id; defaults to ready antigravity (Gemini) profile"),
  repoId: z.string().max(512).optional().describe("Explicit Paseo repository id (or '__none__' for projectless)"),
  sourceProjectId: z.string().max(512).optional().describe("Board bucket projectId containing the task"),
  brief: z.string().max(4000).optional().describe("Additional dispatch brief appended to the initial prompt"),
  expectsCodeChange: z.boolean().optional().describe("Whether this task expects concrete code changes"),
}).refine(value => Boolean(value.itemId || value.createTask), {
  message: "Either itemId or createTask must be provided",
});

export const pmLaunchStatusInputSchema = z.object({
  launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/).optional().describe("Specific launchId to inspect"),
  itemId: z.string().trim().min(1).max(160).optional().describe("Filter launches by task UUID (or 8+ hex prefix)"),
  workspaceId: z.string().trim().min(1).max(512).optional().describe("Filter launches by Space workspaceId"),
});

export const pmSpaceActionInputSchema = z.object({
  action: z.enum(["followup", "archive", "restore", "cancel_queued"]).describe("Controlled Space lifecycle or follow-up action"),
  itemId: z.string().trim().min(1).max(160).optional().describe("Task UUID (or 8+ hex prefix) used to resolve launch/Space/agent"),
  launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/).optional().describe("Launch id used to resolve Space/agent or cancel a queued launch"),
  workspaceId: z.string().trim().min(1).max(512).optional().describe("Target Space workspaceId"),
  agentId: z.string().trim().min(1).max(200).optional().describe("Target agent id for followup or restore"),
  prompt: z.string().max(32_000).optional().describe("Message text for action='followup'"),
  activeTurnBehavior: z.enum(["queue", "steer"]).optional().describe("Delivery behavior when target agent has an active turn (default 'queue')"),
});

export interface OrchestrateNoteServerOptions {
  extraLabels?: Readonly<Record<string, string>>;
  preferredProvider?: string;
}

export interface CreateOrchestrationToolsOptions {
  /** Authoritative labels captured from `agent.open.before` for the calling session. */
  callerLabels?: Readonly<Record<string, string>>;
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  prompts: PromptStore;
  stateBus: WorkspaceStateBus;
  launches: LaunchService;
  spaces?: SpacesService;
  readWorkflowConfig?: () => Promise<WorkflowConfig>;
  designs?: {
    statusForWorkspace(
      wsId: string,
      cwdKey?: string | null,
    ): Promise<{ count: number; totalOpenDecisions?: number; design?: { openDecisions?: number } | null }>;
  };
  deferred?: DeferredSend;
  onTaskDone?: (itemId: string) => Promise<void>;
  onTaskTransition?: AdminServiceDeps["onTaskTransition"];
  extraAgentIdForWorkspace?: (workspaceId: string) => string | null;
  onDispatched?: (info: { workspaceId: string | null; agentId: string | null; itemId: string; title: string | null }) => void;
  onWorkspaceArchived?: (workspaceId: string) => void;
  onWorkspaceRestored?: (info: { workspaceId: string | null; agentId: string | null }) => void;
  resolveCliPath?: (paseo: unknown) => Promise<string | null>;
  orchestrateNote: (
    input: OrchestrateInput,
    paseo: Paseo,
    options?: OrchestrateNoteServerOptions,
  ) => Promise<LaunchReceipt>;
  /** Optional git check override for deterministic unit testing. */
  checkGit?: (cwd: string) => Promise<GitWorkspaceCheckResult>;
  now?: () => number;
}

interface LiveAgentSummary {
  id: string;
  workspaceId: string | null;
  status: string;
  title: string | null;
  archivedAt: string | null;
  pendingPermissionsCount: number;
  hasPermissionNeedsYou: boolean;
  labels?: Record<string, string>;
}

function ok(summary: string, data: unknown) {
  return { text: summary, structuredContent: data };
}

function fail(error: unknown, structuredContent?: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    text: message,
    isError: true,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

function parsePendingPermissionsCount(raw: Record<string, unknown>): { count: number; hasPermissionMeta: boolean } {
  const arrCount = Array.isArray(raw.pendingPermissions) ? raw.pendingPermissions.length : 0;
  const numCount = typeof raw.pendingPermissionCount === "number" && Number.isFinite(raw.pendingPermissionCount)
    ? Math.max(0, Math.trunc(raw.pendingPermissionCount))
    : 0;
  const status = typeof raw.status === "string" ? raw.status.toLowerCase() : "";
  const attention = typeof raw.attentionReason === "string"
    ? raw.attentionReason.toLowerCase()
    : (typeof raw.attention === "string" ? raw.attention.toLowerCase() : "");
  const meta = raw.metadata && typeof raw.metadata === "object"
    ? (raw.metadata as Record<string, unknown>)[AGENT_META_KEYS.NEEDS_YOU]
    : null;
  const metaObj = meta && typeof meta === "object" ? (meta as Record<string, unknown>) : null;
  const hasPermissionMeta =
    metaObj?.reason === "permission"
    && (typeof metaObj.count !== "number" || metaObj.count > 0);
  const metaCount = hasPermissionMeta && typeof metaObj?.count === "number" ? Math.max(1, Math.trunc(metaObj.count)) : 0;
  const statusPerm = status === "waiting_permission" || attention === "permission" ? 1 : 0;
  return {
    count: Math.max(arrCount, numCount, statusPerm, metaCount),
    hasPermissionMeta,
  };
}

/**
 * Unwraps `@getpaseo/client`'s `PaseoAgentRefetchResult` (`{ agent: PaseoAgent, project }`)
 * as well as direct `PaseoAgent` snapshots.
 */
function unwrapAgentSnapshot(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if ("agent" in obj) {
    return obj.agent && typeof obj.agent === "object"
      ? (obj.agent as Record<string, unknown>)
      : null;
  }
  return obj;
}

/** Rejects empty wrapper shells that lack every meaningful PaseoAgent runtime field. */
function hasMeaningfulAgentFields(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.status === "string"
    || typeof raw.workspaceId === "string"
    || typeof raw.provider === "string"
    || Array.isArray(raw.pendingPermissions)
    || typeof raw.pendingPermissionCount === "number"
    || raw.archivedAt !== undefined
  );
}

function toLiveAgentSummary(raw: Record<string, unknown>, fallbackId?: string): LiveAgentSummary | null {
  if (!hasMeaningfulAgentFields(raw)) return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id : (fallbackId ?? "");
  if (!id) return null;
  const { count, hasPermissionMeta } = parsePendingPermissionsCount(raw);
  return {
    id,
    workspaceId: typeof raw.workspaceId === "string" ? raw.workspaceId : null,
    status: typeof raw.status === "string" ? raw.status : "unknown",
    title: typeof raw.title === "string" ? raw.title : null,
    archivedAt: typeof raw.archivedAt === "string" ? raw.archivedAt : null,
    pendingPermissionsCount: count,
    hasPermissionNeedsYou: hasPermissionMeta,
    ...(raw.labels && typeof raw.labels === "object" ? { labels: { ...(raw.labels as Record<string, string>) } } : {}),
  };
}

async function listLiveAgentsMap(paseo: Paseo): Promise<Map<string, LiveAgentSummary>> {
  const out = new Map<string, LiveAgentSummary>();
  const api = paseo as unknown as {
    agents?: {
      list?: (opts?: unknown) => Promise<{ entries?: Array<{ agent?: Record<string, unknown> }> }>;
    };
  };
  if (typeof api.agents?.list !== "function") return out;
  try {
    const listed = await withTimeout(
      Promise.resolve(api.agents.list({ filter: { includeArchived: true }, page: { limit: 200 } })),
      AGENT_INSPECT_TIMEOUT_MS,
    );
    for (const entry of listed?.entries ?? []) {
      const ag = entry?.agent;
      if (!ag) continue;
      const summary = toLiveAgentSummary(ag);
      if (summary) out.set(summary.id, summary);
    }
  } catch { /* fallback to single-agent lookup */ }
  return out;
}

/**
 * Inspects live agent status and pending permissions safely:
 * 1. Calls `agents.ref(id).refresh()` and unwraps real `{ agent, project }` SDK shape;
 * 2. Falls back to `agents.ref(id).current()` when refresh returns null or an empty shell;
 * 3. Falls back to `agents.list({ filter: { includeArchived: true } })`.
 * Returns `null` when live state cannot be verified (callers MUST fail closed).
 */
async function inspectLiveAgent(paseo: Paseo, agentId: string): Promise<LiveAgentSummary | null> {
  const api = paseo as unknown as {
    agents?: {
      ref?: (id: string) => {
        current?: () => unknown;
        refresh?: () => Promise<unknown>;
      } | null | undefined;
    };
  };
  const ref = api.agents?.ref?.(agentId);
  if (ref) {
    try {
      const fresh = typeof ref.refresh === "function"
        ? await withTimeout(Promise.resolve(ref.refresh()), AGENT_INSPECT_TIMEOUT_MS).catch(() => null)
        : null;
      const unwrappedFresh = unwrapAgentSnapshot(fresh);
      if (unwrappedFresh) {
        const parsed = toLiveAgentSummary(unwrappedFresh, agentId);
        if (parsed) return parsed;
      }
      const unwrappedCurrent = unwrapAgentSnapshot(ref.current?.() ?? null);
      if (unwrappedCurrent) {
        const parsed = toLiveAgentSummary(unwrappedCurrent, agentId);
        if (parsed) return parsed;
      }
    } catch { /* fallback to list */ }
  }
  const listed = await listLiveAgentsMap(paseo);
  return listed.get(agentId) ?? null;
}

function mergeStrictCallerLabels(
  sessionLabels: Readonly<Record<string, string>> | undefined,
  runtimeLabels: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = {
    ...(runtimeLabels ?? {}),
    ...(sessionLabels ?? {}),
  };
  const candidates: string[] = [];
  if (sessionLabels && Object.prototype.hasOwnProperty.call(sessionLabels, LABEL_DISPATCH_DEPTH) && sessionLabels[LABEL_DISPATCH_DEPTH] !== undefined) {
    candidates.push(sessionLabels[LABEL_DISPATCH_DEPTH]!);
  }
  if (runtimeLabels && Object.prototype.hasOwnProperty.call(runtimeLabels, LABEL_DISPATCH_DEPTH) && runtimeLabels[LABEL_DISPATCH_DEPTH] !== undefined) {
    candidates.push(runtimeLabels[LABEL_DISPATCH_DEPTH]!);
  }
  if (candidates.length > 0) {
    let maxDepth = -Infinity;
    for (const raw of candidates) {
      // Fail-Closed: any malformed depth (empty, whitespace, negative, decimal, NaN) immediately wins.
      if (!STRICT_NONNEG_INT_RE.test(raw)) {
        merged[LABEL_DISPATCH_DEPTH] = raw;
        return merged;
      }
      const n = Number(raw);
      if (n > maxDepth) maxDepth = n;
    }
    if (Number.isFinite(maxDepth)) {
      merged[LABEL_DISPATCH_DEPTH] = String(maxDepth);
    }
  }
  return merged;
}

async function resolveAndVerifyCaller(
  agent: { id: string; workspaceId: string | null; parentAgentId?: string | null; background?: boolean; labels?: Record<string, string> },
  paseo: Paseo,
  sessionLabels?: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  if (agent.background || agent.parentAgentId) {
    throw new Error("FORBIDDEN_DISPATCH: Subagents and background agents are not allowed to invoke orchestration tools");
  }
  let runtimeLabels = agent.labels;
  if (!runtimeLabels && !sessionLabels) {
    runtimeLabels = await agentLabels(paseo, agent.workspaceId, agent.id).catch(() => ({}));
  }
  const effective = mergeStrictCallerLabels(sessionLabels, runtimeLabels);
  if (effective["paseo.parent-agent-id"] || isImSubagent(effective)) {
    throw new Error("FORBIDDEN_DISPATCH: Subagents are not allowed to invoke orchestration tools");
  }
  if (!isAuthorizedOrchestrator(effective)) {
    throw new Error(
      `FORBIDDEN_DISPATCH: Caller is not an authorized orchestrator or dispatch-depth != 0 (dispatch-depth=${effective[LABEL_DISPATCH_DEPTH] ?? "unset"})`,
    );
  }
  return effective;
}

async function waitForDispatchReceipt(
  launches: LaunchService,
  launchId: string,
  paseo: Paseo,
  initial: LaunchReceipt,
): Promise<LaunchReceipt> {
  const terminalStages = new Set<LaunchReceipt["stage"]>(["started", "queued", "rejected", "uncertain"]);
  if (terminalStages.has(initial.stage)) return initial;
  const deadline = Date.now() + DISPATCH_SETTLE_TIMEOUT_MS;
  let current = initial;
  while (!terminalStages.has(current.stage) && Date.now() < deadline) {
    await new Promise<void>(resolve => setTimeout(resolve, DISPATCH_POLL_INTERVAL_MS));
    const next = await launches.status(launchId, paseo).catch(() => null);
    if (!next) break;
    current = next;
  }
  return current;
}

/**
 * Controlled orchestration toolset injected ONLY into authorized top-level orchestrator sessions
 * (`im/connection` or `paseo.role === "orchestrator"`, with strict `paseo.dispatch-depth` unset or `"0"`).
 * Deliberately side-car to `AdminService` so offline CLI, MCP, and regular 12-tool dev agents remain untouched.
 */
export function createOrchestrationTools(options: CreateOrchestrationToolsOptions): AgentToolDefinition[] {
  function serviceFor(paseo: Paseo): AdminService {
    const api = paseo as unknown as {
      projects?: { list?: () => Promise<{ projects?: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string }> }> };
      workspaces?: { list?: (opts?: unknown) => Promise<{ entries?: Array<{ id: string; projectId?: string | null; name?: string | null; title?: string | null; workspaceDirectory?: string | null; projectRootPath?: string | null; status?: string | null }> }> };
    };
    return new AdminService({
      boards: options.boards,
      taxonomy: options.taxonomy,
      links: options.links,
      prompts: options.prompts,
      stateBus: options.stateBus,
      launches: options.launches,
      designs: options.designs,
      onTaskDone: options.onTaskDone,
      onTaskTransition: options.onTaskTransition,
      resolveCliPath: options.resolveCliPath ? () => options.resolveCliPath!(paseo) : undefined,
      now: options.now,
      loadRepos: async () => {
        const listed = await api?.projects?.list?.().catch(() => null);
        return (listed?.projects ?? []).map(p => ({ id: p.projectId, name: p.projectDisplayName, path: p.projectRootPath }));
      },
      loadWorkspaces: async () => {
        const listed = await api?.workspaces?.list?.({ page: { limit: 200 } }).catch(() => null);
        return (listed?.entries ?? []).flatMap(entry => {
          const cwd = entry.workspaceDirectory ?? entry.projectRootPath ?? "";
          if (!cwd) return [];
          return [{ workspaceId: entry.id, projectId: entry.projectId ?? null, name: entry.title ?? entry.name ?? null, cwd, status: entry.status ?? null }];
        });
      },
      resolvePluginDirs: () => resolvePluginDirs(paseo as Parameters<typeof resolvePluginDirs>[0]),
    });
  }

  async function resolveOptionalItemId(rawId: string | undefined): Promise<{ itemId: string; projectId: string; item: BoardItem } | null> {
    if (!rawId) return null;
    const found = await resolveTaskId(options.boards, rawId, { includeDeleted: false });
    return { itemId: found.item.id, projectId: found.projectId, item: found.item };
  }

  const pmDispatch = defineAgentTool({
    name: "pm_dispatch",
    title: "Dispatch a task into a managed Space",
    description:
      "Controlled orchestrator dispatch: optionally creates a task via AdminService, synthesizes server-enforced managed labels (dispatch-depth=1, wake/notify ownership), defaults to a ready antigravity (Gemini) profile when profileId is omitted, and launches or queues a Space session.",
    input: pmDispatchInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const callerLabels = await resolveAndVerifyCaller(
          agent as { id: string; workspaceId: string | null; parentAgentId?: string | null; background?: boolean; labels?: Record<string, string> },
          paseo,
          options.callerLabels,
        );

        let itemId: string;
        let sourceProjectId: string;
        let noteRepoId: string | null = null;
        let targetProjectId: string | null = null;
        let rawTaskTitle: string | null = null;
        let taskPoolId: string | null | undefined = undefined;

        const taxonomyData = await options.taxonomy?.read?.().catch(() => null);

        if (!input.itemId && input.createTask) {
          // P1-9: Fail early before creating an orphan task when expectsCodeChange=true targets a projectless Space.
          if (input.expectsCodeChange === true) {
            const preEffectiveRepoId = input.repoId ?? input.createTask.repoId ?? undefined;
            if (preEffectiveRepoId === NO_REPO_ID) {
              return fail(
                "VALIDATION_ERROR: expectsCodeChange=true cannot be dispatched to a projectless non-git workspace; specify a repoId or set expectsCodeChange=false.",
              );
            }
            if (!preEffectiveRepoId && !input.createTask.parentId) {
              const preProjectId = input.createTask.projectId ?? null;
              const prePool = preProjectId && preProjectId !== INBOX_PROJECT_ID && taxonomyData?.pools
                ? (taxonomyData.pools.find(p => p.id === preProjectId) ?? null)
                : null;
              const preIsProjectless =
                (Boolean(prePool) && prePool!.repoIds.length === 0)
                || (!prePool && (preProjectId === INBOX_PROJECT_ID || !preProjectId));
              if (preIsProjectless) {
                return fail(
                  "VALIDATION_ERROR: expectsCodeChange=true cannot be dispatched to a projectless non-git workspace; specify a repoId or set expectsCodeChange=false.",
                );
              }
            }
          }

          const adminCtx: AdminContext = {
            agentId: agent.id,
            workspaceId: null,
            parentAgentId: null,
            background: false,
            paseo: paseo as AdminContext["paseo"],
          };
          const created = await serviceFor(paseo).mutateTask({
            action: "create",
            title: input.createTask.title,
            body: input.createTask.body ?? "",
            ...(input.createTask.projectId !== undefined ? { projectId: input.createTask.projectId } : {}),
            ...(input.createTask.repoId !== undefined ? { repoId: input.createTask.repoId } : {}),
            ...(input.createTask.parentId !== undefined ? { parentId: input.createTask.parentId } : {}),
            ...(input.createTask.workType !== undefined ? { workType: input.createTask.workType } : {}),
            ...(input.createTask.priority !== undefined ? { priority: input.createTask.priority } : {}),
            bindCurrentSpace: false,
          }, adminCtx);
          if (!created.task) {
            throw new Error("Failed to create task before dispatch");
          }
          itemId = created.task.id;
          sourceProjectId = input.sourceProjectId ?? created.task.projectId;
          noteRepoId = created.task.repoId ?? null;
          targetProjectId = created.task.projectId;
          rawTaskTitle = created.task.title ?? input.createTask.title ?? null;
          taskPoolId = created.task.poolId;
        } else {
          const resolved = await resolveOptionalItemId(input.itemId);
          if (!resolved) {
            throw new Error("Either itemId or createTask must be provided");
          }
          itemId = resolved.itemId;
          sourceProjectId = input.sourceProjectId ?? resolved.projectId;
          noteRepoId = resolved.item.repoId ?? null;
          targetProjectId = resolved.projectId;
          rawTaskTitle = resolved.item.title ?? null;
          taskPoolId = resolved.item.poolId;
        }

        const effectivePoolId = effectiveItemPoolId({ poolId: taskPoolId, projectId: targetProjectId });
        const pool = effectivePoolId && taxonomyData?.pools
          ? (taxonomyData.pools.find(value => value.id === effectivePoolId) ?? null)
          : null;
        const poolName = pool
          ? sanitizeDisplayTitle(pool.name, { allowPlaceholder: true })
          : null;
        const cleanTaskTitle = sanitizeDisplayTitle(rawTaskTitle, { allowPlaceholder: false, maxLength: 48 });
        const receiptTitle = sanitizeDisplayTitle(rawTaskTitle, { allowPlaceholder: false, maxLength: 160 }) ?? cleanTaskTitle;
        const effectiveRepoId = input.repoId ?? noteRepoId ?? undefined;
        const isProjectlessTarget =
          effectiveRepoId === NO_REPO_ID
          || (
            !effectiveRepoId
            && (
              (Boolean(pool) && pool!.repoIds.length === 0)
              || (!pool && (targetProjectId === INBOX_PROJECT_ID || !targetProjectId))
            )
          );

        // P1-9: Reject code-change dispatch into projectless non-git workspaces.
        if (input.expectsCodeChange === true && isProjectlessTarget) {
          return fail(
            "VALIDATION_ERROR: expectsCodeChange=true cannot be dispatched to a projectless non-git workspace; specify a repoId or set expectsCodeChange=false.",
          );
        }

        // P1-3: Default projectless / design-stage dispatches to expectsCodeChange=false so StateReconciler never holds them back for missing git commits.
        const resolvedExpectsCodeChange =
          input.expectsCodeChange !== undefined
            ? input.expectsCodeChange
            : (isProjectlessTarget || input.stage === "design" ? false : undefined);

        const managedLabels = buildManagedDispatchLabels({
          callerLabels,
          itemId,
          taskTitle: rawTaskTitle,
          ...(resolvedExpectsCodeChange !== undefined ? { expectsCodeChange: resolvedExpectsCodeChange } : {}),
        });
        const launchId = `dispatch-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;

        // P1-1: `paseo.notify.owner` is persisted atomically by `LaunchService.run()` inside per-task
        // `workspaces.create({ metadata })` (and never overwrites shared Space workspace metadata).
        const accepted = await options.orchestrateNote(
          {
            launchId,
            sourceProjectId,
            itemId,
            projectId: targetProjectId ?? INBOX_PROJECT_ID,
            ...(effectiveRepoId ? { repoId: effectiveRepoId } : {}),
            ...(input.profileId ? { profileId: input.profileId } : {}),
            ...(input.workflow ? { workflow: input.workflow } : {}),
            ...(input.stage ? { stage: input.stage } : {}),
            ...(input.brief ? { brief: input.brief } : {}),
          },
          paseo,
          {
            extraLabels: managedLabels,
            ...(!input.profileId ? { preferredProvider: "antigravity" } : {}),
          },
        );

        const settled = await waitForDispatchReceipt(options.launches, launchId, paseo, accepted);
        const workspaceId = settled.workspaceId ?? accepted.workspaceId ?? null;
        const agentId = settled.agentId ?? accepted.agentId ?? null;

        const queued = settled.stage === "queued";
        const workflowStage = settled.workflowStage ?? input.stage ?? settled.stage;
        const status = settled.stage;
        if (status === "started" || status === "queued") {
          try {
            options.onDispatched?.({ workspaceId, agentId, itemId, title: cleanTaskTitle });
          } catch { /* lifecycle hook must never break dispatch receipt */ }
        }
        const message =
          status === "started"
            ? `Dispatched task ${itemId} into workspace ${workspaceId ?? "(pending)"} (agent ${agentId ?? "(pending)"}).`
            : status === "queued"
              ? `Task ${itemId} queued in workspace ${workspaceId ?? "(pending)"} waiting for a free concurrent slot.`
              : settled.error
                ? `Dispatch ${status}: ${settled.error}`
                : `Dispatch status for task ${itemId}: ${status}`;

        const receipt = {
          launchId,
          itemId,
          title: receiptTitle,
          poolName,
          stage: workflowStage,
          workspaceId,
          agentId,
          queued,
          status,
          message,
        };
        if (status === "rejected") {
          return fail(message, receipt);
        }
        return ok(JSON.stringify(receipt, null, 2), receipt);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmLaunchStatus = defineAgentTool({
    name: "pm_launch_status",
    title: "Inspect launch & live agent status",
    description:
      "Inspect launch records by launchId, itemId, or workspaceId, enriched with each target agent's live runtime status, pendingPermissionsCount, archivedAt, and queued flag.",
    input: pmLaunchStatusInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        await resolveAndVerifyCaller(
          agent as { id: string; workspaceId: string | null; parentAgentId?: string | null; background?: boolean; labels?: Record<string, string> },
          paseo,
          options.callerLabels,
        );

        await options.launches.reclaimQueued(paseo).catch(() => undefined);
        const resolvedItem = input.itemId
          ? await resolveTaskId(options.boards, input.itemId, { includeDeleted: true }).catch(() => null)
          : null;
        const filterItemId = resolvedItem?.item.id ?? input.itemId;

        let records: LaunchRecord[];
        if (input.launchId) {
          const [directReceipt, directRecord] = await Promise.all([
            options.launches.status(input.launchId, paseo),
            typeof options.launches.getRecordByLaunchId === "function"
              ? options.launches.getRecordByLaunchId(input.launchId)
              : options.launches.records().then(res => res.records.find(r => r.launchId === input.launchId) ?? null),
          ]);
          if (directRecord) {
            records = [{
              ...directRecord,
              ...(directReceipt ? {
                stage: directReceipt.stage,
                workspaceId: directReceipt.workspaceId ?? directRecord.workspaceId,
                agentId: directReceipt.agentId ?? directRecord.agentId,
                error: directReceipt.error,
              } : {}),
            }];
          } else if (directReceipt) {
            records = [{
              launchId: directReceipt.launchId,
              itemId: filterItemId ?? null,
              stage: directReceipt.stage,
              workspaceId: directReceipt.workspaceId,
              agentId: directReceipt.agentId,
              error: directReceipt.error,
              at: new Date((options.now ?? Date.now)()).toISOString(),
              archivedAt: null,
              ...(directReceipt.workflowStage ? { workflowStage: directReceipt.workflowStage } : {}),
            }];
          } else {
            records = [];
          }
        } else if (input.workspaceId && !filterItemId && typeof options.launches.inspectWorkspaceOwnership === "function") {
          const ownership = await options.launches.inspectWorkspaceOwnership(input.workspaceId);
          records = ownership.records;
        } else {
          const listed = await options.launches.records(filterItemId ? { itemId: filterItemId, paseo } : {});
          records = listed.records;
        }

        if (filterItemId) {
          records = records.filter(r => r.itemId === filterItemId);
        }
        if (input.workspaceId) {
          records = records.filter(r => r.workspaceId === input.workspaceId);
        }
        records = records.slice(0, 50);

        const liveAgents = await listLiveAgentsMap(paseo);
        const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
        const enriched = await Promise.all(records.map(async record => {
          let live = record.agentId ? (liveAgents.get(record.agentId) ?? null) : null;
          if (!live && record.agentId) {
            live = await inspectLiveAgent(paseo, record.agentId);
          }
          // P1-4: Surface UI-archived Spaces via daemon fallback when no live agent was found.
          let daemonArchivedAt: string | null = null;
          if (!live && !record.archivedAt && record.workspaceId && !isTestEnv) {
            const daemonWs = await fetchDaemonWorkspace(record.workspaceId).catch(() => null);
            if (daemonWs?.archivedAt) {
              daemonArchivedAt = daemonWs.archivedAt;
            }
          }
          const queued = record.stage === "queued";
          const archivedAt = live?.archivedAt ?? record.archivedAt ?? daemonArchivedAt ?? null;
          const status = live?.status ?? (queued ? "queued" : archivedAt ? "archived" : record.stage);
          const pendingPermissionsCount = live?.pendingPermissionsCount ?? 0;
          return {
            launchId: record.launchId,
            itemId: record.itemId,
            workspaceId: record.workspaceId,
            agentId: record.agentId,
            launchStage: record.stage,
            workflowStage: record.workflowStage ?? null,
            bound: Boolean(record.bound),
            error: record.error,
            at: record.at,
            status,
            pendingPermissionsCount,
            archivedAt,
            queued,
          };
        }));

        const data = {
          total: enriched.length,
          launches: enriched,
          ...(input.launchId ? { launch: enriched[0] ?? null } : {}),
        };
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmSpaceAction = defineAgentTool({
    name: "pm_space_action",
    title: "Follow up, safely archive, restore, or cancel queued Space sessions",
    description:
      "Perform controlled Space operations: followup (Fail-Closed when live agent status cannot be inspected or target has pendingPermissions; defaults to activeTurnBehavior='queue'), archive (verifies plugin ownership, forbids self/bound/external Spaces, checks active tasks and read-only Git/turn safety gate, never forces), restore, or cancel_queued.",
    input: pmSpaceActionInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        await resolveAndVerifyCaller(
          agent as { id: string; workspaceId: string | null; parentAgentId?: string | null; background?: boolean; labels?: Record<string, string> },
          paseo,
          options.callerLabels,
        );

        const resolvedItem = input.itemId
          ? await resolveTaskId(options.boards, input.itemId, { includeDeleted: true }).catch(() => null)
          : null;
        const resolvedItemId = resolvedItem?.item.id ?? input.itemId;

        // Avoid 500-record global truncation when locating the target launch record.
        let matchedRecord: LaunchRecord | undefined;
        if (input.launchId) {
          matchedRecord = typeof options.launches.getRecordByLaunchId === "function"
            ? (await options.launches.getRecordByLaunchId(input.launchId)) ?? undefined
            : (await options.launches.records()).records.find(r => r.launchId === input.launchId);
        } else if (resolvedItemId) {
          const itemRecords = (await options.launches.records({ itemId: resolvedItemId })).records;
          matchedRecord = itemRecords.find(r => !input.workspaceId || r.workspaceId === input.workspaceId);
        } else if (input.workspaceId && typeof options.launches.inspectWorkspaceOwnership === "function") {
          const wsOwn = await options.launches.inspectWorkspaceOwnership(input.workspaceId);
          matchedRecord = wsOwn.records.find(r => !r.archivedAt) ?? wsOwn.records[0];
        } else {
          const { records: allRecords } = await options.launches.records();
          matchedRecord = input.workspaceId
            ? allRecords.find(r => r.workspaceId === input.workspaceId && !r.archivedAt) ?? allRecords.find(r => r.workspaceId === input.workspaceId)
            : input.agentId
              ? allRecords.find(r => r.agentId === input.agentId)
              : undefined;
        }

        const targetLaunchId = input.launchId ?? matchedRecord?.launchId;
        const targetWorkspaceId = input.workspaceId ?? matchedRecord?.workspaceId ?? undefined;
        let targetAgentId = input.agentId ?? matchedRecord?.agentId ?? undefined;

        if (input.action === "followup") {
          const prompt = input.prompt?.trim() ?? "";
          if (!prompt) {
            return fail("VALIDATION_ERROR: followup requires a non-empty prompt");
          }
          if (!targetAgentId && targetWorkspaceId) {
            const liveMap = await listLiveAgentsMap(paseo);
            const candidate = [...liveMap.values()].find(
              a => a.workspaceId === targetWorkspaceId && !a.archivedAt && !a.labels?.["paseo.parent-agent-id"],
            );
            targetAgentId = candidate?.id ?? options.extraAgentIdForWorkspace?.(targetWorkspaceId) ?? undefined;
          }
          if (!targetAgentId) {
            return fail("NOT_FOUND: Unable to resolve target agentId for followup");
          }

          // P0-1 & P0-6: Inspect live agent with unwrapped `{ agent, project }` SDK payload; fail closed when unavailable.
          const liveAgent = await inspectLiveAgent(paseo, targetAgentId);
          if (!liveAgent) {
            return fail(
              `INSPECT_FAILED: Unable to verify live status or pending permissions for target agent ${targetAgentId}; refusing blind followup injection.`,
              {
                ok: false,
                action: "followup",
                blocked: true,
                reason: "inspect_failed",
                agentId: targetAgentId,
                workspaceId: targetWorkspaceId ?? null,
              },
            );
          }
          if (liveAgent.archivedAt) {
            return fail(`AGENT_ARCHIVED: Target agent ${targetAgentId} is archived; call restore first`);
          }
          if (liveAgent.pendingPermissionsCount > 0 || liveAgent.hasPermissionNeedsYou) {
            const pendingCount = Math.max(1, liveAgent.pendingPermissionsCount);
            return fail(
              `BLOCKED_PENDING_PERMISSION: Target agent ${targetAgentId} has ${pendingCount} pending permission approval(s). Message injection is blocked; escalate to the human user first.`,
              {
                ok: false,
                action: "followup",
                blocked: true,
                reason: "pending_permission",
                agentId: targetAgentId,
                workspaceId: targetWorkspaceId ?? liveAgent.workspaceId ?? null,
                pendingPermissionsCount: pendingCount,
                requiresHumanApproval: true,
              },
            );
          }

          const behavior = input.activeTurnBehavior ?? "queue";
          const messageId = `orchestrator-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
          const agentRef = (paseo as unknown as {
            agents?: {
              ref?: (id: string) => {
                send?: (text: string, opts?: { activeTurnBehavior?: "queue" | "steer" | "interrupt"; messageId?: string }) => Promise<unknown>;
              } | null | undefined;
            };
          }).agents?.ref?.(targetAgentId);

          let deliveryMode: "direct" | "deferred" = "direct";
          if (typeof agentRef?.send === "function") {
            try {
              await agentRef.send(prompt, { activeTurnBehavior: behavior, messageId });
            } catch (sendError) {
              if (behavior === "queue" && options.deferred) {
                await options.deferred.enqueue(
                  { agentId: targetAgentId, text: prompt, messageId, source: "pm_space_action" },
                  paseo as unknown as Parameters<DeferredSend["enqueue"]>[1],
                );
                deliveryMode = "deferred";
              } else {
                throw sendError;
              }
            }
          } else if (behavior === "queue" && options.deferred) {
            await options.deferred.enqueue(
              { agentId: targetAgentId, text: prompt, messageId, source: "pm_space_action" },
              paseo as unknown as Parameters<DeferredSend["enqueue"]>[1],
            );
            deliveryMode = "deferred";
          } else {
            throw new Error(`Target agent handle does not support send(): ${targetAgentId}`);
          }

          const receipt = {
            ok: true,
            action: "followup" as const,
            agentId: targetAgentId,
            workspaceId: targetWorkspaceId ?? liveAgent.workspaceId ?? null,
            messageId,
            activeTurnBehavior: behavior,
            deliveryMode,
          };
          return ok(JSON.stringify(receipt, null, 2), receipt);
        }

        if (input.action === "archive") {
          if (!targetWorkspaceId) {
            return fail("VALIDATION_ERROR: archive requires workspaceId (or a launchId/itemId linked to a Space)");
          }

          // P0-2a: Never allow archiving the caller's own workspace.
          if (agent.workspaceId && targetWorkspaceId === agent.workspaceId) {
            return fail(
              `FORBIDDEN_ARCHIVE: Refusing to archive caller's own workspace ${targetWorkspaceId}.`,
              {
                ok: false,
                action: "archive" as const,
                blocked: true,
                reason: "self_workspace",
                workspaceId: targetWorkspaceId,
                requiresHumanConfirmation: true,
              },
            );
          }

          // P0-2b: Unbounded exact ownership lookup across ALL launches/*.json, spaces.json, and links.json.
          const ownership = typeof options.launches.inspectWorkspaceOwnership === "function"
            ? await options.launches.inspectWorkspaceOwnership(targetWorkspaceId)
            : {
                workspaceId: targetWorkspaceId,
                records: (await options.launches.records()).records.filter(r => r.workspaceId === targetWorkspaceId),
                hasBoundRecord: false,
                hasManagedJournal: false,
                isPluginManaged: false,
                spaceEntry: null,
                linkedTaskIds: [],
              };

          if (!ownership.isPluginManaged) {
            return fail(
              `FORBIDDEN_ARCHIVE: Workspace ${targetWorkspaceId} is not a plugin-managed Space; refusing to archive external or unmanaged workspaces.`,
              {
                ok: false,
                action: "archive" as const,
                blocked: true,
                reason: "unmanaged_workspace",
                workspaceId: targetWorkspaceId,
                bound: ownership.hasBoundRecord,
                requiresHumanConfirmation: true,
              },
            );
          }

          if (ownership.hasBoundRecord || matchedRecord?.bound === true) {
            return fail(
              `ARCHIVE_BLOCKED: Workspace ${targetWorkspaceId} has manually bound task/space record(s) (bound=true); automated archiving is forbidden.`,
              {
                ok: false,
                action: "archive" as const,
                blocked: true,
                reason: "bound_workspace",
                workspaceId: targetWorkspaceId,
                bound: true,
                reasons: ["Workspace is manually bound (bound=true); automated archiving is forbidden"],
                requiresHumanConfirmation: true,
              },
            );
          }

          // P1-1 / P1-5: Refuse archiving shared Spaces while any active (non-done) task remains,
          // and refuse archiving multi-task per-task Spaces while any linked task remains unfinished.
          if (ownership.spaceEntry || ownership.linkedTaskIds.length > 1) {
            const activeTasks: Array<{ id: string; title: string; status: string }> = [];
            if (ownership.linkedTaskIds.length > 0 && typeof options.boards?.getItemsByIds === "function") {
              const found = await options.boards.getItemsByIds(ownership.linkedTaskIds, { includeDeleted: false }).catch(() => new Map());
              for (const entry of found.values()) {
                if (entry.item.kind === "task" && entry.item.deletedAt === null && entry.item.status !== "done") {
                  activeTasks.push({ id: entry.item.id, title: entry.item.title, status: entry.item.status });
                }
              }
            }
            if (ownership.spaceEntry && activeTasks.length === 0) {
              const wfConfig = options.readWorkflowConfig ? await options.readWorkflowConfig().catch(() => null) : null;
              if (wfConfig && wfConfig.space.mode !== "per-task" && typeof options.boards?.readAll === "function") {
                const allBoards = await options.boards.readAll().catch(() => []);
                const activeCount = countActiveTasksForSpace(
                  ownership.spaceEntry,
                  allBoards,
                  wfConfig.space.mode,
                  new Set(ownership.linkedTaskIds),
                );
                if (activeCount > 0) {
                  return fail(
                    `ARCHIVE_BLOCKED: Shared Space ${targetWorkspaceId} still has ${activeCount} active task(s); complete or reassign them before archiving.`,
                    {
                      ok: false,
                      action: "archive" as const,
                      blocked: true,
                      reason: "active_tasks_remain",
                      workspaceId: targetWorkspaceId,
                      activeTaskCount: activeCount,
                      requiresHumanConfirmation: true,
                    },
                  );
                }
              }
            }
            if (activeTasks.length > 0) {
              const label = ownership.spaceEntry ? "Shared Space" : "Space";
              return fail(
                `ARCHIVE_BLOCKED: ${label} ${targetWorkspaceId} still has ${activeTasks.length} active task(s): ${activeTasks.map(t => `${t.title} (${t.status})`).join(", ")}.`,
                {
                  ok: false,
                  action: "archive" as const,
                  blocked: true,
                  reason: "active_tasks_remain",
                  workspaceId: targetWorkspaceId,
                  activeTasks,
                  requiresHumanConfirmation: true,
                },
              );
            }
          }

          const safety = await checkWorkspaceArchiveSafety({
            workspaceId: targetWorkspaceId,
            bound: false,
            paseo: paseo as unknown as Parameters<typeof checkWorkspaceArchiveSafety>[0]["paseo"],
            records: ownership.records,
            ...(options.checkGit ? { checkGit: options.checkGit } : {}),
          });

          if (!safety.safe) {
            const payload = {
              ok: false,
              action: "archive" as const,
              blocked: true,
              workspaceId: targetWorkspaceId,
              cwd: safety.cwd,
              bound: safety.bound,
              reasons: safety.reasons,
              dirtyFiles: safety.git?.dirtyFiles ?? [],
              untrackedFiles: safety.git?.untrackedFiles ?? [],
              unpushedCommits: safety.git?.unpushedCommits ?? [],
              compareRef: safety.git?.compareRef ?? null,
              stashCount: safety.git?.stashCount ?? 0,
              stashes: safety.git?.stashes ?? [],
              activeTurnAgents: safety.activeTurnAgents,
              requiresHumanConfirmation: true,
            };
            return fail(
              `ARCHIVE_BLOCKED: Refused to archive workspace ${targetWorkspaceId} without human confirmation: ${safety.reasons.join("; ")}`,
              payload,
            );
          }

          // P0-8: Block archiving if open design decisions await human resolution.
          if (typeof options.designs?.statusForWorkspace === "function") {
            const cwdKey = safety.cwd && !safety.cwd.startsWith("pn:") ? keyFromDirectory(safety.cwd) : null;
            const designStatus = await options.designs
              .statusForWorkspace(targetWorkspaceId, cwdKey)
              .catch(() => null);
            const openDecisions =
              typeof designStatus?.totalOpenDecisions === "number"
                ? designStatus.totalOpenDecisions
                : (typeof designStatus?.design?.openDecisions === "number" ? designStatus.design.openDecisions : 0);
            if (openDecisions > 0) {
              return fail(
                `ARCHIVE_BLOCKED: Workspace ${targetWorkspaceId} has ${openDecisions} open design decision(s) awaiting human resolution; refusing to archive without confirmation.`,
                {
                  ok: false,
                  action: "archive" as const,
                  blocked: true,
                  reason: "open_design_decisions",
                  workspaceId: targetWorkspaceId,
                  openDecisions,
                  requiresHumanConfirmation: true,
                },
              );
            }
          }

          // Never pass `{ force: true }` here: daemon-level checks remain active as an additional safety net.
          let archivedAt = new Date((options.now ?? Date.now)()).toISOString();
          try {
            if (ownership.spaceEntry && options.spaces) {
              const archivedPages = ownership.records.filter(r => r.agentId && !r.bound).length;
              const archivedSpace = await options.spaces.archiveSpace(
                paseo,
                { key: ownership.spaceEntry.key },
                "orchestrator-archive",
                archivedPages,
              );
              archivedAt = archivedSpace?.updatedAt ?? archivedAt;
            } else {
              const archiveResult = await paseo.workspaces.ref(targetWorkspaceId).archive();
              if (!archiveResult.error && !archiveResult.archivedAt) {
                const warningMessages = (archiveResult.warnings ?? [])
                  .map(w => w.message.trim())
                  .filter(Boolean);
                const detail = warningMessages.join("; ") || "Workspace archive was blocked by warnings";
                return fail(
                  `ARCHIVE_BLOCKED: Workspace ${targetWorkspaceId} archive blocked by warnings: ${detail}`,
                  {
                    ok: false,
                    action: "archive" as const,
                    blocked: true,
                    reason: "archive_warnings",
                    workspaceId: targetWorkspaceId,
                    warnings: warningMessages.length > 0 ? warningMessages : [detail],
                    requiresHumanConfirmation: true,
                  },
                );
              }
              assertWorkspaceArchived(archiveResult);
              archivedAt = archiveResult.archivedAt ?? archivedAt;
            }
          } catch (archiveErr) {
            const errMsg = archiveErr instanceof Error ? archiveErr.message : String(archiveErr);
            const errObj = archiveErr && typeof archiveErr === "object"
              ? (archiveErr as { warnings?: unknown })
              : null;
            const hasWarningsField = Array.isArray(errObj?.warnings) && errObj.warnings.length > 0;
            const looksLikeArchiveWarnings =
              hasWarningsField
              || /archive(?:\s+was)?\s+blocked|blocked\s+by\s+warnings?|warnings?|未确认|未提交|设计决策/i.test(errMsg);
            if (looksLikeArchiveWarnings) {
              const warningList = hasWarningsField
                ? (errObj!.warnings as Array<{ message?: unknown } | string>)
                    .map(w => (typeof w === "string" ? w : typeof w?.message === "string" ? w.message : ""))
                    .map(s => s.trim())
                    .filter(Boolean)
                : [errMsg];
              return fail(
                `ARCHIVE_BLOCKED: Workspace ${targetWorkspaceId} archive blocked by warnings: ${errMsg}`,
                {
                  ok: false,
                  action: "archive" as const,
                  blocked: true,
                  reason: "archive_warnings",
                  workspaceId: targetWorkspaceId,
                  warnings: warningList.length > 0 ? warningList : [errMsg],
                  requiresHumanConfirmation: true,
                },
              );
            }
            throw archiveErr;
          }
          await options.launches.cancelQueuedInWorkspace(targetWorkspaceId).catch(() => undefined);
          for (const rec of ownership.records) {
            if (!rec.bound && !rec.archivedAt) {
              await options.launches.markArchived(rec.launchId, true).catch(() => undefined);
            }
          }
          // P0-5: Invalidate daemon workspace cache, notify host tracker, and emit stateBus launch event.
          invalidateDaemonWorkspaceCache(targetWorkspaceId);
          try {
            options.onWorkspaceArchived?.(targetWorkspaceId);
          } catch { /* lifecycle hook must never fail an already-committed archive */ }
          options.stateBus?.emit?.([targetWorkspaceId, "*"], "launch");
          const receipt = {
            ok: true,
            action: "archive" as const,
            workspaceId: targetWorkspaceId,
            archivedAt,
          };
          return ok(JSON.stringify(receipt, null, 2), receipt);
        }

        if (input.action === "restore") {
          const restored = await options.launches.restoreArchived({
            ...(targetLaunchId ? { launchId: targetLaunchId } : {}),
            ...(targetAgentId ? { agentId: targetAgentId } : {}),
            ...(targetWorkspaceId ? { workspaceId: targetWorkspaceId } : {}),
          });
          const payload = {
            ok: restored.restored,
            action: "restore" as const,
            restored: restored.restored,
            launchId: targetLaunchId ?? null,
            workspaceId: restored.workspaceId,
            agentId: restored.agentId,
          };
          if (!restored.restored) {
            return fail(`RESTORE_FAILED: Unable to restore archived Space or agent (workspaceId=${restored.workspaceId ?? "-"}, agentId=${restored.agentId ?? "-"})`, payload);
          }
          if (restored.workspaceId) {
            invalidateDaemonWorkspaceCache(restored.workspaceId);
            try {
              options.onWorkspaceRestored?.({ workspaceId: restored.workspaceId, agentId: restored.agentId });
            } catch { /* lifecycle hook must never fail an already-committed restore */ }
            options.stateBus?.emit?.([restored.workspaceId, "*"], "launch");
          }
          return ok(JSON.stringify(payload, null, 2), payload);
        }

        // action === "cancel_queued"
        let queuedLaunchId = input.launchId;
        if (!queuedLaunchId) {
          const candidateRecords = targetWorkspaceId && typeof options.launches.inspectWorkspaceOwnership === "function"
            ? (await options.launches.inspectWorkspaceOwnership(targetWorkspaceId)).records
            : (await options.launches.records(resolvedItemId ? { itemId: resolvedItemId } : {})).records;
          queuedLaunchId = candidateRecords.find(r =>
            r.stage === "queued"
            && (!resolvedItemId || r.itemId === resolvedItemId)
            && (!targetWorkspaceId || r.workspaceId === targetWorkspaceId),
          )?.launchId;
        }
        if (!queuedLaunchId) {
          return fail("NOT_FOUND: No queued launch found to cancel");
        }
        await options.launches.cancelQueued(queuedLaunchId);
        const payload = {
          ok: true,
          action: "cancel_queued" as const,
          launchId: queuedLaunchId,
        };
        return ok(JSON.stringify(payload, null, 2), payload);
      } catch (error) {
        return fail(error);
      }
    },
  });

  return [pmDispatch, pmLaunchStatus, pmSpaceAction];
}
