import type { DeferredPaseo } from "./deferred-ledger";
import {
  appendAgentTimeline,
  findLatestWorkspaceAgent,
  inspectAgent,
  listAgents,
  probeAgentActive,
  readAgentCachedSnapshot,
  readAgentMetadata,
  refetchAgentTimeline,
  setAgentMetadata,
  type AgentCachedSnapshot,
  type AgentTimelineRefetchOptions,
  type AgentTimelineRefetchResult,
  type InspectAgentOptions,
  type ListAgentsOptions,
} from "./gateway/agent-hydration";
import {
  asHost,
  extractEntries,
  isRecord,
  nonEmptyString,
  normalizeHostAgent,
  type HostAgentSnapshot,
  type HostWorkspaceSnapshot,
} from "./gateway/identity";
import {
  hydrateWorkspace,
  hydrateWorkspacesBatch,
  setWorkspaceMetadata,
  type HydrateWorkspaceOptions,
} from "./gateway/workspace-hydration";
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

export {
  captureAgentIdentityFromLabels,
  classifyAgentIdentity,
  ERROR_AGENT_STATUSES,
  hasMeaningfulAgentFields,
  isAgentMidTurn,
  isAuthorizedOrchestratorIdentity,
  isBotControlIdentity,
  isBotInternalWorkspaceMetadata,
  isBotManagedWorkerIdentity,
  isImSubagentIdentity,
  isRestrictedImIdentity,
  isSubagentLike,
  isWorkspaceArchived,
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
  META_BOT_WORKSPACE_KIND,
  MID_TURN_AGENT_STATUSES,
  normalizeHostAgent,
  parseAgentPendingPermissions,
  RESTRICTED_IM_POLICY_PROFILES,
  unwrapAgentRecord,
  type AgentPendingPermissionsInfo,
  type CachedAgentIdentity,
  type HostAgentSnapshot,
  type HostWorkspaceSnapshot,
  type PaseoHostAgentHandle,
  type PaseoHostLike,
  type PaseoHostWorkspaceHandle,
  type ResolvedAgentIdentity,
} from "./gateway/identity";

export type { HydrateWorkspaceOptions } from "./gateway/workspace-hydration";
export type {
  AgentCachedSnapshot,
  AgentTimelineRefetchOptions,
  AgentTimelineRefetchResult,
  InspectAgentOptions,
  ListAgentsOptions,
} from "./gateway/agent-hydration";

export interface HostProjectRecord {
  projectId: string;
  projectDisplayName: string;
  projectRootPath: string;
}

export interface ListWorkspacesOptions {
  pageLimit?: number;
  timeoutMs?: number;
  includeInternal?: boolean;
  bypassCache?: boolean;
}

export interface HostWorkspaceRecord {
  id: string;
  name?: string;
  title?: string;
  projectId?: string;
  cwd?: string;
  worktreePath?: string;
  branch?: string;
  archivedAt?: string | null;
  metadata?: Record<string, unknown>;
}

export interface HostWorkspaceAgentRecord {
  id: string;
  status?: string;
  provider?: string;
  name?: string;
  title?: string;
  labels?: Record<string, string>;
  archivedAt?: string | null;
  updatedAt?: string;
}

export interface SendAgentMessageOptions {
  activeTurnBehavior?: "steer" | "interrupt" | "queue";
  messageId?: string;
  timeoutMs?: number;
}

export interface ListAgentsByLabelsOptions {
  includeArchived?: boolean;
  pageLimit?: number;
  timeoutMs?: number;
}

const HOST_LIST_CACHE_TTL_MS = 2_000;

interface TimedCacheEntry<T> {
  expiresAt: number;
  value: T;
}

interface HostListCache {
  agents: Map<string, TimedCacheEntry<{ agents: HostAgentSnapshot[]; ok: boolean }>>;
  agentsInFlight: Map<string, Promise<{ agents: HostAgentSnapshot[]; ok: boolean }>>;
  workspaces: Map<string, TimedCacheEntry<{ workspaces: Array<Record<string, unknown>>; ok: boolean }>>;
  workspacesInFlight: Map<string, Promise<{ workspaces: Array<Record<string, unknown>>; ok: boolean }>>;
}

/**
 * Per-`paseo` host instance 2s TTL + singleflight cache, isolated by `WeakMap<object, HostListCache>`
 * so unit tests using distinct mock `paseo` instances never pollute one another while writes through
 * any `PaseoHostGateway` instance invalidate the exact same host cache immediately.
 */
const hostListCaches = new WeakMap<object, HostListCache>();

function getHostListCache(paseo: unknown): HostListCache | null {
  if (!paseo || typeof paseo !== "object") return null;
  let cache = hostListCaches.get(paseo);
  if (!cache) {
    cache = {
      agents: new Map(),
      agentsInFlight: new Map(),
      workspaces: new Map(),
      workspacesInFlight: new Map(),
    };
    hostListCaches.set(paseo, cache);
  }
  return cache;
}

