import { t } from "../shared/text";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { LOCK_STALE_MS, LOCK_WAIT_MS } from "./file-lock";
import {
  BOARD_FILE_LIMIT_BYTES,
  OVERVIEW_LIMIT_BYTES,
  fieldsSchema,
  itemSchema,
  noteVersionSchema,
  snapshotSchema,
  writeBoardInputSchema,
  type BoardItem,
  type BoardSnapshot,
  type NoteVersion,
  type UnavailableBoard,
  type WriteBoardInput,
} from "../shared/schema";

const storedItemSchema = itemSchema.extend({ history: z.array(noteVersionSchema).optional(), historyKeys: z.array(z.string()).optional() });
const historySchema = z.object({
  projectId: z.string(),
  itemId: z.string().uuid(),
  versions: z.array(noteVersionSchema),
  protectedKeys: z.array(z.string()).default([]),
  committedKeys: z.array(z.string()).optional(),
});
const documentSchema = snapshotSchema.extend({
  items: z.array(storedItemSchema),
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  pendingHistory: z.array(z.union([z.string().uuid(), z.object({ itemId: z.string().uuid(), keys: z.array(z.string()) })])).optional(),
  receipts: z.array(z.object({
    requestId: z.string(),
    hash: z.string(),
    stableHash: z.string().optional(),
    itemId: z.string(),
    removedIds: z.array(z.string().uuid()).optional(),
  })),
});

type StoredItem = z.infer<typeof storedItemSchema>;
type BoardDocument = z.infer<typeof documentSchema>;
type ReceiptRecord = { requestId: string; hash: string; stableHash?: string; itemId: string };

/** Notes written before deadlines, tags, sources or the library carry none of them; keep one stable shape. */
function normalizeFields<T extends object>(fields: T): T {
  const target = fields as Record<string, unknown>;
  if (target.due === undefined) target.due = null;
  if (target.tags === undefined) target.tags = [];
  if (target.source === undefined) target.source = null;
  if (target.parentId === undefined) target.parentId = null;
  if (target.poolId === undefined) target.poolId = null;
  if (target.completedAt === undefined) target.completedAt = null;
  if (target.workType === undefined && target.kind === "task") {
    const tags = Array.isArray(target.tags) ? target.tags as string[] : [];
    target.workType = tags.some(tag => /缺陷|bug/i.test(tag)) ? "bug" : tags.some(tag => /杂项|chore/i.test(tag)) ? "chore" : "requirement";
  }
  return fields;
}

const versionKey = (version: NoteVersion) => createHash("sha256").update(JSON.stringify(version)).digest("hex");
const BOARD_FILE = /^[a-f0-9]{64}\.json$/;
const DB_FILENAME = "boards.sqlite";
const MAX_RECEIPTS = 300;
const SINGLE = { get invalid() { return t("serverStore.invalidFile"); }, get tooLarge() { return t("serverStore.fileTooLarge"); } };
const OVERVIEW = { get invalid() { return t("serverStore.invalidOverviewFile"); }, get tooLarge() { return SINGLE.tooLarge; } };

export type { BoardItem, BoardItem as NoteItem };
/** A board as last read from storage. `token` hashes board state: every change from any process yields a new token. */
export interface BoardEntry { snapshot: BoardSnapshot; token: string }
/** A board the overview left out, with its file key (the SHA-256 of its project ID). */
export interface SkippedBoard extends UnavailableBoard { file: string }
/** The overview: every board within the size limits, plus the ones left out. */
export interface BoardEntries { entries: BoardEntry[]; unavailable: SkippedBoard[] }
export interface StoreOptions { waitMs?: number; staleMs?: number; maxFileBytes?: number; maxTotalBytes?: number }

