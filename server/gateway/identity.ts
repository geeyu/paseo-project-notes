import { AGENT_META_KEYS } from "../../shared/space-checklist-schema";

// ---------------------------------------------------------------------------
// Canonical Identity Labels & Metadata Keys
// ---------------------------------------------------------------------------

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
export const LABEL_PARENT_AGENT_ID = "paseo.parent-agent-id";
export const META_BOT_WORKSPACE_KIND = "paseo-bot.kind";

export const RESTRICTED_IM_POLICY_PROFILES = new Set(["ops_triage_readonly", "standard"]);
export const MID_TURN_AGENT_STATUSES = new Set(["running", "initializing", "waiting", "waiting_permission"]);
export const ERROR_AGENT_STATUSES = new Set(["error", "failed"]);

const STRICT_NONNEG_INT_RE = /^\d+$/;
const MAX_NEEDS_YOU_COUNT = 100_000;

// ---------------------------------------------------------------------------
// Structural Paseo Host Interfaces (zero `@getpaseo/*` runtime dependency)
// ---------------------------------------------------------------------------

export interface PaseoHostWorkspaceHandle {
  directory?: string | null;
  metadata?: unknown;
  current?: () => unknown;
  refresh?: () => Promise<unknown> | unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setMetadata?: (patch: Record<string, any>) => Promise<unknown> | unknown;
}

export interface PaseoHostAgentHandle {
  metadata?: unknown;
  current?: () => unknown;
  refresh?: () => Promise<unknown> | unknown;
  get?: () => Promise<unknown> | unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setMetadata?: (patch: Record<string, any>) => Promise<unknown> | unknown;
  timeline?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    refetch?: (opts: any) => Promise<unknown> | unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    append?: (item: any) => Promise<unknown> | unknown;
  };
}

export interface PaseoHostLike {
  workspaces?: {
    get?: (workspaceId: string) => Promise<unknown> | unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    list?: (options?: any) => Promise<unknown> | unknown;
    setMetadata?: (workspaceId: string, patch: Record<string, unknown>) => Promise<unknown> | unknown;
    ref?: (workspaceId: string) => PaseoHostWorkspaceHandle | null | undefined;
  };
  agents?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    list?: (options?: any) => Promise<unknown> | unknown;
    ref?: (agentId: string) => PaseoHostAgentHandle | null | undefined;
  };
  projects?: {
    list?: () => Promise<unknown> | unknown;
  };
  timeline?: {
    emit?: (input: { agentId: string; kind: string; id?: string; data: unknown }) => Promise<unknown> | unknown;
  };
}

// ---------------------------------------------------------------------------
// Normalized Snapshots & Identity Types
// ---------------------------------------------------------------------------

export interface HostWorkspaceSnapshot {
  id: string;
  name: string | null;
  title: string | null;
  projectId: string | null;
  projectDisplayName: string | null;
  projectRootPath: string | null;
  workspaceDirectory: string | null;
  status: string | null;
  archivedAt: string | null;
  archivingAt: string | null;
  internal?: boolean;
  metadata: Record<string, unknown> | null;
  /** True when at least one host/daemon layer returned an actual workspace object. */
  found: boolean;
}

export interface HostAgentSnapshot {
  id: string;
  workspaceId: string | null;
  cwd: string | null;
  status: string | null;
  title: string | null;
  provider: string | null;
  archivedAt: string | null;
  background: boolean;
  parentAgentId: string | null;
  activeTurn: unknown;
  pendingPermissions?: unknown[];
  pendingPermissionCount?: number;
  attention: string | null;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown>;
  updatedAt: string | null;
  createdAt: string | null;
  lastUserMessageAt: string | null;
  raw: Record<string, unknown>;
}

export interface CachedAgentIdentity {
  isBotControl: boolean;
  isImSubagent: boolean;
  hasParentAgentId: boolean;
  isBotWorker: boolean;
}

export interface ResolvedAgentIdentity {
  isSubagentLike: boolean;
  isImSubagent: boolean;
  isBotControl: boolean;
  isBotWorker: boolean;
  hasParentAgentId: boolean;
}

export interface AgentPendingPermissionsInfo {
  count: number;
  hasExplicitPending: boolean;
  liveWaitingPermission: boolean;
  livePermissionCount: number;
  hasPermissionMeta: boolean;
  metaPermissionCount: number;
  hasErrorMeta: boolean;
}

