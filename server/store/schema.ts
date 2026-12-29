import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  itemSchema,
  noteVersionSchema,
  snapshotSchema,
  type BoardItem,
  type BoardSnapshot,
  type NoteVersion,
  type UnavailableBoard,
} from "../../shared/schema";
import { t } from "../../shared/text";

export const storedItemSchema = itemSchema.extend({
  history: z.array(noteVersionSchema).optional(),
  historyKeys: z.array(z.string()).optional(),
});

export const historySchema = z.object({
  projectId: z.string(),
  itemId: z.string().uuid(),
  versions: z.array(noteVersionSchema),
  protectedKeys: z.array(z.string()).default([]),
  committedKeys: z.array(z.string()).optional(),
});

export const documentSchema = snapshotSchema.extend({
  items: z.array(storedItemSchema),
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  pendingHistory: z
    .array(z.union([z.string().uuid(), z.object({ itemId: z.string().uuid(), keys: z.array(z.string()) })]))
    .optional(),
  receipts: z.array(
    z.object({
      requestId: z.string(),
      hash: z.string(),
      stableHash: z.string().optional(),
      itemId: z.string(),
      removedIds: z.array(z.string().uuid()).optional(),
    }),
  ),
});

export type StoredItem = z.infer<typeof storedItemSchema>;
export type BoardDocument = z.infer<typeof documentSchema>;
export type ReceiptRecord = { requestId: string; hash: string; stableHash?: string; itemId: string };
export type HierarchyNode = Pick<BoardItem, "id" | "parentId" | "kind" | "deletedAt">;

export type { BoardItem, BoardItem as NoteItem };

/** A board as last read from storage. `token` hashes board state: every change from any process yields a new token. */
export interface BoardEntry {
  snapshot: BoardSnapshot;
  token: string;
}

/** A board the overview left out, with its file key (the SHA-256 of its project ID). */
export interface SkippedBoard extends UnavailableBoard {
  file: string;
}

/** The overview: every board within the size limits, plus the ones left out. */
export interface BoardEntries {
  entries: BoardEntry[];
  unavailable: SkippedBoard[];
}

