import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import { linkEdgeId, parseDesignRef } from "../shared/links";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { ENTITIES_FTS_DDL, SAVED_VIEWS_DDL, SCHEMA_V2_SQL, SQLITE_SCHEMA_VERSION, TASK_SUMMARIES_DDL } from "./db/schema-v2";
import { DB_FILENAME, PLUGIN_ID, defaultStorageRoot, pluginDataRoot } from "./store/schema";

/** Single unified SQLite WAL v2 database shared across every store (`boards.sqlite`). */
export const UNIFIED_DB_FILENAME = DB_FILENAME;
export const UNIFIED_BUSY_TIMEOUT_MS = 5000;
/** Caps SQLite WAL file growth at 16 MiB after checkpoints to avoid unbounded disk bloat. */
export const UNIFIED_JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;
const INODE_CHECK_INTERVAL_MS = 1500;

export interface OpenUnifiedDbOptions {
  /** Opens SQLite in strict read-only mode without schema DDL, migrations, or polluting the write pool. */
  readOnly?: boolean;
}

/** Applies performance-tuned SQLite PRAGMAs (32 MiB page cache, memory temp store, best-effort 128 MiB mmap). */
export function applySqlitePerfPragmas(db: DatabaseSync): void {
  db.exec("PRAGMA cache_size = -32768;");
  db.exec("PRAGMA temp_store = MEMORY;");
  try {
    db.exec("PRAGMA mmap_size = 134217728;");
  } catch {
    /* ignore platforms or filesystems that reject mmap */
  }
}

export interface UnifiedDbEntry {
  db: DatabaseSync;
  dbPath: string;
  ino: bigint;
  lastInodeCheckAt: number;
  holders: number;
  pinnedByUnified: boolean;
  perfPragmasApplied: boolean;
  schemaReady: boolean;
}

const MAX_OPEN_UNIFIED_DBS = 128;

/** Active shared SQLite handles keyed by resolved `boards.sqlite` path. */
const sharedDbs = new Map<string, UnifiedDbEntry>();
/** Reverse lookup so `releaseUnifiedDb(db)` always releases the exact entry even after inode rotation. */
const entryByDb = new WeakMap<DatabaseSync, UnifiedDbEntry>();
/** Global per-DB-file serial write queue (`concurrency: 1`) preventing in-process write contention. */
const dbWriteQueues = new Map<string, PQueue>();

function maybeCloseEntry(entry: UnifiedDbEntry): void {
  if (entry.holders > 0 || entry.pinnedByUnified) return;
  if (sharedDbs.get(entry.dbPath) === entry) {
    sharedDbs.delete(entry.dbPath);
  }
  try {
    entry.db.close();
  } catch {
    /* already closed */
  }
}

const dbCache = new LRUCache<string, UnifiedDbEntry>({
  max: MAX_OPEN_UNIFIED_DBS,
  dispose: entry => {
    entry.pinnedByUnified = false;
    maybeCloseEntry(entry);
  },
});

const txDepthByDb = new WeakMap<DatabaseSync, number>();
const afterCommitByDb = new WeakMap<DatabaseSync, Array<() => void>>();

/** Serializes async write operations targeting the same `boards.sqlite` file across all stores in this process. */
export function enqueueUnifiedDbWrite<T>(dbPath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(dbPath);
  let queue = dbWriteQueues.get(key);
  if (!queue) {
    queue = new PQueue({ concurrency: 1 });
    dbWriteQueues.set(key, queue);
  }
  return queue.add(fn).finally(() => {
    if (queue!.size === 0 && queue!.pending === 0 && dbWriteQueues.get(key) === queue) {
      dbWriteQueues.delete(key);
    }
  });
}