// ---------------------------------------------------------------------------
// Pure Helpers
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function readMetaString(meta: Readonly<Record<string, unknown>> | null | undefined, key: string): string | null {
  return meta ? nonEmptyString(meta[key]) : null;
}

export function clampNeedsCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_NEEDS_YOU_COUNT, Math.trunc(value)));
}

export function extractStringLabels(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return Object.fromEntries(entries);
}

export function asHost(paseo: unknown): PaseoHostLike | null {
  return isRecord(paseo) ? (paseo as PaseoHostLike) : null;
}

export function extractEntries(listed: unknown): unknown[] | null {
  if (isRecord(listed)) {
    if (Array.isArray(listed.entries)) return listed.entries;
    if (Array.isArray(listed.agents)) return listed.agents;
    return null;
  }
  return Array.isArray(listed) ? listed : null;
}

// ---------------------------------------------------------------------------
// Unified Bot / IM / Orchestrator / Subagent Identity Predicates
// ---------------------------------------------------------------------------

/** True when workspace metadata marks a `paseo-bot` internal workspace (e.g. butler/chat/cron). */
export function isBotInternalWorkspaceMetadata(metadata: unknown): boolean {
  return isRecord(metadata) && Boolean(nonEmptyString(metadata[META_BOT_WORKSPACE_KIND]));
}

export function isImSubagentIdentity(
  labels: Readonly<Record<string, string>> | null | undefined,
  metadata?: Readonly<Record<string, unknown>> | null,
): boolean {
  return Boolean(labels?.[LABEL_IM_SUBAGENT]?.trim()) || Boolean(readMetaString(metadata, LABEL_IM_SUBAGENT));
}

export function isRestrictedImIdentity(
  labels: Readonly<Record<string, string>> | null | undefined,
  metadata?: Readonly<Record<string, unknown>> | null,
): boolean {
  const profile = labels?.[LABEL_IM_POLICY_PROFILE]?.trim() || readMetaString(metadata, LABEL_IM_POLICY_PROFILE);
  // Fail closed unconditionally on restricted IM profiles regardless of any `paseo.role` label.
  return Boolean(profile && RESTRICTED_IM_POLICY_PROFILES.has(profile));
}

export function isBotControlIdentity(
  labels: Readonly<Record<string, string>> | null | undefined,
  metadata?: Readonly<Record<string, unknown>> | null,
): boolean {
  if (labels && (Boolean(labels[LABEL_IM_CONNECTION]?.trim()) || labels[LABEL_PASEO_ROLE] === "orchestrator")) {
    return true;
  }
  return Boolean(readMetaString(metadata, LABEL_IM_CONNECTION)) || readMetaString(metadata, LABEL_PASEO_ROLE) === "orchestrator";
}

export function isBotManagedWorkerIdentity(
  labels: Readonly<Record<string, string>> | null | undefined,
  metadata?: Readonly<Record<string, unknown>> | null,
  workspaceMetadata?: Readonly<Record<string, unknown>> | null,
): boolean {
  if (labels && (labels[LABEL_MANAGED_BY] === "paseo-bot" || labels[LABEL_WAKE_OWNER] === "trigger-bus")) {
    return true;
  }
  if (readMetaString(metadata, LABEL_MANAGED_BY) === "paseo-bot" || readMetaString(metadata, LABEL_WAKE_OWNER) === "trigger-bus") {
    return true;
  }
  return readMetaString(workspaceMetadata, LABEL_NOTIFY_OWNER) === "paseo-bot";
}

export function isSubagentLike(agent: {
  background?: boolean | null;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}): boolean {
  if (agent.background || agent.parentAgentId) return true;
  if (agent.labels?.[LABEL_PARENT_AGENT_ID]?.trim()) return true;
  if (readMetaString(agent.metadata, LABEL_PARENT_AGENT_ID)) return true;
  if (isImSubagentIdentity(agent.labels, agent.metadata)) return true;
  return false;
}

