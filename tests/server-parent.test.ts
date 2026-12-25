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

describe("flat task hierarchy (deprecated parentId flattened to null)", () => {
  it("ignores legacy parentId on create and update so every task stays flat at root", async () => {
    const { write, create } = await fixture();
    const parent = await create("父任务");
    const child = await create("独立任务", { parentId: parent.itemId });
    expect(child.board.items.find(entry => entry.id === child.itemId)?.parentId).toBeNull();
    const updated = await write({ type: "update", id: child.itemId, expectedRevision: 1, fields: { title: "更新后仍扁平", parentId: parent.itemId } });
    expect(updated.board.items.find(entry => entry.id === child.itemId)).toMatchObject({ title: "更新后仍扁平", parentId: null });
  });

  it("accepts legacy missing, trashed, cross-board, or self parentId inputs safely by flattening them to null", async () => {
    const { write, create } = await fixture();
    const missingParent = await create("找不到父也安全扁平", { parentId: "00000000-0000-4000-8000-000000000099" });
    expect(missingParent.board.items.find(entry => entry.id === missingParent.itemId)?.parentId).toBeNull();

    const trashed = await create("准备删除的旧父");
    const deleted = await write({ type: "delete", id: trashed.itemId, expectedRevision: 1 });
    expect(deleted.board.items.find(entry => entry.id === trashed.itemId)?.deletedAt).not.toBeNull();
    const fromTrashed = await create("已删除父仍扁平", { parentId: trashed.itemId });
    expect(fromTrashed.board.items.find(entry => entry.id === fromTrashed.itemId)?.parentId).toBeNull();

    const elsewhere = await create("别处的卡片");
    const crossBoard = await write({ type: "create", fields: { kind: "task", title: "跨板扁平", body: "", status: "todo", priority: "normal", pinned: false, parentId: elsewhere.itemId } }, "another-project");
    expect(crossBoard.board.items.find(entry => entry.id === crossBoard.itemId)?.parentId).toBeNull();

    const alone = await create("自指扁平");
    const selfUpdated = await write({ type: "update", id: alone.itemId, expectedRevision: 1, fields: { parentId: alone.itemId } });
    expect(selfUpdated.board.items.find(entry => entry.id === alone.itemId)?.parentId).toBeNull();
  });

  it("purges, empties trash, deletes, restores, and restores snapshots independently without parent-child cascading", async () => {
    const { store, write, create, projectId } = await fixture();
    const first = await create("任务一");
    const second = await create("任务二", { parentId: first.itemId, status: "doing" });
    await write({ type: "update", id: second.itemId, expectedRevision: 1, fields: { title: "任务二第一版" } });
    const deleted = await write({ type: "delete", id: first.itemId, expectedRevision: 1 });
    expect(deleted.board.items.find(entry => entry.id === second.itemId)).toMatchObject({ parentId: null, status: "doing", deletedAt: null });

    const purge = await write({ type: "purge", id: first.itemId, expectedRevision: deleted.board.items.find(entry => entry.id === first.itemId)!.revision });
    expect(purge.board.items.map(entry => entry.id)).not.toContain(first.itemId);
    expect(purge.board.items.find(entry => entry.id === second.itemId)).toMatchObject({ parentId: null, status: "doing", deletedAt: null, completedAt: null });

    const restored = await write({ type: "restoreVersion", id: second.itemId, expectedRevision: 2, revision: 1 });
    expect(restored.board.items.find(entry => entry.id === second.itemId)).toMatchObject({ parentId: null });
    expect((await store.read(projectId)).items.find(entry => entry.id === second.itemId)?.parentId).toBeNull();
  });
});
