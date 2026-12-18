/**
 * Calendar days for notes, as `YYYY-MM-DD` strings in the reader's local time. A note is due on a day, not at an
 * instant, so no time zone is stored: the string compares and sorts as text.
 */
export type DueFilter = "all" | "today" | "overdue" | "week";
export const DUE_FILTERS: DueFilter[] = ["all", "today", "overdue", "week"];

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `YYYY-MM-DD` for a Date, in local time. */
export function localDay(now: Date = new Date()): string {
  const year = now.getFullYear(), month = String(now.getMonth() + 1).padStart(2, "0"), day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function toDate(day: string): Date | null {
  const match = DAY.exec(day);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Movements across days keep local midnight, so daylight-saving shifts never move the calendar day. */
export function addDays(day: string, delta: number): string {
  const date = toDate(day);
  if (!date) return day;
  return localDay(new Date(date.getFullYear(), date.getMonth(), date.getDate() + delta));
}

/** Monday..Sunday around the given day, both ends included. */
export function weekBounds(day: string): { start: string; end: string } {
  const date = toDate(day) ?? new Date();
  const sinceMonday = (date.getDay() + 6) % 7;
  const dayMs = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const start = localDay(new Date(dayMs - sinceMonday * DAY_MS));
  return { start, end: addDays(start, 6) };
}

/** How a deadline reads today: done notes are never late, and a hidden deadline is neither. */
export function dueState(due: string | null | undefined, today: string = localDay(), status?: string): "overdue" | "today" | null {
  if (!due) return null;
  if (due === today) return "today";
  return due < today && status !== "done" ? "overdue" : null;
}

export function matchesDue(due: string | null | undefined, filter: DueFilter, today: string = localDay()): boolean {
  if (filter === "all") return true;
  if (!due) return false;
  if (filter === "today") return due === today;
  if (filter === "overdue") return due < today;
  const { start, end } = weekBounds(today);
  return due >= start && due <= end;
}

/** Tags are case-insensitive for comparison but keep the spelling they were typed with. */
export function tagKey(tag: string): string {
  return tag.trim().toLocaleLowerCase();
}

/** Deduplicated, trimmed, blank-free tags; unknown shapes fall back to no tags. */
export function normalizeTags(tags: readonly string[] | undefined | null): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>(), out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    // A tag may be hierarchical (`ddd/xxxx`) and people often type a leading `#`; both are kept as one tag without the hash.
    const tag = raw.trim().replace(/^#+/, "").replace(/\s+/g, " ").replace(/\s*\/\s*/g, "/").replace(/\/+$/, "");
    if (!tag || tag.length > 64) continue;
    const key = tagKey(tag);
    if (seen.has(key)) continue;
    seen.add(key); out.push(tag);
    if (out.length >= 12) break;
  }
  return out;
}

/** Every tag used by the given items, most-used first, ties alphabetical (locale-aware). */
export function collectTags(items: readonly { tags?: readonly string[] }[]): { tag: string; count: number }[] {
  const counts = new Map<string, { tag: string; count: number }>();
  for (const item of items) for (const tag of item.tags ?? []) {
    const key = tagKey(tag), entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { tag, count: 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** Groups hierarchical tags (`ddd/xxxx`) under their parent; a parent tag itself stays selectable. */
export function groupTags(tags: readonly string[]): { parent: string; children: string[] }[] {
  const flat: string[] = [];
  const grouped = new Map<string, { parent: string; children: string[] }>();
  for (const tag of tags) {
    const slash = tag.indexOf("/");
    if (slash < 0) { flat.push(tag); continue; }
    const parent = tag.slice(0, slash);
    let entry = grouped.get(parent);
    if (!entry) { entry = { parent, children: [] }; grouped.set(parent, entry); }
    entry.children.push(tag);
  }
  return [...(flat.length ? [{ parent: "", children: flat }] : []), ...grouped.values()];
}

/** A selected tag matches itself and every child under it (`ddd` matches `ddd/xxxx`). */
export function tagMatches(tag: string, selected: string | null): boolean {
  if (selected === null) return false;
  const wanted = tagKey(selected);
  const key = tagKey(tag);
  return key === wanted || key.startsWith(`${wanted}/`);
}
