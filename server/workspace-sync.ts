import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import pLimit from "p-limit";
import PQueue from "p-queue";
import { z } from "zod";
import { t } from "../shared/i18n";
import type { BoardItem } from "../shared/schema";
import {
  PROJECT_ACTION_TIMELINE_KIND, WORKSPACE_META_KEYS, projectActionTimelineSchema,
  spaceNeedsYouMetaSchema, spaceTaskStatsSchema,
  type ProjectActionTimelineData, type SpaceTaskStats,
} from "../shared/space-checklist-schema";
import { keyFromDirectory } from "./canvas/paths";
import type { LinkStore } from "./links";
import { TransactionalOutbox, type EnqueueOutboxResult } from "./outbox";
import {
  ERROR_AGENT_STATUSES, isSubagentLike, parseAgentPendingPermissions, paseoHostGateway, wrapPaseoHost,
  type HostAgentSnapshot, type PaseoHostLike,
} from "./paseo-host-gateway";
import { pluginDataRoot, type BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";
import { openUnifiedDb, unifiedDbPath, withUnifiedTx } from "./unified-db";

export type PaseoWorkspaceSyncHost = PaseoHostLike;
export const OUTBOX_KIND_WORKSPACE_SYNC_STATS = "workspace.sync_stats";
export const OUTBOX_KIND_WORKSPACE_SYNC_METADATA = "workspace.sync_metadata";
export const OUTBOX_KIND_PROJECT_ACTION_CARD = "workspace.project_action_card";

export interface PendingProjectActionPayload {
  kind: "auto_create_pool" | "auto_switch_pool" | "confirm_switch_pool";
  targetPoolId: string | null;
  targetPoolName: string;
  previousPoolId: string | null;
  previousPoolName: string | null;
  repoId: string | null;
  reason: string;
  createdAt: string;
  actionId?: string;
  mode?: "applied" | "proposal";
  cardKind?: ProjectActionTimelineData["kind"];
  migrateSpaceTasks?: boolean;
  migratedTasks?: number;
}

const PENDING_ACTION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_NEEDS_YOU_COUNT = 100_000;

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

const workspaceOpQueues = new Map<string, PQueue>();

/** Per-workspace in-process serialization queue (`concurrency: 1`) preventing races across concurrent hooks. */
export function enqueueWorkspaceOp<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  const key = workspaceId.trim();
  if (!key) return fn();
  let queue = workspaceOpQueues.get(key);
  if (!queue) { queue = new PQueue({ concurrency: 1 }); workspaceOpQueues.set(key, queue); }
  return queue.add(fn).finally(() => {
    if (queue!.size === 0 && queue!.pending === 0 && workspaceOpQueues.get(key) === queue) workspaceOpQueues.delete(key);
  });
}