export function invalidateAgentsCache(paseo?: unknown): void {
  if (!paseo || typeof paseo !== "object") return;
  const cache = hostListCaches.get(paseo);
  if (!cache) return;
  cache.agents.clear();
  cache.agentsInFlight.clear();
}

export function invalidateWorkspacesCache(paseo?: unknown): void {
  if (!paseo || typeof paseo !== "object") return;
  const cache = hostListCaches.get(paseo);
  if (!cache) return;
  cache.workspaces.clear();
  cache.workspacesInFlight.clear();
}

async function fetchRawWorkspaces(
  paseo: unknown,
  options: ListWorkspacesOptions,
): Promise<{ workspaces: Array<Record<string, unknown>>; ok: boolean }> {
  const host = asHost(paseo);
  const workspacesApi = host && isRecord(host.workspaces) ? host.workspaces : null;
  if (!workspacesApi || typeof workspacesApi.list !== "function") {
    return { workspaces: [], ok: false };
  }
  const pageLimit = options.pageLimit ?? 200;
  const timeoutMs = options.timeoutMs ?? 4_000;
  try {
    const raw = await withTimeout(
      Promise.resolve(workspacesApi.list.call(workspacesApi, { page: { limit: pageLimit } })),
      timeoutMs,
    );
    const entries = extractEntries(raw);
    if (!entries) return { workspaces: [], ok: false };
    const list: Array<Record<string, unknown>> = [];
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const id = nonEmptyString(entry.id);
      if (!id) continue;
      if (!options.includeInternal && entry.internal === true) continue;
      list.push(entry);
    }
    return { workspaces: list, ok: true };
  } catch {
    return { workspaces: [], ok: false };
  }
}

interface RawWorkspaceFields {
  hasData: boolean;
  name: string | null;
  title: string | null;
  projectId: string | null;
  cwd: string | null;
  worktreePath: string | null;
  projectRootPath: string | null;
  branch: string | null;
  hasArchivedAt: boolean;
  archivedAt: string | null;
  metadata: Record<string, unknown> | null;
}

function extractWorkspaceFields(raw: unknown): RawWorkspaceFields | null {
  if (!isRecord(raw)) return null;
  const rec = isRecord(raw.workspace) ? raw.workspace : raw;
  const name = nonEmptyString(rec.name);
  const title = nonEmptyString(rec.title);
  const projectId = nonEmptyString(rec.projectId);
  const worktreePath = nonEmptyString(rec.worktreePath);
  const cwd =
    nonEmptyString(rec.cwd)
    ?? nonEmptyString(rec.workspaceDirectory)
    ?? worktreePath
    ?? nonEmptyString(rec.directory)
    ?? nonEmptyString(rec.path);
  const projectRootPath = nonEmptyString(rec.projectRootPath);
  const branch = nonEmptyString(rec.branch) ?? nonEmptyString(rec.gitBranch);
  const hasArchivedAt = Object.prototype.hasOwnProperty.call(rec, "archivedAt")
    && (rec.archivedAt === null || typeof rec.archivedAt === "string");
  const archivedAt = rec.archivedAt === null ? null : nonEmptyString(rec.archivedAt);
  const metadata = isRecord(rec.metadata) ? { ...rec.metadata } : null;
  const hasId = Boolean(nonEmptyString(rec.id));
  const hasData = Boolean(
    hasId
    || name
    || title
    || projectId
    || cwd
    || worktreePath
    || projectRootPath
    || branch
    || hasArchivedAt
    || metadata,
  );
  return {
    hasData,
    name,
    title,
    projectId,
    cwd,
    worktreePath,
    projectRootPath,
    branch,
    hasArchivedAt,
    archivedAt,
    metadata,
  };
}

export class PaseoHostGateway {
  private readonly boundHost?: unknown;

  constructor(paseo?: unknown) {
    this.boundHost = paseo;
  }

  invalidateAgentsCache(paseo: unknown = this.boundHost): void {
    invalidateAgentsCache(paseo);
  }

  invalidateWorkspacesCache(paseo: unknown = this.boundHost): void {
    invalidateWorkspacesCache(paseo);
  }

  hydrateWorkspace(
    paseo: unknown,
    workspaceId: string,
    options: HydrateWorkspaceOptions = {},
  ): Promise<HostWorkspaceSnapshot> {
    return hydrateWorkspace(paseo, workspaceId, options);
  }

  hydrateWorkspacesBatch(
    paseo: unknown,
    workspaceIds: Iterable<string>,
    options: { listTimeoutMs?: number; refTimeoutMs?: number; maxHydrate?: number; concurrency?: number } = {},
  ): Promise<Map<string, HostWorkspaceSnapshot>> {
    return hydrateWorkspacesBatch(paseo, workspaceIds, options);
  }

  async setWorkspaceMetadata(
    paseo: unknown,
    workspaceId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    const ok = await setWorkspaceMetadata(paseo, workspaceId, patch);
    if (ok) invalidateWorkspacesCache(paseo);
    return ok;
  }

