import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import { z } from "zod";
import {
  launchInputSchema,
  launchReceiptSchema,
  type LaunchInput,
  type LaunchOptions,
  type LaunchReceipt,
  type LaunchRecord,
} from "../../shared/launch";
import type { BoardItem } from "../../shared/board";
import type { SpaceEntry } from "../../shared/spaces";
import { clip, MAX_ERROR_CHARS } from "../launch-presets";
import {
  deleteMeta,
  getMeta,
  getMetaJson,
  isInUnifiedTx,
  openUnifiedDb,
  recordDomainEvent,
  registerAfterCommit,
  setMetaJson,
  unifiedDbPath,
  withUnifiedTx,
} from "../unified-db";

export const journalSchema = launchReceiptSchema.omit({ replayed: true }).extend({
  inputHash: z.string(),
  projectId: launchInputSchema.shape.projectId.optional(),
  isolation: launchInputSchema.shape.isolation.optional(),
  // Since 0.12: the note it started from and when, for the status on task cards. Older records lack them.
  itemId: launchInputSchema.shape.itemId.optional(),
  sourceProjectId: launchInputSchema.shape.sourceProjectId.optional(),
  createdAt: z.string().max(40).optional(),
  /** When finishing its task archived this launch, so undoing completion knows what to bring back. */
  archivedAt: z.string().max(40).nullable().optional(),
  labels: launchInputSchema.shape.labels,
  poolId: launchInputSchema.shape.poolId,
  poolName: launchInputSchema.shape.poolName,
  /** A workspace the person linked to the note; it was not created by this plugin and is never archived by it. */
  bound: z.boolean().optional(),
});

export type Journal = z.infer<typeof journalSchema>;

export type LaunchAttachment =
  | { type: "text"; mimeType: "text/plain"; contextKind?: string; title?: string; text: string }
  | { type: "uploaded_file"; id: string; fileName: string; mimeType: string; size: number; path: string };

export interface WorkspaceOwnershipInfo {
  workspaceId: string;
  records: LaunchRecord[];
  hasBoundRecord: boolean;
  hasManagedJournal: boolean;
  isPluginManaged: boolean;
  spaceEntry: SpaceEntry | null;
  linkedTaskIds: string[];
}

export interface PreparedLaunch {
  project: LaunchOptions["projects"][number] | null;
  note: BoardItem;
  attachments: LaunchAttachment[];
  options?: Record<string, unknown>;
}

/** Launch records are a few hundred bytes; anything far larger is not one of ours and is skipped. */
export const MAX_JOURNAL_BYTES = 64 * 1024;
export const MAX_LISTED_RECORDS = 500;
export const JOURNAL_FILE = /^[a-zA-Z0-9_-]{8,100}\.json$/;
export const LAUNCH_ID_PATTERN = /^[a-zA-Z0-9_-]{8,100}$/;

export interface ExecutionRunRow {
  launch_id: string;
  item_id: string;
  workspace_id: string | null;
  space_id: string | null;
  agent_id: string | null;
  repo_id: string | null;
  stage: string;
  bound: number;
  workflow_stage: string | null;
  archived_at: string | null;
  error: string | null;
  queued_input_json: string | null;
  payload_json: string;
  created_at: string;
  updated_at: string;
}

export interface LaunchStoreOptions {
  /** Override the SQLite unified DB directory (defaults to parent dir when root ends with `/launches`, else root). */
  dbRoot?: string;
  /** Ignored in SQLite v2 (pure SQLite storage with zero JSON disk mirroring). Kept for caller compatibility. */
  mirrorJson?: boolean;
}

export const launchSuffix = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);

export function toLaunchRecord(journal: Journal, fallbackAt?: string): LaunchRecord {
  return {
    launchId: journal.launchId,
    itemId: journal.itemId ?? null,
    stage: journal.stage,
    workspaceId: journal.workspaceId,
    agentId: journal.agentId,
    error: journal.error === null ? null : clip(journal.error, MAX_ERROR_CHARS + 100),
    at: journal.createdAt ?? fallbackAt ?? new Date().toISOString(),
    archivedAt: journal.archivedAt ?? null,
    bound: journal.bound,
    ...(journal.spaceId !== undefined ? { spaceId: journal.spaceId } : {}),
    ...(journal.pageId !== undefined ? { pageId: journal.pageId } : {}),
    ...(journal.defId !== undefined ? { defId: journal.defId } : {}),
    ...(journal.workflowStage !== undefined ? { workflowStage: journal.workflowStage } : {}),
    ...(journal.workflowVersion !== undefined ? { workflowVersion: journal.workflowVersion } : {}),
  };
}

export function toLaunchReceipt(record: Journal, replayed = false): LaunchReceipt {
  const {
    inputHash: _hash,
    projectId: _project,
    isolation: _isolation,
    itemId: _item,
    sourceProjectId: _source,
    createdAt: _created,
    archivedAt: _archived,
    labels: _labels,
    poolId: _poolId,
    poolName: _poolName,
    ...receipt
  } = record;
  return { ...receipt, error: receipt.error === null ? null : clip(receipt.error, MAX_ERROR_CHARS + 100), replayed };
}

