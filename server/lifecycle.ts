import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot } from "../shared/board";
import type { LaunchRecord } from "../shared/launch";
import type { LifecycleSettings } from "../shared/lifecycle";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import type { SpaceEntry } from "../shared/spaces";
import type { WorkflowConfig } from "../shared/workflows";
import { restoreWorkspace, unarchiveAgent } from "./daemon-rpc";
import { createManagedWorkspace, type LaunchService } from "./launch";
import type { LinkIndex, LinkStore } from "./links";
import { assertWorkspaceArchived, launchSuffix, spaceKeyForNote, type SpacesService } from "./spaces";
import type { BoardStore } from "./store";
import { enqueueWorkspaceOp, type PaseoWorkspaceSyncHost } from "./workspace-sync";
import { t } from "../shared/text";

type Paseo = PluginHandlerContext["paseo"];
type LifecyclePaseo = Paseo | PaseoWorkspaceSyncHost;
const defaults: LifecycleSettings = { archiveOnDone: true, restoreOnReopen: true };

export interface TaskLifecycleDeps {
  spaces?: SpacesService;
  boards?: Partial<Pick<BoardStore, "getItemsByIds" | "getItem" | "readAll">>;
  links?: Pick<LinkStore, "snapshotIndex"> & Partial<Pick<LinkStore, "migrateWorkspaceLinks">>;
  workflows?: () => Promise<WorkflowConfig>;
  onTaskDone?: (itemId: string) => Promise<void>;
  restoreWorkspace?: (workspaceId: string) => Promise<void>;
  unarchiveAgent?: (agentId: string) => Promise<void>;
}

/** Active tasks of one Space: not deleted, status not done, and either mapped to the Space key or linked by a launch record. */
export function countActiveTasksForSpace(entry: SpaceEntry, boards: readonly BoardSnapshot[], mode: WorkflowConfig["space"]["mode"], linkedItemIds: ReadonlySet<string>): number {
  let count = 0;
  for (const board of boards) {
    for (const item of board.items) {
      if (item.kind !== "task" || item.deletedAt !== null || item.status === "done") continue;
      const belongs = mode === "per-pool"
        ? (item.poolId ?? item.projectId) === (entry.poolId ?? entry.key.slice("pool:".length))
        : mode === "per-repo"
          ? Boolean(entry.projectId) && (item.repoId ?? null) === entry.projectId
          : false;
      if (belongs || linkedItemIds.has(item.id)) count++;
    }
  }
  return count;
}

/**
 * Finishing a task puts its pages away and recomputes the Space it belongs to: a shared Space is archived only when no
 * active task remains in it. Reopening a task (or restoring it from the recycle bin) restores the Space first and then
 * its pages. Legacy per-task workspaces keep their archive/restore semantics.
 *
 * Runs after the board write and never blocks it: the card changes at once, and the launch records gain `archivedAt`
 * when the daemon confirms. Failures are logged and leave the record unarchived, so the next status change retries.
 */
export class TaskLifecycle {
  private queues = new Map<string, Promise<void>>();
  constructor(
    private readonly launches: LaunchService,
    private readonly settings: () => Promise<LifecycleSettings>,
    private readonly deps: TaskLifecycleDeps = {},
  ) {}

  /** Serial per task: a quick done → doing → done must not interleave archive and restore. */
  schedule(itemId: string, status: "inbox" | "todo" | "doing" | "done", paseo: LifecyclePaseo): void {
    this.enqueue(itemId, status === "done" ? "done" : "reopen", paseo as Paseo);
  }

