export interface SearchablePaletteItem {
  title: string;
  subtitle?: string;
  badge?: string;
  keywords?: string;
}

export interface PaletteSearcher<T extends SearchablePaletteItem> {
  search(query: string): T[];
}

interface IndexedItem<T extends SearchablePaletteItem> {
  item: T;
  refIndex: number;
  title: string;
  fields: readonly [text: string, weight: number][];
}

function buildBigrams(value: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < value.length - 1; i += 1) {
    out.add(value.slice(i, i + 2));
  }
  return out;
}

function subsequenceScore(token: string, field: string): number {
  if (!token || !field || token.length > field.length) return Number.POSITIVE_INFINITY;
  let ti = 0;
  let first = -1;
  let last = -1;
  let consecutive = 0;
  let prev = -2;
  for (let fi = 0; fi < field.length && ti < token.length; fi += 1) {
    if (field.charCodeAt(fi) === token.charCodeAt(ti)) {
      if (first === -1) first = fi;
      if (fi === prev + 1) consecutive += 1;
      prev = fi;
      last = fi;
      ti += 1;
    }
  }
  if (ti < token.length) return Number.POSITIVE_INFINITY;
  const span = last - first + 1;
  // Reject very loose scattered matches on long fields (prevents false positives like "nonexistent").
  if (span > token.length * 3 + 2) return Number.POSITIVE_INFINITY;
  const densityPenalty = (span - token.length) / Math.max(1, span);
  const contigBonus = token.length > 1 ? consecutive / (token.length - 1) : 1;
  const posPenalty = Math.min(0.25, first / Math.max(1, field.length * 4));
  const score = densityPenalty * 0.65 + (1 - contigBonus) * 0.25 + posPenalty;
  return score <= 0.45 ? score : Number.POSITIVE_INFINITY;
}

function bigramScore(token: string, field: string): number {
  if (token.length < 2 || field.length < 2) return Number.POSITIVE_INFINITY;
  const tokenBigrams = buildBigrams(token);
  if (tokenBigrams.size === 0) return Number.POSITIVE_INFINITY;
  const words = field.split(/[\s/_.:-]+/).filter((w) => w.length >= 2);
  const candidates = words.length > 0 ? words : [field];
  let best = Number.POSITIVE_INFINITY;
  for (const cand of candidates) {
    if (Math.abs(cand.length - token.length) > Math.max(3, Math.ceil(token.length * 0.6))) continue;
    const candBigrams = buildBigrams(cand);
    if (candBigrams.size === 0) continue;
    let overlap = 0;
    for (const bg of tokenBigrams) {
      if (candBigrams.has(bg)) overlap += 1;
    }
    if (overlap === 0) continue;
    const dice = (2 * overlap) / (tokenBigrams.size + candBigrams.size);
    if (dice >= 0.45) {
      const dist = 1 - dice;
      if (dist < best) best = dist;
    }
  }
  return best;
}

function rankTier(title: string, lowerQuery: string): number {
  if (title === lowerQuery) return 0;
  if (title.startsWith(lowerQuery)) return 1;
  if (title.includes(lowerQuery)) return 2;
  return 3;
}

function exactMatchScore(entry: IndexedItem<SearchablePaletteItem>, tokens: readonly string[]): number | null {
  let total = 0;
  for (const token of tokens) {
    let best = Number.POSITIVE_INFINITY;
    for (const [text, weight] of entry.fields) {
      if (!text) continue;
      const idx = text.indexOf(token);
      if (idx < 0) continue;
      const boundaryBonus = idx === 0 ? 0 : /[\s/_.:-]/.test(text[idx - 1]!) ? 0.05 : 0.15;
      const lenRatio = 1 - Math.min(1, token.length / Math.max(1, text.length));
      const score = (boundaryBonus + lenRatio * 0.25) / weight;
      if (score < best) best = score;
    }
    if (!Number.isFinite(best)) return null;
    total += best;
  }
  return total / tokens.length;
}

function fuzzyMatchScore(entry: IndexedItem<SearchablePaletteItem>, tokens: readonly string[]): number | null {
  let total = 0;
  for (const token of tokens) {
    let best = Number.POSITIVE_INFINITY;
    for (const [text, weight] of entry.fields) {
      if (!text) continue;
      const sub = subsequenceScore(token, text);
      const bi = bigramScore(token, text);
      const raw = sub < bi ? sub : bi;
      if (!Number.isFinite(raw)) continue;
      const weighted = raw / weight;
      if (weighted < best) best = weighted;
    }
    if (!Number.isFinite(best)) return null;
    total += best;
  }
  return total / tokens.length;
}

/**
 * Zero-dependency palette searcher shared by the desktop command palette and offline share palette.
 * Runs multi-token exact substring matching first (precise CJK/badge/English hits with zero false
 * positives), falling back to typo-tolerant subsequence + bigram similarity scoring when needed.
 */
export function createPaletteSearcher<T extends SearchablePaletteItem>(
  items: readonly T[],
): PaletteSearcher<T> {
  const indexed: IndexedItem<T>[] = items.map((item, refIndex) => {
    const title = item.title.toLowerCase();
    const subtitle = (item.subtitle ?? "").toLowerCase();
    const badge = (item.badge ?? "").toLowerCase();
    const keywords = (item.keywords ?? "").toLowerCase();
    return {
      item,
      refIndex,
      title,
      fields: [
        [title, 3],
        [subtitle, 1.5],
        [badge, 1.5],
        [keywords, 1],
      ],
    };
  });

  return {
    search(query: string): T[] {
      const cleaned = query.trim();
      if (!cleaned) return [...items];
      const lower = cleaned.toLowerCase();
      const tokens = lower.split(/\s+/).filter(Boolean);
      if (tokens.length === 0) return [...items];

      const exactHits: Array<{ item: T; tier: number; score: number; refIndex: number }> = [];
      for (const entry of indexed) {
        const score = exactMatchScore(entry, tokens);
        if (score !== null) {
          exactHits.push({
            item: entry.item,
            tier: rankTier(entry.title, lower),
            score,
            refIndex: entry.refIndex,
          });
        }
      }
      if (exactHits.length > 0) {
        exactHits.sort((a, b) => a.tier - b.tier || a.score - b.score || a.refIndex - b.refIndex);
        return exactHits.map((hit) => hit.item);
      }

      if (cleaned.length < 2) return [];
      const fuzzyHits: Array<{ item: T; tier: number; score: number; refIndex: number }> = [];
      for (const entry of indexed) {
        const score = fuzzyMatchScore(entry, tokens);
        if (score !== null) {
          fuzzyHits.push({
            item: entry.item,
            tier: rankTier(entry.title, lower),
            score,
            refIndex: entry.refIndex,
          });
        }
      }
      fuzzyHits.sort((a, b) => a.tier - b.tier || a.score - b.score || a.refIndex - b.refIndex);
      return fuzzyHits.map((hit) => hit.item);
    },
  };
}
