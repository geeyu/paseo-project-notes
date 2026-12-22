import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";
import type { BoardSnapshot, NoteFields, WriteBoardInput } from "../shared/schema";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const projectId = "completed-at-project", now = "2026-10-01T00:00:00.000Z";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-completed-at-")); roots.push(root);
  const store = new BoardStore(root);
  let requests = 0;
  const write = (operation: WriteBoardInput["operation"]) => store.write({ projectId, requestId: `completed-${++requests}`, operation });
  const create = (title: string, extra: Partial<NoteFields> = {}) => write({ type: "create", fields: { kind: "task", title, body: "", status: "todo", priority: "normal", pinned: false, ...extra } });
  const item = (board: BoardSnapshot, id: string) => board.items.find(entry => entry.id === id)!;
  return { root, store, write, create, item, file: join(root, store.boardFile(projectId)) };
}

describe("completedAt", () => {
  it("is stamped entering done, cleared leaving it, and kept on unrelated edits, trash and restore", async () => {
    const { write, create, item } = await fixture();
    const created = await create("完成时间");
    const id = created.itemId;
    expect(item(created.board, id).completedAt).toBeNull();

    const doing = await write({ type: "update", id, expectedRevision: 1, fields: { status: "doing" } });
    expect(item(doing.board, id).completedAt).toBeNull();

    const done = await write({ type: "update", id, expectedRevision: 2, fields: { status: "done" } });
    const first = item(done.board, id).completedAt;
    expect(typeof first).toBe("string");

    const again = await write({ type: "update", id, expectedRevision: 3, fields: { status: "doing" } });
    expect(item(again.board, id).completedAt).toBeNull();

    const redone = await write({ type: "update", id, expectedRevision: 4, fields: { status: "done" } });
    expect(typeof item(redone.board, id).completedAt).toBe("string");

    const edited = await write({ type: "update", id, expectedRevision: 5, fields: { body: "只改正文" } });
    expect(item(edited.board, id).completedAt).toBe(item(redone.board, id).completedAt);

    const deleted = await write({ type: "delete", id, expectedRevision: 6 });
    expect(item(deleted.board, id)).toMatchObject({ completedAt: item(edited.board, id).completedAt, deletedAt: expect.any(String) });
    const trashRevision = item(deleted.board, id).revision;

    const restored = await write({ type: "restore", id, expectedRevision: trashRevision });
    expect(item(restored.board, id).completedAt).toBe(item(edited.board, id).completedAt);
  });

  it("stamps a card created as done and keeps the field on every returned card", async () => {
    const { create, item } = await fixture();
    const created = await create("直接完成", { status: "done" });
    expect(typeof item(created.board, created.itemId).completedAt).toBe("string");
    await create("普通卡片");
    for (const entry of (await create("再看一眼")).board.items) expect("completedAt" in entry).toBe(true);
  });

  it("migrates a v3 board: version 4, no checklist, done cards stamped, stale times cleared, bad parents rooted", async () => {
    const { root, store, file } = await fixture();
    try {
      const items = [
        { id: "00000000-0000-4000-8000-000000000001", title: "旧完成", status: "done", completedAt: undefined, updatedAt: "2026-09-01T00:00:00.000Z", parentId: null },
        { id: "00000000-0000-4000-8000-000000000002", title: "旧未完成带时间", status: "todo", completedAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-02T00:00:00.000Z", parentId: "00000000-0000-4000-8000-000000000099" },
      ].map(entry => ({
        kind: "task", body: "", priority: "normal", pinned: false, due: null, tags: [], source: null, poolId: null,
        workType: "requirement", checklist: [{ id: "00000000-0000-4000-8000-000000000010", text: "旧清单项", done: false }],
        revision: 1, projectId, createdAt: now, deletedAt: null, historyCount: 0, historyKeys: [], ...entry,
      }));
      await writeFile(file, JSON.stringify({ version: 3, projectId, revision: 7, items, receipts: [] }));

      const board = await store.read(projectId);
      const done = board.items.find(entry => entry.id === items[0]!.id)!, todo = board.items.find(entry => entry.id === items[1]!.id)!;
      expect(done.completedAt).toBe("2026-09-01T00:00:00.000Z");
      expect(todo.completedAt).toBeNull();
      expect(todo.parentId).toBeNull();
      for (const entry of board.items) expect("checklist" in entry).toBe(false);

      const reopened = new BoardStore(root);
      try {
        const saved = await reopened.read(projectId);
        const savedDone = saved.items.find(entry => entry.id === items[0]!.id)!, savedTodo = saved.items.find(entry => entry.id === items[1]!.id)!;
        expect(savedDone.completedAt).toBe("2026-09-01T00:00:00.000Z");
        expect(savedTodo).toMatchObject({ completedAt: null, parentId: null });
        for (const entry of saved.items) expect("checklist" in entry).toBe(false);
      } finally {
        reopened.close();
      }
      const backup = JSON.parse(await readFile(join(root, "legacy-json-backup", store.boardFile(projectId)), "utf8"));
      expect(backup.version).toBe(3);
    } finally {
      store.close();
    }
  });
});