export interface StoreOptions {
  waitMs?: number;
  staleMs?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface BoardWriteOptions {
  /** Default `lastActor: "user"` and derive `lockedFields` for changed user-lockable task fields inside the atomic write transaction (after receipt replay checks). */
  deriveUserLocks?: boolean;
  /** Clear `lastAutoTransition: null` whenever an update changes a task's `status` (after receipt replay checks). */
  clearAutoTransitionOnStatus?: boolean;
  /** When true, return a minimal single-item snapshot in `board` without re-reading the full board on cold cache. */
  compact?: boolean;
}

export const BOARD_FILE = /^[a-f0-9]{64}\.json$/;
export const DB_FILENAME = "boards.sqlite";
export const MAX_RECEIPTS = 300;
export const PLUGIN_ID = "paseo-project-notes";

export const SINGLE = {
  get invalid() {
    return t("serverStore.invalidFile");
  },
  get tooLarge() {
    return t("serverStore.fileTooLarge");
  },
};

export const OVERVIEW = {
  get invalid() {
    return t("serverStore.invalidOverviewFile");
  },
  get tooLarge() {
    return SINGLE.tooLarge;
  },
};

export type StoreErrorMessages = typeof SINGLE;

/** A board over the per-board limit. The overview leaves it out; reading or writing that board alone fails. */
export class BoardTooLarge extends Error {
  constructor(
    message: string,
    readonly bytes: number,
  ) {
    super(message);
  }
}

export function missing(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === "ENOENT";
}

export function isBusyError(e: unknown): boolean {
  const text = `${(e as { errstr?: unknown; code?: unknown; message?: unknown } | null)?.code ?? ""} ${(e as { message?: unknown } | null)?.message ?? ""}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(text);
}

export function isCorruptError(e: unknown): boolean {
  const text = `${(e as { errstr?: unknown; code?: unknown; message?: unknown } | null)?.code ?? ""} ${(e as { message?: unknown } | null)?.message ?? ""}`;
  return /SQLITE_NOTADB|SQLITE_CORRUPT|file is not a database|malformed|not a database/i.test(text);
}

/** The daemon's home: `PASEO_HOME` (a leading `~` expands), else Paseo's default `~/.paseo`. */
export function paseoHome(env: Record<string, string | undefined> = process.env): string {
  let home = env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  if (home === "~") home = homedir();
  else if (home.startsWith("~/")) home = path.join(homedir(), home.slice(2));
  return path.resolve(home);
}

export function pluginDataRoot(env: Record<string, string | undefined> = process.env): string {
  return path.join(paseoHome(env), "plugin-data", PLUGIN_ID);
}

export function defaultStorageRoot(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "boards");
}

export function boardFileName(projectId: string): string {
  return createHash("sha256").update(projectId).digest("hex") + ".json";
}

export const SCHEMA_SQL = `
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
DROP INDEX IF EXISTS idx_items_deleted;
CREATE INDEX IF NOT EXISTS idx_items_deleted_only ON items(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_items_parent_id ON items(json_extract(item_json, '$.parentId')) WHERE deleted_at IS NULL;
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
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  project_id UNINDEXED,
  item_id UNINDEXED,
  title,
  body,
  tokenize = 'trigram'
);
`;

/** Notes written before deadlines, tags, sources, hierarchy, or unified WorkNodes carry none of them; keep one stable shape. */
export function normalizeFields<T extends object>(fields: T): T {
  const target = fields as Record<string, unknown>;
  // Transparent backward-compatible normalization: legacy `idea` cards become `task` WorkNodes in `inbox`.
  if (target.kind === "idea") {
    target.kind = "task";
    target.status = "inbox";
    target.completedAt = null;
  }
  if (target.due === undefined) target.due = null;
  if (target.tags === undefined) target.tags = [];
  if (target.source === undefined) target.source = null;
  if (target.parentId === undefined) target.parentId = null;
  if (target.kind === "prompt" && target.parentId !== null) target.parentId = null;
  if (target.poolId === undefined) target.poolId = null;
  if (target.completedAt === undefined) target.completedAt = null;
  if (target.status !== "done" && target.completedAt != null) target.completedAt = null;
  if (target.workType === undefined && target.kind === "task") {
    const tags = Array.isArray(target.tags) ? (target.tags as string[]) : [];
    target.workType = tags.some(tag => /缺陷|bug/i.test(tag))
      ? "bug"
      : tags.some(tag => /杂项|chore/i.test(tag))
        ? "chore"
        : "requirement";
  }
  return fields;
}

export const versionKey = (version: NoteVersion): string =>
  createHash("sha256").update(JSON.stringify(version)).digest("hex");

export function ftsQuoteTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

export function rebuildFts(db: DatabaseSync): void {
  db.exec("DELETE FROM items_fts");
  const existing = db
    .prepare("SELECT rowid, project_id, item_id, item_json FROM items WHERE deleted_at IS NULL")
    .all() as Array<{ rowid: number | bigint; project_id: string; item_id: string; item_json: string }>;
  const insertFts = db.prepare(
    "INSERT INTO items_fts (rowid, project_id, item_id, title, body) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of existing) {
    const parsed = JSON.parse(row.item_json) as { title?: string; body?: string };
    insertFts.run(row.rowid, row.project_id, row.item_id, parsed.title ?? "", parsed.body ?? "");
  }
}

export function deleteFtsByRowid(
  db: DatabaseSync,
  projectId: string,
  itemId: string,
  rowid?: number | bigint | null,
  wasActive = true,
): void {
  if (rowid !== undefined && rowid !== null) {
    const res = db
      .prepare("DELETE FROM items_fts WHERE rowid = ? AND project_id = ? AND item_id = ?")
      .run(rowid, projectId, itemId);
    if (Number(res.changes) > 0 || !wasActive) return;
  }
  db.prepare("DELETE FROM items_fts WHERE project_id = ? AND item_id = ?").run(projectId, itemId);
}

export function syncFtsItem(
  db: DatabaseSync,
  projectId: string,
  item: Pick<BoardItem, "id" | "title" | "body" | "deletedAt">,
  options?: { rowid?: number | bigint | null; skipDelete?: boolean; wasActive?: boolean },
): void {
  let rowid = options?.rowid;
  if (rowid === undefined) {
    const row = db
      .prepare("SELECT rowid FROM items WHERE project_id = ? AND item_id = ?")
      .get(projectId, item.id) as { rowid: number | bigint } | undefined;
    rowid = row?.rowid ?? null;
  }
  if (!options?.skipDelete) {
    deleteFtsByRowid(db, projectId, item.id, rowid, options?.wasActive ?? true);
  }
  if (item.deletedAt === null) {
    if (rowid !== undefined && rowid !== null) {
      try {
        db.prepare("INSERT INTO items_fts (rowid, project_id, item_id, title, body) VALUES (?, ?, ?, ?, ?)").run(
          rowid,
          projectId,
          item.id,
          item.title,
          item.body,
        );
        return;
      } catch {
        // Rowid collision from an unaligned legacy-imported FTS row: realign FTS 1:1 with `items.rowid`.
        rebuildFts(db);
        return;
      }
    }
    db.prepare("INSERT INTO items_fts (project_id, item_id, title, body) VALUES (?, ?, ?, ?)").run(
      projectId,
      item.id,
      item.title,
      item.body,
    );
  }
}

export function stripItem(item: StoredItem): BoardItem {
  const { history: _history, historyKeys: _keys, ...clean } = item;
  return normalizeFields({ ...clean });
}

export function parseItem(json: string): BoardItem {
  const parsed = JSON.parse(json) as BoardItem;
  return normalizeFields(parsed);
}

export function parseVersion(json: string): NoteVersion {
  const parsed = JSON.parse(json) as NoteVersion;
  if (parsed.kind === "idea") {
    return { ...parsed, kind: "task", status: "inbox", ...(parsed.completedAt != null ? { completedAt: null } : {}) };
  }
  return parsed;
}

export function boardToken(projectId: string, revision: number, items: readonly BoardItem[]): string {
  return createHash("sha256").update(JSON.stringify({ projectId, revision, items })).digest("hex").slice(0, 16);
}

/** O(1) deterministic board token avoiding full-board JSON serialization on every mutation. */
export function fastBoardToken(
  projectId: string,
  revision: number,
  itemId: string,
  now: string,
  opType: string,
): string {
  return createHash("sha256")
    .update(`${projectId}:${revision}:${itemId}:${now}:${opType}`)
    .digest("hex")
    .slice(0, 16);
}

export function baseBoardOverheadBytes(projectId: string): number {
  return Buffer.byteLength(JSON.stringify({ version: 4, projectId, revision: 0, items: [], receipts: [] }) + "\n");
}

export function compactBoardBytes(
  projectId: string,
  revision: number,
  items: readonly StoredItem[],
  receipts: readonly ReceiptRecord[],
): number {
  return Buffer.byteLength(JSON.stringify({ version: 4, projectId, revision, items, receipts }) + "\n");
}

export function loadStoredItems(db: DatabaseSync, projectId: string): StoredItem[] {
  const rows = db
    .prepare("SELECT item_json, history_keys_json FROM items WHERE project_id = ? ORDER BY position ASC")
    .all(projectId) as Array<{ item_json: string; history_keys_json: string }>;
  return rows.map(row => {
    const parsed = parseItem(row.item_json);
    const historyKeys = JSON.parse(row.history_keys_json) as string[];
    return { ...parsed, historyKeys };
  });
}

export function loadReceipts(db: DatabaseSync, projectId: string): ReceiptRecord[] {
  const rows = db
    .prepare("SELECT request_id, hash, stable_hash, item_id FROM receipts WHERE project_id = ? ORDER BY seq ASC")
    .all(projectId) as Array<{ request_id: string; hash: string; stable_hash: string | null; item_id: string }>;
  return rows.map(r => ({
    requestId: r.request_id,
    hash: r.hash,
    ...(r.stable_hash ? { stableHash: r.stable_hash } : {}),
    itemId: r.item_id,
  }));
}

export function loadHistoryRows(
  db: DatabaseSync,
  projectId: string,
  itemId: string,
): Array<{ version: NoteVersion; key: string; protected: boolean }> {
  const rows = db
    .prepare(
      "SELECT version_key, version_json, protected FROM item_history WHERE project_id = ? AND item_id = ? ORDER BY seq ASC",
    )
    .all(projectId, itemId) as Array<{ version_key: string; version_json: string; protected: number }>;
  return rows.map(r => ({ version: parseVersion(r.version_json), key: r.version_key, protected: r.protected === 1 }));
}
