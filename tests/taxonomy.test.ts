import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";
import { LinkStore } from "../server/links";
import { TransactionalOutbox } from "../server/outbox";
import { SpaceStore } from "../server/space-store";
import { BoardStore } from "../server/store";
import { closeUnifiedDb, getMetaInt, isInUnifiedTx, listDomainEvents, openUnifiedDb } from "../server/unified-db";
import type { NoteFields } from "../shared/board";

const roots: string[] = [];
const stores: BoardStore[] = [];

afterEach(async () => {
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function makeRoot() {
  const value = await mkdtemp(join(tmpdir(), "project-notes-tree-v2-"));
  roots.push(value);
  return value;
}

describe("TaxonomyStore (SQLite WAL v2 normalized projects & saved_filters)", () => {
  it("seeds pools once into SQLite projects table without writing taxonomy.json or .lock files", async () => {
    const dir = await makeRoot();
    const tree = new TaxonomyStore(dir);
    const first = await tree.read([{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "Web 应用" }]);
    expect(first.revision).toBe(1);
    expect(first.pools.map(pool => [pool.id, pool.name])).toEqual([["__inbox__", "收集箱"], ["prj_web", "Web 应用"]]);

    // A second read is a no-op, not another copy of every pool.
    const second = await tree.read([{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "Web 应用" }]);
    expect(second.pools).toHaveLength(2);
    expect(second.revision).toBe(first.revision);

    // Pure SQLite storage: zero JSON or lock files created.
    const files = await readdir(dir);
    expect(files.some(name => name.includes("taxonomy.json") || name.endsWith(".lock"))).toBe(false);

    const db = openUnifiedDb(dir);
    expect(getMetaInt(db, "taxonomy_revision", -1)).toBe(1);
    const rows = db.prepare("SELECT id, name, sort_order FROM projects ORDER BY sort_order ASC").all();
    expect(rows).toEqual([
      { id: "__inbox__", name: "收集箱", sort_order: 0 },
      { id: "prj_web", name: "Web 应用", sort_order: 1 },
    ]);
  });

  it("keeps a deleted pool deleted across subsequent read(legacy) calls", async () => {
    const dir = await makeRoot();
    const tree = new TaxonomyStore(dir);
    const boards = [{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "Web 应用" }];
    const seeded = await tree.read([...boards]);
    const removed = await tree.write(seeded.revision, value =>
      applyTaxonomyOperation(value, { type: "pool.delete", id: "prj_web" }),
    );
    expect(removed.pools.map(pool => pool.id)).toEqual(["__inbox__"]);
    const reopened = await tree.read([...boards]);
    expect(reopened.pools.map(pool => pool.id)).toEqual(["__inbox__"]);
    expect(reopened.revision).toBe(removed.revision);
  });

  it("creates, renames, reorders, binds repoIds, manages saved filters, and enforces optimistic revisions", async () => {
    const dir = await makeRoot();
    const tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "Web 应用" }));
    const poolId = base.pools[0]!.id;

    const renamed = await tree.write(base.revision, value =>
      applyTaxonomyOperation(value, { type: "pool.update", id: poolId, name: "教研", repoIds: ["prj_web", "prj_checkout", "prj_web"] }),
    );
    expect(renamed.pools[0]).toMatchObject({ name: "教研", repoIds: ["prj_web", "prj_checkout"] });

    const withSecond = await tree.write(renamed.revision, value =>
      applyTaxonomyOperation(value, { type: "pool.create", name: "移动端" }),
    );
    const movedPool = await tree.write(withSecond.revision, value =>
      applyTaxonomyOperation(value, { type: "pool.move", id: withSecond.pools[1]!.id, delta: -1 }),
    );
    expect(movedPool.pools.map(p => p.name)).toEqual(["移动端", "教研"]);

    const saved = await tree.write(movedPool.revision, value =>
      applyTaxonomyOperation(value, {
        type: "filter.create",
        filter: { name: "本池缺陷", poolId, workType: "bug", status: null },
      }),
    );
    expect(saved.filters[0]).toMatchObject({ name: "本池缺陷", poolId, workType: "bug", status: null });

    const secondFilter = await tree.write(saved.revision, value =>
      applyTaxonomyOperation(value, {
        type: "filter.create",
        filter: { name: "第二个", poolId: null, workType: null, status: "doing" },
      }),
    );
    const movedFilter = await tree.write(secondFilter.revision, value =>
      applyTaxonomyOperation(value, { type: "filter.move", id: secondFilter.filters[1]!.id, delta: -1 }),
    );
    expect(movedFilter.filters.map(f => f.name)).toEqual(["第二个", "本池缺陷"]);

    // Outdated revision fails without corrupting stored state.
    await expect(
      tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "Stale" })),
    ).rejects.toThrow(/更新/);

    const deletedFilter = await tree.write(movedFilter.revision, value =>
      applyTaxonomyOperation(value, { type: "filter.delete", id: saved.filters[0]!.id }),
    );
    expect(deletedFilter.filters.map(f => f.name)).toEqual(["第二个"]);
  });

  it("atomically clears active AND trashed tasks, entity_links, workspaces, design_records, and saved_filters on pool.delete", async () => {
    const dir = await makeRoot();
    const store = new BoardStore(dir);
    stores.push(store);
    const tree = new TaxonomyStore(dir);

    const createdPool = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "待删项目池" }));
    const poolId = createdPool.pools[0]!.id;
    const withFilter = await tree.write(createdPool.revision, value =>
      applyTaxonomyOperation(value, {
        type: "filter.create",
        filter: { name: "关联视图", poolId, workType: "bug", status: "todo" },
      }),
    );

    const taskFields: NoteFields = {
      kind: "task",
      title: "活跃任务",
      body: "",
      status: "todo",
      priority: "normal",
      pinned: false,
      poolId,
      workType: "requirement",
    };
    const activeTask = await store.write({
      projectId: "__inbox__",
      requestId: "cascade-active-1",
      operation: { type: "create", fields: taskFields },
    });
    const trashedTask = await store.write({
      projectId: "__inbox__",
      requestId: "cascade-trashed-1",
      operation: { type: "create", fields: { ...taskFields, title: "回收站任务" } },
    });
    await store.write({
      projectId: "__inbox__",
      requestId: "cascade-trash-op",
      operation: { type: "delete", id: trashedTask.itemId, expectedRevision: 1 },
    });

    // Warm BoardStore's LRU cache so we also prove cache invalidation via boards.token bump.
    expect((await store.read("__inbox__")).items.find(i => i.id === activeTask.itemId)?.poolId).toBe(poolId);

    // Seed entity_links (`space_project`, `design_project`), workspaces, and design_records referencing poolId.
    const db = openUnifiedDb(dir);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("link-sp", "space_project", "space", "wks_1", "project", poolId, now, now);
    db.prepare(
      `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("link-dp", "design_project", "design", "des_1", "project", poolId, now, now);
    db.prepare(
      `INSERT INTO entity_links (id, relation, from_type, from_id, to_type, to_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run("link-keep", "space_task", "space", "wks_1", "task", activeTask.itemId, now, now);
    db.prepare(
      `INSERT INTO workspaces (workspace_id, space_key, title, pool_id, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
    ).run("wks_1", `pool:${poolId}`, "空间", poolId, now, now);
    db.prepare(
      `INSERT INTO design_records (id, design_key, slug, pool_id, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("des_1", "key_1", "slug_1", poolId, now);

    // Delete the pool in one atomic transaction!
    const afterDelete = await tree.write(withFilter.revision, value =>
      applyTaxonomyOperation(value, { type: "pool.delete", id: poolId }),
    );
    expect(afterDelete.pools).toEqual([]);
    expect(afterDelete.filters[0]?.poolId).toBeNull();

    // 1. Both active AND trashed tasks have `pool_id = NULL` directly in SQLite.
    const taskRows = db
      .prepare("SELECT id, pool_id, deleted_at FROM tasks WHERE id IN (?, ?)")
      .all(activeTask.itemId, trashedTask.itemId) as Array<{ id: string; pool_id: string | null; deleted_at: string | null }>;
    expect(taskRows).toHaveLength(2);
    expect(taskRows.every(r => r.pool_id === null)).toBe(true);

    // 2. Warm BoardStore immediately sees `poolId: null` (LRU cache invalidated by boards.token bump).
    const refreshedBoard = await store.read("__inbox__");
    expect(refreshedBoard.items.find(i => i.id === activeTask.itemId)?.poolId).toBeNull();
    expect(refreshedBoard.items.find(i => i.id === trashedTask.itemId)?.poolId).toBeNull();

    // 3. Restoring the trashed task NEVER resurrects the deleted `poolId`!
    const restored = await store.write({
      projectId: "__inbox__",
      requestId: "cascade-restore-trashed",
      operation: { type: "restore", id: trashedTask.itemId, expectedRevision: 2 },
    });
    expect(restored.item?.deletedAt).toBeNull();
    expect(restored.item?.poolId).toBeNull();

    // 4. entity_links (`space_project`, `design_project`), workspaces, design_records, and saved_filters cleaned up atomically.
    const remainingLinks = (db.prepare("SELECT id FROM entity_links").all() as Array<{ id: string }>).map(r => r.id);
    expect(remainingLinks).toEqual(["link-keep"]);
    expect((db.prepare("SELECT pool_id FROM workspaces WHERE workspace_id = 'wks_1'").get() as { pool_id: string | null }).pool_id).toBeNull();
    expect((db.prepare("SELECT pool_id FROM design_records WHERE id = 'des_1'").get() as { pool_id: string | null }).pool_id).toBeNull();
    expect((db.prepare("SELECT project_id FROM saved_filters WHERE id = ?").get(withFilter.filters[0]!.id) as { project_id: string | null }).project_id).toBeNull();

    // 5. Domain event recorded with accurate cascade counts.
    const deletedEvents = listDomainEvents(db, { aggregateType: "project", eventType: "project.deleted" });
    expect(deletedEvents).toHaveLength(1);
    expect(deletedEvents[0]?.aggregateId).toBe(poolId);
    expect(deletedEvents[0]?.payload).toMatchObject({
      clearedTasks: 2,
      clearedLinks: 2,
      clearedWorkspaces: 1,
      clearedDesigns: 1,
    });
  });

  it("stores pool and workType defaults cleanly on tasks", async () => {
    const dir = await makeRoot();
    const store = new BoardStore(dir);
    stores.push(store);
    const tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "Web 应用" }));
    const poolId = base.pools[0]!.id;
    const fields: NoteFields = {
      kind: "task",
      title: "第 3 期",
      body: "",
      status: "todo",
      priority: "normal",
      pinned: false,
      poolId,
      workType: "requirement",
    };
    const created = await store.write({ projectId: "__inbox__", requestId: "tree-create", operation: { type: "create", fields } });
    const stored = (await store.read("__inbox__")).items.find(item => item.id === created.itemId)!;
    expect(stored).toMatchObject({ poolId, workType: "requirement" });

    const defaultTask = await store.write({
      projectId: "__inbox__",
      requestId: "tree-default",
      operation: { type: "create", fields: { ...fields, title: "未分类任务", poolId: undefined, workType: undefined } },
    });
    expect((await store.read("__inbox__")).items.find(item => item.id === defaultTask.itemId)).toMatchObject({
      poolId: null,
      completedAt: null,
      workType: "requirement",
    });
  });

  it("immediately invalidates warm LinkStore and SpaceStore caches and strips payload_json.poolId on pool.delete", async () => {
    const dir = await makeRoot();
    const tree = new TaxonomyStore(dir);
    const links = new LinkStore({ file: join(dir, "links.json") });
    const spaces = new SpaceStore(dir);

    const createdPool = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "热缓存池" }));
    const poolId = createdPool.pools[0]!.id;
    const now = "2026-12-29T12:00:00.000Z";

    await spaces.update(file => {
      file.entries[`pool:${poolId}`] = {
        key: `pool:${poolId}`,
        workspaceId: "wks_warm_1",
        title: "Warm Space",
        projectId: "prj_warm",
        poolId,
        isolation: "local",
        state: "active",
        createdAt: now,
        updatedAt: now,
      };
    });
    await links.setSpaceProject("wks_warm_1", poolId);
    await links.setDesignProject("dsn-warm0001/home", poolId);

    // Warm both caches BEFORE pool.delete.
    const warmLinkIndex = await links.snapshotIndex();
    expect(warmLinkIndex.projectBySpace.get("wks_warm_1")).toBe(poolId);
    expect(warmLinkIndex.projectByDesign.get("dsn-warm0001/home")).toBe(poolId);
    const warmSpaces = await spaces.read();
    expect(warmSpaces.entries[`pool:${poolId}`]?.poolId).toBe(poolId);

    const db = openUnifiedDb(dir);
    const linksRevBefore = getMetaInt(db, "links_revision", 0);
    const spacesRevBefore = getMetaInt(db, "spaces_revision", 0);

    // Delete the pool.
    await tree.write(createdPool.revision, value => applyTaxonomyOperation(value, { type: "pool.delete", id: poolId }));

    // Revisions bumped so warm caches immediately reflect deletion with zero stale entries.
    expect(getMetaInt(db, "links_revision", 0)).toBeGreaterThan(linksRevBefore);
    expect(getMetaInt(db, "spaces_revision", 0)).toBeGreaterThan(spacesRevBefore);

    const freshLinkIndex = await links.snapshotIndex();
    expect(freshLinkIndex.projectBySpace.get("wks_warm_1")).toBeUndefined();
    expect(freshLinkIndex.projectByDesign.get("dsn-warm0001/home")).toBeUndefined();

    const freshSpaces = await spaces.read();
    expect(freshSpaces.entries[`pool:${poolId}`]?.poolId).toBeUndefined();

    const rawWs = db
      .prepare("SELECT pool_id, payload_json FROM workspaces WHERE workspace_id = ?")
      .get("wks_warm_1") as { pool_id: string | null; payload_json: string | null };
    expect(rawWs.pool_id).toBeNull();
    expect(rawWs.payload_json ? JSON.parse(rawWs.payload_json) : null).not.toHaveProperty("poolId");
  });

  it("supports transactional inTx hooks and rolls back both taxonomy & outbox without spurious drain wakes", async () => {
    const dir = await makeRoot();
    const tree = new TaxonomyStore(dir);
    const db = openUnifiedDb(dir);
    const handled: unknown[] = [];
    const outbox = new TransactionalOutbox({ db });
    const handler = vi.fn(async (payload: unknown) => {
      handled.push(payload);
    });
    outbox.registerHandler("taxonomy.sync", handler);
    outbox.start();

    try {
      // Failed inTx must roll back pool creation, outbox insert, AND never trigger a spurious drain wake.
      await expect(
        tree.write(
          0,
          value => applyTaxonomyOperation(value, { type: "pool.create", name: "回滚池" }),
          {
            inTx: txDb => {
              expect(isInUnifiedTx(txDb)).toBe(true);
              outbox.enqueue("taxonomy.sync", { op: "aborted" }, { db: txDb });
              throw new Error("boom inTx");
            },
          },
        ),
      ).rejects.toThrow("boom inTx");

      await new Promise(resolve => setTimeout(resolve, 30));
      expect(handler).not.toHaveBeenCalled();
      expect((await tree.read()).pools).toHaveLength(0);
      expect(outbox.listEvents({ kind: "taxonomy.sync" })).toHaveLength(0);

      // Committed inTx persists both taxonomy and outbox row atomically and wakes outbox post-commit.
      const created = await tree.write(
        0,
        value => applyTaxonomyOperation(value, { type: "pool.create", name: "原子池" }),
        {
          inTx: txDb => {
            expect(isInUnifiedTx(txDb)).toBe(true);
            outbox.enqueue("taxonomy.sync", { op: "committed" }, { db: txDb });
          },
        },
      );
      expect(created.pools).toHaveLength(1);
      await vi.waitFor(() => {
        expect(handled).toEqual([{ op: "committed" }]);
      });
    } finally {
      await outbox.stop();
    }
  });
});
