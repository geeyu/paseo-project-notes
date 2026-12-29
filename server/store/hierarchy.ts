import type { DatabaseSync } from "node:sqlite";
import { t as i18nT } from "../../shared/i18n";
import { wouldCreateCycle } from "../../shared/tree";
import {
  boardToken,
  compactBoardBytes,
  loadReceipts,
  loadStoredItems,
  parseItem,
  stripItem,
  type HierarchyNode,
  type StoredItem,
} from "./schema";

export function loadGlobalHierarchy(
  db: DatabaseSync,
  currentProjectId: string,
  currentItems: readonly StoredItem[],
  includeCurrentDeleted: boolean,
): HierarchyNode[] {
  const rows = db
    .prepare("SELECT project_id, item_id, item_json, deleted_at FROM items WHERE deleted_at IS NULL")
    .all() as Array<{ project_id: string; item_id: string; item_json: string; deleted_at: string | null }>;
  const nodes: HierarchyNode[] = [];
  for (const row of rows) {
    if (row.project_id === currentProjectId) continue;
    const parsed = parseItem(row.item_json);
    nodes.push({
      id: parsed.id,
      parentId: parsed.parentId ?? null,
      kind: parsed.kind,
      deletedAt: row.deleted_at,
    });
  }
  for (const item of currentItems) {
    if (includeCurrentDeleted || item.deletedAt === null) {
      nodes.push({
        id: item.id,
        parentId: item.parentId ?? null,
        kind: item.kind,
        deletedAt: item.deletedAt,
      });
    }
  }
  return nodes;
}

/** Validates that `parentId` points to an active, non-prompt WorkNode (same board or cross-board in SQLite) without creating a cycle. */
export function validateParent(
  db: DatabaseSync,
  projectId: string,
  items: readonly StoredItem[],
  nodeId: string | null,
  parentId: string | null | undefined,
  nodeKind: string,
): void {
  if (parentId === null || parentId === undefined) return;
  const invalidMessage = () => i18nT("serverStore.invalidParent") || "Invalid parent task";
  if (nodeKind === "prompt") throw new Error(invalidMessage());
  if (nodeId && parentId === nodeId) throw new Error(invalidMessage());

  const localById = new Map(items.map(entry => [entry.id, entry]));
  const localParent = localById.get(parentId);
  if (localParent) {
    if (localParent.deletedAt !== null || localParent.kind === "prompt") {
      throw new Error(invalidMessage());
    }
    if (!nodeId) return;
    // Fast path: walk the ancestor chain locally; query SQLite globally only if any ancestor crosses boards.
    const visited = new Set<string>([nodeId]);
    let cursor: string | null = localParent.id;
    let crossesBoard = false;
    while (cursor) {
      if (visited.has(cursor)) throw new Error(invalidMessage());
      visited.add(cursor);
      const node = localById.get(cursor);
      if (!node) {
        crossesBoard = true;
        break;
      }
      cursor = node.parentId ?? null;
    }
    if (!crossesBoard) return;
  }

  const globalItems = loadGlobalHierarchy(db, projectId, items, false);
  const globalParent = globalItems.find(entry => entry.id === parentId);
  if (!globalParent || globalParent.deletedAt !== null || globalParent.kind === "prompt") {
    throw new Error(invalidMessage());
  }
  if (nodeId && wouldCreateCycle(globalItems, nodeId, parentId)) {
    throw new Error(invalidMessage());
  }
}

/** Resolves the nearest surviving, active, non-prompt ancestor when reparenting children of deleted/purged/demoted nodes. */
export function resolveLiveFallbackParent(
  items: readonly HierarchyNode[],
  candidateId: string | null | undefined,
  excludedIds: ReadonlySet<string>,
): string | null {
  if (!candidateId) return null;
  const byId = new Map(items.map(entry => [entry.id, entry]));
  const visited = new Set<string>();
  let cursor: string | null = candidateId;
  while (cursor) {
    if (visited.has(cursor)) return null;
    visited.add(cursor);
    const node = byId.get(cursor);
    if (!node) return null;
    if (!excludedIds.has(node.id) && node.deletedAt === null && node.kind !== "prompt") return node.id;
    cursor = node.parentId ?? null;
  }
  return null;
}

/** Sanitizes legacy imported parent links: preserves valid trees while clearing missing, trashed, self, prompt, or cyclic links. */
export function sanitizeLegacyParents(items: StoredItem[]): void {
  const byId = new Map(items.map(entry => [entry.id, entry]));
  const rawParent = new Map<string, string | null>();
  for (const item of items) {
    const pid = item.kind === "prompt" ? null : (item.parentId ?? null);
    if (!pid || pid === item.id) {
      rawParent.set(item.id, null);
      continue;
    }
    const parent = byId.get(pid);
    if (!parent || parent.deletedAt !== null || parent.kind === "prompt") {
      rawParent.set(item.id, null);
      continue;
    }
    rawParent.set(item.id, pid);
  }
  const safeParent = new Map<string, string | null>();
  for (const item of items) {
    const pid = rawParent.get(item.id) ?? null;
    if (!pid) {
      safeParent.set(item.id, null);
      continue;
    }
    const visited = new Set<string>([item.id]);
    let cursor: string | null = pid;
    let cyclic = false;
    while (cursor) {
      if (visited.has(cursor)) {
        cyclic = true;
        break;
      }
      visited.add(cursor);
      cursor = rawParent.get(cursor) ?? null;
    }
    safeParent.set(item.id, cyclic ? null : pid);
  }
  for (const item of items) {
    item.parentId = safeParent.get(item.id) ?? null;
  }
}

