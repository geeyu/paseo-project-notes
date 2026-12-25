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

const TOKEN_SPLIT = /[\s,.;:()[\]{}"'`/\\|<>!?，。；：！？、]+/;

/** Bounded Optimal String Alignment (Damerau-Levenshtein) distance with early bailout above `maxDist`. */
function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev2 = new Array<number>(n + 1).fill(0);
  let prev1 = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      let val = Math.min(prev1[j]! + 1, curr[j - 1]! + 1, prev1[j - 1]! + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
        val = Math.min(val, prev2[j - 2]! + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2; prev2 = prev1; prev1 = curr; curr = tmp;
  }
  return prev1[n]!;
}

/** Scores one term against a weighted field (0 means no match). */
function scoreField(fieldText: string, term: string, weight: number): number {
  if (!fieldText) return 0;
  if (fieldText.includes(term)) return weight;
  const maxDist = term.length <= 4 ? 1 : term.length <= 8 ? 2 : Math.floor(term.length * 0.35);
  let best = 0;
  for (const token of fieldText.split(TOKEN_SPLIT)) {
    if (token.length < 2) continue;
    const dist = boundedEditDistance(term, token, maxDist);
    if (dist <= maxDist) {
      const ratio = dist / Math.max(term.length, token.length);
      if (ratio <= 0.35) {
        const score = weight * (1 - ratio);
        if (score > best) best = score;
      }
    }
  }
  return best;
}

/**
 * Filters indexed board notes with multi-token substring matching first (preserving board sort order and exact CJK / tag / date hits),
 * then falls back to a zero-dependency weighted Damerau-Levenshtein fuzzy matcher when a query has typos.
 */
export function searchIndexed(indexed: ReadonlyArray<SearchEntry>, query: string): BoardItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return indexed.map(entry => entry.item);
  const terms = normalized.split(/\s+/).filter(Boolean);
  const exact = indexed.filter(entry => terms.every(term => entry.text.includes(term)));
  if (exact.length > 0) return exact.map(entry => entry.item);
  if (indexed.length === 0 || normalized.length < 3) return [];
  const scored: Array<{ item: BoardItem; score: number }> = [];
  for (const entry of indexed) {
    const title = entry.item.title.toLowerCase();
    const tags = (entry.item.tags ?? []).map(tag => `#${tag}`).join(" ").toLowerCase();
    const body = entry.item.body.toLowerCase();
    let total = 0;
    let matchedAll = true;
    for (const term of terms) {
      const best = Math.max(
        scoreField(title, term, 3),
        scoreField(tags, term, 2),
        scoreField(body, term, 1.5),
        scoreField(entry.text, term, 1),
      );
      if (best <= 0) { matchedAll = false; break; }
      total += best;
    }
    if (matchedAll) scored.push({ item: entry.item, score: total });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(entry => entry.item);
}
