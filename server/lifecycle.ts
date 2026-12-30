import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";
import type { LaunchRecord } from "../shared/launch";
import type { LifecycleSettings } from "../shared/lifecycle";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import type { SpaceEntry } from "../shared/spaces";
import type { WorkflowConfig } from "../shared/workflows";
import { invalidateDaemonWorkspaceCache, restoreWorkspace, unarchiveAgent } from "./daemon-rpc";
import {
  ActiveAgentsGuard,
  checkGitWorkspaceClean,
  resolveWorkspaceCwd,
  type GitWorkspaceCheckResult,
} from "./git-gate";
import { getRuntimeConfig } from "./runtime-config";
import { createManagedWorkspace, type LaunchService } from "./launch";
import type { LinkIndex, LinkStore } from "./links";
import type { TransactionalOutbox } from "./outbox";
import { assertWorkspaceArchived, launchSuffix, spaceKeyForNote, type SpacesService } from "./spaces";
import type { WorkspaceStateBus } from "./state-bus";
import { pluginDataRoot, type BoardStore } from "./store";
import { openUnifiedDb, registerAfterCommit, withUnifiedTx } from "./unified-db";
import {
  isBotManagedWorkerIdentity,
  paseoHostGateway,
  type HostAgentSnapshot,
} from "./paseo-host-gateway";
import {
  deriveTaskLifecycleAction,
  isLifecycleManagedLaunch,
  type TaskLifecycleAction,
  type TaskLifecycleState,
} from "./statechart";
import {
  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
  enqueueWorkspaceOp,
  type PaseoWorkspaceSyncHost,
} from "./workspace-sync";
import { t } from "../shared/text";

const AGENT_LIFECYCLE_INSPECT_TIMEOUT_MS = 800;

type LiveAgentLifecycleSnapshot = Pick<
  HostAgentSnapshot,
  "status" | "labels" | "activeTurn" | "pendingPermissions" | "pendingPermissionCount"
>;

async function inspectLiveAgentForLifecycle(
  agentId: string | null | undefined,
  paseo: Paseo,
): Promise<LiveAgentLifecycleSnapshot | null> {
  return paseoHostGateway.inspectAgent(paseo, agentId, {
    timeoutMs: AGENT_LIFECYCLE_INSPECT_TIMEOUT_MS,
    fallbackToList: false,
  });
}

/**
 * Returns true when an external orchestrator (`paseo-bot` TriggerBus / `pm_dispatch`) owns
 * post-turn verification and archive decisions for this launch. Auto-archiving on `done`
 * would race the running turn (producing `outcome="canceled"`) and bypass Butler archive policy.
 */
export function isExternallyManagedLaunch(
  record: Pick<LaunchRecord, "launchId">,
  liveAgent: LiveAgentLifecycleSnapshot | null,
): boolean {
  if (record.launchId.startsWith("dispatch-")) return true;
  return isBotManagedWorkerIdentity(liveAgent?.labels);
}

type Paseo = PluginHandlerContext["paseo"];
type LifecyclePaseo = Paseo | PaseoWorkspaceSyncHost;
const defaults: LifecycleSettings = { archiveOnDone: false, restoreOnReopen: true };

export interface TaskLifecycleDeps {
  spaces?: SpacesService;
  boards?: Partial<Pick<BoardStore, "getItemsByIds" | "getItem" | "readAll">>;
  links?: Pick<LinkStore, "snapshotIndex"> & Partial<Pick<LinkStore, "migrateWorkspaceLinks">>;
  workflows?: () => Promise<WorkflowConfig>;
  onTaskDone?: (itemId: string) => Promise<void>;
  restoreWorkspace?: (workspaceId: string) => Promise<void>;
  unarchiveAgent?: (agentId: string) => Promise<void>;
  /** Optional read-only git archive safety probe override (defaults to `checkGitWorkspaceClean`). */
  checkGit?: (cwd: string) => Promise<GitWorkspaceCheckResult>;
  /** Optional SQLite Transactional Outbox for durable external Paseo host projections (`workspace.sync_stats`). */
  outbox?: Pick<TransactionalOutbox, "enqueue">;
  /** Optional in-memory state bus notified strictly via `registerAfterCommit` (never persisted in `outbox_events`). */
  stateBus?: WorkspaceStateBus;
  /** Optional SQLite DB handle for atomic `withUnifiedTx` outbox + `registerAfterCommit` dispatch. */
  db?: DatabaseSync;
  /** Optional data root directory override for opening the unified SQLite database. */
  rootDir?: string;
  /** Optional environment override for unified DB resolution. */
  env?: Record<string, string | undefined>;
  /** Optional callback notifying the container of the live Paseo host handle before draining host outbox events. */
  onHostObserved?: (paseo: LifecyclePaseo, workspaceId: string) => void;
  /** Optional fallback hook to schedule workspace task-stats sync when `outbox` is not supplied directly. */
  onWorkspaceStatsChanged?: (paseo: LifecyclePaseo, workspaceId: string) => void;
}

