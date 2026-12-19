import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { paseoHome } from "./store";
import { withFileLock, type FileLockOptions } from "./file-lock";
import { t } from "../shared/text";
import { poolColorSchema, taxonomySchema, type Pool, type Taxonomy } from "../shared/taxonomy";
import type { z } from "zod";
import type { taxonomyOperationSchema } from "../shared/taxonomy";

const COLORS = poolColorSchema.options;
const EMPTY: Taxonomy = { revision: 0, pools: [], filters: [] };

/**
 * Pools are one small JSON file for the whole plugin. Every access holds a cross-process lock; writes are serialized
 * in-process as well and land with a temp-file rename, so a reload mid-write never leaves half a tree.
 */
export class TaxonomyStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly root = join(paseoHome(), "plugin-data", "project-notes"), private readonly lockOptions: FileLockOptions = {}) {}

  async read(legacy: readonly { id: string; name: string }[] | (() => Promise<readonly { id: string; name: string }[]>) = []): Promise<Taxonomy> {
    const { value: stored, exists } = await this.load();
    // The library is its own tree: boards seed it once, when the file is first written. Reading it again never
    // brings back a pool the person deleted, even while that pool's board file still exists.
    if (exists) return stored;
    const seeds = typeof legacy === "function" ? await legacy() : legacy;
    if (!seeds.length) return stored;
    return withFileLock(this.lock, async owned => {
      const { value: current, exists: nowExists } = await this.load();
      if (nowExists) return current;
      const now = new Date().toISOString();
      const pools = seeds.map((entry, index): Pool => ({
        id: entry.id, name: entry.name.slice(0, 60), color: COLORS[index % COLORS.length]!, order: index, createdAt: now, repoIds: [],
      }));
      return this.commit({ ...current, pools }, current.revision, owned);
    }, this.lockOptions);
  }

  write(expectedRevision: number, change: (taxonomy: Taxonomy) => Taxonomy): Promise<Taxonomy> {
    const run = this.queue.catch(() => undefined).then(() => withFileLock(this.lock, async owned => {
      const { value: stored } = await this.load();
      if (stored.revision !== expectedRevision) throw new Error(t("tree.revision"));
      return this.commit(change(stored), expectedRevision, owned);
    }, this.lockOptions));
    this.queue = run;
    return run;
  }

  private async load(): Promise<{ value: Taxonomy; exists: boolean }> {
    const raw = await readFile(this.file, "utf8").catch(error => { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; });
    if (raw === null) return { value: EMPTY, exists: false };
    // A broken file is replaced only after it has been copied aside; a hand edit must not wipe the tree.
    try { return { value: taxonomySchema.parse(JSON.parse(raw)), exists: true }; }
    catch { await rename(this.file, `${this.file}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined); return { value: EMPTY, exists: false }; }
  }

  private async commit(next: Taxonomy, expectedRevision: number, owned?: () => Promise<void>): Promise<Taxonomy> {
    const revision = expectedRevision + 1;
    const value = taxonomySchema.parse({ ...next, revision });
    await mkdir(this.root, { recursive: true });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
      await owned?.();
      await rename(temp, this.file);
    } finally { await unlink(temp).catch(() => {}); }
    return value;
  }

  private get file() { return join(this.root, "taxonomy.json"); }
  private get lock() { return this.file + ".lock"; }
}

type Operation = z.infer<typeof taxonomyOperationSchema>;

/** One operation on the tree, validated by the shared schema before it reaches here. */
export function applyTaxonomyOperation(taxonomy: Taxonomy, operation: Operation): Taxonomy {
  const now = new Date().toISOString();
  const pools = [...taxonomy.pools], filters = [...taxonomy.filters];
  if (operation.type === "pool.create") {
    if (pools.length >= 60) throw new Error(t("tree.poolLimit"));
    pools.push({ id: `pool:${randomUUID()}`, name: operation.name, color: operation.color ?? COLORS[pools.length % COLORS.length]!, order: pools.length, createdAt: now, repoIds: [] });
  } else if (operation.type === "pool.update") {
    const pool = pools.find(value => value.id === operation.id);
    if (!pool) throw new Error(t("tree.poolMissing"));
    if (operation.name) pool.name = operation.name;
    if (operation.color) pool.color = operation.color;
    if (operation.repoIds !== undefined) pool.repoIds = [...new Set(operation.repoIds)];
  } else if (operation.type === "pool.delete") {
    const index = pools.findIndex(value => value.id === operation.id);
    if (index < 0) throw new Error(t("tree.poolMissing"));
    pools.splice(index, 1);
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
  return { ...taxonomy, pools, filters };
}
