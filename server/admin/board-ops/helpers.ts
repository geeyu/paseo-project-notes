import { createHash, randomUUID } from "node:crypto";
import { sanitizeAuthorityRefs } from "../../../shared/authority-refs";
import { itemBelongsToPoolCanonical } from "../../../shared/display-labels";
import { designRef, parseDesignRef } from "../../../shared/links";
import { taskSnapshotSchema, type TaskSnapshot } from "../../../shared/schema";
import {
  designLibraryRoot,
  listDesigns,
  readDesignMeta,
  REPORT_LIBRARY_KEY,
  updateDesignKeyMeta,
  updateDesignMeta,
  type DesignMeta,
} from "../../design-library";
import type { LinkStore } from "../../links";
import type { BoardStore } from "../../store";
import { AdminError, type AdminRuntime, type TaskTransitionEvent } from "../read-queries";

export const MAX_BATCH_TASK_NODES = 30;
export const MAX_BATCH_TASK_DEPTH = 5;
export const MAX_BOARD_ITEMS = 4000;

export function deriveChildRequestId(rootRequestId: string, childPath: string): string {
  const raw = `${rootRequestId}:c:${childPath}`;
  if (raw.length <= 160) return raw;
  return `c-${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
}

export function buildMergedSnapshot(
  existing: TaskSnapshot | null | undefined,
  incoming: TaskSnapshot | null | undefined,
  nowIso: string,
  defaultSource: "agent" | "user",
): TaskSnapshot | null | undefined {
  if (incoming === undefined) return undefined;
  if (incoming === null) return null;
  const merged: Record<string, unknown> = existing ? { ...existing } : {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) merged[key] = value;
  }
  if (Array.isArray(merged.authorityRefs)) {
    const { kept } = sanitizeAuthorityRefs(merged.authorityRefs as string[]);
    if (kept.length > 0) merged.authorityRefs = kept;
    else delete merged.authorityRefs;
  }
  merged.updatedAt = incoming.updatedAt?.trim() ? incoming.updatedAt : nowIso;
  merged.source = incoming.source ?? defaultSource;
  return taskSnapshotSchema.parse(merged);
}

/** Measures raw nested children[] tree before Zod strips deeper levels, enforcing max 30 nodes and max depth 5. */
export function assertRawChildrenBounds(rawChildren: unknown): void {
  if (!Array.isArray(rawChildren) || rawChildren.length === 0) return;
  let totalNodes = 1; // count root
  let maxDepth = 1;
  const walk = (nodes: unknown[], parentDepth: number) => {
    for (const node of nodes) {
      const depth = parentDepth + 1;
      totalNodes += 1;
      if (depth > maxDepth) maxDepth = depth;
      if (maxDepth > MAX_BATCH_TASK_DEPTH) {
        throw new AdminError(
          "VALIDATION_ERROR",
          `Task children[] tree exceeds maximum depth of ${MAX_BATCH_TASK_DEPTH}`,
        );
      }
      if (totalNodes > MAX_BATCH_TASK_NODES) {
        throw new AdminError(
          "VALIDATION_ERROR",
          `Task children[] tree exceeds maximum of ${MAX_BATCH_TASK_NODES} total nodes`,
        );
      }
      if (node && typeof node === "object" && Array.isArray((node as { children?: unknown }).children)) {
        walk((node as { children: unknown[] }).children, depth);
      }
    }
  };
  walk(rawChildren, 1);
}

export function normalizeNullableId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function renderTemplateVars(template: string, vars: Record<string, string>): { rendered: string; missing: string[] } {
  const missing = new Set<string>();
  const rendered = template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key]!;
    missing.add(key);
    return match;
  });
  return { rendered, missing: [...missing] };
}

export function notifyTaskTransition(runtime: AdminRuntime, event: TaskTransitionEvent): void {
  if (!runtime.onTaskTransition) return;
  try {
    runtime.onTaskTransition(event);
  } catch {
    // Lifecycle hooks must never fail an already-committed board write.
  }
}

/**
 * Keeps single-task designs' project ownership aligned when a task moves pools.
 * Multi-task designs shared across several tasks are left untouched.
 */
export async function syncSingleTaskDesignsToPool(
  links: LinkStore,
  taskId: string,
  nextPoolId: string | null,
  env: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  const linkIndex = await links.snapshotIndex().catch(() => null);
  if (!linkIndex) return [];
  const updated: string[] = [];
  for (const link of linkIndex.designsByTask.get(taskId) ?? []) {
    const peerTasks = linkIndex.tasksByDesign.get(link.designId) ?? [];
    if (peerTasks.some(peer => peer.taskId !== taskId)) continue;
    const parsed = parseDesignRef(link.designId);
    if (!parsed) continue;
    await updateDesignMeta(parsed.key, parsed.slug, { poolId: nextPoolId }, env).catch(() => undefined);
    await links.setDesignProject(link.designId, nextPoolId).catch(() => undefined);
    updated.push(link.designId);
  }
  return updated;
}

export interface PoolDeletableCheckInput {
  poolId: string;
  boards: Pick<BoardStore, "readAll">;
  links: Pick<LinkStore, "snapshotIndex">;
  env?: Record<string, string | undefined>;
}

export interface PoolDeletableCheckResult {
  deletable: boolean;
  hasActiveTasks: boolean;
  hasActiveDesigns: boolean;
  activeTaskCount: number;
  activeDesignCount: number;
  affectedSpaces: string[];
}

/**
 * Unified pre-delete safety check shared by `AdminService.mutateProject` and `writeTaxonomyRpc`:
 * - Counts ONLY non-deleted, non-prompt, non-done tasks belonging to `poolId`
 *   (items explicitly moved out via `poolId: null` are excluded even when legacy `projectId === poolId`).
 * - Counts ONLY non-archived designs that physically exist on disk (archived or dangling `design_project`
 *   edges never lock an empty pool from deletion).
 * - Fail-closed: propagates storage/disk read errors from `boards.readAll()`, `links.snapshotIndex()`,
 *   and `listDesigns()` rather than silently returning empty arrays.
 */
export async function checkPoolDeletable(input: PoolDeletableCheckInput): Promise<PoolDeletableCheckResult> {
  const { poolId, boards, links, env = process.env } = input;
  const root = designLibraryRoot(env);
  const [snapshots, linkIndex, diskDesigns, designMeta] = await Promise.all([
    boards.readAll(),
    links.snapshotIndex(),
    listDesigns({ root }),
    readDesignMeta(env).catch((): Record<string, DesignMeta> => ({})),
  ]);

  let activeTaskCount = 0;
  for (const board of snapshots) {
    for (const item of board.items) {
      if (item.deletedAt !== null || item.kind === "prompt" || item.status === "done") continue;
      if (itemBelongsToPoolCanonical(item, poolId)) activeTaskCount += 1;
    }
  }

  const diskDesignRefs = new Set<string>();
  for (const entry of diskDesigns) {
    if (entry.key === REPORT_LIBRARY_KEY) continue;
    diskDesignRefs.add(designRef(entry.key, entry.slug));
  }

  const candidateDesignRefs = new Set<string>(linkIndex.designsByProject.get(poolId) ?? []);
  for (const entry of diskDesigns) {
    if (entry.key === REPORT_LIBRARY_KEY) continue;
    const ref = designRef(entry.key, entry.slug);
    if (linkIndex.projectByDesign.has(ref)) continue;
    const entryMeta = designMeta[ref];
    const folderPool = designMeta[entry.key]?.poolId;
    const effectivePool = entryMeta?.poolId !== undefined ? entryMeta.poolId : folderPool;
    if (effectivePool === poolId) candidateDesignRefs.add(ref);
  }

  let activeDesignCount = 0;
  for (const ref of candidateDesignRefs) {
    if (!diskDesignRefs.has(ref)) continue;
    if (designMeta[ref]?.archived) continue;
    activeDesignCount += 1;
  }

  const hasActiveTasks = activeTaskCount > 0;
  const hasActiveDesigns = activeDesignCount > 0;
  const affectedSpaces = [...(linkIndex.spacesByProject.get(poolId) ?? [])];
  return {
    deletable: !hasActiveTasks && !hasActiveDesigns,
    hasActiveTasks,
    hasActiveDesigns,
    activeTaskCount,
    activeDesignCount,
    affectedSpaces,
  };
}

export interface CleanupDeletedPoolDataInput {
  poolId: string;
  boards: Pick<BoardStore, "readAll" | "write">;
  links: Pick<LinkStore, "snapshotIndex" | "unlink">;
  env?: Record<string, string | undefined>;
}

export interface CleanupDeletedPoolDataResult {
  clearedTasks: number;
  clearedDesigns: number;
  affectedSpaces: string[];
}

/**
 * Cleans up residual references after a pool is deleted from `taxonomy.json`:
 * 1. Clears `poolId: null` on remaining non-deleted (`done`) tasks canonically belonging to `poolId`
 *    (covering legacy items where `poolId === undefined && projectId === poolId`). Soft-deleted items
 *    are left untouched to avoid any risk of resurrecting deleted tasks via multi-step restore/update/delete.
 * 2. Removes residual `design_project` and `space_project` edges and clears `poolId: null` in `design-meta.json`.
 */
export async function cleanupDeletedPoolData(
  input: CleanupDeletedPoolDataInput,
): Promise<CleanupDeletedPoolDataResult> {
  const { poolId, boards, links, env = process.env } = input;
  const [snapshots, linkIndex, designMeta] = await Promise.all([
    boards.readAll().catch(() => []),
    links.snapshotIndex().catch(() => null),
    readDesignMeta(env).catch((): Record<string, DesignMeta> => ({})),
  ]);

  let clearedTasks = 0;
  for (const board of snapshots) {
    for (const item of board.items) {
      if (item.kind === "prompt" || item.deletedAt !== null) continue;
      if (!itemBelongsToPoolCanonical(item, poolId)) continue;
      const written = await boards.write({
        projectId: board.projectId,
        requestId: `pool-del-clear-${randomUUID()}`,
        operation: {
          type: "update",
          id: item.id,
          expectedRevision: item.revision,
          fields: { poolId: null },
        },
      }).catch(() => null);
      if (written) clearedTasks += 1;
    }
  }

  const affectedSpaces = [...(linkIndex?.spacesByProject.get(poolId) ?? [])];
  const designRefsToClear = new Set<string>(linkIndex?.designsByProject.get(poolId) ?? []);
  const folderKeysToClear = new Set<string>();
  for (const [metaKey, entry] of Object.entries(designMeta)) {
    if (entry.poolId !== poolId) continue;
    if (metaKey.includes("/")) designRefsToClear.add(metaKey);
    else folderKeysToClear.add(metaKey);
  }

  await links.unlink({ relation: "design_project", toType: "project", toId: poolId }).catch(() => undefined);
  await links.unlink({ relation: "space_project", toType: "project", toId: poolId }).catch(() => undefined);

  let clearedDesigns = 0;
  for (const ref of designRefsToClear) {
    const parsed = parseDesignRef(ref);
    if (!parsed) continue;
    await updateDesignMeta(parsed.key, parsed.slug, { poolId: null }, env).catch(() => undefined);
    clearedDesigns += 1;
  }
  for (const folderKey of folderKeysToClear) {
    await updateDesignKeyMeta(folderKey, { poolId: null }, env).catch(() => undefined);
    clearedDesigns += 1;
  }

  return { clearedTasks, clearedDesigns, affectedSpaces };
}
