import type { DatabaseSync } from "node:sqlite";
import type { BoardItem } from "../../shared/schema";
import { ftsQuoteTerm, parseItem } from "./schema";

export function querySearchScope(
  db: DatabaseSync,
  options: {
    inboxProjectId: string;
    promptsOnly: boolean;
    initialUnavailableCount: number;
    maxFileBytes: number;
    maxTotalBytes: number;
  },
): {
  eligibleProjectIds: string[];
  unavailableCount: number;
  hasNonInboxCandidates: boolean;
} {
  const rows = db
    .prepare("SELECT project_id, approx_bytes FROM boards ORDER BY approx_bytes ASC, project_id ASC")
    .all() as Array<{ project_id: string; approx_bytes: number }>;
  const eligibleProjectIds: string[] = [];
  let total = 0;
  let skipped = options.initialUnavailableCount;
  for (const row of rows) {
    if (row.approx_bytes > options.maxFileBytes || total + row.approx_bytes > options.maxTotalBytes) {
      skipped++;
    } else {
      total += row.approx_bytes;
      eligibleProjectIds.push(row.project_id);
    }
  }

  const nonInbox = eligibleProjectIds.filter(id => id !== options.inboxProjectId);
  let hasNonInboxCandidates = false;
  if (nonInbox.length > 0) {
    const placeholders = nonInbox.map(() => "?").join(", ");
    const sql = options.promptsOnly
      ? `SELECT 1 AS hit FROM items WHERE deleted_at IS NULL AND project_id IN (${placeholders}) AND json_extract(item_json, '$.kind') = 'prompt' LIMIT 1`
      : `SELECT 1 AS hit FROM items WHERE deleted_at IS NULL AND project_id IN (${placeholders}) LIMIT 1`;
    hasNonInboxCandidates = Boolean(db.prepare(sql).get(...nonInbox));
  }
  return { eligibleProjectIds, unavailableCount: skipped, hasNonInboxCandidates };
}

/**
 * Full-text search backed by SQLite FTS5 (`trigram` + `bm25`). Queries >= 3 characters use the
 * FTS5 trigram index directly; shorter 1–2 character terms use indexed SQL substring matching.
 * Project-name matching is combined with FTS content matching so every whitespace-separated term
 * matches either the item's title/body or its project name.
 */
