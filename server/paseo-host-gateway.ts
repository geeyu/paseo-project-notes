import {
  appendAgentTimeline,
  findLatestWorkspaceAgent,
  inspectAgent,
  listAgents,
  probeAgentActive,
  readAgentMetadata,
  setAgentMetadata,
  type InspectAgentOptions,
  type ListAgentsOptions,
} from "./gateway/agent-hydration";
import {
  asHost,
  extractEntries,
  isRecord,
  nonEmptyString,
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
export type { InspectAgentOptions, ListAgentsOptions } from "./gateway/agent-hydration";

export interface ListWorkspacesOptions {
  pageLimit?: number;
  timeoutMs?: number;
  includeInternal?: boolean;
  bypassCache?: boolean;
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

export class PaseoHostGateway {
  invalidateAgentsCache(paseo?: unknown): void {
    invalidateAgentsCache(paseo);
  }

  invalidateWorkspacesCache(paseo?: unknown): void {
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

  appendAgentTimeline(
    paseo: unknown,
    agentId: string | null | undefined,
    item: { id: string; kind: string; version?: number; data: unknown },
  ): Promise<boolean> {
    return appendAgentTimeline(paseo, agentId, item);
  }
}

export const paseoHostGateway = new PaseoHostGateway();
