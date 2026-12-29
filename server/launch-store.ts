import path from "node:path";
import PQueue from "p-queue";
import type { ChatNote, LaunchInput, LaunchRecord } from "../shared/launch";
import { t } from "../shared/text";
import { withFileLock } from "./file-lock";
import type { LinkStore } from "./links";
import type { SpacesService } from "./spaces";
import type { LaunchJournalStage } from "./statechart";
import type { BoardStore } from "./store";
import { LaunchDiskSync } from "./launch-store/disk-sync";
import {
  buildItemLedgerProjection,
  buildUnifiedLedgerProjection,
  inspectWorkspaceOwnershipProjection,
  loadNotesForWorkspaceProjection,
} from "./launch-store/ledger";
import {
  journalSchema,
  LAUNCH_ID_PATTERN,
  LaunchSqliteRepo,
  toLaunchRecord,
  type Journal,
  type LaunchStoreOptions,
  type WorkspaceOwnershipInfo,
} from "./launch-store/sqlite-repo";

export {
  JOURNAL_FILE,
  journalSchema,
  launchSuffix,
  MAX_JOURNAL_BYTES,
  MAX_LISTED_RECORDS,
  toLaunchReceipt,
  toLaunchRecord,
  type Journal,
  type LaunchAttachment,
  type LaunchStoreOptions,
  type PreparedLaunch,
  type WorkspaceOwnershipInfo,
} from "./launch-store/sqlite-repo";

export {
  attachmentText,
  createManagedWorkspace,
  findAgentByLaunchLabel,
  findWorkspaceByLaunchSlug,
  listItemAgents,
  probeGitHeadShort,
  readAgentSnapshotByRef,
  sourceAttachment,
  syncWorktreeBaselineHead,
  validateLaunchInput,
} from "./launch-store/ledger";

/**
 * SQLite WAL-backed launch journal store (`launch_records` table with `item_id` / `workspace_id` / `status` indexes)
 * plus automatic legacy `launches/*.json` import, compatibility mirroring, and ledger query projections.
 */
export class LaunchStore {
  readonly root: string;
  readonly dbRoot: string;
  private readonly mirrorJson: boolean;
  private readonly writeQueues = new Map<string, PQueue>();
  private readonly repo: LaunchSqliteRepo;
  private readonly diskSync: LaunchDiskSync;

  constructor(root: string, options: LaunchStoreOptions = {}) {
    this.root = path.resolve(root);
    this.dbRoot = path.resolve(
      options.dbRoot ?? (path.basename(this.root) === "launches" ? path.dirname(this.root) : this.root),
    );
    this.mirrorJson = options.mirrorJson !== false;
    this.repo = new LaunchSqliteRepo(this.dbRoot);
    this.diskSync = new LaunchDiskSync(this.root, this.repo, this.mirrorJson, id => this.writeQueues.has(id));
  }

  private assertValidId(id: string): void {
    if (!LAUNCH_ID_PATTERN.test(id)) throw new Error(t("serverLaunch.invalidId"));
  }

  file(id: string): string {
    this.assertValidId(id);
    return path.join(this.root, `${id}.json`);
  }

  journalLock(id: string): string {
    this.assertValidId(id);
    return path.join(this.root, `${id}.journal.lock`);
  }

  runLock(id: string): string {
    this.assertValidId(id);
    return path.join(this.root, `${id}.run.lock`);
  }

  queuedFile(id: string): string {
    this.assertValidId(id);
    return path.join(this.root, `${id}.queued.json`);
  }

  private enqueueRecord<T>(id: string, fn: () => Promise<T>): Promise<T> {
    let queue = this.writeQueues.get(id);
    if (!queue) {
      queue = new PQueue({ concurrency: 1 });
      this.writeQueues.set(id, queue);
    }
    return queue.add(fn).finally(() => {
      if (queue!.size === 0 && queue!.pending === 0 && this.writeQueues.get(id) === queue) {
        this.writeQueues.delete(id);
      }
    });
  }

  invalidateRecord(name: string): void {
    this.diskSync.invalidateRecord(name);
  }

  /** Reads one journal by `launchId`, auto-syncing external edits on `<launchId>.json` into SQLite. */
  async read(id: string): Promise<Journal | null> {
    return this.diskSync.readJournal(id, this.file(id));
  }

  /** Persists a journal record atomically under a per-record lock + `p-queue`. */
  async save(record: Journal): Promise<void> {
    const targetFile = this.file(record.launchId);
    return this.enqueueRecord(record.launchId, () =>
      withFileLock(this.journalLock(record.launchId), async owned => {
        const current = await this.read(record.launchId).catch(() => null);
        const assigningWorkspace = record.stage === "workspace_ready" && Boolean(record.workspaceId);
        const preserveSpaceId = !assigningWorkspace && Boolean(current?.spaceId) && current!.spaceId !== record.spaceId;
        const preserveWorkspaceId = !assigningWorkspace && Boolean(current?.workspaceId) && current!.workspaceId !== record.workspaceId;
        const next: Journal = current ? {
          ...record,
          ...(current.archivedAt !== record.archivedAt ? { archivedAt: current.archivedAt } : {}),
          ...(preserveSpaceId ? { spaceId: current.spaceId } : {}),
          ...(preserveWorkspaceId ? { workspaceId: current.workspaceId } : {}),
        } : record;
        await this.diskSync.writeRecordLocked(next, targetFile, owned);
      }),
    );
  }

