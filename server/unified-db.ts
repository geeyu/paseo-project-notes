import { chmodSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import { statKey } from "./atomic-io";
import { DB_FILENAME, PLUGIN_ID, defaultStorageRoot, isBusyError, pluginDataRoot } from "./store/schema";

/** Single unified SQLite WAL database shared with `BoardStore` (`boards.sqlite`). */
export const UNIFIED_DB_FILENAME = DB_FILENAME;
export const LEGACY_UNIFIED_DB_FILENAME = "unified-state.sqlite";
export const UNIFIED_BUSY_TIMEOUT_MS = 5000;
const INODE_CHECK_INTERVAL_MS = 1500;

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

const UNIFIED_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS state_documents (
  namespace TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS state_document_meta (
  namespace TEXT PRIMARY KEY,
  legacy_path TEXT,
  last_stat_key TEXT,
  migrated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS launch_records (
  launch_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  workspace_id TEXT,
  agent_id TEXT,
  status TEXT,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_launch_records_item_id ON launch_records(item_id);
CREATE INDEX IF NOT EXISTS idx_launch_records_workspace_id ON launch_records(workspace_id);
CREATE INDEX IF NOT EXISTS idx_launch_records_status ON launch_records(status);
CREATE INDEX IF NOT EXISTS idx_launch_records_updated_at ON launch_records(updated_at DESC);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedupe_key TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending ON outbox_events(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_outbox_events_dedupe ON outbox_events(kind, dedupe_key, status);
`;

export interface UnifiedDbEntry {
  db: DatabaseSync;
  dbPath: string;
  ino: bigint;
  lastInodeCheckAt: number;
  holders: number;
  pinnedByUnified: boolean;
  perfPragmasApplied: boolean;
  boardSchemaReady: boolean;
  unifiedSchemaReady: boolean;
  pendingLegacyPaths: Set<string>;
}

const MAX_OPEN_UNIFIED_DBS = 128;

/** Active shared SQLite handles keyed by resolved `boards.sqlite` path. */
const sharedDbs = new Map<string, UnifiedDbEntry>();
/** Reverse lookup so `releaseUnifiedDb(db)` always releases the exact entry even after inode rotation. */
const entryByDb = new WeakMap<DatabaseSync, UnifiedDbEntry>();
/** Global per-DB-file serial write queue (`concurrency: 1`) preventing in-process write contention & stampedes. */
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
 * Resolves the unified SQLite WAL database path (`boards.sqlite`), sharing the exact same SQLite
 * file as `BoardStore`:
 * - When `rootDir` is omitted, maps to `<defaultStorageRoot(env)>/boards.sqlite`.
 * - When `rootDir` ends with `boards`, maps directly to `<rootDir>/boards.sqlite`.
 * - When `rootDir` equals `pluginDataRoot(env)`, ends with `PLUGIN_ID`, or already contains a
 *   `boards/` layout (without an existing `<rootDir>/boards.sqlite`), maps to
 *   `<rootDir>/boards/boards.sqlite` so `AdminService({ env })` and all stores share one DB.
 * - Otherwise maps directly to `<rootDir>/boards.sqlite` (matching `new BoardStore(rootDir).dbPath`).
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

type LegacyMergeOutcome = "absent" | "merged" | "retry" | "corrupt";

/**
 * Losslessly merges a legacy `unified-state.sqlite` database into the active unified `boards.sqlite`
 * inside a single atomic transaction via `ATTACH DATABASE` + `INSERT OR IGNORE`, checkpoints its WAL
 * (`PRAGMA legacy_unified.wal_checkpoint(TRUNCATE)`) before detaching, renames the old file to
 * `unified-state.sqlite.merged.bak`, and removes `-wal`/`-shm` sidecars only after rename succeeds.
 */
function mergeLegacyUnifiedDbIfPresent(db: DatabaseSync, legacyPath: string): LegacyMergeOutcome {
  let info;
  try {
    info = statSync(legacyPath);
  } catch {
    return "absent";
  }
  if (!info.isFile() || info.size === 0) return "absent";

  let attached = false;
  let committed = false;
  try {
    db.prepare("ATTACH DATABASE ? AS legacy_unified").run(legacyPath);
    attached = true;

    const legacyTables = new Set(
      (
        db
          .prepare("SELECT name FROM legacy_unified.sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map(row => row.name),
    );

    withUnifiedTx(db, () => {
      if (legacyTables.has("state_documents")) {
        db.exec(
          `INSERT OR IGNORE INTO main.state_documents (namespace, payload_json, version, updated_at)
           SELECT namespace, payload_json, version, updated_at FROM legacy_unified.state_documents`,
        );
      }
      if (legacyTables.has("state_document_meta")) {
        db.exec(
          `INSERT OR IGNORE INTO main.state_document_meta (namespace, legacy_path, last_stat_key, migrated_at)
           SELECT namespace, legacy_path, last_stat_key, migrated_at FROM legacy_unified.state_document_meta`,
        );
      }
      if (legacyTables.has("launch_records")) {
        db.exec(
          `INSERT OR IGNORE INTO main.launch_records (launch_id, item_id, workspace_id, agent_id, status, updated_at, payload_json)
           SELECT launch_id, item_id, workspace_id, agent_id, status, updated_at, payload_json FROM legacy_unified.launch_records`,
        );
      }
      if (legacyTables.has("outbox_events")) {
        db.exec(
          `INSERT OR IGNORE INTO main.outbox_events (id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at)
           SELECT id, kind, dedupe_key, payload_json, status, attempts, last_error, next_attempt_at, created_at, updated_at FROM legacy_unified.outbox_events`,
        );
      }
    });
    committed = true;

    // Flush all legacy WAL frames into the legacy main file before detaching so `.merged.bak` is complete.
    const checkpointRow = db
      .prepare("PRAGMA legacy_unified.wal_checkpoint(TRUNCATE)")
      .get() as { busy?: number } | undefined;
    if (Number(checkpointRow?.busy ?? 0) !== 0) {
      return "retry";
    }
  } catch (error) {
    if (isBusyError(error)) {
      return "retry";
    }
    // Never prevent opening the main DB if a legacy file is corrupt or unreadable.
    return "corrupt";
  } finally {
    if (attached) {
      try {
        db.exec("DETACH DATABASE legacy_unified");
      } catch {
        /* ignore detach failure */
      }
    }
  }

  if (committed) {
    const backupPath = `${legacyPath}.merged.bak`;
    try {
      renameSync(legacyPath, backupPath);
    } catch (error) {
      if (isEnoent(error)) return "absent";
      // Never unlink -wal/-shm sidecars when renameSync fails; retry on a future open.
      return "retry";
    }
    for (const suffix of ["-wal", "-shm"]) {
      try {
        unlinkSync(`${legacyPath}${suffix}`);
      } catch {
        /* ignore missing companion files */
      }
    }
    return "merged";
  }

  return "absent";
}

function retryPendingLegacyMerges(db: DatabaseSync, pendingLegacyPaths: Set<string>): void {
  if (pendingLegacyPaths.size === 0 || isInUnifiedTx(db)) return;
  for (const legacyPath of [...pendingLegacyPaths]) {
    if (mergeLegacyUnifiedDbIfPresent(db, legacyPath) !== "retry") {
      pendingLegacyPaths.delete(legacyPath);
    }
  }
}

function initUnifiedSchemaAndLegacyMerges(
  entry: UnifiedDbEntry,
  resolvedRoot: string,
  env: Record<string, string | undefined>,
): void {
  const dbDir = path.dirname(entry.dbPath);
  if (!isInUnifiedTx(entry.db)) {
    entry.db.exec(`PRAGMA busy_timeout = ${UNIFIED_BUSY_TIMEOUT_MS};`);
  }
  entry.db.exec("PRAGMA journal_mode = WAL;");
  entry.db.exec("PRAGMA synchronous = NORMAL;");
  entry.db.exec("PRAGMA foreign_keys = ON;");
  if (!entry.perfPragmasApplied && !isInUnifiedTx(entry.db)) {
    applySqlitePerfPragmas(entry.db);
    entry.perfPragmasApplied = true;
  }
  entry.db.exec(UNIFIED_SCHEMA_SQL);

  const legacyCandidates = new Set<string>([
    path.join(resolvedRoot, LEGACY_UNIFIED_DB_FILENAME),
    path.join(dbDir, LEGACY_UNIFIED_DB_FILENAME),
  ]);
  if (resolvedRoot === path.resolve(defaultStorageRoot(env))) {
    legacyCandidates.add(path.join(path.resolve(pluginDataRoot(env)), LEGACY_UNIFIED_DB_FILENAME));
  }
  if (path.basename(resolvedRoot) === "boards") {
    const parentDir = path.dirname(resolvedRoot);
    if (path.basename(parentDir) === PLUGIN_ID || parentDir === path.resolve(pluginDataRoot(env))) {
      legacyCandidates.add(path.join(parentDir, LEGACY_UNIFIED_DB_FILENAME));
    }
  }
  for (const legacyPath of legacyCandidates) {
    if (path.resolve(legacyPath) !== path.resolve(entry.dbPath)) {
      if (mergeLegacyUnifiedDbIfPresent(entry.db, legacyPath) === "retry") {
        entry.pendingLegacyPaths.add(legacyPath);
      }
    }
  }
  entry.unifiedSchemaReady = true;
}

/**
 * Acquires a ref-counted handle to the shared `DatabaseSync` instance for `dbPath` (used by `BoardStore`).
 * Shares the exact same underlying SQLite connection with `openUnifiedDb` so same-process writes can never
 * self-lock across dual connections; the handle closes only when all acquirers release and `closeUnifiedDb` unpins it.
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
      return existing;
    }
    sharedDbs.delete(resolved);
    if (dbCache.get(resolved) === existing) {
      dbCache.delete(resolved);
    }
  }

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
    boardSchemaReady: false,
    unifiedSchemaReady: false,
    pendingLegacyPaths: new Set<string>(),
  };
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
 * Opens (or returns the cached singleton for) the single unified SQLite WAL database (`boards.sqlite`).
 * Verifies the underlying inode so deleted/recreated directories in tests never use a stale handle,
 * shares the live `DatabaseSync` handle with `BoardStore`, and auto-merges any legacy `unified-state.sqlite`
 * in the same data root on first open.
 */
export function openUnifiedDb(
  rootDir?: string,
  env: Record<string, string | undefined> = process.env,
): DatabaseSync {
  const resolvedRoot = path.resolve(rootDir ?? pluginDataRoot(env));
  const dbPath = unifiedDbPath(rootDir, env);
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
      if (!existing.unifiedSchemaReady) {
        initUnifiedSchemaAndLegacyMerges(existing, resolvedRoot, env);
      } else {
        retryPendingLegacyMerges(existing.db, existing.pendingLegacyPaths);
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
    boardSchemaReady: false,
    unifiedSchemaReady: false,
    pendingLegacyPaths: new Set<string>(),
  };

  try {
    initUnifiedSchemaAndLegacyMerges(entry, resolvedRoot, env);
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

/** Unpins one cached unified database handle by `rootDir` (or all when omitted), closing it when no `BoardStore` holds a reference. */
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
 * Runs `fn` inside an immediate SQLite write transaction (re-entrant via SAVEPOINT so callers can
 * atomically combine state mutations with Transactional Outbox writes).
 */
export function withUnifiedTx<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthByDb.get(db) ?? 0;
  if (depth === 0) {
    db.exec("BEGIN IMMEDIATE");
    txDepthByDb.set(db, 1);
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    } finally {
      txDepthByDb.delete(db);
    }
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

export interface StateDocumentRecord<T = unknown> {
  namespace: string;
  payload: T;
  version: number;
  updatedAt: string;
}

export function readStateDocument<T = unknown>(
  db: DatabaseSync,
  namespace: string,
): StateDocumentRecord<T> | null {
  const row = db
    .prepare("SELECT payload_json, version, updated_at FROM state_documents WHERE namespace = ?")
    .get(namespace) as { payload_json: string; version: number; updated_at: string } | undefined;
  if (!row) return null;
  return {
    namespace,
    payload: JSON.parse(row.payload_json) as T,
    version: row.version,
    updatedAt: row.updated_at,
  };
}

export function readStateDocumentVersion(
  db: DatabaseSync,
  namespace: string,
): { version: number; updatedAt: string } | null {
  const row = db
    .prepare("SELECT version, updated_at FROM state_documents WHERE namespace = ?")
    .get(namespace) as { version: number; updated_at: string } | undefined;
  if (!row) return null;
  return { version: row.version, updatedAt: row.updated_at };
}

export function writeStateDocument(
  db: DatabaseSync,
  namespace: string,
  payload: unknown,
  options: { version?: number; updatedAt?: string } = {},
): { version: number; updatedAt: string } {
  const updatedAt = options.updatedAt ?? new Date().toISOString();
  const payloadJson = JSON.stringify(payload);
  return withUnifiedTx(db, () => {
    const current = db
      .prepare("SELECT version FROM state_documents WHERE namespace = ?")
      .get(namespace) as { version: number } | undefined;
    const nextVersion = options.version ?? (current ? current.version + 1 : 1);
    db.prepare(
      `INSERT INTO state_documents (namespace, payload_json, version, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(namespace) DO UPDATE SET
         payload_json = excluded.payload_json,
         version = excluded.version,
         updated_at = excluded.updated_at`,
    ).run(namespace, payloadJson, nextVersion, updatedAt);
    return { version: nextVersion, updatedAt };
  });
}

export function deleteStateDocument(db: DatabaseSync, namespace: string): void {
  withUnifiedTx(db, () => {
    db.prepare("DELETE FROM state_documents WHERE namespace = ?").run(namespace);
    db.prepare("DELETE FROM state_document_meta WHERE namespace = ?").run(namespace);
  });
}

export function getStateDocumentMeta(
  db: DatabaseSync,
  namespace: string,
): { legacyPath: string | null; lastStatKey: string | null; migratedAt: string } | null {
  const row = db
    .prepare("SELECT legacy_path, last_stat_key, migrated_at FROM state_document_meta WHERE namespace = ?")
    .get(namespace) as { legacy_path: string | null; last_stat_key: string | null; migrated_at: string } | undefined;
  if (!row) return null;
  return {
    legacyPath: row.legacy_path,
    lastStatKey: row.last_stat_key,
    migratedAt: row.migrated_at,
  };
}

export function setStateDocumentMeta(
  db: DatabaseSync,
  namespace: string,
  legacyPath: string | null,
  lastStatKey: string | null,
  migratedAt = new Date().toISOString(),
): void {
  db.prepare(
    `INSERT INTO state_document_meta (namespace, legacy_path, last_stat_key, migrated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(namespace) DO UPDATE SET
       legacy_path = excluded.legacy_path,
       last_stat_key = excluded.last_stat_key,
       migrated_at = excluded.migrated_at`,
  ).run(namespace, legacyPath, lastStatKey, migratedAt);
}

export interface MigrateJsonOptions {
  /** When true (default), renames the migrated legacy JSON file to `<legacyFilePath>.migrated.bak`. */
  backupLegacy?: boolean;
}

export interface MigrateJsonResult<T> {
  migrated: boolean;
  value: T | null;
  backupPath?: string;
}

/**
 * Lossless one-time migration helper from a legacy JSON document into `state_documents`.
 * When SQLite has no row for `namespace` and `legacyFilePath` exists on disk, atomically parses
 * and inserts the document into SQLite, then moves the legacy file to `<legacyFilePath>.migrated.bak`
 * (unless `backupLegacy: false`).
 */
export async function migrateJsonDocumentIfNeeded<T>(
  db: DatabaseSync,
  namespace: string,
  legacyFilePath: string,
  parseFn: (raw: unknown) => T,
  options: MigrateJsonOptions = {},
): Promise<MigrateJsonResult<T>> {
  const existing = readStateDocument<unknown>(db, namespace);
  if (existing) {
    return { migrated: false, value: parseFn(existing.payload) };
  }

  let fileInfo;
  try {
    fileInfo = await stat(legacyFilePath, { bigint: true });
  } catch (error) {
    if (isEnoent(error)) return { migrated: false, value: null };
    throw error;
  }
  if (!fileInfo.isFile()) return { migrated: false, value: null };

  let rawText: string;
  try {
    rawText = await readFile(legacyFilePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      const raced = readStateDocument<unknown>(db, namespace);
      return { migrated: false, value: raced ? parseFn(raced.payload) : null };
    }
    throw error;
  }
  const parsed = parseFn(JSON.parse(rawText));
  const fileKey = statKey(fileInfo);
  const nowIso = new Date().toISOString();

  const inserted = withUnifiedTx(db, () => {
    const raced = readStateDocument<unknown>(db, namespace);
    if (raced) return { didInsert: false, value: parseFn(raced.payload) };
    writeStateDocument(db, namespace, parsed, { version: 1, updatedAt: nowIso });
    setStateDocumentMeta(db, namespace, legacyFilePath, fileKey, nowIso);
    return { didInsert: true, value: parsed };
  });

  if (!inserted.didInsert) {
    return { migrated: false, value: inserted.value };
  }

  if (options.backupLegacy !== false) {
    const backupPath = `${legacyFilePath}.migrated.bak`;
    await rename(legacyFilePath, backupPath).catch(error => {
      if (!isEnoent(error)) throw error;
    });
    return { migrated: true, value: inserted.value, backupPath };
  }

  return { migrated: true, value: inserted.value };
}
