import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";
import type { NoteFields } from "../shared/board";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function store() { const root = await mkdtemp(join(tmpdir(), "project-notes-legacy-parent-")); roots.push(root); return new BoardStore(root); }
const fields = (title: string, extra: Partial<NoteFields> = {}): NoteFields => ({ kind: "task", title, body: "", status: "todo", priority: "normal", pinned: false, ...extra });
let requests = 0;
const write = (store: BoardStore, operation: Parameters<BoardStore["write"]>[0]["operation"]) => store.write({ projectId: "project-a", requestId: `legacy-${++requests}`, operation });

describe("legacy parentId", () => {
  it("is tolerated on old notes but no longer nests, validates or cascades", async () => {
    const store_ = await store();
    // A parent that never existed is accepted: the field is ignored, not a relationship.
    const orphan = await write(store_, { type: "create", fields: fields("旧子任务", { parentId: "00000000-0000-4000-8000-000000000099" }) });
    const parent = await write(store_, { type: "create", fields: fields("旧父任务") });
    const child = await write(store_, { type: "create", fields: fields("另一个旧子任务", { parentId: parent.itemId }) });
    const trashed = await write(store_, { type: "delete", id: parent.itemId, expectedRevision: 1 });
    const deleted = new Map(trashed.board.items.map(item => [item.id, item.deletedAt]));
    expect(deleted.get(child.itemId)).toBeNull();
    const restored = await write(store_, { type: "restore", id: parent.itemId, expectedRevision: trashed.board.items.find(item => item.id === parent.itemId)!.revision });
    const trashedAgain = await write(store_, { type: "delete", id: parent.itemId, expectedRevision: restored.board.items.find(item => item.id === parent.itemId)!.revision });
    const purged = await write(store_, { type: "purge", id: parent.itemId, expectedRevision: trashedAgain.board.items.find(item => item.id === parent.itemId)!.revision });
    const ids = purged.board.items.map(item => item.id);
    expect(ids).not.toContain(parent.itemId);
    expect(ids).toContain(child.itemId);
    expect(ids).toContain(orphan.itemId);
  });
});
