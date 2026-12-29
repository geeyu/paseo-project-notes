import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoardStore } from "../server/store";
import { resolveLiveFallbackParent } from "../server/store/hierarchy";
import { closeUnifiedDb } from "../server/unified-db";

const roots: string[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const projectId = "legacy-parent-project";
const now = "2026-10-01T00:00:00.000Z";

describe("parentId hierarchy integrity (SQLite v2)", () => {
  it("preserves valid multi-level parent hierarchies across reopens and sanitizes missing, trashed, self, and cyclic links on recovery", async () => {
    const root = await mkdtemp(join(tmpdir(), "project-notes-legacy-parent-"));
    roots.push(root);
    const store = new BoardStore(root);
    stores.push(store);

    let seq = 0;
    const create = (title: string, parentId: string | null = null) =>
      store.write({
        projectId,
        requestId: `legacy-parent-create-${++seq}`,
        operation: {
          type: "create",
          fields: {
            kind: "task",
            title,
            body: "",
            status: "todo",
            priority: "normal",
            pinned: false,
            parentId,
          },
        },
      });

    // 1. Valid multi-level tree survives reopen intact.
    const rootNode = await create("根节点");
    const childNode = await create("子节点", rootNode.itemId);
    const grandNode = await create("孙节点", childNode.itemId);

    // 2. Direct hierarchy sanitizer resolves missing, trashed, self, and cyclic chains safely to null.
    const trashedId = "00000000-0000-4000-8000-000000000004";
    const cycleA = "00000000-0000-4000-8000-000000000006";
    const cycleB = "00000000-0000-4000-8000-000000000007";
    const selfId = "00000000-0000-4000-8000-000000000005";
    const hierarchyNodes = [
      { id: rootNode.itemId, parentId: null, kind: "task" as const, deletedAt: null },
      { id: childNode.itemId, parentId: rootNode.itemId, kind: "task" as const, deletedAt: null },
      { id: trashedId, parentId: rootNode.itemId, kind: "task" as const, deletedAt: now },
      { id: selfId, parentId: selfId, kind: "task" as const, deletedAt: null },
      { id: cycleA, parentId: cycleB, kind: "task" as const, deletedAt: null },
      { id: cycleB, parentId: cycleA, kind: "task" as const, deletedAt: null },
    ];
    expect(resolveLiveFallbackParent(hierarchyNodes, childNode.itemId, new Set())).toBe(childNode.itemId);
    expect(resolveLiveFallbackParent(hierarchyNodes, trashedId, new Set())).toBe(rootNode.itemId);
    expect(resolveLiveFallbackParent(hierarchyNodes, "00000000-0000-4000-8000-000000000099", new Set())).toBeNull();
    expect(resolveLiveFallbackParent(hierarchyNodes, selfId, new Set([selfId]))).toBeNull();
    expect(resolveLiveFallbackParent(hierarchyNodes, cycleA, new Set([cycleA, cycleB]))).toBeNull();

    // 3. Corrupted dangling/trashed/self/cyclic parent_id pointers injected into SQLite are safely cleared to null on restore.
    const dangling = await create("缺失父指针");
    const selfRef = await create("自指恢复");
    const cyc1 = await create("环A");
    const cyc2 = await create("环B");
    const trashedTarget = await create("回收站父");
    const childOfTrashed = await create("挂回收站子");
    // Keep cyc1 active while cyc2 is trashed so cyc1 -> cyc2 -> cyc1 forms a live cycle when restoring cyc2.
    for (const id of [dangling.itemId, selfRef.itemId, cyc2.itemId, trashedTarget.itemId, childOfTrashed.itemId]) {
      await store.write({ projectId, requestId: `legacy-parent-del-${++seq}`, operation: { type: "delete", id, expectedRevision: 1 } });
    }

    store.close();
    const db = new DatabaseSync(store.dbPath);
    try {
      db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run("00000000-0000-4000-8000-000000000099", dangling.itemId);
      db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(selfRef.itemId, selfRef.itemId);
      db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(cyc2.itemId, cyc1.itemId);
      db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(cyc1.itemId, cyc2.itemId);
      db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(trashedTarget.itemId, childOfTrashed.itemId);
      db.prepare("UPDATE boards SET token = ? WHERE project_id = ?").run("legacy-parent-corrupt-seed", projectId);
    } finally {
      db.close();
    }

    for (const id of [dangling.itemId, selfRef.itemId, cyc2.itemId, childOfTrashed.itemId]) {
      const current = (await store.read(projectId)).items.find(entry => entry.id === id)!;
      const restored = await store.write({
        projectId,
        requestId: `legacy-parent-restore-${++seq}`,
        operation: { type: "restore", id, expectedRevision: current.revision },
      });
      expect(restored.board.items.find(entry => entry.id === id)?.parentId).toBeNull();
    }

    // 4. Fresh BoardStore reads persisted sanitized hierarchy from boards.sqlite, ignoring any leftover v3 JSON board file.
    const legacyJsonFile = join(root, store.boardFile(projectId));
    const legacyJson = JSON.stringify({ version: 3, projectId, revision: 99, items: [], receipts: [] });
    await writeFile(legacyJsonFile, legacyJson);

    const reopened = new BoardStore(root);
    stores.push(reopened);
    const persisted = await reopened.read(projectId);
    const savedParents = new Map(persisted.items.map(entry => [entry.id, entry.parentId]));
    expect(savedParents.get(rootNode.itemId)).toBeNull();
    expect(savedParents.get(childNode.itemId)).toBe(rootNode.itemId);
    expect(savedParents.get(grandNode.itemId)).toBe(childNode.itemId);
    for (const id of [dangling.itemId, selfRef.itemId, cyc2.itemId, childOfTrashed.itemId]) {
      expect(savedParents.get(id)).toBeNull();
    }
    // cyc1 -> cyc2 is now acyclic since cyc2.parentId was broken to null.
    expect(savedParents.get(cyc1.itemId)).toBe(cyc2.itemId);
    expect(persisted.items.find(entry => entry.id === trashedTarget.itemId)?.deletedAt).not.toBeNull();
    // Legacy v3 JSON board file was neither mutated nor auto-migrated by runtime BoardStore.
    expect(await readFile(legacyJsonFile, "utf8")).toBe(legacyJson);
  });
});