/** Active tasks of one Space: not deleted, status not done, and either mapped to the Space key or linked by a launch record. */
export function countActiveTasksForSpace(entry: SpaceEntry, boards: readonly BoardSnapshot[], mode: WorkflowConfig["space"]["mode"], linkedItemIds: ReadonlySet<string>): number {
  let count = 0;
  for (const board of boards) {
    for (const item of board.items) {
      if (item.kind !== "task" || item.deletedAt !== null || item.status === "done") continue;
      const belongs = mode === "per-pool"
        ? effectiveItemPoolId(item) === (entry.poolId ?? entry.key.slice("pool:".length))
        : mode === "per-repo"
          ? Boolean(entry.projectId) && (item.repoId ?? null) === entry.projectId
          : false;
      if (belongs || linkedItemIds.has(item.id)) count++;
    }
  }
  return count;
}

/**
 * Coordinates task lifecycle hooks with Paseo Spaces:
 * - Completing a task (`done`) notifies downstream design delivery convergence and task-stats sync,
 *   while NEVER silently archiving active Paseo Agents or Workspaces (AC-U4).
 * - Explicit deletion (`scheduleDelete`) or explicit session archiving (`archiveTaskSessions`) archives
 *   task pages and recomputes shared Spaces with fail-closed Git cleanliness checks.
 * - Reopening or restoring a task restores previously archived Spaces and pages.
 */
export class TaskLifecycle {
  private queues = new Map<string, PQueue>();
  private deferredDoneByAgent = new LRUCache<string, Set<string>>({ max: 512 });
  constructor(
    private readonly launches: LaunchService,
    private readonly settings: () => Promise<LifecycleSettings>,
    private readonly deps: TaskLifecycleDeps = {},
  ) {}

  /** Serial per task: a quick done → doing → done must not interleave archive and restore. */
  schedule(itemId: string, status: TaskLifecycleState, paseo: LifecyclePaseo): void {
    const action = deriveTaskLifecycleAction({ nextStatus: status });
    if (!action) return;
    if (action !== "done") {
      this.clearDeferredItem(itemId);
    }
    this.enqueue(itemId, action, paseo as Paseo);
  }

  /** No-op compatibility hook called after interactive agent turns complete. */
  onAgentTurnAfter(agentId: string, _paseo: LifecyclePaseo): void {
    this.clearDeferredForAgent(agentId);
  }

  /** Drops any deferred tracking state when an agent closes, fails, or is archived. */
  clearDeferredForAgent(agentId: string): void {
    const id = typeof agentId === "string" ? agentId.trim() : "";
    if (!id) return;
    this.deferredDoneByAgent.delete(id);
  }

  private clearDeferredItem(itemId: string): void {
    for (const [agentId, items] of this.deferredDoneByAgent.entries()) {
      items.delete(itemId);
      if (items.size === 0) this.deferredDoneByAgent.delete(agentId);
    }
  }

  /** Soft-deleting a task archives its pages and recomputes the Space (tasks are excluded from active counts). */
  scheduleDelete(itemId: string, paseo: LifecyclePaseo): void {
    this.clearDeferredItem(itemId);
    this.enqueue(itemId, "delete", paseo as Paseo);
  }

  /** Explicit user-initiated session archive for a task (never invoked automatically on `done`). */
  async archiveTaskSessions(itemId: string, paseo: LifecyclePaseo): Promise<void> {
    this.clearDeferredItem(itemId);
    await this.settle(itemId, "delete", paseo as Paseo);
  }

