import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AdminService } from "../server/admin-service";
import { LinkStore } from "../server/links";
import { PromptStore } from "../server/prompt-store";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb } from "../server/unified-db";
import { t as i18nT } from "../shared/i18n";
import type { NoteFields, WriteBoardInput } from "../shared/schema";

const roots: string[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  closeUnifiedDb();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-parent-"));
  roots.push(root);
  const store = new BoardStore(root);
  stores.push(store);
  const projectId = "parent-project";
  let requests = 0;
  const write = (operation: WriteBoardInput["operation"], project = projectId) =>
    store.write({ projectId: project, requestId: `parent-${++requests}`, operation });
  const create = (title: string, extra: Partial<NoteFields> = {}) =>
    write({ type: "create", fields: { kind: "task", title, body: "", status: "todo", priority: "normal", pinned: false, ...extra } });
  return { root, store, projectId, write, create };
}

describe("infinite-depth WorkNode task hierarchy (parentId)", () => {
  it("supports arbitrary 4-level parentId nesting on create and reparenting on update", async () => {
    const { store, projectId, write, create } = await fixture();
    const l0 = await create("L0 史诗");
    const l1 = await create("L1 模块", { parentId: l0.itemId });
    const l2 = await create("L2 功能", { parentId: l1.itemId });
    const l3 = await create("L3 子步骤", { parentId: l2.itemId, status: "doing" });
    const altRoot = await create("备用根节点");

    const snap = await store.read(projectId);
    const parentOf = (id: string) => snap.items.find(entry => entry.id === id)?.parentId;
    expect(parentOf(l0.itemId)).toBeNull();
    expect(parentOf(l1.itemId)).toBe(l0.itemId);
    expect(parentOf(l2.itemId)).toBe(l1.itemId);
    expect(parentOf(l3.itemId)).toBe(l2.itemId);

    // Reparent L2 under altRoot, then promote L3 to root (null).
    const moved = await write({ type: "update", id: l2.itemId, expectedRevision: 1, fields: { parentId: altRoot.itemId } });
    expect(moved.board.items.find(entry => entry.id === l2.itemId)?.parentId).toBe(altRoot.itemId);
    expect(moved.board.items.find(entry => entry.id === l3.itemId)?.parentId).toBe(l2.itemId);

    const promoted = await write({ type: "update", id: l3.itemId, expectedRevision: 1, fields: { parentId: null } });
    expect(promoted.board.items.find(entry => entry.id === l3.itemId)?.parentId).toBeNull();
  });

  it("rejects missing, trashed, prompt, self-referencing, and cyclic parentId with serverStore.invalidParent", async () => {
    const { root, write, create } = await fixture();
    const invalidParent = i18nT("serverStore.invalidParent") || "Invalid parent task";

    // Missing parent UUID
    await expect(create("缺失父节点", { parentId: "00000000-0000-4000-8000-000000000099" })).rejects.toThrow(invalidParent);

    // Trashed parent
    const trashed = await create("已删除父节点");
    await write({ type: "delete", id: trashed.itemId, expectedRevision: 1 });
    await expect(create("挂在回收站父节点下", { parentId: trashed.itemId })).rejects.toThrow(invalidParent);

    // Prompts are rejected by BoardStore and PromptStore IDs cannot be used as task parents
    const elsewhere = await create("有效任务");
    await expect(create("指令进任务表", { kind: "prompt" })).rejects.toThrow(/Prompts must be stored via PromptStore/);
    await expect(create("指令带父节点", { kind: "prompt", parentId: elsewhere.itemId })).rejects.toThrow(/Prompts must be stored via PromptStore/);
    const prompts = new PromptStore(root);
    const promptRes = await prompts.write({
      requestId: "parent-prompt-1",
      operation: { type: "create", fields: { title: "独立指令", body: "内容", tags: [], pinned: false } },
    });
    await expect(create("挂在指令下", { parentId: promptRes.promptId })).rejects.toThrow(invalidParent);

    // Self-reference
    const alone = await create("自指节点");
    await expect(write({ type: "update", id: alone.itemId, expectedRevision: 1, fields: { parentId: alone.itemId } })).rejects.toThrow(invalidParent);

    // Direct 2-node and deep 4-node cycles
    const n0 = await create("环根");
    const n1 = await create("环一级", { parentId: n0.itemId });
    const n2 = await create("环二级", { parentId: n1.itemId });
    const n3 = await create("环三级", { parentId: n2.itemId });
    await expect(write({ type: "update", id: n0.itemId, expectedRevision: 1, fields: { parentId: n1.itemId } })).rejects.toThrow(invalidParent);
    await expect(write({ type: "update", id: n0.itemId, expectedRevision: 1, fields: { parentId: n3.itemId } })).rejects.toThrow(invalidParent);
    await expect(write({ type: "update", id: n1.itemId, expectedRevision: 1, fields: { parentId: n3.itemId } })).rejects.toThrow(invalidParent);
  });

  it("supports cross-board subtasks, detects cross-board cycles, and promotes cross-board children on delete/purge", async () => {
    const { root, store, projectId, write, create } = await fixture();
    const invalidParent = i18nT("serverStore.invalidParent") || "Invalid parent task";

    // Board A: grandparent -> parent; Board B: crossChild (parentId = parent) -> grandChild (parentId = crossChild)
    const gp = await create("跨板祖父");
    const parent = await create("跨板父任务", { parentId: gp.itemId });
    const crossChild = await write(
      {
        type: "create",
        fields: { kind: "task", title: "Board B 子任务", body: "", status: "doing", priority: "normal", pinned: false, parentId: parent.itemId },
      },
      "board-b",
    );
    expect(crossChild.board.items.find(e => e.id === crossChild.itemId)?.parentId).toBe(parent.itemId);

    // Board A task under Board B task (indirect cross-board chain: gp -> parent -> crossChild -> backToBoardA)
    const backToBoardA = await create("回到 Board A 的孙任务", { parentId: crossChild.itemId });
    expect(backToBoardA.board.items.find(e => e.id === backToBoardA.itemId)?.parentId).toBe(crossChild.itemId);

    // Reject direct & indirect cross-board cycles!
    await expect(
      write({ type: "update", id: parent.itemId, expectedRevision: 1, fields: { parentId: crossChild.itemId } }),
    ).rejects.toThrow(invalidParent);
    await expect(
      write({ type: "update", id: gp.itemId, expectedRevision: 1, fields: { parentId: backToBoardA.itemId } }),
    ).rejects.toThrow(invalidParent);

    // Reject creating cross-board child under a PromptStore item.
    const prompts = new PromptStore(root);
    const promptInStore = await prompts.write({
      requestId: "parent-prompt-2",
      operation: { type: "create", fields: { title: "A板指令", body: "", tags: [], pinned: false } },
    });
    await expect(
      write(
        { type: "create", fields: { kind: "task", title: "跨板挂指令", body: "", status: "todo", priority: "normal", pinned: false, parentId: promptInStore.promptId } },
        "board-b",
      ),
    ).rejects.toThrow(invalidParent);

    // Prime cache on board-b before deleting `parent` on Board A to verify cache invalidation & board token update.
    const beforeBoardB = await store.read("board-b");
    expect(beforeBoardB.items.find(e => e.id === crossChild.itemId)?.parentId).toBe(parent.itemId);

    // Deleting `parent` on Board A atomically promotes `crossChild` on Board B -> `gp` on Board A!
    await write({ type: "delete", id: parent.itemId, expectedRevision: 1 });
    const afterBoardB = await store.read("board-b");
    expect(afterBoardB.revision).toBe(beforeBoardB.revision + 1);
    expect(afterBoardB.items.find(e => e.id === crossChild.itemId)).toMatchObject({
      parentId: gp.itemId,
      revision: 2,
    });

    // BoardStore forbids converting a task into a prompt (`prompts` live in PromptStore); deleting `gp` promotes both local & cross-board children!
    const localChildOfGp = await create("A板直接子任务", { parentId: gp.itemId });
    await expect(
      write({ type: "update", id: gp.itemId, expectedRevision: 1, fields: { kind: "prompt" } }),
    ).rejects.toThrow(/Prompts must be stored via PromptStore/);
    await write({ type: "delete", id: gp.itemId, expectedRevision: 1 });
    const afterDeleteGpA = await store.read(projectId);
    const afterDeleteGpB = await store.read("board-b");
    expect(afterDeleteGpA.items.find(e => e.id === gp.itemId)?.deletedAt).not.toBeNull();
    expect(afterDeleteGpA.items.find(e => e.id === localChildOfGp.itemId)?.parentId).toBeNull();
    expect(afterDeleteGpB.items.find(e => e.id === crossChild.itemId)?.parentId).toBeNull();

    // Cross-board purge also promotes dangling active children in another board and invalidates that board's cache.
    const purgeParent = await create("跨板待purge父");
    const purgeChildB = await write(
      {
        type: "create",
        fields: { kind: "task", title: "Board B 子任务-purge", body: "", status: "todo", priority: "normal", pinned: false, parentId: purgeParent.itemId },
      },
      "board-b",
    );
    await write({ type: "delete", id: purgeParent.itemId, expectedRevision: 1 });
    // Manually re-attach cross-board active child to trashed parent in SQLite to exercise cross-board purge directly.
    store.close();
    const db = new DatabaseSync(store.dbPath);
    try {
      db.prepare("UPDATE tasks SET parent_id = ? WHERE board_id = ? AND id = ?").run(purgeParent.itemId, "board-b", purgeChildB.itemId);
    } finally {
      db.close();
    }
    const purgeParentRev = (await store.read(projectId)).items.find(e => e.id === purgeParent.itemId)!.revision;
    await store.read("board-b"); // prime cache
    await write({ type: "purge", id: purgeParent.itemId, expectedRevision: purgeParentRev });
    expect((await store.read("board-b")).items.find(e => e.id === purgeChildB.itemId)?.parentId).toBeNull();
  });

  it("writes pm_task(action='create') subtasks into the parent task's board projectId", async () => {
    const { root, store, projectId, create } = await fixture();
    const parent = await create("自定义看板父任务");
    const admin = new AdminService({
      boards: store,
      taxonomy: new TaxonomyStore(root),
      links: new LinkStore({ file: join(root, "links.json") }),
    });
    const created = await admin.mutateTask({
      action: "create",
      title: "Admin 子任务",
      parentId: parent.itemId,
      bindCurrentSpace: false,
    });
    expect(created.task).toMatchObject({
      projectId,
      parentId: parent.itemId,
      title: "Admin 子任务",
    });
    const boardSnap = await store.read(projectId);
    expect(boardSnap.items.some(item => item.id === created.task!.id && item.parentId === parent.itemId)).toBe(true);
  });

  it("safely promotes active children to nearest surviving ancestor on delete, purge, and emptyTrash (zero orphans)", async () => {
    const { store, projectId, write, create } = await fixture();
    const gp = await create("祖父节点");
    const parent = await create("父节点", { parentId: gp.itemId });
    const child = await create("子节点", { parentId: parent.itemId, status: "doing" });
    const grandchild = await create("孙节点", { parentId: child.itemId });

    // 1. Deleting middle parent promotes active child -> grandparent; grandchild stays under child.
    const afterDeleteParent = await write({ type: "delete", id: parent.itemId, expectedRevision: 1 });
    expect(afterDeleteParent.board.items.find(entry => entry.id === parent.itemId)?.deletedAt).not.toBeNull();
    expect(afterDeleteParent.board.items.find(entry => entry.id === child.itemId)).toMatchObject({
      parentId: gp.itemId,
      status: "doing",
      deletedAt: null,
      revision: 2,
    });
    expect(afterDeleteParent.board.items.find(entry => entry.id === grandchild.itemId)?.parentId).toBe(child.itemId);

    // 2. Deleting grandparent (root) promotes child -> null (root).
    const afterDeleteGp = await write({ type: "delete", id: gp.itemId, expectedRevision: 1 });
    expect(afterDeleteGp.board.items.find(entry => entry.id === child.itemId)).toMatchObject({
      parentId: null,
      deletedAt: null,
      revision: 3,
    });
    expect(afterDeleteGp.board.items.find(entry => entry.id === grandchild.itemId)?.parentId).toBe(child.itemId);

    // 3. Restoring trashed `parent` while `gp` is still trashed safely clears dangling parentId to null instead of failing.
    const restoredParent = await write({
      type: "restore",
      id: parent.itemId,
      expectedRevision: afterDeleteGp.board.items.find(entry => entry.id === parent.itemId)!.revision,
    });
    expect(restoredParent.board.items.find(entry => entry.id === parent.itemId)).toMatchObject({
      deletedAt: null,
      parentId: null,
    });

    // 4. Direct purge & emptyTrash safety: even if a legacy SQLite row has an active child pointing at a trashed parent,
    // both `purge` and `emptyTrash` promote active children to the nearest live ancestor (never leaving orphans).
    const liveAncestor = await create("存活祖先");
    const trashedForPurge = await create("待彻底删除父", { parentId: liveAncestor.itemId });
    const trashedForEmpty = await create("待清空回收站父", { parentId: liveAncestor.itemId });
    const childOfPurge = await create("待提子-purge");
    const childOfEmpty = await create("待提子-empty");
    await write({ type: "delete", id: trashedForPurge.itemId, expectedRevision: 1 });
    await write({ type: "delete", id: trashedForEmpty.itemId, expectedRevision: 1 });

    // Inject dangling active->trashed parent pointers directly into SQLite to exercise purge/emptyTrash reparenting paths.
    store.close();
    const db = new DatabaseSync(store.dbPath);
    try {
      for (const [cid, pid] of [[childOfPurge.itemId, trashedForPurge.itemId], [childOfEmpty.itemId, trashedForEmpty.itemId]] as const) {
        db.prepare("UPDATE tasks SET parent_id = ? WHERE board_id = ? AND id = ?").run(pid, projectId, cid);
      }
    } finally {
      db.close();
    }

    const purgeTargetRev = (await store.read(projectId)).items.find(e => e.id === trashedForPurge.itemId)!.revision;
    const afterPurge = await write({ type: "purge", id: trashedForPurge.itemId, expectedRevision: purgeTargetRev });
    expect(afterPurge.board.items.some(e => e.id === trashedForPurge.itemId)).toBe(false);
    expect(afterPurge.board.items.find(e => e.id === childOfPurge.itemId)?.parentId).toBe(liveAncestor.itemId);

    const beforeEmpty = await store.read(projectId);
    const afterEmpty = await write({ type: "emptyTrash", expectedRevision: beforeEmpty.revision });
    expect(afterEmpty.board.items.some(e => e.deletedAt !== null)).toBe(false);
    // Active child whose parent was emptied from trash is safely detached to a non-orphan surviving node (root or live ancestor).
    const survivingIds = new Set(afterEmpty.board.items.map(e => e.id));
    const emptyChildParent = afterEmpty.board.items.find(e => e.id === childOfEmpty.itemId)?.parentId ?? null;
    expect(emptyChildParent === null || survivingIds.has(emptyChildParent)).toBe(true);
    expect(emptyChildParent).not.toBe(trashedForEmpty.itemId);
  });

  it("preserves valid parentId on restoreVersion and gracefully clears dangling parentId to null if snapshot parent is gone", async () => {
    const { store, projectId, write, create } = await fixture();

    const parent = await create("稳定父任务");
    const child = await create("带历史的子任务", { parentId: parent.itemId });
    // Edit title -> snapshots revision 1 (with parentId = parent.itemId) into item_history.
    await write({ type: "update", id: child.itemId, expectedRevision: 1, fields: { title: "临时改名", parentId: null } });
    expect((await store.read(projectId)).items.find(e => e.id === child.itemId)?.parentId).toBeNull();

    // Restoring revision 1 restores both original title and valid parentId.
    const restored = await write({ type: "restoreVersion", id: child.itemId, expectedRevision: 2, revision: 1 });
    expect(restored.board.items.find(e => e.id === child.itemId)).toMatchObject({
      title: "带历史的子任务",
      parentId: parent.itemId,
    });

    // Edit title again, then delete the parent; restoring revision 1 must succeed and safely clear dangling parentId -> null!
    await write({ type: "update", id: child.itemId, expectedRevision: 3, fields: { title: "再次改名" } });
    await write({ type: "delete", id: parent.itemId, expectedRevision: 1 });
    const latestChild = (await store.read(projectId)).items.find(e => e.id === child.itemId)!;
    expect(latestChild.parentId).toBeNull();
    const graceful = await write({ type: "restoreVersion", id: child.itemId, expectedRevision: latestChild.revision, revision: 1 });
    expect(graceful.board.items.find(e => e.id === child.itemId)).toMatchObject({
      title: "带历史的子任务",
      parentId: null,
    });
  });
});
