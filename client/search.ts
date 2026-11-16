import type { BoardItem } from "../shared/schema";

// Immutable query snapshots keep unchanged item references. Weak keys do not retain removed boards.
const texts = new WeakMap<BoardItem, string>();
export function searchText(item: BoardItem): string {
  let text = texts.get(item);
  if (text === undefined) {
    // Tags and the deadline are searchable too: "#线上问题" and a typed "11-20" both find their notes.
    const tags = (item.tags ?? []).map(tag => `#${tag}`).join(" ");
    text = `${item.title}\n${item.body}\n${tags}\n${item.due ?? ""}`.toLowerCase();
    texts.set(item, text);
  }
  return text;
}