  /** Soft-deleting a task archives its pages and recomputes the Space (tasks are excluded from active counts). */
  scheduleDelete(itemId: string, paseo: LifecyclePaseo): void {
    this.enqueue(itemId, "delete", paseo as Paseo);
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

  private enqueue(itemId: string, action: Action, paseo: Paseo): void {
    const previous = this.queues.get(itemId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.settle(itemId, action, paseo));
    this.queues.set(itemId, next);
    void next.catch(error => console.error(`[project-notes] lifecycle for ${itemId} failed:`, error)).finally(() => { if (this.queues.get(itemId) === next) this.queues.delete(itemId); });
  }

  /** Finishes scheduled archive/restore work, so a plugin reload or a test teardown leaves no writer behind. */
  async stop(): Promise<void> {
    await Promise.allSettled([...this.queues.values()]);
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

  private async settle(itemId: string, action: Action, paseo: Paseo): Promise<void> {
    const settings = await this.settings().catch(() => defaults);
    const archiving = action === "done" || action === "delete";
    const restoring = action === "reopen" || action === "restore";
    if (action === "done") {
      // Always notify downstream state reconciler on task completion even when auto-archive is disabled.
      await this.deps.onTaskDone?.(itemId).catch(() => undefined);
    }
    if (action === "done" && !settings.archiveOnDone) return;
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
      ? await this.restoreSpaces(paseo, taskEntries, config)
      : new Set<string>();
    for (const record of taskRecords) {
      if (record.stage !== "started" || record.bound) continue;
      if (archiving) {
        if (record.archivedAt) continue;
        // Never archive a workspace while another active task is still running inside it.
        if (record.spaceId || this.isShared(record, taskEntries) || hasOtherActiveTaskInWorkspace(record.workspaceId)) {
          await this.archivePage(record, paseo);
        } else {
          await this.archive(record, paseo);
        }
        await this.launches.markArchived(record.launchId, true);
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
      }
    }
    if (archiving && (action === "done" || action === "delete") && config?.space.mode !== "per-task") {
      // Recompute the Space only after the task's pages are archived; it archives when no active task remains.
      await this.reconcileSpace(itemId, paseo, true, undefined, config, taskEntries, allRecords, linkIndex, loadedItems);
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
    for (const entry of activeEntries) {
      await enqueueWorkspaceOp(entry.key, async () => {
        // Re-read the latest Space entry inside the per-Space lock so a concurrent reopen cannot interleave with archive.
        const latestEntry = (await this.deps.spaces!.read()).entries[entry.key];
        if (!latestEntry || latestEntry.state !== "active") return;
        const latestRecords = (await this.launches.records().catch(() => ({ records: allRecords }))).records;
        const latestLinkIndex = this.deps.links
          ? await this.deps.links.snapshotIndex().catch(() => linkIndex)
          : linkIndex;
        const linked = new Set([
          ...latestRecords.filter(record => record.workspaceId === latestEntry.workspaceId && record.itemId).map(record => record.itemId!),
          ...(latestLinkIndex?.tasksBySpace.get(latestEntry.workspaceId) ?? []),
        ]);
        if (!boardsIn && linked.size > 0) {
          const refreshedLinked = await this.loadItemsByIds(linked);
          const hasActiveLinked = [...linked].some(id => {
            const item = refreshedLinked.get(id) ?? loadedItems.get(id);
            return Boolean(item && item.kind === "task" && item.deletedAt === null && item.status !== "done");
          });
          if (hasActiveLinked) return;
        }
        let boards: readonly BoardSnapshot[];
        if (boardsIn) {
          boards = boardsIn;
        } else {
          if (!this.deps.boards?.readAll) return; // Fail-closed: cannot verify zero active tasks without board snapshot.
          try {
            boards = await this.deps.boards.readAll();
          } catch {
            // Fail-closed: never archive a potentially live Space when reading boards fails.
            return;
          }
        }
        const active = countActiveTasksForSpace(latestEntry, boards, config.space.mode, linked);
        if (active > 0) return;
        const pages = latestRecords.filter(record => record.workspaceId === latestEntry.workspaceId && record.agentId && !record.bound).length;
        await this.deps.spaces!.archiveSpace(paseo, { key: latestEntry.key }, "tasks-finished", pages);
      });
    }
  }

  private async restoreSpaces(paseo: Paseo, entries: readonly SpaceEntry[], config: WorkflowConfig | undefined): Promise<Set<string>> {
    const replaced = new Set<string>();
    if (!this.deps.spaces) return replaced;
    for (const entry of entries) {
      await enqueueWorkspaceOp(entry.key, async () => {
        const latestEntry = (await this.deps.spaces!.read()).entries[entry.key];
        if (!latestEntry || latestEntry.state !== "archived") return;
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
      });
    }
    void config;
    return replaced;
  }

  private async archivePage(record: LaunchRecord, paseo: Paseo): Promise<void> {
    if (!record.agentId) return;
    await paseo.agents.ref(record.agentId).archive();
  }

  private async restorePage(record: LaunchRecord, _paseo: Paseo): Promise<void> {
    if (!record.agentId) return;
    await this.unarchiveAgent(record.agentId);
  }

  private async archive(record: LaunchRecord, paseo: Paseo): Promise<void> {
    // Prefer archiving the workspace: it archives its agents and lets Paseo remove the worktree. A launch into an
    // existing directory has a workspace too, but no worktree; archiving it just closes the workspace.
    let archived = false, failure: unknown = null;
    if (record.workspaceId) {
      try { const result = await paseo.workspaces.ref(record.workspaceId).archive(); assertWorkspaceArchived(result); archived = true; }
      catch (error) { failure = error; }
    }
    if (!archived && record.agentId) {
      try { await paseo.agents.ref(record.agentId).archive(); archived = true; }
      catch (error) { failure ??= error; }
    }
    if (!archived) throw failure ?? new Error("Nothing to archive");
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

type Action = "done" | "reopen" | "delete" | "restore";