function queuedMetaKey(launchId: string): string {
  return `launch_queued:${launchId}`;
}

interface CachedLaunchEntry {
  updatedAt: string;
  payloadJson: string;
  journal: Journal;
  record: LaunchRecord;
}

/** SQLite v2 repository encapsulating all normalized `execution_runs` table operations. */
export class LaunchSqliteRepo {
  /** Parsed `Journal`/`LaunchRecord` cache keyed by `launch_id` and guarded by `(updated_at, payload_json)`. */
  private readonly parsedCache = new LRUCache<string, CachedLaunchEntry>({ max: 2048 });

  constructor(readonly dbRoot: string) {}

  dbPath(): string {
    return unifiedDbPath(this.dbRoot);
  }

  hasDbFile(): boolean {
    return existsSync(this.dbPath());
  }

  db(): DatabaseSync {
    return openUnifiedDb(this.dbRoot);
  }

  invalidateCache(launchId: string): void {
    this.parsedCache.delete(launchId);
  }

  upsertRow(record: Journal, fallbackAt?: string): void {
    const db = this.db();
    const nowIso = new Date().toISOString();
    const createdAt = record.createdAt ?? fallbackAt ?? nowIso;
    const payloadJson = JSON.stringify(record);

    withUnifiedTx(db, () => {
      const exists = Boolean(
        db.prepare("SELECT 1 FROM execution_runs WHERE launch_id = ?").get(record.launchId),
      );
      // On updates, always advance `updated_at` to `nowIso` instead of freezing it at `record.createdAt`.
      // On initial insert, honor an explicit `createdAt`/`fallbackAt` so seeded historical rows keep their initial timestamp.
      const updatedAt = exists ? nowIso : createdAt;
      const pendingQueuedJson = getMeta(db, queuedMetaKey(record.launchId));
      db.prepare(
        `INSERT INTO execution_runs
           (launch_id, item_id, workspace_id, space_id, agent_id, repo_id, stage, bound, workflow_stage, archived_at, error, queued_input_json, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(launch_id) DO UPDATE SET
           item_id = excluded.item_id,
           workspace_id = excluded.workspace_id,
           space_id = excluded.space_id,
           agent_id = excluded.agent_id,
           repo_id = excluded.repo_id,
           stage = excluded.stage,
           bound = excluded.bound,
           workflow_stage = excluded.workflow_stage,
           archived_at = excluded.archived_at,
           error = excluded.error,
           queued_input_json = COALESCE(excluded.queued_input_json, execution_runs.queued_input_json),
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(
        record.launchId,
        record.itemId ?? "",
        record.workspaceId ?? null,
        record.spaceId ?? null,
        record.agentId ?? null,
        record.projectId ?? null,
        record.stage,
        record.bound ? 1 : 0,
        record.workflowStage ?? null,
        record.archivedAt ?? null,
        record.error ?? null,
        pendingQueuedJson,
        payloadJson,
        createdAt,
        updatedAt,
      );

      if (pendingQueuedJson !== null) {
        deleteMeta(db, queuedMetaKey(record.launchId));
      }

      recordDomainEvent(db, {
        eventType: "execution_run.saved",
        aggregateType: "execution_run",
        aggregateId: record.launchId,
        actor: "system",
        payload: {
          launchId: record.launchId,
          itemId: record.itemId ?? null,
          workspaceId: record.workspaceId ?? null,
          agentId: record.agentId ?? null,
          stage: record.stage,
          bound: Boolean(record.bound),
          archivedAt: record.archivedAt ?? null,
        },
        createdAt: nowIso,
      });

      registerAfterCommit(db, () => {
        this.parsedCache.set(record.launchId, {
          updatedAt,
          payloadJson,
          journal: record,
          record: toLaunchRecord(record, updatedAt),
        });
      });
    });
  }

  deleteRow(launchId: string): void {
    if (!this.hasDbFile()) return;
    const db = this.db();
    const nowIso = new Date().toISOString();
    withUnifiedTx(db, () => {
      const res = db.prepare("DELETE FROM execution_runs WHERE launch_id = ?").run(launchId);
      deleteMeta(db, queuedMetaKey(launchId));
      if (Number(res.changes) > 0) {
        recordDomainEvent(db, {
          eventType: "execution_run.deleted",
          aggregateType: "execution_run",
          aggregateId: launchId,
          actor: "system",
          payload: { launchId },
          createdAt: nowIso,
        });
      }
      registerAfterCommit(db, () => {
        this.parsedCache.delete(launchId);
      });
    });
  }

  private getOrParseCached(row: ExecutionRunRow): CachedLaunchEntry | null {
    const cached = this.parsedCache.get(row.launch_id);
    if (cached && cached.updatedAt === row.updated_at && cached.payloadJson === row.payload_json) {
      return cached;
    }
    try {
      const journal = journalSchema.parse(JSON.parse(row.payload_json));
      const entry: CachedLaunchEntry = {
        updatedAt: row.updated_at,
        payloadJson: row.payload_json,
        journal,
        record: toLaunchRecord(journal, row.updated_at),
      };
      if (!isInUnifiedTx(this.db())) {
        this.parsedCache.set(row.launch_id, entry);
      }
      return entry;
    } catch {
      this.parsedCache.delete(row.launch_id);
      return null;
    }
  }

  getJournalById(id: string): Journal | null {
    if (!this.hasDbFile()) return null;
    const row = this.getRowById(id);
    if (!row) return null;
    const entry = this.getOrParseCached(row);
    return entry ? { ...entry.journal } : null;
  }

  getRowById(id: string): ExecutionRunRow | undefined {
    if (!this.hasDbFile()) return undefined;
    return this.db()
      .prepare("SELECT * FROM execution_runs WHERE launch_id = ?")
      .get(id) as ExecutionRunRow | undefined;
  }

  getUpdatedAt(id: string): string | undefined {
    if (!this.hasDbFile()) return undefined;
    const row = this.db()
      .prepare("SELECT updated_at FROM execution_runs WHERE launch_id = ?")
      .get(id) as { updated_at: string } | undefined;
    return row?.updated_at;
  }

  /** Lists launch records ordered by newest `updated_at DESC`, optionally pushing `LIMIT` into SQLite. */
  listAll(options?: { limit?: number }): LaunchRecord[] {
    if (!this.hasDbFile()) return [];
    const rawLimit = options?.limit;
    if (typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0) {
      return this.queryRecordsSql(
        "SELECT * FROM execution_runs ORDER BY updated_at DESC, launch_id ASC LIMIT ?",
        Math.floor(rawLimit),
      );
    }
    return this.queryRecordsSql("SELECT * FROM execution_runs ORDER BY updated_at DESC, launch_id ASC");
  }

  /** Batch-loads distinct linked task IDs per workspace using `idx_exec_runs_ws` without JSON parsing. */
  taskIdsByWorkspaces(workspaceIds: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const unique = [...new Set(workspaceIds.map(id => id.trim()).filter(Boolean))];
    if (unique.length === 0 || !this.hasDbFile()) return out;

    const db = this.db();
    const seenByWs = new Map<string, Set<string>>();
    const CHUNK_SIZE = 400;
    for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
      const chunk = unique.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT workspace_id, item_id FROM execution_runs WHERE workspace_id IN (${placeholders}) AND item_id != '' ORDER BY updated_at DESC, launch_id ASC`,
        )
        .all(...chunk) as Array<{ workspace_id: string | null; item_id: string }>;
      for (const row of rows) {
        if (!row.workspace_id || !row.item_id) continue;
        let seen = seenByWs.get(row.workspace_id);
        let list = out.get(row.workspace_id);
        if (!seen || !list) {
          seen = new Set<string>();
          list = [];
          seenByWs.set(row.workspace_id, seen);
          out.set(row.workspace_id, list);
        }
        if (!seen.has(row.item_id)) {
          seen.add(row.item_id);
          list.push(row.item_id);
        }
      }
    }
    return out;
  }

  queryRecordsSql(sql: string, ...params: Array<string | number>): LaunchRecord[] {
    if (!this.hasDbFile()) return [];
    const rows = this.db().prepare(sql).all(...params) as unknown as ExecutionRunRow[];
    const records: LaunchRecord[] = [];
    for (const row of rows) {
      const entry = this.getOrParseCached(row);
      if (!entry) continue;
      records.push({ ...entry.record });
    }
    return records;
  }

  /**
   * Persists queued launch input directly into `execution_runs.queued_input_json` when the run row
   * exists, falling back to `schema_meta('launch_queued:<id>')` if called before the run row is created.
   */
  writeQueuedInput(input: LaunchInput): void {
    const validated = launchInputSchema.parse(input);
    const db = this.db();
    const json = JSON.stringify(validated);
    withUnifiedTx(db, () => {
      const updated = db
        .prepare("UPDATE execution_runs SET queued_input_json = ? WHERE launch_id = ?")
        .run(json, validated.launchId);
      if (Number(updated.changes) > 0) {
        deleteMeta(db, queuedMetaKey(validated.launchId));
      } else {
        setMetaJson(db, queuedMetaKey(validated.launchId), validated);
      }
    });
  }

  readQueuedInput(id: string): LaunchInput | null {
    if (!this.hasDbFile()) return null;
    const db = this.db();
    const row = db
      .prepare("SELECT queued_input_json FROM execution_runs WHERE launch_id = ?")
      .get(id) as { queued_input_json: string | null } | undefined;
    if (row?.queued_input_json) {
      return launchInputSchema.parse(JSON.parse(row.queued_input_json));
    }
    const meta = getMetaJson<unknown>(db, queuedMetaKey(id));
    if (meta === null) return null;
    return launchInputSchema.parse(meta);
  }

  clearQueuedInput(id: string): void {
    if (!this.hasDbFile()) return;
    const db = this.db();
    withUnifiedTx(db, () => {
      db.prepare("UPDATE execution_runs SET queued_input_json = NULL WHERE launch_id = ?").run(id);
      deleteMeta(db, queuedMetaKey(id));
    });
  }
}
