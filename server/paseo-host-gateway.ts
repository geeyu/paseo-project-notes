import type { DeferredPaseo } from "./deferred-ledger";
import {
  appendAgentTimeline, findLatestWorkspaceAgent, inspectAgent, listAgents, probeAgentActive,
  readAgentCachedSnapshot, readAgentMetadata, refetchAgentTimeline, setAgentMetadata,
  type AgentCachedSnapshot, type AgentTimelineRefetchOptions, type AgentTimelineRefetchResult,
  type InspectAgentOptions, type ListAgentsOptions,
} from "./gateway/agent-hydration";
import {
  asHost, extractEntries, isRecord, nonEmptyString, normalizeHostAgent,
  type HostAgentSnapshot, type HostWorkspaceSnapshot,
} from "./gateway/identity";
import { hydrateWorkspace, hydrateWorkspacesBatch, setWorkspaceMetadata, type HydrateWorkspaceOptions } from "./gateway/workspace-hydration";
import { withTimeout } from "./timeout";

/** Unified anti-corruption layer (ACL) for all Paseo host interactions (zero `@getpaseo/*` runtime imports). */
export {
  captureAgentIdentityFromLabels, classifyAgentIdentity, ERROR_AGENT_STATUSES, hasMeaningfulAgentFields,
  isAgentMidTurn, isAuthorizedOrchestratorIdentity, isBotControlIdentity, isBotInternalWorkspaceMetadata,
  isBotManagedWorkerIdentity, isImSubagentIdentity, isRestrictedImIdentity, isSubagentLike, isWorkspaceArchived,
  LABEL_DISPATCH_DEPTH, LABEL_EXPECTS_CODE_CHANGE, LABEL_IM_CONNECTION, LABEL_IM_POLICY_PROFILE,
  LABEL_IM_SUBAGENT, LABEL_MANAGED_BY, LABEL_NOTIFY_OWNER, LABEL_ORCHESTRATOR_BOT_ID,
  LABEL_PARENT_AGENT_ID, LABEL_PASEO_ROLE, LABEL_TASK_REF, LABEL_TASK_TITLE, LABEL_WAKE_OWNER,
  META_BOT_WORKSPACE_KIND, MID_TURN_AGENT_STATUSES, normalizeHostAgent, parseAgentPendingPermissions,
  RESTRICTED_IM_POLICY_PROFILES, unwrapAgentRecord,
  type AgentPendingPermissionsInfo, type CachedAgentIdentity, type HostAgentSnapshot,
  type HostWorkspaceSnapshot, type PaseoHostAgentHandle, type PaseoHostLike,
  type PaseoHostWorkspaceHandle, type ResolvedAgentIdentity,
} from "./gateway/identity";
export type { HydrateWorkspaceOptions } from "./gateway/workspace-hydration";
export type {
  AgentCachedSnapshot, AgentTimelineRefetchOptions, AgentTimelineRefetchResult,
  InspectAgentOptions, ListAgentsOptions,
} from "./gateway/agent-hydration";

export interface HostProjectRecord { projectId: string; projectDisplayName: string; projectRootPath: string }
export interface ListWorkspacesOptions { pageLimit?: number; timeoutMs?: number; includeInternal?: boolean; bypassCache?: boolean }
export interface SendAgentMessageOptions { activeTurnBehavior?: "steer" | "interrupt" | "queue"; messageId?: string; timeoutMs?: number }
export interface ListAgentsByLabelsOptions { includeArchived?: boolean; pageLimit?: number; timeoutMs?: number }
export interface HostWorkspaceRecord {
  id: string; name?: string; title?: string; projectId?: string; cwd?: string;
  worktreePath?: string; branch?: string; archivedAt?: string | null; metadata?: Record<string, unknown>;
}
export interface HostWorkspaceAgentRecord {
  id: string; status?: string; provider?: string; name?: string; title?: string;
  labels?: Record<string, string>; archivedAt?: string | null; updatedAt?: string;
}