function missing(e: unknown): boolean { return (e as NodeJS.ErrnoException)?.code === "ENOENT"; }
function isBusyError(e: unknown): boolean {
  const text = `${(e as { errstr?: unknown; code?: unknown; message?: unknown } | null)?.code ?? ""} ${(e as { message?: unknown } | null)?.message ?? ""}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(text);
}
function isCorruptError(e: unknown): boolean {
  const text = `${(e as { errstr?: unknown; code?: unknown; message?: unknown } | null)?.code ?? ""} ${(e as { message?: unknown } | null)?.message ?? ""}`;
  return /SQLITE_NOTADB|SQLITE_CORRUPT|file is not a database|malformed|not a database/i.test(text);
}

/** A board over the per-board limit. The overview leaves it out; reading or writing that board alone fails. */
class BoardTooLarge extends Error { constructor(message: string, readonly bytes: number) { super(message); } }

/** The daemon's home: `PASEO_HOME` (a leading `~` expands), else Paseo's default `~/.paseo`. */
export function paseoHome(env: Record<string, string | undefined> = process.env): string {
  let home = env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  if (home === "~") home = homedir();
  else if (home.startsWith("~/")) home = path.join(homedir(), home.slice(2));
  return path.resolve(home);
}

export const PLUGIN_ID = "paseo-project-notes";

export function pluginDataRoot(env: Record<string, string | undefined> = process.env): string {
  return path.join(paseoHome(env), "plugin-data", PLUGIN_ID);
}

export function defaultStorageRoot(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "boards");
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS boards (
  project_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL,
  approx_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
  project_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  item_json TEXT NOT NULL,
  history_keys_json TEXT NOT NULL DEFAULT '[]',
  deleted_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, item_id),
  FOREIGN KEY (project_id) REFERENCES boards(project_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_items_project_pos ON items(project_id, position);
CREATE INDEX IF NOT EXISTS idx_items_item_id ON items(item_id);
CREATE INDEX IF NOT EXISTS idx_items_deleted ON items(deleted_at);
CREATE TABLE IF NOT EXISTS item_history (
  project_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  version_key TEXT NOT NULL,
  version_json TEXT NOT NULL,
  protected INTEGER NOT NULL DEFAULT 0,
  UNIQUE(project_id, item_id, version_key)
);
CREATE INDEX IF NOT EXISTS idx_history_item ON item_history(project_id, item_id, seq);
CREATE TABLE IF NOT EXISTS receipts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  stable_hash TEXT,
  item_id TEXT NOT NULL,
  UNIQUE(project_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_receipts_project_seq ON receipts(project_id, seq);
CREATE TABLE IF NOT EXISTS migrated_files (
  file_name TEXT PRIMARY KEY,
  content_sha256 TEXT NOT NULL,
  migrated_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  project_id UNINDEXED,
  item_id UNINDEXED,
  title,
  body,
  tokenize = 'trigram'
);
`;

function ftsQuoteTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

function syncFtsItem(db: DatabaseSync, projectId: string, item: Pick<BoardItem, "id" | "title" | "body" | "deletedAt">): void {
  db.prepare("DELETE FROM items_fts WHERE project_id = ? AND item_id = ?").run(projectId, item.id);
  if (item.deletedAt === null) {
    db.prepare("INSERT INTO items_fts (project_id, item_id, title, body) VALUES (?, ?, ?, ?)")
      .run(projectId, item.id, item.title, item.body);
  }
}

function stripItem(item: StoredItem): BoardItem {
  const { history: _history, historyKeys: _keys, ...clean } = item;
  return clean;
}

function boardToken(projectId: string, revision: number, items: readonly BoardItem[]): string {
  return createHash("sha256").update(JSON.stringify({ projectId, revision, items })).digest("hex").slice(0, 16);
}

function compactBoardBytes(projectId: string, revision: number, items: readonly StoredItem[], receipts: readonly ReceiptRecord[]): number {
  return Buffer.byteLength(JSON.stringify({ version: 4, projectId, revision, items, receipts }) + "\n");
}

function invalidParents(items: readonly StoredItem[]): Set<string> {
  const byId = new Map(items.map(item => [item.id, item]));
  const invalid = new Set<string>();
  for (const item of items) {
    if (item.parentId === null || item.parentId === undefined) continue;
    const seen = new Set<string>([item.id]);
    let parentId = item.parentId;
    for (let depth = 0; ; depth++) {
      const parent = byId.get(parentId);
      if (!parent || seen.has(parent.id) || depth >= 64) { invalid.add(item.id); break; }
      seen.add(parent.id);
      if (parent.parentId === null || parent.parentId === undefined) break;
      parentId = parent.parentId;
    }
  }
  return invalid;
}

function checkParent(items: readonly StoredItem[], parentId: string | null | undefined, itemId: string | null): void {
  if (parentId === null || parentId === undefined) return;
  const byId = new Map(items.map(item => [item.id, item]));
  const parent = byId.get(parentId);
  if (!parent || parent.deletedAt !== null) throw new Error(t("schema.parentMissing"));
  let current = parent;
  for (let depth = 0; ; depth++) {
    if ((itemId !== null && current.id === itemId) || depth >= 64) throw new Error(t("schema.parentCycle"));
    if (current.parentId === null || current.parentId === undefined) return;
    const next = byId.get(current.parentId);
    if (!next) return;
    current = next;
  }
}

/**
 * ACID board storage backed by Node 22 `node:sqlite` (WAL mode) with zero-downtime automatic migration
 * from legacy `<sha256>.json` + `history/*.json` files.
 */
export class BoardStore {
  private queues = new Map<string, Promise<unknown>>();
  /** Parsed board snapshots cached by `projectId` + content `token`. */
  private cache = new Map<string, BoardEntry>();
  /** Known project IDs by legacy board file name so skipped legacy files can still be named. */
  private names = new Map<string, string>();
  private db: DatabaseSync | null = null;
  private dbIno: bigint | null = null;
  private readonly options: Required<StoreOptions>;

  constructor(private readonly root = defaultStorageRoot(), options: StoreOptions = {}) {
    this.options = { waitMs: LOCK_WAIT_MS, staleMs: LOCK_STALE_MS, maxFileBytes: BOARD_FILE_LIMIT_BYTES, maxTotalBytes: OVERVIEW_LIMIT_BYTES, ...options };
  }

  /** Path to the SQLite WAL database file. */
  get dbPath(): string { return path.join(this.root, DB_FILENAME); }

  /** Deterministic SHA-256 key of a project ID (kept for DashboardService & legacy JSON migration). */
  boardFile(projectId: string): string { return createHash("sha256").update(projectId).digest("hex") + ".json"; }

  /** Compact serialized byte size tracked for per-board and overview storage budgets. */
  async boardBytes(projectId: string): Promise<number> {
    await this.queues.get(projectId)?.catch(() => {});
    await this.ensureLegacyProjectImported(projectId, SINGLE);
    const db = await this.openDb(false, SINGLE);
    if (!db) return 0;
    const row = await this.runBusyRetry(() =>
      db.prepare("SELECT approx_bytes FROM boards WHERE project_id = ?").get(projectId) as { approx_bytes: number } | undefined,
    );
    return row?.approx_bytes ?? 0;
  }

  /** Closes the underlying SQLite handle (safe to call multiple times). */
  close(): void {
    const current = this.db;
    this.db = null;
    this.dbIno = null;
    if (current) {
      try { current.close(); } catch { /* already closed */ }
    }
  }

  private async runBusyRetry<T>(fn: () => T): Promise<T> {
    const deadline = Date.now() + this.options.waitMs;
    for (;;) {
      try {
        return fn();
      } catch (error) {
        if (!isBusyError(error)) throw error;
        if (Date.now() >= deadline) throw new Error(t("serverStore.lockBusy"));
        await sleep(10 + Math.floor(Math.random() * 35));
      }
    }
  }

  private async openDb(create: boolean, messages: typeof SINGLE = SINGLE): Promise<DatabaseSync | null> {
    const target = this.dbPath;
    const info = await stat(target, { bigint: true }).catch(e => (missing(e) ? null : Promise.reject(e)));
    if (this.db) {
      if (!info || info.ino !== this.dbIno) {
        this.close();
        this.cache.clear();
      } else {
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
      // Keep busy_timeout at 0 so synchronous DatabaseSync calls never block the Node event loop;
      // `runBusyRetry` handles cross-process contention asynchronously with jittered backoff up to `waitMs`.
      db = new DatabaseSync(target, { timeout: 0 });
      await this.runBusyRetry(() => {
        db!.exec("PRAGMA busy_timeout = 0;");
        db!.exec("PRAGMA journal_mode = WAL;");
        db!.exec("PRAGMA synchronous = FULL;");
        db!.exec("PRAGMA foreign_keys = ON;");
        db!.exec(SCHEMA_SQL);
        const versionRow = db!.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
        if ((versionRow?.user_version ?? 0) < 2) {
          db!.exec("BEGIN IMMEDIATE");
          try {
            db!.exec("DELETE FROM items_fts");
            const existing = db!.prepare("SELECT project_id, item_id, item_json FROM items WHERE deleted_at IS NULL")
              .all() as Array<{ project_id: string; item_id: string; item_json: string }>;
            const insertFts = db!.prepare("INSERT INTO items_fts (project_id, item_id, title, body) VALUES (?, ?, ?, ?)");
            for (const row of existing) {
              const parsed = JSON.parse(row.item_json) as { title?: string; body?: string };
              insertFts.run(row.project_id, row.item_id, parsed.title ?? "", parsed.body ?? "");
            }
            db!.exec("PRAGMA user_version = 2");
            db!.exec("COMMIT");
          } catch (migrationError) {
            try { db!.exec("ROLLBACK"); } catch { /* already rolled back */ }
            throw migrationError;
          }
        }
      });
      const after = await stat(target, { bigint: true });
      this.db = db;
      this.dbIno = after.ino;
      return db;
    } catch (error) {
      try { db?.close(); } catch { /* ignore */ }
      if (isCorruptError(error)) throw new Error(messages.invalid);
      throw error;
    }
  }

  private async withTx<T>(db: DatabaseSync, fn: () => T): Promise<T> {
    await this.runBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
    try {
      const result = fn();
      await this.runBusyRetry(() => db.exec("COMMIT"));
      return result;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* transaction already rolled back */ }
      throw error;
    }
  }

  private historyFile(projectId: string, itemId: string): string {
    return path.join(this.root, "history", `${this.boardFile(projectId).slice(0, -5)}.${itemId}.json`);
  }

  private async readLegacyHistory(projectId: string, itemId: string): Promise<z.infer<typeof historySchema>> {
    let raw: string;
    try { raw = await readFile(this.historyFile(projectId, itemId), "utf8"); }
    catch (error) { if (missing(error)) return { projectId, itemId, versions: [], protectedKeys: [] }; throw error; }
    try {
      const saved = historySchema.parse(JSON.parse(raw));
      if (saved.projectId !== projectId || saved.itemId !== itemId) throw new Error("history mismatch");
      return saved;
    } catch { throw new Error(t("serverStore.invalidHistory")); }
  }

  private async archiveLegacyFile(source: string, relativeDest: string): Promise<void> {
    const dest = path.join(this.root, "legacy-json-backup", relativeDest);
    await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await rename(source, dest).catch(error => { if (!missing(error)) throw error; });
  }

  /**
   * Imports one legacy `<sha256>.json` board file (v1–v4) + its `history/*.json` sidecars into `boards.sqlite`
   * inside a single ACID transaction, then moves the migrated JSON files to `legacy-json-backup/`.
   */
  private async importLegacyFile(fileName: string, messages: typeof SINGLE): Promise<void> {
    const fullPath = path.join(this.root, fileName);
    let raw: string;
    try {
      const handle = await open(fullPath, "r");
      try {
        const size = (await handle.stat()).size;
        if (size > this.options.maxFileBytes) throw new BoardTooLarge(messages.tooLarge, size);
        raw = await handle.readFile("utf8");
      } finally { await handle.close(); }
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }

    const contentSha = createHash("sha256").update(raw).digest("hex");
    const db = (await this.openDb(true, messages))!;
    const already = await this.runBusyRetry(() =>
      db.prepare("SELECT content_sha256 FROM migrated_files WHERE file_name = ?").get(fileName) as { content_sha256: string } | undefined,
    );
    if (already?.content_sha256 === contentSha) {
      await this.archiveLegacyFile(fullPath, fileName);
      return;
    }

    let doc: BoardDocument;
    try {
      doc = documentSchema.parse(JSON.parse(raw));
      if (this.boardFile(doc.projectId) !== fileName) throw new Error("project mismatch");
    } catch {
      throw new Error(messages.invalid);
    }

    const pendingMap = new Map<string, string[] | "legacy">();
    for (const pending of doc.pendingHistory ?? []) {
      if (typeof pending === "string") pendingMap.set(pending, "legacy");
      else pendingMap.set(pending.itemId, pending.keys);
    }

    const invalid = invalidParents(doc.items);
    const historyDir = path.join(this.root, "history");
    const prefix = `${fileName.slice(0, -5)}.`;
    const historyNames = new Set(await readdir(historyDir).catch(e => (missing(e) ? [] : Promise.reject(e))));
    const itemHistories = new Map<string, { versions: NoteVersion[]; protectedKeys: Set<string>; keys: string[]; sidecarName: string | null }>();

    for (const item of doc.items) {
      const sidecarName = `${prefix}${item.id}.json`;
      const hasSidecar = historyNames.has(sidecarName);
      const saved = hasSidecar
        ? await this.readLegacyHistory(doc.projectId, item.id)
        : { projectId: doc.projectId, itemId: item.id, versions: [], protectedKeys: [] };
      const embedded = item.history ?? [];
      const pending = pendingMap.get(item.id);
      if (pending === "legacy" && (item.historyKeys === undefined || (item.historyKeys.length === 0 && saved.committedKeys?.length))) {
        throw new Error(t("serverStore.incompleteCommit"));
      }
      const merged = [...new Map([...saved.versions, ...embedded].map(version => [versionKey(version), version])).values()];
      let keys: string[];
      if (Array.isArray(pending)) {
        keys = [...new Set(pending)];
      } else {
        const prior = item.historyKeys?.length ? item.historyKeys : saved.committedKeys ?? item.historyKeys ?? saved.protectedKeys;
        keys = [...new Set([...prior, ...embedded.map(versionKey)])];
      }
      const protectedKeys = new Set([...saved.protectedKeys, ...embedded.map(versionKey)]);
      itemHistories.set(item.id, { versions: merged, protectedKeys, keys, sidecarName: hasSidecar ? sidecarName : null });

      item.historyKeys = keys;
      item.historyCount = Math.min(10, keys.length);
      delete item.history;
      if (invalid.has(item.id)) item.parentId = null;
      normalizeFields(item);
      if (item.status === "done" && !item.completedAt) item.completedAt = item.updatedAt;
      else if (item.status !== "done" && item.completedAt != null) item.completedAt = null;
    }

    const presentIds = new Set(doc.items.map(item => item.id));
    const removedIds = [...new Set(doc.receipts.flatMap(r => r.removedIds ?? []))].filter(id => !presentIds.has(id));
    const cleanReceipts: ReceiptRecord[] = doc.receipts.slice(-MAX_RECEIPTS).map(({ requestId, hash, stableHash, itemId }) => ({
      requestId, hash, ...(stableHash ? { stableHash } : {}), itemId,
    }));

    const cleanItems = doc.items.map(stripItem);
    const token = boardToken(doc.projectId, doc.revision, cleanItems);
    const approxBytes = compactBoardBytes(doc.projectId, doc.revision, doc.items, cleanReceipts);
    const nowIso = new Date().toISOString();

    await this.withTx(db, () => {
      const recheck = db.prepare("SELECT content_sha256 FROM migrated_files WHERE file_name = ?").get(fileName) as { content_sha256: string } | undefined;
      if (recheck?.content_sha256 === contentSha) return;

      db.prepare(
        "INSERT INTO boards (project_id, revision, token, approx_bytes, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, token = excluded.token, approx_bytes = excluded.approx_bytes, updated_at = excluded.updated_at",
      ).run(doc.projectId, doc.revision, token, approxBytes, nowIso);
      db.prepare("DELETE FROM items WHERE project_id = ?").run(doc.projectId);
      db.prepare("DELETE FROM items_fts WHERE project_id = ?").run(doc.projectId);
      const insertItem = db.prepare(
        "INSERT INTO items (project_id, item_id, position, item_json, history_keys_json, deleted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const insertFts = db.prepare("INSERT INTO items_fts (project_id, item_id, title, body) VALUES (?, ?, ?, ?)");
      for (const [position, item] of doc.items.entries()) {
        const clean = stripItem(item);
        insertItem.run(doc.projectId, item.id, position, JSON.stringify(clean), JSON.stringify(item.historyKeys ?? []), item.deletedAt, item.updatedAt);
        if (clean.deletedAt === null) insertFts.run(doc.projectId, clean.id, clean.title, clean.body);
      }

      db.prepare("DELETE FROM item_history WHERE project_id = ?").run(doc.projectId);
      const insertHist = db.prepare(
        "INSERT OR IGNORE INTO item_history (project_id, item_id, version_key, version_json, protected) VALUES (?, ?, ?, ?, ?)",
      );
      for (const [itemId, hist] of itemHistories) {
        for (const version of hist.versions) {
          const key = versionKey(version);
          insertHist.run(doc.projectId, itemId, key, JSON.stringify(version), hist.protectedKeys.has(key) ? 1 : 0);
        }
      }

      db.prepare("DELETE FROM receipts WHERE project_id = ?").run(doc.projectId);
      const insertReceipt = db.prepare(
        "INSERT OR REPLACE INTO receipts (project_id, request_id, hash, stable_hash, item_id) VALUES (?, ?, ?, ?, ?)",
      );
      for (const receipt of cleanReceipts) {
        insertReceipt.run(doc.projectId, receipt.requestId, receipt.hash, receipt.stableHash ?? null, receipt.itemId);
      }

      db.prepare("INSERT OR REPLACE INTO migrated_files (file_name, content_sha256, migrated_at) VALUES (?, ?, ?)")
        .run(fileName, contentSha, nowIso);
    });

    this.cache.delete(doc.projectId);
    this.names.set(fileName, doc.projectId);

    // Archive original JSON and migrated sidecars cleanly after commit.
    await this.archiveLegacyFile(fullPath, fileName);
    for (const hist of itemHistories.values()) {
      if (hist.sidecarName) await this.archiveLegacyFile(path.join(historyDir, hist.sidecarName), path.join("history", hist.sidecarName));
    }
    for (const removedId of removedIds) {
      await unlink(this.historyFile(doc.projectId, removedId)).catch(e => { if (!missing(e)) throw e; });
    }
  }

  private async ensureLegacyProjectImported(projectId: string, messages: typeof SINGLE): Promise<void> {
    const fileName = this.boardFile(projectId);
    const exists = await stat(path.join(this.root, fileName)).then(() => true, e => (missing(e) ? false : Promise.reject(e)));
    if (exists) await this.importLegacyFile(fileName, messages);
  }

  private loadStoredItems(db: DatabaseSync, projectId: string): StoredItem[] {
    const rows = db.prepare("SELECT item_json, history_keys_json FROM items WHERE project_id = ? ORDER BY position ASC")
      .all(projectId) as Array<{ item_json: string; history_keys_json: string }>;
    return rows.map(row => {
      const parsed = JSON.parse(row.item_json) as BoardItem;
      const historyKeys = JSON.parse(row.history_keys_json) as string[];
      return { ...parsed, historyKeys };
    });
  }

  private loadBoardEntry(db: DatabaseSync, row: { project_id: string; revision: number; token: string }): BoardEntry {
    const hit = this.cache.get(row.project_id);
    if (hit && hit.token === row.token) return hit;
    const rows = db.prepare("SELECT item_json FROM items WHERE project_id = ? ORDER BY position ASC")
      .all(row.project_id) as Array<{ item_json: string }>;
    const items = rows.map(r => JSON.parse(r.item_json) as BoardItem);
    const entry: BoardEntry = { snapshot: { projectId: row.project_id, revision: row.revision, items }, token: row.token };
    this.cache.set(row.project_id, entry);
    this.names.set(this.boardFile(row.project_id), row.project_id);
    return entry;
  }

  private loadReceipts(db: DatabaseSync, projectId: string): ReceiptRecord[] {
    const rows = db.prepare("SELECT request_id, hash, stable_hash, item_id FROM receipts WHERE project_id = ? ORDER BY seq ASC")
      .all(projectId) as Array<{ request_id: string; hash: string; stable_hash: string | null; item_id: string }>;
    return rows.map(r => ({
      requestId: r.request_id,
      hash: r.hash,
      ...(r.stable_hash ? { stableHash: r.stable_hash } : {}),
      itemId: r.item_id,
    }));
  }

  private loadHistoryRows(db: DatabaseSync, projectId: string, itemId: string): Array<{ version: NoteVersion; key: string; protected: boolean }> {
    const rows = db.prepare("SELECT version_key, version_json, protected FROM item_history WHERE project_id = ? AND item_id = ? ORDER BY seq ASC")
      .all(projectId, itemId) as Array<{ version_key: string; version_json: string; protected: number }>;
    return rows.map(r => ({ version: JSON.parse(r.version_json) as NoteVersion, key: r.version_key, protected: r.protected === 1 }));
  }

  async readHistory(projectId: string, itemId: string): Promise<{ versions: NoteVersion[]; missing: boolean; missingCount: number; itemRevision: number }> {
    if (!projectId || projectId.length > 512 || !z.string().uuid().safeParse(itemId).success) throw new Error(t("serverStore.invalidNote"));
    await this.queues.get(projectId)?.catch(() => {});
    await this.ensureLegacyProjectImported(projectId, SINGLE);
    const db = await this.openDb(false, SINGLE);
    if (!db) throw new Error(t("serverStore.missingNote"));
    return this.runBusyRetry(() => {
      const itemRow = db.prepare("SELECT item_json, history_keys_json FROM items WHERE project_id = ? AND item_id = ?")
        .get(projectId, itemId) as { item_json: string; history_keys_json: string } | undefined;
      if (!itemRow) throw new Error(t("serverStore.missingNote"));
      const item = JSON.parse(itemRow.item_json) as BoardItem;
      const allKeys = JSON.parse(itemRow.history_keys_json) as string[];
      const rows = this.loadHistoryRows(db, projectId, itemId);
      const present = new Set(rows.map(r => r.key));
      const keys = new Set(allKeys.slice(-10));
      const missingCount = allKeys.filter(key => !present.has(key)).length;
      return {
        versions: rows.filter(r => keys.has(r.key)).map(r => r.version).slice(-10),
        missing: missingCount > 0,
        missingCount,
        itemRevision: item.revision,
      };
    });
  }

  /** Directly looks up one item across all boards via the `items(item_id)` index without scanning every board. */
  async getItem(itemId: string): Promise<{ projectId: string; item: BoardItem } | null> {
    if (!itemId || typeof itemId !== "string") return null;
    if (this.queues.size > 0) {
      await Promise.all([...this.queues.values()].map(p => p.catch(() => {})));
    }
    const query = async (): Promise<{ projectId: string; item: BoardItem } | null> => {
      const db = await this.openDb(false, SINGLE);
      if (!db) return null;
      return this.runBusyRetry(() => {
        const row = db.prepare("SELECT project_id, item_json FROM items WHERE item_id = ? LIMIT 1")
          .get(itemId) as { project_id: string; item_json: string } | undefined;
        if (!row) return null;
        return { projectId: row.project_id, item: JSON.parse(row.item_json) as BoardItem };
      });
    };
    const hit = await query();
    if (hit) return hit;
    const files = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const legacyNames = files.filter(file => file.isFile() && BOARD_FILE.test(file.name)).map(file => file.name).sort();
    if (!legacyNames.length) return null;
    for (const name of legacyNames) {
      try {
        await this.importLegacyFile(name, OVERVIEW);
      } catch (error) {
        if (error instanceof BoardTooLarge) continue;
        throw error;
      }
    }
    return query();
  }

  async read(projectId: string): Promise<BoardSnapshot> {
    if (!projectId || projectId.length > 512) throw new Error(t("serverStore.invalidProject"));
    await this.queues.get(projectId)?.catch(() => {});
    await this.ensureLegacyProjectImported(projectId, SINGLE);
    const db = await this.openDb(false, SINGLE);
    if (!db) return { projectId, revision: 0, items: [] };
    return this.runBusyRetry(() => {
      const row = db.prepare("SELECT project_id, revision, token, approx_bytes FROM boards WHERE project_id = ?")
        .get(projectId) as { project_id: string; revision: number; token: string; approx_bytes: number } | undefined;
      if (!row) {
        this.cache.delete(projectId);
        return { projectId, revision: 0, items: [] };
      }
      if (row.approx_bytes > this.options.maxFileBytes) throw new BoardTooLarge(SINGLE.tooLarge, row.approx_bytes);
      return this.loadBoardEntry(db, row).snapshot;
    });
  }

  /** Every board within the size limits; `readEntries()` also reports the ones left out. */
  async readAll(): Promise<BoardSnapshot[]> { return (await this.readEntries()).entries.map(entry => entry.snapshot); }

  /**
   * All boards with content tokens, sorted by project ID. Unmigrated legacy `<sha256>.json` files are imported
   * automatically. Smallest boards fill the overview budget first; boards past `maxFileBytes` or `maxTotalBytes`
   * are reported in `unavailable` instead of failing the overview.
   */
  async readEntries(): Promise<BoardEntries> {
    let files;
    try { files = await readdir(this.root, { withFileTypes: true }); }
    catch (e) { if (missing(e)) { this.close(); this.cache.clear(); this.names.clear(); return { entries: [], unavailable: [] }; } throw e; }

    const unavailable: SkippedBoard[] = [];
    const legacyNames = files.filter(file => file.isFile() && BOARD_FILE.test(file.name)).map(file => file.name).sort();
    for (const name of legacyNames) {
      try {
        await this.importLegacyFile(name, OVERVIEW);
      } catch (error) {
        if (error instanceof BoardTooLarge) {
          unavailable.push({ file: name, projectId: this.names.get(name) ?? null, bytes: error.bytes, reason: "file" });
          continue;
        }
        throw error;
      }
    }

    const db = await this.openDb(false, OVERVIEW);
    if (!db) {
      this.cache.clear();
      return { entries: [], unavailable: unavailable.sort((a, b) => a.file.localeCompare(b.file)) };
    }

    const rows = await this.runBusyRetry(() =>
      db.prepare("SELECT project_id, revision, token, approx_bytes FROM boards ORDER BY approx_bytes ASC, project_id ASC")
        .all() as Array<{ project_id: string; revision: number; token: string; approx_bytes: number }>,
    );
    const presentIds = new Set(rows.map(r => r.project_id));
    for (const id of this.cache.keys()) if (!presentIds.has(id)) this.cache.delete(id);

    const entries: BoardEntry[] = [];
    let total = 0;
    for (const row of rows) {
      const file = this.boardFile(row.project_id);
      if (row.approx_bytes > this.options.maxFileBytes) {
        unavailable.push({ file, projectId: row.project_id, bytes: row.approx_bytes, reason: "file" });
      } else if (total + row.approx_bytes > this.options.maxTotalBytes) {
        unavailable.push({ file, projectId: row.project_id, bytes: row.approx_bytes, reason: "total" });
      } else {
        total += row.approx_bytes;
        if (this.queues.has(row.project_id)) {
          await this.queues.get(row.project_id)?.catch(() => {});
          const freshEntry = await this.runBusyRetry(() => {
            const fresh = db.prepare("SELECT project_id, revision, token, approx_bytes FROM boards WHERE project_id = ?")
              .get(row.project_id) as { project_id: string; revision: number; token: string; approx_bytes: number } | undefined;
            return fresh ? this.loadBoardEntry(db, fresh) : null;
          });
          if (freshEntry) entries.push(freshEntry);
        } else {
          entries.push(await this.runBusyRetry(() => this.loadBoardEntry(db, row)));
        }
      }
    }

    return {
      entries: entries.sort((a, b) => a.snapshot.projectId.localeCompare(b.snapshot.projectId)),
      unavailable: unavailable.sort((a, b) => a.file.localeCompare(b.file)),
    };
  }

  async write(raw: WriteBoardInput): Promise<{ board: BoardSnapshot; itemId: string; replayed: boolean }> {
    const input = writeBoardInputSchema.parse(raw);
    const previous = this.queues.get(input.projectId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.apply(input));
    this.queues.set(input.projectId, next);
    try { return await next; }
    finally { if (this.queues.get(input.projectId) === next) this.queues.delete(input.projectId); }
  }

  private async apply(input: WriteBoardInput): Promise<{ board: BoardSnapshot; itemId: string; replayed: boolean }> {
    await this.ensureLegacyProjectImported(input.projectId, SINGLE);
    const db = (await this.openDb(true, SINGLE))!;
    const hash = createHash("sha256").update(JSON.stringify(input.operation)).digest("hex");
    const { expectedRevision: _revision, ...intent } = input.operation as WriteBoardInput["operation"] & { expectedRevision?: number };
    const stableHash = createHash("sha256").update(JSON.stringify(intent)).digest("hex");

    const result = await this.withTx(db, () => {
      const boardRow = db.prepare("SELECT revision, approx_bytes FROM boards WHERE project_id = ?")
        .get(input.projectId) as { revision: number; approx_bytes: number } | undefined;
      if (boardRow && boardRow.approx_bytes > this.options.maxFileBytes) {
        throw new BoardTooLarge(SINGLE.tooLarge, boardRow.approx_bytes);
      }

      const existingReceipt = db.prepare("SELECT hash, stable_hash, item_id FROM receipts WHERE project_id = ? AND request_id = ?")
        .get(input.projectId, input.requestId) as { hash: string; stable_hash: string | null; item_id: string } | undefined;
      if (existingReceipt) {
        if (existingReceipt.stable_hash ? existingReceipt.stable_hash !== stableHash : existingReceipt.hash !== hash) {
          throw new Error(t("serverStore.requestReused"));
        }
        const items = this.loadStoredItems(db, input.projectId).map(stripItem);
        const revision = boardRow?.revision ?? 0;
        const snapshot: BoardSnapshot = { projectId: input.projectId, revision, items };
        return { board: snapshot, token: boardToken(input.projectId, revision, items), itemId: existingReceipt.item_id, replayed: true };
      }

      let items = this.loadStoredItems(db, input.projectId);
      let revision = boardRow?.revision ?? 0;
      const receipts = this.loadReceipts(db, input.projectId);
      const contentSize = (list: readonly StoredItem[]) =>
        Buffer.byteLength(JSON.stringify(list.map(item => ({ ...fieldsSchema.parse(item), deletedAt: item.deletedAt }))));
      const beforeContentBytes = contentSize(items);
      const now = new Date().toISOString();
      const op = input.operation;
      let itemId: string;
      const purgedIds: string[] = [];
      const clearedParentIds = new Set<string>();
      let historyCandidate: { itemId: string; version: NoteVersion; retainKeys: string[] } | null = null;

      if (op.type === "create") {
        if (items.length >= 4000) throw new Error(t("serverStore.noteLimit"));
        checkParent(items, op.fields.parentId, null);
        const created = { ...normalizeFields({ ...op.fields }), completedAt: op.fields.status === "done" ? now : null };
        itemId = randomUUID();
        items.unshift(storedItemSchema.parse({
          ...created, id: itemId, projectId: input.projectId, revision: 1,
          createdAt: now, updatedAt: now, deletedAt: null, historyCount: 0, historyKeys: [],
        }));
      } else if (op.type === "emptyTrash") {
        if (revision !== op.expectedRevision) throw new Error(t("serverStore.trashChanged"));
        const removed = items.filter(item => item.deletedAt !== null).map(item => item.id);
        purgedIds.push(...removed);
        const emptied = new Set(removed);
        itemId = "";
        items = items.filter(item => item.deletedAt === null);
        for (const item of items) {
          if (item.parentId && emptied.has(item.parentId)) {
            item.parentId = null;
            normalizeFields(item);
            clearedParentIds.add(item.id);
          }
        }
      } else {
        itemId = op.id;
        const index = items.findIndex(x => x.id === op.id);
        if (index < 0) throw new Error(t("serverStore.missingNote"));
        const existing = items[index]!;
        if (existing.revision !== op.expectedRevision) throw new Error(t("serverStore.noteChanged"));
        if (op.type !== "restore" && op.type !== "purge" && op.type !== "repairHistory" && existing.deletedAt) throw new Error(t("serverStore.noteTrashed"));
        if (op.type === "restore" && !existing.deletedAt) throw new Error(t("serverStore.alreadyRestored"));

        if (op.type === "purge") {
          if (!existing.deletedAt) throw new Error(t("serverStore.trashFirst"));
          purgedIds.push(itemId);
          items.splice(index, 1);
          for (const item of items) {
            if (item.parentId === itemId) {
              item.parentId = null;
              normalizeFields(item);
              clearedParentIds.add(item.id);
            }
          }
        } else if (op.type === "repairHistory") {
          const histRows = this.loadHistoryRows(db, input.projectId, itemId);
          const present = new Set(histRows.map(r => r.key));
          existing.historyKeys = (existing.historyKeys ?? []).filter(key => present.has(key));
          existing.historyCount = Math.min(10, existing.historyKeys.length);
          existing.revision++;
          existing.updatedAt = now;
        } else {
          const histRows = this.loadHistoryRows(db, input.projectId, itemId);
          const present = new Set(histRows.map(r => r.key));
          const expectedKeys = existing.historyKeys ?? [];
          let version: NoteVersion | undefined;
          if (op.type === "restoreVersion") {
            if (expectedKeys.some(key => !present.has(key))) throw new Error(t("serverStore.incompleteHistory"));
            const committedSet = new Set(expectedKeys.slice(-10));
            const committedVersions = histRows.filter(r => committedSet.has(r.key)).map(r => r.version).slice(-10);
            version = committedVersions.find(entry => entry.revision === op.revision);
            if (!version) throw new Error(t("serverStore.versionMissing"));
          }
          if (op.type === "update" && op.fields.parentId !== undefined && (op.fields.parentId ?? null) !== (existing.parentId ?? null)) {
            checkParent(items, op.fields.parentId, itemId);
          }
          const completedAt = op.type === "update"
            ? op.fields.status === undefined ? existing.completedAt ?? null
              : existing.status !== "done" && op.fields.status === "done" ? now
                : existing.status === "done" && op.fields.status !== "done" ? null
                  : existing.completedAt ?? null
            : version ? (version.status === "done" ? version.completedAt ?? now : null) : undefined;
          const restored = version ? fieldsSchema.parse(version) : null;
          if (restored?.parentId) {
            try { checkParent(items, restored.parentId, itemId); }
            catch { restored.parentId = null; }
          }
          const changes = op.type === "update" ? { ...op.fields, completedAt } : restored ? { ...restored, completedAt } : { deletedAt: op.type === "delete" ? now : null };
          const contentChanged = ("title" in changes && changes.title !== existing.title) || ("body" in changes && changes.body !== existing.body) || ("kind" in changes && changes.kind !== existing.kind);
          if (contentChanged) {
            if (expectedKeys.some(key => !present.has(key))) throw new Error(t("serverStore.incompleteHistory"));
            const candidate = noteVersionSchema.parse(existing);
            const candidateKey = versionKey(candidate);
            const nextKeys = [...new Set([...expectedKeys, candidateKey])].slice(-10);
            existing.historyKeys = nextKeys;
            existing.historyCount = nextKeys.length;
            historyCandidate = { itemId, version: candidate, retainKeys: nextKeys };
          }
          items[index] = storedItemSchema.parse({ ...existing, ...changes, revision: existing.revision + 1, updatedAt: now });
          normalizeFields(items[index]!);
        }
      }

      revision++;
      const nextReceipts = [...receipts, { requestId: input.requestId, hash, stableHash, itemId }].slice(-MAX_RECEIPTS);
      const cleanup = ["delete", "purge", "emptyTrash", "restore", "repairHistory"].includes(op.type) || (op.type !== "create" && contentSize(items) <= beforeContentBytes);
      const reserve = cleanup ? 0 : items.filter(item => item.deletedAt === null).length * 32 + 384;
      let approxBytes = compactBoardBytes(input.projectId, revision, items, nextReceipts);
      while (cleanup && approxBytes > this.options.maxFileBytes && nextReceipts.length > 1) {
        nextReceipts.shift();
        approxBytes = compactBoardBytes(input.projectId, revision, items, nextReceipts);
      }
      if (approxBytes + reserve > this.options.maxFileBytes) {
        throw new Error(op.type === "restore" ? t("serverStore.restoreLimit") : t("serverStore.storageLimit"));
      }

      const cleanItems = items.map(stripItem);
      const token = boardToken(input.projectId, revision, cleanItems);

      // Persist board metadata + items + history + receipts in one atomic SQLite transaction.
      db.prepare(
        "INSERT INTO boards (project_id, revision, token, approx_bytes, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, token = excluded.token, approx_bytes = excluded.approx_bytes, updated_at = excluded.updated_at",
      ).run(input.projectId, revision, token, approxBytes, now);

      if (op.type === "create") {
        const created = items[0]!;
        const minRow = db.prepare("SELECT MIN(position) AS min_pos FROM items WHERE project_id = ?").get(input.projectId) as { min_pos: number | null } | undefined;
        const pos = minRow?.min_pos !== null && minRow?.min_pos !== undefined ? minRow.min_pos - 1 : 0;
        db.prepare("INSERT INTO items (project_id, item_id, position, item_json, history_keys_json, deleted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(input.projectId, created.id, pos, JSON.stringify(stripItem(created)), JSON.stringify(created.historyKeys ?? []), created.deletedAt, created.updatedAt);
        syncFtsItem(db, input.projectId, created);
      } else if (op.type === "purge" || op.type === "emptyTrash") {
        const delItem = db.prepare("DELETE FROM items WHERE project_id = ? AND item_id = ?");
        const delHist = db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ?");
        const delFts = db.prepare("DELETE FROM items_fts WHERE project_id = ? AND item_id = ?");
        for (const id of purgedIds) {
          delItem.run(input.projectId, id);
          delHist.run(input.projectId, id);
          delFts.run(input.projectId, id);
        }
        if (clearedParentIds.size > 0) {
          const updItem = db.prepare("UPDATE items SET item_json = ?, updated_at = ? WHERE project_id = ? AND item_id = ?");
          for (const item of items) {
            // Update only children whose parentId was actually cleared by this purge/emptyTrash.
            if (clearedParentIds.has(item.id)) {
              updItem.run(JSON.stringify(stripItem(item)), item.updatedAt, input.projectId, item.id);
            }
          }
        }
      } else {
        const updated = items.find(x => x.id === itemId)!;
        db.prepare("UPDATE items SET item_json = ?, history_keys_json = ?, deleted_at = ?, updated_at = ? WHERE project_id = ? AND item_id = ?")
          .run(JSON.stringify(stripItem(updated)), JSON.stringify(updated.historyKeys ?? []), updated.deletedAt, updated.updatedAt, input.projectId, updated.id);
        syncFtsItem(db, input.projectId, updated);
      }

      if (historyCandidate) {
        const key = versionKey(historyCandidate.version);
        db.prepare("INSERT OR IGNORE INTO item_history (project_id, item_id, version_key, version_json, protected) VALUES (?, ?, ?, ?, 0)")
          .run(input.projectId, historyCandidate.itemId, key, JSON.stringify(historyCandidate.version));
        const retainSet = new Set(historyCandidate.retainKeys);
        const existingHist = db.prepare("SELECT seq, version_key, protected FROM item_history WHERE project_id = ? AND item_id = ?")
          .all(input.projectId, historyCandidate.itemId) as Array<{ seq: number; version_key: string; protected: number }>;
        const delSeq = db.prepare("DELETE FROM item_history WHERE seq = ?");
        for (const row of existingHist) {
          if (row.protected === 0 && !retainSet.has(row.version_key)) delSeq.run(row.seq);
        }
      }

      if (nextReceipts.length < receipts.length + 1) {
        db.prepare("DELETE FROM receipts WHERE project_id = ?").run(input.projectId);
        const insReceipt = db.prepare("INSERT INTO receipts (project_id, request_id, hash, stable_hash, item_id) VALUES (?, ?, ?, ?, ?)");
        for (const r of nextReceipts) insReceipt.run(input.projectId, r.requestId, r.hash, r.stableHash ?? null, r.itemId);
      } else {
        db.prepare("INSERT INTO receipts (project_id, request_id, hash, stable_hash, item_id) VALUES (?, ?, ?, ?, ?)")
          .run(input.projectId, input.requestId, hash, stableHash, itemId);
        db.prepare(
          "DELETE FROM receipts WHERE project_id = ? AND seq NOT IN (SELECT seq FROM receipts WHERE project_id = ? ORDER BY seq DESC LIMIT ?)",
        ).run(input.projectId, input.projectId, MAX_RECEIPTS);
      }

      return { board: { projectId: input.projectId, revision, items: cleanItems }, token, itemId, replayed: false };
    });

    this.cache.set(input.projectId, { snapshot: result.board, token: result.token });
    this.names.set(this.boardFile(input.projectId), input.projectId);
    return { board: result.board, itemId: result.itemId, replayed: result.replayed };
  }

  /**
   * Synchronizes any unmigrated legacy JSON boards and returns the eligible project IDs within
   * overview byte budgets, plus whether any non-inbox board has active candidate items.
   */
  async prepareSearchScope(inboxProjectId: string, promptsOnly: boolean): Promise<{
    eligibleProjectIds: string[];
    unavailableCount: number;
    hasNonInboxCandidates: boolean;
  }> {
    let files;
    try { files = await readdir(this.root, { withFileTypes: true }); }
    catch (e) { if (missing(e)) { this.close(); this.cache.clear(); this.names.clear(); return { eligibleProjectIds: [], unavailableCount: 0, hasNonInboxCandidates: false }; } throw e; }

    let unavailableCount = 0;
    const legacyNames = files.filter(file => file.isFile() && BOARD_FILE.test(file.name)).map(file => file.name).sort();
    for (const name of legacyNames) {
      try {
        await this.importLegacyFile(name, OVERVIEW);
      } catch (error) {
        if (error instanceof BoardTooLarge) { unavailableCount++; continue; }
        throw error;
      }
    }

    if (this.queues.size > 0) {
      await Promise.all([...this.queues.values()].map(p => p.catch(() => {})));
    }

    const db = await this.openDb(false, OVERVIEW);
    if (!db) return { eligibleProjectIds: [], unavailableCount, hasNonInboxCandidates: false };

    return this.runBusyRetry(() => {
      const rows = db.prepare("SELECT project_id, approx_bytes FROM boards ORDER BY approx_bytes ASC, project_id ASC")
        .all() as Array<{ project_id: string; approx_bytes: number }>;
      const eligibleProjectIds: string[] = [];
      let total = 0;
      let skipped = unavailableCount;
      for (const row of rows) {
        if (row.approx_bytes > this.options.maxFileBytes || total + row.approx_bytes > this.options.maxTotalBytes) {
          skipped++;
        } else {
          total += row.approx_bytes;
          eligibleProjectIds.push(row.project_id);
        }
      }

      const nonInbox = eligibleProjectIds.filter(id => id !== inboxProjectId);
      let hasNonInboxCandidates = false;
      if (nonInbox.length > 0) {
        const placeholders = nonInbox.map(() => "?").join(", ");
        const sql = promptsOnly
          ? `SELECT 1 AS hit FROM items WHERE deleted_at IS NULL AND project_id IN (${placeholders}) AND json_extract(item_json, '$.kind') = 'prompt' LIMIT 1`
          : `SELECT 1 AS hit FROM items WHERE deleted_at IS NULL AND project_id IN (${placeholders}) LIMIT 1`;
        hasNonInboxCandidates = Boolean(db.prepare(sql).get(...nonInbox));
      }
      return { eligibleProjectIds, unavailableCount: skipped, hasNonInboxCandidates };
    });
  }

  /**
   * Full-text search backed by SQLite FTS5 (`trigram` + `bm25`). Queries >= 3 characters use the
   * FTS5 trigram index directly; shorter 1–2 character terms use indexed SQL substring matching.
   * Project-name matching is combined with FTS content matching so every whitespace-separated term
   * matches either the item's title/body or its project name.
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

    return this.runBusyRetry(() => {
      const eligibleSet = new Set(options.eligibleProjectIds);
      const placeholders = options.eligibleProjectIds.map(() => "?").join(", ");
      const kindClause = options.promptsOnly ? " AND json_extract(item_json, '$.kind') = 'prompt'" : "";
      const needle = options.query.trim().toLocaleLowerCase();
      const terms = needle ? needle.split(/\s+/).filter(Boolean) : [];

      if (terms.length === 0) {
        const rows = db.prepare(`SELECT item_json FROM items WHERE deleted_at IS NULL AND project_id IN (${placeholders})${kindClause}`)
          .all(...options.eligibleProjectIds) as Array<{ item_json: string }>;
        return {
          matches: rows.map(r => ({ item: JSON.parse(r.item_json) as BoardItem, rank: 0 })),
          allActive: null,
        };
      }

      // Per term, collect matched item keys (`projectId\0itemId`) from SQLite FTS5 / instr + project-name matches.
      let intersection: Map<string, number> | null = null;
      for (const term of terms) {
        const termRanks = new Map<string, number>();

        // 1. Content matches via SQLite FTS5 trigram (>= 3 codepoints) or SQL instr (< 3 codepoints).
        const cpLength = Array.from(term).length;
        if (cpLength >= 3) {
          const ftsRows = db.prepare(
            `SELECT project_id, item_id, bm25(items_fts, 0, 0, 3.0, 1.5) AS rank FROM items_fts WHERE items_fts MATCH ?`,
          ).all(ftsQuoteTerm(term)) as Array<{ project_id: string; item_id: string; rank: number }>;
          for (const row of ftsRows) {
            if (!eligibleSet.has(row.project_id)) continue;
            termRanks.set(`${row.project_id}\0${row.item_id}`, row.rank);
          }
        } else {
          const subRows = db.prepare(
            `SELECT project_id, item_id FROM items_fts WHERE instr(lower(title), ?) > 0 OR instr(lower(body), ?) > 0`,
          ).all(term, term) as Array<{ project_id: string; item_id: string }>;
          for (const row of subRows) {
            if (!eligibleSet.has(row.project_id)) continue;
            termRanks.set(`${row.project_id}\0${row.item_id}`, -1);
          }
        }

        // 2. Project-name matches: any active item inside a project whose display name includes `term`.
        const nameMatchedProjects = options.eligibleProjectIds.filter(projectId => {
          const name = (options.projectNames.get(projectId) ?? options.fallbackProjectName).toLocaleLowerCase();
          return name.includes(term);
        });
        if (nameMatchedProjects.length > 0) {
          const npPlaceholders = nameMatchedProjects.map(() => "?").join(", ");
          const pRows = db.prepare(
            `SELECT project_id, item_id FROM items WHERE deleted_at IS NULL AND project_id IN (${npPlaceholders})${kindClause}`,
          ).all(...nameMatchedProjects) as Array<{ project_id: string; item_id: string }>;
          for (const row of pRows) {
            const key = `${row.project_id}\0${row.item_id}`;
            if (!termRanks.has(key)) termRanks.set(key, -0.5);
          }
        }

        if (intersection === null) {
          intersection = termRanks;
        } else {
          const next = new Map<string, number>();
          for (const [key, prevRank] of intersection) {
            const rank = termRanks.get(key);
            if (rank !== undefined) next.set(key, prevRank + rank);
          }
          intersection = next;
        }
        if (intersection.size === 0) break;
      }

      if (!intersection || intersection.size === 0) {
        // Only load active rows when the caller may run a typo-tolerant Fuse fallback (>= 3 chars).
        if (needle.length >= 3) {
          const rows = db.prepare(`SELECT item_json FROM items WHERE deleted_at IS NULL AND project_id IN (${placeholders})${kindClause}`)
            .all(...options.eligibleProjectIds) as Array<{ item_json: string }>;
          return { matches: [], allActive: rows.map(r => JSON.parse(r.item_json) as BoardItem) };
        }
        return { matches: [], allActive: [] };
      }

      const lookup = db.prepare(`SELECT item_json FROM items WHERE project_id = ? AND item_id = ? AND deleted_at IS NULL${kindClause}`);
      const matches: Array<{ item: BoardItem; rank: number }> = [];
      for (const [key, rank] of intersection) {
        const sep = key.indexOf("\0");
        const projectId = key.slice(0, sep);
        const itemId = key.slice(sep + 1);
        const row = lookup.get(projectId, itemId) as { item_json: string } | undefined;
        if (row) matches.push({ item: JSON.parse(row.item_json) as BoardItem, rank });
      }
      return { matches, allActive: null };
    });
  }
}
