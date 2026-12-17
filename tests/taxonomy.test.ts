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
    const first = await tree.read([{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "AI 伴学" }]);
    expect(first.pools.map(pool => [pool.id, pool.name])).toEqual([["__inbox__", "收集箱"], ["prj_web", "AI 伴学"]]);
    // A second read is a no-op, not another copy of every pool.
    const second = await tree.read([{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "AI 伴学" }]);
    expect(second.pools).toHaveLength(2);
    expect(second.revision).toBe(first.revision);
  });

  it("keeps a deleted pool deleted while its board file still exists", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir), boards = [{ id: "__inbox__", name: "收集箱" }, { id: "prj_web", name: "AI 伴学" }];
    const seeded = await tree.read([...boards]);
    const removed = await tree.write(seeded.revision, value => applyTaxonomyOperation(value, { type: "pool.delete", id: "prj_web" }));
    expect(removed.pools.map(pool => pool.id)).toEqual(["__inbox__"]);
    const reopened = await tree.read([...boards]);
    expect(reopened.pools.map(pool => pool.id)).toEqual(["__inbox__"]);
    expect(reopened.revision).toBe(removed.revision);
  });

  it("adds, renames and deletes modules; deleting a pool takes its modules with it", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "AI 伴学" }));
    const poolId = base.pools[0]!.id;
    const withModule = await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "module.create", poolId, name: "训练营模块" }));
    const moduleId = withModule.modules[0]!.id;
    const renamed = await tree.write(withModule.revision, value => applyTaxonomyOperation(value, { type: "module.update", id: moduleId, name: "训练营" }));
    expect(renamed.modules[0]!.name).toBe("训练营");
    const deleted = await tree.write(renamed.revision, value => applyTaxonomyOperation(value, { type: "pool.delete", id: poolId }));
    expect(deleted.pools).toEqual([]);
    expect(deleted.modules).toEqual([]);
  });

  it("binds a single repository to a module and clears it", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "AI 伴学" }));
    const poolId = base.pools[0]!.id;
    const withRepo = await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "module.create", poolId, name: "训练营", repoId: "prj_web" }));
    const moduleId = withRepo.modules[0]!.id;
    expect(withRepo.modules[0]!.repoId).toBe("prj_web");
    const changed = await tree.write(withRepo.revision, value => applyTaxonomyOperation(value, { type: "module.update", id: moduleId, repoId: "prj_checkout" }));
    expect(changed.modules[0]!).toMatchObject({ name: "训练营", repoId: "prj_checkout" });
    const cleared = await tree.write(changed.revision, value => applyTaxonomyOperation(value, { type: "module.update", id: moduleId, repoId: null }));
    expect(cleared.modules[0]!.repoId).toBeNull();
  });

  it("binds ordered repositories to a pool and removes duplicates", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "AI 伴学" }));
    const poolId = base.pools[0]!.id;
    const bound = await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "pool.update", id: poolId, repoIds: ["prj_web", "prj_checkout", "prj_web"] }));
    expect(bound.pools[0]!.repoIds).toEqual(["prj_web", "prj_checkout"]);
    const fewer = await tree.write(bound.revision, value => applyTaxonomyOperation(value, { type: "pool.update", id: poolId, repoIds: ["prj_checkout"] }));
    expect(fewer.pools[0]!.repoIds).toEqual(["prj_checkout"]);
  });

  it("saves and deletes custom views without touching pools or modules", async () => {
    const dir = await root(), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "AI 伴学" }));
    const poolId = base.pools[0]!.id;
    const saved = await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "filter.create", filter: { name: "本池缺陷", poolId, moduleId: null, workType: "bug", status: null } }));
    expect(saved.filters).toHaveLength(1);
    expect(saved.filters[0]!).toMatchObject({ name: "本池缺陷", poolId, workType: "bug", status: null });
    expect(saved.pools).toHaveLength(1);
    const renamed = await tree.write(saved.revision, value => applyTaxonomyOperation(value, { type: "filter.update", id: saved.filters[0]!.id,
      filter: { name: "待修复", poolId, moduleId: null, workType: "bug", status: "todo" } }));
    expect(renamed.filters[0]!).toMatchObject({ id: saved.filters[0]!.id, name: "待修复", status: "todo" });
    const second = await tree.write(renamed.revision, value => applyTaxonomyOperation(value, { type: "filter.create", filter: { name: "第二个", poolId: null, moduleId: null, workType: null, status: null } }));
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
  it("stores pool, module and type, and leaves legacy boards unchanged", async () => {
    const dir = await root(), store = new BoardStore(dir), tree = new TaxonomyStore(dir);
    const base = await tree.write(0, value => applyTaxonomyOperation(value, { type: "pool.create", name: "AI 伴学" }));
    const poolId = base.pools[0]!.id;
    const withModule = await tree.write(base.revision, value => applyTaxonomyOperation(value, { type: "module.create", poolId, name: "训练营模块" }));
    const moduleId = withModule.modules[0]!.id;
    const fields: NoteFields = { kind: "task", title: "第 3 期", body: "", status: "todo", priority: "normal", pinned: false, poolId, moduleId, workType: "requirement" };
    const created = await store.write({ projectId: "__inbox__", requestId: "tree-create", operation: { type: "create", fields } });
    const stored = (await store.read("__inbox__")).items.find(item => item.id === created.itemId)!;
    expect(stored).toMatchObject({ poolId, moduleId, workType: "requirement" });
    // A task written before the library carries the defaults that let the client file it later.
    const legacy = await store.write({ projectId: "__inbox__", requestId: "tree-legacy", operation: { type: "create", fields: { ...fields, title: "旧任务", poolId: undefined, moduleId: undefined, workType: undefined } } });
    expect((await store.read("__inbox__")).items.find(item => item.id === legacy.itemId)).toMatchObject({ poolId: null, moduleId: null, completedAt: null });
  });
});