const HOST_LIST_CACHE_TTL_MS = 2_000;
interface TimedCacheEntry<T> { expiresAt: number; value: T }
interface SingleflightStore<T> { entries: Map<string, TimedCacheEntry<T>>; inFlight: Map<string, Promise<T>> }
interface HostListCache {
  agents: SingleflightStore<{ agents: HostAgentSnapshot[]; ok: boolean }>;
  workspaces: SingleflightStore<{ workspaces: Array<Record<string, unknown>>; ok: boolean }>;
}

const hostListCaches = new WeakMap<object, HostListCache>();

function getHostListCache(paseo: unknown): HostListCache | null {
  if (!paseo || typeof paseo !== "object") return null;
  let cache = hostListCaches.get(paseo);
  if (!cache) {
    cache = { agents: { entries: new Map(), inFlight: new Map() }, workspaces: { entries: new Map(), inFlight: new Map() } };
    hostListCaches.set(paseo, cache);
  }
  return cache;
}

function clearHostCache(paseo: unknown, bucket: keyof HostListCache): void {
  if (!paseo || typeof paseo !== "object") return;
  const store = hostListCaches.get(paseo)?.[bucket];
  store?.entries.clear();
  store?.inFlight.clear();
}

export function invalidateAgentsCache(paseo?: unknown): void { clearHostCache(paseo, "agents"); }
export function invalidateWorkspacesCache(paseo?: unknown): void { clearHostCache(paseo, "workspaces"); }

function cachedListFetch<T extends { ok: boolean }>(
  store: SingleflightStore<T> | null,
  cacheKey: string,
  fetcher: () => Promise<T>,
  clone: (value: T) => T,
): Promise<T> {
  if (!store) return fetcher();
  const hit = store.entries.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return Promise.resolve(clone(hit.value));
  const existing = store.inFlight.get(cacheKey);
  if (existing) return existing.then(clone);
  const pending = fetcher()
    .then(res => {
      if (res.ok) store.entries.set(cacheKey, { expiresAt: Date.now() + HOST_LIST_CACHE_TTL_MS, value: clone(res) });
      return res;
    })
    .finally(() => { if (store.inFlight.get(cacheKey) === pending) store.inFlight.delete(cacheKey); });
  store.inFlight.set(cacheKey, pending);
  return pending.then(clone);
}

function hostSection(paseo: unknown, key: "workspaces" | "agents" | "projects"): Record<string, unknown> | null {
  const host = asHost(paseo);
  const section = host ? (host as Record<string, unknown>)[key] : null;
  return isRecord(section) ? section : null;
}

function refHandle(section: Record<string, unknown> | null, id: string): Record<string, unknown> | null {
  if (!section || typeof section.ref !== "function") return null;
  const handle = (section.ref as (targetId: string) => unknown)(id);
  return isRecord(handle) ? handle : null;
}

const withOptionalTimeout = <T>(task: Promise<T>, timeoutMs?: number, timeoutMessage?: string): Promise<T> =>
  timeoutMs && timeoutMs > 0 ? withTimeout(task, timeoutMs, timeoutMessage) : task;

async function invokeRefReader(
  paseo: unknown,
  sectionKey: "workspaces" | "agents",
  id: string,
  methods: readonly string[],
  options: { timeoutMs?: number; timeoutMessage?: string },
): Promise<{ supported: boolean; raw: unknown }> {
  const cleanId = id.trim();
  if (!cleanId) return { supported: false, raw: null };
  try {
    const handle = refHandle(hostSection(paseo, sectionKey), cleanId);
    const method = handle ? methods.find(m => typeof handle[m] === "function") : undefined;
    if (!handle || !method) return { supported: false, raw: null };
    const fn = handle[method] as () => unknown;
    const raw = await withOptionalTimeout(Promise.resolve().then(() => fn.call(handle)), options.timeoutMs, options.timeoutMessage);
    return { supported: true, raw };
  } catch {
    return { supported: true, raw: null };
  }
}