export function querySearchItems(
  db: DatabaseSync,
  options: {
    query: string;
    eligibleProjectIds: readonly string[];
    promptsOnly: boolean;
    projectNames: ReadonlyMap<string, string>;
    fallbackProjectName: string;
  },
): { matches: Array<{ item: BoardItem; rank: number }>; allActive: BoardItem[] | null } {
  const eligibleSet = new Set(options.eligibleProjectIds);
  const placeholders = options.eligibleProjectIds.map(() => "?").join(", ");
  const kindClause = options.promptsOnly ? " AND json_extract(item_json, '$.kind') = 'prompt'" : "";
  const needle = options.query.trim().toLocaleLowerCase();
  const terms = needle ? needle.split(/\s+/).filter(Boolean) : [];

  if (terms.length === 0) {
    const rows = db
      .prepare(`SELECT item_json FROM items WHERE deleted_at IS NULL AND project_id IN (${placeholders})${kindClause}`)
      .all(...options.eligibleProjectIds) as Array<{ item_json: string }>;
    return {
      matches: rows.map(r => ({ item: parseItem(r.item_json), rank: 0 })),
      allActive: null,
    };
  }

  // Per term, collect matched item keys (`projectId\0itemId`) from SQLite FTS5 / instr + project-name matches.
  let intersection: Map<string, number> | null = null;
  for (const term of terms) {
    const termRanks = new Map<string, number>();

    // 1. Content matches via SQLite FTS5 trigram (>= 3 codepoints) or SQL instr (< 3 codepoints).
    const cpLength = Array.from(term).length;
    if (cpLength >= 3) {
      const ftsRows = db
        .prepare(`SELECT project_id, item_id, bm25(items_fts, 0, 0, 3.0, 1.5) AS rank FROM items_fts WHERE items_fts MATCH ?`)
        .all(ftsQuoteTerm(term)) as Array<{ project_id: string; item_id: string; rank: number }>;
      for (const row of ftsRows) {
        if (!eligibleSet.has(row.project_id)) continue;
        termRanks.set(`${row.project_id}\0${row.item_id}`, row.rank);
      }
    } else {
      const subRows = db
        .prepare(`SELECT project_id, item_id FROM items_fts WHERE instr(lower(title), ?) > 0 OR instr(lower(body), ?) > 0`)
        .all(term, term) as Array<{ project_id: string; item_id: string }>;
      for (const row of subRows) {
        if (!eligibleSet.has(row.project_id)) continue;
        termRanks.set(`${row.project_id}\0${row.item_id}`, -1);
      }
    }

    // 2. Project-name matches: any active item inside a project whose display name includes `term`.
    const nameMatchedProjects = options.eligibleProjectIds.filter(projectId => {
      const name = (options.projectNames.get(projectId) ?? options.fallbackProjectName).toLocaleLowerCase();
      return name.includes(term);
    });
    if (nameMatchedProjects.length > 0) {
      const npPlaceholders = nameMatchedProjects.map(() => "?").join(", ");
      const pRows = db
        .prepare(`SELECT project_id, item_id FROM items WHERE deleted_at IS NULL AND project_id IN (${npPlaceholders})${kindClause}`)
        .all(...nameMatchedProjects) as Array<{ project_id: string; item_id: string }>;
      for (const row of pRows) {
        const key = `${row.project_id}\0${row.item_id}`;
        if (!termRanks.has(key)) termRanks.set(key, -0.5);
      }
    }

    if (intersection === null) {
      intersection = termRanks;
    } else {
      const next = new Map<string, number>();
      for (const [key, prevRank] of intersection) {
        const rank = termRanks.get(key);
        if (rank !== undefined) next.set(key, prevRank + rank);
      }
      intersection = next;
    }
    if (intersection.size === 0) break;
  }

  if (!intersection || intersection.size === 0) {
    // Only load active rows when the caller may run a typo-tolerant Fuse fallback (>= 3 chars).
    if (needle.length >= 3) {
      const rows = db
        .prepare(`SELECT item_json FROM items WHERE deleted_at IS NULL AND project_id IN (${placeholders})${kindClause}`)
        .all(...options.eligibleProjectIds) as Array<{ item_json: string }>;
      return { matches: [], allActive: rows.map(r => parseItem(r.item_json)) };
    }
    return { matches: [], allActive: [] };
  }

  const idsByProject = new Map<string, string[]>();
  for (const key of intersection.keys()) {
    const sep = key.indexOf("\0");
    const projectId = key.slice(0, sep);
    const itemId = key.slice(sep + 1);
    let list = idsByProject.get(projectId);
    if (!list) {
      list = [];
      idsByProject.set(projectId, list);
    }
    list.push(itemId);
  }

  const matches: Array<{ item: BoardItem; rank: number }> = [];
  const CHUNK_SIZE = 400;
  for (const [projectId, itemIds] of idsByProject) {
    for (let i = 0; i < itemIds.length; i += CHUNK_SIZE) {
      const chunk = itemIds.slice(i, i + CHUNK_SIZE);
      const inPlaceholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT item_id, item_json FROM items WHERE project_id = ? AND item_id IN (${inPlaceholders}) AND deleted_at IS NULL${kindClause}`,
        )
        .all(projectId, ...chunk) as Array<{ item_id: string; item_json: string }>;
      for (const row of rows) {
        const rank = intersection.get(`${projectId}\0${row.item_id}`);
        if (rank !== undefined) matches.push({ item: parseItem(row.item_json), rank });
      }
    }
  }
  return { matches, allActive: null };
}
