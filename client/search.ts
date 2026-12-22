import Fuse, { type Expression } from "fuse.js";
import type { BoardItem } from "../shared/schema";

/** Everything a note can be found by beyond its own fields. */
export interface SearchContext {
  poolName?: string | null;
  /** Space keys/titles the note's pages belong to. */
  spaces?: readonly string[] | null;
  /** The note's pages: titles, stages, states and failure reasons. */
  pages?: ReadonlyArray<{ title?: string | null; stage?: string | null; status?: string | null; error?: string | null }> | null;
}

export interface SearchEntry {
  item: BoardItem;
  text: string;
}

// Immutable query snapshots keep unchanged item references. Weak keys do not retain removed boards.
const texts = new WeakMap<BoardItem, string>();
export function searchText(item: BoardItem, context?: SearchContext | null): string {
  let text = texts.get(item);
  if (text === undefined) {
    // Tags and the deadline are searchable too: "#线上问题" and a typed "11-20" both find their notes.
    const tags = (item.tags ?? []).map(tag => `#${tag}`).join(" ");
    text = `${item.title}\n${item.body}\n${tags}\n${item.due ?? ""}`.toLowerCase();
    texts.set(item, text);
  }
  if (!context) return text;
  const extra: string[] = [];
  if (context.poolName) extra.push(context.poolName);
  for (const space of context.spaces ?? []) if (space) extra.push(space);
  for (const page of context.pages ?? []) {
    if (page.title) extra.push(page.title);
    if (page.stage) extra.push(page.stage);
    if (page.status) extra.push(page.status);
    if (page.error) extra.push(page.error);
  }
  return extra.length ? `${text}\n${extra.join("\n").toLowerCase()}` : text;
}

/**
 * Filters indexed board notes with multi-token matching first (preserving board sort order and exact CJK / tag / date hits),
 * then falls back to weighted Fuse.js fuzzy matching when a query has typos.
 */
export function searchIndexed(indexed: ReadonlyArray<SearchEntry>, query: string): BoardItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return indexed.map(entry => entry.item);
  const terms = normalized.split(/\s+/).filter(Boolean);
  const exact = indexed.filter(entry => terms.every(term => entry.text.includes(term)));
  if (exact.length > 0) return exact.map(entry => entry.item);
  if (indexed.length === 0 || normalized.length < 3) return [];
  const fuse = new Fuse(indexed, {
    keys: [
      { name: "item.title", weight: 3 },
      { name: "item.tags", weight: 2 },
      { name: "item.body", weight: 1.5 },
      { name: "text", weight: 1 },
    ],
    threshold: 0.35,
    ignoreLocation: true,
    minMatchCharLength: 2,
  });
  const results = terms.length === 1
    ? fuse.search(terms[0]!)
    : fuse.search({
      $and: terms.map<Expression>(term => ({
        $or: ["item.title", "item.tags", "item.body", "text"].map<Expression>(key => ({ [key]: term })),
      })),
    });
  return results.map(result => result.item.item);
}
