import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";
import type { NoteFields, WriteBoardInput } from "../shared/schema";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-parent-")); roots.push(root);
  const store = new BoardStore(root);
  const projectId = "parent-project";
  let requests = 0;
  const write = (operation: WriteBoardInput["operation"], project = projectId) => store.write({ projectId: project, requestId: `parent-${++requests}`, operation });
  const create = (title: string, extra: Partial<NoteFields> = {}) => write({ type: "create", fields: { kind: "task", title, body: "", status: "todo", priority: "normal", pinned: false, ...extra } });
  return { store, projectId, write, create };
}

describe("parentId relationship", () => {
  it("links a child to an existing card and lets update move it back to a root", async () => {
    const { write, create } = await fixture();
    const parent = await create("父任务");
    const child = await create("子任务", { parentId: parent.itemId });
    expect(child.board.items.find(entry => entry.id === child.itemId)?.parentId).toBe(parent.itemId);
    const moved = await write({ type: "update", id: child.itemId, expectedRevision: 1, fields: { parentId: null } });
    expect(moved.board.items.find(entry => entry.id === child.itemId)?.parentId).toBeNull();
  });

  it("rejects a missing parent, a trashed parent and a parent from another board", async () => {
    const { write, create } = await fixture();
    await expect(create("找不到父", { parentId: "00000000-0000-4000-8000-000000000099" })).rejects.toThrow("父任务不存在或已删除");

    const trashed = await create("准备删除的父");
    const deleted = await write({ type: "delete", id: trashed.itemId, expectedRevision: 1 });
    expect(deleted.board.items.find(entry => entry.id === trashed.itemId)?.deletedAt).not.toBeNull();
    await expect(create("已删除父的子", { parentId: trashed.itemId })).rejects.toThrow("父任务不存在或已删除");

    // Boards are isolated: a card of another board is not present here, so it reads as missing.
    const elsewhere = await create("别处的父");
    await expect(write({ type: "create", fields: { kind: "task", title: "跨板子", body: "", status: "todo", priority: "normal", pinned: false, parentId: elsewhere.itemId } }, "another-project")).rejects.toThrow("父任务不存在或已删除");
  });

  it("rejects making a card its own parent or closing a loop", async () => {
    const { write, create } = await fixture();
    const alone = await create("自己是父");
    await expect(write({ type: "update", id: alone.itemId, expectedRevision: 1, fields: { parentId: alone.itemId } })).rejects.toThrow("父子关系不能成环");

    const a = await create("环 A");
    const b = await create("环 B", { parentId: a.itemId });
    await expect(write({ type: "update", id: a.itemId, expectedRevision: 1, fields: { parentId: b.itemId } })).rejects.toThrow("父子关系不能成环");
  });

  it("turns children of a purged parent into roots without touching anything else", async () => {
    const { write, create } = await fixture();
    const parent = await create("待清理父");
    const child = await create("留下来的子", { parentId: parent.itemId, status: "doing" });
    const grandchild = await create("孙任务", { parentId: child.itemId });
    const deleted = await write({ type: "delete", id: parent.itemId, expectedRevision: 1 });
    const purge = await write({ type: "purge", id: parent.itemId, expectedRevision: deleted.board.items.find(entry => entry.id === parent.itemId)!.revision });
    expect(purge.board.items.map(entry => entry.id)).not.toContain(parent.itemId);
    expect(purge.board.items.find(entry => entry.id === child.itemId)).toMatchObject({ parentId: null, status: "doing", deletedAt: null, completedAt: null });
    expect(purge.board.items.find(entry => entry.id === grandchild.itemId)?.parentId).toBe(child.itemId);
  });

  it("turns children of an emptied trash into roots without deleting them", async () => {
    const { write, create } = await fixture();
    const parent = await create("进回收站的父");
    const child = await create("子", { parentId: parent.itemId });
    const deleted = await write({ type: "delete", id: parent.itemId, expectedRevision: 1 });
    const emptied = await write({ type: "emptyTrash", expectedRevision: deleted.board.revision });
    expect(emptied.board.items.map(entry => entry.id)).not.toContain(parent.itemId);
    expect(emptied.board.items.find(entry => entry.id === child.itemId)).toMatchObject({ parentId: null, deletedAt: null });
  });

  it("deletes and restores a parent without cascading to its children", async () => {
    const { write, create } = await fixture();
    const parent = await create("父");
    const child = await create("子", { parentId: parent.itemId });
    const deleted = await write({ type: "delete", id: parent.itemId, expectedRevision: 1 });
    const trashed = deleted.board.items.find(entry => entry.id === parent.itemId)!;
    expect(deleted.board.items.find(entry => entry.id === child.itemId)).toMatchObject({ parentId: parent.itemId, deletedAt: null });
    const restored = await write({ type: "restore", id: parent.itemId, expectedRevision: trashed.revision });
    expect(restored.board.items.find(entry => entry.id === child.itemId)).toMatchObject({ parentId: parent.itemId, deletedAt: null });
  });

  it("keeps a child of a trashed parent editable while the link does not change", async () => {
    const { write, create } = await fixture();
    const parent = await create("父");
    const child = await create("子", { parentId: parent.itemId });
    await write({ type: "delete", id: parent.itemId, expectedRevision: 1 });
    // The editor sends the whole card back, parentId included: an unchanged link must not be re-validated.
    const edited = await write({ type: "update", id: child.itemId, expectedRevision: 1, fields: { title: "子任务改名", body: "仍可编辑", parentId: parent.itemId } });
    expect(edited.board.items.find(entry => entry.id === child.itemId)).toMatchObject({ title: "子任务改名", parentId: parent.itemId });
  });

  it("restores an old snapshot as a root when its parent is gone", async () => {
    const { store, write, create, projectId } = await fixture();
    const parent = await create("父");
    const child = await create("子", { parentId: parent.itemId });
    await write({ type: "update", id: child.itemId, expectedRevision: 1, fields: { title: "子任务第一版" } });
    const deleted = await write({ type: "delete", id: parent.itemId, expectedRevision: 1 });
    await write({ type: "purge", id: parent.itemId, expectedRevision: deleted.board.items.find(entry => entry.id === parent.itemId)!.revision });
    expect((await store.read(projectId)).items.find(entry => entry.id === child.itemId)?.parentId).toBeNull();
    const restored = await write({ type: "restoreVersion", id: child.itemId, expectedRevision: 2, revision: 1 });
    expect(restored.board.items.find(entry => entry.id === child.itemId)).toMatchObject({ parentId: null });
  });
});
