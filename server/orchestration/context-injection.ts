import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { BoardItem } from "../../shared/board";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import type { LaunchReceipt, OrchestrateInput } from "../../shared/launch";
import type { WorkflowConfig } from "../../shared/workflows";
import { AdminService, resolveTaskId, type AdminServiceDeps } from "../admin-service";
import { agentLabels } from "../canvas/repo";
import { resolvePluginDirs } from "../canvas/tools";
import type { DeferredSend } from "../deferred-send";
import type { GitWorkspaceCheckResult } from "../git-gate";
import type { LaunchService } from "../launch";
import type { LinkStore } from "../links";
import {
  LABEL_DISPATCH_DEPTH,
  LABEL_EXPECTS_CODE_CHANGE,
  LABEL_IM_CONNECTION,
  LABEL_IM_POLICY_PROFILE,
  LABEL_IM_SUBAGENT,
  LABEL_MANAGED_BY,
  LABEL_NOTIFY_OWNER,
  LABEL_ORCHESTRATOR_BOT_ID,
  LABEL_PARENT_AGENT_ID,
  LABEL_PASEO_ROLE,
  LABEL_TASK_REF,
  LABEL_TASK_TITLE,
  LABEL_WAKE_OWNER,
  RESTRICTED_IM_POLICY_PROFILES,
  isAuthorizedOrchestratorIdentity,
  isBotControlIdentity,
  isBotManagedWorkerIdentity,
  isImSubagentIdentity,
  isRestrictedImIdentity,
  parseAgentPendingPermissions,
  paseoHostGateway,
  type HostAgentSnapshot,
} from "../paseo-host-gateway";
import type { PromptStore } from "../prompt-store";
import type { SpacesService } from "../spaces";
import type { WorkspaceStateBus } from "../state-bus";
import type { BoardStore } from "../store";
import type { TaxonomyStore } from "../taxonomy";

export type Paseo = PluginHandlerContext["paseo"];

export const ORCHESTRATION_TOOL_NAMES = [
  "pm_dispatch",
  "pm_launch_status",
  "pm_space_action",
] as const;

export {
  LABEL_DISPATCH_DEPTH,
  LABEL_EXPECTS_CODE_CHANGE,
  LABEL_IM_CONNECTION,
  LABEL_IM_POLICY_PROFILE,
  LABEL_IM_SUBAGENT,
  LABEL_MANAGED_BY,
  LABEL_NOTIFY_OWNER,
  LABEL_ORCHESTRATOR_BOT_ID,
  LABEL_PARENT_AGENT_ID,
  LABEL_PASEO_ROLE,
  LABEL_TASK_REF,
  LABEL_TASK_TITLE,
  LABEL_WAKE_OWNER,
  RESTRICTED_IM_POLICY_PROFILES,
};

const DISPATCH_SETTLE_TIMEOUT_MS = 12_000;
const DISPATCH_POLL_INTERVAL_MS = 25;
const AGENT_INSPECT_TIMEOUT_MS = 3_000;
const STRICT_NONNEG_INT_RE = /^\d+$/;

export function isImSubagent(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  return isImSubagentIdentity(labels);
}

export function isRestrictedImSession(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  return isRestrictedImIdentity(labels);
}

export function isBotControlSession(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  return isBotControlIdentity(labels);
}

