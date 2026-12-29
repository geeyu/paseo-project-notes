import type { BoardItem } from "../../shared/schema";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist";
import type { DaemonWorkspaceSnapshot } from "../daemon-rpc";
import type { LinkIndex } from "../links";
import {
  paseoHostGateway,
  type HostAgentSnapshot,
  type HostWorkspaceSnapshot,
} from "../paseo-host-gateway";
import type { BoardStore } from "../store";
import { agentPriorityScore, agentRecency } from "./blockers";
import {
  isRecord,
  nonEmptyString,
  normalizePoolId,
  type RawAgent,
  type RawWorkspace,
} from "./types";

function hostWorkspaceSnapshotToRaw(snap: HostWorkspaceSnapshot): RawWorkspace | "internal" | null {
  if (snap.internal === true) return "internal";
  if (!snap.found) return null;
  return {
    id: snap.id,
    name: snap.name,
    title: snap.title,
    projectId: snap.projectId,
    workspaceDirectory: snap.workspaceDirectory,
    projectRootPath: snap.projectRootPath,
    status: snap.status,
    archivedAt: snap.archivedAt,
    archivingAt: snap.archivingAt,
    internal: snap.internal,
    metadata: snap.metadata,
  };
}

function recordToRawWorkspace(raw: Record<string, unknown>, fallbackId?: string): RawWorkspace | "internal" | null {
  if (raw.internal === true) return "internal";
  const id = nonEmptyString(raw.id) ?? (fallbackId ? nonEmptyString(fallbackId) : null);
  if (!id) return null;
  const dir = nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory);
  return {
    id,
    name: nonEmptyString(raw.name),
    title: nonEmptyString(raw.title),
    projectId: nonEmptyString(raw.projectId),
    workspaceDirectory: dir,
    projectRootPath: nonEmptyString(raw.projectRootPath),
    status: nonEmptyString(raw.status),
    attention: nonEmptyString(raw.attention),
    attentionReason: nonEmptyString(raw.attentionReason),
    activityAt: nonEmptyString(raw.activityAt),
    statusEnteredAt: nonEmptyString(raw.statusEnteredAt),
    updatedAt: nonEmptyString(raw.updatedAt),
    archivedAt: nonEmptyString(raw.archivedAt),
    archivingAt: nonEmptyString(raw.archivingAt),
    internal: typeof raw.internal === "boolean" ? raw.internal : undefined,
    metadata: isRecord(raw.metadata) ? raw.metadata : null,
  };
}

function hostAgentSnapshotToRaw(snap: HostAgentSnapshot): RawAgent {
  return {
    id: snap.id,
    workspaceId: snap.workspaceId,
    title: snap.title,
    status: snap.status,
    attention: snap.attention,
    attentionReason: nonEmptyString(snap.raw.attentionReason) ?? snap.attention,
    attentionTimestamp: nonEmptyString(snap.raw.attentionTimestamp),
    pendingPermissions: snap.pendingPermissions,
    pendingPermissionCount: snap.pendingPermissionCount,
    lastError: snap.raw.lastError,
    archivedAt: snap.archivedAt,
    background: snap.background,
    parentAgentId: snap.parentAgentId,
    labels: snap.labels ?? null,
    metadata: snap.metadata ?? null,
    lastUserMessageAt: snap.lastUserMessageAt,
    updatedAt: snap.updatedAt,
    createdAt: snap.createdAt,
  };
}

/** Hydrates one workspace via `PaseoHostGateway` (zero raw SDK probing). */
export async function fetchPaseoWorkspaceById(
  paseo: unknown,
  workspaceId: string,
): Promise<RawWorkspace | "internal" | null> {
  const snap = await paseoHostGateway.hydrateWorkspace(paseo, workspaceId, {
    strategy: "ref-first",
    timeoutMs: 1_500,
    includeDaemonFallback: false,
  });
  return hostWorkspaceSnapshotToRaw(snap);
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

/** Hydrates one agent via `PaseoHostGateway.inspectAgent` (zero raw SDK probing). */
export async function fetchPaseoAgentById(paseo: unknown, agentId: string): Promise<RawAgent | null> {
  const snap = await paseoHostGateway.inspectAgent(paseo, agentId, {
    timeoutMs: 1_500,
    fallbackToList: false,
  });
  return snap ? hostAgentSnapshotToRaw(snap) : null;
}

/** Lists workspaces via `PaseoHostGateway.listWorkspaces` (zero raw SDK probing). */
export async function listPaseoWorkspaces(paseo: unknown): Promise<RawWorkspace[]> {
  const listed = await paseoHostGateway
    .listWorkspaces(paseo, { pageLimit: 200, timeoutMs: 4_000 })
    .catch(() => ({ workspaces: [], ok: false }));
  const out: RawWorkspace[] = [];
  for (const entry of listed.workspaces) {
    const normalized = recordToRawWorkspace(entry);
    if (normalized && normalized !== "internal") out.push(normalized);
  }
  return out;
}

/** Lists non-archived agents via `PaseoHostGateway.listAgents` (zero raw SDK probing). */
export async function listPaseoAgentsWithStatus(
  paseo: unknown,
  workspaceId?: string,
): Promise<{ ok: boolean; agents: RawAgent[] }> {
  const listed = await paseoHostGateway
    .listAgents(paseo, {
      includeArchived: false,
      ...(workspaceId ? { workspaceId } : {}),
      pageLimit: 200,
      timeoutMs: 4_000,
    })
    .catch(() => ({ agents: [], ok: false }));
  return {
    ok: listed.ok,
    agents: listed.agents.map(hostAgentSnapshotToRaw),
  };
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
