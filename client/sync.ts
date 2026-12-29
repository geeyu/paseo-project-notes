import type { BoardItem, BoardProject, BoardSnapshot, DashboardUpdate, UnavailableBoard } from "../shared/board";

/**
 * The shared client copy of the dashboard. `revision` is the last server revision merged into it. `unavailable` lists
 * the boards the server left out because of their size; their projects show a notice instead of stale notes.
 */
export interface DashboardData { revision: string | null; changedAt: number; projects: BoardProject[]; boards: BoardSnapshot[]; unavailable?: UnavailableBoard[]; writeEpoch?: number; pendingProjectIds?: string[] }

/** Either a full board snapshot or a compact/full `writeBoardRpc` result to merge into the local dashboard cache. */
export type BoardPatchInput =
  | BoardSnapshot
  | {
      board: BoardSnapshot;
      compact?: boolean;
      item?: BoardItem | null;
      deletedItemId?: string;
      boardRevision?: number;
      dashboardRevision?: string;
    };

export const POLL_FAST_MS = 8_000;
export const POLL_IDLE_MS = 30_000;
/** Without any change for this long, polling relaxes to the idle interval. */
export const IDLE_AFTER_MS = 60_000;

/**
 * Merges a full, partial or unchanged server update. An unchanged update returns `current`
 * itself, so React Query keeps the same data and nothing re-renders. Content tokens, not
 * numeric board revisions, are authoritative after an external backup restore. A request
 * that started before a local write cannot replace that write's result.
 */
export function mergeDashboard(current: DashboardData | undefined, update: DashboardUpdate, now: number, expectedWriteEpoch?: number): DashboardData {
  if (current && expectedWriteEpoch !== undefined && expectedWriteEpoch !== (current.writeEpoch ?? 0)) return current;
  if (update.unchanged) return current ?? { revision: null, changedAt: now, projects: [], boards: [] };
  if (update.mode === "delta" && update.baseRevision !== current?.revision) return { ...(current ?? { changedAt: now, projects: [], boards: [] }), revision: null };
  // Every server reply with data carries the full list; a write result (or an older server) keeps the current one.
  const unavailable = update.unavailable ?? current?.unavailable;
  const hidden = new Set(unavailable?.flatMap(board => board.projectId ? [board.projectId] : []));
  const removed = new Set(update.removedProjectIds ?? []);
  const boards = new Map((update.mode === "full" ? [] : current?.boards ?? []).filter(board => !hidden.has(board.projectId) && !removed.has(board.projectId)).map(board => [board.projectId, board]));
  for (const next of update.boards) {
    const previous = boards.get(next.projectId);
    if (!hidden.has(next.projectId) && (update.mode || !previous || next.revision >= previous.revision)) boards.set(next.projectId, next);
  }
  return { revision: update.revision ?? null, changedAt: now, projects: update.projects?.map(project => update.retiredProjectIds?.includes(project.id) ? { ...project, retired: true } : project) ?? current?.projects ?? [], boards: [...boards.values()], unavailable, ...(current?.writeEpoch ? { writeEpoch: current.writeEpoch } : {}) };
}

function nextPendingIds(current: readonly string[] | undefined, projectId: string, clearProject: boolean): string[] | undefined {
  if (clearProject) {
    if (!current?.length) return undefined;
    const remaining = current.filter(id => id !== projectId);
    return remaining.length ? remaining : undefined;
  }
  return [...new Set([...(current ?? []), projectId])];
}

/**
 * Applies a local write acknowledgement to the cached dashboard.
 * - Compact write replies merge only the single changed/removed item and advance `revision` directly when
 *   `dashboardRevision` is returned, avoiding a follow-up full-board reload.
 * - Full board snapshots (legacy servers / tests) merge the full board and mark `projectId` in `pendingProjectIds`.
 */
