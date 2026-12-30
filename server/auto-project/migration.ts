import { randomUUID } from "node:crypto";
import path from "node:path";
import { t } from "../../shared/i18n";
import { parseDesignRef } from "../../shared/links";
import type { BoardItem } from "../../shared/schema";
import { NO_REPO_ID, type Pool } from "../../shared/taxonomy-schema";
import { updateDesignMeta, updateDesignMetaInTx } from "../design-library";
import type { LinkSnapshotIndex, LinkStore } from "../links";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot, type BoardStore } from "../store";
import { applyTaxonomyOperation, type TaxonomyStore } from "../taxonomy";
import { enqueueUnifiedDbWrite, openUnifiedDb, unifiedDbPath, withUnifiedTx } from "../unified-db";
import {
  findPoolByName,
  pickDistinctColor,
  sanitizePoolName,
  type PoolColor,
} from "./classifier";

const MAX_POOL_WRITE_RETRIES = 3;

export interface AutoProjectDeps {
  taxonomy: TaxonomyStore;
  links: LinkStore;
  boards: BoardStore;
  launches?: { taskIdsForWorkspace(wsId: string): Promise<string[]> };
  stateBus?: WorkspaceStateBus;
  env?: Record<string, string | undefined>;
  rootDir?: string;
}

export async function createOrFindPool(
  taxonomy: TaxonomyStore,
  options: { name: string; color?: PoolColor; repoIds?: readonly string[] },
): Promise<{ pool: Pool; created: boolean }> {
  const cleanName = sanitizePoolName(options.name);
  if (!cleanName) throw new Error(t("schema.titleRequired"));
  const cleanRepoIds = [...new Set((options.repoIds ?? []).map(id => id.trim()).filter(Boolean))];

  for (let attempt = 0; attempt < MAX_POOL_WRITE_RETRIES; attempt += 1) {
    const current = await taxonomy.read();
    const existing = findPoolByName(current.pools, cleanName);
    if (existing) {
      if (cleanRepoIds.length > 0 && cleanRepoIds.some(id => !existing.repoIds.includes(id))) {
        try {
          const merged = [...new Set([...existing.repoIds, ...cleanRepoIds])].slice(0, 20);
          const updated = await taxonomy.write(current.revision, value =>
            applyTaxonomyOperation(value, { type: "pool.update", id: existing.id, repoIds: merged }),
          );
          return { pool: updated.pools.find(p => p.id === existing.id) ?? existing, created: false };
        } catch {
          continue;
        }
      }
      return { pool: existing, created: false };
    }

    const color = pickDistinctColor(current.pools, options.color);
    try {
      let createdId = "";
      const next = await taxonomy.write(current.revision, value => {
        const raced = findPoolByName(value.pools, cleanName);
        if (raced) {
          createdId = raced.id;
          return value;
        }
        const afterCreate = applyTaxonomyOperation(value, { type: "pool.create", name: cleanName, color });
        const createdPool = afterCreate.pools.find(p => !value.pools.some(old => old.id === p.id)) ?? afterCreate.pools.at(-1)!;
        createdId = createdPool.id;
        return cleanRepoIds.length > 0
          ? applyTaxonomyOperation(afterCreate, { type: "pool.update", id: createdPool.id, repoIds: cleanRepoIds.slice(0, 20) })
          : afterCreate;
      });
      const pool = next.pools.find(p => p.id === createdId) ?? findPoolByName(next.pools, cleanName);
      if (pool) return { pool, created: !current.pools.some(p => p.id === pool.id) };
    } catch (error) {
      if (attempt === MAX_POOL_WRITE_RETRIES - 1) throw error;
    }
  }
  const latest = await taxonomy.read();
  const fallback = findPoolByName(latest.pools, cleanName);
  if (fallback) return { pool: fallback, created: false };
  throw new Error(t("tree.revision"));
}

