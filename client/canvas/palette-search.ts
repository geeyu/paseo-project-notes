import Fuse, { type Expression, type FuseResult, type IFuseOptions } from "fuse.js";

export interface SearchablePaletteItem {
  title: string;
  subtitle?: string;
  badge?: string;
  keywords?: string;
}

const PALETTE_KEYS: NonNullable<IFuseOptions<SearchablePaletteItem>["keys"]> = [
  { name: "title", weight: 3 },
  { name: "subtitle", weight: 1.5 },
  { name: "badge", weight: 1.5 },
  { name: "keywords", weight: 1 },
];

export interface PaletteSearcher<T extends SearchablePaletteItem> {
  search(query: string): T[];
}

function rankResults<T extends SearchablePaletteItem>(
  hits: readonly FuseResult<T>[],
  lowerQuery: string,
): T[] {
  return hits
    .map((hit) => {
      const title = hit.item.title.toLowerCase();
      const tier =
        title === lowerQuery
          ? 0
          : title.startsWith(lowerQuery)
            ? 1
            : title.includes(lowerQuery)
              ? 2
              : 3;
      return { item: hit.item, tier, score: hit.score ?? 1, refIndex: hit.refIndex };
    })
    .sort((a, b) => a.tier - b.tier || a.score - b.score || a.refIndex - b.refIndex)
    .map((entry) => entry.item);
}

function tokenOrExpression(pattern: string): Expression {
  const branches: Expression[] = [
    { title: pattern },
    { subtitle: pattern },
    { badge: pattern },
    { keywords: pattern },
  ];
  return { $or: branches };
}

/**
 * Builds a reusable Fuse.js palette searcher shared by the desktop command palette and offline
 * share palette. Uses exact-substring multi-token matching first (precise CJK/badge/English hits
 * with zero false positives), falling back to typo-tolerant fuzzy matching when needed.
 */
export function createPaletteSearcher<T extends SearchablePaletteItem>(
  items: readonly T[],
): PaletteSearcher<T> {
  const exactFuse = new Fuse(items, {
    keys: PALETTE_KEYS,
    useExtendedSearch: true,
    ignoreLocation: true,
    includeScore: true,
  });
  const fuzzyFuse = new Fuse(items, {
    keys: PALETTE_KEYS,
    threshold: 0.32,
    ignoreLocation: true,
    includeScore: true,
    minMatchCharLength: 2,
  });

  return {
    search(query: string): T[] {
      const cleaned = query.trim();
      if (!cleaned) return [...items];
      const lower = cleaned.toLowerCase();
      const tokens = cleaned.split(/\s+/).filter(Boolean);

      // Extended search uses `|` as OR; fall straight to fuzzy when a token contains `|`.
      if (tokens.every((tok) => !tok.includes("|"))) {
        const exactExpr: Expression = {
          $and: tokens.map((tok) => tokenOrExpression(`'${tok}`)),
        };
        const exactHits = exactFuse.search(exactExpr);
        if (exactHits.length > 0) return rankResults(exactHits, lower);
      }

      if (cleaned.length < 2) return [];
      const fuzzyExpr: string | Expression =
        tokens.length > 1
          ? { $and: tokens.map((tok) => tokenOrExpression(tok)) }
          : cleaned;
      return rankResults(fuzzyFuse.search(fuzzyExpr), lower);
    },
  };
}
