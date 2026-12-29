import type { DatabaseSync } from "node:sqlite";
import { t as i18nT } from "../../shared/i18n";
import {
  baseBoardOverheadBytes,
  boardToken,
  compactBoardBytes,
  fastBoardToken,
  loadReceipts,
  loadStoredItems,
  parseItem,
  stripItem,
  type BoardItem,
  type HierarchyNode,
  type StoredItem,
} from "./schema";

interface HierarchyPointRow {
  project_id: string;
  parent_id: string | null;
  kind: string | null;
  deleted_at: string | null;
}

const HIERARCHY_POINT_SQL =
  "SELECT project_id, json_extract(item_json, '$.parentId') AS parent_id, json_extract(item_json, '$.kind') AS kind, deleted_at FROM items WHERE item_id = ? LIMIT 1";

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

/**
 * Validates that `parentId` points to an active, non-prompt WorkNode (same board or cross-board in SQLite)
 * without creating a cycle, walking only the ancestor chain in O(depth) via `idx_items_item_id`.
 */
export function validateParent(
  db: DatabaseSync,
  _projectId: string,
  _items: readonly StoredItem[] | null,
  nodeId: string | null,
  parentId: string | null | undefined,
  nodeKind: string,
): void {
  if (parentId === null || parentId === undefined) return;
  const invalidMessage = () => i18nT("serverStore.invalidParent") || "Invalid parent task";
  if (nodeKind === "prompt") throw new Error(invalidMessage());
  if (nodeId && parentId === nodeId) throw new Error(invalidMessage());

  const lookup = db.prepare(HIERARCHY_POINT_SQL);
  const parentRow = lookup.get(parentId) as HierarchyPointRow | undefined;
  if (!parentRow || parentRow.deleted_at !== null || parentRow.kind === "prompt") {
    throw new Error(invalidMessage());
  }
  if (!nodeId) return;

  const visited = new Set<string>([nodeId, parentId]);
  let cursor: string | null = parentRow.parent_id ?? null;
  let guard = 0;
  while (cursor && guard < 512) {
    if (visited.has(cursor)) throw new Error(invalidMessage());
    visited.add(cursor);
    const anc = lookup.get(cursor) as HierarchyPointRow | undefined;
    if (!anc || anc.deleted_at !== null) break;
    cursor = anc.parent_id ?? null;
    guard += 1;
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

/** O(depth) SQLite ancestor resolver avoiding full-database hierarchy loads during child promotion. */
function resolveLiveFallbackParentSql(
  lookup: ReturnType<DatabaseSync["prepare"]>,
  removedParentById: ReadonlyMap<string, string | null>,
  candidateId: string | null | undefined,
  excludedIds: ReadonlySet<string>,
): string | null {
  if (!candidateId) return null;
  const visited = new Set<string>();
  let cursor: string | null = candidateId;
  let guard = 0;
  while (cursor && guard < 512) {
    if (visited.has(cursor)) return null;
    visited.add(cursor);
    guard += 1;
    if (removedParentById.has(cursor)) {
      cursor = removedParentById.get(cursor) ?? null;
      continue;
    }
    const row = lookup.get(cursor) as HierarchyPointRow | undefined;
    if (!row) return null;
    if (!excludedIds.has(cursor) && row.deleted_at === null && row.kind !== "prompt") {
      return cursor;
    }
    cursor = row.parent_id ?? null;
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

export interface IncrementalReparentResult {
  reparentedCurrent: Array<{ before: BoardItem; after: BoardItem }>;
  currentBytesDelta: number;
}

/**
 * Incrementally promotes active direct children of removed/demoted nodes (both in `currentProjectId` and across
 * all other boards in the same SQLite transaction) using `idx_items_parent_id` + O(depth) ancestor point lookups.
 */
export function promoteDirectChildrenIncremental(
  db: DatabaseSync,
  currentProjectId: string,
  removedTargets: ReadonlyArray<{ id: string; parentId?: string | null }>,
  now: string,
  touchedOtherProjects: Set<string>,
): IncrementalReparentResult {
  if (removedTargets.length === 0) {
    return { reparentedCurrent: [], currentBytesDelta: 0 };
  }
  const removedIds = removedTargets.map(target => target.id);
  const removedSet = new Set(removedIds);
  const removedParentById = new Map<string, string | null>(
    removedTargets.map(target => [target.id, target.parentId ?? null]),
  );

  const childRows: Array<{ project_id: string; item_id: string; item_json: string }> = [];
  const CHUNK_SIZE = 400;
  for (let i = 0; i < removedIds.length; i += CHUNK_SIZE) {
    const chunk = removedIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT project_id, item_id, item_json FROM items WHERE deleted_at IS NULL AND json_extract(item_json, '$.parentId') IN (${placeholders})`,
      )
      .all(...chunk) as Array<{ project_id: string; item_id: string; item_json: string }>;
    for (const row of rows) {
      if (!removedSet.has(row.item_id)) childRows.push(row);
    }
  }

  if (childRows.length === 0) {
    return { reparentedCurrent: [], currentBytesDelta: 0 };
  }

  const lookup = db.prepare(HIERARCHY_POINT_SQL);
  const updateItemStmt = db.prepare(
    "UPDATE items SET item_json = ?, updated_at = ? WHERE project_id = ? AND item_id = ?",
  );
  const reparentedCurrent: Array<{ before: BoardItem; after: BoardItem }> = [];
  let currentBytesDelta = 0;
  const otherDeltas = new Map<string, { firstChildId: string; bytesDelta: number }>();

  for (const row of childRows) {
    const before = parseItem(row.item_json);
    if (before.deletedAt !== null || !before.parentId || !removedSet.has(before.parentId)) continue;
    const excluded = new Set(removedSet);
    excluded.add(before.id);
    const nextParent = resolveLiveFallbackParentSql(lookup, removedParentById, before.parentId, excluded);
    const after: BoardItem = {
      ...before,
      parentId: nextParent,
      revision: before.revision + 1,
      updatedAt: now,
    };
    const afterJson = JSON.stringify(after);
    const delta = Buffer.byteLength(afterJson) - Buffer.byteLength(row.item_json);
    updateItemStmt.run(afterJson, now, row.project_id, after.id);

    if (row.project_id === currentProjectId) {
      reparentedCurrent.push({ before, after });
      currentBytesDelta += delta;
    } else {
      const existing = otherDeltas.get(row.project_id);
      if (existing) existing.bytesDelta += delta;
      else otherDeltas.set(row.project_id, { firstChildId: after.id, bytesDelta: delta });
    }
  }

  if (otherDeltas.size > 0) {
    const selectOtherBoard = db.prepare("SELECT revision, approx_bytes FROM boards WHERE project_id = ?");
    const updateOtherBoard = db.prepare(
      "UPDATE boards SET revision = ?, token = ?, approx_bytes = ?, updated_at = ? WHERE project_id = ?",
    );
    for (const [otherProjectId, info] of otherDeltas) {
      const boardRow = selectOtherBoard.get(otherProjectId) as
        | { revision: number; approx_bytes: number }
        | undefined;
      const otherRevision = (boardRow?.revision ?? 0) + 1;
      const otherToken = fastBoardToken(otherProjectId, otherRevision, info.firstChildId, now, "reparent");
      const otherApproxBytes = Math.max(
        baseBoardOverheadBytes(otherProjectId),
        (boardRow?.approx_bytes ?? baseBoardOverheadBytes(otherProjectId)) + info.bytesDelta,
      );
      updateOtherBoard.run(otherRevision, otherToken, otherApproxBytes, now, otherProjectId);
      touchedOtherProjects.add(otherProjectId);
    }
  }

  return { reparentedCurrent, currentBytesDelta };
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
