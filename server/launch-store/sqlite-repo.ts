import { createHash } from "node:crypto";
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
  deleteStateDocument,
  getStateDocumentMeta,
  openUnifiedDb,
  readStateDocument,
  setStateDocumentMeta,
  withUnifiedTx,
  writeStateDocument,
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

export interface LaunchRow {
  launch_id: string;
  item_id: string;
  workspace_id: string | null;
  agent_id: string | null;
  status: string | null;
  updated_at: string;
  payload_json: string;
}

export interface LaunchStoreOptions {
  /** Override the SQLite unified DB directory (defaults to parent dir when root ends with `/launches`, else root). */
  dbRoot?: string;
  /** Mirror JSON files under `root` for backward compatibility with external readers/tests (default true). */
  mirrorJson?: boolean;
}

export function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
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

export function queuedDocNamespace(launchId: string): string {
  return `launch_queued:${launchId}`;
}

export function launchMirrorNamespace(launchId: string): string {
  return `launch_mirror:${launchId}`;
}

export interface LaunchMirrorMetaInput {
  legacyPath: string | null;
  statKey: string | null;
  writtenAtIso?: string;
}

interface CachedLaunchEntry {
  updatedAt: string;
  payloadJson: string;
  journal: Journal;
  record: LaunchRecord;
}

/** SQLite repository encapsulating all `launch_records` and queued-input table operations. */
export class LaunchSqliteRepo {
  /** Parsed `Journal`/`LaunchRecord` cache keyed by `launch_id` and guarded by `(updated_at, payload_json)`. */
  private readonly parsedCache = new LRUCache<string, CachedLaunchEntry>({ max: 2048 });

  constructor(readonly dbRoot: string) {}

  db(): DatabaseSync {
    return openUnifiedDb(this.dbRoot);
  }

