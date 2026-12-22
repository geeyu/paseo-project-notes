import { afterEach, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoardStore } from "../server/store";
import { type NoteFields, type NoteVersion } from "../shared/schema";

const roots: string[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const fields: NoteFields = { kind: "task", title: "现有手记", body: "现有正文", status: "todo", priority: "normal", pinned: false };
const projectId = "migration-project", now = "2026-10-01T00:00:00.000Z";
const versionKey = (version: NoteVersion) => createHash("sha256").update(JSON.stringify(version)).digest("hex");

async function fixture(count = 2) {
  const root = await mkdtemp(join(tmpdir(), "notes-history-migration-")); roots.push(root);
  const store = new BoardStore(root), file = join(root, store.boardFile(projectId));
  stores.push(store);
  const items = Array.from({ length: count }, (_, index) => ({
    ...fields, id: randomUUID(), projectId, revision: 11,
    createdAt: now, updatedAt: now, deletedAt: index ? now : null,
    history: Array.from({ length: 10 }, (_, version) => ({
      ...fields, title: `手记 ${index} 第 ${version + 1} 版`, body: `完整正文 ${index} / ${version} \n` + "历".repeat(1000),
      revision: version + 1, updatedAt: now, deletedAt: null,
    })),
  }));
  const original = JSON.stringify({ version: 1, projectId, revision: 22, items, receipts: [{ requestId: "retained-receipt", hash: "original-hash", itemId: items[0]!.id }] }, null, 2) + "\n";
  await writeFile(file, original);
  return { root, store, file, items, original, historyFile: (id: string) => join(root, "history", `${basename(file, ".json")}.${id}.json`) };
}

describe("durable history migration to SQLite WAL", () => {
  it("migrates legacy v1 embedded history atomically, preserves receipts, backs up JSON, and is idempotent under concurrent readers", async () => {
    const { root, store, items } = await fixture();
    const other = new BoardStore(root);
    stores.push(other);
    const [a, b] = await Promise.all([store.read(projectId), other.read(projectId)]);
    expect(a).toEqual(b);
    expect(a.items.every(item => !("history" in item) && !("historyKeys" in item) && item.historyCount === 10)).toBe(true);
    for (const item of items) {
      expect((await store.readHistory(projectId, item.id)).versions).toEqual(item.history);
    }
    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    const receipts = db.prepare("SELECT request_id, hash, item_id FROM receipts WHERE project_id = ?").all(projectId);
    expect(receipts).toEqual([{ request_id: "retained-receipt", hash: "original-hash", item_id: items[0]!.id }]);
    const protectedCount = (db.prepare("SELECT COUNT(*) AS c FROM item_history WHERE project_id = ? AND protected = 1").get(projectId) as { c: number }).c;
    expect(protectedCount).toBe(20);
    db.close();
    expect((await stat(store.dbPath)).mode & 0o777).toBe(0o600);
    const backup = JSON.parse(await readFile(join(root, "legacy-json-backup", store.boardFile(projectId)), "utf8"));
    expect(backup.version).toBe(1);
    const third = new BoardStore(root);
    stores.push(third);
    expect(await third.readAll()).toEqual([a]);
  });

  it("preserves legacy history when a legacy sidecar is invalid rather than treating it as empty", async () => {
    const { store, root, file, original, items, historyFile } = await fixture();
    await mkdir(join(root, "history")); await writeFile(historyFile(items[0]!.id), "broken history");
    await expect(store.read(projectId)).rejects.toThrow(/修改快照文件校验失败/);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await readFile(historyFile(items[0]!.id), "utf8")).toBe("broken history");
  });

  it.each(["missing", "partial"] as const)("reports %s committed history instead of silently replacing it", async mode => {
    const { store, items } = await fixture(1), id = items[0]!.id;
    await store.read(projectId);
    const db = new DatabaseSync(store.dbPath);
    if (mode === "missing") {
      db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ?").run(projectId, id);
    } else {
      const lastKey = versionKey(items[0]!.history.at(-1)!);
      db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ? AND version_key = ?").run(projectId, id, lastKey);
    }
    db.close();

    const readable = await store.readHistory(projectId, id);
    expect(readable).toMatchObject({ missing: true, missingCount: mode === "missing" ? 10 : 1, itemRevision: 11 });
    expect(readable.versions).toHaveLength(mode === "missing" ? 0 : 9);
    await expect(store.write({ projectId, requestId: "missing-history-edit", operation: { type: "update", id, expectedRevision: 11, fields: { body: "新正文" } } })).rejects.toThrow(/修改快照文件缺失/);
  });

  it.each(["missing", "partial"] as const)("repairs %s history only after an explicit version-checked request and preserves every available body", async mode => {
    const { store, items } = await fixture(1), id = items[0]!.id;
    const before = (await store.read(projectId)).items[0]!;
    const expectedRemaining = mode === "missing" ? [] : items[0]!.history.slice(0, -1);
    const db = new DatabaseSync(store.dbPath);
    if (mode === "missing") {
      db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ?").run(projectId, id);
    } else {
      const lastKey = versionKey(items[0]!.history.at(-1)!);
      db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ? AND version_key = ?").run(projectId, id, lastKey);
    }
    db.close();

    const status = await store.readHistory(projectId, id);
    expect(status.missing).toBe(true);
    await expect(store.write({ projectId, requestId: "stale-explicit-repair", operation: { type: "repairHistory", id, expectedRevision: 10 } })).rejects.toThrow(/另一台设备/);
    const request = { projectId, requestId: "confirmed-repair", operation: { type: "repairHistory" as const, id, expectedRevision: status.itemRevision } };
    const result = await store.write(request), repaired = result.board.items[0]!;
    expect(repaired).toMatchObject({ ...before, revision: before.revision + 1, updatedAt: expect.any(String), historyCount: expectedRemaining.length });
    expect(await store.readHistory(projectId, id)).toMatchObject({ missing: false, missingCount: 0, itemRevision: 12, versions: expectedRemaining });
    expect((await store.write(request)).replayed).toBe(true);
    const edited = await store.write({ projectId, requestId: "edit-after-repair", operation: { type: "update", id, expectedRevision: 12, fields: { body: "恢复编辑能力" } } });
    expect(edited.board.items[0]!.body).toBe("恢复编辑能力");
    expect((await store.readHistory(projectId, id)).versions.at(-1)).toMatchObject({ body: before.body, revision: 12 });
  });

  it("can repair a trashed note while preserving existing versions", async () => {
    const { store, items } = await fixture(2), id = items[1]!.id;
    await store.read(projectId);
    const db = new DatabaseSync(store.dbPath);
    const lastKey = versionKey(items[1]!.history.at(-1)!);
    db.prepare("DELETE FROM item_history WHERE project_id = ? AND item_id = ? AND version_key = ?").run(projectId, id, lastKey);
    db.close();
    const result = await store.write({ projectId, requestId: "repair-trash-history", operation: { type: "repairHistory", id, expectedRevision: 11 } });
    expect(result.board.items.find(item => item.id === id)).toMatchObject({ deletedAt: now, body: fields.body, revision: 12, historyCount: 9 });
  });

  it.each(["missing", "empty"] as const)("honors legacy pendingHistory intent during migration even when item references are %s", async mode => {
    const { root, store, file, items, historyFile } = await fixture(1), id = items[0]!.id;
    const versions = items[0]!.history;
    const keys = versions.map(versionKey);
    const doc = JSON.parse(await readFile(file, "utf8"));
    doc.version = 4;
    delete doc.items[0].history;
    if (mode === "missing") { delete doc.items[0].historyKeys; delete doc.items[0].historyCount; }
    else { doc.items[0].historyKeys = []; doc.items[0].historyCount = 0; }
    doc.pendingHistory = [{ itemId: id, keys }];
    await mkdir(join(root, "history"), { recursive: true });
    await writeFile(historyFile(id), JSON.stringify({ projectId, itemId: id, versions, protectedKeys: keys, committedKeys: keys.slice(0, -1) }));
    await writeFile(file, JSON.stringify(doc));

    const recovered = await store.readHistory(projectId, id);
    expect(recovered.versions).toEqual(versions);
    expect(recovered.missing).toBe(false);
  });

  it("keeps an explicit empty legacy pendingHistory repair intent during migration instead of reviving old sidecar keys", async () => {
    const { root, store, file, items, historyFile } = await fixture(1), id = items[0]!.id;
    const doc = JSON.parse(await readFile(file, "utf8"));
    doc.version = 4;
    delete doc.items[0].history;
    delete doc.items[0].historyKeys;
    delete doc.items[0].historyCount;
    doc.pendingHistory = [{ itemId: id, keys: [] }];
    await mkdir(join(root, "history"), { recursive: true });
    await writeFile(historyFile(id), JSON.stringify({ projectId, itemId: id, versions: [], protectedKeys: [], committedKeys: items[0]!.history.map(versionKey) }));
    await writeFile(file, JSON.stringify(doc));

    expect(await store.readHistory(projectId, id)).toMatchObject({ versions: [], missing: false, missingCount: 0, itemRevision: 11 });
    expect((await store.read(projectId)).items[0]!.body).toBe(fields.body);
  });

  it("protects migrated originals while bounding subsequent history and excluding bodies from reads and writes", async () => {
    const { store, items } = await fixture(1), id = items[0]!.id;
    await store.read(projectId);
    for (let revision = 11; revision < 35; revision++) {
      const result = await store.write({ projectId, requestId: `content-edit-${revision}`, operation: { type: "update", id, expectedRevision: revision, fields: { body: `正文 ${revision}` } } });
      expect(result.board.items[0]).not.toHaveProperty("history");
      expect(result.board.items[0]).not.toHaveProperty("historyKeys");
    }
    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    const saved = (db.prepare("SELECT version_json FROM item_history WHERE project_id = ? AND item_id = ?").all(projectId, id) as Array<{ version_json: string }>)
      .map(row => JSON.parse(row.version_json) as NoteVersion);
    db.close();
    expect(saved).toEqual(expect.arrayContaining(items[0]!.history));
    expect(saved.length).toBeLessThanOrEqual(20); // 10 protected originals + latest 10 committed versions
    expect((await store.readHistory(projectId, id)).versions.map(version => version.revision)).toEqual([25, 26, 27, 28, 29, 30, 31, 32, 33, 34]);
    expect(JSON.stringify(await store.readEntries())).not.toContain("完整正文");
  });

  it("keeps content versions through status, priority, pin, delete and restore changes", async () => {
    const { store, items } = await fixture(1), id = items[0]!.id;
    for (const [index, changes] of [{ status: "doing" as const }, { pinned: true }, { priority: "high" as const }].entries()) {
      await store.write({ projectId, requestId: `metadata-update-${index}`, operation: { type: "update", id, expectedRevision: 11 + index, fields: changes } });
    }
    await store.write({ projectId, requestId: "metadata-delete", operation: { type: "delete", id, expectedRevision: 14 } });
    await store.write({ projectId, requestId: "metadata-restore", operation: { type: "restore", id, expectedRevision: 15 } });
    expect((await store.readHistory(projectId, id)).versions).toEqual(items[0]!.history);
  });

  it("drains legacy removedIds receipts on migration without deleting restored active notes or unrelated history files", async () => {
    const { root, store, items, file, historyFile } = await fixture(1), id = items[0]!.id;
    const unrelatedId = randomUUID(), staleId = randomUUID();
    await mkdir(join(root, "history"), { recursive: true });
    await writeFile(historyFile(unrelatedId), "unrelated backup history");
    await writeFile(historyFile(staleId), "stale deleted history");
    const board = JSON.parse(await readFile(file, "utf8"));
    board.receipts.push({ requestId: "old-delete-receipt", hash: "hash", itemId: id, removedIds: [id, staleId] });
    await writeFile(file, JSON.stringify(board));
    await store.readAll();
    expect((await store.readHistory(projectId, id)).versions).toEqual(items[0]!.history);
    expect(await readFile(historyFile(unrelatedId), "utf8")).toBe("unrelated backup history");
    await expect(stat(historyFile(staleId))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("still trashes, permanently deletes and empties a full board with revision checks, replay, and atomic history cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "notes-history-capacity-")); roots.push(root);
    const store = new BoardStore(root, { maxFileBytes: 4000 });
    stores.push(store);
    const created = await store.write({ projectId, requestId: "full-board-create", operation: { type: "create", fields: { ...fields, body: "x".repeat(1500) } } });
    await store.write({ projectId, requestId: "full-board-edit", operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { body: "y".repeat(1500) } } });
    await expect(store.write({ projectId, requestId: "full-board-refused", operation: { type: "create", fields: { ...fields, body: "x".repeat(1500) } } })).rejects.toThrow(/存储上限/);
    await expect(store.write({ projectId, requestId: "purge-needs-trash", operation: { type: "purge", id: created.itemId, expectedRevision: 2 } })).rejects.toThrow(/先把这条记录移入回收站/);
    const deleted = await store.write({ projectId, requestId: "x".repeat(160), operation: { type: "delete", id: created.itemId, expectedRevision: 2 } });
    expect(deleted.board.items[0]!.deletedAt).not.toBeNull();
    await expect(store.write({ projectId, requestId: "stale-empty-trash", operation: { type: "emptyTrash", expectedRevision: deleted.board.revision - 1 } })).rejects.toThrow(/重新确认/);
    const input = { projectId, requestId: "empty-trash-now", operation: { type: "emptyTrash" as const, expectedRevision: deleted.board.revision } };
    expect((await store.write(input)).board.items).toEqual([]);
    expect((await store.write(input)).replayed).toBe(true);

    // Atomic transaction deleted all item_history rows for emptied notes.
    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    expect((db.prepare("SELECT COUNT(*) AS c FROM item_history WHERE project_id = ?").get(projectId) as { c: number }).c).toBe(0);
    db.close();

    const another = await store.write({ projectId, requestId: "create-after-cleanup", operation: { type: "create", fields } });
    await store.write({ projectId, requestId: "trash-after-cleanup", operation: { type: "delete", id: another.itemId, expectedRevision: 1 } });
    const purge = { projectId, requestId: "purge-after-cleanup", operation: { type: "purge" as const, id: another.itemId, expectedRevision: 2 } };
    expect((await store.write(purge)).board.items).toEqual([]); expect((await store.write(purge)).replayed).toBe(true);
    await expect(store.readHistory(projectId, another.itemId)).rejects.toThrow(/已不存在/);
    expect((await readdir(root)).filter(name => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  });
});