async function fetchRawWorkspaces(
  paseo: unknown,
  options: ListWorkspacesOptions,
): Promise<{ workspaces: Array<Record<string, unknown>>; ok: boolean }> {
  const workspacesApi = hostSection(paseo, "workspaces");
  if (!workspacesApi || typeof workspacesApi.list !== "function") return { workspaces: [], ok: false };
  try {
    const raw = await withTimeout(
      Promise.resolve((workspacesApi.list as (q: unknown) => unknown).call(workspacesApi, { page: { limit: options.pageLimit ?? 200 } })),
      options.timeoutMs ?? 4_000,
    );
    const entries = extractEntries(raw);
    if (!entries) return { workspaces: [], ok: false };
    return {
      workspaces: entries.filter(
        (entry): entry is Record<string, unknown> =>
          isRecord(entry) && Boolean(nonEmptyString(entry.id)) && (Boolean(options.includeInternal) || entry.internal !== true),
      ),
      ok: true,
    };
  } catch {
    return { workspaces: [], ok: false };
  }
}

const WS_STRING_KEYS = ["name", "title", "projectId", "cwd", "worktreePath", "projectRootPath", "branch"] as const;
type WsStringKey = (typeof WS_STRING_KEYS)[number];
interface RawWorkspaceFields extends Record<WsStringKey, string | null> {
  hasData: boolean; hasArchivedAt: boolean; archivedAt: string | null; metadata: Record<string, unknown> | null;
}

function extractWorkspaceFields(raw: unknown): RawWorkspaceFields | null {
  if (!isRecord(raw)) return null;
  const rec = isRecord(raw.workspace) ? raw.workspace : raw;
  const worktreePath = nonEmptyString(rec.worktreePath);
  const fields: RawWorkspaceFields = {
    hasData: false,
    name: nonEmptyString(rec.name),
    title: nonEmptyString(rec.title),
    projectId: nonEmptyString(rec.projectId),
    cwd: nonEmptyString(rec.cwd) ?? nonEmptyString(rec.workspaceDirectory) ?? worktreePath ?? nonEmptyString(rec.directory) ?? nonEmptyString(rec.path),
    worktreePath,
    projectRootPath: nonEmptyString(rec.projectRootPath),
    branch: nonEmptyString(rec.branch) ?? nonEmptyString(rec.gitBranch),
    hasArchivedAt: Object.prototype.hasOwnProperty.call(rec, "archivedAt") && (rec.archivedAt === null || typeof rec.archivedAt === "string"),
    archivedAt: rec.archivedAt === null ? null : nonEmptyString(rec.archivedAt),
    metadata: isRecord(rec.metadata) ? { ...rec.metadata } : null,
  };
  fields.hasData = Boolean(nonEmptyString(rec.id) || fields.hasArchivedAt || fields.metadata || WS_STRING_KEYS.some(k => fields[k]));
  return fields;
}

type WorkspaceAgentListOptions = Omit<ListAgentsOptions, "workspaceId"> & { bypassCache?: boolean };

export class PaseoHostGateway {
  constructor(private readonly boundHost?: unknown) {}

  private unpackBound<T>(arg1: unknown, arg2?: unknown, arg3?: unknown): { paseo: unknown; id: string; extra: T } {
    const isBound = typeof arg1 === "string" && typeof arg2 !== "string" && arg3 === undefined;
    return { paseo: isBound ? this.boundHost : arg1, id: (isBound ? arg1 : (typeof arg2 === "string" ? arg2 : "")).trim(), extra: (isBound ? arg2 : arg3) as T };
  }

  private hasCapability(arg1: unknown, arg2: string | undefined, sectionKey: "workspaces" | "agents", refMethods: readonly string[], directMethod: string): boolean {
    const { paseo, id } = this.unpackBound<undefined>(arg1, arg2);
    if (!id) return false;
    const section = hostSection(paseo, sectionKey);
    if (!section) return false;
    const handle = refHandle(section, id);
    return Boolean(handle && refMethods.some(m => typeof handle[m] === "function")) || typeof section[directMethod] === "function";
  }

