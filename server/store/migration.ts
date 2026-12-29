import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import type { NoteVersion } from "../../shared/schema";
import { t } from "../../shared/text";
import { sanitizeLegacyParents } from "./hierarchy";
import {
  BOARD_FILE,
  BoardTooLarge,
  MAX_RECEIPTS,
  boardFileName,
  boardToken,
  compactBoardBytes,
  documentSchema,
  historySchema,
  missing,
  normalizeFields,
  stripItem,
  versionKey,
  type BoardDocument,
  type ReceiptRecord,
  type SkippedBoard,
  type StoreErrorMessages,
} from "./schema";

export interface LegacyMigrationContext {
  root: string;
  maxFileBytes: number;
  names: Map<string, string>;
  onBoardImported(projectId: string, fileName: string): void;
  onRootMissing(): void;
  openDb(create: boolean, messages: StoreErrorMessages): Promise<DatabaseSync | null>;
  runBusyRetry<T>(fn: () => T, db?: DatabaseSync | null): Promise<T>;
  withTx<T>(db: DatabaseSync, fn: () => T): Promise<T>;
  markLegacyMigrated(db: DatabaseSync | null): Promise<void>;
  isLegacyMigrated(): boolean;
  currentDb(): DatabaseSync | null;
}

export function historyFilePath(root: string, projectId: string, itemId: string): string {
  return path.join(root, "history", `${boardFileName(projectId).slice(0, -5)}.${itemId}.json`);
}

export async function readLegacyHistory(
  root: string,
  projectId: string,
  itemId: string,
): Promise<z.infer<typeof historySchema>> {
  let raw: string;
  try {
    raw = await readFile(historyFilePath(root, projectId, itemId), "utf8");
  } catch (error) {
    if (missing(error)) return { projectId, itemId, versions: [], protectedKeys: [] };
    throw error;
  }
  try {
    const saved = historySchema.parse(JSON.parse(raw));
    if (saved.projectId !== projectId || saved.itemId !== itemId) throw new Error("history mismatch");
    return saved;
  } catch {
    throw new Error(t("serverStore.invalidHistory"));
  }
}

export async function archiveLegacyFile(root: string, source: string, relativeDest: string): Promise<void> {
  const dest = path.join(root, "legacy-json-backup", relativeDest);
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  await rename(source, dest).catch(error => {
    if (!missing(error)) throw error;
  });
}

/**
 * Imports one legacy `<sha256>.json` board file (v1–v4) + its `history/*.json` sidecars into `boards.sqlite`
 * inside a single ACID transaction, then moves the migrated JSON files to `legacy-json-backup/`.
 */