async function updateDesignProjectAtomically(
  links: LinkStore,
  designId: string,
  key: string,
  slug: string,
  targetPoolId: string | null,
  env?: Record<string, string | undefined>,
): Promise<void> {
  if (typeof links.linkInTx === "function" && typeof links.unlinkInTx === "function") {
    const dataRoot = links.file ? path.dirname(links.file) : pluginDataRoot(env);
    const dbPath = unifiedDbPath(dataRoot, env);
    await enqueueUnifiedDbWrite(dbPath, async () => {
      const db = openUnifiedDb(dataRoot, env);
      withUnifiedTx(db, () => {
        updateDesignMetaInTx(db, key, slug, { poolId: targetPoolId });
        if (targetPoolId) {
          links.linkInTx(
            { relation: "design_project", fromType: "design", fromId: designId, toType: "project", toId: targetPoolId },
            db,
          );
        } else {
          links.unlinkInTx({ relation: "design_project", fromType: "design", fromId: designId }, db);
        }
      });
    });
    return;
  }
  await updateDesignMeta(key, slug, { poolId: targetPoolId }, env);
  await links.setDesignProject(designId, targetPoolId);
}

export async function syncSingleTaskDesignsPool(
  links: LinkStore,
  linkIndex: LinkSnapshotIndex | null,
  taskId: string,
  targetPoolId: string | null,
  env?: Record<string, string | undefined>,
): Promise<void> {
  const idx = linkIndex ?? (await links.snapshotIndex().catch(() => null));
  if (!idx) return;
  for (const link of idx.designsByTask.get(taskId) ?? []) {
    const peerTasks = idx.tasksByDesign.get(link.designId) ?? [];
    if (peerTasks.some(peer => peer.taskId !== taskId)) continue;
    const parsed = parseDesignRef(link.designId);
    if (!parsed) continue;
    await updateDesignProjectAtomically(links, link.designId, parsed.key, parsed.slug, targetPoolId, env).catch(() => undefined);
  }
}

export interface MigrateSpaceEntitiesOptions {
  /** Whether to migrate unlocked tasks/ideas linked to this Space (default true). */
  migrateTasks?: boolean;
  /** Restrict migration to entities currently belonging to one of these pool IDs (e.g. previousPoolId or null). */
  onlyFromPoolIds?: ReadonlySet<string | null>;
  /** Optional actor stamped onto updated tasks (e.g. `"user"` for explicit manual Space project switch). */
  actor?: "user" | "agent" | "reconciler";
  /** Forwarded to `BoardStore.write` (true for explicit user Space project switch). */
  deriveUserLocks?: boolean;
  /** Optional requestId prefix for idempotency auditing (default `"auto-proj-mig"`). */
  requestIdPrefix?: string;
  /** Emit `stateBus` `board` / `design` notifications when entities move (default true). */
  emitStateBus?: boolean;
}

export interface MigrateSpaceEntitiesResult {
  migratedTasks: number;
  migratedDesigns: number;
}

/**
 * Single authoritative Space entity migration shared by `auto-project.ts` and `rpc-space.ts`:
 * - Migrates unlocked Space-linked tasks & ideas to `targetPool` (updating `repoId` when unlocked while
 *   strictly preserving explicit `NO_REPO_ID` projectless markers).
 * - Propagates single-task design ownership for each migrated task.
 * - Synchronizes standalone (taskless) designs belonging exclusively to this Space.
 */
