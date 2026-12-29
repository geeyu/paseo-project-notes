import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoardStore } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";
import type { NoteFields } from "../shared/schema";

const roots: string[] = [];
const stores: BoardStore[] = [];

afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const fields: NoteFields = {
  kind: "task",
  title: "版本历史测试",
  body: "第 1 版完整正文",
  status: "todo",
  priority: "normal",
  pinned: false,
};
const projectId = "version-project";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "notes-v2-version-"));
  roots.push(root);
  const store = new BoardStore(root);
  stores.push(store);
  const created = await store.write({
    projectId,
    requestId: "ver-create",
    operation: { type: "create", fields },
  });
  for (let revision = 1; revision <= 12; revision++) {
    await store.write({
      projectId,
      requestId: `ver-edit-${revision}`,
      operation: {
        type: "update",
        id: created.itemId,
        expectedRevision: revision,
        fields: { body: `正文版本 ${revision + 1}` },
      },
    });
  }
  return { root, store, id: created.itemId };
}

describe("SQLite v2 task_history versioning, restoreVersion, repairHistory, and cascade purge", () => {
  it("retains the latest 10 versions in task_history and restores any committed version cleanly", async () => {
    const { store, id } = await fixture();
    const board = await store.read(projectId);
    const task = board.items.find(item => item.id === id)!;
    expect(task.revision).toBe(13);
    expect(task.historyCount).toBe(10);

    const history = await store.readHistory(projectId, id);
    expect(history.missing).toBe(false);
    expect(history.missingCount).toBe(0);
    expect(history.itemRevision).toBe(13);
    expect(history.versions).toHaveLength(10);
    expect(history.versions.map(v => v.revision)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

    const restored = await store.write({
      projectId,
      requestId: "ver-restore-5",
      operation: { type: "restoreVersion", id, expectedRevision: 13, revision: 5 },
    });
    expect(restored.item?.body).toBe("正文版本 5");
    expect(restored.item?.revision).toBe(14);
  });

  it("preserves protected task_history rows across pruning while exposing only the latest 10 committed versions", async () => {
    const { store, id } = await fixture();
    const db = new DatabaseSync(store.dbPath);
    try {
      db.prepare("UPDATE task_history SET protected = 1 WHERE task_id = ?").run(id);
    } finally {
      db.close();
    }

    await store.write({
      projectId,
      requestId: "ver-edit-protected",
      operation: { type: "update", id, expectedRevision: 13, fields: { body: "保护后编辑" } },
    });

    const dbRead = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      const countRow = dbRead
        .prepare("SELECT COUNT(*) AS cnt FROM task_history WHERE task_id = ?")
        .get(id) as { cnt: number };
      expect(countRow.cnt).toBe(11);
    } finally {
      dbRead.close();
    }
    expect((await store.readHistory(projectId, id)).versions).toHaveLength(10);
  });

  it("detects missing task_history rows, blocks content edits until repairHistory, and cascades delete on purge", async () => {
    const { store, id } = await fixture();
    const db = new DatabaseSync(store.dbPath);
    try {
      db.prepare("DELETE FROM task_history WHERE task_id = ?").run(id);
    } finally {
      db.close();
    }

    const broken = await store.readHistory(projectId, id);
    expect(broken.missing).toBe(true);
    expect(broken.missingCount).toBe(10);
    expect(broken.versions).toEqual([]);

    await expect(
      store.write({
        projectId,
        requestId: "ver-blocked-edit",
        operation: { type: "update", id, expectedRevision: 13, fields: { body: "应被拦住" } },
      }),
    ).rejects.toThrow(/历史/);

    const repaired = await store.write({
      projectId,
      requestId: "ver-repair",
      operation: { type: "repairHistory", id, expectedRevision: 13 },
    });
    expect(repaired.item?.historyCount).toBe(0);
    expect(repaired.item?.revision).toBe(14);

    // Content edit succeeds again after repairHistory.
    const edited = await store.write({
      projectId,
      requestId: "ver-after-repair",
      operation: { type: "update", id, expectedRevision: 14, fields: { body: "修复后继续编辑" } },
    });
    expect(edited.item?.historyCount).toBe(1);

    // Delete + purge cascades task_history automatically via FK ON DELETE CASCADE.
    await store.write({
      projectId,
      requestId: "ver-trash",
      operation: { type: "delete", id, expectedRevision: 15 },
    });
    await store.write({
      projectId,
      requestId: "ver-purge",
      operation: { type: "purge", id, expectedRevision: 16 },
    });

    const dbCheck = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      const remaining = dbCheck
        .prepare("SELECT COUNT(*) AS cnt FROM task_history WHERE task_id = ?")
        .get(id) as { cnt: number };
      expect(remaining.cnt).toBe(0);
    } finally {
      dbCheck.close();
    }
  });
});