export async function importLegacyBoardFile(
  ctx: LegacyMigrationContext,
  fileName: string,
  messages: StoreErrorMessages,
): Promise<void> {
  const fullPath = path.join(ctx.root, fileName);
  let raw: string;
  try {
    const handle = await open(fullPath, "r");
    try {
      const size = (await handle.stat()).size;
      if (size > ctx.maxFileBytes) throw new BoardTooLarge(messages.tooLarge, size);
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }

  const contentSha = createHash("sha256").update(raw).digest("hex");
  const db = (await ctx.openDb(true, messages))!;
  const already = await ctx.runBusyRetry(
    () =>
      db.prepare("SELECT content_sha256 FROM migrated_files WHERE file_name = ?").get(fileName) as
        | { content_sha256: string }
        | undefined,
    db,
  );
  if (already?.content_sha256 === contentSha) {
    await archiveLegacyFile(ctx.root, fullPath, fileName);
    return;
  }

  let doc: BoardDocument;
  try {
    doc = documentSchema.parse(JSON.parse(raw));
    if (boardFileName(doc.projectId) !== fileName) throw new Error("project mismatch");
  } catch {
    throw new Error(messages.invalid);
  }

  const pendingMap = new Map<string, string[] | "legacy">();
  for (const pending of doc.pendingHistory ?? []) {
    if (typeof pending === "string") pendingMap.set(pending, "legacy");
    else pendingMap.set(pending.itemId, pending.keys);
  }

  const historyDir = path.join(ctx.root, "history");
  const prefix = `${fileName.slice(0, -5)}.`;
  const historyNames = new Set(await readdir(historyDir).catch(e => (missing(e) ? [] : Promise.reject(e))));
  const itemHistories = new Map<
    string,
    { versions: NoteVersion[]; protectedKeys: Set<string>; keys: string[]; sidecarName: string | null }
  >();

  for (const item of doc.items) {
    const sidecarName = `${prefix}${item.id}.json`;
    const hasSidecar = historyNames.has(sidecarName);
    const saved = hasSidecar
      ? await readLegacyHistory(ctx.root, doc.projectId, item.id)
      : { projectId: doc.projectId, itemId: item.id, versions: [], protectedKeys: [] };
    const embedded = item.history ?? [];
    const pending = pendingMap.get(item.id);
    if (
      pending === "legacy"
      && (item.historyKeys === undefined || (item.historyKeys.length === 0 && saved.committedKeys?.length))
    ) {
      throw new Error(t("serverStore.incompleteCommit"));
    }
    const merged = [...new Map([...saved.versions, ...embedded].map(version => [versionKey(version), version])).values()];
    let keys: string[];
    if (Array.isArray(pending)) {
      keys = [...new Set(pending)];
    } else {
      const prior = item.historyKeys?.length
        ? item.historyKeys
        : saved.committedKeys ?? item.historyKeys ?? saved.protectedKeys;
      keys = [...new Set([...prior, ...embedded.map(versionKey)])];
    }
    const protectedKeys = new Set([...saved.protectedKeys, ...embedded.map(versionKey)]);
    itemHistories.set(item.id, { versions: merged, protectedKeys, keys, sidecarName: hasSidecar ? sidecarName : null });

    item.historyKeys = keys;
    item.historyCount = Math.min(10, keys.length);
    delete item.history;
    normalizeFields(item);
    if (item.status === "done" && !item.completedAt) item.completedAt = item.updatedAt;
    else if (item.status !== "done" && item.completedAt != null) item.completedAt = null;
  }
  sanitizeLegacyParents(doc.items);

  const presentIds = new Set(doc.items.map(item => item.id));
  const removedIds = [...new Set(doc.receipts.flatMap(r => r.removedIds ?? []))].filter(id => !presentIds.has(id));
  const cleanReceipts: ReceiptRecord[] = doc.receipts
    .slice(-MAX_RECEIPTS)
    .map(({ requestId, hash, stableHash, itemId }) => ({
      requestId,
      hash,
      ...(stableHash ? { stableHash } : {}),
      itemId,
    }));

  const cleanItems = doc.items.map(stripItem);
  const token = boardToken(doc.projectId, doc.revision, cleanItems);
  const approxBytes = compactBoardBytes(doc.projectId, doc.revision, doc.items, cleanReceipts);
  const nowIso = new Date().toISOString();

  await ctx.withTx(db, () => {
    const recheck = db
      .prepare("SELECT content_sha256 FROM migrated_files WHERE file_name = ?")
      .get(fileName) as { content_sha256: string } | undefined;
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
      insertItem.run(
        doc.projectId,
        item.id,
        position,
        JSON.stringify(clean),
        JSON.stringify(item.historyKeys ?? []),
        item.deletedAt,
        item.updatedAt,
      );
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

    db.prepare("INSERT OR REPLACE INTO migrated_files (file_name, content_sha256, migrated_at) VALUES (?, ?, ?)").run(
      fileName,
      contentSha,
      nowIso,
    );
  });

  ctx.onBoardImported(doc.projectId, fileName);

  // Archive original JSON and migrated sidecars cleanly after commit.
  await archiveLegacyFile(ctx.root, fullPath, fileName);
  for (const hist of itemHistories.values()) {
    if (hist.sidecarName) {
      await archiveLegacyFile(ctx.root, path.join(historyDir, hist.sidecarName), path.join("history", hist.sidecarName));
    }
  }
  for (const removedId of removedIds) {
    await unlink(historyFilePath(ctx.root, doc.projectId, removedId)).catch(e => {
      if (!missing(e)) throw e;
    });
  }
}

export async function ensureLegacyProjectImported(
  ctx: LegacyMigrationContext,
  projectId: string,
  messages: StoreErrorMessages,
): Promise<void> {
  if (ctx.isLegacyMigrated()) return;
  if (!ctx.currentDb()) {
    await ctx.openDb(false, messages);
    if (ctx.isLegacyMigrated()) return;
  }
  const fileName = boardFileName(projectId);
  const exists = await stat(path.join(ctx.root, fileName)).then(
    () => true,
    e => (missing(e) ? false : Promise.reject(e)),
  );
  if (exists) await importLegacyBoardFile(ctx, fileName, messages);
}

export async function syncLegacyBoardFiles(
  ctx: LegacyMigrationContext,
  messages: StoreErrorMessages,
): Promise<{ rootMissing: boolean; unavailable: SkippedBoard[] }> {
  if (ctx.isLegacyMigrated()) return { rootMissing: false, unavailable: [] };
  let files;
  try {
    files = await readdir(ctx.root, { withFileTypes: true });
  } catch (e) {
    if (missing(e)) {
      ctx.onRootMissing();
      return { rootMissing: true, unavailable: [] };
    }
    throw e;
  }

  const unavailable: SkippedBoard[] = [];
  const legacyNames = files
    .filter(file => file.isFile() && BOARD_FILE.test(file.name))
    .map(file => file.name)
    .sort();
  for (const name of legacyNames) {
    try {
      await importLegacyBoardFile(ctx, name, messages);
    } catch (error) {
      if (error instanceof BoardTooLarge) {
        unavailable.push({ file: name, projectId: ctx.names.get(name) ?? null, bytes: error.bytes, reason: "file" });
        continue;
      }
      throw error;
    }
  }
  if (unavailable.length === 0) {
    const db = ctx.currentDb() ?? (await ctx.openDb(false, messages));
    if (db) await ctx.markLegacyMigrated(db);
  }
  return { rootMissing: false, unavailable };
}
