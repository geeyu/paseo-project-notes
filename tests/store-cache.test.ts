import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoardStore } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";
import type { NoteFields } from "../shared/board";

const directories: string[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

const fields: NoteFields = { kind: "task", title: "缓存", body: "正文", status: "todo", priority: "normal", pinned: false };
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-cache-"));
  directories.push(root);
  const store = new BoardStore(root);
  stores.push(store);
  return { root, store };
}

describe("BoardStore read cache", () => {
  it("reuses parsed boards while their stored tokens are unchanged", async () => {
    const { store } = await fixture();
    await store.write({ projectId: "project-a", requestId: "cache-create-1", operation: { type: "create", fields } });
    await store.write({ projectId: "project-b", requestId: "cache-create-2", operation: { type: "create", fields } });
    const first = (await store.readEntries()).entries;
    const second = (await store.readEntries()).entries;
    expect(second.map(entry => entry.snapshot.projectId)).toEqual(["project-a", "project-b"]);
    // Same objects: nothing was re-hydrated.
    expect(second[0]!.snapshot).toBe(first[0]!.snapshot);
    expect(second[1]!.snapshot).toBe(first[1]!.snapshot);
    expect(await store.read("project-a")).toBe(first[0]!.snapshot);
  });

  it("sees writes from its own process, another store instance (the CLI) and direct SQLite edits", async () => {
    const { root, store } = await fixture();
    const created = await store.write({ projectId: "project-a", requestId: "cache-own-1", operation: { type: "create", fields } });
    const before = (await store.readEntries()).entries;
    // Another process writes through its own store via SQLite WAL.
    const other = new BoardStore(root);
    stores.push(other);
    await other.write({
      projectId: "project-a",
      requestId: "cache-other-1",
      operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { status: "doing" } },
    });
    const afterOther = (await store.readEntries()).entries;
    expect(afterOther[0]!.token).not.toBe(before[0]!.token);
    expect(afterOther[0]!.snapshot.items[0]!.status).toBe("doing");
    // Own writes update the cached copy immediately.
    await store.write({
      projectId: "project-a",
      requestId: "cache-own-2",
      operation: { type: "update", id: created.itemId, expectedRevision: 2, fields: { status: "done" } },
    });
    expect((await store.read("project-a")).items[0]!.status).toBe("done");
  });

  it("detects an external SQLite database edit and invalidates cached snapshots", async () => {
    const { store } = await fixture();
    await store.write({
      projectId: "project-a",
      requestId: "cache-inplace-1",
      operation: { type: "create", fields: { ...fields, title: "AAAA" } },
    });
    const before = (await store.readEntries()).entries;
    const raw = new DatabaseSync(store.dbPath);
    raw.prepare("UPDATE tasks SET title = ? WHERE board_id = ?").run("BBBB", "project-a");
    raw.prepare("UPDATE boards SET token = ? WHERE project_id = ?").run("manual-token-001", "project-a");
    raw.close();
    const after = (await store.readEntries()).entries;
    expect(after[0]!.token).not.toBe(before[0]!.token);
    expect(after[0]!.snapshot.items[0]!.title).toBe("BBBB");
  });

  it("never caches a failed read: a repaired database file is served again", async () => {
    const { store } = await fixture();
    await store.write({ projectId: "project-a", requestId: "cache-corrupt-1", operation: { type: "create", fields } });
    const dbPath = store.dbPath;
    store.close();
    closeUnifiedDb();
    const good = await readFile(dbPath);
    await writeFile(dbPath, "{ broken");
    await expect(store.readAll()).rejects.toThrow(/不会把读取失败当作空看板/);
    await expect(store.read("project-a")).rejects.toThrow(/保留原文件/);
    expect(await readFile(dbPath, "utf8")).toBe("{ broken");
    await writeFile(dbPath, good);
    expect((await store.readAll())[0]!.items).toHaveLength(1);
  });

  it("leaves a board over the per-board limit out of the overview and keeps the others", async () => {
    const { store } = await fixture();
    await store.write({ projectId: "project-a", requestId: "cache-size-1", operation: { type: "create", fields } });
    await store.write({ projectId: "project-b", requestId: "cache-size-2", operation: { type: "create", fields } });

    const raw = new DatabaseSync(store.dbPath);
    raw.prepare("UPDATE boards SET approx_bytes = ? WHERE project_id = ?").run(33 * 1024 * 1024, "project-a");
    raw.close();

    const overview = await store.readEntries();
    expect(overview.entries.map(entry => entry.snapshot.projectId)).toEqual(["project-b"]);
    expect(overview.unavailable).toContainEqual({
      file: store.boardFile("project-a"),
      projectId: "project-a",
      bytes: 33 * 1024 * 1024,
      reason: "file",
    });
    expect((await store.readAll()).map(board => board.projectId)).toEqual(["project-b"]);
    await expect(store.read("project-a")).rejects.toThrow(/记录文件过大/);
    await expect(
      store.write({ projectId: "project-a", requestId: "cache-size-3", operation: { type: "create", fields } }),
    ).rejects.toThrow(/记录文件过大/);
  });

  it("fills the overview budget smallest board first and leaves out what does not fit", async () => {
    const { root } = await fixture();
    const writer = new BoardStore(root);
    const bytes: Record<string, number> = {};
    stores.push(writer);
    for (const [projectId, length] of [["project-small", 100], ["project-medium", 3_000], ["project-large", 9_000]] as const) {
      await writer.write({
        projectId,
        requestId: `cache-total-${projectId}`,
        operation: { type: "create", fields: { ...fields, body: "正".repeat(length) } },
      });
      bytes[projectId] = await writer.boardBytes(projectId);
    }
    const store = new BoardStore(root, { maxTotalBytes: bytes["project-small"]! + bytes["project-large"]! + 10 });
    stores.push(store);
    const overview = await store.readEntries();
    expect(overview.entries.map(entry => entry.snapshot.projectId)).toEqual(["project-medium", "project-small"]);
    expect(overview.unavailable).toEqual([
      { file: store.boardFile("project-large"), projectId: "project-large", bytes: bytes["project-large"], reason: "total" },
    ]);
    // Only the overview is limited: the board itself still reads and writes.
    expect((await store.read("project-large")).items).toHaveLength(1);
    // With room again (medium board removed), large board returns to overview.
    const raw = new DatabaseSync(store.dbPath);
    raw.prepare("DELETE FROM boards WHERE project_id = ?").run("project-medium");
    raw.close();
    expect((await store.readEntries()).entries.map(entry => entry.snapshot.projectId)).toEqual([
      "project-large",
      "project-small",
    ]);
  });

  it("drops boards when storage disappears and ignores foreign files", async () => {
    const { root, store } = await fixture();
    await store.write({ projectId: "project-a", requestId: "cache-gone-1", operation: { type: "create", fields } });
    await writeFile(join(root, "notes.txt"), "not a board");
    await writeFile(join(root, "abc.json"), "{}");
    expect(await store.readAll()).toHaveLength(1);
    store.close();
    closeUnifiedDb();
    await rm(store.dbPath, { force: true });
    await rm(`${store.dbPath}-wal`, { force: true });
    await rm(`${store.dbPath}-shm`, { force: true });
    expect(await store.readAll()).toEqual([]);
    expect(await store.read("project-a")).toEqual({ projectId: "project-a", revision: 0, items: [] });
    await rm(root, { recursive: true });
    expect(await store.readAll()).toEqual([]);
  });

  it("reads many boards consistently while writes run", async () => {
    const { store } = await fixture();
    const writes = Array.from({ length: 24 }, (_, index) =>
      store.write({
        projectId: `project-${index % 12}`,
        requestId: `cache-many-${index}`,
        operation: { type: "create", fields: { ...fields, title: `第 ${index} 条` } },
      }),
    );
    const reads = Array.from({ length: 6 }, () => store.readAll());
    await Promise.all([...writes, ...reads]);
    const boards = await store.readAll();
    expect(boards).toHaveLength(12);
    expect(boards.every(board => board.revision === 2 && board.items.length === 2)).toBe(true);
    expect(boards.map(board => board.projectId)).toEqual([...boards.map(board => board.projectId)].sort());
  });
});
