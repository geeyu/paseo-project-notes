import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import {
  poolColorSchema,
  taxonomySchema,
  type Pool,
  type SavedFilter,
  type Taxonomy,
  type taxonomyOperationSchema,
} from "../shared/taxonomy-schema";
import { t } from "../shared/text";
import type { FileLockOptions } from "./file-lock";
import { fastBoardToken, pluginDataRoot } from "./store/schema";
import {
  bumpMetaRevision,
  enqueueUnifiedDbWrite,
  getMetaInt,
  openUnifiedDb,
  recordDomainEvent,
  setMeta,
  unifiedDbPath,
  withUnifiedTx,
} from "./unified-db";

const COLORS = poolColorSchema.options;
const TAXONOMY_REVISION_KEY = "taxonomy_revision";

interface ProjectRow {
  id: string;
  name: string;
  color: string;
  sort_order: number;
  repo_ids_json: string;
  created_at: string;
  updated_at: string;
}

interface SavedFilterRow {
  id: string;
  name: string;
  sort_order: number;
  project_id: string | null;
  payload_json: string;
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function parseFilterPayload(raw: string): { workType: SavedFilter["workType"]; status: SavedFilter["status"] } {
  try {
    const parsed = JSON.parse(raw) as { workType?: SavedFilter["workType"]; status?: SavedFilter["status"] };
    return {
      workType: parsed?.workType ?? null,
      status: parsed?.status ?? null,
    };
  } catch {
    return { workType: null, status: null };
  }
}

function readTaxonomyFromDb(db: DatabaseSync): Taxonomy {
  const revision = getMetaInt(db, TAXONOMY_REVISION_KEY, 0);
  const projectRows = db
    .prepare("SELECT id, name, color, sort_order, repo_ids_json, created_at, updated_at FROM projects ORDER BY sort_order ASC, id ASC")
    .all() as unknown as ProjectRow[];
  const filterRows = db
    .prepare("SELECT id, name, sort_order, project_id, payload_json FROM saved_filters ORDER BY sort_order ASC, id ASC")
    .all() as unknown as SavedFilterRow[];

  const pools: Pool[] = projectRows.map(row => ({
    id: row.id,
    name: row.name,
    color: row.color as Pool["color"],
    order: row.sort_order,
    createdAt: row.created_at,
    repoIds: parseStringArray(row.repo_ids_json),
  }));

  const filters: SavedFilter[] = filterRows.map(row => {
    const payload = parseFilterPayload(row.payload_json);
    return {
      id: row.id,
      name: row.name,
      poolId: row.project_id ?? null,
      workType: payload.workType,
      status: payload.status,
    };
  });

  return { revision, pools, filters };
}

/**
 * Projects (pools) & saved filters backed purely by normalized SQLite WAL v2 tables
 * (`projects`, `saved_filters`, `schema_meta('taxonomy_revision')`, `domain_events`).
 * Zero JSON files, zero `.lock` files, and atomic cascade cleanup on `pool.delete`.
 */
export class TaxonomyStore {
  constructor(private readonly root = pluginDataRoot(), _lockOptions: FileLockOptions = {}) {}

  private get dbPath(): string {
    return unifiedDbPath(this.root);
  }

  async read(
    legacy: readonly { id: string; name: string }[] | (() => Promise<readonly { id: string; name: string }[]>) = [],
  ): Promise<Taxonomy> {
    if (existsSync(this.dbPath)) {
      const db = openUnifiedDb(this.root);
      const stored = readTaxonomyFromDb(db);
      // Once initialized (revision > 0) or populated, never re-seed deleted pools.
      if (stored.revision > 0 || stored.pools.length > 0) {
        return stored;
      }
    }

    const seeds = typeof legacy === "function" ? await legacy() : legacy;
    if (!seeds.length) {
      return existsSync(this.dbPath)
        ? readTaxonomyFromDb(openUnifiedDb(this.root))
        : { revision: 0, pools: [], filters: [] };
    }

    return enqueueUnifiedDbWrite(this.dbPath, async () => {
      const db = openUnifiedDb(this.root);
      return withUnifiedTx(db, () => {
        const current = readTaxonomyFromDb(db);
        if (current.revision > 0 || current.pools.length > 0) {
          return current;
        }
        const now = new Date().toISOString();
        const pools = seeds.map((entry, index): Pool => ({
          id: entry.id,
          name: entry.name.slice(0, 60),
          color: COLORS[index % COLORS.length]!,
          order: index,
          createdAt: now,
          repoIds: [],
        }));
        return this.commitDiffInTx(db, current, { ...current, pools }, 0, now);
      });
    });
  }

