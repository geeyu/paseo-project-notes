import { createHash } from "node:crypto";
import { chmod, mkdir, open, stat } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import {
  BOARD_FILE_LIMIT_BYTES,
  OVERVIEW_LIMIT_BYTES,
  writeBoardInputSchema,
  type BoardItem,
  type BoardSnapshot,
  type NoteVersion,
  type TaskSummaryEntry,
  type WriteBoardInput,
} from "../shared/schema";
import { t } from "../shared/text";
import { LOCK_STALE_MS, LOCK_WAIT_MS } from "./file-lock";
import { applyBoardOperation, type ApplyBoardOperationResult } from "./store/operations";
import {
  BoardTooLarge,
  DB_FILENAME,
  OVERVIEW,
  PLUGIN_ID,
  SINGLE,
  TASK_SELECT_COLUMNS,
  boardFileName,
  boardReceiptScope,
  defaultStorageRoot,
  isBusyError,
  isCorruptError,
  loadBoardItems,
  loadHistoryRows,
  missing,
  paseoHome,
  pluginDataRoot,
  taskRowToBoardItem,
  type BoardEntries,
  type BoardEntry,
  type BoardWriteOptions,
  type NoteItem,
  type SkippedBoard,
  type StoreErrorMessages,
  type StoreOptions,
  type TaskRow,
} from "./store/schema";
import { querySearchItems, querySearchScope } from "./store/search";
import { listTaskSummaries, type ListTaskSummariesOptions } from "./store/summaries";
import {
  UNIFIED_BUSY_TIMEOUT_MS,
  acquireUnifiedDb,
  enqueueUnifiedDbWrite,
  isInUnifiedTx,
  releaseUnifiedDb,
  withUnifiedTx,
} from "./unified-db";

export {
  BoardTooLarge,
  DB_FILENAME,
  OVERVIEW,
  PLUGIN_ID,
  SINGLE,
  boardFileName,
  defaultStorageRoot,
  isBusyError,
  isCorruptError,
  missing,
  paseoHome,
  pluginDataRoot,
  type BoardEntries,
  type BoardEntry,
  type BoardItem,
  type BoardWriteOptions,
  type NoteItem,
  type SkippedBoard,
  type StoreOptions,
};

export interface BoardHeader {
  revision: number;
  token: string;
  approxBytes: number;
}

export interface BoardOverviewHeader extends BoardHeader {
  projectId: string;
}

interface CachedBoardEntry extends BoardEntry {
  approxBytes: number;
}

const BUSY_TIMEOUT_MS = UNIFIED_BUSY_TIMEOUT_MS;
const OPEN_DB_STAT_THROTTLE_MS = 1500;
const BOARD_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const BOARD_CACHE_MAX_ENTRIES = 2048;