/**
 * Authoritative injection & runtime gate for orchestrator-only tools (P0-7 / P1-6 strict):
 * - caller must NOT be an IM subagent (`im/subagent`) or restricted IM profile (`ops_triage_readonly` / `standard`),
 * - caller must be an authorized orchestrator (`im/connection` or `paseo.role === "orchestrator"`), AND
 * - `paseo.dispatch-depth` must either be `undefined` (depth 0) OR strictly match `/^\d+$/` with numeric value `0`.
 *   Any `""`, `"   "`, `"-1"`, `"0.5"`, `"NaN"`, or `>= 1` fails closed (`false`).
 */
export function isAuthorizedOrchestratorIdentity(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  if (!labels) return false;
  if (isImSubagentIdentity(labels)) return false;
  if (isRestrictedImIdentity(labels)) return false;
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

export function captureAgentIdentityFromLabels(
  labels: Readonly<Record<string, string>>,
): CachedAgentIdentity {
  return {
    isBotControl: isBotControlIdentity(labels),
    isImSubagent: isImSubagentIdentity(labels),
    hasParentAgentId: Boolean(labels[LABEL_PARENT_AGENT_ID]?.trim()),
    isBotWorker: isBotManagedWorkerIdentity(labels),
  };
}

export function classifyAgentIdentity(
  agent: {
    background?: boolean | null;
    parentAgentId?: string | null;
    labels?: Readonly<Record<string, string>> | null;
    metadata?: Readonly<Record<string, unknown>> | null;
  },
  cached?: CachedAgentIdentity,
): ResolvedAgentIdentity {
  const meta = isRecord(agent.metadata) ? agent.metadata : null;
  const hasParentAgentId = Boolean(
    agent.parentAgentId
    || agent.labels?.[LABEL_PARENT_AGENT_ID]?.trim()
    || readMetaString(meta, LABEL_PARENT_AGENT_ID)
    || cached?.hasParentAgentId,
  );
  const imSub = Boolean(isImSubagentIdentity(agent.labels, meta) || cached?.isImSubagent);
  const botControl = Boolean(isBotControlIdentity(agent.labels, meta) || cached?.isBotControl);
  const botWorker = Boolean(isBotManagedWorkerIdentity(agent.labels, meta) || cached?.isBotWorker);
  return {
    isSubagentLike: Boolean(agent.background || hasParentAgentId || imSub),
    isImSubagent: imSub,
    isBotControl: botControl,
    isBotWorker: botWorker,
    hasParentAgentId,
  };
}

// ---------------------------------------------------------------------------
// Agent & Workspace Normalization Helpers
// ---------------------------------------------------------------------------

/**
 * Unwraps `@getpaseo/client`'s `PaseoAgentRefetchResult` (`{ agent: PaseoAgent, project }`)
 * as well as direct `PaseoAgent` snapshots. Returns `null` when `{ agent: null }`.
 */
export function unwrapAgentRecord(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  if ("agent" in raw) {
    return isRecord(raw.agent) ? raw.agent : null;
  }
  return raw;
}

/** Rejects empty wrapper shells that lack every meaningful PaseoAgent runtime field (Fail-Closed). */
export function hasMeaningfulAgentFields(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.status === "string"
    || typeof raw.workspaceId === "string"
    || typeof raw.provider === "string"
    || Array.isArray(raw.pendingPermissions)
    || typeof raw.pendingPermissionCount === "number"
    || raw.archivedAt !== undefined
  );
}