  /** Restoring from the recycle bin brings its Space and pages back, unless the task itself is still done. */
  scheduleRestore(itemId: string, paseo: LifecyclePaseo): void {
    this.enqueue(itemId, "restore", paseo as Paseo);
  }

  private restoreWorkspace(workspaceId: string): Promise<void> {
    return (this.deps.restoreWorkspace ?? restoreWorkspace)(workspaceId);
  }
  private unarchiveAgent(agentId: string): Promise<void> {
    return (this.deps.unarchiveAgent ?? unarchiveAgent)(agentId);
  }

  private enqueue(itemId: string, action: TaskLifecycleAction, paseo: Paseo): void {
    let queue = this.queues.get(itemId);
    if (!queue) {
      queue = new PQueue({ concurrency: 1 });
      this.queues.set(itemId, queue);
    }
    void queue
      .add(() => this.settle(itemId, action, paseo))
      .catch(error => console.error(`[project-notes] lifecycle for ${itemId} failed:`, error))
      .finally(() => {
        if (queue!.size === 0 && queue!.pending === 0 && this.queues.get(itemId) === queue) {
          this.queues.delete(itemId);
        }
      });
  }

  /** Finishes scheduled archive/restore work, so a plugin reload or a test teardown leaves no writer behind. */
  async stop(): Promise<void> {
    this.deferredDoneByAgent.clear();
    await Promise.allSettled([...this.queues.values()].map(queue => queue.onIdle()));
  }