function asciiPrefixUpperBound(prefix: string): string | null {
  if (!prefix) return null;
  for (let i = 0; i < prefix.length; i += 1) {
    const code = prefix.charCodeAt(i);
    if (code < 0x20 || code >= 0x7f) return null;
  }
  const last = prefix.charCodeAt(prefix.length - 1);
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

function patchCachedBoardItems(
  previousItems: readonly BoardItem[],
  result: ApplyBoardOperationResult,
): BoardItem[] {
  let nextItems = previousItems.slice();
  if (result.opType === "create") {
    if (result.mutatedItem) nextItems.unshift(result.mutatedItem);
    return nextItems;
  }
  if (result.opType === "purge") {
    const idx = nextItems.findIndex(item => item.id === result.itemId);
    if (idx >= 0) nextItems.splice(idx, 1);
  } else if (result.opType === "emptyTrash") {
    if (result.purgedIds.length > 0) {
      const purgedSet = new Set(result.purgedIds);
      nextItems = nextItems.filter(item => !purgedSet.has(item.id));
    }
  } else if (result.mutatedItem) {
    const idx = nextItems.findIndex(item => item.id === result.itemId);
    if (idx >= 0) nextItems[idx] = result.mutatedItem;
    else nextItems.unshift(result.mutatedItem);
  }
  if (result.reparentedItems.length > 0) {
    const reparentedById = new Map(result.reparentedItems.map(item => [item.id, item]));
    for (let i = 0; i < nextItems.length; i += 1) {
      const replacement = reparentedById.get(nextItems[i]!.id);
      if (replacement) nextItems[i] = replacement;
    }
  }
  return nextItems;
}

/**
 * ACID board & task storage backed by pure normalized SQLite WAL v2 (`boards.sqlite`: `boards`,
 * `tasks`, `tasks_fts`, `task_history`, `idempotency_receipts`, `domain_events`).
 */
export class BoardStore {
  private queues = new Map<string, Promise<unknown>>();
  /** Byte-bounded LRU cache of hydrated board snapshots keyed by `projectId` + content `token`. */
  private cache = new LRUCache<string, CachedBoardEntry>({
    max: BOARD_CACHE_MAX_ENTRIES,
    maxSize: BOARD_CACHE_MAX_BYTES,
    sizeCalculation: entry => Math.max(1024, entry.approxBytes),
  });
  private db: DatabaseSync | null = null;
  private dbIno: bigint | null = null;
  private lastStatCheckAt = 0;
  private readonly options: Required<StoreOptions>;

  constructor(private readonly root = defaultStorageRoot(), options: StoreOptions = {}) {
    this.options = {
      waitMs: LOCK_WAIT_MS,
      staleMs: LOCK_STALE_MS,
      maxFileBytes: BOARD_FILE_LIMIT_BYTES,
      maxTotalBytes: OVERVIEW_LIMIT_BYTES,
      ...options,
    };
  }

  /** Path to the SQLite WAL database file. */
  get dbPath(): string {
    return path.join(this.root, DB_FILENAME);
  }

  /** Deterministic SHA-256 key of a project ID (used by DashboardService & overview unavailable keys). */
  boardFile(projectId: string): string {
    return boardFileName(projectId);
  }

  /** Compact serialized byte size tracked for per-board and overview storage budgets. */
  async boardBytes(projectId: string): Promise<number> {
    await this.queues.get(projectId)?.catch(() => {});
    const db = await this.openDb(false, SINGLE);
    if (!db) return 0;
    const row = await this.runBusyRetry(
      () =>
        db.prepare("SELECT approx_bytes FROM boards WHERE project_id = ?").get(projectId) as
          | { approx_bytes: number }
          | undefined,
      db,
    );
    return row?.approx_bytes ?? 0;
  }

  /** Releases this store's reference to the shared SQLite handle (closes only when unreferenced & unpinned). */
  close(): void {
    const current = this.db;
    this.db = null;
    this.dbIno = null;
    this.lastStatCheckAt = 0;
    if (current) {
      releaseUnifiedDb(current);
    }
  }

  private async runBusyRetry<T>(fn: () => T, db?: DatabaseSync | null): Promise<T> {
    const deadline = Date.now() + this.options.waitMs;
    const handle = db ?? this.db;
    for (;;) {
      let lowered = false;
      try {
        // Lower busy_timeout to 0 only for this synchronous step (never across an await) so cross-process
        // exclusive locks retry asynchronously without freezing the Node event loop or breaking shared callers.
        if (handle && !isInUnifiedTx(handle)) {
          try {
            handle.exec("PRAGMA busy_timeout = 0;");
            lowered = true;
          } catch {
            /* handle closed */
          }
        }
        return fn();
      } catch (error) {
        if (!isBusyError(error)) throw error;
        if (Date.now() >= deadline) throw new Error(t("serverStore.lockBusy"));
      } finally {
        if (lowered && handle) {
          try {
            handle.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
          } catch {
            /* handle closed */
          }
        }
      }
      await sleep(10 + Math.floor(Math.random() * 35));
    }
  }

  private async openDb(create: boolean, messages: StoreErrorMessages = SINGLE): Promise<DatabaseSync | null> {
    const target = this.dbPath;
    if (this.db) {
      const now = Date.now();
      if (now >= this.lastStatCheckAt && now - this.lastStatCheckAt < OPEN_DB_STAT_THROTTLE_MS) {
        return this.db;
      }
    }
    const info = await stat(target, { bigint: true }).catch(e => (missing(e) ? null : Promise.reject(e)));
    if (this.db) {
      if (!info || info.ino !== this.dbIno) {
        this.close();
        this.cache.clear();
      } else {
        this.lastStatCheckAt = Date.now();
        return this.db;
      }
    }
    if (!info) {
      if (!create) return null;
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      await chmod(this.root, 0o700).catch(() => {});
      // Pre-create with 0o600 so SQLite and its WAL/SHM files stay private.
      const handle = await open(target, "a", 0o600);
      await handle.close();
      await chmod(target, 0o600).catch(() => {});
    }
    let db: DatabaseSync | null = null;
    try {
      const entry = await this.runBusyRetry(() => acquireUnifiedDb(target, { timeout: 0 }), null);
      db = entry.db;
      const after = await stat(target, { bigint: true });
      entry.ino = after.ino;
      this.db = db;
      this.dbIno = after.ino;
      this.lastStatCheckAt = Date.now();
      return db;
    } catch (error) {
      if (db) releaseUnifiedDb(db);
      if (isCorruptError(error)) throw new Error(messages.invalid);
      throw error;
    }
  }

  /**
   * Executes `fn` inside a 100% synchronous SQLite `BEGIN IMMEDIATE ... COMMIT` transaction (zero `await`
   * while a transaction is open, eliminating same-process self-locks and nested-tx crashes). Cross-process
   * `SQLITE_BUSY` retries happen strictly outside the transaction after clean rollback.
   */
  private withTx<T>(db: DatabaseSync, fn: () => T): Promise<T> {
    return this.runBusyRetry(() => withUnifiedTx(db, fn), db);
  }

  private loadBoardEntry(
    db: DatabaseSync,
    row: { project_id: string; revision: number; token: string; approx_bytes?: number },
  ): BoardEntry {
    const hit = this.cache.get(row.project_id);
    if (hit && hit.token === row.token) return hit;
    const items = loadBoardItems(db, row.project_id);
    const approxBytes = Math.max(1024, row.approx_bytes ?? items.length * 512);
    const entry: CachedBoardEntry = {
      snapshot: { projectId: row.project_id, revision: row.revision, items },
      token: row.token,
      approxBytes,
    };
    this.cache.set(row.project_id, entry);
    return entry;
  }

  async readHistory(
    projectId: string,
    itemId: string,
  ): Promise<{ versions: NoteVersion[]; missing: boolean; missingCount: number; itemRevision: number }> {
    if (!projectId || projectId.length > 512 || !z.string().uuid().safeParse(itemId).success) {
      throw new Error(t("serverStore.invalidNote"));
    }
    await this.queues.get(projectId)?.catch(() => {});
    const db = await this.openDb(false, SINGLE);
    if (!db) throw new Error(t("serverStore.missingNote"));
    return this.runBusyRetry(() => {
      const taskRow = db
        .prepare("SELECT revision, history_keys_json FROM tasks WHERE board_id = ? AND id = ?")
        .get(projectId, itemId) as { revision: number; history_keys_json: string } | undefined;
      if (!taskRow) throw new Error(t("serverStore.missingNote"));
      const allKeys = JSON.parse(taskRow.history_keys_json) as string[];
      const rows = loadHistoryRows(db, projectId, itemId);
      const present = new Set(rows.map(r => r.key));
      const keys = new Set(allKeys.slice(-10));
      const missingCount = allKeys.filter(key => !present.has(key)).length;
      return {
        versions: rows.filter(r => keys.has(r.key)).map(r => r.version).slice(-10),
        missing: missingCount > 0,
        missingCount,
        itemRevision: taskRow.revision,
      };
    }, db);
  }

  /** Lists chronological (newest-first) user-facing summaries for one task from `task_summaries`. */
  async listSummaries(taskId: string, options: ListTaskSummariesOptions = {}): Promise<TaskSummaryEntry[]> {
    const db = await this.openDb(false, SINGLE);
    if (!db) return listTaskSummaries(null, taskId, options);
    return this.runBusyRetry(() => listTaskSummaries(db, taskId, options), db);
  }

  /** Directly looks up one task across all boards via `tasks(id)` PRIMARY KEY using WAL snapshot isolation. */
  async getItem(itemId: string): Promise<{ projectId: string; item: BoardItem } | null> {
    if (!itemId || typeof itemId !== "string") return null;
    const db = await this.openDb(false, SINGLE);
    if (!db) return null;
    return this.runBusyRetry(() => {
      const row = db
        .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE id = ? LIMIT 1`)
        .get(itemId) as TaskRow | undefined;
      if (!row) return null;
      return { projectId: row.board_id, item: taskRowToBoardItem(row) };
    }, db);
  }

  /**
   * Batch-fetches tasks by ID across all boards in a single parameterized SQLite query (`WHERE id IN (...)`)
   * without blocking on unrelated board write queues.
   */
  async getItemsByIds(
    ids: Iterable<string>,
    opts?: { includeDeleted?: boolean },
  ): Promise<Map<string, { item: BoardItem; projectId: string }>> {
    const uniqueIds = [...new Set(Array.from(ids).map(id => (typeof id === "string" ? id.trim() : "")).filter(Boolean))];
    if (uniqueIds.length === 0) return new Map();
    const db = await this.openDb(false, SINGLE);
    if (!db) return new Map();
    const out = new Map<string, { item: BoardItem; projectId: string }>();
    const deletedClause = opts?.includeDeleted ? "" : " AND deleted_at IS NULL";
    const CHUNK_SIZE = 400;
    await this.runBusyRetry(() => {
      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = db
          .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE id IN (${placeholders})${deletedClause}`)
          .all(...chunk) as unknown as TaskRow[];
        for (const row of rows) {
          const item = taskRowToBoardItem(row);
          out.set(item.id, { item, projectId: row.board_id });
        }
      }
    }, db);
    return out;
  }

  /**
   * Resolves tasks by UUID prefix (minimum 8 hex characters, strictly `[0-9a-f-]`) using an indexed
   * `tasks(id)` PRIMARY KEY range scan (`id >= ? AND id < ?`).
   */
  async findItemsByPrefix(
    prefix: string,
    opts?: { includeDeleted?: boolean; limit?: number },
  ): Promise<Array<{ item: BoardItem; projectId: string }>> {
    const trimmed = typeof prefix === "string" ? prefix.trim() : "";
    if (!trimmed || !/^[0-9a-f-]+$/i.test(trimmed)) return [];
    const clean = trimmed.toLowerCase();
    const hexCount = clean.replace(/-/g, "").length;
    if (hexCount < 8) return [];
    const limit =
      typeof opts?.limit === "number" && Number.isFinite(opts.limit)
        ? Math.max(1, Math.min(100, Math.floor(opts.limit)))
        : 10;
    const db = await this.openDb(false, SINGLE);
    if (!db) return [];
    const deletedClause = opts?.includeDeleted ? "" : " AND deleted_at IS NULL";
    const upperBound = asciiPrefixUpperBound(clean);
    return this.runBusyRetry(() => {
      const rows = upperBound !== null
        ? (db
            .prepare(
              `SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE id >= ? AND id < ?${deletedClause} ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(clean, upperBound, limit) as unknown as TaskRow[])
        : (db
            .prepare(
              `SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE lower(id) LIKE ?${deletedClause} ORDER BY updated_at DESC LIMIT ?`,
            )
            .all(`${clean}%`, limit) as unknown as TaskRow[]);
      return rows.map(row => ({ item: taskRowToBoardItem(row), projectId: row.board_id }));
    }, db);
  }

  /** Lightweight existence check for a previously committed idempotency receipt on a board. */
  async hasReceipt(projectId: string, requestId: string): Promise<boolean> {
    if (!projectId || !requestId) return false;
    await this.queues.get(projectId)?.catch(() => {});
    const db = await this.openDb(false, SINGLE);
    if (!db) return false;
    return this.runBusyRetry(() => {
      const row = db
        .prepare("SELECT 1 AS hit FROM idempotency_receipts WHERE scope = ? AND request_id = ? LIMIT 1")
        .get(boardReceiptScope(projectId), requestId) as { hit: number } | undefined;
      return Boolean(row);
    }, db);
  }

  /**
   * Collects active descendants of `itemId` across all boards via bounded SQLite BFS on `idx_tasks_parent`.
   */
  async getDescendants(itemId: string, maxNodes = 500): Promise<BoardItem[]> {
    const rootId = typeof itemId === "string" ? itemId.trim() : "";
    const limit = Number.isFinite(maxNodes) ? Math.max(0, Math.floor(maxNodes)) : 500;
    if (!rootId || limit === 0) return [];
    const db = await this.openDb(false, SINGLE);
    if (!db) return [];
    return this.runBusyRetry(() => {
      const visited = new Set<string>([rootId]);
      const descendants: BoardItem[] = [];
      let frontier: string[] = [rootId];
      const CHUNK_SIZE = 400;
      let depthGuard = 0;

      while (frontier.length > 0 && descendants.length < limit && depthGuard < 64) {
        depthGuard += 1;
        const nextFrontier: string[] = [];
        for (let i = 0; i < frontier.length && descendants.length < limit; i += CHUNK_SIZE) {
          const chunk = frontier.slice(i, i + CHUNK_SIZE);
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = db
            .prepare(
              `SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE deleted_at IS NULL AND parent_id IN (${placeholders}) ORDER BY position ASC`,
            )
            .all(...chunk) as unknown as TaskRow[];
          for (const row of rows) {
            if (descendants.length >= limit) break;
            if (row.deleted_at !== null || visited.has(row.id)) continue;
            visited.add(row.id);
            const item = taskRowToBoardItem(row);
            descendants.push(item);
            nextFrontier.push(item.id);
          }
        }
        frontier = nextFrontier;
      }
      return descendants;
    }, db);
  }

  /**
   * Reads board headers (`revision`, `token`, `approxBytes`) across all boards in one SQL query.
   */
  async readBoardHeaders(): Promise<Map<string, BoardHeader>> {
    const db = await this.openDb(false, OVERVIEW);
    if (!db) {
      this.cache.clear();
      return new Map();
    }
    const rows = await this.runBusyRetry(
      () =>
        db
          .prepare("SELECT project_id, revision, token, approx_bytes FROM boards ORDER BY approx_bytes ASC, project_id ASC")
          .all() as Array<{ project_id: string; revision: number; token: string; approx_bytes: number }>,
      db,
    );
    const out = new Map<string, BoardHeader>();
    for (const row of rows) {
      out.set(row.project_id, {
        revision: row.revision,
        token: row.token,
        approxBytes: row.approx_bytes,
      });
    }
    return out;
  }

  /**
   * Header-only overview query applying `maxFileBytes` / `maxTotalBytes` budgeting with zero task hydration.
   * Used by `DashboardService` Phase 1 to answer `unchanged: true` in <0.2ms and fetch only changed boards in Phase 2.
   */
  async readBoardOverviewHeaders(): Promise<{
    eligible: BoardOverviewHeader[];
    unavailable: SkippedBoard[];
  }> {
    const db = await this.openDb(false, OVERVIEW);
    if (!db) {
      this.cache.clear();
      return { eligible: [], unavailable: [] };
    }
    const pendingWrites = [...this.queues.values()];
    if (pendingWrites.length > 0) {
      await Promise.all(pendingWrites.map(p => p.catch(() => {})));
    }
    const rows = await this.runBusyRetry(
      () =>
        db
          .prepare("SELECT project_id, revision, token, approx_bytes FROM boards ORDER BY approx_bytes ASC, project_id ASC")
          .all() as Array<{ project_id: string; revision: number; token: string; approx_bytes: number }>,
      db,
    );
    const presentIds = new Set(rows.map(r => r.project_id));
    for (const id of [...this.cache.keys()]) {
      if (!presentIds.has(id)) this.cache.delete(id);
    }
    const eligible: BoardOverviewHeader[] = [];
    const unavailable: SkippedBoard[] = [];
    let total = 0;
    for (const row of rows) {
      const file = this.boardFile(row.project_id);
      if (row.approx_bytes > this.options.maxFileBytes) {
        unavailable.push({ file, projectId: row.project_id, bytes: row.approx_bytes, reason: "file" });
      } else if (total + row.approx_bytes > this.options.maxTotalBytes) {
        unavailable.push({ file, projectId: row.project_id, bytes: row.approx_bytes, reason: "total" });
      } else {
        total += row.approx_bytes;
        eligible.push({
          projectId: row.project_id,
          revision: row.revision,
          token: row.token,
          approxBytes: row.approx_bytes,
        });
      }
    }
    return {
      eligible: eligible.sort((a, b) => a.projectId.localeCompare(b.projectId)),
      unavailable: unavailable.sort((a, b) => a.file.localeCompare(b.file)),
    };
  }

  /**
   * Loads only the requested project boards in a single outer `runBusyRetry`, reusing LRU-cached snapshots when tokens match.
   */
  async readBoardEntries(projectIds: readonly string[]): Promise<BoardEntry[]> {
    const unique = [...new Set(projectIds.filter(Boolean))];
    if (unique.length === 0) return [];
    const pending: Promise<unknown>[] = [];
    for (const projectId of unique) {
      const q = this.queues.get(projectId);
      if (q) pending.push(q.catch(() => {}));
    }
    if (pending.length > 0) await Promise.all(pending);
    const db = await this.openDb(false, OVERVIEW);
    if (!db) return [];
    return this.runBusyRetry(() => {
      const entries: BoardEntry[] = [];
      const CHUNK_SIZE = 400;
      for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
        const chunk = unique.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `SELECT project_id, revision, token, approx_bytes FROM boards WHERE project_id IN (${placeholders})`,
          )
          .all(...chunk) as Array<{ project_id: string; revision: number; token: string; approx_bytes: number }>;
        for (const row of rows) {
          if (row.approx_bytes > this.options.maxFileBytes) continue;
          entries.push(this.loadBoardEntry(db, row));
        }
      }
      return entries.sort((a, b) => a.snapshot.projectId.localeCompare(b.snapshot.projectId));
    }, db);
  }

  async read(projectId: string): Promise<BoardSnapshot> {
    if (!projectId || projectId.length > 512) throw new Error(t("serverStore.invalidProject"));
    await this.queues.get(projectId)?.catch(() => {});
    const db = await this.openDb(false, SINGLE);
    if (!db) return { projectId, revision: 0, items: [] };
    return this.runBusyRetry(() => {
      const row = db
        .prepare("SELECT project_id, revision, token, approx_bytes FROM boards WHERE project_id = ?")
        .get(projectId) as { project_id: string; revision: number; token: string; approx_bytes: number } | undefined;
      if (!row) {
        this.cache.delete(projectId);
        return { projectId, revision: 0, items: [] };
      }
      if (row.approx_bytes > this.options.maxFileBytes) throw new BoardTooLarge(SINGLE.tooLarge, row.approx_bytes);
      return this.loadBoardEntry(db, row).snapshot;
    }, db);
  }

  /** Every board within the size limits; `readEntries()` also reports the ones left out. */
  async readAll(): Promise<BoardSnapshot[]> {
    return (await this.readEntries()).entries.map(entry => entry.snapshot);
  }

  /**
   * All boards with content tokens, sorted by project ID. Smallest boards fill the overview budget first;
   * boards past `maxFileBytes` or `maxTotalBytes` are reported in `unavailable` instead of failing the overview.
   */
  async readEntries(): Promise<BoardEntries> {
    const db = await this.openDb(false, OVERVIEW);
    if (!db) {
      this.cache.clear();
      return { entries: [], unavailable: [] };
    }

    const pendingWrites = [...this.queues.values()];
    if (pendingWrites.length > 0) {
      await Promise.all(pendingWrites.map(p => p.catch(() => {})));
    }

    const { entries, dbUnavailable } = await this.runBusyRetry(() => {
      const rows = db
        .prepare("SELECT project_id, revision, token, approx_bytes FROM boards ORDER BY approx_bytes ASC, project_id ASC")
        .all() as Array<{ project_id: string; revision: number; token: string; approx_bytes: number }>;
      const presentIds = new Set(rows.map(r => r.project_id));
      for (const id of [...this.cache.keys()]) {
        if (!presentIds.has(id)) this.cache.delete(id);
      }
      const loaded: BoardEntry[] = [];
      const skipped: SkippedBoard[] = [];
      let total = 0;
      for (const row of rows) {
        const file = this.boardFile(row.project_id);
        if (row.approx_bytes > this.options.maxFileBytes) {
          skipped.push({ file, projectId: row.project_id, bytes: row.approx_bytes, reason: "file" });
        } else if (total + row.approx_bytes > this.options.maxTotalBytes) {
          skipped.push({ file, projectId: row.project_id, bytes: row.approx_bytes, reason: "total" });
        } else {
          total += row.approx_bytes;
          loaded.push(this.loadBoardEntry(db, row));
        }
      }
      return { entries: loaded, dbUnavailable: skipped };
    }, db);

    return {
      entries: entries.sort((a, b) => a.snapshot.projectId.localeCompare(b.snapshot.projectId)),
      unavailable: dbUnavailable.sort((a, b) => a.file.localeCompare(b.file)),
    };
  }

  async write(
    raw: WriteBoardInput,
    options?: BoardWriteOptions,
  ): Promise<{ board: BoardSnapshot; itemId: string; replayed: boolean; item?: BoardItem | null }> {
    const input = writeBoardInputSchema.parse(raw);
    const next = enqueueUnifiedDbWrite(this.dbPath, () => this.apply(input, options));
    this.queues.set(input.projectId, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(input.projectId) === next) this.queues.delete(input.projectId);
    }
  }

  private async apply(
    input: WriteBoardInput,
    options?: BoardWriteOptions,
  ): Promise<{ board: BoardSnapshot; itemId: string; replayed: boolean; item?: BoardItem | null }> {
    const db = (await this.openDb(true, SINGLE))!;
    const hash = createHash("sha256").update(JSON.stringify(input.operation)).digest("hex");
    const { expectedRevision: _revision, ...intent } = input.operation as WriteBoardInput["operation"] & {
      expectedRevision?: number;
    };
    const stableHash = createHash("sha256").update(JSON.stringify(intent)).digest("hex");

    const result = await this.withTx(db, () => {
      const opResult = applyBoardOperation({
        db,
        input,
        hash,
        stableHash,
        maxFileBytes: this.options.maxFileBytes,
        options,
      });
      if (!opResult.replayed && options?.inTx) {
        options.inTx(db, { itemId: opResult.itemId, replayed: opResult.replayed });
      }
      return opResult;
    });

    for (const otherProjectId of result.touchedOtherProjects) {
      this.cache.delete(otherProjectId);
    }

    const cached = this.cache.get(input.projectId);
    let fullSnapshot: BoardSnapshot | null = null;
    if (result.replayed) {
      if (cached && cached.token === result.token) {
        fullSnapshot = cached.snapshot;
      }
    } else if (result.previousToken === null) {
      const items = result.mutatedItem ? [result.mutatedItem] : [];
      fullSnapshot = { projectId: input.projectId, revision: result.revision, items };
      this.cache.set(input.projectId, {
        snapshot: fullSnapshot,
        token: result.token,
        approxBytes: Math.max(1024, result.approxBytes),
      });
    } else if (cached && cached.token === result.previousToken) {
      const nextItems = patchCachedBoardItems(cached.snapshot.items, result);
      fullSnapshot = { projectId: input.projectId, revision: result.revision, items: nextItems };
      this.cache.set(input.projectId, {
        snapshot: fullSnapshot,
        token: result.token,
        approxBytes: Math.max(1024, result.approxBytes),
      });
    } else {
      this.cache.delete(input.projectId);
    }

    if (options?.compact) {
      const compactBoard: BoardSnapshot = {
        projectId: input.projectId,
        revision: result.revision,
        items: result.mutatedItem ? [result.mutatedItem] : [],
      };
      return {
        board: compactBoard,
        itemId: result.itemId,
        replayed: result.replayed,
        item: result.mutatedItem,
      };
    }

    if (!fullSnapshot) {
      const loaded = await this.runBusyRetry(
        () =>
          this.loadBoardEntry(db, {
            project_id: input.projectId,
            revision: result.revision,
            token: result.token,
            approx_bytes: result.approxBytes,
          }),
        db,
      );
      fullSnapshot = loaded.snapshot;
    }

    return {
      board: fullSnapshot,
      itemId: result.itemId,
      replayed: result.replayed,
      item: result.mutatedItem,
    };
  }

  /**
   * Returns eligible project IDs within overview byte budgets plus whether any non-inbox board has active tasks.
   */
  async prepareSearchScope(
    inboxProjectId: string,
    promptsOnly: boolean,
  ): Promise<{
    eligibleProjectIds: string[];
    unavailableCount: number;
    hasNonInboxCandidates: boolean;
  }> {
    const db = await this.openDb(false, OVERVIEW);
    if (!db) return { eligibleProjectIds: [], unavailableCount: 0, hasNonInboxCandidates: false };

    return this.runBusyRetry(
      () =>
        querySearchScope(db, {
          inboxProjectId,
          promptsOnly,
          initialUnavailableCount: 0,
          maxFileBytes: this.options.maxFileBytes,
          maxTotalBytes: this.options.maxTotalBytes,
        }),
      db,
    );
  }

  /**
   * Full-text search backed by SQLite FTS5 (`tasks_fts` with `trigram` + `bm25`). Queries >= 3 characters
   * use the FTS5 trigram index directly; shorter 1–2 character terms use indexed SQL substring matching.
   */
  async searchItems(options: {
    query: string;
    eligibleProjectIds: readonly string[];
    promptsOnly: boolean;
    projectNames: ReadonlyMap<string, string>;
    fallbackProjectName: string;
  }): Promise<{ matches: Array<{ item: BoardItem; rank: number }>; allActive: BoardItem[] | null }> {
    if (options.eligibleProjectIds.length === 0) return { matches: [], allActive: [] };
    const db = await this.openDb(false, OVERVIEW);
    if (!db) return { matches: [], allActive: [] };
    return this.runBusyRetry(() => querySearchItems(db, options), db);
  }
}
