import { existsSync } from "node:fs";
import { effectiveItemPoolId } from "../../shared/display-labels";
import { designRef } from "../../shared/links";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { keyFromDirectory } from "../canvas/paths";
import {
  listDesigns,
  readDesignMeta,
  REPORT_LIBRARY_KEY,
  updateDesignMeta,
  type DesignLibraryEntry,
  type DesignMeta,
} from "../design-library";
import type { LinkStore } from "../links";
import { pluginDataRoot } from "../store";
import { openUnifiedDb, unifiedDbPath } from "../unified-db";
import { syncSingleTaskDesignsToPool } from "./board-ops/helpers";
import { allItems, designsRoot, type AdminRuntime } from "./read-queries";

export interface MigrateHistoricalOptions {
  dryRun?: boolean;
}

export interface MigrateHistoricalResult {
  dryRun: boolean;
  scannedDesigns: number;
  linksAdded: number;
  designsLinkedToTasks: string[];
  designsLinkedToSpaces: string[];
  designsLinkedToProjects: string[];
  tasksPoolBackfilled: number;
  duplicatesArchived: string[];
  orphanedDesigns: string[];
}

/**
 * Washes historical plugin data into `links.json` + consistent metadata:
 * 1) Maps every `note-<uuid>/<slug>` design to `design_task` + `design_project`
 * 2) Maps every `ws-<sha256(cwd)[:12]>/<slug>` design to its live Paseo `workspaceId` (`design_space`) and repo's `projectId`
 * 3) Maps all SQLite `execution_runs` workspace <-> task records into `space_task` (and propagates Space designs to bound tasks)
 * 4) Backfills `poolId` on active/done tasks whose `projectId` maps cleanly to a pool's bound repo
 * 5) Optionally cleans/archives unlinked standalone duplicate folders whose exact slug already lives under a task.
 */