  /** Returns true when the Paseo host supports writing metadata for `workspaceId`. */
  supportsWorkspaceMetadata(workspaceId: string): boolean;
  supportsWorkspaceMetadata(paseo: unknown, workspaceId: string): boolean;
  supportsWorkspaceMetadata(arg1: unknown, arg2?: string): boolean {
    const isBound = typeof arg1 === "string" && arg2 === undefined;
    const paseo = isBound ? this.boundHost : arg1;
    const workspaceId = (isBound ? arg1 : (arg2 ?? "")).trim();
    if (!workspaceId) return false;
    const host = asHost(paseo);
    const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;
    if (!workspaces) return false;
    if (typeof workspaces.ref === "function") {
      const handle = workspaces.ref(workspaceId);
      if (isRecord(handle) && typeof handle.setMetadata === "function") return true;
    }
    return typeof workspaces.setMetadata === "function";
  }

  /** Returns true when the Paseo host exposes a callable `send` / `sendMessage` method for `agentId`. */
  supportsAgentSend(agentId: string): boolean;
  supportsAgentSend(paseo: unknown, agentId: string): boolean;
  supportsAgentSend(arg1: unknown, arg2?: string): boolean {
    const isBound = typeof arg1 === "string" && arg2 === undefined;
    const paseo = isBound ? this.boundHost : arg1;
    const agentId = (isBound ? arg1 : (arg2 ?? "")).trim();
    if (!agentId) return false;
    const host = asHost(paseo);
    const agentsApi = host && isRecord(host.agents) ? (host.agents as Record<string, unknown>) : null;
    if (!agentsApi) return false;
    if (typeof agentsApi.ref === "function") {
      const handle = (agentsApi.ref as (id: string) => unknown)(agentId);
      if (isRecord(handle) && (typeof handle.send === "function" || typeof handle.sendMessage === "function")) {
        return true;
      }
    }
    return typeof agentsApi.send === "function";
  }

  /**
   * Validates and adapts a raw Paseo host handle to the minimal `DeferredPaseo` port
   * required by `DeferredSend`, returning `null` when `agents.ref` is unavailable.
   */
  asDeferredHost(paseo: unknown = this.boundHost): DeferredPaseo | null {
    const host = asHost(paseo);
    if (!host || !isRecord(host.agents) || typeof host.agents.ref !== "function") return null;
    return paseo as unknown as DeferredPaseo;
  }

  /** Reads raw Paseo host configuration objects from `config.get()` and/or `daemon.getConfig()` / `daemon.config`. */
  async readHostConfigs(paseo: unknown = this.boundHost): Promise<unknown[]> {
    const out: unknown[] = [];
    if (!isRecord(paseo)) return out;
    const configApi = isRecord(paseo.config) ? paseo.config : null;
    if (configApi && typeof configApi.get === "function") {
      try {
        const res = await Promise.resolve((configApi.get as () => Promise<unknown> | unknown).call(configApi));
        const unwrapped = isRecord(res) && "config" in res ? res.config : res;
        if (unwrapped !== undefined && unwrapped !== null) out.push(unwrapped);
      } catch { /* try daemon fallback */ }
    }
    const daemonApi = isRecord(paseo.daemon) ? paseo.daemon : null;
    if (daemonApi) {
      try {
        const cfg = typeof daemonApi.getConfig === "function"
          ? await Promise.resolve((daemonApi.getConfig as () => Promise<unknown> | unknown).call(daemonApi))
          : daemonApi.config;
        if (cfg !== undefined && cfg !== null) out.push(cfg);
      } catch { /* ignore */ }
    }
    return out;
  }

