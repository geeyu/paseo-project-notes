import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { paseoHome } from "./store";
import { t } from "../shared/text";
import { poolColorSchema, taxonomySchema, type Pool, type Taxonomy } from "../shared/taxonomy";
import type { z } from "zod";
import type { taxonomyOperationSchema } from "../shared/taxonomy";

const COLORS = poolColorSchema.options;
const EMPTY: Taxonomy = { revision: 0, pools: [], modules: [], filters: [] };

/**
 * Pools and modules are one small JSON file for the whole plugin. Writes are serialized in-process and land with a
 * temp-file rename, so a reload mid-write never leaves half a tree.
 */
export class TaxonomyStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly root = join(paseoHome(), "plugin-data", "project-notes")) {}

  async read(legacy: readonly { id: string; name: string }[] = []): Promise<Taxonomy> {
    const stored = await this.load();
    // A board that predates the library becomes a pool, so its notes are not orphaned on first open.
    const missing = legacy.filter(entry => !stored.pools.some(pool => pool.id === entry.id));
    if (!missing.length) return stored;
    const now = new Date().toISOString();
    const pools = [...stored.pools, ...missing.map((entry, index): Pool => ({
      id: entry.id, name: entry.name.slice(0, 60), color: COLORS[(stored.pools.length + index) % COLORS.length]!, order: stored.pools.length + index, createdAt: now, repoIds: [],
    }))];
    return this.commit({ ...stored, pools }, stored.revision);
  }

  write(expectedRevision: number, change: (taxonomy: Taxonomy) => Taxonomy): Promise<Taxonomy> {
    const run = this.queue.catch(() => undefined).then(async () => {
      const stored = await this.load();
      if (stored.revision !== expectedRevision) throw new Error(t("tree.revision"));
      return this.commit(change(stored), expectedRevision);
    });
    this.queue = run;
    return run;
  }

  private async load(): Promise<Taxonomy> {
    const raw = await readFile(this.file, "utf8").catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; });
    if (!raw) return EMPTY;
    // A broken file is replaced only after it has been copied aside; a hand edit must not wipe the tree.
    try { return taxonomySchema.parse(JSON.parse(raw)); }
    catch { await rename(this.file, `${this.file}.broken-${Date.now()}`).catch(() => undefined); return EMPTY; }
  }

  private async commit(next: Taxonomy, expectedRevision: number): Promise<Taxonomy> {
    const revision = expectedRevision + 1;
    const value = taxonomySchema.parse({ ...next, revision });
    await mkdir(this.root, { recursive: true });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temp, this.file);
    return value;
  }

  private get file() { return join(this.root, "taxonomy.json"); }
}

type Operation = z.infer<typeof taxonomyOperationSchema>;

/** One operation on the tree, validated by the shared schema before it reaches here. */
export function applyTaxonomyOperation(taxonomy: Taxonomy, operation: Operation): Taxonomy {
  const now = new Date().toISOString();
  const pools = [...taxonomy.pools], modules = [...taxonomy.modules], filters = [...taxonomy.filters];
  if (operation.type === "pool.create") {
    if (pools.length >= 60) throw new Error(t("tree.poolLimit"));
    pools.push({ id: `pool:${randomUUID()}`, name: operation.name, color: operation.color ?? COLORS[pools.length % COLORS.length]!, order: pools.length, createdAt: now, repoIds: [] });
  } else if (operation.type === "pool.update") {
    const pool = pools.find(value => value.id === operation.id);
    if (!pool) throw new Error(t("tree.poolMissing"));
    if (operation.name) pool.name = operation.name;
    if (operation.color) pool.color = operation.color;
    if (operation.repoIds) pool.repoIds = [...new Set(operation.repoIds)];
  } else if (operation.type === "pool.delete") {
    const index = pools.findIndex(value => value.id === operation.id);
    if (index < 0) throw new Error(t("tree.poolMissing"));
    pools.splice(index, 1);
    for (let cursor = modules.length - 1; cursor >= 0; cursor--) if (modules[cursor]!.poolId === operation.id) modules.splice(cursor, 1);
  } else if (operation.type === "module.create") {
    if (!pools.some(pool => pool.id === operation.poolId)) throw new Error(t("tree.poolMissing"));
    if (modules.length >= 300) throw new Error(t("tree.moduleLimit"));
    modules.push({ id: randomUUID(), poolId: operation.poolId, name: operation.name, order: modules.filter(value => value.poolId === operation.poolId).length, createdAt: now });
  } else if (operation.type === "module.update") {
    const module = modules.find(value => value.id === operation.id);
    if (!module) throw new Error(t("tree.moduleMissing"));
    module.name = operation.name;
  } else if (operation.type === "module.move") {
    const module = modules.find(value => value.id === operation.id);
    if (!module) throw new Error(t("tree.moduleMissing"));
    if (!pools.some(pool => pool.id === operation.poolId)) throw new Error(t("tree.poolMissing"));
    module.poolId = operation.poolId;
  } else if (operation.type === "module.delete") {
    const index = modules.findIndex(value => value.id === operation.id);
    if (index < 0) throw new Error(t("tree.moduleMissing"));
    modules.splice(index, 1);
  } else if (operation.type === "filter.create") {
    if (filters.length >= 40) throw new Error(t("tree.filterLimit"));
    filters.push({ ...operation.filter, id: `filter:${randomUUID()}` });
  } else if (operation.type === "filter.update") {
    const index = filters.findIndex(value => value.id === operation.id);
    if (index < 0) throw new Error(t("tree.filterMissing"));
    filters[index] = { ...operation.filter, id: operation.id };
  } else if (operation.type === "filter.move") {
    const index = filters.findIndex(value => value.id === operation.id);
    if (index < 0) throw new Error(t("tree.filterMissing"));
    const target = Math.min(filters.length - 1, Math.max(0, index + operation.delta));
    const [moved] = filters.splice(index, 1);
    filters.splice(target, 0, moved!);
  } else {
    filters.splice(filters.findIndex(value => value.id === operation.id), 1);
  }
  return { ...taxonomy, pools, modules, filters };
}
