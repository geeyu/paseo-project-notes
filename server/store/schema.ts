import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { sanitizeTaskSnapshot } from "../../shared/authority-refs";
import {
  itemSchema,
  noteVersionSchema,
  type BoardItem,
  type BoardSnapshot,
  type LockableTaskField,
  type NoteVersion,
  type TaskSnapshot,
  type TaskStatus,
  type UnavailableBoard,
} from "../../shared/schema";
import { t } from "../../shared/text";

export const storedItemSchema = itemSchema.extend({
  historyKeys: z.array(z.string()).optional(),
});

export type StoredItem = z.infer<typeof storedItemSchema>;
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
  /** Explicitly allow non-user actors (`reconciler` / `agent`) to override `lockedFields` and status statechart locks. */
  force?: boolean;
  /** Optional callback executed inside the same SQLite write transaction right after the mutation succeeds (skipped on replayed requests). */
  inTx?: (db: DatabaseSync, result: { itemId: string; replayed: boolean }) => void;
}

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

export function boardReceiptScope(projectId: string): string {
  return `board:${projectId}`;
}

export const TASK_SELECT_COLUMNS = `
  id, board_id, position, kind, title, body, status, work_type, priority, pinned,
  due, pool_id, repo_id, parent_id, tags_json, locked_fields_json, last_actor,
  origin, auto_summary, snapshot_json, last_auto_transition_json, reconcile_cursor_json,
  source_json, history_keys_json, history_count, revision, created_at, updated_at,
  completed_at, deleted_at
`;