export async function migrateSpaceEntitiesToPool(
  deps: Pick<AutoProjectDeps, "boards" | "links" | "launches" | "stateBus" | "env">,
  workspaceId: string,
  targetPool: Pool | null,
  options: MigrateSpaceEntitiesOptions = {},
): Promise<MigrateSpaceEntitiesResult> {
  const targetPoolId = targetPool?.id ?? null;
  const targetRepoIds = targetPool?.repoIds ?? [];
  const migrateTasks = options.migrateTasks !== false;
  const allowedSources = options.onlyFromPoolIds;
  const requestIdPrefix = options.requestIdPrefix ?? "auto-proj-mig";

  const [linkIndex, launchTaskIds] = await Promise.all([
    deps.links.snapshotIndex().catch(() => null),
    deps.launches ? deps.launches.taskIdsForWorkspace(workspaceId).catch(() => []) : Promise.resolve([]),
  ]);

  let migratedTasks = 0;
  if (migrateTasks) {
    const taskIds = [...new Set([
      ...(linkIndex?.tasksBySpace.get(workspaceId) ?? []),
      ...launchTaskIds,
    ])];

    if (taskIds.length > 0) {
      let itemsMap: Map<string, { item: BoardItem; projectId: string }>;
      if (typeof deps.boards.getItemsByIds === "function") {
        itemsMap = await deps.boards.getItemsByIds(taskIds, { includeDeleted: false }).catch(() => new Map());
      } else {
        const foundList = await Promise.all(taskIds.map(id => deps.boards.getItem(id).catch(() => null)));
        itemsMap = new Map();
        for (const found of foundList) {
          if (found) itemsMap.set(found.item.id, found);
        }
      }

      for (const taskId of taskIds) {
        const found = itemsMap.get(taskId);
        if (!found) continue;
        const { projectId, item } = found;
        if (item.deletedAt !== null || item.kind === "prompt") continue;
        if (item.lockedFields?.includes("poolId")) continue;
        const currentItemPool = item.poolId ?? null;
        if (currentItemPool === targetPoolId) continue;
        if (allowedSources && !allowedSources.has(currentItemPool)) continue;

        const fields: { poolId: string | null; repoId?: string | null; lastActor?: "user" | "agent" | "reconciler" } = {
          poolId: targetPoolId,
          ...(options.actor ? { lastActor: options.actor } : {}),
        };
        if (!item.lockedFields?.includes("repoId") && targetPool) {
          if (targetRepoIds.length > 0) {
            if (!item.repoId || !targetRepoIds.includes(item.repoId)) {
              fields.repoId = targetRepoIds[0]!;
            }
          } else if (item.repoId && item.repoId !== NO_REPO_ID) {
            // Preserve explicit NO_REPO_ID ("__none__") so projectless tasks never lose their intent.
            fields.repoId = null;
          }
        }

        try {
          await deps.boards.write(
            {
              projectId,
              requestId: `${requestIdPrefix}-${randomUUID()}`,
              operation: {
                type: "update",
                id: item.id,
                expectedRevision: item.revision,
                fields,
              },
            },
            options.deriveUserLocks ? { deriveUserLocks: true } : undefined,
          );
          await syncSingleTaskDesignsPool(deps.links, linkIndex, item.id, targetPoolId, deps.env);
          migratedTasks += 1;
        } catch {
          /* Individual revision conflict must not fail the Space project switch */
        }
      }
    }
  }

  // Also synchronize standalone (taskless) designs belonging exclusively to this Space.
  let migratedDesigns = 0;
  if (linkIndex) {
    for (const designId of linkIndex.designsBySpace.get(workspaceId) ?? []) {
      if ((linkIndex.tasksByDesign.get(designId)?.length ?? 0) > 0) continue;
      const peerSpaces = linkIndex.spacesByDesign.get(designId) ?? [];
      if (peerSpaces.some(ws => ws !== workspaceId)) continue;
      const currentDesignPool = linkIndex.projectByDesign.get(designId) ?? null;
      if (allowedSources && currentDesignPool !== targetPoolId && !allowedSources.has(currentDesignPool)) continue;
      if (allowedSources && currentDesignPool === targetPoolId) continue;
      const parsed = parseDesignRef(designId);
      if (!parsed) continue;
      await updateDesignProjectAtomically(deps.links, designId, parsed.key, parsed.slug, targetPoolId, deps.env).catch(() => undefined);
      migratedDesigns += 1;
    }
  }

  if (options.emitStateBus !== false) {
    if (migratedTasks > 0) deps.stateBus?.emit([workspaceId, "*"], "board");
    if (migratedDesigns > 0) deps.stateBus?.emit([workspaceId, "*"], "design");
  }

  return { migratedTasks, migratedDesigns };
}
