import { withTimeout } from "../timeout";
import {
  asHost,
  extractEntries,
  extractStringLabels,
  isRecord,
  isSubagentLike,
  nonEmptyString,
  normalizeHostAgent,
  unwrapAgentRecord,
  type HostAgentSnapshot,
} from "./identity";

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

export interface AgentCachedSnapshot {
  status: string | null;
  cwd: string | null;
  labels: Record<string, string> | null;
  metadata: Record<string, unknown> | null;
}

export interface AgentTimelineRefetchOptions {
  direction?: "tail" | "before";
  limit?: number;
  projection?: "projected" | "raw";
  wholeTurns?: boolean;
  timeoutMs?: number;
}

export interface AgentTimelineRefetchResult {
  entries: unknown[];
  agent: AgentCachedSnapshot | null;
  afterCurrent: AgentCachedSnapshot | null;
}

type ListAgentsFn = (
  paseo: unknown,
  options?: ListAgentsOptions,
) => Promise<{ agents: HostAgentSnapshot[]; ok: boolean }>;

function agentRecencyStamp(agent: HostAgentSnapshot): string {
  return agent.lastUserMessageAt ?? agent.updatedAt ?? agent.createdAt ?? "";
}

/** Safely writes metadata keys to a Paseo agent; swallows unsupported-host or transient errors. */
export async function setAgentMetadata(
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
export async function listAgents(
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
export async function inspectAgent(
  paseo: unknown,
  agentId: string | null | undefined,
  options: InspectAgentOptions = {},
  listAgentsFn: ListAgentsFn = listAgents,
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
    const listed = await listAgentsFn(paseo, {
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
export async function probeAgentActive(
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
export async function findLatestWorkspaceAgent(
  paseo: unknown,
  workspaceId: string,
  options: { timeoutMs?: number; includeArchived?: boolean } = {},
  listAgentsFn: ListAgentsFn = listAgents,
): Promise<HostAgentSnapshot | null> {
  const wsId = workspaceId.trim();
  if (!wsId) return null;
  const listed = await listAgentsFn(paseo, {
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
export async function readAgentMetadata(
  paseo: unknown,
  agentId: string,
  cachedMetadata?: Record<string, unknown> | null,
  options: { timeoutMs?: number } = {},
  listAgentsFn: ListAgentsFn = listAgents,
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
      const listed = await listAgentsFn(paseo, { includeArchived: false, timeoutMs: 3_000 });
      const found = listed.agents.find(a => a.id === id);
      if (found?.metadata) return found.metadata;
    }
  } catch {
    /* ignore metadata probe failure */
  }
  return cachedMetadata ?? null;
}

/** Appends a plugin timeline item via `agents.ref(id).timeline.append(...)` or structural `paseo.timeline.emit(...)`. */
export async function appendAgentTimeline(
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

function extractAgentCachedSnapshot(
  raw: unknown,
  fallbackMetadata?: unknown,
): AgentCachedSnapshot | null {
  const cur = unwrapAgentRecord(raw);
  const metadata = (cur && isRecord(cur.metadata) ? cur.metadata : null)
    ?? (isRecord(fallbackMetadata) ? fallbackMetadata : null);
  const labels = cur ? (extractStringLabels(cur.labels) ?? null) : null;
  const status = cur && typeof cur.status === "string" && cur.status.trim() ? cur.status : null;
  const cwd = cur ? nonEmptyString(cur.cwd) : null;
  if (!metadata && !labels && !status && !cwd) return null;
  return { status, cwd, labels, metadata };
}

/** Reads sync cached snapshot from `agents.ref(id).current()` / `ref.metadata` with zero I/O. */
export function readAgentCachedSnapshot(
  paseo: unknown,
  agentId: string | null | undefined,
): AgentCachedSnapshot | null {
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!id) return null;
  const host = asHost(paseo);
  const agentsApi = host && isRecord(host.agents) ? host.agents : null;
  if (!agentsApi || typeof agentsApi.ref !== "function") return null;
  try {
    const handle = agentsApi.ref(id);
    if (!isRecord(handle)) return null;
    const curRaw = typeof handle.current === "function" ? handle.current() : null;
    return extractAgentCachedSnapshot(curRaw, handle.metadata);
  } catch {
    return null;
  }
}

/** Refetches an agent's timeline page via `agents.ref(id).timeline.refetch(...)` and returns normalized entries & snapshots. */
export async function refetchAgentTimeline(
  paseo: unknown,
  agentId: string | null | undefined,
  options: AgentTimelineRefetchOptions = {},
): Promise<AgentTimelineRefetchResult | null> {
  const id = typeof agentId === "string" ? agentId.trim() : "";
  if (!id) return null;
  const host = asHost(paseo);
  const agentsApi = host && isRecord(host.agents) ? host.agents : null;
  if (!agentsApi || typeof agentsApi.ref !== "function") return null;
  try {
    const handle = agentsApi.ref(id);
    if (!isRecord(handle) || !isRecord(handle.timeline) || typeof handle.timeline.refetch !== "function") {
      return null;
    }
    const pageRaw = await withTimeout(
      Promise.resolve(
        handle.timeline.refetch({
          direction: options.direction ?? "tail",
          limit: options.limit ?? 24,
          projection: options.projection ?? "projected",
          ...(options.wholeTurns !== undefined ? { wholeTurns: options.wholeTurns } : {}),
        }),
      ),
      options.timeoutMs ?? 5_000,
    );
    const page = isRecord(pageRaw) ? pageRaw : null;
    const entries = page && Array.isArray(page.entries)
      ? page.entries
      : page && Array.isArray(page.rows)
        ? page.rows
        : [];
    const agent = page && isRecord(page.agent) ? extractAgentCachedSnapshot(page.agent) : null;
    const afterCurrentRaw = typeof handle.current === "function" ? handle.current() : null;
    const afterCurrent = extractAgentCachedSnapshot(afterCurrentRaw, handle.metadata);
    return { entries, agent, afterCurrent };
  } catch {
    return null;
  }
}