export interface TaskRow {
  rowid?: number | bigint;
  id: string;
  board_id: string;
  position: number;
  kind: string;
  title: string;
  body: string;
  status: string;
  work_type: string;
  priority: string;
  pinned: number;
  due: string | null;
  pool_id: string | null;
  repo_id: string | null;
  parent_id: string | null;
  tags_json: string;
  locked_fields_json: string;
  last_actor: string | null;
  origin: string | null;
  auto_summary: string | null;
  snapshot_json: string | null;
  last_auto_transition_json: string | null;
  reconcile_cursor_json: string | null;
  source_json: string | null;
  history_keys_json: string;
  history_count: number;
  revision: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  deleted_at: string | null;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Converts a normalized `tasks` table row into a canonical `BoardItem`. */
export function taskRowToBoardItem(row: TaskRow): BoardItem {
  const status = row.status as TaskStatus;
  const tags = safeParseJson<string[]>(row.tags_json, []);
  const lockedFields = safeParseJson<LockableTaskField[]>(row.locked_fields_json, []);
  const source = safeParseJson<BoardItem["source"]>(row.source_json, null);
  const snapshot = sanitizeTaskSnapshot(safeParseJson<TaskSnapshot | null>(row.snapshot_json, null));
  const lastAutoTransition = safeParseJson<BoardItem["lastAutoTransition"]>(row.last_auto_transition_json, null);
  const reconcileCursor = safeParseJson<BoardItem["reconcileCursor"] | null>(row.reconcile_cursor_json, null);

  const item: BoardItem = {
    id: row.id,
    projectId: row.board_id,
    kind: "task",
    title: row.title,
    body: row.body,
    status,
    workType: (row.work_type || "requirement") as BoardItem["workType"],
    priority: (row.priority || "normal") as BoardItem["priority"],
    pinned: row.pinned === 1,
    due: row.due ?? null,
    tags: Array.isArray(tags) ? tags : [],
    source: source ?? null,
    parentId: row.parent_id ?? null,
    poolId: row.pool_id ?? null,
    repoId: row.repo_id ?? null,
    completedAt: status === "done" ? (row.completed_at ?? null) : null,
    snapshot: snapshot ?? null,
    lastAutoTransition: lastAutoTransition ?? null,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
    historyCount: row.history_count ?? 0,
  };

  if (row.origin) item.origin = row.origin as BoardItem["origin"];
  if (Array.isArray(lockedFields) && lockedFields.length > 0) item.lockedFields = lockedFields;
  if (row.last_actor) item.lastActor = row.last_actor as BoardItem["lastActor"];
  if (row.auto_summary !== null && row.auto_summary !== undefined) item.autoSummary = row.auto_summary;
  if (reconcileCursor) item.reconcileCursor = reconcileCursor;

  return item;
}

export function taskRowToStoredItem(row: TaskRow): StoredItem {
  const item = taskRowToBoardItem(row);
  const historyKeys = safeParseJson<string[]>(row.history_keys_json, []);
  return {
    ...item,
    historyKeys: Array.isArray(historyKeys) ? historyKeys : [],
  };
}

/** Normalizes any `BoardItem` into the exact canonical field layout produced by `taskRowToBoardItem`. */
export function canonicalizeBoardItem(item: BoardItem): BoardItem {
  const normalized = normalizeFields({ ...item });
  const clean: BoardItem = {
    id: normalized.id,
    projectId: normalized.projectId,
    kind: "task",
    title: normalized.title,
    body: normalized.body,
    status: normalized.status,
    workType: normalized.workType ?? "requirement",
    priority: normalized.priority,
    pinned: Boolean(normalized.pinned),
    due: normalized.due ?? null,
    tags: [...(normalized.tags ?? [])],
    source: normalized.source ?? null,
    parentId: normalized.parentId ?? null,
    poolId: normalized.poolId ?? null,
    repoId: normalized.repoId ?? null,
    completedAt: normalized.status === "done" ? (normalized.completedAt ?? null) : null,
    snapshot: normalized.snapshot ?? null,
    lastAutoTransition: normalized.lastAutoTransition ?? null,
    revision: normalized.revision,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
    deletedAt: normalized.deletedAt ?? null,
    historyCount: normalized.historyCount ?? 0,
  };

  if (normalized.origin) clean.origin = normalized.origin;
  if (normalized.lockedFields && normalized.lockedFields.length > 0) {
    clean.lockedFields = [...normalized.lockedFields];
  }
  if (normalized.lastActor) clean.lastActor = normalized.lastActor;
  if (normalized.autoSummary !== undefined) clean.autoSummary = normalized.autoSummary;
  if (normalized.reconcileCursor) clean.reconcileCursor = normalized.reconcileCursor;

  return clean;
}

export interface TaskColumnValues {
  id: string;
  board_id: string;
  position: number;
  kind: "task";
  title: string;
  body: string;
  status: TaskStatus;
  work_type: string;
  priority: string;
  pinned: number;
  due: string | null;
  pool_id: string | null;
  repo_id: string | null;
  parent_id: string | null;
  tags_json: string;
  locked_fields_json: string;
  last_actor: string | null;
  origin: string | null;
  auto_summary: string | null;
  snapshot_json: string | null;
  last_auto_transition_json: string | null;
  reconcile_cursor_json: string | null;
  source_json: string | null;
  history_keys_json: string;
  history_count: number;
  revision: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  deleted_at: string | null;
}

export function boardItemToTaskColumns(
  item: BoardItem,
  position: number,
  historyKeys: readonly string[],
): TaskColumnValues {
  return {
    id: item.id,
    board_id: item.projectId,
    position,
    kind: "task",
    title: item.title,
    body: item.body,
    status: item.status,
    work_type: item.workType ?? "requirement",
    priority: item.priority,
    pinned: item.pinned ? 1 : 0,
    due: item.due ?? null,
    pool_id: item.poolId ?? null,
    repo_id: item.repoId ?? null,
    parent_id: item.parentId ?? null,
    tags_json: JSON.stringify(item.tags ?? []),
    locked_fields_json: JSON.stringify(item.lockedFields ?? []),
    last_actor: item.lastActor ?? null,
    origin: item.origin ?? null,
    auto_summary: item.autoSummary ?? null,
    snapshot_json: item.snapshot ? JSON.stringify(item.snapshot) : null,
    last_auto_transition_json: item.lastAutoTransition ? JSON.stringify(item.lastAutoTransition) : null,
    reconcile_cursor_json: item.reconcileCursor ? JSON.stringify(item.reconcileCursor) : null,
    source_json: item.source ? JSON.stringify(item.source) : null,
    history_keys_json: JSON.stringify(historyKeys),
    history_count: item.historyCount ?? Math.min(10, historyKeys.length),
    revision: item.revision,
    created_at: item.createdAt,
    updated_at: item.updatedAt,
    completed_at: item.status === "done" ? (item.completedAt ?? null) : null,
    deleted_at: item.deletedAt ?? null,
  };
}

export function estimateTaskRowBytes(item: BoardItem, historyKeys: readonly string[]): number {
  return Buffer.byteLength(JSON.stringify(item)) + Buffer.byteLength(JSON.stringify(historyKeys)) + 20;
}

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
  if (target.poolId === undefined) target.poolId = null;
  if (target.repoId === undefined) target.repoId = null;
  if (target.snapshot === undefined) target.snapshot = null;
  else if (target.snapshot && typeof target.snapshot === "object") {
    target.snapshot = sanitizeTaskSnapshot(target.snapshot as TaskSnapshot);
  }
  if (target.lastAutoTransition === undefined) target.lastAutoTransition = null;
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
  // Strip NUL bytes and ASCII control characters so SQLite's C FTS5 parser can never truncate before the closing quote.
  const sanitized = term.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return `"${sanitized.replace(/"/g, '""')}"`;
}

