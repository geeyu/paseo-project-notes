import type { BoardItem } from "../shared/schema";

/** Everything a note can be found by beyond its own fields. */
export interface SearchContext {
  poolName?: string | null;
  moduleName?: string | null;
  /** Space keys/titles the note's pages belong to. */
  spaces?: readonly string[] | null;
  /** The note's pages: titles, stages, states and failure reasons. */
  pages?: ReadonlyArray<{ title?: string | null; stage?: string | null; status?: string | null; error?: string | null }> | null;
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
  if (context.moduleName) extra.push(context.moduleName);
  for (const space of context.spaces ?? []) if (space) extra.push(space);
  for (const page of context.pages ?? []) {
    if (page.title) extra.push(page.title);
    if (page.stage) extra.push(page.stage);
    if (page.status) extra.push(page.status);
    if (page.error) extra.push(page.error);
  }
  return extra.length ? `${text}\n${extra.join("\n").toLowerCase()}` : text;
}
