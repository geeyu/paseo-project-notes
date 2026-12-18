import { describe, expect, it } from "vitest";
import { addDays, collectTags, dueState, localDay, matchesDue, normalizeTags, tagKey, weekBounds } from "../shared/organize";

describe("calendar days", () => {
  it("builds and shifts local days across month, year and DST boundaries", () => {
    expect(localDay(new Date(2026, 0, 5, 23, 30))).toBe("2026-01-05");
    expect(addDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-08", 1)).toBe("2026-03-09");
    expect(addDays("2026-03-08", -1)).toBe("2026-03-07");
    expect(addDays("nonsense", 1)).toBe("nonsense");
  });

  it("spans Monday to Sunday", () => {
    expect(weekBounds("2026-11-16")).toEqual({ start: "2026-11-16", end: "2026-11-22" });
    expect(weekBounds("2026-11-22")).toEqual({ start: "2026-11-16", end: "2026-11-22" });
    expect(weekBounds("2026-11-18")).toEqual({ start: "2026-11-16", end: "2026-11-22" });
  });
});

describe("deadline filters", () => {
  const today = "2026-11-16";
  it("reads late, due-today and later days, and leaves finished work alone", () => {
    expect(dueState("2026-11-15", today, "todo")).toBe("overdue");
    expect(dueState("2026-11-15", today, "done")).toBeNull();
    expect(dueState(today, today, "todo")).toBe("today");
    expect(dueState("2026-11-20", today, "todo")).toBeNull();
    expect(dueState(null, today, "todo")).toBeNull();
  });

  it("matches today, overweight and this week", () => {
    expect(matchesDue("2026-11-15", "overdue", today)).toBe(true);
    expect(matchesDue(today, "overdue", today)).toBe(false);
    expect(matchesDue(today, "today", today)).toBe(true);
    expect(matchesDue(null, "today", today)).toBe(false);
    expect(matchesDue("2026-11-16", "week", today)).toBe(true);
    expect(matchesDue("2026-11-22", "week", today)).toBe(true);
    expect(matchesDue("2026-11-23", "week", today)).toBe(false);
    expect(matchesDue(null, "all", today)).toBe(true);
  });
});

describe("tags", () => {
  it("trims, de-duplicates case-insensitively and caps the count", () => {
    expect(normalizeTags([" 线上问题 ", "线上问题", "Bug 修复", "", "   ", "x".repeat(70)])).toEqual(["线上问题", "Bug 修复"]);
    expect(normalizeTags(["a", "A", "b"])).toEqual(["a", "b"]);
    expect(normalizeTags(Array.from({ length: 20 }, (_, index) => `t${index}`))).toHaveLength(12);
    expect(normalizeTags(null)).toEqual([]);
    expect(normalizeTags(["#ddd/xxxx", " ddd / yyyy ", "ddd"])).toEqual(["ddd/xxxx", "ddd/yyyy", "ddd"]);
    expect(tagKey(" Bug ")).toBe("bug");
  });

  it("collects tags by use count, then alphabetically", () => {
    expect(collectTags([{ tags: ["b", "a"] }, { tags: ["a"] }, {}])).toEqual([{ tag: "a", count: 2 }, { tag: "b", count: 1 }]);
  });
});