export function rebuildFts(db: DatabaseSync): void {
  db.exec("DELETE FROM tasks_fts");
  const existing = db
    .prepare("SELECT rowid, board_id, id, title, body FROM tasks WHERE deleted_at IS NULL")
    .all() as Array<{ rowid: number | bigint; board_id: string; id: string; title: string; body: string }>;
  const insertFts = db.prepare(
    "INSERT INTO tasks_fts (rowid, board_id, item_id, title, body) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of existing) {
    insertFts.run(row.rowid, row.board_id, row.id, row.title, row.body);
  }
}

export function deleteFtsByRowid(
  db: DatabaseSync,
  boardId: string,
  itemId: string,
  rowid?: number | bigint | null,
  wasActive = true,
): void {
  if (rowid !== undefined && rowid !== null) {
    const res = db
      .prepare("DELETE FROM tasks_fts WHERE rowid = ? AND board_id = ? AND item_id = ?")
      .run(rowid, boardId, itemId);
    if (Number(res.changes) > 0 || !wasActive) return;
  }
  db.prepare("DELETE FROM tasks_fts WHERE board_id = ? AND item_id = ?").run(boardId, itemId);
}

export function syncFtsItem(
  db: DatabaseSync,
  boardId: string,
  item: Pick<BoardItem, "id" | "title" | "body" | "deletedAt">,
  options?: { rowid?: number | bigint | null; skipDelete?: boolean; wasActive?: boolean },
): void {
  let rowid = options?.rowid;
  if (rowid === undefined) {
    const row = db
      .prepare("SELECT rowid FROM tasks WHERE id = ?")
      .get(item.id) as { rowid: number | bigint } | undefined;
    rowid = row?.rowid ?? null;
  }
  if (!options?.skipDelete) {
    deleteFtsByRowid(db, boardId, item.id, rowid, options?.wasActive ?? true);
  }
  if (item.deletedAt === null) {
    if (rowid !== undefined && rowid !== null) {
      try {
        db.prepare("INSERT INTO tasks_fts (rowid, board_id, item_id, title, body) VALUES (?, ?, ?, ?, ?)").run(
          rowid,
          boardId,
          item.id,
          item.title,
          item.body,
        );
        return;
      } catch {
        // Rowid collision from out-of-band modification: realign `tasks_fts` 1:1 with `tasks.rowid`.
        rebuildFts(db);
        return;
      }
    }
    db.prepare("INSERT INTO tasks_fts (board_id, item_id, title, body) VALUES (?, ?, ?, ?)").run(
      boardId,
      item.id,
      item.title,
      item.body,
    );
  }
}

export function stripItem(item: StoredItem): BoardItem {
  const { historyKeys: _keys, ...clean } = item;
  return canonicalizeBoardItem(clean);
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

export function loadBoardItems(db: DatabaseSync, boardId: string): BoardItem[] {
  const rows = db
    .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE board_id = ? ORDER BY position ASC`)
    .all(boardId) as unknown as TaskRow[];
  return rows.map(taskRowToBoardItem);
}

export function loadStoredItems(db: DatabaseSync, boardId: string): StoredItem[] {
  const rows = db
    .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE board_id = ? ORDER BY position ASC`)
    .all(boardId) as unknown as TaskRow[];
  return rows.map(taskRowToStoredItem);
}

export function loadReceipts(db: DatabaseSync, boardId: string): ReceiptRecord[] {
  const rows = db
    .prepare("SELECT request_id, hash, stable_hash, entity_id FROM idempotency_receipts WHERE scope = ? ORDER BY seq ASC")
    .all(boardReceiptScope(boardId)) as Array<{
    request_id: string;
    hash: string;
    stable_hash: string | null;
    entity_id: string;
  }>;
  return rows.map(r => ({
    requestId: r.request_id,
    hash: r.hash,
    ...(r.stable_hash ? { stableHash: r.stable_hash } : {}),
    itemId: r.entity_id,
  }));
}

export function loadHistoryRows(
  db: DatabaseSync,
  _boardId: string,
  taskId: string,
): Array<{ version: NoteVersion; key: string; protected: boolean }> {
  const rows = db
    .prepare("SELECT version_key, version_json, protected FROM task_history WHERE task_id = ? ORDER BY seq ASC")
    .all(taskId) as Array<{ version_key: string; version_json: string; protected: number }>;
  return rows.map(r => ({ version: parseVersion(r.version_json), key: r.version_key, protected: r.protected === 1 }));
}