/** Waits for any queued writes on `dbPath` to settle. */
export function waitUnifiedDbWriteIdle(dbPath: string): Promise<void> {
  const queue = dbWriteQueues.get(path.resolve(dbPath));
  return queue ? queue.onIdle() : Promise.resolve();
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function statInodeSync(filePath: string): bigint | null {
  try {
    return statSync(filePath, { bigint: true }).ino;
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

function isDirectorySync(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolves the single unified SQLite WAL v2 database path (`boards.sqlite`):
 * - When `rootDir` is omitted, maps to `<defaultStorageRoot(env)>/boards.sqlite`.
 * - When `rootDir` ends with `boards`, maps directly to `<rootDir>/boards.sqlite`.
 * - When `rootDir` equals `pluginDataRoot(env)`, ends with `PLUGIN_ID`, or already contains a
 *   `boards/` layout (without an existing `<rootDir>/boards.sqlite`), maps to `<rootDir>/boards/boards.sqlite`.
 * - Otherwise maps directly to `<rootDir>/boards.sqlite`.
 */
export function unifiedDbPath(
  rootDir?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const defaultDataRoot = path.resolve(pluginDataRoot(env));
  if (rootDir === undefined) {
    return path.join(path.resolve(defaultStorageRoot(env)), UNIFIED_DB_FILENAME);
  }
  const resolvedRoot = path.resolve(rootDir);
  if (path.basename(resolvedRoot) === "boards") {
    return path.join(resolvedRoot, UNIFIED_DB_FILENAME);
  }
  if (resolvedRoot === defaultDataRoot || path.basename(resolvedRoot) === PLUGIN_ID) {
    return path.join(resolvedRoot, "boards", UNIFIED_DB_FILENAME);
  }
  const directDb = path.join(resolvedRoot, UNIFIED_DB_FILENAME);
  const nestedBoardsDir = path.join(resolvedRoot, "boards");
  const nestedDb = path.join(nestedBoardsDir, UNIFIED_DB_FILENAME);
  if (!existsSync(directDb) && (existsSync(nestedDb) || isDirectorySync(nestedBoardsDir))) {
    return nestedDb;
  }
  return directDb;
}

/** Initializes the pure normalized v2 SQLite schema, refusing unmigrated v1 databases cleanly. */
export function initSchemaV2(entry: UnifiedDbEntry): void {
  const { db } = entry;
  if (!isInUnifiedTx(db)) {
    db.exec(`PRAGMA busy_timeout = ${UNIFIED_BUSY_TIMEOUT_MS};`);
  }
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`PRAGMA journal_size_limit = ${UNIFIED_JOURNAL_SIZE_LIMIT_BYTES};`);
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  if (!entry.perfPragmasApplied && !isInUnifiedTx(db)) {
    applySqlitePerfPragmas(db);
    entry.perfPragmasApplied = true;
  }

  const verRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const userVersion = Number(verRow?.user_version ?? 0);
  if (userVersion < SQLITE_SCHEMA_VERSION) {
    const legacyTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('items', 'state_documents') LIMIT 1")
      .get() as { name?: string } | undefined;
    if (legacyTable?.name) {
      throw new Error(
        `SQLite database ${entry.dbPath} uses legacy v1 schema (found table "${legacyTable.name}"). Run scripts/migrate-v1-to-v2.ts before opening.`,
      );
    }
    db.exec(SCHEMA_V2_SQL);
    const nowIso = new Date().toISOString();
    db.prepare(
      `INSERT INTO schema_meta (key, value, updated_at)
       VALUES ('schema_version', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(SQLITE_SCHEMA_VERSION), nowIso);
    db.exec(`PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};`);
  } else {
    // Idempotently ensure additive v2/v1.0 tables (`task_summaries`, `entity_index_meta`, `entities_fts`, `saved_views`) exist on initialized DBs.
    db.exec(TASK_SUMMARIES_DDL);
    db.exec(ENTITIES_FTS_DDL);
    db.exec(SAVED_VIEWS_DDL);
  }
  migrateDesignRecordsSchema(db);
  entry.schemaReady = true;
}

const RETIRED_DESIGN_RECORD_COLUMNS = new Set(["pool_id", "note_id", "workflow_state"]);

function inspectDesignRecordsSchema(db: DatabaseSync): {
  hasPoolCol: boolean;
  hasNoteCol: boolean;
  hasRetiredColumns: boolean;
  hasRetiredIndex: boolean;
} {
  const cols = new Set(
    (db.prepare("PRAGMA table_info(design_records)").all() as Array<{ name: string }>).map(row => row.name),
  );
  const hasRetiredColumns = [...RETIRED_DESIGN_RECORD_COLUMNS].some(col => cols.has(col));
  const hasRetiredIndex = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_design_records_pool' LIMIT 1")
      .get(),
  );
  return {
    hasPoolCol: cols.has("pool_id"),
    hasNoteCol: cols.has("note_id"),
    hasRetiredColumns,
    hasRetiredIndex,
  };
}

/**
 * Idempotently removes retired columns (`pool_id`, `note_id`, `workflow_state`) and index
 * (`idx_design_records_pool`) from `design_records`. Backfills any remaining non-null legacy
 * `pool_id` / `note_id` links into canonical `entity_links` BEFORE rebuilding the table.
 * Re-checks schema inside a single atomic write transaction to eliminate multi-process TOCTOU races.
 */
function migrateDesignRecordsSchema(db: DatabaseSync): void {
  const initial = inspectDesignRecordsSchema(db);
  if (!initial.hasRetiredColumns && !initial.hasRetiredIndex) return;

  withUnifiedTx(db, () => {
    const current = inspectDesignRecordsSchema(db);
    if (!current.hasRetiredColumns && !current.hasRetiredIndex) return;

    if (current.hasPoolCol || current.hasNoteCol) {
      migrateLegacyDesignRecordLinksUnlocked(db, current.hasPoolCol, current.hasNoteCol);
    }

    db.exec("DROP INDEX IF EXISTS idx_design_records_pool;");
    if (current.hasRetiredColumns) {
      db.exec(`
        DROP TABLE IF EXISTS design_records_v2_clean;
        CREATE TABLE design_records_v2_clean (
          id TEXT PRIMARY KEY,
          design_key TEXT NOT NULL,
          slug TEXT,
          archived INTEGER,
          dismissed_needs_you_at TEXT,
          updated_at TEXT NOT NULL
        );
        INSERT INTO design_records_v2_clean (id, design_key, slug, archived, dismissed_needs_you_at, updated_at)
        SELECT id, design_key, slug, archived, dismissed_needs_you_at, updated_at FROM design_records;
        DROP TABLE design_records;
        ALTER TABLE design_records_v2_clean RENAME TO design_records;
        CREATE INDEX IF NOT EXISTS idx_design_records_key ON design_records(design_key);
      `);
    }
  });
}

/**
 * One-shot idempotent SSOT cutover: backfills any remaining non-null `design_records.{pool_id, note_id}`
 * into canonical `entity_links` (`design_project` / `design_task`) when the target project/task exists
 * and no matching edge is present yet. Must be called inside the caller's write transaction.
 */
function migrateLegacyDesignRecordLinksUnlocked(db: DatabaseSync, hasPoolCol: boolean, hasNoteCol: boolean): void {
  const poolExpr = hasPoolCol ? "pool_id" : "NULL AS pool_id";
  const noteExpr = hasNoteCol ? "note_id" : "NULL AS note_id";
  const whereClauses: string[] = [];
  if (hasPoolCol) whereClauses.push("pool_id IS NOT NULL");
  if (hasNoteCol) whereClauses.push("note_id IS NOT NULL");
  if (whereClauses.length === 0) return;
  const whereSql = whereClauses.join(" OR ");
  const rows = db
    .prepare(`SELECT id, design_key, slug, ${poolExpr}, ${noteExpr}, updated_at FROM design_records WHERE ${whereSql}`)
    .all() as Array<{
      id: string;
      design_key: string;
      slug: string | null;
      pool_id: string | null;
      note_id: string | null;
      updated_at: string;
    }>;
  if (rows.length === 0) return;

  const nowIso = new Date().toISOString();
  const hasProject = db.prepare("SELECT 1 FROM projects WHERE id = ? LIMIT 1");
  const hasTask = db.prepare("SELECT 1 FROM tasks WHERE id = ? LIMIT 1");
  const hasDesignProject = db.prepare(
    "SELECT 1 FROM entity_links WHERE relation = 'design_project' AND from_id = ? LIMIT 1",
  );
  const hasDesignTask = db.prepare(
    "SELECT 1 FROM entity_links WHERE relation = 'design_task' AND from_id = ? AND to_id = ? LIMIT 1",
  );
  const insertLink = db.prepare(
    `INSERT OR IGNORE INTO entity_links
       (id, relation, from_type, from_id, to_type, to_id, role, agent_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  );

  let insertedLinks = 0;
  for (const row of rows) {
    const parsed = parseDesignRef(row.id);
    if (!parsed) continue;
    const designId = `${parsed.key}/${parsed.slug}`;
    const ts = typeof row.updated_at === "string" && row.updated_at ? row.updated_at : nowIso;

    const rawPoolId = typeof row.pool_id === "string" ? row.pool_id.trim() : "";
    if (rawPoolId && rawPoolId !== INBOX_PROJECT_ID && !hasDesignProject.get(designId) && hasProject.get(rawPoolId)) {
      const res = insertLink.run(
        linkEdgeId("design_project", designId, rawPoolId),
        "design_project",
        "design",
        designId,
        "project",
        rawPoolId,
        null,
        ts,
        ts,
      );
      if (Number(res.changes) > 0) insertedLinks += 1;
    }

    const rawNoteId = typeof row.note_id === "string" ? row.note_id.trim() : "";
    if (rawNoteId && !hasDesignTask.get(designId, rawNoteId) && hasTask.get(rawNoteId)) {
      const res = insertLink.run(
        linkEdgeId("design_task", designId, rawNoteId),
        "design_task",
        "design",
        designId,
        "task",
        rawNoteId,
        "primary",
        ts,
        ts,
      );
      if (Number(res.changes) > 0) insertedLinks += 1;
    }
  }

  if (insertedLinks > 0) {
    bumpMetaRevision(db, "links_revision", nowIso);
  }
}

/**
 * Acquires a ref-counted handle to the shared `DatabaseSync` instance for `dbPath`.
 * Shares the exact same underlying SQLite connection with `openUnifiedDb` so same-process writes can never
 * self-lock across dual connections.
 */
export function acquireUnifiedDb(
  dbPath: string,
  options: { timeout?: number } = {},
): UnifiedDbEntry {
  const resolved = path.resolve(dbPath);
  const currentIno = statInodeSync(resolved);
  const existing = sharedDbs.get(resolved);
  if (existing) {
    if (currentIno !== null && currentIno === existing.ino) {
      existing.lastInodeCheckAt = Date.now();
      existing.holders += 1;
      if (!existing.schemaReady) initSchemaV2(existing);
      return existing;
    }
    sharedDbs.delete(resolved);
    if (dbCache.get(resolved) === existing) {
      dbCache.delete(resolved);
    }
  }

  mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(resolved, { timeout: options.timeout ?? 0 });
  const ino = statInodeSync(resolved) ?? currentIno ?? 0n;
  const entry: UnifiedDbEntry = {
    db,
    dbPath: resolved,
    ino,
    lastInodeCheckAt: Date.now(),
    holders: 1,
    pinnedByUnified: false,
    perfPragmasApplied: false,
    schemaReady: false,
  };
  try {
    initSchemaV2(entry);
  } catch (error) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw error;
  }
  entry.ino = statInodeSync(resolved) ?? entry.ino;
  sharedDbs.set(resolved, entry);
  entryByDb.set(db, entry);
  return entry;
}

/** Releases one `acquireUnifiedDb` reference; closes the underlying SQLite handle once unreferenced and unpinned. */
export function releaseUnifiedDb(db: DatabaseSync | null | undefined): void {
  if (!db) return;
  const entry = entryByDb.get(db);
  if (!entry) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    return;
  }
  entry.holders = Math.max(0, entry.holders - 1);
  maybeCloseEntry(entry);
}

/**
 * Opens (or returns the cached singleton for) the single unified SQLite WAL v2 database (`boards.sqlite`).
 * When `options.readOnly` is true, returns an isolated read-only handle that skips DDL/migrations and
 * never touches the shared read-write connection pool (the caller is responsible for closing it).
 */
export function openUnifiedDb(
  rootDir?: string,
  env: Record<string, string | undefined> = process.env,
  options?: OpenUnifiedDbOptions,
): DatabaseSync {
  const dbPath = unifiedDbPath(rootDir, env);
  if (options?.readOnly) {
    if (!existsSync(dbPath)) {
      const error = new Error(`SQLite database does not exist: ${dbPath}`) as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    const roDb = new DatabaseSync(dbPath, { readOnly: true, timeout: UNIFIED_BUSY_TIMEOUT_MS });
    try {
      roDb.exec(`PRAGMA busy_timeout = ${UNIFIED_BUSY_TIMEOUT_MS};`);
      roDb.exec("PRAGMA query_only = ON;");
    } catch (error) {
      try {
        roDb.close();
      } catch {
        /* ignore */
      }
      throw error;
    }
    return roDb;
  }
  const dbDir = path.dirname(dbPath);
  const existing = sharedDbs.get(dbPath);
  if (existing) {
    const now = Date.now();
    const withinInodeWindow =
      now >= existing.lastInodeCheckAt && now - existing.lastInodeCheckAt < INODE_CHECK_INTERVAL_MS;
    let inodeMatches = withinInodeWindow;
    if (!withinInodeWindow) {
      const currentIno = statInodeSync(dbPath);
      inodeMatches = currentIno !== null && currentIno === existing.ino;
      if (inodeMatches) existing.lastInodeCheckAt = now;
    }
    if (inodeMatches) {
      if (!existing.schemaReady) {
        initSchemaV2(existing);
      }
      existing.pinnedByUnified = true;
      if (dbCache.get(dbPath) !== existing) {
        dbCache.set(dbPath, existing);
      }
      return existing.db;
    }
    sharedDbs.delete(dbPath);
    if (dbCache.get(dbPath) === existing) {
      dbCache.delete(dbPath);
    }
  }

  mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath, { timeout: UNIFIED_BUSY_TIMEOUT_MS });
  try {
    chmodSync(dbPath, 0o600);
  } catch {
    /* best-effort restrictive mode */
  }

  const ino = statInodeSync(dbPath) ?? 0n;
  const entry: UnifiedDbEntry = {
    db,
    dbPath,
    ino,
    lastInodeCheckAt: Date.now(),
    holders: 0,
    pinnedByUnified: true,
    perfPragmasApplied: false,
    schemaReady: false,
  };

  try {
    initSchemaV2(entry);
  } catch (error) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw error;
  }

  entry.ino = statInodeSync(dbPath) ?? entry.ino;
  sharedDbs.set(dbPath, entry);
  entryByDb.set(db, entry);
  dbCache.set(dbPath, entry);
  return db;
}

/** Unpins one cached unified database handle by `rootDir` (or all when omitted). */
export function closeUnifiedDb(
  rootDir?: string,
  env: Record<string, string | undefined> = process.env,
): void {
  if (rootDir === undefined) {
    dbCache.clear();
    return;
  }
  dbCache.delete(unifiedDbPath(rootDir, env));
}

/** Returns true while `db` is inside an active `withUnifiedTx` transaction on this handle. */
export function isInUnifiedTx(db: DatabaseSync): boolean {
  return (txDepthByDb.get(db) ?? 0) > 0;
}

/**
 * Registers an in-memory callback (such as `stateBus.emit`) to run strictly AFTER the outermost
 * `withUnifiedTx` commits. Discarded automatically on rollback; runs immediately if not inside a tx.
 */
export function registerAfterCommit(db: DatabaseSync, fn: () => void): void {
  if (!isInUnifiedTx(db)) {
    fn();
    return;
  }
  let list = afterCommitByDb.get(db);
  if (!list) {
    list = [];
    afterCommitByDb.set(db, list);
  }
  list.push(fn);
}

/**
 * Runs `fn` inside an immediate SQLite write transaction (re-entrant via SAVEPOINT so callers can
 * atomically combine state mutations, `domain_events`, and Transactional Outbox writes).
 */
export function withUnifiedTx<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthByDb.get(db) ?? 0;
  if (depth === 0) {
    db.exec("BEGIN IMMEDIATE");
    txDepthByDb.set(db, 1);
    afterCommitByDb.set(db, []);
    let committed = false;
    let result!: T;
    try {
      result = fn();
      db.exec("COMMIT");
      committed = true;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      afterCommitByDb.delete(db);
      throw error;
    } finally {
      txDepthByDb.delete(db);
    }
    if (committed) {
      const callbacks = afterCommitByDb.get(db) ?? [];
      afterCommitByDb.delete(db);
      for (const cb of callbacks) {
        try {
          cb();
        } catch {
          /* post-commit listeners must never fail an already-committed transaction */
        }
      }
    }
    return result;
  }

  const savepoint = `sp_unified_${depth}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  txDepthByDb.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      /* savepoint already cleared */
    }
    throw error;
  } finally {
    txDepthByDb.set(db, depth);
  }
}

// ---- Scalar `schema_meta` KV helpers ----------------------------------------

export function getMeta(db: DatabaseSync, key: string): string | null {
  const row = db
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function getMetaWithUpdatedAt(db: DatabaseSync, key: string): { value: string; updatedAt: string } | null {
  const row = db
    .prepare("SELECT value, updated_at FROM schema_meta WHERE key = ?")
    .get(key) as { value: string; updated_at: string } | undefined;
  return row ? { value: row.value, updatedAt: row.updated_at } : null;
}

export function getMetaJson<T>(db: DatabaseSync, key: string): T | null {
  const raw = getMeta(db, key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function setMeta(db: DatabaseSync, key: string, value: string, updatedAt = new Date().toISOString()): void {
  db.prepare(
    `INSERT INTO schema_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, updatedAt);
}