  upsertRow(record: Journal, fallbackAt?: string, mirrorMeta?: LaunchMirrorMetaInput): void {
    const db = this.db();
    const updatedAt = record.createdAt ?? fallbackAt ?? new Date().toISOString();
    const writtenAtIso = mirrorMeta?.writtenAtIso ?? new Date().toISOString();
    const payloadJson = JSON.stringify(record);
    withUnifiedTx(db, () => {
      db.prepare(
        `INSERT INTO launch_records
           (launch_id, item_id, workspace_id, agent_id, status, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(launch_id) DO UPDATE SET
           item_id = excluded.item_id,
           workspace_id = excluded.workspace_id,
           agent_id = excluded.agent_id,
           status = excluded.status,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      ).run(
        record.launchId,
        record.itemId ?? "",
        record.workspaceId ?? null,
        record.agentId ?? null,
        record.stage,
        updatedAt,
        payloadJson,
      );
      setStateDocumentMeta(
        db,
        launchMirrorNamespace(record.launchId),
        mirrorMeta ? mirrorMeta.legacyPath : null,
        mirrorMeta ? mirrorMeta.statKey : null,
        writtenAtIso,
      );
    });
    this.parsedCache.set(record.launchId, {
      updatedAt,
      payloadJson,
      journal: record,
      record: toLaunchRecord(record, updatedAt),
    });
  }

  getMirrorMeta(launchId: string): { legacyPath: string | null; lastStatKey: string | null; migratedAt: string } | null {
    return getStateDocumentMeta(this.db(), launchMirrorNamespace(launchId));
  }

  listMirroredEntries(): Array<{ launchId: string; legacyPath: string; migratedAt: string }> {
    const rows = this.db()
      .prepare(
        `SELECT namespace, legacy_path, migrated_at
         FROM state_document_meta
         WHERE namespace LIKE 'launch_mirror:%' AND legacy_path IS NOT NULL`,
      )
      .all() as Array<{ namespace: string; legacy_path: string; migrated_at: string }>;
    return rows.map(row => ({
      launchId: row.namespace.slice("launch_mirror:".length),
      legacyPath: row.legacy_path,
      migratedAt: row.migrated_at,
    }));
  }

  deleteRow(launchId: string): void {
    const db = this.db();
    withUnifiedTx(db, () => {
      db.prepare("DELETE FROM launch_records WHERE launch_id = ?").run(launchId);
      db.prepare("DELETE FROM state_document_meta WHERE namespace = ?").run(launchMirrorNamespace(launchId));
    });
    this.parsedCache.delete(launchId);
  }

  deleteRowsBatch(launchIds: readonly string[], onDeleted?: (launchId: string) => void): void {
    if (launchIds.length === 0) return;
    const db = this.db();
    withUnifiedTx(db, () => {
      const stmt = db.prepare("DELETE FROM launch_records WHERE launch_id = ?");
      const metaStmt = db.prepare("DELETE FROM state_document_meta WHERE namespace = ?");
      for (const launchId of launchIds) {
        stmt.run(launchId);
        metaStmt.run(launchMirrorNamespace(launchId));
        this.parsedCache.delete(launchId);
        onDeleted?.(launchId);
      }
    });
  }

  private getOrParseCached(row: LaunchRow): CachedLaunchEntry | null {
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
      this.parsedCache.set(row.launch_id, entry);
      return entry;
    } catch {
      this.parsedCache.delete(row.launch_id);
      return null;
    }
  }

  parseRowToJournal(row: LaunchRow): { journal: Journal; updatedAt: string } | null {
    const entry = this.getOrParseCached(row);
    if (!entry) return null;
    return { journal: entry.journal, updatedAt: entry.updatedAt };
  }

  getRowById(id: string): LaunchRow | undefined {
    return this.db()
      .prepare("SELECT * FROM launch_records WHERE launch_id = ?")
      .get(id) as LaunchRow | undefined;
  }

  hasRow(id: string): boolean {
    return Boolean(this.db().prepare("SELECT 1 FROM launch_records WHERE launch_id = ?").get(id));
  }

  getUpdatedAt(id: string): string | undefined {
    const row = this.db()
      .prepare("SELECT updated_at FROM launch_records WHERE launch_id = ?")
      .get(id) as { updated_at: string } | undefined;
    return row?.updated_at;
  }

  listAllIds(): string[] {
    const rows = this.db()
      .prepare("SELECT launch_id FROM launch_records")
      .all() as Array<{ launch_id: string }>;
    return rows.map(row => row.launch_id);
  }

  /** Lists launch records ordered by newest `updated_at DESC`, optionally pushing `LIMIT` into SQLite. */
  listAll(options?: { limit?: number }): LaunchRecord[] {
    const rawLimit = options?.limit;
    if (typeof rawLimit === "number" && Number.isFinite(rawLimit) && rawLimit > 0) {
      return this.queryRecordsSql(
        "SELECT * FROM launch_records ORDER BY updated_at DESC, launch_id ASC LIMIT ?",
        Math.floor(rawLimit),
      );
    }
    return this.queryRecordsSql("SELECT * FROM launch_records ORDER BY updated_at DESC, launch_id ASC");
  }

  /** Batch-loads distinct linked task IDs per workspace using `idx_launch_records_workspace_id` without JSON parsing. */
  taskIdsByWorkspaces(workspaceIds: readonly string[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const unique = [...new Set(workspaceIds.map(id => id.trim()).filter(Boolean))];
    if (unique.length === 0) return out;

    const db = this.db();
    const seenByWs = new Map<string, Set<string>>();
    const CHUNK_SIZE = 400;
    for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
      const chunk = unique.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT workspace_id, item_id FROM launch_records WHERE workspace_id IN (${placeholders}) AND item_id != '' ORDER BY updated_at DESC, launch_id ASC`,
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
    const rows = this.db().prepare(sql).all(...params) as unknown as LaunchRow[];
    const records: LaunchRecord[] = [];
    for (const row of rows) {
      const entry = this.getOrParseCached(row);
      if (!entry) continue;
      records.push({ ...entry.record });
    }
    return records;
  }

  writeQueuedDoc(input: LaunchInput): void {
    writeStateDocument(this.db(), queuedDocNamespace(input.launchId), input);
  }

  readQueuedDoc(id: string): LaunchInput | null {
    const stored = readStateDocument<unknown>(this.db(), queuedDocNamespace(id));
    if (!stored) return null;
    return launchInputSchema.parse(stored.payload);
  }

  deleteQueuedDoc(id: string): void {
    deleteStateDocument(this.db(), queuedDocNamespace(id));
  }
}
