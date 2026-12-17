import type { BoardItem } from "../shared/board";

/** Pure slide planning: one overview page followed by one page per item, in the order the board already sorted. */

export interface SlideStats {
  total: number;
  todo: number;
  doing: number;
  done: number;
  high: number;
  pinned: number;
  archived: number;
}

export type SlidePage = { kind: "overview"; stats: SlideStats } | { kind: "note"; item: BoardItem };

/** A task counts as archived once completed or trashed; neither removes its design snapshot. */
export function isArchivedItem(item: Pick<BoardItem, "kind" | "status" | "deletedAt">): boolean {
  return item.deletedAt !== null || (item.kind === "task" && item.status === "done");
}

export function summarizeSlideItems(items: readonly BoardItem[]): SlideStats {
  const stats: SlideStats = { total: items.length, todo: 0, doing: 0, done: 0, high: 0, pinned: 0, archived: 0 };
  for (const item of items) {
    if (item.kind === "task") {
      if (item.status === "todo") stats.todo++;
      else if (item.status === "doing") stats.doing++;
      else if (item.status === "done") stats.done++;
    }
    if (item.priority === "high") stats.high++;
    if (item.pinned) stats.pinned++;
    if (isArchivedItem(item)) stats.archived++;
  }
  return stats;
}

export function buildSlidePages(items: readonly BoardItem[]): SlidePage[] {
  return [{ kind: "overview", stats: summarizeSlideItems(items) }, ...items.map(item => ({ kind: "note" as const, item }))];
}

export function clampSlideIndex(index: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.min(Math.max(0, Math.trunc(index)), Math.trunc(total) - 1);
}

/** Moves by `delta` pages and stays inside `[0, total - 1]`: no wrap, no auto-play. */
export function stepSlideIndex(index: number, total: number, delta: number): number {
  return clampSlideIndex(clampSlideIndex(index, total) + delta, total);
}
