import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  spaceEntrySchema,
  spaceLogSchema,
  spacesFileSchema,
  type SpaceEntry,
  type SpaceLogEntry,
  type SpacesFile,
} from "../shared/spaces-schema";
import type { FileLockOptions } from "./file-lock";
import { pluginDataRoot } from "./store/schema";
import {
  bumpMetaRevision,
  enqueueUnifiedDbWrite,
  getMetaWithUpdatedAt,
  isInUnifiedTx,
  openUnifiedDb,
  recordDomainEvent,
  registerAfterCommit,
  unifiedDbPath,
  withUnifiedTx,
} from "./unified-db";

const EMPTY: SpacesFile = { version: 1, entries: {}, log: [] };
const SPACES_REVISION_KEY = "spaces_revision";

interface WorkspaceSpaceRow {
  workspace_id: string;
  space_key: string;
  title: string | null;
  repo_id: string | null;
  pool_id: string | null;
  state: string;
  payload_json: string | null;
  created_at: string;
  updated_at: string;
}

interface WorkspaceEventRow {
  seq: number;
  space_key: string | null;
  workspace_id: string | null;
  event_type: string;
  payload_json: string;
  created_at: string;
}

function logEntriesEqual(a: SpaceLogEntry, b: SpaceLogEntry): boolean {
  return (
    a.at === b.at
    && a.workspaceId === b.workspaceId
    && a.key === b.key
    && a.reason === b.reason
    && a.archivedPages === b.archivedPages
  );
}

function readSpacesFromDb(db: DatabaseSync): SpacesFile {
  const spaceRows = db
    .prepare(
      `SELECT workspace_id, space_key, title, repo_id, pool_id, state, payload_json, created_at, updated_at
       FROM workspaces
       WHERE space_key IS NOT NULL
       ORDER BY space_key ASC`,
    )
    .all() as unknown as WorkspaceSpaceRow[];

  const entries: Record<string, SpaceEntry> = {};
  for (const row of spaceRows) {
    let parsedPayload: Record<string, unknown> | null = null;
    if (row.payload_json) {
      try {
        const raw = JSON.parse(row.payload_json);
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsedPayload = raw as Record<string, unknown>;
        }
      } catch {
        parsedPayload = null;
      }
    }

    const candidate: Record<string, unknown> = parsedPayload
      ? {
          ...parsedPayload,
          key: row.space_key,
          workspaceId: row.workspace_id,
          state: row.state,
        }
      : {
          key: row.space_key,
          workspaceId: row.workspace_id,
          title: row.title ?? "",
          projectId: row.repo_id,
          isolation: "local",
          state: row.state,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };

    // Keep `workspaces.pool_id` as the authoritative pool binding.
    if (row.pool_id !== null) {
      candidate.poolId = row.pool_id;
    } else if (typeof candidate.poolId === "string") {
      delete candidate.poolId;
    }

    const validated = spaceEntrySchema.safeParse(candidate);
    if (validated.success) {
      entries[validated.data.key] = validated.data;
    }
  }

  const eventRows = db
    .prepare(
      `SELECT seq, space_key, workspace_id, event_type, payload_json, created_at
       FROM workspace_events
       ORDER BY seq ASC`,
    )
    .all() as unknown as WorkspaceEventRow[];

  const log: SpaceLogEntry[] = [];
  for (const row of eventRows) {
    try {
      const parsed = spaceLogSchema.safeParse(JSON.parse(row.payload_json));
      if (parsed.success) {
        log.push(parsed.data);
        continue;
      }
    } catch {
      /* fall back to column projection below */
    }
    const fallback = spaceLogSchema.safeParse({
      at: row.created_at,
      workspaceId: row.workspace_id ?? "",
      key: row.space_key ?? "",
      reason: row.event_type,
      archivedPages: 0,
    });
    if (fallback.success) log.push(fallback.data);
  }

  return { version: 1, entries, log };
}

/**
 * Space registry backed directly by the normalized `workspaces` and `workspace_events` SQLite WAL v2
 * tables (`boards.sqlite`), with `enqueueUnifiedDbWrite` serialization, atomic `withUnifiedTx`
 * transactions, and `schema_meta('spaces_revision')` cache invalidation.
 */
export class SpaceStore {
  private cache: { key: string; value: SpacesFile } | null = null;

  constructor(private readonly root = pluginDataRoot(), _lockOptions: FileLockOptions = {}) {}

  get file(): string {
    return join(this.root, "spaces.json");
  }

  private dbPath(): string {
    return unifiedDbPath(this.root);
  }

  async read(): Promise<SpacesFile> {
    const dbPath = this.dbPath();
    if (!existsSync(dbPath)) {
      this.cache = null;
      return structuredClone(EMPTY);
    }

    const db = openUnifiedDb(this.root);
    const inTx = isInUnifiedTx(db);
    const meta = getMetaWithUpdatedAt(db, SPACES_REVISION_KEY);
    if (meta && !inTx) {
      const cacheKey = `${meta.value}:${meta.updatedAt}`;
      if (this.cache?.key === cacheKey) {
        return structuredClone(this.cache.value);
      }
    }

    const value = readSpacesFromDb(db);
    if (meta && !inTx) {
      this.cache = { key: `${meta.value}:${meta.updatedAt}`, value };
    } else if (!inTx) {
      this.cache = null;
    }
    return structuredClone(value);
  }

