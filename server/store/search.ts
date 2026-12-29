import type { DatabaseSync } from "node:sqlite";
import type { BoardItem } from "../../shared/schema";
import { TASK_SELECT_COLUMNS, ftsQuoteTerm, taskRowToBoardItem, type TaskRow } from "./schema";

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

  // `tasks` stores only tasks (prompts live in `PromptStore`).
  if (options.promptsOnly) {
    return { eligibleProjectIds, unavailableCount: skipped, hasNonInboxCandidates: false };
  }

  const nonInbox = eligibleProjectIds.filter(id => id !== options.inboxProjectId);
  let hasNonInboxCandidates = false;
  if (nonInbox.length > 0) {
    const placeholders = nonInbox.map(() => "?").join(", ");
    const sql = `SELECT 1 AS hit FROM tasks WHERE deleted_at IS NULL AND board_id IN (${placeholders}) LIMIT 1`;
    hasNonInboxCandidates = Boolean(db.prepare(sql).get(...nonInbox));
  }
  return { eligibleProjectIds, unavailableCount: skipped, hasNonInboxCandidates };
}

/**
 * Full-text search backed by SQLite FTS5 (`tasks_fts` with `trigram` + `bm25`). Queries >= 3 characters
 * use the FTS5 trigram index directly; shorter 1–2 character terms use indexed SQL substring matching.
 * Project-name matching is combined with FTS content matching so every whitespace-separated term
 * matches either the task's title/body or its project name.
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
  // Prompts are decoupled into `PromptStore`; `tasks` only stores tasks.
  if (options.promptsOnly || options.eligibleProjectIds.length === 0) {
    return { matches: [], allActive: [] };
  }

  const eligibleSet = new Set(options.eligibleProjectIds);
  const placeholders = options.eligibleProjectIds.map(() => "?").join(", ");
  const needle = options.query.trim().toLocaleLowerCase();
  const terms = needle ? needle.split(/\s+/).filter(Boolean) : [];

  if (terms.length === 0) {
    const rows = db
      .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE deleted_at IS NULL AND board_id IN (${placeholders})`)
      .all(...options.eligibleProjectIds) as unknown as TaskRow[];
    return {
      matches: rows.map(r => ({ item: taskRowToBoardItem(r), rank: 0 })),
      allActive: null,
    };
  }

  // Per term, collect matched task keys (`boardId\0itemId`) from SQLite FTS5 / instr + project-name matches.
  let intersection: Map<string, number> | null = null;
  for (const term of terms) {
    const termRanks = new Map<string, number>();

    // 1. Content matches via SQLite FTS5 trigram (>= 3 codepoints) or SQL instr (< 3 codepoints).
    const cpLength = Array.from(term).length;
    if (cpLength >= 3) {
      const ftsRows = db
        .prepare(`SELECT board_id, item_id, bm25(tasks_fts, 0, 0, 3.0, 1.5) AS rank FROM tasks_fts WHERE tasks_fts MATCH ?`)
        .all(ftsQuoteTerm(term)) as Array<{ board_id: string; item_id: string; rank: number }>;
      for (const row of ftsRows) {
        if (!eligibleSet.has(row.board_id)) continue;
        termRanks.set(`${row.board_id}\0${row.item_id}`, row.rank);
      }
    } else {
      const subRows = db
        .prepare(`SELECT board_id, item_id FROM tasks_fts WHERE instr(lower(title), ?) > 0 OR instr(lower(body), ?) > 0`)
        .all(term, term) as Array<{ board_id: string; item_id: string }>;
      for (const row of subRows) {
        if (!eligibleSet.has(row.board_id)) continue;
        termRanks.set(`${row.board_id}\0${row.item_id}`, -1);
      }
    }

    // 2. Project-name matches: any active task inside a project whose display name includes `term`.
    const nameMatchedProjects = options.eligibleProjectIds.filter(projectId => {
      const name = (options.projectNames.get(projectId) ?? options.fallbackProjectName).toLocaleLowerCase();
      return name.includes(term);
    });
    if (nameMatchedProjects.length > 0) {
      const npPlaceholders = nameMatchedProjects.map(() => "?").join(", ");
      const pRows = db
        .prepare(`SELECT board_id, id FROM tasks WHERE deleted_at IS NULL AND board_id IN (${npPlaceholders})`)
        .all(...nameMatchedProjects) as Array<{ board_id: string; id: string }>;
      for (const row of pRows) {
        const key = `${row.board_id}\0${row.id}`;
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
        .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE deleted_at IS NULL AND board_id IN (${placeholders})`)
        .all(...options.eligibleProjectIds) as unknown as TaskRow[];
      return { matches: [], allActive: rows.map(taskRowToBoardItem) };
    }
    return { matches: [], allActive: [] };
  }

  const idsByBoard = new Map<string, string[]>();
  for (const key of intersection.keys()) {
    const sep = key.indexOf("\0");
    const boardId = key.slice(0, sep);
    const itemId = key.slice(sep + 1);
    let list = idsByBoard.get(boardId);
    if (!list) {
      list = [];
      idsByBoard.set(boardId, list);
    }
    list.push(itemId);
  }

  const matches: Array<{ item: BoardItem; rank: number }> = [];
  const CHUNK_SIZE = 400;
  for (const [boardId, itemIds] of idsByBoard) {
    for (let i = 0; i < itemIds.length; i += CHUNK_SIZE) {
      const chunk = itemIds.slice(i, i + CHUNK_SIZE);
      const inPlaceholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE board_id = ? AND id IN (${inPlaceholders}) AND deleted_at IS NULL`,
        )
        .all(boardId, ...chunk) as unknown as TaskRow[];
      for (const row of rows) {
        const rank = intersection.get(`${boardId}\0${row.id}`);
        if (rank !== undefined) matches.push({ item: taskRowToBoardItem(row), rank });
      }
    }
  }
  return { matches, allActive: null };
}
