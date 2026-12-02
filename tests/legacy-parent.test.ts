import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
const projectId = "legacy-parent-project", now = "2026-10-01T00:00:00.000Z";
const ids = {
  root: "00000000-0000-4000-8000-000000000001",
  child: "00000000-0000-4000-8000-000000000002",
  missing: "00000000-0000-4000-8000-000000000003",
  trashed: "00000000-0000-4000-8000-000000000004",
  self: "00000000-0000-4000-8000-000000000005",
  cycleA: "00000000-0000-4000-8000-000000000006",
  cycleB: "00000000-0000-4000-8000-000000000007",
};
const item = (id: string, parentId: string | null, extra: { status?: string; deletedAt?: string | null } = {}) => ({
  kind: "task", title: `旧卡片 ${id.slice(-1)}`, body: "", status: extra.status ?? "todo", priority: "normal", pinned: false,
  due: null, tags: [], source: null, parentId, poolId: null, moduleId: null, workType: "requirement", checklist: [],
  id, projectId, revision: 1, createdAt: now, updatedAt: now, deletedAt: extra.deletedAt ?? null, historyCount: 0, historyKeys: [],
});
async function legacy() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-legacy-parent-")); roots.push(root);
  const store = new BoardStore(root), file = join(root, store.boardFile(projectId));
  const items = [
    item(ids.root, null),
    item(ids.child, ids.root),
    item(ids.missing, "00000000-0000-4000-8000-000000000099"),
    item(ids.trashed, ids.trashed, { deletedAt: now }),
    item(ids.self, ids.self),
    item(ids.cycleA, ids.cycleB),
    item(ids.cycleB, ids.cycleA),
  ];
  await writeFile(file, JSON.stringify({ version: 3, projectId, revision: 7, items, receipts: [] }));
  return { store, file };
}

describe("legacy parentId migration", () => {
  it("keeps valid links and turns missing, trashed, self and cyclic parents into roots on disk", async () => {
    const { store, file } = await legacy();
    const board = await store.read(projectId);
    const parents = new Map(board.items.map(entry => [entry.id, entry.parentId]));
    expect(parents.get(ids.child)).toBe(ids.root);
    for (const id of [ids.missing, ids.trashed, ids.self, ids.cycleA, ids.cycleB]) expect(parents.get(id)).toBeNull();
    expect(board.items.find(entry => entry.id === ids.trashed)?.deletedAt).toBe(now);

    const saved = JSON.parse(await readFile(file, "utf8"));
    expect(saved.version).toBe(4);
    const savedParents = new Map(saved.items.map((entry: { id: string; parentId: string | null }) => [entry.id, entry.parentId]));
    expect(savedParents.get(ids.child)).toBe(ids.root);
    for (const id of [ids.missing, ids.trashed, ids.self, ids.cycleA, ids.cycleB]) expect(savedParents.get(id)).toBeNull();
  });
});
