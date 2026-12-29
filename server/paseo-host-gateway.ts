import pLimit from "p-limit";
import { AGENT_META_KEYS } from "../shared/space-checklist-schema";
import { fetchDaemonWorkspace, fetchDaemonWorkspacesByIds } from "./daemon-rpc";
import { withTimeout } from "./timeout";

/**
 * Unified anti-corruption layer (ACL) for all Paseo host interactions.
 *
 * Intentionally keeps ZERO `@getpaseo/*` runtime imports so CLI bundles (`bin/notes.mjs`) stay prod-dep-only.
 * Consolidates three previously duplicated concerns into a single authoritative source of truth:
 * 1. Multi-tier Workspace hydration (SDK `ref().refresh()` / `ref().current()` / `get()` / `list()` + loopback daemon fallback + project enrichment).
 * 2. Agent listing, direct ref inspection, active-state / mid-turn classification, and workspace ownership lookup.
 * 3. Bot / IM / Orchestrator / Subagent identity classification and strict Fail-Closed dispatch authorization.
 */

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readMetaString(meta: Readonly<Record<string, unknown>> | null | undefined, key: string): string | null {
  return meta ? nonEmptyString(meta[key]) : null;
}

function clampNeedsCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_NEEDS_YOU_COUNT, Math.trunc(value)));
}