export function isBotManagedWorker(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  return isBotManagedWorkerIdentity(labels);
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
  return isAuthorizedOrchestratorIdentity(labels);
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

export interface CallerAgentContext {
  id: string;
  workspaceId: string | null;
  parentAgentId?: string | null;
  background?: boolean;
  labels?: Record<string, string>;
}

export interface LiveAgentSummary {
  id: string;
  workspaceId: string | null;
  status: string;
  title: string | null;
  archivedAt: string | null;
  pendingPermissionsCount: number;
  hasPermissionNeedsYou: boolean;
  labels?: Record<string, string>;
}

export function ok(summary: string, data: unknown) {
  return { text: summary, structuredContent: data };
}

export function fail(error: unknown, structuredContent?: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    text: message,
    isError: true,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

function toLiveAgentSummary(snapshot: HostAgentSnapshot): LiveAgentSummary {
  const { count, hasPermissionMeta } = parseAgentPendingPermissions(snapshot.raw);
  return {
    id: snapshot.id,
    workspaceId: snapshot.workspaceId,
    status: snapshot.status ?? "unknown",
    title: snapshot.title,
    archivedAt: snapshot.archivedAt,
    pendingPermissionsCount: count,
    hasPermissionNeedsYou: hasPermissionMeta,
    ...(snapshot.labels ? { labels: { ...snapshot.labels } } : {}),
  };
}

export async function listLiveAgentsMap(paseo: Paseo): Promise<Map<string, LiveAgentSummary>> {
  const out = new Map<string, LiveAgentSummary>();
  const listed = await paseoHostGateway.listAgents(paseo, {
    includeArchived: true,
    pageLimit: 200,
    timeoutMs: AGENT_INSPECT_TIMEOUT_MS,
    requireMeaningfulFields: true,
  });
  for (const agent of listed.agents) {
    out.set(agent.id, toLiveAgentSummary(agent));
  }
  return out;
}

/**
 * Inspects live agent status and pending permissions safely via `PaseoHostGateway`.
 * Returns `null` when live state cannot be verified (callers MUST fail closed).
 */
export async function inspectLiveAgent(paseo: Paseo, agentId: string): Promise<LiveAgentSummary | null> {
  const snap = await paseoHostGateway.inspectAgent(paseo, agentId, {
    timeoutMs: AGENT_INSPECT_TIMEOUT_MS,
    fallbackToList: true,
    includeArchivedInList: true,
    requireMeaningfulFields: true,
  });
  return snap ? toLiveAgentSummary(snap) : null;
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

export async function resolveAndVerifyCaller(
  agent: CallerAgentContext,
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
  if (effective[LABEL_PARENT_AGENT_ID] || isImSubagent(effective)) {
    throw new Error("FORBIDDEN_DISPATCH: Subagents are not allowed to invoke orchestration tools");
  }
  if (!isAuthorizedOrchestrator(effective)) {
    throw new Error(
      `FORBIDDEN_DISPATCH: Caller is not an authorized orchestrator or dispatch-depth != 0 (dispatch-depth=${effective[LABEL_DISPATCH_DEPTH] ?? "unset"})`,
    );
  }
  return effective;
}

export async function waitForDispatchReceipt(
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

export function createAdminServiceForPaseo(paseo: Paseo, options: CreateOrchestrationToolsOptions): AdminService {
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
      const projects = await paseoHostGateway.listProjects(paseo);
      return projects.map(p => ({ id: p.projectId, name: p.projectDisplayName, path: p.projectRootPath }));
    },
    loadWorkspaces: async () => {
      const listed = await paseoHostGateway.listWorkspaces(paseo, {
        pageLimit: 200,
        includeInternal: true,
        bypassCache: true,
      });
      return listed.workspaces.flatMap(entry => {
        const id = typeof entry.id === "string" ? entry.id : "";
        const cwd =
          (typeof entry.workspaceDirectory === "string" && entry.workspaceDirectory)
          || (typeof entry.projectRootPath === "string" && entry.projectRootPath)
          || "";
        if (!id || !cwd) return [];
        const projectId = typeof entry.projectId === "string" ? entry.projectId : null;
        const name =
          (typeof entry.title === "string" ? entry.title : null)
          ?? (typeof entry.name === "string" ? entry.name : null);
        const status = typeof entry.status === "string" ? entry.status : null;
        return [{ workspaceId: id, projectId, name, cwd, status }];
      });
    },
    resolvePluginDirs: () => resolvePluginDirs(paseo as Parameters<typeof resolvePluginDirs>[0]),
  });
}

export async function resolveOptionalItemId(
  boards: BoardStore,
  rawId: string | undefined,
): Promise<{ itemId: string; projectId: string; item: BoardItem } | null> {
  if (!rawId) return null;
  const found = await resolveTaskId(boards, rawId, { includeDeleted: false });
  return { itemId: found.item.id, projectId: found.projectId, item: found.item };
}