  invalidateAgentsCache(paseo: unknown = this.boundHost): void { invalidateAgentsCache(paseo); }
  invalidateWorkspacesCache(paseo: unknown = this.boundHost): void { invalidateWorkspacesCache(paseo); }
  hydrateWorkspace(paseo: unknown, workspaceId: string, options: HydrateWorkspaceOptions = {}): Promise<HostWorkspaceSnapshot> { return hydrateWorkspace(paseo, workspaceId, options); }
  hydrateWorkspacesBatch(paseo: unknown, workspaceIds: Iterable<string>, options: { listTimeoutMs?: number; refTimeoutMs?: number; maxHydrate?: number; concurrency?: number } = {}): Promise<Map<string, HostWorkspaceSnapshot>> { return hydrateWorkspacesBatch(paseo, workspaceIds, options); }
  async setWorkspaceMetadata(paseo: unknown, workspaceId: string, patch: Record<string, unknown>): Promise<boolean> { const ok = await setWorkspaceMetadata(paseo, workspaceId, patch); if (ok) invalidateWorkspacesCache(paseo); return ok; }
  async setAgentMetadata(paseo: unknown, agentId: string, patch: Record<string, unknown>): Promise<boolean> { const ok = await setAgentMetadata(paseo, agentId, patch); if (ok) invalidateAgentsCache(paseo); return ok; }

  supportsWorkspaceMetadata(workspaceId: string): boolean;
  supportsWorkspaceMetadata(paseo: unknown, workspaceId: string): boolean;
  supportsWorkspaceMetadata(arg1: unknown, arg2?: string): boolean { return this.hasCapability(arg1, arg2, "workspaces", ["setMetadata"], "setMetadata"); }

  supportsAgentSend(agentId: string): boolean;
  supportsAgentSend(paseo: unknown, agentId: string): boolean;
  supportsAgentSend(arg1: unknown, arg2?: string): boolean { return this.hasCapability(arg1, arg2, "agents", ["send", "sendMessage"], "send"); }

  asDeferredHost(paseo: unknown = this.boundHost): DeferredPaseo | null {
    const agents = hostSection(paseo, "agents");
    return agents && typeof agents.ref === "function" ? (paseo as unknown as DeferredPaseo) : null;
  }

  async readHostConfigs(paseo: unknown = this.boundHost): Promise<unknown[]> {
    const out: unknown[] = [];
    if (!isRecord(paseo)) return out;
    const tryPush = async (fn: () => unknown) => {
      try { const val = await Promise.resolve(fn()); if (val !== undefined && val !== null) out.push(val); } catch { /* fallback */ }
    };
    const configApi = isRecord(paseo.config) ? paseo.config : null;
    if (configApi && typeof configApi.get === "function") {
      await tryPush(async () => { const res = await Promise.resolve((configApi.get as () => unknown).call(configApi)); return isRecord(res) && "config" in res ? res.config : res; });
    }
    const daemonApi = isRecord(paseo.daemon) ? paseo.daemon : null;
    if (daemonApi) {
      await tryPush(() => (typeof daemonApi.getConfig === "function" ? (daemonApi.getConfig as () => unknown).call(daemonApi) : daemonApi.config));
    }
    return out;
  }

  async listProjects(paseo: unknown = this.boundHost, options: { timeoutMs?: number } = {}): Promise<HostProjectRecord[]> {
    const projectsApi = hostSection(paseo, "projects");
    if (!projectsApi || typeof projectsApi.list !== "function") return [];
    try {
      const raw = await withTimeout(Promise.resolve((projectsApi.list as () => unknown).call(projectsApi)), options.timeoutMs ?? 4_000);
      const list = isRecord(raw) && Array.isArray(raw.projects) ? raw.projects : Array.isArray(raw) ? raw : [];
      return list.flatMap(entry => {
        if (!isRecord(entry)) return [];
        const projectId = nonEmptyString(entry.projectId);
        return projectId ? [{ projectId, projectDisplayName: typeof entry.projectDisplayName === "string" ? entry.projectDisplayName : "", projectRootPath: typeof entry.projectRootPath === "string" ? entry.projectRootPath : "" }] : [];
      });
    } catch { return []; }
  }