function extractStringLabels(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return Object.fromEntries(entries);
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

// ---------------------------------------------------------------------------
// PaseoHostGateway
// ---------------------------------------------------------------------------

export interface HydrateWorkspaceOptions {
  /**
   * - `"ref-first"` (default): prioritizes fresh `ref().refresh()` over stale `ref().current()`, then `get()`, `list()`, daemon fallback.
   * - `"list-first"`: reads cached `ref().current()` metadata, checks `list()`, then falls back to `ref().refresh()`, `get()`, daemon fallback.
   */
  strategy?: "ref-first" | "list-first";
  timeoutMs?: number;
  listTimeoutMs?: number;
  includeDaemonFallback?: boolean;
  /** Optional metadata key allowing immediate short-circuit when already present on `ref().current()` / `ref.metadata`. */
  fastMetadataKey?: string;
  hintRepoId?: string | null;
  enrichProject?: boolean;
}

export interface ListAgentsOptions {
  includeArchived?: boolean;
  workspaceId?: string;
  paginate?: boolean;
  maxPages?: number;
  pageLimit?: number;
  timeoutMs?: number;
  requireMeaningfulFields?: boolean;
}

export interface InspectAgentOptions {
  timeoutMs?: number;
  fallbackToList?: boolean;
  includeArchivedInList?: boolean;
  requireMeaningfulFields?: boolean;
  preferCurrentFirst?: boolean;
}

function asHost(paseo: unknown): PaseoHostLike | null {
  return isRecord(paseo) ? (paseo as PaseoHostLike) : null;
}

function extractEntries(listed: unknown): unknown[] | null {
  if (isRecord(listed)) {
    if (Array.isArray(listed.entries)) return listed.entries;
    if (Array.isArray(listed.agents)) return listed.agents;
    return null;
  }
  return Array.isArray(listed) ? listed : null;
}

function agentRecencyStamp(agent: HostAgentSnapshot): string {
  return agent.lastUserMessageAt ?? agent.updatedAt ?? agent.createdAt ?? "";
}

export class PaseoHostGateway {
  /**
   * Multi-tier Workspace hydration: SDK `ref().refresh()` / `ref().current()` / `get()` / `list()`,
   * loopback daemon fallback (`fetchDaemonWorkspace`), and optional `projects.list()` enrichment.
   */
  async hydrateWorkspace(
    paseo: unknown,
    workspaceId: string,
    options: HydrateWorkspaceOptions = {},
  ): Promise<HostWorkspaceSnapshot> {
    const wsId = workspaceId.trim();
    const strategy = options.strategy ?? "ref-first";
    const timeoutMs = options.timeoutMs ?? 1_500;
    const listTimeoutMs = options.listTimeoutMs ?? timeoutMs;
    const includeDaemonFallback = options.includeDaemonFallback !== false;

    const snap: HostWorkspaceSnapshot = {
      id: wsId,
      name: null,
      title: null,
      projectId: nonEmptyString(options.hintRepoId),
      projectDisplayName: null,
      projectRootPath: null,
      workspaceDirectory: null,
      status: null,
      archivedAt: null,
      archivingAt: null,
      metadata: null,
      found: false,
    };
    if (!wsId) return snap;

    let hasAuthoritativeMeta = false;
    const absorb = (raw: unknown, authoritative: boolean): void => {
      if (!isRecord(raw)) return;
      snap.found = true;
      const nextProjectId = nonEmptyString(raw.projectId);
      const nextDisplayName = nonEmptyString(raw.projectDisplayName);
      const nextRootPath = nonEmptyString(raw.projectRootPath);
      const nextDir = nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory);
      const nextTitle = nonEmptyString(raw.title);
      const nextName = nonEmptyString(raw.name);
      const nextStatus = nonEmptyString(raw.status);
      const nextArchivedAt = nonEmptyString(raw.archivedAt);
      const nextArchivingAt = nonEmptyString(raw.archivingAt);

      if (authoritative) {
        if (nextProjectId) snap.projectId = nextProjectId;
        if (nextDisplayName) snap.projectDisplayName = nextDisplayName;
        if (nextRootPath) snap.projectRootPath = nextRootPath;
        if (nextDir) snap.workspaceDirectory = nextDir;
        if (nextTitle) snap.title = nextTitle;
        if (nextName) snap.name = nextName;
        if (nextStatus) snap.status = nextStatus;
        if (nextArchivedAt) snap.archivedAt = nextArchivedAt;
        if (nextArchivingAt) snap.archivingAt = nextArchivingAt;
        if (typeof raw.internal === "boolean") snap.internal = raw.internal;
        if (isRecord(raw.metadata)) {
          snap.metadata = { ...raw.metadata };
          hasAuthoritativeMeta = true;
        }
        return;
      }
      snap.projectId ??= nextProjectId;
      snap.projectDisplayName ??= nextDisplayName;
      snap.projectRootPath ??= nextRootPath;
      snap.workspaceDirectory ??= nextDir;
      snap.title ??= nextTitle;
      snap.name ??= nextName;
      snap.status ??= nextStatus;
      snap.archivedAt ??= nextArchivedAt;
      snap.archivingAt ??= nextArchivingAt;
      if (snap.internal === undefined && typeof raw.internal === "boolean") snap.internal = raw.internal;
      if (!hasAuthoritativeMeta && isRecord(raw.metadata)) {
        snap.metadata = snap.metadata ? { ...raw.metadata, ...snap.metadata } : { ...raw.metadata };
      }
    };

    const host = asHost(paseo);
    const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;

    if (workspaces) {
      try {
        let refreshedObj: unknown = null;
        const ref = typeof workspaces.ref === "function" ? workspaces.ref(wsId) : null;

        if (strategy === "list-first") {
          // 1. Cached ref metadata (zero I/O)
          if (isRecord(ref)) {
            const cur = typeof ref.current === "function" ? ref.current() : null;
            if (isRecord(cur)) absorb(cur, false);
            if (!hasAuthoritativeMeta && !snap.metadata && isRecord(ref.metadata)) {
              snap.metadata = { ...ref.metadata };
            }
            if (!snap.workspaceDirectory && typeof ref.directory === "string" && ref.directory.trim()) {
              snap.workspaceDirectory = ref.directory.trim();
            }
          }
          // 2. workspaces.list()
          let foundInList = false;
          if (typeof workspaces.list === "function") {
            const listed = await withTimeout(
              Promise.resolve(workspaces.list({ page: { limit: 200 } })),
              listTimeoutMs,
            ).catch(() => null);
            const entries = extractEntries(listed);
            const found = entries?.find(entry => isRecord(entry) && nonEmptyString(entry.id) === wsId);
            if (isRecord(found)) {
              foundInList = true;
              absorb(found, true);
            }
          }
          // 3. Direct ref().refresh() + get() fallback for projectless/managed Spaces omitted from list()
          if (!foundInList) {
            if (isRecord(ref) && typeof ref.refresh === "function") {
              refreshedObj = await withTimeout(Promise.resolve(ref.refresh()), timeoutMs).catch(() => null);
              if (isRecord(refreshedObj)) absorb(refreshedObj, true);
            }
            if (!isRecord(refreshedObj) && typeof workspaces.get === "function") {
              const got = await withTimeout(Promise.resolve(workspaces.get(wsId)), timeoutMs).catch(() => null);
              if (isRecord(got)) {
                refreshedObj = got;
                absorb(got, true);
              }
            }
            if (includeDaemonFallback && !isRecord(refreshedObj) && (!snap.workspaceDirectory || !snap.metadata)) {
              const daemonSnap = await fetchDaemonWorkspace(wsId).catch(() => null);
              if (daemonSnap) absorb(daemonSnap, true);
            }
          }
        } else {
          // strategy === "ref-first"
          if (isRecord(ref)) {
            const cur = typeof ref.current === "function" ? ref.current() : null;
            if (options.fastMetadataKey) {
              const curMeta = isRecord(cur) && isRecord(cur.metadata)
                ? cur.metadata
                : (isRecord(ref.metadata) ? ref.metadata : null);
              if (curMeta && curMeta[options.fastMetadataKey] != null) {
                if (isRecord(cur)) absorb(cur, false);
                snap.metadata = { ...curMeta };
                snap.found = true;
                return snap;
              }
            }
            // Prioritize fresh `ref.refresh()` over stale `ref.current()` so flags like `POOL_UNASSIGNED_BY_USER` are never masked.
            if (typeof ref.refresh === "function") {
              refreshedObj = await withTimeout(Promise.resolve(ref.refresh()), timeoutMs).catch(() => null);
              if (isRecord(refreshedObj)) absorb(refreshedObj, true);
            }
            if (isRecord(cur)) absorb(cur, false);
            if (!hasAuthoritativeMeta && !snap.metadata && isRecord(ref.metadata)) {
              snap.metadata = { ...ref.metadata };
            }
            if (!snap.workspaceDirectory && typeof ref.directory === "string" && ref.directory.trim()) {
              snap.workspaceDirectory = ref.directory.trim();
            }
            if (
              options.fastMetadataKey
              && (
                (snap.metadata && snap.metadata[options.fastMetadataKey] != null)
                || (isRecord(refreshedObj) && refreshedObj.metadata === undefined)
              )
            ) {
              return snap;
            }
          }
          if ((!isRecord(refreshedObj) || !snap.projectId || !snap.metadata) && typeof workspaces.get === "function") {
            const got = await withTimeout(Promise.resolve(workspaces.get(wsId)), timeoutMs).catch(() => null);
            if (isRecord(got)) {
              refreshedObj = refreshedObj ?? got;
              absorb(got, true);
              if (options.fastMetadataKey && (snap.metadata || got.metadata === undefined)) {
                return snap;
              }
            }
          }
          if ((!snap.projectId || !snap.projectDisplayName || !snap.metadata) && typeof workspaces.list === "function") {
            const listed = await withTimeout(
              Promise.resolve(workspaces.list({ page: { limit: 200 } })),
              listTimeoutMs,
            ).catch(() => null);
            const entries = extractEntries(listed);
            const found = entries?.find(entry => isRecord(entry) && nonEmptyString(entry.id) === wsId);
            if (isRecord(found)) {
              refreshedObj = refreshedObj ?? found;
              absorb(found, false);
            }
          }
          if (includeDaemonFallback && !isRecord(refreshedObj)) {
            const daemonSnap = await fetchDaemonWorkspace(wsId).catch(() => null);
            if (daemonSnap) absorb(daemonSnap, true);
          }
        }
      } catch {
        /* Host lookup failures must never crash callers */
      }
    } else if (includeDaemonFallback) {
      const daemonSnap = await fetchDaemonWorkspace(wsId).catch(() => null);
      if (daemonSnap) absorb(daemonSnap, true);
    }

    if (options.enrichProject && snap.projectId && (!snap.projectDisplayName || !snap.projectRootPath) && host?.projects?.list) {
      try {
        const listed = await withTimeout(Promise.resolve(host.projects.list()), timeoutMs).catch(() => null);
        const projects = isRecord(listed) && Array.isArray(listed.projects) ? listed.projects : [];
        const found = projects.find(entry => isRecord(entry) && nonEmptyString(entry.projectId) === snap.projectId);
        if (isRecord(found)) {
          snap.projectDisplayName ??= nonEmptyString(found.projectDisplayName);
          snap.projectRootPath ??= nonEmptyString(found.projectRootPath);
        }
      } catch {
        /* Swallow host project directory failures */
      }
    }

    return snap;
  }

  /**
   * Batch workspace hydration: reads `workspaces.list()`, concurrently refreshes missing IDs via
   * `workspaces.ref(id).refresh()`, and falls back to `fetchDaemonWorkspacesByIds` for projectless/archived Spaces.
   */
  async hydrateWorkspacesBatch(
    paseo: unknown,
    workspaceIds: Iterable<string>,
    options: { listTimeoutMs?: number; refTimeoutMs?: number; maxHydrate?: number; concurrency?: number } = {},
  ): Promise<Map<string, HostWorkspaceSnapshot>> {
    const out = new Map<string, HostWorkspaceSnapshot>();
    const targetIds = [...new Set([...workspaceIds].map(id => id.trim()).filter(Boolean))];
    const host = asHost(paseo);
    const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;
    const listTimeoutMs = options.listTimeoutMs ?? 2_500;
    const refTimeoutMs = options.refTimeoutMs ?? 1_500;
    const maxHydrate = options.maxHydrate ?? 12;
    const concurrency = options.concurrency ?? 6;

    const toSnapshot = (id: string, raw: Record<string, unknown>): HostWorkspaceSnapshot => ({
      id,
      name: nonEmptyString(raw.name),
      title: nonEmptyString(raw.title),
      projectId: nonEmptyString(raw.projectId),
      projectDisplayName: nonEmptyString(raw.projectDisplayName),
      projectRootPath: nonEmptyString(raw.projectRootPath),
      workspaceDirectory:
        nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory) ?? nonEmptyString(raw.projectRootPath),
      status: nonEmptyString(raw.status),
      archivedAt: nonEmptyString(raw.archivedAt),
      archivingAt: nonEmptyString(raw.archivingAt),
      ...(typeof raw.internal === "boolean" ? { internal: raw.internal } : {}),
      metadata: isRecord(raw.metadata) ? { ...raw.metadata } : null,
      found: true,
    });

    if (workspaces && typeof workspaces.list === "function") {
      const listed = await withTimeout(
        Promise.resolve(workspaces.list({ page: { limit: 200 } })),
        listTimeoutMs,
      ).catch(() => null);
      for (const entry of extractEntries(listed) ?? []) {
        if (!isRecord(entry)) continue;
        const id = nonEmptyString(entry.id);
        if (id) out.set(id, toSnapshot(id, entry));
      }
    }

    const missing = targetIds.filter(id => !out.has(id)).slice(0, maxHydrate);
    if (missing.length > 0 && workspaces && typeof workspaces.ref === "function") {
      const limit = pLimit(concurrency);
      await Promise.all(
        missing.map(id =>
          limit(async () => {
            try {
              const ref = workspaces.ref!(id);
              const refreshed = typeof ref?.refresh === "function"
                ? await withTimeout(Promise.resolve(ref.refresh()), refTimeoutMs).catch(() => null)
                : null;
              if (isRecord(refreshed)) {
                out.set(id, toSnapshot(id, refreshed));
              }
            } catch { /* best-effort direct hydration */ }
          }),
        ),
      );
    }

    const stillMissing = missing.filter(id => !out.has(id));
    if (stillMissing.length > 0) {
      const daemonMap = await fetchDaemonWorkspacesByIds(stillMissing).catch(() => new Map());
      for (const [id, daemonSnap] of daemonMap) {
        out.set(id, toSnapshot(id, daemonSnap as unknown as Record<string, unknown>));
      }
    }

    return out;
  }

  /** Safely writes metadata keys to a Paseo workspace; swallows unsupported-host or transient errors. */
  async setWorkspaceMetadata(
    paseo: unknown,
    workspaceId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    const wsId = workspaceId.trim();
    if (!wsId) return false;
    const host = asHost(paseo);
    const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;
    if (!workspaces) return false;
    try {
      if (typeof workspaces.ref === "function") {
        const handle = workspaces.ref(wsId);
        if (isRecord(handle) && typeof handle.setMetadata === "function") {
          await handle.setMetadata(patch);
          return true;
        }
      }
      if (typeof workspaces.setMetadata === "function") {
        await workspaces.setMetadata(wsId, patch);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /** Safely writes metadata keys to a Paseo agent; swallows unsupported-host or transient errors. */
  async setAgentMetadata(
    paseo: unknown,
    agentId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    const id = agentId.trim();
    if (!id) return false;
    const host = asHost(paseo);
    const agents = host && isRecord(host.agents) ? host.agents : null;
    if (!agents || typeof agents.ref !== "function") return false;
    try {
      const handle = agents.ref(id);
      if (!isRecord(handle) || typeof handle.setMetadata !== "function") return false;
      await handle.setMetadata(patch);
      return true;
    } catch {
      return false;
    }
  }

  /** Lists agents from `paseo.agents.list(...)`, with optional cursor pagination and normalization. */
  async listAgents(
    paseo: unknown,
    options: ListAgentsOptions = {},
  ): Promise<{ agents: HostAgentSnapshot[]; ok: boolean }> {
    const host = asHost(paseo);
    const agentsApi = host && isRecord(host.agents) ? host.agents : null;
    if (!agentsApi || typeof agentsApi.list !== "function") {
      return { agents: [], ok: false };
    }
    const includeArchived = options.includeArchived ?? false;
    const paginate = options.paginate ?? false;
    const maxPages = paginate ? (options.maxPages ?? 50) : 1;
    const pageLimit = options.pageLimit ?? 200;
    const timeoutMs = options.timeoutMs ?? 4_000;
    const results: HostAgentSnapshot[] = [];
    const seenIds = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    try {
      for (let page = 0; page < maxPages; page += 1) {
        const filter: Record<string, unknown> = { includeArchived };
        if (options.workspaceId) filter.workspaceId = options.workspaceId;
        const req: Record<string, unknown> = {
          ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
          filter,
          page: { limit: pageLimit, ...(cursor ? { cursor } : {}) },
        };
        const rawPage = await withTimeout(
          Promise.resolve(agentsApi.list.call(agentsApi, req)),
          timeoutMs,
        );
        const entries = extractEntries(rawPage);
        if (!entries) {
          return { agents: results, ok: page > 0 };
        }
        for (const entry of entries) {
          const normalized = normalizeHostAgent(entry, {
            requireMeaningfulFields: options.requireMeaningfulFields,
          });
          if (!normalized || seenIds.has(normalized.id)) continue;
          seenIds.add(normalized.id);
          results.push(normalized);
        }
        if (!paginate) break;
        const pageInfo = isRecord(rawPage) && isRecord(rawPage.pageInfo) ? rawPage.pageInfo : null;
        const next = pageInfo && typeof pageInfo.nextCursor === "string" ? pageInfo.nextCursor : null;
        if (!next || pageInfo?.hasMore === false || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      return { agents: results, ok: true };
    } catch {
      return { agents: [], ok: false };
    }
  }

  /**
   * Inspects one live agent via `agents.ref(id).refresh()` / `get()` / `current()`, with optional
   * `agents.list()` fallback. Returns `null` when live state cannot be verified (Fail-Closed).
   */
  async inspectAgent(
    paseo: unknown,
    agentId: string | null | undefined,
    options: InspectAgentOptions = {},
  ): Promise<HostAgentSnapshot | null> {
    const id = typeof agentId === "string" ? agentId.trim() : "";
    if (!id) return null;
    const host = asHost(paseo);
    const agentsApi = host && isRecord(host.agents) ? host.agents : null;
    if (!agentsApi) return null;

    const timeoutMs = options.timeoutMs ?? 1_500;
    const normOpts = { fallbackId: id, requireMeaningfulFields: options.requireMeaningfulFields };

    if (typeof agentsApi.ref === "function") {
      try {
        const handle = agentsApi.ref(id);
        if (isRecord(handle)) {
          const currentFn = typeof handle.current === "function" ? handle.current : null;
          const refreshFn = typeof handle.refresh === "function" ? handle.refresh : null;
          const getFn = typeof handle.get === "function" ? handle.get : null;
          if (options.preferCurrentFirst && currentFn) {
            const cur = normalizeHostAgent(currentFn.call(handle), normOpts);
            if (cur) return cur;
          }
          if (refreshFn) {
            const refreshed = await withTimeout(
              Promise.resolve().then(() => refreshFn.call(handle)),
              timeoutMs,
            ).catch(() => null);
            const parsed = normalizeHostAgent(refreshed, normOpts);
            if (parsed) return parsed;
          }
          if (getFn) {
            const got = await withTimeout(
              Promise.resolve().then(() => getFn.call(handle)),
              timeoutMs,
            ).catch(() => null);
            const parsed = normalizeHostAgent(got, normOpts);
            if (parsed) return parsed;
          }
          if (!options.preferCurrentFirst && currentFn) {
            const cur = normalizeHostAgent(currentFn.call(handle), normOpts);
            if (cur) return cur;
          }
        }
      } catch {
        /* fall through to optional list fallback */
      }
    }

    if (options.fallbackToList) {
      const listed = await this.listAgents(paseo, {
        includeArchived: options.includeArchivedInList ?? true,
        timeoutMs,
        requireMeaningfulFields: options.requireMeaningfulFields,
      });
      return listed.agents.find(a => a.id === id) ?? null;
    }

    return null;
  }

  /**
   * Direct active/archived probe for `ActiveAgentDirectory`: returns `true` when explicit active
   * descriptor is returned, `false` when explicitly archived, and `null` on unsupported/transient errors
   * so callers never poison positive/negative caches.
   */
  async probeAgentActive(
    paseo: unknown,
    agentId: string,
    options: { timeoutMs?: number } = {},
  ): Promise<boolean | null> {
    const id = agentId.trim();
    if (!id) return null;
    const host = asHost(paseo);
    const agentsApi = host && isRecord(host.agents) ? host.agents : null;
    if (!agentsApi || typeof agentsApi.ref !== "function") return null;
    try {
      const handle = agentsApi.ref(id);
      if (!isRecord(handle)) return null;
      const read =
        typeof handle.refresh === "function"
          ? handle.refresh
          : typeof handle.get === "function"
            ? handle.get
            : null;
      if (!read) return null;
      const raw = await withTimeout(Promise.resolve(read.call(handle)), options.timeoutMs ?? 1_500);
      const unwrapped = unwrapAgentRecord(raw);
      if (!unwrapped) return null;
      return !unwrapped.archivedAt;
    } catch {
      return null;
    }
  }

  /** Finds the latest non-archived top-level (non-background, non-subagent) agent in a workspace. */
  async findLatestWorkspaceAgent(
    paseo: unknown,
    workspaceId: string,
    options: { timeoutMs?: number; includeArchived?: boolean } = {},
  ): Promise<HostAgentSnapshot | null> {
    const wsId = workspaceId.trim();
    if (!wsId) return null;
    const listed = await this.listAgents(paseo, {
      includeArchived: options.includeArchived ?? false,
      timeoutMs: options.timeoutMs ?? 1_500,
    });
    if (!listed.ok) return null;
    let best: HostAgentSnapshot | null = null;
    let bestStamp = "";
    for (const agent of listed.agents) {
      if (agent.workspaceId !== wsId) continue;
      if (!options.includeArchived && agent.archivedAt) continue;
      if (isSubagentLike(agent)) continue;
      const stamp = agentRecencyStamp(agent);
      if (!best || stamp > bestStamp) {
        best = agent;
        bestStamp = stamp;
      }
    }
    return best;
  }

  /** Reads agent metadata with multi-tier fallback (`current()` -> `ref.metadata` -> cached -> `refresh()`/`get()` -> `list()`). */
  async readAgentMetadata(
    paseo: unknown,
    agentId: string,
    cachedMetadata?: Record<string, unknown> | null,
    options: { timeoutMs?: number } = {},
  ): Promise<Record<string, unknown> | null> {
    const id = agentId.trim();
    if (!id) return cachedMetadata ?? null;
    const host = asHost(paseo);
    const agentsApi = host && isRecord(host.agents) ? host.agents : null;
    if (!agentsApi) return cachedMetadata ?? null;
    try {
      const ref = typeof agentsApi.ref === "function" ? agentsApi.ref(id) : null;
      if (isRecord(ref)) {
        const cur = typeof ref.current === "function" ? ref.current() : null;
        const curUnwrapped = unwrapAgentRecord(cur);
        if (curUnwrapped && isRecord(curUnwrapped.metadata)) return curUnwrapped.metadata;
        if (isRecord(ref.metadata)) return ref.metadata;
      }
      if (cachedMetadata) return cachedMetadata;
      if (isRecord(ref)) {
        const read =
          typeof ref.refresh === "function"
            ? ref.refresh
            : typeof ref.get === "function"
              ? ref.get
              : null;
        if (read) {
          const refreshed = await withTimeout(Promise.resolve(read.call(ref)), options.timeoutMs ?? 1_500).catch(() => null);
          const unwrapped = unwrapAgentRecord(refreshed);
          if (unwrapped && isRecord(unwrapped.metadata)) return unwrapped.metadata;
        }
      }
      if (typeof agentsApi.list === "function") {
        const listed = await this.listAgents(paseo, { includeArchived: false, timeoutMs: 3_000 });
        const found = listed.agents.find(a => a.id === id);
        if (found?.metadata) return found.metadata;
      }
    } catch {
      /* ignore metadata probe failure */
    }
    return cachedMetadata ?? null;
  }

  /** Appends a plugin timeline item via `agents.ref(id).timeline.append(...)` or structural `paseo.timeline.emit(...)`. */
  async appendAgentTimeline(
    paseo: unknown,
    agentId: string | null | undefined,
    item: { id: string; kind: string; version?: number; data: unknown },
  ): Promise<boolean> {
    const id = typeof agentId === "string" ? agentId.trim() : "";
    if (!id) return false;
    const host = asHost(paseo);
    if (!host) return false;
    try {
      const agentsApi = isRecord(host.agents) ? host.agents : null;
      if (agentsApi && typeof agentsApi.ref === "function") {
        const handle = agentsApi.ref(id);
        if (isRecord(handle) && isRecord(handle.timeline) && typeof handle.timeline.append === "function") {
          await handle.timeline.append({
            type: "plugin",
            id: item.id,
            kind: item.kind,
            version: item.version ?? 1,
            data: item.data,
          });
          return true;
        }
      }
      const timeline = isRecord(host.timeline) ? host.timeline : null;
      if (timeline && typeof timeline.emit === "function") {
        await timeline.emit({
          agentId: id,
          kind: item.kind,
          id: item.id,
          data: item.data,
        });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
}

export const paseoHostGateway = new PaseoHostGateway();
