import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";

const directories: string[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-import-"));
  directories.push(root);
  const store = new BoardStore(root);
  stores.push(store);
  return { root, store };
}
const fields = { kind: "task" as const, title: "迁移后验证", body: "synthetic fixture", status: "todo" as const, priority: "normal" as const, pinned: false };

describe("SQLite WAL board storage invariants", () => {
  it("reads existing board data after constructing a fresh store with the same data root", async () => {
    const { root, store } = await fixture();
    const created = await store.write({ projectId: "project-a", requestId: "migration-create-1", operation: { type: "create", fields } });
    const fresh = new BoardStore(root);
    stores.push(fresh);
    const board = await fresh.read("project-a");
    expect(board.items[0]?.id).toBe(created.itemId);
    expect(board.items[0]?.body).toBe("synthetic fixture");
    expect((await fresh.readAll()).map(b => b.projectId)).toEqual(["project-a"]);
  });

  it("keeps project isolation, retry receipts and optimistic revisions", async () => {
    const { root, store } = await fixture();
    const input = { projectId: "project-a", requestId: "migration-create-2", operation: { type: "create" as const, fields } };
    const created = await store.write(input);
    const other = new BoardStore(root);
    stores.push(other);
    const replay = await other.write(input);
    expect(replay.replayed).toBe(true);
    expect(replay.itemId).toBe(created.itemId);
    expect((await store.read("project-b")).items).toHaveLength(0);
    await store.write({ projectId: "project-a", requestId: "migration-update-1", operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { status: "done" } } });
    await expect(store.write({ projectId: "project-a", requestId: "migration-stale-1", operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { title: "stale" } } })).rejects.toThrow(/另一台设备/);
  });

  it("serializes writers from independent store instances via SQLite WAL without leaving lock or temp files", async () => {
    const { root } = await fixture();
    const writers = Array.from({ length: 6 }, () => {
      const s = new BoardStore(root);
      stores.push(s);
      return s;
    });
    await Promise.all(writers.map((store, i) => store.write({ projectId: "project-a", requestId: `concurrent-${i}`, operation: { type: "create", fields: { ...fields, title: `并发 ${i}` } } })));
    const reader = new BoardStore(root);
    stores.push(reader);
    const board = await reader.read("project-a");
    expect(board.items).toHaveLength(6);
    expect(board.revision).toBe(6);
    expect((await readdir(root)).filter(name => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  });

  it("preserves recycle-bin behavior and never overwrites corrupt database or legacy JSON files on read", async () => {
    const { root, store } = await fixture();
    const created = await store.write({ projectId: "project-a", requestId: "migration-create-3", operation: { type: "create", fields } });
    const deleted = await store.write({ projectId: "project-a", requestId: "migration-delete-1", operation: { type: "delete", id: created.itemId, expectedRevision: 1 } });
    expect(deleted.board.items[0]?.deletedAt).not.toBeNull();
    const restored = await store.write({ projectId: "project-a", requestId: "migration-restore-1", operation: { type: "restore", id: created.itemId, expectedRevision: 2 } });
    expect(restored.board.items[0]?.deletedAt).toBeNull();

    // Corrupt SQLite database file after closing the writer.
    const dbPath = store.dbPath;
    store.close();
    await writeFile(dbPath, "broken-board");
    const corruptReader = new BoardStore(root);
    stores.push(corruptReader);
    await expect(corruptReader.read("project-a")).rejects.toThrow(/保留原文件/);
    expect(await readFile(dbPath, "utf8")).toBe("broken-board");

    // Corrupt legacy JSON file in a separate root is also preserved untouched.
    const legacyRoot = await mkdtemp(join(tmpdir(), "project-notes-corrupt-json-"));
    directories.push(legacyRoot);
    const legacyStore = new BoardStore(legacyRoot);
    stores.push(legacyStore);
    const legacyFile = join(legacyRoot, legacyStore.boardFile("project-a"));
    await writeFile(legacyFile, "broken-legacy-json");
    await expect(legacyStore.read("project-a")).rejects.toThrow(/保留原文件/);
    expect(await readFile(legacyFile, "utf8")).toBe("broken-legacy-json");
  });
});
