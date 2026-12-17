import { describe, expect, it } from "vitest";
import type { BoardItem } from "../shared/board";
import { buildSlidePages, clampSlideIndex, isArchivedItem, stepSlideIndex, summarizeSlideItems } from "../client/slides-model";

const base: BoardItem = {
  id: "11111111-1111-4111-8111-111111111111", projectId: "prj_1", revision: 1, kind: "task",
  title: "任务", body: "正文", status: "todo", priority: "normal", pinned: false,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null,
};
const item = (overrides: Partial<BoardItem>): BoardItem => ({ ...base, ...overrides });

describe("slides model", () => {
  const items = [
    item({ id: "11111111-1111-4111-8111-111111111111", status: "doing", priority: "high" }),
    item({ id: "22222222-2222-4222-8222-222222222222", status: "todo", pinned: true }),
    item({ id: "33333333-3333-4333-8333-333333333333", status: "done" }),
    item({ id: "44444444-4444-4444-8444-444444444444", deletedAt: "2026-01-02T00:00:00.000Z" }),
    item({ id: "55555555-5555-4555-8555-555555555555", kind: "prompt", status: "todo", pinned: true }),
  ];

  it("summarises task statuses, priorities, pins and archived entries", () => {
    expect(summarizeSlideItems(items)).toEqual({ total: 5, todo: 2, doing: 1, done: 1, high: 1, pinned: 2, archived: 2 });
    expect(summarizeSlideItems([])).toEqual({ total: 0, todo: 0, doing: 0, done: 0, high: 0, pinned: 0, archived: 0 });
    expect(isArchivedItem(items[0]!)).toBe(false);
    expect(isArchivedItem(items[2]!)).toBe(true);
    expect(isArchivedItem(items[3]!)).toBe(true);
    expect(isArchivedItem(items[4]!)).toBe(false);
  });

  it("puts one overview page first and then one page per item in the given order", () => {
    const pages = buildSlidePages(items);
    expect(pages).toHaveLength(items.length + 1);
    expect(pages[0]).toMatchObject({ kind: "overview", stats: { total: 5 } });
    for (let index = 0; index < items.length; index++) {
      expect(pages[index + 1]).toMatchObject({ kind: "note", item: items[index] });
    }
    expect(buildSlidePages([])).toEqual([{ kind: "overview", stats: { total: 0, todo: 0, doing: 0, done: 0, high: 0, pinned: 0, archived: 0 } }]);
  });

  it("clamps paging at both ends and never wraps or auto-advances", () => {
    expect(clampSlideIndex(-3, 4)).toBe(0);
    expect(clampSlideIndex(9, 4)).toBe(3);
    expect(clampSlideIndex(1.9, 4)).toBe(1);
    expect(clampSlideIndex(2, 0)).toBe(0);
    expect(stepSlideIndex(0, 4, -1)).toBe(0);
    expect(stepSlideIndex(0, 4, 1)).toBe(1);
    expect(stepSlideIndex(3, 4, 1)).toBe(3);
    expect(stepSlideIndex(3, 4, -1)).toBe(2);
    expect(stepSlideIndex(1, 0, 1)).toBe(0);
  });
});