  write(
    expectedRevision: number,
    change: (taxonomy: Taxonomy) => Taxonomy,
    options?: { inTx?: (db: DatabaseSync) => void },
  ): Promise<Taxonomy> {
    return enqueueUnifiedDbWrite(this.dbPath, async () => {
      const db = openUnifiedDb(this.root);
      return withUnifiedTx(db, () => {
        const stored = readTaxonomyFromDb(db);
        if (stored.revision !== expectedRevision) throw new Error(t("tree.revision"));
        const mutated = change(structuredClone(stored));
        const now = new Date().toISOString();
        const committed = this.commitDiffInTx(db, stored, mutated, expectedRevision, now);
        options?.inTx?.(db);
        return committed;
      });
    });
  }

  private commitDiffInTx(
    db: DatabaseSync,
    before: Taxonomy,
    candidateNext: Taxonomy,
    expectedRevision: number,
    now: string,
  ): Taxonomy {
    const nextRevision = expectedRevision + 1;
    const next = taxonomySchema.parse({ ...candidateNext, revision: nextRevision });

    const beforeById = new Map(before.pools.map(pool => [pool.id, pool]));
    const nextById = new Map(next.pools.map(pool => [pool.id, pool]));

    const addedPools = next.pools.filter(pool => !beforeById.has(pool.id));
    const removedPools = before.pools.filter(pool => !nextById.has(pool.id));
    const updatedPools = next.pools.filter(pool => {
      const prev = beforeById.get(pool.id);
      if (!prev) return false;
      return (
        prev.name !== pool.name
        || prev.color !== pool.color
        || prev.order !== pool.order
        || JSON.stringify(prev.repoIds) !== JSON.stringify(pool.repoIds)
      );
    });

    // 1. Upsert all surviving/added projects first so `saved_filters.project_id` FK references remain valid.
    const upsertProject = db.prepare(`
      INSERT INTO projects (id, name, color, sort_order, repo_ids_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        color = excluded.color,
        sort_order = excluded.sort_order,
        repo_ids_json = excluded.repo_ids_json,
        updated_at = excluded.updated_at
    `);
    for (const pool of next.pools) {
      upsertProject.run(
        pool.id,
        pool.name,
        pool.color,
        pool.order,
        JSON.stringify(pool.repoIds),
        pool.createdAt,
        now,
      );
    }

    // 2. Atomic cascade cleanup for every deleted pool inside the exact same transaction:
    //    eliminates TOCTOU races and ghost `poolId` resurrection when restoring trashed tasks.
    if (removedPools.length > 0) {
      const selectAffectedBoards = db.prepare("SELECT DISTINCT board_id FROM tasks WHERE pool_id = ?");
      const selectBoardRev = db.prepare("SELECT revision FROM boards WHERE project_id = ?");
      const bumpBoardToken = db.prepare(
        "UPDATE boards SET revision = ?, token = ?, updated_at = ? WHERE project_id = ?",
      );
      const clearTasks = db.prepare("UPDATE tasks SET pool_id = NULL, updated_at = ? WHERE pool_id = ?");
      const clearLinks = db.prepare(
        "DELETE FROM entity_links WHERE to_type = 'project' AND to_id = ? AND relation IN ('space_project', 'design_project')",
      );
      const selectAffectedWorkspaces = db.prepare(
        "SELECT workspace_id, payload_json FROM workspaces WHERE pool_id = ?",
      );
      const clearWorkspaceRow = db.prepare(
        "UPDATE workspaces SET pool_id = NULL, payload_json = ?, updated_at = ? WHERE workspace_id = ?",
      );
      const clearDesigns = db.prepare("UPDATE design_records SET pool_id = NULL, updated_at = ? WHERE pool_id = ?");
      const clearFilters = db.prepare("UPDATE saved_filters SET project_id = NULL WHERE project_id = ?");
      const deleteProject = db.prepare("DELETE FROM projects WHERE id = ?");

      for (const pool of removedPools) {
        const affectedBoards = selectAffectedBoards.all(pool.id) as Array<{ board_id: string }>;
        const tasksRes = clearTasks.run(now, pool.id);
        for (const { board_id } of affectedBoards) {
          const bRow = selectBoardRev.get(board_id) as { revision: number } | undefined;
          const nextBoardRev = (bRow?.revision ?? 0) + 1;
          const nextBoardToken = fastBoardToken(board_id, nextBoardRev, pool.id, now, "pool.delete");
          bumpBoardToken.run(nextBoardRev, nextBoardToken, now, board_id);
        }
        const linksRes = clearLinks.run(pool.id);
        if (Number(linksRes.changes) > 0) {
          bumpMetaRevision(db, "links_revision", now);
        }
        const affectedWorkspaces = selectAffectedWorkspaces.all(pool.id) as Array<{
          workspace_id: string;
          payload_json: string | null;
        }>;
        let clearedWorkspaces = 0;
        for (const wsRow of affectedWorkspaces) {
          let nextPayloadJson = wsRow.payload_json;
          if (wsRow.payload_json) {
            try {
              const parsed = JSON.parse(wsRow.payload_json) as Record<string, unknown>;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "poolId" in parsed) {
                delete parsed.poolId;
                parsed.updatedAt = now;
                nextPayloadJson = JSON.stringify(parsed);
              }
            } catch {
              /* preserve unreadable payload_json */
            }
          }
          const res = clearWorkspaceRow.run(nextPayloadJson, now, wsRow.workspace_id);
          clearedWorkspaces += Number(res.changes);
        }
        if (clearedWorkspaces > 0) {
          bumpMetaRevision(db, "spaces_revision", now);
        }
        const designRes = clearDesigns.run(now, pool.id);
        clearFilters.run(pool.id);
        deleteProject.run(pool.id);

        recordDomainEvent(db, {
          eventType: "project.deleted",
          aggregateType: "project",
          aggregateId: pool.id,
          actor: "user",
          payload: {
            name: pool.name,
            revision: nextRevision,
            clearedTasks: Number(tasksRes.changes),
            clearedLinks: Number(linksRes.changes),
            clearedWorkspaces,
            clearedDesigns: Number(designRes.changes),
          },
          createdAt: now,
        });
      }
    }

