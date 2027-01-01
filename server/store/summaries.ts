import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  sanitizeUserFacingSummary,
  type TaskSnapshot,
  type TaskSummaryEntry,
} from "../../shared/schema";

export interface AppendTaskSummaryInput {
  taskId: string;
  summary: string | null | undefined;
  workspaceId?: string | null;
  agentId?: string | null;
  branch?: string | null;
  headCommit?: string | null;
  source?: TaskSummaryEntry["source"];
  createdAt?: string;
}

export interface ListTaskSummariesOptions {
  limit?: number;
  fallbackAutoSummary?: string | null;
  fallbackUpdatedAt?: string | null;
  fallbackSnapshot?: TaskSnapshot | null;
}

interface TaskSummaryRow {
  id: string;
  task_id: string;
  workspace_id: string | null;
  agent_id: string | null;
  summary: string;
  branch: string | null;
  head_commit: string | null;
  source: string;
  created_at: string;
}

function normalizeOptionalText(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

function normalizeSummarySource(raw: string | null | undefined): TaskSummaryEntry["source"] {
  if (raw === "reconciler" || raw === "user" || raw === "agent") return raw;
  return "agent";
}

/**
 * Cleans a candidate 1-line `tasks.auto_summary` value: strips raw internal IDs,
 * rejects machine/reconciler noise, and caps to 300 characters (`undefined` when empty/noisy).
 */
export function clearMachineNoiseAutoSummary(raw: string | null | undefined): string | undefined {
  const cleaned = sanitizeUserFacingSummary(raw);
  return cleaned ? cleaned.slice(0, 300) : undefined;
}

/** Maximum persisted summary rows retained per task to prevent unbounded SQLite growth. */
export const MAX_TASK_SUMMARIES_PER_TASK = 100;

/**
 * Single-track writer for `task_summaries`:
 * - Rejects machine noise via `sanitizeUserFacingSummary` (returns `null` without writing).
 * - Deduplicates idempotently when the latest persisted summary for `taskId` has identical text.
 * - Retains only the most recent 100 rows per `task_id` to bound table size.
 */
export function appendTaskSummary(
  db: DatabaseSync,
  input: AppendTaskSummaryInput,
): TaskSummaryEntry | null {
  const cleaned = sanitizeUserFacingSummary(input.summary);
  if (!cleaned) return null;

  const taskId = input.taskId.trim();
  if (!taskId) return null;

  const latest = db
    .prepare(
      "SELECT summary FROM task_summaries WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .get(taskId) as { summary: string } | undefined;
  if (latest && latest.summary === cleaned) {
    return null;
  }

  const id = randomUUID();
  const workspaceId = normalizeOptionalText(input.workspaceId, 160);
  const agentId = normalizeOptionalText(input.agentId, 160);
  const branch = normalizeOptionalText(input.branch, 200);
  const headCommit = normalizeOptionalText(input.headCommit, 64);
  const source = normalizeSummarySource(input.source);
  const createdAt = input.createdAt ?? new Date().toISOString();

  db.prepare(
    `INSERT INTO task_summaries (
      id, task_id, workspace_id, agent_id, summary, branch, head_commit, source, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, taskId, workspaceId, agentId, cleaned, branch, headCommit, source, createdAt);

  db.prepare(
    `DELETE FROM task_summaries
     WHERE task_id = ?
       AND rowid NOT IN (
         SELECT rowid
         FROM task_summaries
         WHERE task_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?
       )`,
  ).run(taskId, taskId, MAX_TASK_SUMMARIES_PER_TASK);

  return {
    id,
    taskId,
    workspaceId,
    agentId,
    summary: cleaned,
    branch,
    headCommit,
    source,
    createdAt,
  };
}

/**
 * Lists chronological (newest-first) user-facing summaries for `taskId` from `task_summaries`.
 * Falls back cleanly to a single synthetic `legacy-<8char>` entry when `task_summaries` is empty
 * and `fallbackAutoSummary` survives `sanitizeUserFacingSummary`.
 */
export function listTaskSummaries(
  db: DatabaseSync | null,
  taskId: string,
  options: ListTaskSummariesOptions = {},
): TaskSummaryEntry[] {
  const cleanTaskId = taskId.trim();
  if (!cleanTaskId) return [];

  const limit = Number.isFinite(options.limit)
    ? Math.max(1, Math.min(200, Math.floor(options.limit!)))
    : 50;

  if (db) {
    const rows = db
      .prepare(
        `SELECT id, task_id, workspace_id, agent_id, summary, branch, head_commit, source, created_at
         FROM task_summaries
         WHERE task_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(cleanTaskId, limit) as unknown as TaskSummaryRow[];

    const entries: TaskSummaryEntry[] = [];
    for (const row of rows) {
      const cleaned = sanitizeUserFacingSummary(row.summary);
      if (!cleaned) continue;
      entries.push({
        id: row.id,
        taskId: row.task_id,
        workspaceId: row.workspace_id,
        agentId: row.agent_id,
        summary: cleaned,
        branch: row.branch,
        headCommit: row.head_commit,
        source: normalizeSummarySource(row.source),
        createdAt: row.created_at,
      });
    }
    if (entries.length > 0) return entries;
  }

  const cleanFallback = sanitizeUserFacingSummary(options.fallbackAutoSummary);
  if (!cleanFallback) return [];

  return [
    {
      id: `legacy-${cleanTaskId.slice(0, 8)}`,
      taskId: cleanTaskId,
      workspaceId: null,
      agentId: null,
      summary: cleanFallback,
      branch: normalizeOptionalText(options.fallbackSnapshot?.branch, 200),
      headCommit: normalizeOptionalText(options.fallbackSnapshot?.headCommit, 64),
      source: normalizeSummarySource(options.fallbackSnapshot?.source),
      createdAt:
        options.fallbackSnapshot?.updatedAt
        ?? options.fallbackUpdatedAt
        ?? new Date(0).toISOString(),
    },
  ];
}

/**
 * Convenience reader that delegates to `BoardStore.listSummaries` when available and gracefully
 * degrades to legacy fallback synthesis on minimal test doubles without SQLite access.
 */
export async function readTaskSummariesForBoard(
  boards: { listSummaries?: (taskId: string, options?: ListTaskSummariesOptions) => Promise<TaskSummaryEntry[]> },
  task: { id: string; autoSummary?: string | null; updatedAt?: string | null; snapshot?: TaskSnapshot | null },
  limit = 50,
): Promise<TaskSummaryEntry[]> {
  const options: ListTaskSummariesOptions = {
    limit,
    fallbackAutoSummary: task.autoSummary ?? null,
    fallbackUpdatedAt: task.updatedAt ?? null,
    fallbackSnapshot: task.snapshot ?? null,
  };
  if (typeof boards.listSummaries === "function") {
    return boards.listSummaries(task.id, options);
  }
  return listTaskSummaries(null, task.id, options);
}