export function patchDashboard(current: DashboardData | undefined, input: BoardPatchInput, now: number): DashboardData {
  const isResult = "board" in input;
  const writeEpoch = (current?.writeEpoch ?? 0) + 1;

  if (isResult && input.compact === true) {
    const projectId = input.board.projectId;
    const nextBoardRevision = input.boardRevision ?? input.board.revision;
    const unavailable = current?.unavailable;
    const hidden = new Set(unavailable?.flatMap(board => board.projectId ? [board.projectId] : []) ?? []);
    const existingBoards = (current?.boards ?? []).filter(board => !hidden.has(board.projectId));

    let boards: BoardSnapshot[];
    if (hidden.has(projectId)) {
      boards = existingBoards;
    } else {
      const existingIndex = existingBoards.findIndex(board => board.projectId === projectId);
      const existingBoard = existingIndex >= 0 ? existingBoards[existingIndex]! : null;
      const baseItems = existingBoard ? existingBoard.items.slice() : [];
      let nextTrashCount = existingBoard?.trashCount;

      if (input.deletedItemId) {
        const idx = baseItems.findIndex(item => item.id === input.deletedItemId);
        if (idx >= 0) {
          if (nextTrashCount !== undefined && baseItems[idx]!.deletedAt !== null) {
            nextTrashCount = Math.max(0, nextTrashCount - 1);
          }
          baseItems.splice(idx, 1);
        }
      } else if (input.item) {
        const idx = baseItems.findIndex(item => item.id === input.item!.id);
        if (idx >= 0) {
          const prev = baseItems[idx]!;
          if (nextTrashCount !== undefined) {
            if (prev.deletedAt === null && input.item.deletedAt !== null) nextTrashCount += 1;
            else if (prev.deletedAt !== null && input.item.deletedAt === null) nextTrashCount = Math.max(0, nextTrashCount - 1);
          }
          baseItems[idx] = input.item;
        } else {
          if (nextTrashCount !== undefined && input.item.deletedAt !== null) nextTrashCount += 1;
          baseItems.unshift(input.item);
        }
      }

      const patchedBoard: BoardSnapshot = {
        projectId,
        revision: existingBoard ? Math.max(existingBoard.revision, nextBoardRevision) : nextBoardRevision,
        items: baseItems,
        ...(nextTrashCount !== undefined ? { trashCount: nextTrashCount } : {}),
      };
      if (existingIndex >= 0) {
        boards = existingBoards.slice();
        boards[existingIndex] = patchedBoard;
      } else {
        boards = [...existingBoards, patchedBoard];
      }
    }

    const hasDashboardRevision = typeof input.dashboardRevision === "string" && input.dashboardRevision.length > 0;
    const pending = nextPendingIds(current?.pendingProjectIds, projectId, hasDashboardRevision);
    return {
      revision: hasDashboardRevision ? input.dashboardRevision! : (current?.revision ?? null),
      changedAt: now,
      projects: current?.projects ?? [],
      boards,
      unavailable,
      ...(pending ? { pendingProjectIds: pending } : {}),
      writeEpoch,
    };
  }

  const board = isResult ? input.board : input;
  const merged = mergeDashboard(current, { boards: [board] }, now);
  const dashboardRevision = isResult && typeof input.dashboardRevision === "string" && input.dashboardRevision.length > 0
    ? input.dashboardRevision
    : null;
  const pending = nextPendingIds(current?.pendingProjectIds, board.projectId, dashboardRevision !== null);
  return {
    ...merged,
    revision: dashboardRevision ?? (current?.revision ?? null),
    ...(pending ? { pendingProjectIds: pending } : {}),
    writeEpoch,
  };
}

export function pollInterval(visible: boolean, data: Pick<DashboardData, "changedAt"> | undefined, now: number): number | false {
  if (!visible) return false;
  return data && now - data.changedAt >= IDLE_AFTER_MS ? POLL_IDLE_MS : POLL_FAST_MS;
}