  setWorkspaceMetadataOrThrow(workspaceId: string, patch: Record<string, unknown>): Promise<void>;
  setWorkspaceMetadataOrThrow(paseo: unknown, workspaceId: string, patch: Record<string, unknown>): Promise<void>;
  async setWorkspaceMetadataOrThrow(arg1: unknown, arg2: string | Record<string, unknown>, arg3?: Record<string, unknown>): Promise<void> {
    const { paseo, id: wsId, extra: patch } = this.unpackBound<Record<string, unknown>>(arg1, arg2, arg3);
    if (!wsId) return;
    const workspaces = hostSection(paseo, "workspaces");
    if (!workspaces) return;
    const handle = refHandle(workspaces, wsId);
    if (handle && typeof handle.setMetadata === "function") {
      await (handle.setMetadata as (p: Record<string, unknown>) => Promise<unknown>)(patch);
      invalidateWorkspacesCache(paseo);
      return;
    }
    if (typeof workspaces.setMetadata === "function") {
      await (workspaces.setMetadata as (id: string, p: Record<string, unknown>) => Promise<unknown>)(wsId, patch);
      invalidateWorkspacesCache(paseo);
    }
  }

  readWorkspaceHandleDirectory(handle: unknown): string | null {
    if (!isRecord(handle)) return null;
    const direct = extractWorkspaceFields(handle)?.cwd;
    if (direct) return direct;
    if (typeof handle.current === "function") {
      try { return extractWorkspaceFields((handle.current as () => unknown)())?.cwd ?? null; } catch { /* ignore stale current() */ }
    }
    return null;
  }

  async refreshWorkspaceDescriptor(paseo: unknown, workspaceId: string, options: { timeoutMs?: number; timeoutMessage?: string } = {}): Promise<{ supported: boolean; workspace: Record<string, unknown> | null }> {
    const { supported, raw } = await invokeRefReader(paseo, "workspaces", workspaceId, ["refresh"], options);
    return { supported, workspace: isRecord(raw) ? raw : null };
  }

  async refreshAgentByRef(paseo: unknown, agentId: string | null | undefined, options: { timeoutMs?: number; timeoutMessage?: string } = {}): Promise<HostAgentSnapshot | null> {
    const id = typeof agentId === "string" ? agentId.trim() : "";
    if (!id) return null;
    const { raw } = await invokeRefReader(paseo, "agents", id, ["refresh", "get"], options);
    return raw ? normalizeHostAgent(raw, { fallbackId: id }) : null;
  }

  getWorkspaceRecord(workspaceId: string, options?: HydrateWorkspaceOptions): Promise<HostWorkspaceRecord | null>;
  getWorkspaceRecord(paseo: unknown, workspaceId: string, options?: HydrateWorkspaceOptions): Promise<HostWorkspaceRecord | null>;
  async getWorkspaceRecord(arg1: unknown, arg2?: string | HydrateWorkspaceOptions, arg3?: HydrateWorkspaceOptions): Promise<HostWorkspaceRecord | null> {
    const { paseo, id: wsId, extra } = this.unpackBound<HydrateWorkspaceOptions | undefined>(arg1, arg2, arg3);
    return this.inspectWorkspaceRecord(paseo, wsId, extra ?? {}, false);
  }

