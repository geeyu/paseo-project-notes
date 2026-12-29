import type { BoardItem } from "../../shared/schema";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist";
import type { DaemonWorkspaceSnapshot } from "../daemon-rpc";
import type { LinkIndex } from "../links";
import type { BoardStore } from "../store";
import { withTimeout } from "../timeout";
import { agentPriorityScore, agentRecency } from "./blockers";
import {
  isRecord,
  nonEmptyString,
  normalizePoolId,
  type RawAgent,
  type RawWorkspace,
} from "./types";

export async function fetchPaseoWorkspaceById(
  paseo: unknown,
  workspaceId: string,
): Promise<RawWorkspace | "internal" | null> {
  if (!isRecord(paseo) || !isRecord(paseo.workspaces) || typeof paseo.workspaces.ref !== "function") return null;
  try {
    const ref = (paseo.workspaces.ref as (id: string) => unknown)(workspaceId);
    if (!isRecord(ref) || typeof ref.refresh !== "function") return null;
    const refreshed = await withTimeout(Promise.resolve((ref.refresh as () => unknown)()), 1_500);
    const raw = isRecord(refreshed)
      ? refreshed
      : typeof ref.current === "function"
        ? (ref.current as () => unknown)()
        : null;
    if (!isRecord(raw)) return null;
    if (raw.internal === true) return "internal";
    const id = nonEmptyString(raw.id) ?? workspaceId;
    const dir =
      nonEmptyString(raw.workspaceDirectory)
      ?? nonEmptyString(raw.directory)
      ?? (typeof ref.directory === "string" && ref.directory.trim() ? ref.directory.trim() : null);
    return {
      ...(raw as unknown as RawWorkspace),
      id,
      ...(dir ? { workspaceDirectory: dir } : {}),
    };
  } catch {
    return null;
  }
}

export function fromDaemonSnapshot(snap: DaemonWorkspaceSnapshot): RawWorkspace | null {
  if (snap.internal === true) return null;
  return {
    id: snap.id,
    name: snap.name ?? null,
    title: snap.title ?? null,
    projectId: snap.projectId ?? null,
    workspaceDirectory: snap.workspaceDirectory ?? null,
    status: snap.status ?? null,
    activityAt: snap.activityAt ?? null,
    archivedAt: snap.archivedAt ?? null,
    archivingAt: snap.archivingAt ?? null,
    internal: snap.internal,
    metadata: snap.metadata ?? null,
  };
}

export async function fetchPaseoAgentById(paseo: unknown, agentId: string): Promise<RawAgent | null> {
  if (!isRecord(paseo) || !isRecord(paseo.agents) || typeof paseo.agents.ref !== "function") return null;
  try {
    const ref = (paseo.agents.ref as (id: string) => unknown)(agentId);
    if (!isRecord(ref)) return null;
    const read = typeof ref.refresh === "function" ? ref.refresh : typeof ref.get === "function" ? ref.get : null;
    if (!read) return null;
    const raw = await withTimeout(Promise.resolve((read as () => unknown).call(ref)), 1_500);
    if (!isRecord(raw)) return null;
    const candidate = isRecord(raw.agent) ? raw.agent : raw;
    const id = nonEmptyString(candidate.id) ?? agentId;
    return { ...(candidate as unknown as RawAgent), id };
  } catch {
    return null;
  }
}

export async function listPaseoWorkspaces(paseo: unknown): Promise<RawWorkspace[]> {
  if (!isRecord(paseo) || !isRecord(paseo.workspaces) || typeof paseo.workspaces.list !== "function") return [];
  try {
    const result = (await withTimeout(
      Promise.resolve((paseo.workspaces.list as (arg: unknown) => unknown)({ page: { limit: 200 } })),
      4_000,
    )) as { entries?: unknown[] } | null;
    if (!Array.isArray(result?.entries)) return [];
    const list: RawWorkspace[] = [];
    for (const raw of result.entries) {
      if (!isRecord(raw)) continue;
      const id = nonEmptyString(raw.id);
      if (!id || raw.internal === true) continue;
      list.push(raw as unknown as RawWorkspace);
    }
    return list;
  } catch {
    return [];
  }
}

export async function listPaseoAgentsWithStatus(
  paseo: unknown,
  workspaceId?: string,
): Promise<{ ok: boolean; agents: RawAgent[] }> {
  if (!isRecord(paseo) || !isRecord(paseo.agents) || typeof paseo.agents.list !== "function") {
    return { ok: false, agents: [] };
  }
  try {
    const result = (await withTimeout(
      Promise.resolve(
        (paseo.agents.list as (arg: unknown) => unknown)({
          filter: {
            includeArchived: false,
            ...(workspaceId ? { workspaceId } : {}),
          },
          page: { limit: 200 },
        }),
      ),
      4_000,
    )) as { entries?: unknown[] } | null;
    if (!Array.isArray(result?.entries)) return { ok: false, agents: [] };
    const list: RawAgent[] = [];
    for (const rawEntry of result.entries) {
      if (!isRecord(rawEntry)) continue;
      const candidate = isRecord(rawEntry.agent) ? rawEntry.agent : rawEntry;
      const id = nonEmptyString(candidate.id);
      if (!id) continue;
      list.push(candidate as unknown as RawAgent);
    }
    return { ok: true, agents: list };
  } catch {
    return { ok: false, agents: [] };
  }
}