  /** Lists registered Paseo projects/repositories via `projects.list()`. */
  async listProjects(
    paseo: unknown = this.boundHost,
    options: { timeoutMs?: number } = {},
  ): Promise<HostProjectRecord[]> {
    const host = asHost(paseo);
    const projectsApi = host && isRecord(host.projects) ? host.projects : null;
    if (!projectsApi || typeof projectsApi.list !== "function") return [];
    const timeoutMs = options.timeoutMs ?? 4_000;
    try {
      const raw = await withTimeout(Promise.resolve(projectsApi.list.call(projectsApi)), timeoutMs);
      const list = isRecord(raw) && Array.isArray(raw.projects)
        ? raw.projects
        : Array.isArray(raw)
          ? raw
          : [];
      const out: HostProjectRecord[] = [];
      for (const entry of list) {
        if (!isRecord(entry)) continue;
        const projectId = nonEmptyString(entry.projectId);
        if (!projectId) continue;
        out.push({
          projectId,
          projectDisplayName: typeof entry.projectDisplayName === "string" ? entry.projectDisplayName : "",
          projectRootPath: typeof entry.projectRootPath === "string" ? entry.projectRootPath : "",
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * Writes metadata keys to a Paseo workspace and propagates any host/SDK error instead of swallowing it.
   * Supports both bound (`wrapPaseoHost(paseo).setWorkspaceMetadataOrThrow(workspaceId, patch)`) and
   * unbound (`paseoHostGateway.setWorkspaceMetadataOrThrow(paseo, workspaceId, patch)`) calling conventions.
   */
  setWorkspaceMetadataOrThrow(workspaceId: string, patch: Record<string, unknown>): Promise<void>;
  setWorkspaceMetadataOrThrow(paseo: unknown, workspaceId: string, patch: Record<string, unknown>): Promise<void>;
  async setWorkspaceMetadataOrThrow(
    arg1: unknown,
    arg2: string | Record<string, unknown>,
    arg3?: Record<string, unknown>,
  ): Promise<void> {
    const isBound = typeof arg1 === "string" && arg3 === undefined;
    const paseo = isBound ? this.boundHost : arg1;
    const workspaceId = (isBound ? arg1 : (arg2 as string)).trim();
    const patch = (isBound ? arg2 : arg3) as Record<string, unknown>;
    if (!workspaceId) return;
    const host = asHost(paseo);
    const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;
    if (!workspaces) return;
    if (typeof workspaces.ref === "function") {
      const handle = workspaces.ref(workspaceId);
      if (isRecord(handle) && typeof handle.setMetadata === "function") {
        await handle.setMetadata(patch);
        invalidateWorkspacesCache(paseo);
        return;
      }
    }
    if (typeof workspaces.setMetadata === "function") {
      await workspaces.setMetadata(workspaceId, patch);
      invalidateWorkspacesCache(paseo);
    }
  }

  /**
   * Synchronously extracts a workspace directory from a handle's `directory` / `cwd` / `worktreePath`
   * or `current()` snapshot without performing any network I/O.
   */
  readWorkspaceHandleDirectory(handle: unknown): string | null {
    if (!isRecord(handle)) return null;
    const direct = extractWorkspaceFields(handle);
    if (direct?.cwd) return direct.cwd;
    if (typeof handle.current === "function") {
      try {
        const cur = extractWorkspaceFields(handle.current());
        if (cur?.cwd) return cur.cwd;
      } catch {
        /* ignore stale current() errors */
      }
    }
    return null;
  }

  /**
   * Refreshes a single workspace descriptor via `workspaces.ref(id).refresh()` when supported,
   * returning `{ supported: true, workspace }` (where `workspace` is the raw record or `null`),
   * or `{ supported: false, workspace: null }` when the host does not implement `ref().refresh()`.
   */
  async refreshWorkspaceDescriptor(
    paseo: unknown,
    workspaceId: string,
    options: { timeoutMs?: number; timeoutMessage?: string } = {},
  ): Promise<{ supported: boolean; workspace: Record<string, unknown> | null }> {
    const wsId = workspaceId.trim();
    if (!wsId) return { supported: false, workspace: null };
    const host = asHost(paseo);
    const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;
    if (!workspaces || typeof workspaces.ref !== "function") {
      return { supported: false, workspace: null };
    }
    try {
      const ref = workspaces.ref(wsId);
      if (!isRecord(ref) || typeof ref.refresh !== "function") {
        return { supported: false, workspace: null };
      }
      const refresh = ref.refresh as () => Promise<unknown> | unknown;
      const task = Promise.resolve().then(() => refresh.call(ref));
      const raw = options.timeoutMs && options.timeoutMs > 0
        ? await withTimeout(task, options.timeoutMs, options.timeoutMessage)
        : await task;
      return { supported: true, workspace: isRecord(raw) ? raw : null };
    } catch {
      return { supported: true, workspace: null };
    }
  }

  /**
   * Fetches a fresh agent snapshot via `agents.ref(id).refresh()` or `get()` (never falling back to
   * `list()` or stale `current()`), returning the normalized `HostAgentSnapshot` or `null`.
   */
  async refreshAgentByRef(
    paseo: unknown,
    agentId: string | null | undefined,
    options: { timeoutMs?: number; timeoutMessage?: string } = {},
  ): Promise<HostAgentSnapshot | null> {
    const id = typeof agentId === "string" ? agentId.trim() : "";
    if (!id) return null;
    const host = asHost(paseo);
    const agentsApi = host && isRecord(host.agents) ? host.agents : null;
    if (!agentsApi || typeof agentsApi.ref !== "function") return null;
    try {
      const handle = agentsApi.ref(id);
      if (!isRecord(handle)) return null;
      const reader =
        typeof handle.refresh === "function"
          ? handle.refresh
          : typeof handle.get === "function"
            ? handle.get
            : null;
      if (!reader) return null;
      const task = Promise.resolve().then(() => reader.call(handle));
      const raw = options.timeoutMs && options.timeoutMs > 0
        ? await withTimeout(task, options.timeoutMs, options.timeoutMessage)
        : await task;
      return normalizeHostAgent(raw, { fallbackId: id });
    } catch {
      return null;
    }
  }

  /**
   * Single authoritative ACL lookup returning a normalized workspace record by inspecting
   * `workspaces.ref(id)` (direct fields, `current()`, `refresh()`), `workspaces.get(id)`,
   * `workspaces.list()`, and optional daemon fallback.
   */
  getWorkspaceRecord(workspaceId: string, options?: HydrateWorkspaceOptions): Promise<HostWorkspaceRecord | null>;
  getWorkspaceRecord(paseo: unknown, workspaceId: string, options?: HydrateWorkspaceOptions): Promise<HostWorkspaceRecord | null>;
  async getWorkspaceRecord(
    arg1: unknown,
    arg2?: string | HydrateWorkspaceOptions,
    arg3?: HydrateWorkspaceOptions,
  ): Promise<HostWorkspaceRecord | null> {
    const isBound = typeof arg1 === "string" && typeof arg2 !== "string";
    const paseo = isBound ? this.boundHost : arg1;
    const wsId = (isBound ? arg1 : (typeof arg2 === "string" ? arg2 : "")).trim();
    const options: HydrateWorkspaceOptions = (isBound ? (arg2 as HydrateWorkspaceOptions | undefined) : arg3) ?? {};
    return this.inspectWorkspaceRecord(paseo, wsId, options, false);
  }

  private async inspectWorkspaceRecord(
    paseo: unknown,
    wsId: string,
    options: HydrateWorkspaceOptions,
    cwdOnly: boolean,
  ): Promise<HostWorkspaceRecord | null> {
    if (!wsId) return null;

    const timeoutMs = options.timeoutMs ?? 1_500;
    const listTimeoutMs = options.listTimeoutMs ?? timeoutMs;
    const includeDaemonFallback = options.includeDaemonFallback !== false;

    let found = false;
    let hasAuthoritativeMeta = false;
    let name: string | null = null;
    let title: string | null = null;
    let projectId: string | null = nonEmptyString(options.hintRepoId);
    let cwd: string | null = null;
    let worktreePath: string | null = null;
    let projectRootPath: string | null = null;
    let branch: string | null = null;
    let hasArchivedAt = false;
    let archivedAt: string | null = null;
    let metadata: Record<string, unknown> | null = null;

    const absorb = (raw: unknown, authoritative: boolean): void => {
      const fields = extractWorkspaceFields(raw);
      if (!fields || !fields.hasData) return;
      found = true;
      if (authoritative) {
        if (fields.name) name = fields.name;
        if (fields.title) title = fields.title;
        if (fields.projectId) projectId = fields.projectId;
        if (fields.cwd) cwd = fields.cwd;
        if (fields.worktreePath) worktreePath = fields.worktreePath;
        if (fields.projectRootPath) projectRootPath = fields.projectRootPath;
        if (fields.branch) branch = fields.branch;
        if (fields.hasArchivedAt) {
          hasArchivedAt = true;
          archivedAt = fields.archivedAt;
        }
        if (fields.metadata) {
          metadata = { ...fields.metadata };
          hasAuthoritativeMeta = true;
        }
        return;
      }
      name ??= fields.name;
      title ??= fields.title;
      projectId ??= fields.projectId;
      cwd ??= fields.cwd;
      worktreePath ??= fields.worktreePath;
      projectRootPath ??= fields.projectRootPath;
      branch ??= fields.branch;
      if (!hasArchivedAt && fields.hasArchivedAt) {
        hasArchivedAt = true;
        archivedAt = fields.archivedAt;
      }
      if (!hasAuthoritativeMeta && fields.metadata) {
        metadata = metadata ? { ...fields.metadata, ...metadata } : { ...fields.metadata };
      }
    };

    const host = asHost(paseo);
    const workspaces = host && isRecord(host.workspaces) ? host.workspaces : null;

    if (workspaces) {
      try {
        let refreshedObj: unknown = null;
        const ref = typeof workspaces.ref === "function" ? workspaces.ref(wsId) : null;
        if (isRecord(ref)) {
          absorb(ref, false);
          if (typeof ref.current === "function") {
            try {
              absorb(ref.current(), false);
            } catch { /* ignore stale current() errors */ }
          }
          if (typeof ref.refresh === "function") {
            refreshedObj = await withTimeout(Promise.resolve(ref.refresh()), timeoutMs).catch(() => null);
            if (isRecord(refreshedObj)) absorb(refreshedObj, true);
          }
        }
        const needGet = cwdOnly ? (!found || !cwd) : (!found || !cwd || !metadata || !branch);
        if (needGet && typeof workspaces.get === "function") {
          const got = await withTimeout(Promise.resolve(workspaces.get(wsId)), timeoutMs).catch(() => null);
          if (isRecord(got)) {
            refreshedObj = refreshedObj ?? got;
            absorb(got, true);
          }
        }
        const needList = cwdOnly ? (!found || !cwd) : (!found || !cwd || !projectId || !metadata);
        if (needList && typeof workspaces.list === "function") {
          const listed = await this.listWorkspaces(paseo, {
            timeoutMs: listTimeoutMs,
            includeInternal: true,
          });
          const hit = listed.workspaces.find(entry => nonEmptyString(entry.id) === wsId);
          if (hit) {
            refreshedObj = refreshedObj ?? hit;
            absorb(hit, !found);
          }
        }
        if (includeDaemonFallback && (!found || !cwd)) {
          const daemonSnap = await hydrateWorkspace(undefined, wsId, { includeDaemonFallback: true, timeoutMs }).catch(() => null);
          if (daemonSnap?.found) absorb(daemonSnap, true);
        }
      } catch {
        /* Host lookup failures must never crash ACL record inspection */
      }
    } else if (includeDaemonFallback) {
      const daemonSnap = await hydrateWorkspace(undefined, wsId, { includeDaemonFallback: true, timeoutMs }).catch(() => null);
      if (daemonSnap?.found) absorb(daemonSnap, true);
    }

    if (!found) return null;
    const effectiveCwd = cwd ?? worktreePath ?? projectRootPath;
    return {
      id: wsId,
      ...(name ? { name } : {}),
      ...(title ? { title } : {}),
      ...(projectId ? { projectId } : {}),
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(branch ? { branch } : {}),
      ...(hasArchivedAt ? { archivedAt } : {}),
      ...(metadata ? { metadata } : {}),
    };
  }

  /**
   * Single authoritative ACL method inspecting workspace ref/record for `cwd` / `worktreePath` / `directory` / `path`.
   */
  resolveWorkspaceCwd(workspaceId: string, options?: HydrateWorkspaceOptions): Promise<string | null>;
  resolveWorkspaceCwd(paseo: unknown, workspaceId: string, options?: HydrateWorkspaceOptions): Promise<string | null>;
  async resolveWorkspaceCwd(
    arg1: unknown,
    arg2?: string | HydrateWorkspaceOptions,
    arg3?: HydrateWorkspaceOptions,
  ): Promise<string | null> {
    const isBound = typeof arg1 === "string" && typeof arg2 !== "string";
    const paseo = isBound ? this.boundHost : arg1;
    const workspaceId = (isBound ? arg1 : (typeof arg2 === "string" ? arg2 : "")).trim();
    const options = (isBound ? (arg2 as HydrateWorkspaceOptions | undefined) : arg3) ?? {};
    const record = await this.inspectWorkspaceRecord(paseo, workspaceId, options, true);
    return record?.cwd ?? record?.worktreePath ?? null;
  }

  /**
   * Sends a message to an agent via Paseo's SDK (`agents.ref(id).send(...)`) with explicit turn behavior
   * and optional idempotency `messageId`. Propagates any underlying SDK/transport error.
   */
  sendAgentMessage(agentId: string, text: string, options?: SendAgentMessageOptions): Promise<void>;
  sendAgentMessage(paseo: unknown, agentId: string, text: string, options?: SendAgentMessageOptions): Promise<void>;
  async sendAgentMessage(
    arg1: unknown,
    arg2: string,
    arg3?: string | SendAgentMessageOptions,
    arg4?: SendAgentMessageOptions,
  ): Promise<void> {
    const isBound = typeof arg1 === "string" && typeof arg2 === "string" && typeof arg3 !== "string";
    const paseo = isBound ? this.boundHost : arg1;
    const agentId = (isBound ? arg1 : arg2).trim();
    const text = isBound ? arg2 : (arg3 as string);
    const options = (isBound ? arg3 : arg4) as SendAgentMessageOptions | undefined;

    if (!agentId) throw new Error("agentId is required");
    const host = asHost(paseo);
    const agentsApi = host && isRecord(host.agents) ? (host.agents as Record<string, unknown>) : null;
    if (!agentsApi) {
      throw new Error(`Paseo host does not expose agents API for agent ${agentId}`);
    }

    const sendOpts: { activeTurnBehavior?: "steer" | "interrupt" | "queue"; messageId?: string } = {};
    if (options?.activeTurnBehavior) sendOpts.activeTurnBehavior = options.activeTurnBehavior;
    if (options?.messageId) sendOpts.messageId = options.messageId;
    const hasOpts = Object.keys(sendOpts).length > 0;

    const invoke = async (): Promise<void> => {
      if (typeof agentsApi.ref === "function") {
        const handle = (agentsApi.ref as (id: string) => unknown)(agentId);
        if (isRecord(handle)) {
          const sendFn =
            typeof handle.send === "function"
              ? (handle.send as (body: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown)
              : typeof handle.sendMessage === "function"
                ? (handle.sendMessage as (body: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown)
                : null;
          if (sendFn) {
            await (hasOpts ? sendFn.call(handle, text, sendOpts) : sendFn.call(handle, text));
            return;
          }
        }
      }
      if (typeof agentsApi.send === "function") {
        const directSend = agentsApi.send as (id: string, body: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown;
        await (hasOpts ? directSend.call(agentsApi, agentId, text, sendOpts) : directSend.call(agentsApi, agentId, text));
        return;
      }
      throw new Error(`Paseo host does not support sending messages to agent ${agentId}`);
    };

    if (options?.timeoutMs && options.timeoutMs > 0) {
      await withTimeout(invoke(), options.timeoutMs);
    } else {
      await invoke();
    }
    invalidateAgentsCache(paseo);
  }

  /**
   * Lists normalized agents belonging to a single workspace, guarding against hosts that ignore `filter.workspaceId`.
   */
  listAgentsByWorkspace(
    workspaceId: string,
    options?: Omit<ListAgentsOptions, "workspaceId"> & { bypassCache?: boolean },
  ): Promise<HostWorkspaceAgentRecord[]>;
  listAgentsByWorkspace(
    paseo: unknown,
    workspaceId: string,
    options?: Omit<ListAgentsOptions, "workspaceId"> & { bypassCache?: boolean },
  ): Promise<HostWorkspaceAgentRecord[]>;
  async listAgentsByWorkspace(
    arg1: unknown,
    arg2?: string | (Omit<ListAgentsOptions, "workspaceId"> & { bypassCache?: boolean }),
    arg3?: Omit<ListAgentsOptions, "workspaceId"> & { bypassCache?: boolean },
  ): Promise<HostWorkspaceAgentRecord[]> {
    const isBound = typeof arg1 === "string" && typeof arg2 !== "string";
    const paseo = isBound ? this.boundHost : arg1;
    const wsId = (isBound ? arg1 : (typeof arg2 === "string" ? arg2 : "")).trim();
    const options = (isBound ? arg2 : arg3) as (Omit<ListAgentsOptions, "workspaceId"> & { bypassCache?: boolean }) | undefined;
    if (!wsId) return [];

    const listed = await this.listAgents(paseo, { ...options, workspaceId: wsId });
    if (!listed.ok) return [];
    const sawOtherWorkspace = listed.agents.some(agent => agent.workspaceId !== null && agent.workspaceId !== wsId);
    const filtered = listed.agents.filter(agent =>
      sawOtherWorkspace ? agent.workspaceId === wsId : (agent.workspaceId === wsId || agent.workspaceId === null),
    );
    return filtered.map(agent => {
      const name = nonEmptyString(agent.raw.name);
      return {
        id: agent.id,
        ...(agent.status !== null ? { status: agent.status } : {}),
        ...(agent.provider !== null ? { provider: agent.provider } : {}),
        ...(name ? { name } : {}),
        ...(agent.title !== null ? { title: agent.title } : {}),
        ...(agent.labels ? { labels: agent.labels } : {}),
        archivedAt: agent.archivedAt,
        ...(agent.updatedAt !== null ? { updatedAt: agent.updatedAt } : {}),
      };
    });
  }

  /**
   * Queries agents matching exact label key/value pairs through `agents.list({ filter: { labels } })`
   * with strict client-side label & archive filtering.
   */
  async listAgentsByLabels(
    paseo: unknown,
    labels: Readonly<Record<string, string>>,
    options: ListAgentsByLabelsOptions = {},
  ): Promise<HostAgentSnapshot[]> {
    const entriesToMatch = Object.entries(labels);
    if (entriesToMatch.length === 0) return [];
    const host = asHost(paseo);
    const agentsApi = host && isRecord(host.agents) ? host.agents : null;
    if (!agentsApi || typeof agentsApi.list !== "function") return [];
    const includeArchived = options.includeArchived ?? false;
    const pageLimit = options.pageLimit ?? 50;
    const timeoutMs = options.timeoutMs ?? 4_000;
    try {
      const raw = await withTimeout(
        Promise.resolve(
          agentsApi.list.call(agentsApi, {
            filter: { labels: { ...labels }, includeArchived },
            page: { limit: pageLimit },
          }),
        ),
        timeoutMs,
      );
      const entries = extractEntries(raw);
      if (!entries) return [];
      const results: HostAgentSnapshot[] = [];
      const seen = new Set<string>();
      for (const entry of entries) {
        const normalized = normalizeHostAgent(entry);
        if (!normalized || seen.has(normalized.id)) continue;
        if (!includeArchived && normalized.archivedAt) continue;
        const matchesAll = entriesToMatch.every(([k, v]) => normalized.labels?.[k] === v);
        if (!matchesAll) continue;
        seen.add(normalized.id);
        results.push(normalized);
      }
      return results;
    } catch {
      return [];
    }
  }

  async setAgentMetadata(
    paseo: unknown,
    agentId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    const ok = await setAgentMetadata(paseo, agentId, patch);
    if (ok) invalidateAgentsCache(paseo);
    return ok;
  }

  listWorkspaces(
    paseo: unknown,
    options: ListWorkspacesOptions = {},
  ): Promise<{ workspaces: Array<Record<string, unknown>>; ok: boolean }> {
    const cache = options.bypassCache ? null : getHostListCache(paseo);
    if (!cache) return fetchRawWorkspaces(paseo, options);
    const cacheKey = `${options.pageLimit ?? 200}|${Boolean(options.includeInternal)}`;
    const now = Date.now();
    const hit = cache.workspaces.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return Promise.resolve({ workspaces: [...hit.value.workspaces], ok: hit.value.ok });
    }
    const existing = cache.workspacesInFlight.get(cacheKey);
    if (existing) {
      return existing.then(res => ({ workspaces: [...res.workspaces], ok: res.ok }));
    }
    const pending = fetchRawWorkspaces(paseo, options).then(res => {
      if (res.ok) {
        cache.workspaces.set(cacheKey, {
          expiresAt: Date.now() + HOST_LIST_CACHE_TTL_MS,
          value: { workspaces: [...res.workspaces], ok: true },
        });
      }
      return res;
    }).finally(() => {
      if (cache.workspacesInFlight.get(cacheKey) === pending) {
        cache.workspacesInFlight.delete(cacheKey);
      }
    });
    cache.workspacesInFlight.set(cacheKey, pending);
    return pending.then(res => ({ workspaces: [...res.workspaces], ok: res.ok }));
  }

  listAgents(
    paseo: unknown,
    options: ListAgentsOptions & { bypassCache?: boolean } = {},
  ): Promise<{ agents: HostAgentSnapshot[]; ok: boolean }> {
    // Full paginated scans (e.g. ActiveAgentDirectory SWR refreshes) manage their own TTL/clock.
    const bypass = Boolean(options.bypassCache || options.paginate);
    const cache = bypass ? null : getHostListCache(paseo);
    if (!cache) return listAgents(paseo, options);
    const cacheKey = `${Boolean(options.includeArchived)}|${options.workspaceId ?? ""}|${options.pageLimit ?? 200}|${Boolean(options.requireMeaningfulFields)}`;
    const now = Date.now();
    const hit = cache.agents.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return Promise.resolve({ agents: [...hit.value.agents], ok: hit.value.ok });
    }
    const existing = cache.agentsInFlight.get(cacheKey);
    if (existing) {
      return existing.then(res => ({ agents: [...res.agents], ok: res.ok }));
    }
    const pending = listAgents(paseo, options).then(res => {
      if (res.ok) {
        cache.agents.set(cacheKey, {
          expiresAt: Date.now() + HOST_LIST_CACHE_TTL_MS,
          value: { agents: [...res.agents], ok: true },
        });
      }
      return res;
    }).finally(() => {
      if (cache.agentsInFlight.get(cacheKey) === pending) {
        cache.agentsInFlight.delete(cacheKey);
      }
    });
    cache.agentsInFlight.set(cacheKey, pending);
    return pending.then(res => ({ agents: [...res.agents], ok: res.ok }));
  }

  inspectAgent(
    paseo: unknown,
    agentId: string | null | undefined,
    options: InspectAgentOptions = {},
  ): Promise<HostAgentSnapshot | null> {
    return inspectAgent(paseo, agentId, options, (host, listOpts) => this.listAgents(host, listOpts));
  }

  probeAgentActive(
    paseo: unknown,
    agentId: string,
    options: { timeoutMs?: number } = {},
  ): Promise<boolean | null> {
    return probeAgentActive(paseo, agentId, options);
  }

  findLatestWorkspaceAgent(
    paseo: unknown,
    workspaceId: string,
    options: { timeoutMs?: number; includeArchived?: boolean } = {},
  ): Promise<HostAgentSnapshot | null> {
    return findLatestWorkspaceAgent(paseo, workspaceId, options, (host, listOpts) => this.listAgents(host, listOpts));
  }

  readAgentMetadata(
    paseo: unknown,
    agentId: string,
    cachedMetadata?: Record<string, unknown> | null,
    options: { timeoutMs?: number } = {},
  ): Promise<Record<string, unknown> | null> {
    return readAgentMetadata(paseo, agentId, cachedMetadata, options, (host, listOpts) => this.listAgents(host, listOpts));
  }

  readAgentCachedSnapshot(
    paseo: unknown,
    agentId: string | null | undefined,
  ): AgentCachedSnapshot | null {
    return readAgentCachedSnapshot(paseo, agentId);
  }

  refetchAgentTimeline(
    paseo: unknown,
    agentId: string | null | undefined,
    options: AgentTimelineRefetchOptions = {},
  ): Promise<AgentTimelineRefetchResult | null> {
    return refetchAgentTimeline(paseo, agentId, options);
  }

  appendAgentTimeline(
    paseo: unknown,
    agentId: string | null | undefined,
    item: { id: string; kind: string; version?: number; data: unknown },
  ): Promise<boolean> {
    return appendAgentTimeline(paseo, agentId, item);
  }
}

export const paseoHostGateway = new PaseoHostGateway();

/** Wraps a raw Paseo host handle in a bound `PaseoHostGateway` ACL instance. */
export function wrapPaseoHost(paseo: unknown): PaseoHostGateway {
  return paseo instanceof PaseoHostGateway ? paseo : new PaseoHostGateway(paseo);
}
