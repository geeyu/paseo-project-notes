import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const projectId = "legacy-parent-project";
const now = "2026-10-01T00:00:00.000Z";
const ids = {
  root: "00000000-0000-4000-8000-000000000001",
  child: "00000000-0000-4000-8000-000000000002",
  grandchild: "00000000-0000-4000-8000-000000000008",
  missing: "00000000-0000-4000-8000-000000000003",
  trashed: "00000000-0000-4000-8000-000000000004",
  childOfTrashed: "00000000-0000-4000-8000-000000000009",
  self: "00000000-0000-4000-8000-000000000005",
  cycleA: "00000000-0000-4000-8000-000000000006",
  cycleB: "00000000-0000-4000-8000-000000000007",
};

const item = (id: string, parentId: string | null, extra: { status?: string; deletedAt?: string | null } = {}) => ({
  kind: "task",
  title: `旧卡片 ${id.slice(-1)}`,
  body: "",
  status: extra.status ?? "todo",
  priority: "normal",
  pinned: false,
  due: null,
  tags: [],
  source: null,
  parentId,
  poolId: null,
  workType: "requirement",
  checklist: [],
  id,
  projectId,
  revision: 1,
  createdAt: now,
  updatedAt: now,
  deletedAt: extra.deletedAt ?? null,
  historyCount: 0,
  historyKeys: [],
});

async function legacy() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-legacy-parent-"));
  roots.push(root);
  const store = new BoardStore(root);
  const file = join(root, store.boardFile(projectId));
  const items = [
    item(ids.root, null),
    item(ids.child, ids.root),
    item(ids.grandchild, ids.child),
    item(ids.missing, "00000000-0000-4000-8000-000000000099"),
    item(ids.trashed, ids.trashed, { deletedAt: now }),
    item(ids.childOfTrashed, ids.trashed),
    item(ids.self, ids.self),
    item(ids.cycleA, ids.cycleB),
    item(ids.cycleB, ids.cycleA),
  ];
  await writeFile(file, JSON.stringify({ version: 3, projectId, revision: 7, items, receipts: [] }));
  return { root, store, file };
}

describe("legacy parentId migration", () => {
  it("preserves valid parent hierarchies (grandchild -> child -> root) while sanitizing missing, trashed, self, and cyclic parentId links to null", async () => {
    const { root, store } = await legacy();
    try {
      const board = await store.read(projectId);
      const parents = new Map(board.items.map(entry => [entry.id, entry.parentId]));
      // Valid multi-level tree survives migration intact.
      expect(parents.get(ids.root)).toBeNull();
      expect(parents.get(ids.child)).toBe(ids.root);
      expect(parents.get(ids.grandchild)).toBe(ids.child);

      // Corrupted, dangling, trashed, self-referencing, and cyclic parent links are safely cleared to null.
      for (const id of [ids.missing, ids.trashed, ids.childOfTrashed, ids.self, ids.cycleA, ids.cycleB]) {
        expect(parents.get(id)).toBeNull();
      }
      expect(board.items.find(entry => entry.id === ids.trashed)?.deletedAt).toBe(now);

      // Fresh BoardStore reads persisted sanitized hierarchy from boards.sqlite, and original JSON is archived.
      const reopened = new BoardStore(root);
      try {
        const persisted = await reopened.read(projectId);
        const savedParents = new Map(persisted.items.map(entry => [entry.id, entry.parentId]));
        expect(savedParents.get(ids.root)).toBeNull();
        expect(savedParents.get(ids.child)).toBe(ids.root);
        expect(savedParents.get(ids.grandchild)).toBe(ids.child);
        for (const id of [ids.missing, ids.trashed, ids.childOfTrashed, ids.self, ids.cycleA, ids.cycleB]) {
          expect(savedParents.get(id)).toBeNull();
        }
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
