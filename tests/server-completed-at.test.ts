import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoardStore } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";
import type { BoardSnapshot, NoteFields, WriteBoardInput } from "../shared/schema";

const roots: string[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const projectId = "completed-at-project";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-completed-at-")); roots.push(root);
  const store = new BoardStore(root);
  stores.push(store);
  let requests = 0;
  const write = (operation: WriteBoardInput["operation"]) => store.write({ projectId, requestId: `completed-${++requests}`, operation });
  const create = (title: string, extra: Partial<NoteFields> = {}) => write({ type: "create", fields: { kind: "task", title, body: "", status: "todo", priority: "normal", pinned: false, ...extra } });
  const item = (board: BoardSnapshot, id: string) => board.items.find(entry => entry.id === id)!;
  return { root, store, write, create, item };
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

  it("enforces SQLite v2 invariants: no checklist column, done completedAt preserved across reopens, stale non-done completedAt cleared, bad parents rooted", async () => {
    const { root, store, write, create, item } = await fixture();
    const doneCreated = await create("已完成卡片", { status: "done" });
    const todoCreated = await create("待办卡片", { status: "todo" });
    const staleParentTrashed = await create("待恢复卡片", { status: "todo" });
    await write({ type: "delete", id: staleParentTrashed.itemId, expectedRevision: 1 });

    // Inject a known done timestamp, a stale completed_at on a todo row, and a dangling parent_id on a trashed row in SQLite.
    store.close();
    const db = new DatabaseSync(store.dbPath);
    try {
      db.prepare("UPDATE tasks SET completed_at = ? WHERE id = ?").run("2026-09-01T00:00:00.000Z", doneCreated.itemId);
      db.prepare("UPDATE tasks SET completed_at = ? WHERE id = ?").run("2026-08-01T00:00:00.000Z", todoCreated.itemId);
      db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run("00000000-0000-4000-8000-000000000099", staleParentTrashed.itemId);
      db.prepare("UPDATE boards SET token = ? WHERE project_id = ?").run("completed-at-sanitization-token", projectId);
    } finally {
      db.close();
    }

    const board = await store.read(projectId);
    expect(item(board, doneCreated.itemId).completedAt).toBe("2026-09-01T00:00:00.000Z");
    expect(item(board, todoCreated.itemId).completedAt).toBeNull();
    for (const entry of board.items) expect("checklist" in entry).toBe(false);

    // Restoring a trashed card with a dangling parentId roots it to null cleanly.
    const restored = await write({
      type: "restore",
      id: staleParentTrashed.itemId,
      expectedRevision: item(board, staleParentTrashed.itemId).revision,
    });
    expect(item(restored.board, staleParentTrashed.itemId)).toMatchObject({ completedAt: null, parentId: null });

    const reopened = new BoardStore(root);
    stores.push(reopened);
    const saved = await reopened.read(projectId);
    expect(item(saved, doneCreated.itemId).completedAt).toBe("2026-09-01T00:00:00.000Z");
    expect(item(saved, todoCreated.itemId)).toMatchObject({ completedAt: null, parentId: null });
    expect(item(saved, staleParentTrashed.itemId)).toMatchObject({ completedAt: null, parentId: null });
    for (const entry of saved.items) expect("checklist" in entry).toBe(false);
  });
});
