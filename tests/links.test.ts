import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { designRef, isIndependentDesignKey, parseDesignRef } from "../shared/links";
import { generateDesignKey, LinkStore } from "../server/links";
import { TransactionalOutbox } from "../server/outbox";
import { SpaceStore } from "../server/space-store";
import { BoardStore } from "../server/store";
import { closeUnifiedDb, getMetaInt, isInUnifiedTx, listDomainEvents, openUnifiedDb, unifiedDbPath, withUnifiedTx } from "../server/unified-db";

describe("LinkStore (SQLite WAL v2 entity_links)", () => {
  let root: string;
  let store: LinkStore;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "project-notes-links-v2-"));
    store = new LinkStore({ file: path.join(root, "links.json") });
  });

  afterEach(() => {
    closeUnifiedDb(root);
    rmSync(root, { recursive: true, force: true });
  });

  it("generates independent dsn-* keys and parses design references", () => {
    const key = generateDesignKey();
    expect(isIndependentDesignKey(key)).toBe(true);
    expect(isIndependentDesignKey("note-123")).toBe(false);
    expect(isIndependentDesignKey("ws-abcdef123456")).toBe(false);
    const ref = designRef(key, "arch-v1");
    expect(parseDesignRef(ref)).toEqual({ key, slug: "arch-v1" });
    expect(parseDesignRef("no-slash")).toBeNull();
    expect(parseDesignRef("note-1/.trash")).toBeNull();
    expect(parseDesignRef("..\\..\\x/slug")).toBeNull();
  });

  it("refuses empty-filter unlink so the graph cannot be accidentally wiped", async () => {
    await store.link({ relation: "design_task", fromType: "design", fromId: "dsn-11223344/a", toType: "task", toId: "t1" });
    await expect(store.unlink({})).rejects.toThrow(/at least one filter/);
    expect(await store.list()).toHaveLength(1);
    // Zero links.json mirror file is ever written on disk.
    expect(existsSync(path.join(root, "links.json"))).toBe(false);
  });

  it("supports idempotent link/unlink, single-project replacement, M:N tasks, and zero state_documents", async () => {
    const d1 = "dsn-11223344/arch";
    const first = await store.link({ relation: "design_task", fromType: "design", fromId: d1, toType: "task", toId: "t1", role: "primary" });
    expect(first.created).toBe(true);
    const dup = await store.link({ relation: "design_task", fromType: "design", fromId: d1, toType: "task", toId: "t1", role: "primary" });
    expect(dup.created).toBe(false);

    // Single-project semantics: switching project replaces old project edge
    await store.setDesignProject(d1, "pool-a");
    await store.setDesignProject(d1, "pool-b");
    let idx = await store.snapshotIndex();
    expect(idx.projectByDesign.get(d1)).toBe("pool-b");
    expect(idx.designsByProject.get("pool-a")).toBeUndefined();

    // O(1) cached snapshotIndex returns the exact same LinkIndex reference while links_revision is unchanged
    const idx2 = await store.snapshotIndex();
    expect(idx2).toBe(idx);

    // M:N tasks replacement
    await store.setDesignTasks(d1, ["t1", "t2", "t3"], "reference");
    idx = await store.snapshotIndex();
    expect(idx).not.toBe(idx2);
    expect((idx.tasksByDesign.get(d1) ?? []).map(x => x.taskId).sort()).toEqual(["t1", "t2", "t3"]);
    expect(idx.designsByTask.get("t2")?.map(x => x.designId)).toEqual([d1]);

    // Verify pure v2 tables (no state_documents table, no links.json file) and links_revision bumped
    const db = openUnifiedDb(root);
    const legacyTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state_documents'")
      .get();
    expect(legacyTable).toBeUndefined();
    expect(getMetaInt(db, "links_revision", 0)).toBeGreaterThanOrEqual(4);
    expect(existsSync(path.join(root, "links.json"))).toBe(false);
    expect(existsSync(unifiedDbPath(root))).toBe(true);

    // Domain events recorded on link mutations
    const events = listDomainEvents(db, { aggregateType: "link" });
    expect(events.length).toBeGreaterThanOrEqual(4);

    // Remove all links for a design
    const removed = await store.removeDesignLinks(d1);
    expect(removed).toBe(4); // 1 project + 3 tasks
    expect(await store.list()).toHaveLength(0);
  });

  it("enforces DB-level partial unique indexes for space_project and design_project", async () => {
    await store.setSpaceProject("wks_unique_1", "pool-1");
    await store.setDesignProject("dsn-aaaa1111/ui", "pool-1");

    const db = openUnifiedDb(root);
    const now = new Date().toISOString();

    expect(() => {
      db.prepare(
        `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at)
         VALUES (?, 'space_project', 'space', 'wks_unique_1', 'project', 'pool-2', ?, ?)`,
      ).run("space_project:wks_unique_1->pool-2", now, now);
    }).toThrow(/UNIQUE constraint failed/i);

    expect(() => {
      db.prepare(
        `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at)
         VALUES (?, 'design_project', 'design', 'dsn-aaaa1111/ui', 'project', 'pool-2', ?, ?)`,
      ).run("design_project:dsn-aaaa1111/ui->pool-2", now, now);
    }).toThrow(/UNIQUE constraint failed/i);

    // Meanwhile LinkStore.setSpaceProject & setDesignProject replace atomically without violating the index.
    await store.setSpaceProject("wks_unique_1", "pool-2");
    await store.setDesignProject("dsn-aaaa1111/ui", "pool-2");
    expect(await store.spaceProjectOf("wks_unique_1")).toBe("pool-2");
    expect((await store.snapshotIndex()).projectByDesign.get("dsn-aaaa1111/ui")).toBe("pool-2");
  });

  it("atomically syncs workspaces.pool_id across link, unlink, setSpaceProject, and migrateWorkspaceLinks", async () => {
    const spaces = new SpaceStore(root);
    const now = "2026-12-29T10:00:00.000Z";
    await spaces.update(file => {
      file.entries["pool:a"] = {
        key: "pool:a",
        workspaceId: "wks_sync_1",
        title: "Synced Space",
        projectId: "prj_1",
        poolId: "pool-a",
        isolation: "local",
        state: "active",
        createdAt: now,
        updatedAt: now,
      };
    });

    // Link / replace space_project -> atomically updates workspaces.pool_id AND SpaceStore view
    await store.setSpaceProject("wks_sync_1", "pool-b");
    const db = openUnifiedDb(root);
    const rowAfterLink = db
      .prepare("SELECT pool_id FROM workspaces WHERE workspace_id = ?")
      .get("wks_sync_1") as { pool_id: string | null } | undefined;
    expect(rowAfterLink?.pool_id).toBe("pool-b");
    expect((await spaces.read()).entries["pool:a"]?.poolId).toBe("pool-b");

    // Migrate workspace links -> clears old workspace pool_id and sets replacement workspace pool_id
    await store.link({ relation: "space_task", fromType: "space", fromId: "wks_sync_1", toType: "task", toId: "task-1" });
    await store.bindDesignToSpace("dsn-12345678/spec", "wks_sync_1");
    const migrated = await store.migrateWorkspaceLinks("wks_sync_1", "wks_sync_2");
    expect(migrated).toBe(3);

    const oldWsRow = db
      .prepare("SELECT pool_id FROM workspaces WHERE workspace_id = ?")
      .get("wks_sync_1") as { pool_id: string | null } | undefined;
    const newWsRow = db
      .prepare("SELECT pool_id FROM workspaces WHERE workspace_id = ?")
      .get("wks_sync_2") as { pool_id: string | null } | undefined;
    expect(oldWsRow?.pool_id).toBeNull();
    expect(newWsRow?.pool_id).toBe("pool-b");
    expect(await store.spaceProjectOf("wks_sync_1")).toBeNull();
    expect(await store.spaceProjectOf("wks_sync_2")).toBe("pool-b");

    // Unbind space_project -> clears workspaces.pool_id
    await store.setSpaceProject("wks_sync_2", null);
    const newWsAfterClear = db
      .prepare("SELECT pool_id FROM workspaces WHERE workspace_id = ?")
      .get("wks_sync_2") as { pool_id: string | null } | undefined;
    expect(newWsAfterClear?.pool_id).toBeNull();
    expect(await store.spaceProjectOf("wks_sync_2")).toBeNull();
  });

  it("supports composable synchronous *InTx helpers with full rollback atomicity", async () => {
    const db = openUnifiedDb(root);

    // Rolled-back outer transaction rolls back entity_links, workspaces.pool_id, links_revision, and domain_events together.
    expect(() =>
      withUnifiedTx(db, () => {
        store.setSpaceProjectInTx("wks_tx_abort", "pool-abort", db);
        store.linkInTx(
          { relation: "design_task", fromType: "design", fromId: "dsn-99887766/abort", toType: "task", toId: "task-abort" },
          db,
        );
        throw new Error("force rollback");
      }),
    ).toThrow("force rollback");

    expect(await store.list()).toEqual([]);
    expect(await store.spaceProjectOf("wks_tx_abort")).toBeNull();
    expect(db.prepare("SELECT * FROM workspaces WHERE workspace_id = ?").get("wks_tx_abort")).toBeUndefined();
    expect(listDomainEvents(db, { aggregateType: "link" })).toEqual([]);

    // Committed outer transaction persists all composed operations atomically.
    withUnifiedTx(db, () => {
      store.setSpaceProjectInTx("wks_tx_ok", "pool-ok", db);
      store.linkInTx(
        { relation: "design_task", fromType: "design", fromId: "dsn-99887766/ok", toType: "task", toId: "task-ok" },
        db,
      );
      store.linkInTx(
        { relation: "design_project", fromType: "design", fromId: "dsn-99887766/ok", toType: "project", toId: "pool-ok" },
        db,
      );
    });

    expect(await store.spaceProjectOf("wks_tx_ok")).toBe("pool-ok");
    const removedDesign = withUnifiedTx(db, () => store.removeDesignLinksInTx("dsn-99887766/ok", db));
    expect(removedDesign).toBe(2);

    const unlinked = withUnifiedTx(db, () =>
      store.unlinkInTx({ relation: "space_project", fromType: "space", fromId: "wks_tx_ok" }, db),
    );
    expect(unlinked.removed).toBe(1);
    expect(await store.spaceProjectOf("wks_tx_ok")).toBeNull();
    const wsAfterUnlink = db
      .prepare("SELECT pool_id FROM workspaces WHERE workspace_id = ?")
      .get("wks_tx_ok") as { pool_id: string | null } | undefined;
    expect(wsAfterUnlink?.pool_id).toBeNull();
  });

  it("propagates both graph-linked and legacy ws-* designs from a Space to a Task", async () => {
    const dNew = "dsn-aabbccdd/flow";
    const dLegacy = "ws-001122334455/legacy-diagram";
    await store.bindDesignToSpace(dNew, "wks_1", "agent-1");

    const synced = await store.syncSpaceToTask("wks_1", "task-99", { extraDesignRefs: [dLegacy], role: "primary" });
    expect(synced.syncedDesignIds).toEqual([dNew, dLegacy].sort());

    const idx = await store.snapshotIndex();
    expect(idx.tasksBySpace.get("wks_1")).toEqual(["task-99"]);
    expect(idx.designsBySpace.get("wks_1")?.sort()).toEqual([dNew, dLegacy].sort());
    expect(idx.designsByTask.get("task-99")?.map(x => x.designId).sort()).toEqual([dNew, dLegacy].sort());
  });

  it("rejects invalid endpoint type pairs and preserves all concurrent writes", async () => {
    await expect(
      store.link({ relation: "design_project", fromType: "design", fromId: "dsn-1/a", toType: "task", toId: "t1" }),
    ).rejects.toThrow(/Invalid link endpoints/);

    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        store.link({ relation: "design_task", fromType: "design", fromId: "dsn-1/a", toType: "task", toId: `t-${idx}` }),
      ),
    );
    const edges = await store.list({ relation: "design_task" });
    expect(edges).toHaveLength(10);
  });

  it("supports single-transaction inTx hooks on link, unlink, setSpaceProject and BoardStore.write with post-commit outbox wake", async () => {
    const db = openUnifiedDb(root);
    const outbox = new TransactionalOutbox({ db });
    const received: unknown[] = [];
    const handler = vi.fn(async (payload: unknown) => {
      received.push(payload);
    });
    outbox.registerHandler("domain.sync", handler);
    outbox.start();

    const boardStore = new BoardStore(root);
    try {
      // 1. LinkStore.link rollback on inTx throw
      await expect(
        store.link(
          { relation: "space_task", fromType: "space", fromId: "wks_hook", toType: "task", toId: "t_abort" },
          {
            inTx: txDb => {
              expect(isInUnifiedTx(txDb)).toBe(true);
              outbox.enqueue("domain.sync", { step: "link-abort" }, { db: txDb });
              throw new Error("link abort");
            },
          },
        ),
      ).rejects.toThrow("link abort");
      expect(await store.list({ fromId: "wks_hook" })).toEqual([]);
      expect(outbox.listEvents({ kind: "domain.sync" })).toEqual([]);

      // 2. LinkStore.link / setSpaceProject / unlink commit with inTx outbox enqueue
      await store.link(
        { relation: "space_task", fromType: "space", fromId: "wks_hook", toType: "task", toId: "t_ok" },
        {
          inTx: txDb => {
            expect(isInUnifiedTx(txDb)).toBe(true);
            outbox.enqueue("domain.sync", { step: "link-ok" }, { db: txDb });
          },
        },
      );
      await store.setSpaceProject("wks_hook", "pool:hook", {
        inTx: txDb => {
          expect(isInUnifiedTx(txDb)).toBe(true);
          outbox.enqueue("domain.sync", { step: "set-space-project" }, { db: txDb });
        },
      });
      expect(await store.spaceProjectOf("wks_hook")).toBe("pool:hook");

      await store.unlink(
        { relation: "space_task", fromType: "space", fromId: "wks_hook", toType: "task", toId: "t_ok" },
        {
          inTx: txDb => {
            expect(isInUnifiedTx(txDb)).toBe(true);
            outbox.enqueue("domain.sync", { step: "unlink-ok" }, { db: txDb });
          },
        },
      );

      // 3. BoardStore.write inTx hook: invoked on fresh write, skipped on replay, rolled back on throw
      const inTxCalls: Array<{ itemId: string; replayed: boolean }> = [];
      await expect(
        boardStore.write(
          {
            projectId: "__inbox__",
            requestId: "board-tx-abort",
            operation: {
              type: "create",
              fields: { kind: "task", title: "Aborted Task", body: "", status: "todo", priority: "normal", pinned: false },
            },
          },
          {
            inTx: (txDb, res) => {
              expect(isInUnifiedTx(txDb)).toBe(true);
              outbox.enqueue("domain.sync", { step: "board-abort", itemId: res.itemId }, { db: txDb });
              throw new Error("board abort");
            },
          },
        ),
      ).rejects.toThrow("board abort");
      expect((await boardStore.read("__inbox__")).items).toHaveLength(0);

      const created = await boardStore.write(
        {
          projectId: "__inbox__",
          requestId: "board-tx-ok",
          operation: {
            type: "create",
            fields: { kind: "task", title: "Committed Task", body: "", status: "todo", priority: "normal", pinned: false },
          },
        },
        {
          inTx: (txDb, res) => {
            expect(isInUnifiedTx(txDb)).toBe(true);
            inTxCalls.push(res);
            outbox.enqueue("domain.sync", { step: "board-ok", itemId: res.itemId }, { db: txDb });
          },
        },
      );
      expect(inTxCalls).toEqual([{ itemId: created.itemId, replayed: false }]);

      // Replayed request MUST NOT invoke inTx again.
      const replayed = await boardStore.write(
        {
          projectId: "__inbox__",
          requestId: "board-tx-ok",
          operation: {
            type: "create",
            fields: { kind: "task", title: "Committed Task", body: "", status: "todo", priority: "normal", pinned: false },
          },
        },
        {
          inTx: (_txDb, res) => {
            inTxCalls.push(res);
          },
        },
      );
      expect(replayed.replayed).toBe(true);
      expect(inTxCalls).toHaveLength(1);

      await vi.waitFor(() => {
        expect(received).toHaveLength(4);
      });
      expect(received).toEqual([
        { step: "link-ok" },
        { step: "set-space-project" },
        { step: "unlink-ok" },
        { step: "board-ok", itemId: created.itemId },
      ]);
    } finally {
      boardStore.close();
      await outbox.stop();
    }
  });
});