export function setMetaJson(db: DatabaseSync, key: string, value: unknown, updatedAt = new Date().toISOString()): void {
  setMeta(db, key, JSON.stringify(value), updatedAt);
}

export function deleteMeta(db: DatabaseSync, key: string): void {
  db.prepare("DELETE FROM schema_meta WHERE key = ?").run(key);
}

export function getMetaInt(db: DatabaseSync, key: string, fallback = 0): number {
  const raw = getMeta(db, key);
  if (raw === null) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function bumpMetaRevision(db: DatabaseSync, key: string, updatedAt = new Date().toISOString()): number {
  const next = getMetaInt(db, key, 0) + 1;
  setMeta(db, key, String(next), updatedAt);
  return next;
}

// ---- Immutable `domain_events` Spine ----------------------------------------

export interface DomainEventInput {
  eventType: string;
  aggregateType: "task" | "project" | "design" | "workspace" | "execution_run" | "link" | "prompt" | "export";
  aggregateId: string;
  actor: "user" | "agent" | "reconciler" | "system";
  payload?: unknown;
  createdAt?: string;
}

export interface DomainEventRow {
  seq: number;
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  actor: string;
  payload: unknown;
  createdAt: string;
}

/** Maximum rows retained in `domain_events` to prevent unbounded SQLite growth. */
export const MAX_DOMAIN_EVENTS = 2000;

/** Appends an immutable domain event inside the caller's active transaction (or its own single statement). */
export function recordDomainEvent(db: DatabaseSync, input: DomainEventInput): string {
  const id = randomUUID();
  const createdAt = input.createdAt ?? new Date().toISOString();
  const res = db.prepare(
    `INSERT INTO domain_events (id, event_type, aggregate_type, aggregate_id, actor, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.eventType,
    input.aggregateType,
    input.aggregateId,
    input.actor,
    JSON.stringify(input.payload ?? {}),
    createdAt,
  );
  const lastSeq = Number(res.lastInsertRowid);
  if (Number.isFinite(lastSeq) && lastSeq > MAX_DOMAIN_EVENTS) {
    db.prepare(
      `DELETE FROM domain_events
       WHERE seq <= (
         SELECT seq FROM domain_events ORDER BY seq DESC LIMIT 1 OFFSET ?
       )`,
    ).run(MAX_DOMAIN_EVENTS);
  }
  return id;
}

export function listDomainEvents(
  db: DatabaseSync,
  filter: { aggregateType?: string; aggregateId?: string; eventType?: string; limit?: number } = {},
): DomainEventRow[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.aggregateType) {
    clauses.push("aggregate_type = ?");
    params.push(filter.aggregateType);
  }
  if (filter.aggregateId) {
    clauses.push("aggregate_id = ?");
    params.push(filter.aggregateId);
  }
  if (filter.eventType) {
    clauses.push("event_type = ?");
    params.push(filter.eventType);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
  params.push(limit);
  const rows = db
    .prepare(`SELECT seq, id, event_type, aggregate_type, aggregate_id, actor, payload_json, created_at FROM domain_events ${where} ORDER BY seq DESC LIMIT ?`)
    .all(...params) as Array<{
      seq: number;
      id: string;
      event_type: string;
      aggregate_type: string;
      aggregate_id: string;
      actor: string;
      payload_json: string;
      created_at: string;
    }>;
  return rows.map(r => ({
    seq: r.seq,
    id: r.id,
    eventType: r.event_type,
    aggregateType: r.aggregate_type,
    aggregateId: r.aggregate_id,
    actor: r.actor,
    payload: JSON.parse(r.payload_json),
    createdAt: r.created_at,
  }));
}