  private notifyWorkspaceMutation(
    paseo: LifecyclePaseo,
    workspaceId: string | null | undefined,
    _action: string,
  ): void {
    const cleanWsId = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!cleanWsId || cleanWsId === "*") return;
    this.deps.onHostObserved?.(paseo, cleanWsId);
    if (this.deps.outbox) {
      try {
        const db = this.deps.db ?? openUnifiedDb(this.deps.rootDir ?? pluginDataRoot(this.deps.env), this.deps.env);
        withUnifiedTx(db, () => {
          this.deps.outbox!.enqueue(
            OUTBOX_KIND_WORKSPACE_SYNC_STATS,
            { workspaceId: cleanWsId },
            { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${cleanWsId}`, db },
          );
          if (this.deps.stateBus) {
            registerAfterCommit(db, () => {
              this.deps.stateBus!.emit([cleanWsId, "*"], "launch");
            });
          }
        });
      } catch {
        // Fallback to direct in-memory emission if outbox DB is unavailable during teardown.
        this.deps.stateBus?.emit([cleanWsId, "*"], "launch");
      }
      return;
    }
    this.deps.onWorkspaceStatsChanged?.(paseo, cleanWsId);
    this.deps.stateBus?.emit([cleanWsId, "*"], "launch");
  }

  /** Loads only the requested task IDs via indexed lookup, with safe fallbacks for minimal test mocks. */
  private async loadItemsByIds(ids: ReadonlySet<string>): Promise<Map<string, BoardItem>> {
    const out = new Map<string, BoardItem>();
    if (!this.deps.boards || ids.size === 0) return out;
    if (typeof this.deps.boards.getItemsByIds === "function") {
      const hits = await this.deps.boards.getItemsByIds(ids, { includeDeleted: true }).catch(() => new Map());
      for (const [id, entry] of hits) out.set(id, entry.item);
      return out;
    }
    if (typeof this.deps.boards.getItem === "function") {
      const hits = await Promise.all([...ids].map(id => this.deps.boards!.getItem!(id).catch(() => null)));
      for (const hit of hits) {
        if (hit) out.set(hit.item.id, hit.item);
      }
      return out;
    }
    if (typeof this.deps.boards.readAll === "function") {
      const boards = await this.deps.boards.readAll().catch(() => []);
      for (const board of boards) {
        for (const item of board.items) {
          if (ids.has(item.id)) out.set(item.id, item);
        }
      }
    }
    return out;
  }

  private async settle(itemId: string, action: TaskLifecycleAction, paseo: Paseo): Promise<void> {
    const settings = await this.settings().catch(() => defaults);
    if (action === "done") {
      // Always notify downstream state reconciler on task completion.
      await this.deps.onTaskDone?.(itemId).catch(() => undefined);
      // AC-U4: Never silently archive an active Paseo Agent or Workspace when a task becomes `done`.
      // Only update workspace task-stats projections so UI status counters stay fresh.
      const records = await this.launches.records({ itemId }).then(result => result.records).catch(() => []);
      const touchedSpaces = new Set<string>();
      for (const record of records) {
        if (record.workspaceId) touchedSpaces.add(record.workspaceId);
      }
      for (const wsId of touchedSpaces) {
        this.notifyWorkspaceMutation(paseo, wsId, "done");
      }
      return;
    }
    const archiving = action === "delete";
    const restoring = action === "reopen" || action === "restore";
    if (action === "reopen" && !settings.restoreOnReopen) return;
    if (!archiving && !restoring) return;
    const [config, allRecords, linkIndex, entries] = await Promise.all([
      this.deps.workflows?.().catch(() => undefined) ?? Promise.resolve(undefined),
      this.launches.records().then(result => result.records),
      this.deps.links ? this.deps.links.snapshotIndex().catch(() => null) : Promise.resolve(null),
      this.deps.spaces ? this.deps.spaces.read().then(file => Object.values(file.entries)) : Promise.resolve([]),
    ]);
    const taskRecords = allRecords.filter(record => record.itemId === itemId);
    const candidateIds = new Set<string>([itemId]);
    const sharedWorkspaceIds = new Set<string>();
    for (const record of taskRecords) {
      if (record.workspaceId) sharedWorkspaceIds.add(record.workspaceId);
    }
    for (const wsId of sharedWorkspaceIds) {
      for (const r of allRecords) {
        if (r.workspaceId === wsId && r.itemId) candidateIds.add(r.itemId);
      }
      for (const linkedId of linkIndex?.tasksBySpace.get(wsId) ?? []) {
        candidateIds.add(linkedId);
      }
    }
    const loadedItems = await this.loadItemsByIds(candidateIds);
    const note = loadedItems.get(itemId) ?? null;
    if (action === "restore" && note?.status === "done") return;
    const taskEntries = this.taskSpaces(entries, note, config, taskRecords);
    const activeById = new Set<string>();
    for (const [id, item] of loadedItems) {
      if (id !== itemId && item.deletedAt === null && item.status !== "done") {
        activeById.add(id);
      }
    }
    const hasOtherActiveTaskInWorkspace = (workspaceId: string | null | undefined): boolean => {
      if (!workspaceId) return false;
      for (const r of allRecords) {
        if (r.workspaceId === workspaceId && r.itemId && activeById.has(r.itemId)) return true;
      }
      for (const linkedId of linkIndex?.tasksBySpace.get(workspaceId) ?? []) {
        if (activeById.has(linkedId)) return true;
      }
      return false;
    };
    const replacedWorkspaceIds = restoring
      ? await this.restoreSpaces(paseo, taskEntries)
      : new Set<string>();
    const mutatedWorkspaces = new Set<string>();
    const archivedLaunchIds = new Set<string>();
    for (const record of taskRecords) {
      if (!isLifecycleManagedLaunch(record)) continue;
      if (archiving) {
        if (record.archivedAt) continue;
        // Never archive a workspace while another active task is still running inside it.
        if (record.spaceId || this.isShared(record, taskEntries) || hasOtherActiveTaskInWorkspace(record.workspaceId)) {
          const archivedOk = await this.archivePage(record, paseo);
          if (archivedOk) {
            await this.launches.markArchived(record.launchId, true);
            archivedLaunchIds.add(record.launchId);
            if (record.workspaceId) mutatedWorkspaces.add(record.workspaceId);
          }
        } else {
          const archivedOk = await this.archive(record, paseo, allRecords);
          if (archivedOk) {
            await this.launches.markArchived(record.launchId, true);
            archivedLaunchIds.add(record.launchId);
            if (record.workspaceId) mutatedWorkspaces.add(record.workspaceId);
          }
        }
      } else {
        if (!record.archivedAt) continue;
        if (record.spaceId || this.isShared(record, taskEntries)) {
          // If the old Space was rebuilt into a new workspace, its old agent is dead and must NOT be unarchived or unmarked.
          if (record.workspaceId && replacedWorkspaceIds.has(record.workspaceId)) {
            continue;
          }
          await this.restorePage(record, paseo);
        } else {
          await this.restore(record);
        }
        await this.launches.markArchived(record.launchId, false);
        if (record.workspaceId) mutatedWorkspaces.add(record.workspaceId);
      }
    }
    for (const wsId of mutatedWorkspaces) {
      this.notifyWorkspaceMutation(paseo, wsId, action);
    }
    if (archiving && action === "delete" && config?.space.mode !== "per-task" && taskEntries.length > 0) {
      // Recompute the Space only after the task's pages are archived.
      const archivedAtIso = new Date().toISOString();
      const updatedRecords = archivedLaunchIds.size > 0
        ? allRecords.map(record => (archivedLaunchIds.has(record.launchId) ? { ...record, archivedAt: archivedAtIso } : record))
        : allRecords;
      await this.reconcileSpace(itemId, paseo, true, undefined, config, taskEntries, updatedRecords, linkIndex, loadedItems);
    }
  }

  private taskSpaces(entries: readonly SpaceEntry[], note: BoardItem | null, config: WorkflowConfig | undefined, records: readonly LaunchRecord[]): SpaceEntry[] {
    if (!entries.length) return [];
    const linked = new Set(
      records
        .filter(record => !record.bound)
        .map(record => record.workspaceId)
        .filter((value): value is string => !!value),
    );
    const key = note && config ? spaceKeyForNote(config.space.mode, note) : null;
    return entries.filter(entry => linked.has(entry.workspaceId) || (key !== null && entry.key === key));
  }

  private isShared(record: LaunchRecord, entries: readonly SpaceEntry[]): boolean {
    return entries.some(entry => entry.workspaceId === record.workspaceId);
  }

  private async reconcileSpace(
    itemId: string,
    paseo: Paseo,
    archived: boolean,
    boardsIn?: readonly BoardSnapshot[],
    configIn?: WorkflowConfig,
    entriesIn?: readonly SpaceEntry[],
    allRecordsIn?: readonly LaunchRecord[],
    linkIndexIn?: LinkIndex | null,
    loadedItemsIn?: Map<string, BoardItem>,
  ): Promise<void> {
    if (!this.deps.spaces) return;
    const config = configIn ?? await this.deps.workflows?.().catch(() => undefined);
    if (!config || config.space.mode === "per-task") return;
    const allRecords = allRecordsIn ?? (await this.launches.records()).records;
    const taskRecords = allRecords.filter(record => record.itemId === itemId);
    const loadedItems = loadedItemsIn ?? new Map<string, BoardItem>();
    const note = loadedItemsIn !== undefined
      ? (loadedItemsIn.get(itemId) ?? null)
      : boardsIn
        ? (boardsIn.flatMap(board => board.items).find(item => item.id === itemId) ?? null)
        : (await this.loadItemsByIds(new Set([itemId]))).get(itemId) ?? null;
    const entries = entriesIn ?? Object.values((await this.deps.spaces.read()).entries);
    const taskEntries = this.taskSpaces(entries, note, config, taskRecords);
    const activeEntries = taskEntries.filter(entry => archived && entry.state === "active");
    if (activeEntries.length === 0) return;
    const linkIndex = linkIndexIn !== undefined
      ? linkIndexIn
      : (this.deps.links ? await this.deps.links.snapshotIndex().catch(() => null) : null);
    const hasIndexedItemLookup =
      typeof this.deps.boards?.getItemsByIds === "function" || typeof this.deps.boards?.getItem === "function";
    for (const entry of activeEntries) {
      await enqueueWorkspaceOp(entry.workspaceId || entry.key, async () => {
        // Re-read the latest Space entry inside the per-workspace lock so a concurrent reopen or project switch cannot interleave with archive.
        const latestEntry = (await this.deps.spaces!.read()).entries[entry.key];
        if (!latestEntry || latestEntry.state !== "active" || latestEntry.workspaceId !== entry.workspaceId) return;
        const latestRecords = allRecords;
        const latestLinkIndex = this.deps.links
          ? await this.deps.links.snapshotIndex().catch(() => linkIndex)
          : linkIndex;
        const linked = new Set([
          ...latestRecords.filter(record => record.workspaceId === latestEntry.workspaceId && record.itemId).map(record => record.itemId!),
          ...(latestLinkIndex?.tasksBySpace.get(latestEntry.workspaceId) ?? []),
        ]);
        if (!boardsIn && linked.size > 0 && hasIndexedItemLookup) {
          const refreshedLinked = await this.loadItemsByIds(linked);
          const hasActiveLinked = [...linked].some(id => {
            const item = refreshedLinked.get(id) ?? loadedItems.get(id);
            return Boolean(item && item.kind === "task" && item.deletedAt === null && item.status !== "done");
          });
          if (hasActiveLinked) return;
        }
        const needsPoolOrRepoScan =
          config.space.mode === "per-pool"
          || (config.space.mode === "per-repo" && Boolean(latestEntry.projectId));
        if (boardsIn) {
          const active = countActiveTasksForSpace(latestEntry, boardsIn, config.space.mode, linked);
          if (active > 0) return;
        } else if (needsPoolOrRepoScan || !hasIndexedItemLookup) {
          if (!this.deps.boards?.readAll) return; // Fail-closed: cannot verify zero active tasks without board snapshot.
          let boards: readonly BoardSnapshot[];
          try {
            boards = await this.deps.boards.readAll();
          } catch {
            // Fail-closed: never archive a potentially live Space when reading boards fails.
            return;
          }
          const active = countActiveTasksForSpace(latestEntry, boards, config.space.mode, linked);
          if (active > 0) return;
        }
        // Never auto-archive a shared Space while an externally orchestrated (`dispatch-*` or labeled
        // `paseo.managed-by=paseo-bot` / `paseo.wake.owner=trigger-bus`) run is still unarchived inside it.
        const unarchivedWorkspaceRecords = latestRecords.filter(
          record => record.workspaceId === latestEntry.workspaceId && !record.archivedAt,
        );
        for (const rec of unarchivedWorkspaceRecords) {
          if (!rec.bound && isExternallyManagedLaunch(rec, null)) return;
          if (rec.agentId) {
            const liveAgent = await inspectLiveAgentForLifecycle(rec.agentId, paseo);
            if (isExternallyManagedLaunch(rec, liveAgent)) return;
          }
        }
        // Fail-Closed Layer-1 Git gate: never auto-archive a dirty Space with uncommitted changes, unpushed commits, or stashes.
        const candidateAgentIds = unarchivedWorkspaceRecords
          .map(record => record.agentId)
          .filter((id): id is string => Boolean(id));
        const gitGate = await this.checkWorkspaceGitSafe(latestEntry.workspaceId, paseo, candidateAgentIds);
        if (!gitGate.safe) return;
        const pages = latestRecords.filter(record => record.workspaceId === latestEntry.workspaceId && record.agentId && !record.bound).length;
        await this.deps.spaces!.archiveSpace(paseo, { key: latestEntry.key }, "tasks-finished", pages);
        this.notifyWorkspaceMutation(paseo, latestEntry.workspaceId, "space-archive");
      });
    }
  }

  private async restoreSpaces(paseo: Paseo, entries: readonly SpaceEntry[]): Promise<Set<string>> {
    const replaced = new Set<string>();
    if (!this.deps.spaces) return replaced;
    for (const entry of entries) {
      await enqueueWorkspaceOp(entry.workspaceId || entry.key, async () => {
        const latestEntry = (await this.deps.spaces!.read()).entries[entry.key];
        if (!latestEntry || latestEntry.state !== "archived" || latestEntry.workspaceId !== entry.workspaceId) return;
        const listed = await paseo.projects.list().then(result => result.projects).catch(() => []);
        const updated = await this.deps.spaces!.restoreSpace(paseo, latestEntry.key, async existing => {
          const suffix = launchSuffix(`${existing.key}:${existing.workspaceId}`);
          const uniqueSuffix = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
          const idempotencyKey = `project-notes:space:${existing.key}:${existing.workspaceId}:${uniqueSuffix}`;
          const realPoolId = existing.poolId && existing.poolId !== INBOX_PROJECT_ID ? existing.poolId : null;
          if (existing.isolation === "managed" || !existing.projectId) {
            const created = await createManagedWorkspace(paseo, {
              idempotencyKey,
              title: existing.title,
              ...(realPoolId ? { metadata: { [WORKSPACE_META_KEYS.POOL_ID]: realPoolId } } : {}),
              scratchFolder: "managed-workspaces",
              scratchPrefix: "space",
              suffix,
            });
            return created.workspace.id;
          }
          const project = listed.find(item => item.projectId === existing.projectId);
          if (!project) throw new Error(t("serverLaunch.projectMissing"));
          const workspace = await paseo.workspaces.create({
            idempotencyKey,
            title: existing.title,
            ...(realPoolId ? { metadata: { [WORKSPACE_META_KEYS.POOL_ID]: realPoolId } } : {}),
            source: existing.isolation === "worktree" ? {
              kind: "worktree", projectId: project.projectId, cwd: project.projectRootPath,
              action: "branch-off", branchName: `notes/${suffix}`, worktreeSlug: `notes-${suffix}`,
            } : { kind: "directory", projectId: project.projectId, path: project.projectRootPath },
          });
          return workspace.id;
        });
        // A rebuilt Space has a new workspace id; the task's launch records and graph links must follow it or pages lose their Space.
        if (updated && updated.workspaceId !== latestEntry.workspaceId) {
          replaced.add(latestEntry.workspaceId);
          await this.launches.migrateWorkspace(latestEntry.workspaceId, updated.workspaceId);
          await this.deps.links?.migrateWorkspaceLinks?.(latestEntry.workspaceId, updated.workspaceId).catch(() => undefined);
        }
        if (updated?.workspaceId) {
          this.notifyWorkspaceMutation(paseo, updated.workspaceId, "space-restore");
        }
      });
    }
    return replaced;
  }

  private async archivePage(record: LaunchRecord, paseo: Paseo): Promise<boolean> {
    if (!record.agentId) return true;
    // Protect externally orchestrated launches (`dispatch-*` or labeled `paseo-bot` / `trigger-bus`).
    if (isExternallyManagedLaunch(record, null)) {
      console.warn(
        `[project-notes] refusing page archive for externally managed launch ${record.launchId} (agent=${record.agentId})`,
      );
      return false;
    }
    const liveAgent = await inspectLiveAgentForLifecycle(record.agentId, paseo);
    if (isExternallyManagedLaunch(record, liveAgent)) {
      console.warn(`[project-notes] refusing page archive for externally managed agent ${record.agentId}`);
      return false;
    }
    // Protect active (running/waiting) or unverifiable agents via ActiveAgentsGuard (fail-closed).
    const verdict = await new ActiveAgentsGuard().evaluate({
      workspaceId: record.workspaceId ?? "",
      bound: Boolean(record.bound),
      paseo,
      candidateAgentIds: [record.agentId],
      checkActiveTurns: true,
      checkGit: async cwd => ({
        isGitRepo: false,
        isLinkedWorktree: false,
        clean: true,
        cwd,
        branch: null,
        dirtyFiles: [],
        untrackedFiles: [],
        unpushedCommits: [],
        compareRef: null,
        stashCount: 0,
        stashes: [],
        reasons: [],
      }),
      config: getRuntimeConfig(),
      blockOnPendingReviewDesigns: false,
      cwd: null,
      resolvedCwd: null,
      git: null,
      activeTurnAgents: [],
    });
    if (!verdict.allowed) {
      console.warn(
        `[project-notes] refusing page archive for active agent ${record.agentId}: ${verdict.warnings.map(w => w.message).join("; ")}`,
      );
      return false;
    }
    await paseo.agents.ref(record.agentId).archive();
    return true;
  }

  private async restorePage(record: LaunchRecord, _paseo: Paseo): Promise<void> {
    if (!record.agentId) return;
    await this.unarchiveAgent(record.agentId);
  }

  /** Read-only Git cleanliness check executed prior to any automatic workspace archive (Fail-Closed). */
  private async checkWorkspaceGitSafe(
    workspaceId: string,
    paseo: Paseo,
    candidateAgentIds?: readonly string[],
  ): Promise<{ safe: boolean; cwd: string | null; check: GitWorkspaceCheckResult | null }> {
    const resolved = await resolveWorkspaceCwd(
      paseo,
      workspaceId,
      candidateAgentIds && candidateAgentIds.length > 0 ? { candidateAgentIds } : undefined,
    );
    if (!resolved.cwd) {
      // Minimal test doubles without workspace lookup APIs delegate to daemon-side archive warnings;
      // on real Paseo hosts (`hasLookupCapability === true`), only confirmed directory-less projectless Spaces skip Git checks.
      if (!resolved.hasLookupCapability) {
        return { safe: true, cwd: null, check: null };
      }
      if (resolved.found && resolved.projectId === null && !resolved.lookupFailed) {
        return { safe: true, cwd: null, check: null };
      }
      console.warn(
        `[project-notes] refusing auto-archive for workspace ${workspaceId}: unable to resolve directory cleanly (found=${resolved.found}, projectId=${resolved.projectId ?? "null"}, lookupFailed=${resolved.lookupFailed}${resolved.error ? `, error=${resolved.error}` : ""})`,
      );
      return { safe: false, cwd: null, check: null };
    }
    const probe = this.deps.checkGit ?? checkGitWorkspaceClean;
    const check = await probe(resolved.cwd);
    if (!check.clean) {
      console.warn(
        `[project-notes] refusing auto-archive for dirty git workspace ${workspaceId} (${resolved.cwd}): ${check.reasons.join("; ")}`,
      );
      return { safe: false, cwd: resolved.cwd, check };
    }
    return { safe: true, cwd: resolved.cwd, check };
  }

  private async archive(record: LaunchRecord, paseo: Paseo, allRecords?: readonly LaunchRecord[]): Promise<boolean> {
    // Prefer archiving the workspace: it archives its agents and lets Paseo remove the worktree. A launch into an
    // existing directory has a workspace too, but no worktree; archiving it just closes the workspace.
    if (record.workspaceId) {
      const candidateAgentIds = [
        ...(record.agentId && !record.archivedAt ? [record.agentId] : []),
        ...(allRecords ?? [])
          .filter(r => r.workspaceId === record.workspaceId && !r.archivedAt && r.agentId)
          .map(r => r.agentId!),
      ];
      const gitGate = await this.checkWorkspaceGitSafe(record.workspaceId, paseo, candidateAgentIds);
      if (!gitGate.safe) {
        // Hard fail-closed block: leave workspace & agent unarchived so uncommitted/unpushed work is never lost.
        return false;
      }
    }
    let archived = false, failure: unknown = null;
    if (record.workspaceId) {
      try {
        const result = await paseo.workspaces.ref(record.workspaceId).archive();
        // If daemon/plugin archive hooks returned warnings (archivedAt is null without error),
        // fail closed cleanly: NEVER fall back to archiving the agent or stamping launches/*.json `archivedAt`.
        if (result && typeof result === "object" && !("error" in result && result.error) && !result.archivedAt) {
          console.warn(
            `[project-notes] refusing auto-archive for workspace ${record.workspaceId}: archive blocked by warnings`,
          );
          return false;
        }
        assertWorkspaceArchived(result);
        invalidateDaemonWorkspaceCache(record.workspaceId);
        archived = true;
      } catch (error) { failure = error; }
    }
    if (!archived && record.agentId) {
      try { await paseo.agents.ref(record.agentId).archive(); archived = true; }
      catch (error) { failure ??= error; }
    }
    if (!archived) throw failure ?? new Error("Nothing to archive");
    return true;
  }

  private async restore(record: LaunchRecord): Promise<void> {
    // Workspace first: restoring recreates the worktree, then the agent's conversation reopens inside it. A workspace
    // that cannot be restored (an older local one, say) must not keep its conversation archived.
    let workspaceBack = false;
    if (record.workspaceId) {
      try { await this.restoreWorkspace(record.workspaceId); workspaceBack = true; } catch (error) { if (!record.agentId) throw error; }
    }
    if (record.agentId) await this.unarchiveAgent(record.agentId).catch(error => { if (!workspaceBack) throw error; });
  }
}