export function normalizeHostAgent(
  raw: unknown,
  options?: { fallbackId?: string; requireMeaningfulFields?: boolean },
): HostAgentSnapshot | null {
  const candidate = unwrapAgentRecord(raw);
  if (!candidate) return null;
  if (options?.requireMeaningfulFields && !hasMeaningfulAgentFields(candidate)) return null;
  const id = nonEmptyString(candidate.id) ?? (options?.fallbackId ? nonEmptyString(options.fallbackId) : null);
  if (!id) return null;
  const labels = extractStringLabels(candidate.labels);
  const metadata = isRecord(candidate.metadata) ? candidate.metadata : undefined;
  const pendingPermissions = Array.isArray(candidate.pendingPermissions) ? candidate.pendingPermissions : undefined;
  const pendingPermissionCount =
    typeof candidate.pendingPermissionCount === "number" && Number.isFinite(candidate.pendingPermissionCount)
      ? clampNeedsCount(candidate.pendingPermissionCount)
      : undefined;
  return {
    id,
    workspaceId: nonEmptyString(candidate.workspaceId),
    cwd: nonEmptyString(candidate.cwd),
    status: typeof candidate.status === "string" ? candidate.status : null,
    title: nonEmptyString(candidate.title),
    provider: nonEmptyString(candidate.provider),
    archivedAt: nonEmptyString(candidate.archivedAt),
    background: Boolean(candidate.background),
    parentAgentId: nonEmptyString(candidate.parentAgentId),
    activeTurn: candidate.activeTurn,
    ...(pendingPermissions !== undefined ? { pendingPermissions } : {}),
    ...(pendingPermissionCount !== undefined ? { pendingPermissionCount } : {}),
    attention: nonEmptyString(candidate.attentionReason) ?? nonEmptyString(candidate.attention),
    ...(labels !== undefined ? { labels } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    updatedAt: nonEmptyString(candidate.updatedAt),
    createdAt: nonEmptyString(candidate.createdAt),
    lastUserMessageAt: nonEmptyString(candidate.lastUserMessageAt),
    raw: candidate,
  };
}

export function isAgentMidTurn(
  snapshot: Pick<HostAgentSnapshot, "status" | "activeTurn" | "pendingPermissions" | "pendingPermissionCount"> | null | undefined,
): boolean {
  if (!snapshot) return false;
  if (snapshot.activeTurn) return true;
  if ((snapshot.pendingPermissions?.length ?? 0) > 0) return true;
  if ((snapshot.pendingPermissionCount ?? 0) > 0) return true;
  const status = (snapshot.status ?? "").toLowerCase();
  return MID_TURN_AGENT_STATUSES.has(status);
}

export function isWorkspaceArchived(
  ws: { archivedAt?: string | null; archivingAt?: string | null; status?: string | null } | null | undefined,
): boolean {
  if (!ws) return false;
  return Boolean(ws.archivedAt || ws.archivingAt || ws.status === "archived");
}

export function parseAgentPendingPermissions(raw: Record<string, unknown>): AgentPendingPermissionsInfo {
  const pendingList = Array.isArray(raw.pendingPermissions) ? raw.pendingPermissions : null;
  const pendingNumRaw =
    typeof raw.pendingPermissionCount === "number" && Number.isFinite(raw.pendingPermissionCount)
      ? clampNeedsCount(raw.pendingPermissionCount)
      : null;
  const hasExplicitPending = pendingList !== null || pendingNumRaw !== null;
  const pendingLen = pendingList ? pendingList.length : 0;
  const pendingNum = pendingNumRaw ?? 0;
  const status = typeof raw.status === "string" ? raw.status.toLowerCase() : "";
  const attention = (nonEmptyString(raw.attentionReason) ?? nonEmptyString(raw.attention) ?? "").toLowerCase();

  const metaRoot = isRecord(raw.metadata) ? raw.metadata : null;
  const metaNeeds = metaRoot && isRecord(metaRoot[AGENT_META_KEYS.NEEDS_YOU])
    ? (metaRoot[AGENT_META_KEYS.NEEDS_YOU] as Record<string, unknown>)
    : null;
  const metaReason = metaNeeds ? nonEmptyString(metaNeeds.reason) : null;
  const metaCountRaw =
    metaNeeds && typeof metaNeeds.count === "number" && Number.isFinite(metaNeeds.count)
      ? clampNeedsCount(metaNeeds.count)
      : undefined;
  const hasPermissionMeta = metaReason === "permission" && (metaCountRaw === undefined || metaCountRaw > 0);
  const metaPermissionCount = hasPermissionMeta ? (metaCountRaw ?? 1) : 0;
  const hasErrorMeta = metaReason === "error" && (metaCountRaw === undefined || metaCountRaw > 0);

  const liveWaitingPermission =
    pendingLen > 0
    || pendingNum > 0
    || status === "waiting_permission"
    || status === "waiting"
    || attention === "permission";
  const livePermissionCount = liveWaitingPermission ? Math.max(1, pendingLen, pendingNum) : 0;
  const statusPerm = status === "waiting_permission" || attention === "permission" ? 1 : 0;

  return {
    count: Math.max(pendingLen, pendingNum, statusPerm, metaPermissionCount),
    hasExplicitPending,
    liveWaitingPermission,
    livePermissionCount,
    hasPermissionMeta,
    metaPermissionCount,
    hasErrorMeta,
  };
}