    // 3. Synchronize `saved_filters` in exact display order.
    const nextFilterIds = new Set(next.filters.map(f => f.id));
    const existingFilterRows = db.prepare("SELECT id FROM saved_filters").all() as Array<{ id: string }>;
    const deleteFilter = db.prepare("DELETE FROM saved_filters WHERE id = ?");
    for (const row of existingFilterRows) {
      if (!nextFilterIds.has(row.id)) deleteFilter.run(row.id);
    }

    const upsertFilter = db.prepare(`
      INSERT INTO saved_filters (id, name, sort_order, project_id, payload_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        sort_order = excluded.sort_order,
        project_id = excluded.project_id,
        payload_json = excluded.payload_json
    `);
    for (const [index, filter] of next.filters.entries()) {
      const safeProjectId = filter.poolId && nextById.has(filter.poolId) ? filter.poolId : null;
      upsertFilter.run(
        filter.id,
        filter.name,
        index,
        safeProjectId,
        JSON.stringify({ workType: filter.workType, status: filter.status }),
      );
    }

    // 4. Bump `taxonomy_revision` in `schema_meta`.
    setMeta(db, TAXONOMY_REVISION_KEY, String(nextRevision), now);

    // 5. Record immutable `domain_events` for additions, updates, or filter-only changes.
    for (const pool of addedPools) {
      recordDomainEvent(db, {
        eventType: "project.created",
        aggregateType: "project",
        aggregateId: pool.id,
        actor: "user",
        payload: { name: pool.name, color: pool.color, repoIds: pool.repoIds, revision: nextRevision },
        createdAt: now,
      });
    }
    for (const pool of updatedPools) {
      recordDomainEvent(db, {
        eventType: "project.updated",
        aggregateType: "project",
        aggregateId: pool.id,
        actor: "user",
        payload: {
          name: pool.name,
          color: pool.color,
          order: pool.order,
          repoIds: pool.repoIds,
          revision: nextRevision,
        },
        createdAt: now,
      });
    }
    if (addedPools.length === 0 && removedPools.length === 0 && updatedPools.length === 0) {
      recordDomainEvent(db, {
        eventType: "taxonomy.updated",
        aggregateType: "project",
        aggregateId: "taxonomy",
        actor: "user",
        payload: { revision: nextRevision, filterCount: next.filters.length },
        createdAt: now,
      });
    }

    return readTaxonomyFromDb(db);
  }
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
  } else if (operation.type === "pool.move") {
    const ordered = [...pools].sort((a, b) => a.order - b.order);
    const index = ordered.findIndex(value => value.id === operation.id);
    if (index < 0) throw new Error(t("tree.poolMissing"));
    const target = Math.min(ordered.length - 1, Math.max(0, index + operation.delta));
    const [moved] = ordered.splice(index, 1);
    ordered.splice(target, 0, moved!);
    pools.length = 0;
    ordered.forEach((pool, order) => pools.push({ ...pool, order }));
  } else if (operation.type === "pool.delete") {
    const index = pools.findIndex(value => value.id === operation.id);
    if (index < 0) throw new Error(t("tree.poolMissing"));
    pools.splice(index, 1);
    for (let i = 0; i < filters.length; i += 1) {
      if (filters[i]!.poolId === operation.id) {
        filters[i] = { ...filters[i]!, poolId: null };
      }
    }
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
    const index = filters.findIndex(value => value.id === operation.id);
    if (index < 0) throw new Error(t("tree.filterMissing"));
    filters.splice(index, 1);
  }
  return { ...taxonomy, pools, filters };
}