  /** Read-modify-write of one journal under its per-record lock, so concurrent edits never drop each other. */
  async updateJournal(id: string, change: (record: Journal) => Journal | null): Promise<Journal | null> {
    const targetFile = this.file(id);
    return this.enqueueRecord(id, () =>
      withFileLock(this.journalLock(id), async owned => {
        const current = await this.read(id);
        if (!current) return null;
        const next = change(current);
        if (!next) return current;
        await this.diskSync.writeRecordLocked(next, targetFile, owned);
        return next;
      }),
    );
  }

  /** Removes a launch record from SQLite and (when present) its JSON mirror on disk. */
  async deleteRecord(id: string): Promise<void> {
    const targetFile = this.file(id);
    await this.enqueueRecord(id, () =>
      withFileLock(this.journalLock(id), async () => {
        this.repo.deleteRow(id);
        this.diskSync.markDeleted(id);
        await this.diskSync.removeMirrorFile(targetFile);
      }),
    );
  }

  async upsert(record: Journal): Promise<void> {
    const validated = journalSchema.parse(record);
    if (this.mirrorJson) {
      await this.save(validated);
      return;
    }
    this.repo.upsertRow(validated);
  }

  saveQueuedInput(input: LaunchInput): Promise<void> {
    return this.diskSync.saveQueuedInput(input, this.queuedFile(input.launchId));
  }

  readQueuedInput(id: string): Promise<LaunchInput | null> {
    return this.diskSync.readQueuedInput(id, this.queuedFile(id));
  }

  clearQueuedInput(id: string): Promise<void> {
    return this.diskSync.clearQueuedInput(id, this.queuedFile(id));
  }

  syncDiskToSqlite(options?: { mode?: "indexed" | "scan"; force?: boolean }): Promise<void> {
    return this.diskSync.syncDiskToSqlite(options);
  }

  async scanRecords(options?: { limit?: number }): Promise<LaunchRecord[]> {
    await this.syncDiskToSqlite({ mode: "scan" });
    return this.repo.listAll(options);
  }

  async listAll(options?: { limit?: number }): Promise<LaunchRecord[]> {
    return this.scanRecords(options);
  }

  /** Batch-loads distinct task IDs linked to `workspaceIds` via a single SQLite `WHERE workspace_id IN (...)` query. */
  async taskIdsByWorkspaces(workspaceIds: readonly string[]): Promise<Map<string, string[]>> {
    if (workspaceIds.length === 0) return new Map();
    await this.syncDiskToSqlite({ mode: "indexed" });
    return this.repo.taskIdsByWorkspaces(workspaceIds);
  }

  async listByItemId(itemId: string): Promise<LaunchRecord[]> {
    await this.syncDiskToSqlite({ mode: "indexed" });
    return this.repo.queryRecordsSql("SELECT * FROM launch_records WHERE item_id = ? ORDER BY updated_at DESC, launch_id ASC", itemId);
  }

  async listByWorkspaceId(workspaceId: string): Promise<LaunchRecord[]> {
    await this.syncDiskToSqlite({ mode: "indexed" });
    return this.repo.queryRecordsSql("SELECT * FROM launch_records WHERE workspace_id = ? ORDER BY updated_at DESC, launch_id ASC", workspaceId);
  }

  async listByStatus(status: LaunchRecord["stage"]): Promise<LaunchRecord[]> {
    await this.syncDiskToSqlite({ mode: "indexed" });
    return this.repo.queryRecordsSql("SELECT * FROM launch_records WHERE status = ? ORDER BY updated_at ASC, launch_id ASC", status);
  }

  async getRecordByLaunchId(launchId: string): Promise<LaunchRecord | null> {
    const journal = await this.read(launchId).catch(() => null);
    if (!journal) return null;
    return toLaunchRecord(journal, this.repo.getUpdatedAt(launchId));
  }

  buildUnifiedLedger(links: LinkStore, resolveStage: (record: LaunchRecord) => LaunchJournalStage): Promise<{ revision: string; records: LaunchRecord[] }> {
    return buildUnifiedLedgerProjection(() => this.scanRecords(), links, resolveStage);
  }

  buildItemLedger(
    itemId: string,
    links: LinkStore,
    resolveStage: (record: LaunchRecord) => LaunchJournalStage,
  ): Promise<{ revision: string; records: LaunchRecord[] }> {
    return buildItemLedgerProjection(itemId, id => this.listByItemId(id), links, resolveStage);
  }

  inspectWorkspaceOwnership(workspaceId: string, links: LinkStore, spaces: SpacesService, resolveStage: (record: LaunchRecord) => LaunchJournalStage): Promise<WorkspaceOwnershipInfo> {
    return inspectWorkspaceOwnershipProjection(workspaceId, wsId => this.listByWorkspaceId(wsId), links, spaces, resolveStage);
  }

  loadNotesForWorkspace(workspaceId: string, boards: BoardStore, links: LinkStore): Promise<ChatNote[]> {
    return loadNotesForWorkspaceProjection(workspaceId, wsId => this.listByWorkspaceId(wsId), boards, links);
  }

  migrateWorkspace(fromWorkspaceId: string, toWorkspaceId: string): Promise<number> {
    return this.diskSync.migrateWorkspaceJournals(fromWorkspaceId, toWorkspaceId, wsId => this.listByWorkspaceId(wsId), (id, fn) => this.updateJournal(id, fn));
  }

  async markArchived(launchId: string, archived: boolean): Promise<void> {
    await this.updateJournal(launchId, record => ({ ...record, archivedAt: archived ? new Date().toISOString() : null }));
  }

  markArchivedByWorkspaceId(workspaceId: string, archived: boolean): Promise<number> {
    return this.diskSync.markWorkspaceArchivedJournals(workspaceId, archived, wsId => this.listByWorkspaceId(wsId), (id, fn) => this.updateJournal(id, fn));
  }
}