export async function listPaseoAgents(paseo: unknown, workspaceId?: string): Promise<RawAgent[]> {
  return (await listPaseoAgentsWithStatus(paseo, workspaceId)).agents;
}

export interface WorkspaceAgentRegistry {
  primaryAgentByWs: Map<string, RawAgent>;
  archivedAgentByWs: Map<string, RawAgent>;
  registerPrimary(wsId: string, agent: RawAgent): void;
  registerArchived(wsId: string, agent: RawAgent): void;
}

export function createWorkspaceAgentRegistry(): WorkspaceAgentRegistry {
  const primaryAgentByWs = new Map<string, RawAgent>();
  const archivedAgentByWs = new Map<string, RawAgent>();

  return {
    primaryAgentByWs,
    archivedAgentByWs,
    registerPrimary(wsId: string, agent: RawAgent): void {
      const existing = primaryAgentByWs.get(wsId);
      if (!existing) {
        primaryAgentByWs.set(wsId, agent);
        return;
      }
      const nextScore = agentPriorityScore(agent);
      const prevScore = agentPriorityScore(existing);
      if (nextScore > prevScore || (nextScore === prevScore && agentRecency(agent) > agentRecency(existing))) {
        primaryAgentByWs.set(wsId, agent);
      }
    },
    registerArchived(wsId: string, agent: RawAgent): void {
      const existing = archivedAgentByWs.get(wsId);
      if (!existing || agentRecency(agent) > agentRecency(existing)) {
        archivedAgentByWs.set(wsId, agent);
      }
    },
  };
}

/**
 * Resolves a workspace's effective pool ID in precedence order:
 * 1. `linkIdx.projectBySpace`
 * 2. valid `workspace.metadata[POOL_ID]`
 * 3. linked task's `poolId` (unless the user explicitly marked `POOL_UNASSIGNED_BY_USER`)
 */
export function resolveWorkspacePoolId(args: {
  wsId: string;
  ws: RawWorkspace | undefined;
  linkIdx: LinkIndex | null;
  poolById: ReadonlyMap<string, unknown>;
  taskIds: Iterable<string> | undefined;
  taskById: ReadonlyMap<string, BoardItem>;
}): string | null {
  const fromLink = normalizePoolId(args.linkIdx?.projectBySpace.get(args.wsId));
  const rawFromMeta = normalizePoolId(args.ws?.metadata?.[WORKSPACE_META_KEYS.POOL_ID]);
  const validFromMeta = rawFromMeta && args.poolById.has(rawFromMeta) ? rawFromMeta : null;
  const unassignedByUser = args.ws?.metadata?.[WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER] === true;
  let fromTask: string | null = null;
  if (!fromLink && !validFromMeta && !unassignedByUser && args.taskIds) {
    for (const taskId of args.taskIds) {
      const candidatePool = normalizePoolId(args.taskById.get(taskId)?.poolId);
      if (candidatePool) {
        fromTask = candidatePool;
        break;
      }
    }
  }
  return fromLink ?? validFromMeta ?? (unassignedByUser ? null : fromTask);
}

export function indexLaunchWorkspaces(
  launchRecords: ReadonlyArray<{ workspaceId?: string | null; itemId?: string | null; archivedAt?: string | null }>,
): {
  launchWsByTask: Map<string, Set<string>>;
  launchRecordsByWs: Map<string, Array<{ archivedAt?: string | null }>>;
} {
  const launchWsByTask = new Map<string, Set<string>>();
  const launchRecordsByWs = new Map<string, Array<{ archivedAt?: string | null }>>();
  for (const record of launchRecords) {
    if (!record.workspaceId) continue;
    const list = launchRecordsByWs.get(record.workspaceId) ?? [];
    list.push(record);
    launchRecordsByWs.set(record.workspaceId, list);
    if (record.itemId) {
      let wsSet = launchWsByTask.get(record.itemId);
      if (!wsSet) {
        wsSet = new Set();
        launchWsByTask.set(record.itemId, wsSet);
      }
      wsSet.add(record.workspaceId);
    }
  }
  return { launchWsByTask, launchRecordsByWs };
}

export async function fetchActiveTasksByIds(
  boards: BoardStore,
  ids: ReadonlySet<string>,
): Promise<Map<string, BoardItem>> {
  const result = new Map<string, BoardItem>();
  if (ids.size === 0) return result;
  if (typeof boards.getItemsByIds === "function") {
    const map = await boards
      .getItemsByIds(ids)
      .catch(() => new Map<string, { item: BoardItem; projectId: string }>());
    for (const [id, entry] of map.entries()) {
      if (entry.item.deletedAt === null && entry.item.kind === "task") {
        result.set(id, entry.item);
      }
    }
    return result;
  }
  const allBoards = await boards.readAll().catch(() => []);
  for (const board of allBoards) {
    for (const item of board.items) {
      if (item.deletedAt === null && item.kind === "task" && ids.has(item.id)) {
        result.set(item.id, item);
      }
    }
  }
  return result;
}
