import { chmodSync, mkdirSync, statSync } from "node:fs";
import { readFile, rename, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import { statKey } from "./atomic-io";
import { pluginDataRoot } from "./store";

export const UNIFIED_DB_FILENAME = "unified-state.sqlite";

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

interface UnifiedDbEntry {
  db: DatabaseSync;
  dbPath: string;
  ino: bigint;
}

const MAX_OPEN_UNIFIED_DBS = 128;

const dbCache = new LRUCache<string, UnifiedDbEntry>({
  max: MAX_OPEN_UNIFIED_DBS,
  dispose: entry => {
    try {
      entry.db.close();
    } catch {
      /* already closed */
    }
  },
});

const txDepthByDb = new WeakMap<DatabaseSync, number>();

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

/** Resolves the unified SQLite WAL database path inside `rootDir` (defaults to `pluginDataRoot(env)`). */
export function unifiedDbPath(
  rootDir?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return path.join(path.resolve(rootDir ?? pluginDataRoot(env)), UNIFIED_DB_FILENAME);
}

/**
 * Opens (or returns the cached singleton for) `unified-state.sqlite` in WAL mode.
 * Verifies the underlying inode so deleted/recreated directories in tests never use a stale handle.
 */
export function openUnifiedDb(rootDir?: string): DatabaseSync {
  const resolvedRoot = path.resolve(rootDir ?? pluginDataRoot());
  const dbPath = path.join(resolvedRoot, UNIFIED_DB_FILENAME);
  const existing = dbCache.get(resolvedRoot);
  if (existing) {
    const currentIno = statInodeSync(dbPath);
    if (currentIno !== null && currentIno === existing.ino) {
      return existing.db;
    }
    dbCache.delete(resolvedRoot);
  }

  mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  try {
    chmodSync(dbPath, 0o600);
  } catch {
    /* best-effort restrictive mode */
  }

  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(UNIFIED_SCHEMA_SQL);
  } catch (error) {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw error;
  }

  const ino = statInodeSync(dbPath) ?? 0n;
  dbCache.set(resolvedRoot, { db, dbPath, ino });
  return db;
}

/** Closes one cached unified database handle by `rootDir`, or all cached handles when omitted. */
export function closeUnifiedDb(rootDir?: string): void {
  if (rootDir === undefined) {
    dbCache.clear();
    return;
  }
  const resolvedRoot = path.resolve(rootDir);
  dbCache.delete(resolvedRoot);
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
    setStateDocumentMeta(
      db,
      namespace,
      legacyFilePath,
      fileKey,
      nowIso,
    );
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