  update(change: (current: SpacesFile) => SpacesFile | void): Promise<SpacesFile> {
    return enqueueUnifiedDbWrite(this.dbPath(), async () => {
      const db = openUnifiedDb(this.root);
      return withUnifiedTx(db, () => {
        const current = readSpacesFromDb(db);
        const draft = structuredClone(current);
        const next = change(draft) ?? draft;
        const value = spacesFileSchema.parse(next);
        const nowIso = new Date().toISOString();

        const existingSpaceRows = db
          .prepare("SELECT workspace_id, space_key FROM workspaces WHERE space_key IS NOT NULL")
          .all() as Array<{ workspace_id: string; space_key: string }>;

        const desiredByWsId = new Map<string, SpaceEntry>();
        for (const [key, rawEntry] of Object.entries(value.entries)) {
          const entry = rawEntry.key === key ? rawEntry : { ...rawEntry, key };
          value.entries[key] = entry;
          desiredByWsId.set(entry.workspaceId, entry);
        }

        const detachStmt = db.prepare(
          "UPDATE workspaces SET space_key = NULL, payload_json = NULL, updated_at = ? WHERE workspace_id = ?",
        );
        const cleanupOrphanStmt = db.prepare(
          "DELETE FROM workspaces WHERE workspace_id = ? AND space_key IS NULL AND title IS NULL AND pool_id IS NULL",
        );

        for (const prev of existingSpaceRows) {
          if (!desiredByWsId.has(prev.workspace_id)) {
            detachStmt.run(nowIso, prev.workspace_id);
            cleanupOrphanStmt.run(prev.workspace_id);
          }
        }

        const selectExistingStmt = db.prepare(
          "SELECT pool_id, title, title_updated_at FROM workspaces WHERE workspace_id = ?",
        );
        const upsertStmt = db.prepare(
          `INSERT INTO workspaces
             (workspace_id, space_key, title, title_updated_at, repo_id, pool_id, state, payload_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET
             space_key = excluded.space_key,
             title = CASE WHEN workspaces.title_updated_at IS NOT NULL THEN workspaces.title ELSE excluded.title END,
             repo_id = excluded.repo_id,
             pool_id = excluded.pool_id,
             state = excluded.state,
             payload_json = excluded.payload_json,
             updated_at = excluded.updated_at`,
        );

        for (const entry of desiredByWsId.values()) {
          const existing = selectExistingStmt.get(entry.workspaceId) as
            | { pool_id: string | null; title: string | null; title_updated_at: string | null }
            | undefined;
          const resolvedPoolId = entry.poolId !== undefined ? entry.poolId : (existing?.pool_id ?? null);
          const storedEntry: SpaceEntry =
            resolvedPoolId !== null && entry.poolId === undefined
              ? { ...entry, poolId: resolvedPoolId }
              : entry;
          value.entries[storedEntry.key] = storedEntry;

          upsertStmt.run(
            storedEntry.workspaceId,
            storedEntry.key,
            storedEntry.title || existing?.title || null,
            existing?.title_updated_at ?? null,
            storedEntry.projectId ?? null,
            resolvedPoolId,
            storedEntry.state,
            JSON.stringify(storedEntry),
            storedEntry.createdAt,
            storedEntry.updatedAt,
          );
        }

        // Sync `workspace_events` using fast append when `log` only grew, else full replace.
        const isPureAppend =
          value.log.length >= current.log.length
          && current.log.every((prev, idx) => logEntriesEqual(prev, value.log[idx]!));

        const insertEventStmt = db.prepare(
          `INSERT INTO workspace_events (space_key, workspace_id, event_type, payload_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        );

        if (isPureAppend) {
          for (let i = current.log.length; i < value.log.length; i += 1) {
            const logEntry = value.log[i]!;
            insertEventStmt.run(
              logEntry.key,
              logEntry.workspaceId,
              logEntry.reason,
              JSON.stringify(logEntry),
              logEntry.at,
            );
          }
        } else {
          db.exec("DELETE FROM workspace_events");
          for (const logEntry of value.log) {
            insertEventStmt.run(
              logEntry.key,
              logEntry.workspaceId,
              logEntry.reason,
              JSON.stringify(logEntry),
              logEntry.at,
            );
          }
        }

        const nextRev = bumpMetaRevision(db, SPACES_REVISION_KEY, nowIso);
        recordDomainEvent(db, {
          eventType: "workspace.spaces_updated",
          aggregateType: "workspace",
          aggregateId: Object.keys(value.entries).sort().join(",") || "spaces",
          actor: "system",
          payload: {
            entryCount: Object.keys(value.entries).length,
            logCount: value.log.length,
          },
          createdAt: nowIso,
        });

        const cachedSnapshot = structuredClone(value);
        registerAfterCommit(db, () => {
          this.cache = { key: `${nextRev}:${nowIso}`, value: cachedSnapshot };
        });

        return value;
      });
    });
  }
}
