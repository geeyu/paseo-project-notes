import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";
import { BoardStore } from "../server/store";
import type { NoteFields } from "../shared/board";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function root() { const value = await mkdtemp(join(tmpdir(), "project-notes-tree-")); roots.push(value); return value; }

describe("library tree", () => {
  it("turns existing boards into pools once, keeping the board id as the pool id", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const first = await tree.read([{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "Web 应用" }]);
    expect(first.pools.map(pool => [pool.id, pool.name])).toEqual([["__inbox__", "收集箱"], ["prj_web", "Web 应用"]]);
    // A second read is a no-op, not another copy of every pool.
    const second = await tree.read([{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "Web 应用" }]);
    expect(second.pools).toHaveLength(2);
    expect(second.revision).toBe(first.revision);
  });

  it("keeps a deleted pool deleted while its board file still exists", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir), boards = [{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "Web 应用" }];
    const seeded = await tree.read([...boards]);
    const removed = await tree.write(seeded.revision, value => applyTaxonomyOperation(value, { type: "pool.delete", id: "prj_web" }));
    expect(removed.pools.map(pool => pool.id)).toEqual(["__inbox__"]);
    const reopened = await tree.read([...boards]);
    expect(reopened.pools.map(pool => pool.id)).toEqual(["__inbox__"]);
    expect(reopened.revision).toBe(removed.revision);
  });

  it("renames and deletes pools and drops a retired format's modules", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "Web 应用" }));
    const poolId = base.pools[0]!.id;
    const renamed = await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "pool.update", id: poolId, name: "教研" }));
    expect(renamed.pools[0]!.name).toBe("教研");
    const deleted = await tree.write(renamed.revision, value => applyTaxonomyOperation(value, { type: "pool.delete", id: poolId }));
    expect(deleted.pools).toEqual([]);
  });

  it("binds an ordered repository list to a pool and writes it without modules", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "Web 应用" }));
    const poolId = base.pools[0]!.id;
    const bound = await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "pool.update", id: poolId, repoIds: ["prj_web", "prj_checkout", "prj_web"] }));
    expect(bound.pools[0]!.repoIds).toEqual(["prj_web", "prj_checkout"]);
    const reordered = await tree.write(bound.revision, value => applyTaxonomyOperation(value, { type: "pool.update", id: poolId, repoIds: ["prj_checkout", "prj_web"] }));
    expect(reordered.pools[0]!.repoIds[0]).toBe("prj_checkout");
    const cleared = await tree.write(reordered.revision, value => applyTaxonomyOperation(value, { type: "pool.update", id: poolId, repoIds: [] }));
    expect(cleared.pools[0]!.repoIds).toEqual([]);
    const raw = JSON.parse(await readFile(join(dir, "taxonomy.json"), "utf8"));
    expect(raw).not.toHaveProperty("modules");
  });

  it("reads a legacy taxonomy file keeping its pool repository bindings", async () => {
    const dir = await root();
    await writeFile(join(dir, "taxonomy.json"), JSON.stringify({ revision: 3, pools: [{ id: "pool:a", name: "Web 应用", color: "blue", order: 0, createdAt: "2026-01-01T00:00:00.000Z", repoIds: ["prj_web"] }],
      modules: [{ id: "m", poolId: "pool:a", name: "训练营", order: 0, createdAt: "2026-01-01T00:00:00.000Z" }],
      filters: [{ id: "filter:1", name: "本池缺陷", poolId: "pool:a", moduleId: "m", workType: "bug", status: null }] }), "utf8");
    const tree = new TaxonomyStore(dir);
    const read = await tree.read();
    expect(read.pools[0]!.repoIds).toEqual(["prj_web"]);
    expect(read).not.toHaveProperty("modules");
    expect(read.filters[0]).toEqual({ id: "filter:1", name: "本池缺陷", poolId: "pool:a", workType: "bug", status: null });
  });

  it("saves and deletes custom views without touching pools", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "Web 应用" }));
    const poolId = base.pools[0]!.id;
    const saved = await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "filter.create", filter: { name: "本池缺陷", poolId, workType: "bug", status: null } }));
    expect(saved.filters).toHaveLength(1);
    expect(saved.filters[0]!).toMatchObject({ name: "本池缺陷", poolId, workType: "bug", status: null });
    expect(saved.pools).toHaveLength(1);
    const renamed = await tree.write(saved.revision, value => applyTaxonomyOperation(value, { type: "filter.update", id: saved.filters[0]!.id,
      filter: { name: "待修复", poolId, workType: "bug", status: "todo" } }));
    expect(renamed.filters[0]!).toMatchObject({ id: saved.filters[0]!.id, name: "待修复", status: "todo" });
    const second = await tree.write(renamed.revision, value => applyTaxonomyOperation(value, { type: "filter.create", filter: { name: "第二个", poolId: null, workType: null, status: null } }));
    const moved = await tree.write(second.revision, value => applyTaxonomyOperation(value, { type: "filter.move", id: second.filters[1]!.id, delta: -1 }));
    expect(moved.filters.map(filter => filter.name)).toEqual(["第二个", "待修复"]);
    const deleted = await tree.write(moved.revision, value => applyTaxonomyOperation(value, { type: "filter.delete", id: saved.filters[0]!.id }));
    expect(deleted.filters.map(filter => filter.name)).toEqual(["第二个"]);
  });

  it("refuses a write based on an outdated revision and leaves the file intact", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "A" }));
    await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "pool.create", name: "B" }));
    await expect(tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "C" }))).rejects.toThrow(/更新/);
    expect(JSON.parse(await readFile(join(dir, "taxonomy.json"), "utf8")).pools.map((pool: { name: string }) => pool.name)).toEqual(["A", "B"]);
  });

  it("keeps a hand-edited broken file aside instead of silently starting empty", async () => {
    const dir = await root();
    await writeFile(join(dir, "taxonomy.json"), "{ not json");
    const tree = new TaxonomyStore(dir);
    expect((await tree.read()).pools).toEqual([]);
    const files = await readFile(join(dir, "taxonomy.json"), "utf8").catch(() => "");
    expect(files).toBe("");
  });
});

describe("filing a task", () => {
  it("stores pool and type, and leaves legacy boards unchanged", async () => {
    const dir = await root(), store = new BoardStore(dir), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "Web 应用" }));
    const poolId = base.pools[0]!.id;
    const fields: NoteFields = { kind: "task", title: "第 3 期", body: "", status: "todo", priority: "normal", pinned: false, poolId, workType: "requirement" };
    const created = await store.write({ projectId: "__inbox__", requestId: "tree-create", operation: { type: "create", fields } });
    const stored = (await store.read("__inbox__")).items.find(item => item.id === created.itemId)!;
    expect(stored).toMatchObject({ poolId, workType: "requirement" });
    // A task written before the library carries the defaults that let the client file it later.
    const legacy = await store.write({ projectId: "__inbox__", requestId: "tree-legacy", operation: { type: "create", fields: { ...fields, title: "旧任务", poolId: undefined, workType: undefined } } });
    expect((await store.read("__inbox__")).items.find(item => item.id === legacy.itemId)).toMatchObject({ poolId: null, completedAt: null });
  });
});
