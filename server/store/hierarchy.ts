import type { DatabaseSync } from "node:sqlite";
import { t as i18nT } from "../../shared/i18n";
import {
  TASK_SELECT_COLUMNS,
  baseBoardOverheadBytes,
  fastBoardToken,
  taskRowToBoardItem,
  type BoardItem,
  type HierarchyNode,
  type StoredItem,
  type TaskRow,
} from "./schema";

interface HierarchyPointRow {
  board_id: string;
  parent_id: string | null;
  kind: string | null;
  deleted_at: string | null;
}

const HIERARCHY_POINT_SQL = "SELECT board_id, parent_id, kind, deleted_at FROM tasks WHERE id = ? LIMIT 1";

export function loadGlobalHierarchy(
  db: DatabaseSync,
  currentProjectId: string,
  currentItems: readonly StoredItem[],
  includeCurrentDeleted: boolean,
): HierarchyNode[] {
  const rows = db
    .prepare("SELECT id, board_id, parent_id, kind, deleted_at FROM tasks WHERE deleted_at IS NULL")
    .all() as Array<{ id: string; board_id: string; parent_id: string | null; kind: string; deleted_at: string | null }>;
  const nodes: HierarchyNode[] = [];
  for (const row of rows) {
    if (row.board_id === currentProjectId) continue;
    nodes.push({
      id: row.id,
      parentId: row.parent_id ?? null,
      kind: row.kind as BoardItem["kind"],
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
 * Validates that `parentId` points to an active task (same board or cross-board in SQLite)
 * without creating a cycle, walking only the ancestor chain in O(depth) via `tasks(id)` PRIMARY KEY.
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

/** Resolves the nearest surviving, active ancestor when reparenting children of deleted/purged nodes. */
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

export interface IncrementalReparentResult {
  reparentedCurrent: Array<{ before: BoardItem; after: BoardItem }>;
  currentBytesDelta: number;
}

/**
 * Incrementally promotes active direct children of removed nodes (both in `currentProjectId` and across
 * all other boards in the same SQLite transaction) using `idx_tasks_parent` + O(depth) ancestor point lookups.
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

  const childRows: TaskRow[] = [];
  const CHUNK_SIZE = 400;
  for (let i = 0; i < removedIds.length; i += CHUNK_SIZE) {
    const chunk = removedIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE deleted_at IS NULL AND parent_id IN (${placeholders})`,
      )
      .all(...chunk) as unknown as TaskRow[];
    for (const row of rows) {
      if (!removedSet.has(row.id)) childRows.push(row);
    }
  }

  if (childRows.length === 0) {
    return { reparentedCurrent: [], currentBytesDelta: 0 };
  }

  const lookup = db.prepare(HIERARCHY_POINT_SQL);
  const updateTaskStmt = db.prepare(
    "UPDATE tasks SET parent_id = ?, revision = ?, updated_at = ? WHERE id = ?",
  );
  const reparentedCurrent: Array<{ before: BoardItem; after: BoardItem }> = [];
  let currentBytesDelta = 0;
  const otherDeltas = new Map<string, { firstChildId: string; bytesDelta: number }>();

  for (const row of childRows) {
    const before = taskRowToBoardItem(row);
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
    const delta = Buffer.byteLength(JSON.stringify(after)) - Buffer.byteLength(JSON.stringify(before));
    updateTaskStmt.run(nextParent, after.revision, now, after.id);

    if (row.board_id === currentProjectId) {
      reparentedCurrent.push({ before, after });
      currentBytesDelta += delta;
    } else {
      const existing = otherDeltas.get(row.board_id);
      if (existing) existing.bytesDelta += delta;
      else otherDeltas.set(row.board_id, { firstChildId: after.id, bytesDelta: delta });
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
