import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoardStore } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";
import { type NoteFields, type NoteVersion } from "../shared/schema";

const roots: string[] = [];
const stores: BoardStore[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

const fields: NoteFields = { kind: "task", title: "现有手记", body: "现有正文", status: "todo", priority: "normal", pinned: false };
const projectId = "history-v2-project";
const versionKey = (version: NoteVersion) => createHash("sha256").update(JSON.stringify(version)).digest("hex");

/** Seeds `count` SQLite v2 tasks, each with 10 committed `task_history` versions (task revision 11); index > 0 is trashed. */
async function fixture(count = 2) {
  const root = await mkdtemp(join(tmpdir(), "notes-history-v2-"));
  roots.push(root);
  const store = new BoardStore(root);
  stores.push(store);

  const items: Array<{ id: string; revision: number; versions: NoteVersion[]; trashed: boolean }> = [];
  for (let index = 0; index < count; index++) {
    const created = await store.write({
      projectId,
      requestId: `seed-${index}-0`,
      operation: {
        type: "create",
        fields: {
          ...fields,
          title: `手记 ${index} 第 1 版`,
          body: `完整正文 ${index} / 0 \n` + "历".repeat(1000),
        },
      },
    });
    const id = created.itemId;
    for (let step = 1; step <= 10; step++) {
      const isFinal = step === 10;
      await store.write({
        projectId,
        requestId: `seed-${index}-${step}`,
        operation: {
          type: "update",
          id,
          expectedRevision: step,
          fields: isFinal
            ? { title: fields.title, body: fields.body }
            : { title: `手记 ${index} 第 ${step + 1} 版`, body: `完整正文 ${index} / ${step} \n` + "历".repeat(1000) },
        },
      });
    }
    let finalRevision = 11;
    const trashed = index > 0;
    if (trashed) {
      await store.write({
        projectId,
        requestId: `seed-${index}-trash`,
        operation: { type: "delete", id, expectedRevision: 11 },
      });
      finalRevision = 12;
    }
    const versions = (await store.readHistory(projectId, id)).versions;
    items.push({ id, revision: finalRevision, versions, trashed });
  }

  return { root, store, items };
}

describe("durable SQLite WAL v2 task_history retention, integrity, and repair", () => {
  it("persists task_history and idempotency_receipts atomically with 0o600 permissions and stays consistent across concurrent readers", async () => {
    const { root, store, items } = await fixture();
    const other = new BoardStore(root);
    stores.push(other);
    const [a, b] = await Promise.all([store.read(projectId), other.read(projectId)]);
    expect(a).toEqual(b);
    expect(a.items.every(item => !("history" in item) && !("historyKeys" in item) && item.historyCount === 10)).toBe(true);
    for (const item of items) {
      expect((await store.readHistory(projectId, item.id)).versions).toEqual(item.versions);
    }
    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      const receiptCount = (
        db.prepare("SELECT COUNT(*) AS c FROM idempotency_receipts WHERE scope = ?").get(`board:${projectId}`) as { c: number }
      ).c;
      expect(receiptCount).toBeGreaterThan(0);
      const historyCount = (
        db.prepare("SELECT COUNT(*) AS c FROM task_history WHERE board_id = ?").get(projectId) as { c: number }
      ).c;
      expect(historyCount).toBe(20);
    } finally {
      db.close();
    }
    expect((await stat(store.dbPath)).mode & 0o777).toBe(0o600);
    const third = new BoardStore(root);
    stores.push(third);
    expect(await third.readAll()).toEqual([a]);
  });

  it.each(["missing", "partial"] as const)("reports %s committed history instead of silently replacing it", async mode => {
    const { store, items } = await fixture(1);
    const { id, revision, versions } = items[0]!;
    const db = new DatabaseSync(store.dbPath);
    try {
      if (mode === "missing") {
        db.prepare("DELETE FROM task_history WHERE board_id = ? AND task_id = ?").run(projectId, id);
      } else {
        const lastKey = versionKey(versions.at(-1)!);
        db.prepare("DELETE FROM task_history WHERE board_id = ? AND task_id = ? AND version_key = ?").run(projectId, id, lastKey);
      }
    } finally {
      db.close();
    }

    const readable = await store.readHistory(projectId, id);
    expect(readable).toMatchObject({ missing: true, missingCount: mode === "missing" ? 10 : 1, itemRevision: revision });
    expect(readable.versions).toHaveLength(mode === "missing" ? 0 : 9);
    await expect(
      store.write({ projectId, requestId: "missing-history-edit", operation: { type: "update", id, expectedRevision: revision, fields: { body: "新正文" } } }),
    ).rejects.toThrow(/修改快照文件缺失/);
  });

  it.each(["missing", "partial"] as const)("repairs %s history only after an explicit version-checked request and preserves every available body", async mode => {
    const { store, items } = await fixture(1);
    const { id, revision, versions } = items[0]!;
    const before = (await store.read(projectId)).items.find(item => item.id === id)!;
    const expectedRemaining = mode === "missing" ? [] : versions.slice(0, -1);
    const db = new DatabaseSync(store.dbPath);
    try {
      if (mode === "missing") {
        db.prepare("DELETE FROM task_history WHERE board_id = ? AND task_id = ?").run(projectId, id);
      } else {
        const lastKey = versionKey(versions.at(-1)!);
        db.prepare("DELETE FROM task_history WHERE board_id = ? AND task_id = ? AND version_key = ?").run(projectId, id, lastKey);
      }
    } finally {
      db.close();
    }

    const status = await store.readHistory(projectId, id);
    expect(status.missing).toBe(true);
    await expect(
      store.write({ projectId, requestId: "stale-explicit-repair", operation: { type: "repairHistory", id, expectedRevision: revision - 1 } }),
    ).rejects.toThrow(/另一台设备/);
    const request = { projectId, requestId: "confirmed-repair", operation: { type: "repairHistory" as const, id, expectedRevision: status.itemRevision } };
    const result = await store.write(request);
    const repaired = result.board.items.find(item => item.id === id)!;
    expect(repaired).toMatchObject({ ...before, revision: before.revision + 1, updatedAt: expect.any(String), historyCount: expectedRemaining.length });
    expect(await store.readHistory(projectId, id)).toMatchObject({ missing: false, missingCount: 0, itemRevision: revision + 1, versions: expectedRemaining });
    expect((await store.write(request)).replayed).toBe(true);

    const edited = await store.write({
      projectId,
      requestId: "edit-after-repair",
      operation: { type: "update", id, expectedRevision: revision + 1, fields: { body: "恢复编辑能力" } },
    });
    expect(edited.board.items.find(item => item.id === id)!.body).toBe("恢复编辑能力");
    expect((await store.readHistory(projectId, id)).versions.at(-1)).toMatchObject({ body: before.body, revision: revision + 1 });
  });

  it("can repair a trashed note while preserving existing versions", async () => {
    const { store, items } = await fixture(2);
    const { id, revision, versions } = items[1]!;
    const before = (await store.read(projectId)).items.find(item => item.id === id)!;
    expect(before.deletedAt).not.toBeNull();

    const db = new DatabaseSync(store.dbPath);
    try {
      const lastKey = versionKey(versions.at(-1)!);
      db.prepare("DELETE FROM task_history WHERE board_id = ? AND task_id = ? AND version_key = ?").run(projectId, id, lastKey);
    } finally {
      db.close();
    }

    const result = await store.write({ projectId, requestId: "repair-trash-history", operation: { type: "repairHistory", id, expectedRevision: revision } });
    expect(result.board.items.find(item => item.id === id)).toMatchObject({
      deletedAt: before.deletedAt,
      body: fields.body,
      revision: revision + 1,
      historyCount: 9,
    });
  });

  it("protects migrated originals (protected = 1) while bounding subsequent history and excluding bodies from reads and writes", async () => {
    const { store, items } = await fixture(1);
    const { id, revision: startRev, versions: originals } = items[0]!;

    // Mark initial 10 migrated versions as protected = 1 (matching scripts/migrate-v1-to-v2.ts).
    const markDb = new DatabaseSync(store.dbPath);
    try {
      markDb.prepare("UPDATE task_history SET protected = 1 WHERE board_id = ? AND task_id = ?").run(projectId, id);
    } finally {
      markDb.close();
    }

    for (let revision = startRev; revision < startRev + 24; revision++) {
      const result = await store.write({
        projectId,
        requestId: `content-edit-${revision}`,
        operation: { type: "update", id, expectedRevision: revision, fields: { body: `正文 ${revision}` } },
      });
      expect(result.board.items[0]).not.toHaveProperty("history");
      expect(result.board.items[0]).not.toHaveProperty("historyKeys");
    }

    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    let saved: NoteVersion[];
    try {
      saved = (
        db.prepare("SELECT version_json FROM task_history WHERE board_id = ? AND task_id = ?").all(projectId, id) as Array<{ version_json: string }>
      ).map(row => JSON.parse(row.version_json) as NoteVersion);
    } finally {
      db.close();
    }
    expect(saved).toEqual(expect.arrayContaining(originals));
    expect(saved.length).toBeLessThanOrEqual(20); // 10 protected originals + latest 10 committed versions
    expect((await store.readHistory(projectId, id)).versions.map(version => version.revision)).toEqual(
      Array.from({ length: 10 }, (_, idx) => startRev + 14 + idx),
    );
    expect(JSON.stringify(await store.readEntries())).not.toContain("完整正文");
  });

  it("keeps content versions through status, priority, pin, delete and restore changes", async () => {
    const { store, items } = await fixture(1);
    const { id, revision, versions } = items[0]!;
    for (const [index, changes] of [{ status: "doing" as const }, { pinned: true }, { priority: "high" as const }].entries()) {
      await store.write({ projectId, requestId: `metadata-update-${index}`, operation: { type: "update", id, expectedRevision: revision + index, fields: changes } });
    }
    await store.write({ projectId, requestId: "metadata-delete", operation: { type: "delete", id, expectedRevision: revision + 3 } });
    await store.write({ projectId, requestId: "metadata-restore", operation: { type: "restore", id, expectedRevision: revision + 4 } });
    expect((await store.readHistory(projectId, id)).versions).toEqual(versions);
  });

  it("still trashes, permanently deletes and empties a full board with revision checks, replay, and atomic task_history cascade cleanup", async () => {
    const root = await mkdtemp(join(tmpdir(), "notes-history-capacity-"));
    roots.push(root);
    const store = new BoardStore(root, { maxFileBytes: 4000 });
    stores.push(store);
    const created = await store.write({ projectId, requestId: "full-board-create", operation: { type: "create", fields: { ...fields, body: "x".repeat(1500) } } });
    await store.write({ projectId, requestId: "full-board-edit", operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { body: "y".repeat(1500) } } });
    await expect(store.write({ projectId, requestId: "full-board-refused", operation: { type: "create", fields: { ...fields, body: "x".repeat(1500) } } })).rejects.toThrow(/存储上限/);
    await expect(store.write({ projectId, requestId: "purge-needs-trash", operation: { type: "purge", id: created.itemId, expectedRevision: 2 } })).rejects.toThrow(/先把这条记录移入回收站/);
    const deleted = await store.write({ projectId, requestId: "x".repeat(160), operation: { type: "delete", id: created.itemId, expectedRevision: 2 } });
    expect(deleted.board.items[0]!.deletedAt).not.toBeNull();
    await expect(store.write({ projectId, requestId: "stale-empty-trash", operation: { type: "emptyTrash", expectedRevision: deleted.board.revision - 1 } })).rejects.toThrow(/重新确认/);
    const input = { projectId, requestId: "empty-trash-now", operation: { type: "emptyTrash" as const, expectedRevision: deleted.board.revision } };
    expect((await store.write(input)).board.items).toEqual([]);
    expect((await store.write(input)).replayed).toBe(true);

    // Atomic transaction deleted all task_history rows for emptied notes via FK ON DELETE CASCADE.
    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      expect((db.prepare("SELECT COUNT(*) AS c FROM task_history WHERE board_id = ?").get(projectId) as { c: number }).c).toBe(0);
    } finally {
      db.close();
    }

    const another = await store.write({ projectId, requestId: "create-after-cleanup", operation: { type: "create", fields } });
    await store.write({ projectId, requestId: "trash-after-cleanup", operation: { type: "delete", id: another.itemId, expectedRevision: 1 } });
    const purge = { projectId, requestId: "purge-after-cleanup", operation: { type: "purge" as const, id: another.itemId, expectedRevision: 2 } };
    expect((await store.write(purge)).board.items).toEqual([]);
    expect((await store.write(purge)).replayed).toBe(true);
    await expect(store.readHistory(projectId, another.itemId)).rejects.toThrow(/已不存在/);
    expect((await readdir(root)).filter(name => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  });
});
