import path from "node:path";
import type { ChatNote, LaunchInput, LaunchRecord } from "../shared/launch";
import { t } from "../shared/text";
import type { LinkStore } from "./links";
import type { SpacesService } from "./spaces";
import type { LaunchJournalStage } from "./statechart";
import type { BoardStore } from "./store";
import { enqueueUnifiedDbWrite, recordDomainEvent, withUnifiedTx } from "./unified-db";
import {
  buildItemLedgerProjection,
  buildUnifiedLedgerProjection,
  inspectWorkspaceOwnershipProjection,
  loadNotesForWorkspaceProjection,
  type ItemLedgerResult,
  type UnifiedLedgerResult,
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
  type ItemLedgerResult,
  type UnifiedLedgerResult,
} from "./launch-store/ledger";

/**
 * Pure SQLite WAL v2 launch journal store backed directly by the normalized `execution_runs` table
 * (`idx_exec_runs_item`, `idx_exec_runs_ws`, `idx_exec_runs_stage`, `idx_exec_runs_updated`),
 * with zero JSON mirroring, zero `.queued.json` files, and zero `.journal.lock` file locks.
 */
export class LaunchStore {
  readonly root: string;
  readonly dbRoot: string;
  private readonly repo: LaunchSqliteRepo;

  constructor(root: string, options: LaunchStoreOptions = {}) {
    this.root = path.resolve(root);
    this.dbRoot = path.resolve(
      options.dbRoot ?? (path.basename(this.root) === "launches" ? path.dirname(this.root) : this.root),
    );
    this.repo = new LaunchSqliteRepo(this.dbRoot);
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

  private enqueueWrite<T>(fn: () => T): Promise<T> {
    return enqueueUnifiedDbWrite(this.repo.dbPath(), async () => fn());
  }

  invalidateRecord(name: string): void {
    const launchId = name.endsWith(".json") ? name.slice(0, -5) : name;
    if (LAUNCH_ID_PATTERN.test(launchId)) {
      this.repo.invalidateCache(launchId);
    }
  }

  /** Reads one journal directly from `execution_runs` by `launchId`. */
  async read(id: string): Promise<Journal | null> {
    this.assertValidId(id);
    return this.repo.getJournalById(id);
  }

  /** Persists a journal record atomically inside SQLite `withUnifiedTx`, preserving newer archive/workspace state. */
  async save(record: Journal): Promise<void> {
    this.assertValidId(record.launchId);
    const validated = journalSchema.parse(record);
    return this.enqueueWrite(() => {
      const db = this.repo.db();
      withUnifiedTx(db, () => {
        const current = this.repo.getJournalById(validated.launchId);
        const assigningWorkspace = validated.stage === "workspace_ready" && Boolean(validated.workspaceId);
        const preserveSpaceId = !assigningWorkspace && Boolean(current?.spaceId) && current!.spaceId !== validated.spaceId;
        const preserveWorkspaceId = !assigningWorkspace && Boolean(current?.workspaceId) && current!.workspaceId !== validated.workspaceId;
        const next: Journal = current ? {
          ...validated,
          ...(current.archivedAt !== validated.archivedAt ? { archivedAt: current.archivedAt } : {}),
          ...(preserveSpaceId ? { spaceId: current.spaceId } : {}),
          ...(preserveWorkspaceId ? { workspaceId: current.workspaceId } : {}),
        } : validated;
        this.repo.upsertRow(next);
      });
    });
  }

  /** Atomic read-modify-write of one journal in `execution_runs` inside SQLite `withUnifiedTx`. */
  async updateJournal(id: string, change: (record: Journal) => Journal | null): Promise<Journal | null> {
    this.assertValidId(id);
    return this.enqueueWrite(() => {
      if (!this.repo.hasDbFile()) return null;
      const db = this.repo.db();
      return withUnifiedTx(db, () => {
        const current = this.repo.getJournalById(id);
        if (!current) return null;
        const next = change(current);
        if (!next) return current;
        const validated = journalSchema.parse(next);
        this.repo.upsertRow(validated);
        return validated;
      });
    });
  }

  /** Removes a launch record (and any queued input) from `execution_runs`. */
  async deleteRecord(id: string): Promise<void> {
    this.assertValidId(id);
    await this.enqueueWrite(() => {
      this.repo.deleteRow(id);
    });
  }

  async upsert(record: Journal): Promise<void> {
    this.assertValidId(record.launchId);
    const validated = journalSchema.parse(record);
    await this.enqueueWrite(() => {
      this.repo.upsertRow(validated);
    });
  }

  async saveQueuedInput(input: LaunchInput): Promise<void> {
    this.assertValidId(input.launchId);
    await this.enqueueWrite(() => {
      this.repo.writeQueuedInput(input);
    });
  }

  async readQueuedInput(id: string): Promise<LaunchInput | null> {
    this.assertValidId(id);
    return this.repo.readQueuedInput(id);
  }

  async clearQueuedInput(id: string): Promise<void> {
    this.assertValidId(id);
    await this.enqueueWrite(() => {
      this.repo.clearQueuedInput(id);
    });
  }

  /** Retained as a no-op for caller compatibility; SQLite v2 has no disk JSON mirroring. */
  async syncDiskToSqlite(_options?: { mode?: "indexed" | "scan"; force?: boolean }): Promise<void> {
    return;
  }

  async scanRecords(options?: { limit?: number }): Promise<LaunchRecord[]> {
    return this.repo.listAll(options);
  }

  async listAll(options?: { limit?: number }): Promise<LaunchRecord[]> {
    return this.repo.listAll(options);
  }

  /** Batch-loads distinct task IDs linked to `workspaceIds` via a single SQLite `WHERE workspace_id IN (...)` query. */
  async taskIdsByWorkspaces(workspaceIds: readonly string[]): Promise<Map<string, string[]>> {
    if (workspaceIds.length === 0) return new Map();
    return this.repo.taskIdsByWorkspaces(workspaceIds);
  }

  async listByItemId(itemId: string): Promise<LaunchRecord[]> {
    return this.repo.queryRecordsSql(
      "SELECT * FROM execution_runs WHERE item_id = ? ORDER BY updated_at DESC, launch_id ASC",
      itemId,
    );
  }

  async listByWorkspaceId(workspaceId: string): Promise<LaunchRecord[]> {
    return this.repo.queryRecordsSql(
      "SELECT * FROM execution_runs WHERE workspace_id = ? ORDER BY updated_at DESC, launch_id ASC",
      workspaceId,
    );
  }

  async listByStatus(status: LaunchRecord["stage"]): Promise<LaunchRecord[]> {
    return this.repo.queryRecordsSql(
      "SELECT * FROM execution_runs WHERE stage = ? ORDER BY updated_at ASC, launch_id ASC",
      status,
    );
  }

  async getRecordByLaunchId(launchId: string): Promise<LaunchRecord | null> {
    const journal = await this.read(launchId).catch(() => null);
    if (!journal) return null;
    return toLaunchRecord(journal, this.repo.getUpdatedAt(launchId));
  }

  buildUnifiedLedger(
    links: LinkStore,
    resolveStage: (record: LaunchRecord) => LaunchJournalStage,
  ): Promise<UnifiedLedgerResult> {
    return buildUnifiedLedgerProjection(() => this.scanRecords(), links, resolveStage);
  }

  buildItemLedger(
    itemId: string,
    links: LinkStore,
    resolveStage: (record: LaunchRecord) => LaunchJournalStage,
  ): Promise<ItemLedgerResult> {
    return buildItemLedgerProjection(itemId, id => this.listByItemId(id), links, resolveStage);
  }

  inspectWorkspaceOwnership(
    workspaceId: string,
    links: LinkStore,
    spaces: SpacesService,
    resolveStage: (record: LaunchRecord) => LaunchJournalStage,
  ): Promise<WorkspaceOwnershipInfo> {
    return inspectWorkspaceOwnershipProjection(workspaceId, wsId => this.listByWorkspaceId(wsId), links, spaces, resolveStage);
  }

  loadNotesForWorkspace(workspaceId: string, boards: BoardStore, links: LinkStore): Promise<ChatNote[]> {
    return loadNotesForWorkspaceProjection(workspaceId, wsId => this.listByWorkspaceId(wsId), boards, links);
  }

  async migrateWorkspace(fromWorkspaceId: string, toWorkspaceId: string): Promise<number> {
    if (fromWorkspaceId === toWorkspaceId) return 0;
    return this.enqueueWrite(() => {
      if (!this.repo.hasDbFile()) return 0;
      const db = this.repo.db();
      return withUnifiedTx(db, () => {
        const records = this.repo.queryRecordsSql(
          "SELECT * FROM execution_runs WHERE workspace_id = ? AND bound = 0 ORDER BY updated_at DESC, launch_id ASC",
          fromWorkspaceId,
        );
        let moved = 0;
        for (const rec of records) {
          const current = this.repo.getJournalById(rec.launchId);
          if (!current || current.workspaceId !== fromWorkspaceId || current.bound) continue;
          this.repo.upsertRow({ ...current, workspaceId: toWorkspaceId, spaceId: toWorkspaceId });
          moved += 1;
        }
        if (moved > 0) {
          recordDomainEvent(db, {
            eventType: "execution_run.workspace_migrated",
            aggregateType: "execution_run",
            aggregateId: `${fromWorkspaceId}->${toWorkspaceId}`,
            actor: "system",
            payload: { fromWorkspaceId, toWorkspaceId, moved },
          });
        }
        return moved;
      });
    });
  }

  async markArchived(launchId: string, archived: boolean): Promise<void> {
    await this.updateJournal(launchId, record => ({ ...record, archivedAt: archived ? new Date().toISOString() : null }));
  }

  async markArchivedByWorkspaceId(workspaceId: string, archived: boolean): Promise<number> {
    const wsId = workspaceId.trim();
    if (!wsId) return 0;
    return this.enqueueWrite(() => {
      if (!this.repo.hasDbFile()) return 0;
      const db = this.repo.db();
      return withUnifiedTx(db, () => {
        const at = archived ? new Date().toISOString() : null;
        const records = this.repo.queryRecordsSql(
          "SELECT * FROM execution_runs WHERE workspace_id = ? AND bound = 0 ORDER BY updated_at DESC, launch_id ASC",
          wsId,
        );
        let updatedCount = 0;
        for (const rec of records) {
          const current = this.repo.getJournalById(rec.launchId);
          if (!current || current.workspaceId !== wsId || current.bound) continue;
          const alreadyMatches = archived ? Boolean(current.archivedAt) : !current.archivedAt;
          if (alreadyMatches) continue;
          this.repo.upsertRow({ ...current, archivedAt: at });
          updatedCount += 1;
        }
        return updatedCount;
      });
    });
  }
}
