import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem, BoardSnapshot } from "../shared/board";
import type { LaunchRecord } from "../shared/launch";
import type { LifecycleSettings } from "../shared/lifecycle";
import type { SpaceEntry } from "../shared/spaces";
import type { WorkflowConfig } from "../shared/workflows";
import { restoreWorkspace, unarchiveAgent } from "./daemon-rpc";
import type { LaunchService } from "./launch";
import type { LinkIndex, LinkStore } from "./links";
import { assertWorkspaceArchived, launchSuffix, spaceKeyForNote, type SpacesService } from "./spaces";
import type { BoardStore } from "./store";
import type { PaseoWorkspaceSyncHost } from "./workspace-sync";
import { t } from "../shared/text";

type Paseo = PluginHandlerContext["paseo"];
type LifecyclePaseo = Paseo | PaseoWorkspaceSyncHost;
const defaults: LifecycleSettings = { archiveOnDone: true, restoreOnReopen: true };

export interface TaskLifecycleDeps {
  spaces?: SpacesService;
  boards?: Pick<BoardStore, "readAll">;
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
        : mode === "per-repo" ? item.repoId === entry.projectId : false;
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
    const boards = this.deps.boards ? await this.deps.boards.readAll().catch(() => []) : [];
    const note = boards.flatMap(board => board.items).find(item => item.id === itemId) ?? null;
    const config = await this.deps.workflows?.().catch(() => undefined);
    const allRecords = (await this.launches.records()).records;
    const linkIndex = this.deps.links ? await this.deps.links.snapshotIndex().catch(() => null) : null;
    const taskRecords = allRecords.filter(record => record.itemId === itemId);
    const entries = this.deps.spaces ? Object.values((await this.deps.spaces.read()).entries) : [];
    const taskEntries = this.taskSpaces(entries, note, config, taskRecords);
    const activeById = new Set(
      boards.flatMap(board => board.items)
        .filter(item => item.deletedAt === null && item.status !== "done" && item.id !== itemId)
        .map(item => item.id),
    );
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
    if (restoring) await this.restoreSpaces(paseo, taskEntries, config);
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
        if (record.spaceId || this.isShared(record, taskEntries)) await this.restorePage(record, paseo);
        else await this.restore(record);
        await this.launches.markArchived(record.launchId, false);
      }
    }
    if (archiving && (action === "done" || action === "delete") && config?.space.mode !== "per-task") {
      // Recompute the Space only after the task's pages are archived; it archives when no active task remains.
      await this.reconcileSpace(itemId, paseo, true, boards, config, taskEntries, allRecords, linkIndex);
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
  ): Promise<void> {
    if (!this.deps.spaces) return;
    const config = configIn ?? await this.deps.workflows?.().catch(() => undefined);
    if (!config || config.space.mode === "per-task") return;
    const boards = boardsIn ?? (this.deps.boards ? await this.deps.boards.readAll().catch(() => []) : []);
    const note = boards.flatMap(board => board.items).find(item => item.id === itemId) ?? null;
    const allRecords = allRecordsIn ?? (await this.launches.records()).records;
    const taskRecords = allRecords.filter(record => record.itemId === itemId);
    const entries = entriesIn ?? Object.values((await this.deps.spaces.read()).entries);
    const taskEntries = this.taskSpaces(entries, note, config, taskRecords);
    const linkIndex = linkIndexIn !== undefined
      ? linkIndexIn
      : (this.deps.links ? await this.deps.links.snapshotIndex().catch(() => null) : null);
    for (const entry of taskEntries) {
      if (!archived || entry.state !== "active") continue;
      const linked = new Set([
        ...allRecords.filter(record => record.workspaceId === entry.workspaceId && record.itemId).map(record => record.itemId!),
        ...(linkIndex?.tasksBySpace.get(entry.workspaceId) ?? []),
      ]);
      const active = countActiveTasksForSpace(entry, boards, config.space.mode, linked);
      if (active > 0) continue;
      const pages = allRecords.filter(record => record.workspaceId === entry.workspaceId && record.agentId && !record.bound).length;
      await this.deps.spaces.archiveSpace(paseo, { key: entry.key }, "tasks-finished", pages);
    }
  }

  private async restoreSpaces(paseo: Paseo, entries: readonly SpaceEntry[], config: WorkflowConfig | undefined): Promise<void> {
    if (!this.deps.spaces) return;
    for (const entry of entries) {
      if (entry.state !== "archived") continue;
      const listed = await paseo.projects.list().then(result => result.projects).catch(() => []);
      const updated = await this.deps.spaces.restoreSpace(paseo, entry.key, async existing => {
        const project = listed.find(item => item.projectId === existing.projectId);
        if (!project) throw new Error(t("serverLaunch.projectMissing"));
        const suffix = launchSuffix(`${existing.key}:${existing.workspaceId}`);
        const workspace = await paseo.workspaces.create({
          idempotencyKey: `project-notes:space:${existing.key}:${existing.workspaceId}`,
          title: existing.title,
          source: existing.isolation === "worktree" ? {
            kind: "worktree", projectId: project.projectId, cwd: project.projectRootPath,
            action: "branch-off", branchName: `notes/${suffix}`, worktreeSlug: `notes-${suffix}`,
          } : { kind: "directory", projectId: project.projectId, path: project.projectRootPath },
        });
        return workspace.id;
      });
      // A rebuilt Space has a new workspace id; the task's launch records and graph links must follow it or pages lose their Space.
      if (updated && updated.workspaceId !== entry.workspaceId) {
        await this.launches.migrateWorkspace(entry.workspaceId, updated.workspaceId);
        await this.deps.links?.migrateWorkspaceLinks?.(entry.workspaceId, updated.workspaceId).catch(() => undefined);
      }
    }
    void config;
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