export async function migrateHistoricalData(
  runtime: AdminRuntime,
  options: MigrateHistoricalOptions = {},
): Promise<MigrateHistoricalResult> {
  const dryRun = options.dryRun === true;
  const root = designsRoot(runtime);

  const [entries, items, tax, workspaces, meta, linkFile] = await Promise.all([
    listDesigns({ root }).catch(() => [] as DesignLibraryEntry[]),
    allItems(runtime),
    runtime.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
    runtime.loadWorkspaces().catch(() => []),
    readDesignMeta(runtime.env).catch((): Record<string, DesignMeta> => ({})),
    runtime.links.read().catch(() => ({ version: 1 as const, revision: 0, edges: [], updatedAt: "" })),
  ]);

  const itemById = new Map(items.map(i => [i.id, i]));
  const poolByRepo = new Map<string, string>();
  for (const pool of [...tax.pools].sort((a, b) => a.order - b.order)) {
    for (const repoId of pool.repoIds) {
      if (!poolByRepo.has(repoId)) poolByRepo.set(repoId, pool.id);
    }
  }
  const wsByHash = new Map<string, { workspaceId: string; projectId?: string | null; cwd: string }>();
  for (const ws of workspaces) {
    if (!ws.cwd) continue;
    wsByHash.set(keyFromDirectory(ws.cwd), ws);
  }

  const existingIds = new Set(linkFile.edges.map(e => e.id));
  const result: MigrateHistoricalResult = {
    dryRun,
    scannedDesigns: 0,
    linksAdded: 0,
    designsLinkedToTasks: [],
    designsLinkedToSpaces: [],
    designsLinkedToProjects: [],
    tasksPoolBackfilled: 0,
    duplicatesArchived: [],
    orphanedDesigns: [],
  };

  const addEdge = async (edge: Parameters<LinkStore["link"]>[0]) => {
    const id = `${edge.relation}:${edge.fromId}->${edge.toId}`;
    if (existingIds.has(id)) return false;
    existingIds.add(id);
    result.linksAdded += 1;
    if (!dryRun) await runtime.links.link(edge);
    return true;
  };

  // Track slugs already owned by a task or workspace so standalone exact-slug duplicates can be identified cleanly.
  const canonicalSlugs = new Map<string, string>();
  for (const entry of entries) {
    const m = /^note-(.+)$/.exec(entry.key);
    if (m && itemById.has(m[1]!)) {
      canonicalSlugs.set(entry.slug, designRef(entry.key, entry.slug));
    } else if (entry.key.startsWith("ws-") && !canonicalSlugs.has(entry.slug)) {
      canonicalSlugs.set(entry.slug, designRef(entry.key, entry.slug));
    }
  }

  // 0. Ingest historical execution_runs from SQLite to link workspaceId <-> taskId (`space_task`)
  const taskByWorkspace = new Map<string, string>();
  const dataRoot = pluginDataRoot(runtime.env);
  if (existsSync(unifiedDbPath(dataRoot, runtime.env))) {
    const db = openUnifiedDb(dataRoot, runtime.env);
    const rows = db
      .prepare(
        `SELECT workspace_id, item_id, agent_id
         FROM execution_runs
         WHERE workspace_id IS NOT NULL AND item_id != ''
         ORDER BY updated_at DESC, launch_id ASC`,
      )
      .all() as Array<{ workspace_id: string | null; item_id: string; agent_id: string | null }>;
    for (const row of rows) {
      const wsId = typeof row.workspace_id === "string" && row.workspace_id.trim() ? row.workspace_id.trim() : null;
      const itemId = typeof row.item_id === "string" && row.item_id.trim() ? row.item_id.trim() : null;
      if (!wsId || !itemId || !itemById.has(itemId)) continue;
      if (!taskByWorkspace.has(wsId)) {
        taskByWorkspace.set(wsId, itemId);
      }
      await addEdge({
        relation: "space_task",
        fromType: "space",
        fromId: wsId,
        toType: "task",
        toId: itemId,
        ...(typeof row.agent_id === "string" && row.agent_id ? { agentId: row.agent_id } : {}),
      });
    }
  }

  for (const entry of entries) {
    if (entry.key === REPORT_LIBRARY_KEY) continue;
    result.scannedDesigns += 1;
    const ref = designRef(entry.key, entry.slug);
    const entryMeta = meta[ref];
    const folderNoteId = /^note-(.+)$/.exec(entry.key)?.[1];
    let linkedAny = false;

    // 1. Task link from note-<uuid> or design-meta.noteId
    const taskId = entryMeta?.noteId ?? folderNoteId ?? null;
    const task = taskId ? itemById.get(taskId) : undefined;
    if (taskId && task) {
      linkedAny = true;
      if (await addEdge({ relation: "design_task", fromType: "design", fromId: ref, toType: "task", toId: taskId, role: "primary" })) {
        result.designsLinkedToTasks.push(`${ref} -> ${taskId}`);
      }
      const taskPool = effectiveItemPoolId(task) ?? (task.repoId ? poolByRepo.get(task.repoId) : null) ?? (task.projectId !== INBOX_PROJECT_ID ? poolByRepo.get(task.projectId) ?? null : null);
      if (taskPool) {
        if (await addEdge({ relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: taskPool })) {
          result.designsLinkedToProjects.push(`${ref} -> ${taskPool}`);
        }
        if (!dryRun && entryMeta?.poolId === undefined) {
          await updateDesignMeta(entry.key, entry.slug, { poolId: taskPool, noteId: taskId }, runtime.env).catch(() => undefined);
        }
      }
    }

    // 2. Space link from ws-<hash> matched against live Paseo workspaces
    const matchedWs = wsByHash.get(entry.key);
    if (matchedWs) {
      linkedAny = true;
      if (await addEdge({ relation: "design_space", fromType: "design", fromId: ref, toType: "space", toId: matchedWs.workspaceId })) {
        result.designsLinkedToSpaces.push(`${ref} -> ${matchedWs.workspaceId}`);
      }
      const wsTaskId = !task ? taskByWorkspace.get(matchedWs.workspaceId) : undefined;
      const wsTask = wsTaskId ? itemById.get(wsTaskId) : undefined;
      if (wsTaskId && wsTask) {
        if (await addEdge({ relation: "design_task", fromType: "design", fromId: ref, toType: "task", toId: wsTaskId, role: "primary" })) {
          result.designsLinkedToTasks.push(`${ref} -> ${wsTaskId}`);
        }
      }
      const wsPool = (matchedWs.projectId ? poolByRepo.get(matchedWs.projectId) ?? null : null)
        ?? wsTask?.poolId
        ?? (wsTask?.repoId ? poolByRepo.get(wsTask.repoId) ?? null : null);
      if (wsPool && !entryMeta?.poolId) {
        if (await addEdge({ relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: wsPool })) {
          result.designsLinkedToProjects.push(`${ref} -> ${wsPool}`);
        }
        if (!dryRun) {
          await updateDesignMeta(entry.key, entry.slug, { poolId: wsPool, ...(wsTaskId ? { noteId: wsTaskId } : {}) }, runtime.env).catch(() => undefined);
        }
      }
    }

    // 3. Explicit poolId in design-meta.json or key-level meta
    const explicitPool = entryMeta?.poolId ?? meta[entry.key]?.poolId ?? null;
    if (explicitPool) {
      linkedAny = true;
      if (await addEdge({ relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: explicitPool })) {
        result.designsLinkedToProjects.push(`${ref} -> ${explicitPool}`);
      }
    }

    // 4. Standalone duplicate where key === slug and a task or workspace already owns the same slug
    // Non-destructive only: archive in design-meta.json, never permanently delete physical folders.
    if (!task && !matchedWs && entry.key === entry.slug && canonicalSlugs.has(entry.slug)) {
      result.duplicatesArchived.push(`${ref} (duplicate of ${canonicalSlugs.get(entry.slug)})`);
      if (!dryRun) {
        await updateDesignMeta(entry.key, entry.slug, { archived: true }, runtime.env).catch(() => undefined);
      }
      continue;
    }

    if (!linkedAny) result.orphanedDesigns.push(ref);
  }

  // 5. Backfill poolId on tasks that have poolId === null but a resolvable repo/project pool
  for (const item of items) {
    if (item.kind !== "task" || item.deletedAt !== null || item.poolId) continue;
    const inferredPool = (item.repoId ? poolByRepo.get(item.repoId) : null)
      ?? (item.projectId !== INBOX_PROJECT_ID ? poolByRepo.get(item.projectId) : null)
      ?? null;
    if (!inferredPool) continue;
    result.tasksPoolBackfilled += 1;
    if (!dryRun) {
      const written = await runtime.boards.write({
        projectId: item.projectId,
        requestId: `migrate-pool-${item.id}`,
        operation: { type: "update", id: item.id, expectedRevision: item.revision, fields: { poolId: inferredPool } },
      }).catch(() => null);
      if (written) {
        await syncSingleTaskDesignsToPool(runtime.links, item.id, inferredPool, runtime.env).catch(() => undefined);
      }
    }
  }

  return result;
}