  private async inspectWorkspaceRecord(paseo: unknown, wsId: string, options: HydrateWorkspaceOptions, cwdOnly: boolean): Promise<HostWorkspaceRecord | null> {
    if (!wsId) return null;
    const timeoutMs = options.timeoutMs ?? 1_500;
    let found = false;
    let hasAuthoritativeMeta = false;
    let hasArchivedAt = false;
    let archivedAt: string | null = null;
    let metadata: Record<string, unknown> | null = null;
    const state: Record<WsStringKey, string | null> = {
      name: null, title: null, projectId: nonEmptyString(options.hintRepoId),
      cwd: null, worktreePath: null, projectRootPath: null, branch: null,
    };

    const absorb = (raw: unknown, authoritative: boolean): void => {
      const fields = extractWorkspaceFields(raw);
      if (!fields?.hasData) return;
      found = true;
      for (const k of WS_STRING_KEYS) if (authoritative ? Boolean(fields[k]) : !state[k]) state[k] = fields[k] ?? state[k];
      if (fields.hasArchivedAt && (authoritative || !hasArchivedAt)) { hasArchivedAt = true; archivedAt = fields.archivedAt; }
      if (fields.metadata) {
        if (authoritative) { metadata = { ...fields.metadata }; hasAuthoritativeMeta = true; }
        else if (!hasAuthoritativeMeta) metadata = metadata ? { ...fields.metadata, ...metadata } : { ...fields.metadata };
      }
    };

    const workspaces = hostSection(paseo, "workspaces");
    if (workspaces) {
      try {
        const ref = refHandle(workspaces, wsId);
        if (ref) {
          absorb(ref, false);
          if (typeof ref.current === "function") { try { absorb((ref.current as () => unknown)(), false); } catch { /* ignore stale */ } }
          if (typeof ref.refresh === "function") {
            const refreshed = await withTimeout(Promise.resolve((ref.refresh as () => unknown)()), timeoutMs).catch(() => null);
            if (isRecord(refreshed)) absorb(refreshed, true);
          }
        }
        if ((cwdOnly ? (!found || !state.cwd) : (!found || !state.cwd || !metadata || !state.branch)) && typeof workspaces.get === "function") {
          const got = await withTimeout(Promise.resolve((workspaces.get as (id: string) => unknown)(wsId)), timeoutMs).catch(() => null);
          if (isRecord(got)) absorb(got, true);
        }
        if ((cwdOnly ? (!found || !state.cwd) : (!found || !state.cwd || !state.projectId || !metadata)) && typeof workspaces.list === "function") {
          const listed = await this.listWorkspaces(paseo, { timeoutMs: options.listTimeoutMs ?? timeoutMs, includeInternal: true });
          const hit = listed.workspaces.find(entry => nonEmptyString(entry.id) === wsId);
          if (hit) absorb(hit, !found);
        }
      } catch { /* never crash ACL inspection */ }
    }
    if (options.includeDaemonFallback !== false && (!found || !state.cwd)) {
      const daemonSnap = await hydrateWorkspace(undefined, wsId, { includeDaemonFallback: true, timeoutMs }).catch(() => null);
      if (daemonSnap?.found) absorb(daemonSnap, true);
    }
    if (!found) return null;
    const effectiveCwd = state.cwd ?? state.worktreePath ?? state.projectRootPath;
    return {
      id: wsId,
      ...(state.name ? { name: state.name } : {}), ...(state.title ? { title: state.title } : {}),
      ...(state.projectId ? { projectId: state.projectId } : {}), ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(state.worktreePath ? { worktreePath: state.worktreePath } : {}), ...(state.branch ? { branch: state.branch } : {}),
      ...(hasArchivedAt ? { archivedAt } : {}), ...(metadata ? { metadata } : {}),
    };
  }

  resolveWorkspaceCwd(workspaceId: string, options?: HydrateWorkspaceOptions): Promise<string | null>;
  resolveWorkspaceCwd(paseo: unknown, workspaceId: string, options?: HydrateWorkspaceOptions): Promise<string | null>;
  async resolveWorkspaceCwd(arg1: unknown, arg2?: string | HydrateWorkspaceOptions, arg3?: HydrateWorkspaceOptions): Promise<string | null> {
    const { paseo, id: wsId, extra } = this.unpackBound<HydrateWorkspaceOptions | undefined>(arg1, arg2, arg3);
    const record = await this.inspectWorkspaceRecord(paseo, wsId, extra ?? {}, true);
    return record?.cwd ?? record?.worktreePath ?? null;
  }

