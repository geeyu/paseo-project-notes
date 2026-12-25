import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { BoardStore } from "../server/store";
import { BoardStore as OldStore } from "./fixtures/v0_9/server/store";
import type { NoteFields, NoteVersion } from "../shared/schema";

const roots: string[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const fields = {
  kind: "task" as const,
  title: "兼容测试",
  body: "第一版完整正文",
  status: "todo" as const,
  priority: "normal" as const,
  pinned: false,
} satisfies NoteFields;
const projectId = "version-project";
const versionKey = (version: NoteVersion) => createHash("sha256").update(JSON.stringify(version)).digest("hex");

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "notes-version-")); roots.push(root);
  const old = new OldStore(root), store = new BoardStore(root);
  stores.push(store);
  const created = await old.write({ projectId, requestId: "legacy-create", operation: { type: "create", fields } });
  const second = await old.write({ projectId, requestId: "legacy-second", operation: { type: "create", fields: { ...fields, title: "另一条" } } });
  for (let revision = 1; revision <= 12; revision++) await old.write({ projectId, requestId: `legacy-edit-${revision}`, operation: { type: "update", id: created.itemId, expectedRevision: revision, fields: { body: `旧版正文 ${revision}` } } });
  await old.write({ projectId, requestId: "legacy-trash", operation: { type: "delete", id: second.itemId, expectedRevision: 1 } });
  const original = await old.read(projectId), file = join(root, store.boardFile(projectId));
  const historyFile = (id: string) => join(root, "history", `${store.boardFile(projectId).slice(0, -5)}.${id}.json`);
  return { root, old, store, original, file, historyFile, id: created.itemId };
}

describe("versioned external history migration to SQLite WAL", () => {
  it("migrates actual 0.9.0 output without losing a version and archives the legacy JSON safely", async () => {
    const { root, store, original, file } = await fixture();
    expect(JSON.parse(await readFile(file, "utf8")).version).toBe(1);
    const migrated = await store.read(projectId);
    for (const item of original.items) {
      expect(migrated.items.find(next => next.id === item.id)).toMatchObject({
        title: item.title, body: item.body, deletedAt: item.deletedAt, revision: item.revision, historyCount: item.history?.length ?? 0,
      });
      expect((await store.readHistory(projectId, item.id)).versions).toEqual(item.history ?? []);
    }
    // Original JSON is archived to legacy-json-backup/, and subsequent edits live cleanly in boards.sqlite.
    const backup = JSON.parse(await readFile(join(root, "legacy-json-backup", store.boardFile(projectId)), "utf8"));
    expect(backup.version).toBe(1);
    const reopened = new BoardStore(root);
    stores.push(reopened);
    expect((await reopened.read(projectId)).items).toEqual(migrated.items);
  });

  it.each(["missing", "empty"] as const)("recovers %s main-file references and count from legacy sidecar commitments during migration", async mode => {
    const { root, store, original, file, historyFile, id } = await fixture();
    const expected = original.items.find(item => item.id === id)!.history ?? [];
    const committedKeys = expected.map(versionKey);
    // Simulate a legacy v4 JSON + sidecar where main-file references were stripped before SQLite migration.
    const legacyDoc = JSON.parse(await readFile(file, "utf8"));
    legacyDoc.version = 4;
    for (const item of legacyDoc.items) {
      delete item.history;
      if (mode === "missing") { delete item.historyKeys; delete item.historyCount; }
      else { item.historyKeys = []; item.historyCount = 0; }
    }
    await mkdir(join(root, "history"), { recursive: true });
    await writeFile(historyFile(id), JSON.stringify({ projectId, itemId: id, versions: expected, protectedKeys: committedKeys, committedKeys }));
    await writeFile(file, JSON.stringify(legacyDoc));

    expect((await store.read(projectId)).items.find(item => item.id === id)?.historyCount).toBe(10);
    expect((await store.readHistory(projectId, id)).versions).toEqual(expected);
    const revision = original.items.find(item => item.id === id)!.revision;
    await store.write({ projectId, requestId: "after-repaired-keys", operation: { type: "update", id, expectedRevision: revision, fields: { body: "继续编辑" } } });
    // Protected originals remain retained in item_history while readHistory exposes latest 10.
    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    const storedVersions = (db.prepare("SELECT version_json FROM item_history WHERE project_id = ? AND item_id = ?").all(projectId, id) as Array<{ version_json: string }>)
      .map(row => JSON.parse(row.version_json));
    db.close();
    expect(storedVersions).toEqual(expect.arrayContaining(expected));
    expect((await store.readHistory(projectId, id)).versions.slice(0, -1)).toEqual(expected.slice(1));
  });

  it("upgrades legacy v1 boards without embedded history, including sidecars produced by the initial external format", async () => {
    const { root, original, file, historyFile, id } = await fixture();
    const expected = original.items.find(item => item.id === id)!.history ?? [];
    const expectedKeys = expected.map(versionKey);
    const doc = JSON.parse(await readFile(file, "utf8"));
    doc.version = 1;
    for (const item of doc.items) {
      delete item.history;
      if (item.id === id) { item.historyKeys = expectedKeys; item.historyCount = expectedKeys.length; }
    }
    await mkdir(join(root, "history"), { recursive: true });
    await writeFile(file, JSON.stringify(doc));
    await writeFile(historyFile(id), JSON.stringify({ projectId, itemId: id, versions: expected, protectedKeys: expectedKeys }));

    const migrated = new BoardStore(root);
    stores.push(migrated);
    await migrated.readAll();
    expect((await migrated.readHistory(projectId, id)).versions).toEqual(expected);
  });
});
