import { randomUUID } from "node:crypto";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import PQueue from "p-queue";
import { z } from "zod";
import { t } from "../shared/i18n";
import type { BoardItem } from "../shared/schema";
import {
  PROJECT_ACTION_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
  projectActionTimelineSchema,
  spaceNeedsYouMetaSchema,
  spaceTaskStatsSchema,
  type ProjectActionTimelineData,
  type SpaceTaskStats,
} from "../shared/space-checklist-schema";
import { keyFromDirectory } from "./canvas/paths";
import type { LinkStore } from "./links";
import {
  ERROR_AGENT_STATUSES,
  isSubagentLike,
  parseAgentPendingPermissions,
  paseoHostGateway,
  type HostAgentSnapshot,
  type PaseoHostLike,
} from "./paseo-host-gateway";
import type { BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";

/**
 * Structural host interface for Paseo workspace metadata, agent listing, and timeline card emission.
 * Intentionally keeps ZERO `@getpaseo/*` imports so CLI bundles (`bin/notes.mjs`) stay prod-dep-only.
 */
export type PaseoWorkspaceSyncHost = PaseoHostLike;

export interface PendingProjectActionPayload {
  kind: "auto_create_pool" | "auto_switch_pool" | "confirm_switch_pool";
  targetPoolId: string | null;
  targetPoolName: string;
  previousPoolId: string | null;
  previousPoolName: string | null;
  repoId: string | null;
  reason: string;
  createdAt: string;
  /** Optional fields preserving exact timeline card fidelity when flushed on first agent open. */
  actionId?: string;
  mode?: "applied" | "proposal";
  cardKind?: ProjectActionTimelineData["kind"];
  migrateSpaceTasks?: boolean;
  migratedTasks?: number;
}

const PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000;

const pendingProjectActionSchema = z.object({
  kind: z.enum(["auto_create_pool", "auto_switch_pool", "confirm_switch_pool"]),
  targetPoolId: z.string().max(512).nullable(),
  targetPoolName: z.string().min(1).max(120),
  previousPoolId: z.string().max(512).nullable(),
  previousPoolName: z.string().max(120).nullable(),
  repoId: z.string().max(512).nullable(),
  reason: z.string().max(400),
  createdAt: z.string().min(1),
  actionId: z.string().min(1).max(160).optional(),
  mode: z.enum(["applied", "proposal"]).optional(),
  cardKind: z.enum(["auto_create_pool", "auto_bind_pool", "switch_pool", "create_and_switch_pool"]).optional(),
  migrateSpaceTasks: z.boolean().optional(),
  migratedTasks: z.number().int().nonnegative().optional(),
});

/** Per-workspace in-process serialization queue (`p-queue`, `concurrency: 1`) preventing races across concurrent hooks. */
const workspaceOpQueues = new Map<string, PQueue>();
/** Bounded in-memory cache of workspaces whose pending project action outbox was confirmed empty or flushed. */
const MAX_FLUSHED_PENDING_CACHE = 512;
const flushedPendingActionWorkspaces = new LRUCache<string, true>({ max: MAX_FLUSHED_PENDING_CACHE });
/** Bounded in-memory set of consumed pending action IDs preventing replay across concurrent hooks. */
const MAX_CONSUMED_ACTION_IDS = 512;
const consumedPendingActionIds = new LRUCache<string, true>({ max: MAX_CONSUMED_ACTION_IDS });

function markPendingActionFlushed(workspaceId: string): void {
  const key = workspaceId.trim();
  if (!key) return;
  flushedPendingActionWorkspaces.set(key, true);
}

function rememberConsumedActionId(actionId: string): void {
  const key = actionId.trim();
  if (!key) return;
  consumedPendingActionIds.set(key, true);
}

export function invalidatePendingActionFlushed(workspaceId: string): void {
  const key = workspaceId.trim();
  if (!key) return;
  flushedPendingActionWorkspaces.delete(key);
}

export function isPendingActionFlushed(workspaceId: string): boolean {
  const key = workspaceId.trim();
  return Boolean(key) && flushedPendingActionWorkspaces.has(key);
}

export function clearPendingActionFlushCache(): void {
  flushedPendingActionWorkspaces.clear();
  consumedPendingActionIds.clear();
}

export function enqueueWorkspaceOp<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const key = workspaceId.trim();
  if (!key) return fn();
  let queue = workspaceOpQueues.get(key);
  if (!queue) {
    queue = new PQueue({ concurrency: 1 });
    workspaceOpQueues.set(key, queue);
  }
  return queue.add(fn).finally(() => {
    if (queue!.size === 0 && queue!.pending === 0 && workspaceOpQueues.get(key) === queue) {
      workspaceOpQueues.delete(key);
    }
  });
}