  sendAgentMessage(agentId: string, text: string, options?: SendAgentMessageOptions): Promise<void>;
  sendAgentMessage(paseo: unknown, agentId: string, text: string, options?: SendAgentMessageOptions): Promise<void>;
  async sendAgentMessage(arg1: unknown, arg2: string, arg3?: string | SendAgentMessageOptions, arg4?: SendAgentMessageOptions): Promise<void> {
    const isBound = typeof arg1 === "string" && typeof arg2 === "string" && typeof arg3 !== "string";
    const paseo = isBound ? this.boundHost : arg1;
    const agentId = (isBound ? arg1 : arg2).trim();
    const text = isBound ? arg2 : (arg3 as string);
    const options = (isBound ? arg3 : arg4) as SendAgentMessageOptions | undefined;
    if (!agentId) throw new Error("agentId is required");
    const agentsApi = hostSection(paseo, "agents");
    if (!agentsApi) throw new Error(`Paseo host does not expose agents API for agent ${agentId}`);

    const sendOpts = { ...(options?.activeTurnBehavior ? { activeTurnBehavior: options.activeTurnBehavior } : {}), ...(options?.messageId ? { messageId: options.messageId } : {}) };
    const optArgs = Object.keys(sendOpts).length > 0 ? [sendOpts] : [];
    const invoke = async (): Promise<void> => {
      const handle = refHandle(agentsApi, agentId);
      const sendFn = handle && (typeof handle.send === "function" ? handle.send : typeof handle.sendMessage === "function" ? handle.sendMessage : null) as ((...a: unknown[]) => unknown) | null;
      if (handle && sendFn) { await sendFn.call(handle, text, ...optArgs); return; }
      if (typeof agentsApi.send === "function") { await (agentsApi.send as (...a: unknown[]) => unknown).call(agentsApi, agentId, text, ...optArgs); return; }
      throw new Error(`Paseo host does not support sending messages to agent ${agentId}`);
    };
    await withOptionalTimeout(invoke(), options?.timeoutMs);
    invalidateAgentsCache(paseo);
  }

  listAgentsByWorkspace(workspaceId: string, options?: WorkspaceAgentListOptions): Promise<HostWorkspaceAgentRecord[]>;
  listAgentsByWorkspace(paseo: unknown, workspaceId: string, options?: WorkspaceAgentListOptions): Promise<HostWorkspaceAgentRecord[]>;
  async listAgentsByWorkspace(arg1: unknown, arg2?: string | WorkspaceAgentListOptions, arg3?: WorkspaceAgentListOptions): Promise<HostWorkspaceAgentRecord[]> {
    const { paseo, id: wsId, extra: options } = this.unpackBound<WorkspaceAgentListOptions | undefined>(arg1, arg2, arg3);
    if (!wsId) return [];
    const listed = await this.listAgents(paseo, { ...options, workspaceId: wsId });
    if (!listed.ok) return [];
    const sawOther = listed.agents.some(a => a.workspaceId !== null && a.workspaceId !== wsId);
    return listed.agents
      .filter(a => (sawOther ? a.workspaceId === wsId : (a.workspaceId === wsId || a.workspaceId === null)))
      .map(a => {
        const name = nonEmptyString(a.raw.name);
        return {
          id: a.id, ...(a.status !== null ? { status: a.status } : {}), ...(a.provider !== null ? { provider: a.provider } : {}),
          ...(name ? { name } : {}), ...(a.title !== null ? { title: a.title } : {}), ...(a.labels ? { labels: a.labels } : {}),
          archivedAt: a.archivedAt, ...(a.updatedAt !== null ? { updatedAt: a.updatedAt } : {}),
        };
      });
  }