/**
 * Promotes active direct children of removed/demoted nodes (both in the current board and in any other board
 * inside the same SQLite transaction) to the nearest surviving non-prompt ancestor.
 */
export function promoteDirectChildren(
  db: DatabaseSync,
  currentProjectId: string,
  items: StoredItem[],
  removedTargets: ReadonlyArray<Pick<StoredItem, "id" | "parentId">>,
  now: string,
  reparentedIds: string[],
  touchedOtherProjects: Set<string>,
): void {
  if (removedTargets.length === 0) return;
  const removedIds = removedTargets.map(target => target.id);
  const removedSet = new Set(removedIds);

  const otherProjectIds = new Set<string>();
  const CHUNK_SIZE = 400;
  for (let i = 0; i < removedIds.length; i += CHUNK_SIZE) {
    const chunk = removedIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT DISTINCT project_id FROM items WHERE project_id != ? AND deleted_at IS NULL AND json_extract(item_json, '$.parentId') IN (${placeholders})`,
      )
      .all(currentProjectId, ...chunk) as Array<{ project_id: string }>;
    for (const row of rows) otherProjectIds.add(row.project_id);
  }

  const hasLocalChildren = items.some(
    child =>
      child.deletedAt === null
      && !removedSet.has(child.id)
      && Boolean(child.parentId && removedSet.has(child.parentId)),
  );
  const localById = new Map(items.map(entry => [entry.id, entry]));
  const targetCrossesBoard = removedTargets.some(target => {
    let cursor = target.parentId ?? null;
    const visited = new Set<string>([target.id]);
    while (cursor) {
      if (visited.has(cursor)) return false;
      visited.add(cursor);
      const node = localById.get(cursor);
      if (!node) return true;
      cursor = node.parentId ?? null;
    }
    return false;
  });

  const needGlobal = otherProjectIds.size > 0 || (hasLocalChildren && targetCrossesBoard);
  const lookupNodes: readonly HierarchyNode[] = needGlobal
    ? loadGlobalHierarchy(db, currentProjectId, items, true)
    : items;

  for (const child of items) {
    if (child.deletedAt === null && !removedSet.has(child.id) && child.parentId && removedSet.has(child.parentId)) {
      const nextParent = resolveLiveFallbackParent(lookupNodes, child.parentId, new Set([...removedSet, child.id]));
      child.parentId = nextParent;
      child.revision += 1;
      child.updatedAt = now;
      reparentedIds.push(child.id);
    }
  }

  if (otherProjectIds.size === 0) return;

  const updateOtherItemStmt = db.prepare(
    "UPDATE items SET item_json = ?, history_keys_json = ?, deleted_at = ?, updated_at = ? WHERE project_id = ? AND item_id = ?",
  );
  const updateOtherBoardStmt = db.prepare(
    "UPDATE boards SET revision = ?, token = ?, approx_bytes = ?, updated_at = ? WHERE project_id = ?",
  );
  for (const otherProjectId of otherProjectIds) {
    const otherBoardRow = db
      .prepare("SELECT revision FROM boards WHERE project_id = ?")
      .get(otherProjectId) as { revision: number } | undefined;
    const otherItems = loadStoredItems(db, otherProjectId);
    const otherReceipts = loadReceipts(db, otherProjectId);
    let changed = false;
    for (const child of otherItems) {
      if (child.deletedAt === null && child.parentId && removedSet.has(child.parentId)) {
        const nextParent = resolveLiveFallbackParent(lookupNodes, child.parentId, new Set([...removedSet, child.id]));
        child.parentId = nextParent;
        child.revision += 1;
        child.updatedAt = now;
        updateOtherItemStmt.run(
          JSON.stringify(stripItem(child)),
          JSON.stringify(child.historyKeys ?? []),
          child.deletedAt,
          child.updatedAt,
          otherProjectId,
          child.id,
        );
        changed = true;
      }
    }
    if (changed) {
      const otherRevision = (otherBoardRow?.revision ?? 0) + 1;
      const otherCleanItems = otherItems.map(stripItem);
      const otherToken = boardToken(otherProjectId, otherRevision, otherCleanItems);
      const otherApproxBytes = compactBoardBytes(otherProjectId, otherRevision, otherItems, otherReceipts);
      updateOtherBoardStmt.run(otherRevision, otherToken, otherApproxBytes, now, otherProjectId);
      touchedOtherProjects.add(otherProjectId);
    }
  }
}
