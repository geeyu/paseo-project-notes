import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BoardStore } from "../server/store";
import { closeUnifiedDb, listDomainEvents, openUnifiedDb } from "../server/unified-db";

const directories: string[] = [];
const stores: BoardStore[] = [];

afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "project-notes-v2-store-"));
  directories.push(root);
  const store = new BoardStore(root);
  stores.push(store);
  return { root, store };
}

const fields = {
  kind: "task" as const,
  title: "SQLite v2 任务",
  body: "normalized relational columns",
  status: "todo" as const,
  priority: "normal" as const,
  pinned: false,
};

describe("SQLite WAL v2 normalized BoardStore", () => {
  it("persists every task field into native relational columns without item_json blobs", async () => {
    const { root, store } = await fixture();
    const created = await store.write({
      projectId: "project-a",
      requestId: "v2-create-1",
      operation: {
        type: "create",
        fields: {
          ...fields,
          workType: "bug",
          priority: "high",
          pinned: true,
          due: "2026-12-31",
          poolId: "pool:core",
          repoId: "prj_repo1",
          tags: ["backend", "v2"],
          origin: "user",
          lastActor: "user",
          autoSummary: "Initial summary",
          snapshot: { goal: "Ship SQLite v2", verified: "unit tests" },
          lockedFields: ["title", "priority"],
        },
      },
    });

    const db = new DatabaseSync(store.dbPath, { readOnly: true });
    try {
      const cols = (db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map(c => c.name);
      expect(cols).not.toContain("item_json");
      expect(cols).toEqual(
        expect.arrayContaining([
          "id",
          "board_id",
          "position",
          "kind",
          "title",
          "body",
          "status",
          "work_type",
          "priority",
          "pinned",
          "due",
          "pool_id",
          "repo_id",
          "parent_id",
          "tags_json",
          "locked_fields_json",
          "last_actor",
          "origin",
          "auto_summary",
          "snapshot_json",
          "last_auto_transition_json",
          "reconcile_cursor_json",
          "source_json",
          "history_keys_json",
          "history_count",
          "revision",
          "created_at",
          "updated_at",
          "completed_at",
          "deleted_at",
        ]),
      );

      const rawRow = db.prepare("SELECT * FROM tasks WHERE id = ?").get(created.itemId) as Record<string, unknown>;
      expect(rawRow).toMatchObject({
        id: created.itemId,
        board_id: "project-a",
        kind: "task",
        title: "SQLite v2 任务",
        body: "normalized relational columns",
        status: "todo",
        work_type: "bug",
        priority: "high",
        pinned: 1,
        due: "2026-12-31",
        pool_id: "pool:core",
        repo_id: "prj_repo1",
        last_actor: "user",
        origin: "user",
        auto_summary: "Initial summary",
        revision: 1,
      });
      expect(JSON.parse(rawRow.tags_json as string)).toEqual(["backend", "v2"]);
      expect(JSON.parse(rawRow.locked_fields_json as string)).toEqual(["title", "priority"]);
      expect(JSON.parse(rawRow.snapshot_json as string)).toMatchObject({ goal: "Ship SQLite v2" });
    } finally {
      db.close();
    }

    const fresh = new BoardStore(root);
    stores.push(fresh);
    const board = await fresh.read("project-a");
    expect(board.items[0]).toEqual(created.board.items[0]);
    expect((await fresh.readAll()).map(b => b.projectId)).toEqual(["project-a"]);
  });

  it("normalizes legacy kind='idea' to task/inbox and rejects kind='prompt' in BoardStore", async () => {
    const { store } = await fixture();

    const ideaRes = await store.write({
      projectId: "project-a",
      requestId: "idea-create-1",
      operation: {
        type: "create",
        fields: { ...fields, kind: "idea", status: "done", title: "灵感卡片" },
      },
    });
    expect(ideaRes.item).toMatchObject({
      kind: "task",
      status: "inbox",
      completedAt: null,
      title: "灵感卡片",
    });

    await expect(
      store.write({
        projectId: "project-a",
        requestId: "prompt-reject-create",
        operation: {
          type: "create",
          fields: { ...fields, kind: "prompt", title: "不应存入 BoardStore" },
        },
      }),
    ).rejects.toThrow("Prompts must be stored via PromptStore");

    await expect(
      store.write({
        projectId: "project-a",
        requestId: "prompt-reject-update",
        operation: {
          type: "update",
          id: ideaRes.itemId,
          expectedRevision: 1,
          fields: { kind: "prompt" },
        },
      }),
    ).rejects.toThrow("Prompts must be stored via PromptStore");
  });

  it("enforces lockedFields (including priority) for non-user actors unless options.force is true", async () => {
    const { store } = await fixture();
    const created = await store.write({
      projectId: "project-a",
      requestId: "lock-create-1",
      operation: {
        type: "create",
        fields: {
          ...fields,
          title: "用户锁定标题",
          poolId: "pool:a",
          repoId: "repo:a",
          workType: "bug",
          priority: "high",
          status: "doing",
          lockedFields: ["title", "poolId", "repoId", "workType", "priority", "status"],
        },
      },
    });

    // Reconciler attempts to mutate all 6 locked fields + an unlocked field (`autoSummary`).
    const byReconciler = await store.write({
      projectId: "project-a",
      requestId: "lock-reconciler-1",
      operation: {
        type: "update",
        id: created.itemId,
        expectedRevision: 1,
        fields: {
          title: "被覆盖标题",
          poolId: "pool:b",
          repoId: "repo:b",
          workType: "chore",
          priority: "normal",
          status: "done",
          autoSummary: "允许写入的非锁定摘要",
          lastActor: "reconciler",
          lockedFields: [],
        },
      },
    });
    expect(byReconciler.item).toMatchObject({
      title: "用户锁定标题",
      poolId: "pool:a",
      repoId: "repo:a",
      workType: "bug",
      priority: "high",
      status: "doing",
      autoSummary: "允许写入的非锁定摘要",
      lockedFields: ["title", "poolId", "repoId", "workType", "priority", "status"],
    });

    // Agent without `force` is also stripped on locked fields (including `priority`).
    const byAgent = await store.write({
      projectId: "project-a",
      requestId: "lock-agent-1",
      operation: {
        type: "update",
        id: created.itemId,
        expectedRevision: 2,
        fields: {
          priority: "normal",
          status: "done",
          body: "agent body update",
          lastActor: "agent",
        },
      },
    });
    expect(byAgent.item).toMatchObject({
      priority: "high",
      status: "doing",
      body: "agent body update",
    });

    // Agent WITH `options.force: true` CAN override locked fields.
    const forced = await store.write(
      {
        projectId: "project-a",
        requestId: "lock-agent-force-1",
        operation: {
          type: "update",
          id: created.itemId,
          expectedRevision: 3,
          fields: {
            priority: "normal",
            status: "done",
            lastActor: "agent",
          },
        },
      },
      { force: true },
    );
    expect(forced.item).toMatchObject({
      priority: "normal",
      status: "done",
    });
    expect(forced.item?.completedAt).not.toBeNull();

    // Human user (`lastActor: "user"`) can always override locked fields without `force`.
    const byUser = await store.write({
      projectId: "project-a",
      requestId: "lock-user-1",
      operation: {
        type: "update",
        id: created.itemId,
        expectedRevision: 4,
        fields: {
          title: "用户主动修改标题",
          status: "todo",
          priority: "high",
          lastActor: "user",
        },
      },
    });
    expect(byUser.item).toMatchObject({
      title: "用户主动修改标题",
      status: "todo",
      priority: "high",
      completedAt: null,
    });
  });

  it("enforces TASK_TRANSITION_TABLE statechart rules for reconciler vs user transitions", async () => {
    const { store } = await fixture();
    const created = await store.write({
      projectId: "project-a",
      requestId: "sc-create-1",
      operation: {
        type: "create",
        fields: { ...fields, status: "done" },
      },
    });

    // Reconciler cannot regress `done -> doing`, `done -> todo`, or `done -> inbox`.
    for (const target of ["doing", "todo", "inbox"] as const) {
      await expect(
        store.write({
          projectId: "project-a",
          requestId: `sc-reconciler-${target}`,
          operation: {
            type: "update",
            id: created.itemId,
            expectedRevision: 1,
            fields: { status: target, lastActor: "reconciler" },
          },
        }),
      ).rejects.toThrow(/Invalid task status transition/);
    }

    // User CAN reopen `done -> doing`.
    const reopened = await store.write({
      projectId: "project-a",
      requestId: "sc-user-reopen",
      operation: {
        type: "update",
        id: created.itemId,
        expectedRevision: 1,
        fields: { status: "doing", lastActor: "user" },
      },
    });
    expect(reopened.item?.status).toBe("doing");
    expect(reopened.item?.completedAt).toBeNull();

    // Reconciler CAN advance `doing -> done`.
    const completed = await store.write({
      projectId: "project-a",
      requestId: "sc-reconciler-done",
      operation: {
        type: "update",
        id: created.itemId,
        expectedRevision: 2,
        fields: { status: "done", lastActor: "reconciler" },
      },
    });
    expect(completed.item?.status).toBe("done");
    expect(completed.item?.completedAt).not.toBeNull();
  });

  it("supports FTS5 search via tasks_fts and cross-board parent hierarchy via idx_tasks_parent", async () => {
    const { store } = await fixture();
    const parent = await store.write({
      projectId: "project-a",
      requestId: "hier-parent",
      operation: { type: "create", fields: { ...fields, title: "支付网关重构", body: "支持微信与支付宝" } },
    });
    const child = await store.write({
      projectId: "project-b",
      requestId: "hier-child",
      operation: {
        type: "create",
        fields: { ...fields, title: "对账脚本", body: "核对订单流水", parentId: parent.itemId },
      },
    });
    const grandChild = await store.write({
      projectId: "project-b",
      requestId: "hier-grandchild",
      operation: {
        type: "create",
        fields: { ...fields, title: "告警通知", body: "异常自动通知", parentId: child.itemId },
      },
    });

    // Descendants BFS across boards
    const descendants = await store.getDescendants(parent.itemId);
    expect(descendants.map(d => d.id)).toEqual([child.itemId, grandChild.itemId]);

    // Prefix lookup & batch ID lookup
    const byPrefix = await store.findItemsByPrefix(child.itemId.slice(0, 10));
    expect(byPrefix.map(entry => entry.item.id)).toEqual([child.itemId]);
    const batch = await store.getItemsByIds([parent.itemId, grandChild.itemId]);
    expect([...batch.keys()].sort()).toEqual([parent.itemId, grandChild.itemId].sort());

    // FTS5 trigram (>=3 chars), short substring (<3 chars), project name, and promptsOnly empty scope
    const scope = await store.prepareSearchScope("__inbox__", false);
    expect(scope.eligibleProjectIds.sort()).toEqual(["project-a", "project-b"]);
    expect(scope.hasNonInboxCandidates).toBe(true);
    expect((await store.prepareSearchScope("__inbox__", true)).hasNonInboxCandidates).toBe(false);

    const projectNames = new Map([["project-a", "Alpha"], ["project-b", "Beta"]]);
    const trigram = await store.searchItems({
      query: "支付网关",
      eligibleProjectIds: scope.eligibleProjectIds,
      promptsOnly: false,
      projectNames,
      fallbackProjectName: "Unknown",
    });
    expect(trigram.matches.map(m => m.item.id)).toEqual([parent.itemId]);

    const shortTerm = await store.searchItems({
      query: "告警",
      eligibleProjectIds: scope.eligibleProjectIds,
      promptsOnly: false,
      projectNames,
      fallbackProjectName: "Unknown",
    });
    expect(shortTerm.matches.map(m => m.item.id)).toEqual([grandChild.itemId]);

    // Deleting `child` promotes `grandChild` directly to `parent`.
    await store.write({
      projectId: "project-b",
      requestId: "hier-delete-child",
      operation: { type: "delete", id: child.itemId, expectedRevision: 1 },
    });
    const refreshedGrandChild = await store.getItem(grandChild.itemId);
    expect(refreshedGrandChild?.item.parentId).toBe(parent.itemId);
  });

  it("records immutable domain_events for every task mutation lifecycle operation", async () => {
    const { root, store } = await fixture();
    const created = await store.write({
      projectId: "project-a",
      requestId: "evt-create",
      operation: { type: "create", fields: { ...fields, title: "v1" } },
    });
    await store.write({
      projectId: "project-a",
      requestId: "evt-update",
      operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { title: "v2", body: "updated" } },
    });
    await store.write({
      projectId: "project-a",
      requestId: "evt-restore-ver",
      operation: { type: "restoreVersion", id: created.itemId, expectedRevision: 2, revision: 1 },
    });
    await store.write({
      projectId: "project-a",
      requestId: "evt-delete",
      operation: { type: "delete", id: created.itemId, expectedRevision: 3 },
    });
    await store.write({
      projectId: "project-a",
      requestId: "evt-restore",
      operation: { type: "restore", id: created.itemId, expectedRevision: 4 },
    });
    await store.write({
      projectId: "project-a",
      requestId: "evt-delete-2",
      operation: { type: "delete", id: created.itemId, expectedRevision: 5 },
    });
    await store.write({
      projectId: "project-a",
      requestId: "evt-purge",
      operation: { type: "purge", id: created.itemId, expectedRevision: 6 },
    });
    const emptied = await store.write({
      projectId: "project-a",
      requestId: "evt-empty-trash",
      operation: { type: "emptyTrash", expectedRevision: 7 },
    });
    expect(emptied.board.revision).toBe(8);

    const db = openUnifiedDb(root);
    const events = listDomainEvents(db, { aggregateType: "task", limit: 20 }).reverse();
    expect(events.map(e => e.eventType)).toEqual([
      "task.created",
      "task.updated",
      "task.version_restored",
      "task.deleted",
      "task.restored",
      "task.deleted",
      "task.purged",
      "task.trash_emptied",
    ]);
  });

  it("keeps project isolation, retry receipts, optimistic revisions, concurrent serialization, and corrupt DB protection", async () => {
    const { root, store } = await fixture();
    const input = { projectId: "project-a", requestId: "iso-create-1", operation: { type: "create" as const, fields } };
    const created = await store.write(input);
    const other = new BoardStore(root);
    stores.push(other);
    const replay = await other.write(input);
    expect(replay.replayed).toBe(true);
    expect(replay.itemId).toBe(created.itemId);
    expect(await other.hasReceipt("project-a", "iso-create-1")).toBe(true);
    expect((await store.read("project-b")).items).toHaveLength(0);

    await store.write({
      projectId: "project-a",
      requestId: "iso-update-1",
      operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { status: "done" } },
    });
    await expect(
      store.write({
        projectId: "project-a",
        requestId: "iso-stale-1",
        operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { title: "stale" } },
      }),
    ).rejects.toThrow(/另一台设备/);

    const writers = Array.from({ length: 6 }, () => {
      const s = new BoardStore(root);
      stores.push(s);
      return s;
    });
    await Promise.all(
      writers.map((w, i) =>
        w.write({
          projectId: "project-conc",
          requestId: `concurrent-${i}`,
          operation: { type: "create", fields: { ...fields, title: `并发 ${i}` } },
        }),
      ),
    );
    expect((await store.read("project-conc")).items).toHaveLength(6);
    expect((await readdir(root)).filter(name => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);

    // Corrupt SQLite database file is preserved untouched on read.
    const dbPath = store.dbPath;
    for (const s of stores.splice(0)) s.close();
    closeUnifiedDb();
    await writeFile(dbPath, "broken-board");
    const corruptReader = new BoardStore(root);
    stores.push(corruptReader);
    await expect(corruptReader.read("project-a")).rejects.toThrow(/保留原文件/);
    expect(await readFile(dbPath, "utf8")).toBe("broken-board");
  });
});