export async function waitAllWorkspaceOpsIdle(): Promise<void> {
  while (workspaceOpQueues.size > 0) {
    await Promise.allSettled([...workspaceOpQueues.values()].map(queue => queue.onIdle()));
    if ([...workspaceOpQueues.values()].every(queue => queue.size === 0 && queue.pending === 0)) break;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyString = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);

export function buildProjectActionCardTitle(
  mode: ProjectActionTimelineData["mode"],
  kind: ProjectActionTimelineData["kind"],
  targetPoolName: string,
): string {
  const key = mode === "proposal"
    ? (kind === "create_and_switch_pool" ? "projectAction.proposalCreateSwitch" : "projectAction.proposalSwitch")
    : kind === "auto_create_pool" ? "projectAction.appliedAutoCreate"
      : kind === "auto_bind_pool" ? "projectAction.appliedAutoBind"
        : kind === "create_and_switch_pool" ? "projectAction.appliedCreateSwitch" : "projectAction.appliedSwitch";
  return t(key, { name: targetPoolName }) || targetPoolName;
}

export async function emitProjectActionTimelineCard(
  paseo: PaseoWorkspaceSyncHost | undefined,
  agentId: string | null,
  data: ProjectActionTimelineData,
): Promise<boolean> {
  if (!agentId || !isRecord(paseo)) return false;
  const parsed = projectActionTimelineSchema.safeParse(data);
  if (!parsed.success) return false;
  return paseoHostGateway.appendAgentTimeline(paseo, agentId, {
    id: `project-action:${parsed.data.actionId}`, kind: PROJECT_ACTION_TIMELINE_KIND, version: 1, data: parsed.data,
  });
}

export async function syncWorkspaceMetadataSafe(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const wsId = workspaceId.trim();
  return wsId ? paseoHostGateway.setWorkspaceMetadata(paseo, wsId, patch) : false;
}

function enqueueWorkspaceOutbox(
  outbox: Pick<TransactionalOutbox, "enqueue">,
  kind: string,
  workspaceId: string,
  payload: Record<string, unknown>,
  options: { db?: DatabaseSync; dedupeKey?: string | null } = {},
): EnqueueOutboxResult | null {
  const wsId = workspaceId.trim();
  if (!wsId || wsId === "*") return null;
  return outbox.enqueue(kind, { workspaceId: wsId, ...payload }, {
    ...(options.dedupeKey !== undefined ? { dedupeKey: options.dedupeKey } : {}),
    ...(options.db ? { db: options.db } : {}),
  });
}

export function enqueueWorkspaceTaskStatsSync(
  outbox: Pick<TransactionalOutbox, "enqueue">,
  workspaceId: string,
  cwd?: string | null,
  options: { db?: DatabaseSync } = {},
): EnqueueOutboxResult | null {
  const wsId = workspaceId.trim();
  return enqueueWorkspaceOutbox(outbox, OUTBOX_KIND_WORKSPACE_SYNC_STATS, wsId, cwd ? { cwd } : {}, {
    dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`,
    db: options.db,
  });
}

export function enqueueWorkspaceMetadataSync(
  outbox: Pick<TransactionalOutbox, "enqueue">,
  workspaceId: string,
  patch: Record<string, unknown>,
  options: { db?: DatabaseSync; dedupeKey?: string | null } = {},
): EnqueueOutboxResult | null {
  return enqueueWorkspaceOutbox(outbox, OUTBOX_KIND_WORKSPACE_SYNC_METADATA, workspaceId, { patch }, options);
}

export interface WorkspaceTaskStatsDesignsProvider {
  statusForWorkspace?: (wsId: string, cwdKey?: string | null) => Promise<
    | { count: number; totalOpenDecisions?: number; design?: { lifecycleState?: string; openDecisions?: number } | null }
    | Array<{ lifecycleState?: string; openDecisionCount?: number; openDecisions?: number; archived?: boolean }>
    | null | undefined
  >;
}

export interface LegacySyncWorkspaceTaskStatsDeps {
  boards: BoardStore;
  links: LinkStore;
  designs?: WorkspaceTaskStatsDesignsProvider;
  launches?: { taskIdsForWorkspace?: (wsId: string) => Promise<string[]> };
}

export interface SyncWorkspaceTaskStatsDeps extends LegacySyncWorkspaceTaskStatsDeps {
  paseo?: PaseoWorkspaceSyncHost;
  workspaceId: string;
  cwd?: string | null;
  throwOnMetadataError?: boolean;
}

/** Computes Space task & design counts via `getItemsByIds` and syncs `WORKSPACE_META_KEYS.TASK_STATS`. */
export async function syncWorkspaceTaskStatsMetadata(deps: SyncWorkspaceTaskStatsDeps): Promise<SpaceTaskStats>;
export async function syncWorkspaceTaskStatsMetadata(deps: LegacySyncWorkspaceTaskStatsDeps, paseo: PaseoWorkspaceSyncHost | unknown | undefined, workspaceId: string, cwd?: string | null): Promise<SpaceTaskStats>;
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
  const throwOnMetadataError = isObjectCall && deps.throwOnMetadataError === true;
  const cwdKey = cwd && !cwd.startsWith("pn:") ? keyFromDirectory(cwd) : null;

  return enqueueWorkspaceOp(wsId, async () => {
    const [linkIndex, launchTaskIds, designStatus] = await Promise.all([
      deps.links.snapshotIndex().catch(() => null),
      deps.launches?.taskIdsForWorkspace ? deps.launches.taskIdsForWorkspace(wsId).catch(() => []) : Promise.resolve([]),
      deps.designs?.statusForWorkspace ? deps.designs.statusForWorkspace(wsId, cwdKey).catch(() => null) : Promise.resolve(null),
    ]);

    const taskIds = new Set<string>([...(linkIndex?.tasksBySpace.get(wsId) ?? []), ...launchTaskIds]);
    let active = 0, doing = 0, done = 0, inbox = 0;

    if (taskIds.size > 0) {
      const itemsMap = typeof deps.boards.getItemsByIds === "function"
        ? await deps.boards.getItemsByIds(taskIds).catch(() => new Map<string, { item: BoardItem; projectId: string }>())
        : new Map(
            (await Promise.all([...taskIds].map(id => deps.boards.getItem(id).catch(() => null))))
              .filter((f): f is { item: BoardItem; projectId: string } => f !== null)
              .map(f => [f.item.id, f]),
          );
      for (const { item } of itemsMap.values()) {
        if (item.deletedAt !== null || item.kind === "prompt") continue;
        if (item.status === "doing") { doing += 1; active += 1; }
        else if (item.status === "todo") active += 1;
        else if (item.status === "done") done += 1;
        else if (item.status === "inbox") inbox += 1;
      }
    }

    const designCount = Array.isArray(designStatus)
      ? designStatus.filter(entry => !entry.archived).length
      : isRecord(designStatus) && typeof designStatus.count === "number"
        ? Math.max(0, Math.floor(designStatus.count))
        : (linkIndex?.designsBySpace.get(wsId)?.length ?? 0);

    const stats = spaceTaskStatsSchema.parse({ active, doing, done, inbox, designs: designCount, updatedAt: new Date().toISOString() });
    if (wsId && paseo) {
      const patch = { [WORKSPACE_META_KEYS.TASK_STATS]: stats };
      if (throwOnMetadataError) await wrapPaseoHost(paseo).setWorkspaceMetadataOrThrow(wsId, patch);
      else await syncWorkspaceMetadataSafe(paseo, wsId, patch);
    }
    return stats;
  });
}

export interface RecomputeWorkspaceNeedsYouOptions {
  onAgentInspected?: (info: { agentId: string; livePermissionCount: number }) => void;
  knownAgentIds?: Iterable<string>;
  allowClearWhenEmpty?: boolean;
}

/** Recomputes a Space's aggregate `needsYou` pending count from live top-level agents and updates metadata. */
export async function recomputeWorkspaceNeedsYou(
  paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  options?: RecomputeWorkspaceNeedsYouOptions,
): Promise<{ count: number; needsYou: boolean }> {
  const wsId = workspaceId.trim();
  if (!wsId) return { count: 0, needsYou: false };

  const clearIfAllowed = async () => {
    if (options?.allowClearWhenEmpty === true) await syncWorkspaceMetadataSafe(paseo, wsId, { [WORKSPACE_META_KEYS.NEEDS_YOU]: null });
    return { count: 0, needsYou: false };
  };

  const agents = isRecord(paseo) && isRecord(paseo.agents) ? (paseo.agents as NonNullable<PaseoWorkspaceSyncHost["agents"]>) : null;
  const hasList = Boolean(agents && typeof agents.list === "function");
  const hasRef = Boolean(agents && typeof agents.ref === "function");
  if (!hasList && !hasRef) return clearIfAllowed();

  const listed = hasList
    ? await paseoHostGateway.listAgents(paseo, { workspaceId: wsId, includeArchived: false, pageLimit: 200, timeoutMs: 2_500 })
    : null;
  const listedAgents = listed?.ok ? listed.agents : null;
  if (!listedAgents && (!hasRef || !options?.knownAgentIds)) return clearIfAllowed();

  const seenAgentIds = new Set<string>();
  let permissionCount = 0, errorCount = 0, verifiedActiveAgents = 0;

  const inspectAgent = (agent: HostAgentSnapshot): void => {
    if (seenAgentIds.has(agent.id)) return;
    seenAgentIds.add(agent.id);
    if ((agent.workspaceId && agent.workspaceId !== wsId) || agent.archivedAt || isSubagentLike(agent)) return;
    verifiedActiveAgents += 1;

    const permInfo = parseAgentPendingPermissions(agent.raw);
    if (options?.onAgentInspected && (permInfo.liveWaitingPermission || permInfo.hasExplicitPending)) {
      options.onAgentInspected({ agentId: agent.id, livePermissionCount: permInfo.livePermissionCount });
    }
    const explicitZeroLive = permInfo.hasExplicitPending && !permInfo.liveWaitingPermission;
    if (permInfo.liveWaitingPermission || (!explicitZeroLive && permInfo.hasPermissionMeta)) {
      permissionCount += Math.max(1, permInfo.livePermissionCount, permInfo.hasPermissionMeta ? permInfo.metaPermissionCount : 0);
    }
    if (ERROR_AGENT_STATUSES.has((agent.status ?? "").toLowerCase()) || agent.attention === "error" || permInfo.hasErrorMeta) {
      errorCount += 1;
    }
  };

  for (const agent of listedAgents ?? []) inspectAgent(agent);

  if (hasRef && options?.knownAgentIds) {
    const missingIds = [...new Set(
      [...options.knownAgentIds].map(nonEmptyString).filter((id): id is string => Boolean(id && !seenAgentIds.has(id))),
    )].slice(0, 20);
    if (missingIds.length > 0) {
      const limit = pLimit(6);
      for (const agent of await Promise.all(missingIds.map(id => limit(() => paseoHostGateway.inspectAgent(paseo, id, { timeoutMs: 1_500, fallbackToList: false }))))) {
        if (agent) inspectAgent(agent);
      }
    }
  }

  if (!listedAgents && verifiedActiveAgents === 0 && options?.allowClearWhenEmpty !== true) return { count: 0, needsYou: false };

  const rawCount = permissionCount + errorCount;
  const count = Number.isFinite(rawCount) ? Math.max(0, Math.min(MAX_NEEDS_YOU_COUNT, Math.trunc(rawCount))) : 0;
  if (count > 0) {
    await syncWorkspaceMetadataSafe(paseo, wsId, {
      [WORKSPACE_META_KEYS.NEEDS_YOU]: spaceNeedsYouMetaSchema.parse({
        count, reason: permissionCount > 0 ? "permission" : "error", at: new Date().toISOString(),
      }),
    });
    return { count, needsYou: true };
  }
  if (verifiedActiveAgents > 0 || options?.allowClearWhenEmpty === true) {
    await syncWorkspaceMetadataSafe(paseo, wsId, { [WORKSPACE_META_KEYS.NEEDS_YOU]: null });
  }
  return { count: 0, needsYou: false };
}

const projectActionDedupeKey = (workspaceId: string) => `project_action:${workspaceId}`;

export interface ProjectActionOutboxOptions {
  outbox?: TransactionalOutbox;
  db?: DatabaseSync;
  rootDir?: string;
  env?: Record<string, string | undefined>;
}

function openProjectActionDb(
  options: Pick<ProjectActionOutboxOptions, "db" | "rootDir" | "env">,
  createIfMissing: boolean,
): { db: DatabaseSync; rootDir: string; env: Record<string, string | undefined> } | null {
  const env = options.env ?? process.env;
  const rootDir = options.rootDir ?? pluginDataRoot(env);
  if (!createIfMissing && !options.db && !existsSync(unifiedDbPath(rootDir, env))) return null;
  return { db: options.db ?? openUnifiedDb(rootDir, env), rootDir, env };
}

function completePendingProjectAction(db: DatabaseSync, dedupeKey: string, nowIso: string): void {
  db.prepare("UPDATE outbox_events SET status = 'completed', updated_at = ? WHERE kind = ? AND dedupe_key = ? AND status = 'pending'")
    .run(nowIso, OUTBOX_KIND_PROJECT_ACTION_CARD, dedupeKey);
}

/** Persists or clears a deferred `project-action` timeline card in SQLite `outbox_events`. */
export async function writePendingProjectAction(
  _paseo: PaseoWorkspaceSyncHost | undefined,
  workspaceId: string,
  payload: PendingProjectActionPayload | null,
  options: ProjectActionOutboxOptions = {},
): Promise<void> {
  const wsId = workspaceId.trim();
  const opened = wsId ? openProjectActionDb(options, payload !== null) : null;
  if (!opened) return;
  const { db, rootDir, env } = opened;
  const dedupeKey = projectActionDedupeKey(wsId);
  const outbox = payload !== null ? (options.outbox ?? new TransactionalOutbox({ db, rootDir, env })) : null;
  withUnifiedTx(db, () => {
    completePendingProjectAction(db, dedupeKey, new Date().toISOString());
    if (payload !== null) outbox!.enqueue(OUTBOX_KIND_PROJECT_ACTION_CARD, { workspaceId: wsId, ...payload }, { dedupeKey, db });
  });
}

export function hasPendingProjectAction(
  workspaceId: string,
  options: { db?: DatabaseSync; rootDir?: string; env?: Record<string, string | undefined> } = {},
): boolean {
  const wsId = workspaceId.trim();
  if (!wsId) return false;
  try {
    const opened = openProjectActionDb(options, false);
    if (!opened) return false;
    return Boolean(
      opened.db.prepare("SELECT 1 AS hit FROM outbox_events WHERE kind = ? AND dedupe_key = ? AND status = 'pending' LIMIT 1")
        .get(OUTBOX_KIND_PROJECT_ACTION_CARD, projectActionDedupeKey(wsId)),
    );
  } catch { return false; }
}

/** Flushes a queued `workspace.project_action_card` onto the Space's newly opened agent after verifying TTL & staleness. */
export async function flushPendingProjectAction(deps: {
  paseo?: PaseoWorkspaceSyncHost; workspaceId: string; agentId: string; links: LinkStore; taxonomy: TaxonomyStore;
  db?: DatabaseSync; rootDir?: string; env?: Record<string, string | undefined>; now?: () => number;
}): Promise<boolean> {
  const wsId = deps.workspaceId.trim(), agentId = deps.agentId.trim();
  if (!wsId || !agentId || !deps.paseo) return false;
  const env = deps.env ?? process.env, rootDir = deps.rootDir ?? pluginDataRoot(env);
  if (!deps.db && !existsSync(unifiedDbPath(rootDir, env))) return false;

  const dedupeKey = projectActionDedupeKey(wsId);
  return enqueueWorkspaceOp(wsId, async () => {
    const db = deps.db ?? openUnifiedDb(rootDir, env);
    const row = db
      .prepare("SELECT id, payload_json FROM outbox_events WHERE kind = ? AND dedupe_key = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1")
      .get(OUTBOX_KIND_PROJECT_ACTION_CARD, dedupeKey) as { id: string; payload_json: string } | undefined;
    if (!row) return false;

    const nowFn = deps.now ?? Date.now;
    const completeRow = () => withUnifiedTx(db, () => completePendingProjectAction(db, dedupeKey, new Date(nowFn()).toISOString()));

    let raw: unknown;
    try { raw = JSON.parse(row.payload_json); } catch { completeRow(); return false; }
    const parsed = pendingProjectActionSchema.safeParse(raw);
    const createdMs = parsed.success ? Date.parse(parsed.data.createdAt) : NaN;
    if (!parsed.success || !Number.isFinite(createdMs) || nowFn() - createdMs >= PENDING_ACTION_TTL_MS) {
      completeRow();
      return false;
    }

    const payload = parsed.data;
    const [currentPoolId, taxonomy] = await Promise.all([
      deps.links.spaceProjectOf(wsId).catch(() => null),
      deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    ]);
    const poolNameOf = (id: string | null) => (id ? taxonomy.pools.find(p => p.id === id)?.name ?? null : null);
    const isStale = payload.kind === "auto_create_pool" || payload.kind === "auto_switch_pool"
      ? (!payload.targetPoolId || currentPoolId !== payload.targetPoolId)
      : (payload.targetPoolId !== null
          ? currentPoolId === payload.targetPoolId
          : Boolean(currentPoolId && poolNameOf(currentPoolId)?.trim().toLowerCase() === payload.targetPoolName.trim().toLowerCase()));
    if (isStale) { completeRow(); return false; }

    const mode: ProjectActionTimelineData["mode"] = payload.mode ?? (payload.kind === "confirm_switch_pool" ? "proposal" : "applied");
    const cardKind: ProjectActionTimelineData["kind"] = payload.cardKind
      ?? (payload.kind === "auto_create_pool" ? "auto_create_pool" : (payload.kind === "auto_switch_pool" || payload.targetPoolId ? "switch_pool" : "create_and_switch_pool"));
    const targetPoolName = poolNameOf(payload.targetPoolId) ?? payload.targetPoolName;
    const emitted = await emitProjectActionTimelineCard(deps.paseo, agentId, {
      actionId: payload.actionId ?? randomUUID(),
      mode,
      kind: cardKind,
      workspaceId: wsId,
      title: buildProjectActionCardTitle(mode, cardKind, targetPoolName),
      ...(payload.reason ? { reason: payload.reason.slice(0, 400) } : {}),
      targetPoolId: payload.targetPoolId,
      targetPoolName,
      previousPoolId: payload.previousPoolId,
      previousPoolName: poolNameOf(payload.previousPoolId) ?? payload.previousPoolName,
      repoId: payload.repoId,
      migrateSpaceTasks: payload.migrateSpaceTasks ?? (payload.kind !== "auto_create_pool"),
      migratedTasks: payload.migratedTasks ?? 0,
      at: payload.createdAt,
    });
    if (emitted) completeRow();
    return emitted;
  });
}
