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

interface FieldIndex {
  raw: string;
  tokens: readonly string[];
  bigrams: ReadonlySet<string>;
}

interface SearchDoc {
  item: BoardItem;
  index: number;
  fields: readonly [FieldIndex, FieldIndex, FieldIndex, FieldIndex];
}

const FIELD_WEIGHTS = [3, 2, 1.5, 1] as const;
const TOKEN_SPLIT_RE = /[\s\-_/:.,;!?()[\]{}"'`]+/;
const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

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

function buildBigrams(text: string): Set<string> {
  const out = new Set<string>();
  const compact = text.replace(/\s+/g, "");
  for (let i = 0; i + 1 < compact.length; i++) out.add(compact.slice(i, i + 2));
  return out;
}

function buildField(raw: string): FieldIndex {
  return {
    raw,
    tokens: raw ? raw.split(TOKEN_SPLIT_RE).filter(Boolean) : [],
    bigrams: buildBigrams(raw),
  };
}

const indexCache = new WeakMap<ReadonlyArray<SearchEntry>, { length: number; docs: SearchDoc[] }>();

function getSearchDocs(indexed: ReadonlyArray<SearchEntry>): SearchDoc[] {
  const cached = indexCache.get(indexed);
  if (cached && cached.length === indexed.length) return cached.docs;
  const docs: SearchDoc[] = indexed.map((entry, index) => ({
    item: entry.item,
    index,
    fields: [
      buildField(entry.item.title.toLowerCase()),
      buildField((entry.item.tags ?? []).map(tag => `#${tag}`).join(" ").toLowerCase()),
      buildField(entry.item.body.toLowerCase()),
      buildField(entry.text),
    ],
  }));
  indexCache.set(indexed, { length: indexed.length, docs });
  return docs;
}

/** Bounded Damerau-Levenshtein (optimal string alignment) distance with early exit above `maxDist`. */
function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  let prev2 = new Int32Array(n + 1);
  let prev1 = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev1[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const ac = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ac === b.charCodeAt(j - 1) ? 0 : 1;
      let val = Math.min(prev1[j]! + 1, curr[j - 1]! + 1, prev1[j - 1]! + cost);
      if (i > 1 && j > 1 && ac === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
        const trans = prev2[j - 2]! + 1;
        if (trans < val) val = trans;
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2; prev2 = prev1; prev1 = curr; curr = tmp;
  }
  return prev1[n]!;
}

/** Tight ordered-subsequence check: matches when all chars appear in order within a bounded span. */
function tightSubsequenceScore(term: string, text: string, maxSpan: number): number {
  const first = term.charCodeAt(0);
  let best = 0;
  for (let start = text.indexOf(String.fromCharCode(first)); start !== -1; start = text.indexOf(String.fromCharCode(first), start + 1)) {
    let ti = 1;
    let pos = start + 1;
    const limit = Math.min(text.length, start + maxSpan);
    while (ti < term.length && pos < limit) {
      if (text.charCodeAt(pos) === term.charCodeAt(ti)) ti++;
      pos++;
    }
    if (ti === term.length) {
      const span = pos - start;
      const score = 0.65 * (term.length / span);
      if (score > best) best = score;
      if (span === term.length) break;
    }
  }
  return best;
}

function scoreFieldForTerm(field: FieldIndex, term: string, termBigrams: ReadonlySet<string>, isCjk: boolean): number {
  if (!field.raw) return 0;
  if (field.raw.includes(term)) return 1;
  if (term.length < 2) return 0;

  let best = 0;
  // 1. Token-level Damerau-Levenshtein (handles insertions, deletions, substitutions and adjacent transpositions).
  for (const token of field.tokens) {
    const maxLen = Math.max(term.length, token.length);
    if (maxLen < 3) continue;
    const maxDist = Math.min(3, Math.floor(maxLen * 0.34));
    if (maxDist <= 0) continue;
    if (Math.abs(token.length - term.length) <= maxDist) {
      const dist = boundedEditDistance(term, token, maxDist);
      if (dist <= maxDist) {
        const sim = 1 - dist / maxLen;
        if (sim > best) best = sim;
      }
    } else if (!isCjk && term.length >= 4 && token.length > term.length) {
      const prefixDistMax = Math.min(2, Math.floor(term.length * 0.3));
      const slice = token.slice(0, term.length + 1);
      const dist = boundedEditDistance(term, slice, prefixDistMax);
      if (dist <= prefixDistMax) {
        const sim = (1 - dist / slice.length) * 0.9;
        if (sim > best) best = sim;
      }
    }
  }
  if (best >= 0.85) return best;

  // 2. Bigram overlap (catches CJK/compound typos and missing characters).
  if (termBigrams.size >= 2 && field.bigrams.size > 0) {
    let overlap = 0;
    for (const bg of termBigrams) if (field.bigrams.has(bg)) overlap++;
    const ratio = overlap / termBigrams.size;
    const threshold = isCjk ? 0.5 : 0.6;
    if (ratio >= threshold) {
      const score = 0.5 + 0.4 * ratio;
      if (score > best) best = score;
    }
  }

  // 3. Tight ordered subsequence (handles skipped characters in CJK phrases and identifiers).
  if (best === 0 && (isCjk ? term.length >= 2 : term.length >= 4)) {
    const maxSpan = isCjk ? term.length * 2 + 2 : term.length + 2;
    const sub = tightSubsequenceScore(term, field.raw, maxSpan);
    if (sub > best) best = sub;
  }

  return best;
}

/**
 * Filters indexed board notes with multi-token substring matching first (preserving board sort order and exact CJK / tag / date hits),
 * then falls back to pure-TS weighted fuzzy matching (Damerau-Levenshtein + bigram overlap + tight subsequence) when a query has typos.
 */
export function searchIndexed(indexed: ReadonlyArray<SearchEntry>, query: string): BoardItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return indexed.map(entry => entry.item);
  const terms = normalized.split(/\s+/).filter(Boolean);
  const exact = indexed.filter(entry => terms.every(term => entry.text.includes(term)));
  if (exact.length > 0) return exact.map(entry => entry.item);
  if (indexed.length === 0 || normalized.length < 3) return [];

  const docs = getSearchDocs(indexed);
  const preparedTerms = terms.map(term => ({
    term,
    bigrams: buildBigrams(term),
    isCjk: CJK_RE.test(term),
  }));

  const scored: Array<{ item: BoardItem; score: number; index: number }> = [];
  for (const doc of docs) {
    let total = 0;
    let matchedAll = true;
    for (const { term, bigrams, isCjk } of preparedTerms) {
      let termBest = 0;
      for (let i = 0; i < doc.fields.length; i++) {
        const s = scoreFieldForTerm(doc.fields[i]!, term, bigrams, isCjk);
        if (s > 0) {
          const weighted = s * FIELD_WEIGHTS[i]!;
          if (weighted > termBest) termBest = weighted;
        }
      }
      if (termBest === 0) {
        matchedAll = false;
        break;
      }
      total += termBest;
    }
    if (matchedAll) scored.push({ item: doc.item, score: total, index: doc.index });
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(entry => entry.item);
}