  async listAgentsByLabels(paseo: unknown, labels: Readonly<Record<string, string>>, options: ListAgentsByLabelsOptions = {}): Promise<HostAgentSnapshot[]> {
    const entriesToMatch = Object.entries(labels);
    const agentsApi = entriesToMatch.length > 0 ? hostSection(paseo, "agents") : null;
    if (!agentsApi || typeof agentsApi.list !== "function") return [];
    const includeArchived = options.includeArchived ?? false;
    try {
      const raw = await withTimeout(
        Promise.resolve((agentsApi.list as (q: unknown) => unknown).call(agentsApi, { filter: { labels: { ...labels }, includeArchived }, page: { limit: options.pageLimit ?? 50 } })),
        options.timeoutMs ?? 4_000,
      );
      const seen = new Set<string>();
      const results: HostAgentSnapshot[] = [];
      for (const entry of extractEntries(raw) ?? []) {
        const norm = normalizeHostAgent(entry);
        if (!norm || seen.has(norm.id) || (!includeArchived && norm.archivedAt) || !entriesToMatch.every(([k, v]) => norm.labels?.[k] === v)) continue;
        seen.add(norm.id);
        results.push(norm);
      }
      return results;
    } catch { return []; }
  }

  listWorkspaces(paseo: unknown, options: ListWorkspacesOptions = {}): Promise<{ workspaces: Array<Record<string, unknown>>; ok: boolean }> {
    const store = options.bypassCache ? null : (getHostListCache(paseo)?.workspaces ?? null);
    return cachedListFetch(store, `${options.pageLimit ?? 200}|${Boolean(options.includeInternal)}`, () => fetchRawWorkspaces(paseo, options), r => ({ workspaces: [...r.workspaces], ok: r.ok }));
  }

  listAgents(paseo: unknown, options: ListAgentsOptions & { bypassCache?: boolean } = {}): Promise<{ agents: HostAgentSnapshot[]; ok: boolean }> {
    const store = (options.bypassCache || options.paginate) ? null : (getHostListCache(paseo)?.agents ?? null);
    const key = `${Boolean(options.includeArchived)}|${options.workspaceId ?? ""}|${options.pageLimit ?? 200}|${Boolean(options.requireMeaningfulFields)}`;
    return cachedListFetch(store, key, () => listAgents(paseo, options), r => ({ agents: [...r.agents], ok: r.ok }));
  }

  inspectAgent(paseo: unknown, agentId: string | null | undefined, options: InspectAgentOptions = {}): Promise<HostAgentSnapshot | null> { return inspectAgent(paseo, agentId, options, (h, o) => this.listAgents(h, o)); }
  probeAgentActive(paseo: unknown, agentId: string, options: { timeoutMs?: number } = {}): Promise<boolean | null> { return probeAgentActive(paseo, agentId, options); }
  findLatestWorkspaceAgent(paseo: unknown, workspaceId: string, options: { timeoutMs?: number; includeArchived?: boolean } = {}): Promise<HostAgentSnapshot | null> { return findLatestWorkspaceAgent(paseo, workspaceId, options, (h, o) => this.listAgents(h, o)); }
  readAgentMetadata(paseo: unknown, agentId: string, cachedMetadata?: Record<string, unknown> | null, options: { timeoutMs?: number } = {}): Promise<Record<string, unknown> | null> { return readAgentMetadata(paseo, agentId, cachedMetadata, options, (h, o) => this.listAgents(h, o)); }
  readAgentCachedSnapshot(paseo: unknown, agentId: string | null | undefined): AgentCachedSnapshot | null { return readAgentCachedSnapshot(paseo, agentId); }
  refetchAgentTimeline(paseo: unknown, agentId: string | null | undefined, options: AgentTimelineRefetchOptions = {}): Promise<AgentTimelineRefetchResult | null> { return refetchAgentTimeline(paseo, agentId, options); }
  appendAgentTimeline(paseo: unknown, agentId: string | null | undefined, item: { id: string; kind: string; version?: number; data: unknown }): Promise<boolean> { return appendAgentTimeline(paseo, agentId, item); }
}

export const paseoHostGateway = new PaseoHostGateway();
export function wrapPaseoHost(paseo: unknown): PaseoHostGateway { return paseo instanceof PaseoHostGateway ? paseo : new PaseoHostGateway(paseo); }
