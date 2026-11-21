import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";
import type { NoteFields } from "../shared/board";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function store() { const root = await mkdtemp(join(tmpdir(), "project-notes-subtasks-")); roots.push(root); return new BoardStore(root); }
const fields = (title: string, extra: Partial<NoteFields> = {}): NoteFields => ({ kind: "task", title, body: "", status: "todo", priority: "normal", pinned: false, ...extra });
let requests = 0;
const write = (store: BoardStore, operation: Parameters<BoardStore["write"]>[0]["operation"], projectId = "project-a") => store.write({ projectId, requestId: `subtask-${++requests}`, operation });

describe("subtasks", () => {
  it("puts a task under another task in the same board", async () => {
    const store_ = await store();
    const parent = await write(store_, { type: "create", fields: fields("开发训练营") });
    const parentId = parent.itemId;
    const child = await write(store_, { type: "create", fields: fields("第 1 期：课程大纲", { parentId }) });
    const board = await store_.read("project-a");
    expect(board.items.find(item => item.id === child.itemId)?.parentId).toBe(parentId);
  });

  it("rejects a parent that is missing, another kind, or already a subtask", async () => {
    const store_ = await store();
    const parentId = (await write(store_, { type: "create", fields: fields("父任务") })).itemId;
    const promptId = (await write(store_, { type: "create", fields: fields("提示词", { kind: "prompt" }) })).itemId;
    const childId = (await write(store_, { type: "create", fields: fields("子任务", { parentId }) })).itemId;
    await expect(write(store_, { type: "create", fields: fields("孤儿", { parentId: "00000000-0000-4000-8000-000000000099" }) })).rejects.toThrow(/父任务已不存在/);
    await expect(write(store_, { type: "create", fields: fields("挂错", { parentId: promptId }) })).rejects.toThrow(/只有任务/);
    await expect(write(store_, { type: "create", fields: fields("第三层", { parentId: childId }) })).rejects.toThrow(/只支持一层/);
    await expect(write(store_, { type: "update", id: parentId, expectedRevision: 1, fields: { parentId: parentId } })).rejects.toThrow(/不能成为自己/);
  });

  it("keeps a task with subtasks a task, and moving it under another task is refused", async () => {
    const store_ = await store();
    const parentId = (await write(store_, { type: "create", fields: fields("父任务") })).itemId;
    await write(store_, { type: "create", fields: fields("子任务", { parentId }) });
    await expect(write(store_, { type: "update", id: parentId, expectedRevision: 1, fields: { kind: "idea" } })).rejects.toThrow(/已有子任务/);
    const otherId = (await write(store_, { type: "create", fields: fields("另一个任务") })).itemId;
    await write(store_, { type: "create", fields: fields("另一个的子任务", { parentId: otherId }) });
    await expect(write(store_, { type: "update", id: otherId, expectedRevision: 1, fields: { parentId } })).rejects.toThrow(/已有子任务/);
  });

  it("trashes and restores subtasks with their task, and purges them with it", async () => {
    const store_ = await store();
    const parentId = (await write(store_, { type: "create", fields: fields("父任务") })).itemId;
    const childId = (await write(store_, { type: "create", fields: fields("子任务", { parentId }) })).itemId;
    const separatelyTrashed = (await write(store_, { type: "create", fields: fields("已单独删除", { parentId }) })).itemId;
    const separately = (await store_.read("project-a")).items.find(item => item.id === separatelyTrashed)!;
    await write(store_, { type: "delete", id: separately.id, expectedRevision: separately.revision });
    const trashed = await write(store_, { type: "delete", id: parentId, expectedRevision: 1 });
    const deleted = new Map(trashed.board.items.map(item => [item.id, item.deletedAt]));
    expect(deleted.get(parentId)).not.toBeNull();
    expect(deleted.get(childId)).not.toBeNull();
    const restored = await write(store_, { type: "restore", id: parentId, expectedRevision: trashed.board.items.find(item => item.id === parentId)!.revision });
    const afterRestore = new Map(restored.board.items.map(item => [item.id, item.deletedAt]));
    expect(afterRestore.get(parentId)).toBeNull();
    expect(afterRestore.get(childId)).toBeNull();
    // A subtask trashed on its own stays in the trash when its task comes back.
    expect(afterRestore.get(separatelyTrashed)).not.toBeNull();
    const parent = restored.board.items.find(item => item.id === parentId)!;
    const trashedAgain = await write(store_, { type: "delete", id: parentId, expectedRevision: parent.revision });
    const trashedParent = trashedAgain.board.items.find(item => item.id === parentId)!;
    const purged = await write(store_, { type: "purge", id: parentId, expectedRevision: trashedParent.revision });
    expect(purged.board.items.map(item => item.id)).not.toContain(childId);
  });
});