/** Awaits completion of all currently queued/running per-workspace serialized operations. */
export async function waitAllWorkspaceOpsIdle(): Promise<void> {
  while (workspaceOpQueues.size > 0) {
    const pending = [...workspaceOpQueues.values()].map(queue => queue.onIdle());
    await Promise.allSettled(pending);
    if ([...workspaceOpQueues.values()].every(queue => queue.size === 0 && queue.pending === 0)) {
      break;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Builds the localized title for a `project-action` interactive timeline card. */
export function buildProjectActionCardTitle(
  mode: ProjectActionTimelineData["mode"],
  kind: ProjectActionTimelineData["kind"],
  targetPoolName: string,
): string {
  if (mode === "proposal") {
    if (kind === "create_and_switch_pool") return t("projectAction.proposalCreateSwitch", { name: targetPoolName }) || targetPoolName;
    return t("projectAction.proposalSwitch", { name: targetPoolName }) || targetPoolName;
  }
  if (kind === "auto_create_pool") return t("projectAction.appliedAutoCreate", { name: targetPoolName }) || targetPoolName;
  if (kind === "auto_bind_pool") return t("projectAction.appliedAutoBind", { name: targetPoolName }) || targetPoolName;
  if (kind === "create_and_switch_pool") return t("projectAction.appliedCreateSwitch", { name: targetPoolName }) || targetPoolName;
  return t("projectAction.appliedSwitch", { name: targetPoolName }) || targetPoolName;
}

/** Emits a validated `project-action` timeline card via Paseo SDK (`agents.ref(id).timeline.append`) or structural `timeline.emit`. */
export async function emitProjectActionTimelineCard(
  paseo: PaseoWorkspaceSyncHost | undefined,
  agentId: string | null,
  data: ProjectActionTimelineData,
): Promise<boolean> {
  if (!agentId || !isRecord(paseo)) return false;
  let validated: ProjectActionTimelineData;
  try {
    validated = projectActionTimelineSchema.parse(data);
  } catch {
    return false;
  }
  return paseoHostGateway.appendAgentTimeline(paseo, agentId, {
    id: `project-action:${validated.actionId}`,
    kind: PROJECT_ACTION_TIMELINE_KIND,
    version: 1,
    data: validated,
  });
}

/** Safely writes metadata keys to a Paseo workspace; swallows unsupported-host or transient errors. */
export async function syncWorkspaceMetadataSafe(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const wsId = workspaceId.trim();
  if (!wsId) return false;
  if (WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION in patch && patch[WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION] != null) {
    invalidatePendingActionFlushed(wsId);
  }
  return paseoHostGateway.setWorkspaceMetadata(paseo, wsId, patch);
}

export interface WorkspaceTaskStatsDesignsProvider {
  statusForWorkspace?: (
    wsId: string,
    cwdKey?: string | null,
  ) => Promise<
    | { count: number; totalOpenDecisions?: number; design?: { lifecycleState?: string; openDecisions?: number } | null }
    | Array<{ lifecycleState?: string; openDecisionCount?: number; openDecisions?: number; archived?: boolean }>
    | null
    | undefined
  >;
}

export interface SyncWorkspaceTaskStatsDeps {
  paseo?: PaseoWorkspaceSyncHost;
  workspaceId: string;
  cwd?: string | null;
  boards: BoardStore;
  links: LinkStore;
  designs?: WorkspaceTaskStatsDesignsProvider;
  launches?: { taskIdsForWorkspace?: (wsId: string) => Promise<string[]> };
}

export interface LegacySyncWorkspaceTaskStatsDeps {
  boards: BoardStore;
  links: LinkStore;
  designs?: WorkspaceTaskStatsDesignsProvider;
  launches?: { taskIdsForWorkspace?: (wsId: string) => Promise<string[]> };
}

/**
 * Computes zero-polling Space task & design counts using `boards.getItemsByIds(taskIds)` (never `readAll`)
 * and syncs them into `workspace.metadata[WORKSPACE_META_KEYS.TASK_STATS]`.
 */
export async function syncWorkspaceTaskStatsMetadata(
  deps: SyncWorkspaceTaskStatsDeps,
): Promise<SpaceTaskStats>;
export async function syncWorkspaceTaskStatsMetadata(
  deps: LegacySyncWorkspaceTaskStatsDeps,
  paseo: PaseoWorkspaceSyncHost | unknown | undefined,
  workspaceId: string,
  cwd?: string | null,
): Promise<SpaceTaskStats>;
export async function syncWorkspaceTaskStatsMetadata(
  deps: SyncWorkspaceTaskStatsDeps | LegacySyncWorkspaceTaskStatsDeps,
  paseoArg?: PaseoWorkspaceSyncHost | unknown | undefined,
  workspaceIdArg?: string,
  cwdArg?: string | null,
): Promise<SpaceTaskStats> {
  const isObjectCall = "workspaceId" in deps && typeof deps.workspaceId === "string";
  const paseo = (isObjectCall ? deps.paseo : paseoArg) as PaseoWorkspaceSyncHost | undefined;
  const wsId = (isObjectCall ? deps.workspaceId : (workspaceIdArg ?? "")).trim();
  const cwd = isObjectCall ? deps.cwd : cwdArg;
  const cwdKey = cwd && !cwd.startsWith("pn:") ? keyFromDirectory(cwd) : null;

  return enqueueWorkspaceOp(wsId, async () => {
    const [linkIndex, launchTaskIds, designStatus] = await Promise.all([
      deps.links.snapshotIndex().catch(() => null),
      deps.launches?.taskIdsForWorkspace ? deps.launches.taskIdsForWorkspace(wsId).catch(() => []) : Promise.resolve([]),
      deps.designs?.statusForWorkspace ? deps.designs.statusForWorkspace(wsId, cwdKey).catch(() => null) : Promise.resolve(null),
    ]);

    const taskIds = new Set<string>([
      ...(linkIndex?.tasksBySpace.get(wsId) ?? []),
      ...launchTaskIds,
    ]);

    let active = 0;
    let doing = 0;
    let done = 0;
    let inbox = 0;

    if (taskIds.size > 0) {
      let itemsMap: Map<string, { item: BoardItem; projectId: string }>;
      if (typeof deps.boards.getItemsByIds === "function") {
        itemsMap = await deps.boards.getItemsByIds(taskIds).catch(() => new Map());
      } else {
        const foundList = await Promise.all([...taskIds].map(id => deps.boards.getItem(id).catch(() => null)));
        itemsMap = new Map();
        for (const found of foundList) {
          if (found) itemsMap.set(found.item.id, found);
        }
      }
      for (const { item } of itemsMap.values()) {
        if (item.deletedAt !== null || item.kind === "prompt") continue;
        if (item.status === "doing") {
          doing += 1;
          active += 1;
        } else if (item.status === "todo") {
          active += 1;
        } else if (item.status === "done") {
          done += 1;
        } else if (item.status === "inbox") {
          inbox += 1;
        }
      }
    }

    let designCount: number;
    if (Array.isArray(designStatus)) {
      designCount = designStatus.filter(entry => !entry.archived).length;
    } else if (isRecord(designStatus) && typeof designStatus.count === "number") {
      designCount = Math.max(0, Math.floor(designStatus.count));
    } else {
      designCount = linkIndex?.designsBySpace.get(wsId)?.length ?? 0;
    }

    const stats = spaceTaskStatsSchema.parse({
      active,
      doing,
      done,
      inbox,
      designs: designCount,
      updatedAt: new Date().toISOString(),
    });

    if (wsId) {
      await syncWorkspaceMetadataSafe(paseo, wsId, {
        [WORKSPACE_META_KEYS.TASK_STATS]: stats,
      });
    }

    return stats;
  });
}

const MAX_NEEDS_YOU_COUNT = 100_000;

function clampNeedsCount(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(MAX_NEEDS_YOU_COUNT, Math.trunc(value)));
}

export interface RecomputeWorkspaceNeedsYouOptions {
  onAgentInspected?: (info: { agentId: string; livePermissionCount: number }) => void;
  /** Additional candidate agent IDs for this Space (e.g. projectless agents omitted from plugin `agents.list()`). */
  knownAgentIds?: Iterable<string>;
  /**
   * When true, allows clearing `WORKSPACE_META_KEYS.NEEDS_YOU` to `null` even when `agents.list()` and
   * `knownAgentIds` yield zero verified active agents (e.g. explicit clear after resolving the last known blocker).
   */
  allowClearWhenEmpty?: boolean;
}

/**
 * Recomputes a Space's aggregate `needsYou` pending count from live non-archived top-level agents
 * and writes `WORKSPACE_META_KEYS.NEEDS_YOU` (`null` when 0 and at least one active agent was verified
 * or `allowClearWhenEmpty === true`).
 */
export async function recomputeWorkspaceNeedsYou(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  options?: RecomputeWorkspaceNeedsYouOptions,
): Promise<{ count: number; needsYou: boolean }> {
  const wsId = workspaceId.trim();
  const agents = isRecord(paseo) && isRecord(paseo.agents)
    ? (paseo.agents as NonNullable<PaseoWorkspaceSyncHost["agents"]>)
    : null;
  if (!wsId) {
    return { count: 0, needsYou: false };
  }
  const hasList = Boolean(agents && typeof agents.list === "function");
  const hasRef = Boolean(agents && typeof agents.ref === "function");
  if (!hasList && !hasRef) {
    if (options?.allowClearWhenEmpty === true) {
      await syncWorkspaceMetadataSafe(paseo, wsId, {
        [WORKSPACE_META_KEYS.NEEDS_YOU]: null,
      });
    }
    return { count: 0, needsYou: false };
  }

  let listedAgents: HostAgentSnapshot[] | null = null;
  if (hasList) {
    const listed = await paseoHostGateway.listAgents(paseo, {
      workspaceId: wsId,
      includeArchived: false,
      pageLimit: 200,
      timeoutMs: 2_500,
    });
    if (listed.ok) listedAgents = listed.agents;
  }

  if (!listedAgents && (!hasRef || !options?.knownAgentIds)) {
    if (options?.allowClearWhenEmpty === true) {
      await syncWorkspaceMetadataSafe(paseo, wsId, {
        [WORKSPACE_META_KEYS.NEEDS_YOU]: null,
      });
    }
    return { count: 0, needsYou: false };
  }

  const seenAgentIds = new Set<string>();
  let permissionCount = 0;
  let errorCount = 0;
  let verifiedActiveAgents = 0;

  const inspectAgent = (agent: HostAgentSnapshot): void => {
    if (seenAgentIds.has(agent.id)) return;
    seenAgentIds.add(agent.id);
    if (agent.workspaceId && agent.workspaceId !== wsId) return;
    if (agent.archivedAt || isSubagentLike(agent)) return;

    verifiedActiveAgents += 1;

    const permInfo = parseAgentPendingPermissions(agent.raw);
    // Distinguish "host omitted pendingPermissions" (e.g. agents.list summary) from explicit `pendingPermissions: []`:
    // only report `livePermissionCount === 0` when the host explicitly provided a pending-permissions field.
    if (options?.onAgentInspected && (permInfo.liveWaitingPermission || permInfo.hasExplicitPending)) {
      options.onAgentInspected({ agentId: agent.id, livePermissionCount: permInfo.livePermissionCount });
    }

    const explicitZeroLivePermissions = permInfo.hasExplicitPending && !permInfo.liveWaitingPermission;
    const waitingPermission = permInfo.liveWaitingPermission || (!explicitZeroLivePermissions && permInfo.hasPermissionMeta);
    if (waitingPermission) {
      permissionCount += Math.max(
        1,
        permInfo.livePermissionCount,
        permInfo.hasPermissionMeta ? permInfo.metaPermissionCount : 0,
      );
    }

    const statusLower = (agent.status ?? "").toLowerCase();
    const errored =
      ERROR_AGENT_STATUSES.has(statusLower)
      || agent.attention === "error"
      || permInfo.hasErrorMeta;
    if (errored) {
      errorCount += 1;
    }
  };

  for (const agent of listedAgents ?? []) {
    inspectAgent(agent);
  }

  // Hydrate known agent IDs absent from `agents.list()` (e.g. projectless agents on Paseo 0.22.4 plugin connections).
  if (hasRef && options?.knownAgentIds) {
    const missingIds: string[] = [];
    const queued = new Set<string>();
    for (const rawId of options.knownAgentIds) {
      const id = nonEmptyString(rawId);
      if (!id || seenAgentIds.has(id) || queued.has(id)) continue;
      queued.add(id);
      missingIds.push(id);
      if (missingIds.length >= 20) break;
    }
    if (missingIds.length > 0) {
      const limit = pLimit(6);
      const hydrated = await Promise.all(
        missingIds.map(id =>
          limit(() => paseoHostGateway.inspectAgent(paseo, id, { timeoutMs: 1_500, fallbackToList: false })),
        ),
      );
      for (const agent of hydrated) {
        if (agent) inspectAgent(agent);
      }
    }
  }

  if (!listedAgents && verifiedActiveAgents === 0 && options?.allowClearWhenEmpty !== true) {
    return { count: 0, needsYou: false };
  }

  const count = clampNeedsCount(permissionCount + errorCount);
  if (count > 0) {
    const nowIso = new Date().toISOString();
    await syncWorkspaceMetadataSafe(paseo, wsId, {
      [WORKSPACE_META_KEYS.NEEDS_YOU]: spaceNeedsYouMetaSchema.parse({
        count,
        reason: permissionCount > 0 ? "permission" : "error",
        at: nowIso,
      }),
    });
    return { count, needsYou: true };
  }

  // Never blindly wipe existing NEEDS_YOU when `agents.list()` returned 0 entries and no knownAgentId was verified.
  if (verifiedActiveAgents > 0 || options?.allowClearWhenEmpty === true) {
    await syncWorkspaceMetadataSafe(paseo, wsId, {
      [WORKSPACE_META_KEYS.NEEDS_YOU]: null,
    });
  }

  return { count: 0, needsYou: false };
}

/** Persists or clears `WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION` on a workspace. */
export async function writePendingProjectAction(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  payload: PendingProjectActionPayload | null,
): Promise<void> {
  const wsId = workspaceId.trim();
  if (!wsId) return;
  if (payload !== null) {
    invalidatePendingActionFlushed(wsId);
  }
  await syncWorkspaceMetadataSafe(paseo, wsId, {
    [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: payload,
  });
}

async function readWorkspaceMetadata(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(paseo) || !isRecord(paseo.workspaces)) return null;
  const snap = await paseoHostGateway.hydrateWorkspace(paseo, workspaceId, {
    strategy: "ref-first",
    timeoutMs: 1_500,
    fastMetadataKey: WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION,
  });
  if (snap.metadata) return snap.metadata;
  return snap.found ? {} : null;
}

/**
 * Flushes a queued `project-action` timeline card onto the Space's newly opened agent after checking TTL (< 24h)
 * and verifying the pending action has not gone stale. Clears `PENDING_PROJECT_ACTION: null` only after successful
 * delivery or when the payload is invalid, expired, or stale — preserving the outbox on transient emit failure.
 */
export async function flushPendingProjectAction(deps: {
  paseo?: PaseoWorkspaceSyncHost;
  workspaceId: string;
  agentId: string;
  links: LinkStore;
  taxonomy: TaxonomyStore;
  now?: () => number;
}): Promise<boolean> {
  const wsId = deps.workspaceId.trim();
  const agentId = deps.agentId.trim();
  if (!wsId || !agentId || !deps.paseo) return false;

  return enqueueWorkspaceOp(wsId, async () => {
    const metadata = await readWorkspaceMetadata(deps.paseo, wsId);
    if (!metadata) return false;
    const raw = metadata[WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION];
    if (raw === undefined || raw === null) {
      markPendingActionFlushed(wsId);
      return false;
    }

    let shouldClear = false;
    try {
      const parsed = pendingProjectActionSchema.safeParse(raw);
      if (!parsed.success) {
        shouldClear = true;
        return false;
      }
      const payload = parsed.data;
      const actionKey =
        payload.actionId
        ?? `${wsId}:${payload.createdAt}:${payload.kind}:${payload.targetPoolId ?? ""}:${payload.targetPoolName}`;
      if (consumedPendingActionIds.has(actionKey)) {
        shouldClear = true;
        return false;
      }

      const nowMs = (deps.now ?? Date.now)();
      const createdMs = Date.parse(payload.createdAt);
      if (!Number.isFinite(createdMs) || nowMs - createdMs >= PENDING_ACTION_TTL_MS) {
        shouldClear = true;
        return false;
      }

      const [currentPoolId, taxonomy] = await Promise.all([
        deps.links.spaceProjectOf(wsId).catch(() => null),
        deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      ]);

      if (payload.kind === "auto_create_pool" || payload.kind === "auto_switch_pool") {
        if (!payload.targetPoolId || currentPoolId !== payload.targetPoolId) {
          shouldClear = true;
          return false;
        }
      } else {
        // confirm_switch_pool
        if (payload.targetPoolId !== null && currentPoolId === payload.targetPoolId) {
          shouldClear = true;
          return false;
        }
        if (payload.targetPoolId === null && currentPoolId) {
          const currentPool = taxonomy.pools.find(pool => pool.id === currentPoolId);
          if (currentPool && currentPool.name.trim().toLowerCase() === payload.targetPoolName.trim().toLowerCase()) {
            shouldClear = true;
            return false;
          }
        }
      }

      const mode: ProjectActionTimelineData["mode"] =
        payload.mode ?? (payload.kind === "confirm_switch_pool" ? "proposal" : "applied");
      const cardKind: ProjectActionTimelineData["kind"] =
        payload.cardKind ??
        (payload.kind === "auto_create_pool"
          ? "auto_create_pool"
          : payload.kind === "auto_switch_pool"
            ? "switch_pool"
            : payload.targetPoolId
              ? "switch_pool"
              : "create_and_switch_pool");

      const targetPoolName =
        (payload.targetPoolId ? taxonomy.pools.find(pool => pool.id === payload.targetPoolId)?.name : null)
        ?? payload.targetPoolName;
      const previousPoolName =
        (payload.previousPoolId ? taxonomy.pools.find(pool => pool.id === payload.previousPoolId)?.name : null)
        ?? payload.previousPoolName;

      const cardData: ProjectActionTimelineData = {
        actionId: payload.actionId ?? randomUUID(),
        mode,
        kind: cardKind,
        workspaceId: wsId,
        title: buildProjectActionCardTitle(mode, cardKind, targetPoolName),
        ...(payload.reason ? { reason: payload.reason.slice(0, 400) } : {}),
        targetPoolId: payload.targetPoolId,
        targetPoolName,
        previousPoolId: payload.previousPoolId,
        previousPoolName,
        repoId: payload.repoId,
        migrateSpaceTasks: payload.migrateSpaceTasks ?? (payload.kind !== "auto_create_pool"),
        migratedTasks: payload.migratedTasks ?? 0,
        at: payload.createdAt,
      };

      const emitted = await emitProjectActionTimelineCard(deps.paseo, agentId, cardData);
      if (emitted) {
        rememberConsumedActionId(actionKey);
        shouldClear = true;
      }
      return emitted;
    } finally {
      if (shouldClear) {
        await writePendingProjectAction(deps.paseo, wsId, null);
        markPendingActionFlushed(wsId);
      } else {
        invalidatePendingActionFlushed(wsId);
      }
    }
  });
}
