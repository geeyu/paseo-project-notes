import { existsSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import { sanitizeDisplayTitle } from "../shared/display-labels";
import { pluginDataRoot } from "./store/schema";
import {
  bumpMetaRevision,
  enqueueUnifiedDbWrite,
  getMeta,
  openUnifiedDb,
  unifiedDbPath,
  withUnifiedTx,
} from "./unified-db";

const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_DEBOUNCE_MS = 1_500;
const FILE_NAME = "workspace-titles.json";
const TITLES_REVISION_KEY = "workspace_titles_revision";

interface StoredTitleEntry {
  title: string;
  updatedAt: string;
}

export interface WorkspaceTitleCacheOptions {
  root?: string;
  env?: Record<string, string | undefined>;
  debounceMs?: number;
  maxEntries?: number;
}

function isNewerTimestamp(candidate: string, current: string): boolean {
  const candMs = Date.parse(candidate);
  const currMs = Date.parse(current);
  if (Number.isFinite(candMs) && Number.isFinite(currMs) && candMs !== currMs) {
    return candMs > currMs;
  }
  return candidate > current;
}

function readTitleEntriesFromDb(db: DatabaseSync): Map<string, StoredTitleEntry> {
  const rows = db
    .prepare(
      `SELECT workspace_id, title, title_updated_at
       FROM workspaces
       WHERE title IS NOT NULL AND title_updated_at IS NOT NULL
       ORDER BY title_updated_at ASC, workspace_id ASC`,
    )
    .all() as Array<{ workspace_id: string; title: string; title_updated_at: string }>;

  const out = new Map<string, StoredTitleEntry>();
  for (const row of rows) {
    const id = row.workspace_id.trim();
    if (!id) continue;
    const clean = sanitizeDisplayTitle(row.title, { allowPlaceholder: false });
    if (!clean) continue;
    const updatedAt = row.title_updated_at.trim() || "1970-01-01T00:00:00.000Z";
    out.set(id, { title: clean, updatedAt });
  }
  return out;
}

function readTitlesDbVersionKey(db: DatabaseSync): string {
  const rev = getMeta(db, TITLES_REVISION_KEY) ?? "0";
  const stats = db
    .prepare(
      `SELECT COALESCE(MAX(title_updated_at), '') AS max_ts, COUNT(*) AS cnt
       FROM workspaces
       WHERE title IS NOT NULL AND title_updated_at IS NOT NULL`,
    )
    .get() as { max_ts: string; cnt: number } | undefined;
  return `${rev}|${stats?.max_ts ?? ""}|${stats?.cnt ?? 0}`;
}

/**
 * Persistent cache of human-friendly workspace titles backed directly by the normalized
 * `workspaces(workspace_id, title, title_updated_at)` SQLite WAL v2 table (`boards.sqlite`).
 */
export class WorkspaceTitleCache {
  readonly file: string;
  private readonly root: string;
  private readonly env?: Record<string, string | undefined>;
  private readonly debounceMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, StoredTitleEntry>();
  private readonly dirtyIds = new Set<string>();
  private loaded = false;
  private loadedDbKey: string | null = null;
  private loadPromise: Promise<boolean> | null = null;
  private dirty = false;
  private dirtyVersion = 0;
  private lastRememberMs = 0;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(rootOrOptions?: string | WorkspaceTitleCacheOptions) {
    if (typeof rootOrOptions === "string") {
      this.root = path.resolve(rootOrOptions);
      this.file = path.join(this.root, FILE_NAME);
      this.debounceMs = DEFAULT_DEBOUNCE_MS;
      this.maxEntries = DEFAULT_MAX_ENTRIES;
    } else {
      this.env = rootOrOptions?.env;
      this.root = path.resolve(rootOrOptions?.root ?? pluginDataRoot(rootOrOptions?.env));
      this.file = path.join(this.root, FILE_NAME);
      this.debounceMs = rootOrOptions?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
      this.maxEntries = Math.max(1, rootOrOptions?.maxEntries ?? DEFAULT_MAX_ENTRIES);
    }
  }

  private dbPath(): string {
    return unifiedDbPath(this.root, this.env);
  }

  private nextTimestampIso(): string {
    const now = Date.now();
    const ms = now > this.lastRememberMs ? now : this.lastRememberMs + 1;
    this.lastRememberMs = ms;
    return new Date(ms).toISOString();
  }

  /**
   * Synchronously records the first non-placeholder, non-ID friendly title from `candidates`.
   * Schedules a 1.5s debounced atomic SQLite flush only when the stored title actually changes.
   */
  remember(workspaceId: string, ...candidates: Array<string | null | undefined>): boolean {
    const id = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!id) return false;
    let cleanTitle: string | null = null;
    for (const candidate of candidates) {
      const sanitized = sanitizeDisplayTitle(candidate, { allowPlaceholder: false });
      if (sanitized) {
        cleanTitle = sanitized;
        break;
      }
    }
    if (!cleanTitle) return false;

    const existing = this.entries.get(id);
    if (existing && existing.title === cleanTitle) return false;

    // Delete + re-insert keeps Map insertion order aligned with update recency.
    this.entries.delete(id);
    this.entries.set(id, { title: cleanTitle, updatedAt: this.nextTimestampIso() });
    this.dirtyIds.add(id);
    this.pruneInMemory();
    this.dirtyVersion += 1;
    this.dirty = true;
    if (!this.disposed) {
      this.scheduleFlush();
    }
    return true;
  }

  async get(workspaceId: string): Promise<string | null> {
    const id = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!id) return null;
    await this.ensureLoaded();
    return this.entries.get(id)?.title ?? null;
  }

  async snapshot(): Promise<Map<string, string>> {
    await this.ensureLoaded();
    const out = new Map<string, string>();
    for (const [id, entry] of this.entries.entries()) {
      out.set(id, entry.title);
    }
    return out;
  }

  /** Immediately cancels any pending debounce timer and atomically flushes pending changes to `workspaces`. */
  async flush(): Promise<void> {
    this.clearTimer();
    await enqueueUnifiedDbWrite(this.dbPath(), async () => {
      while (this.dirty) {
        const snapshotVersion = this.dirtyVersion;
        const pending = new Map<string, StoredTitleEntry>();
        for (const id of this.dirtyIds) {
          const entry = this.entries.get(id);
          if (entry) pending.set(id, { ...entry });
        }

        const db = openUnifiedDb(this.root, this.env);
        const { committedEntries, versionKey } = withUnifiedTx(db, () => {
          const nowIso = new Date().toISOString();
          const selectExistingStmt = db.prepare(
            "SELECT title_updated_at FROM workspaces WHERE workspace_id = ?",
          );
          const upsertStmt = db.prepare(
            `INSERT INTO workspaces (workspace_id, title, title_updated_at, state, created_at, updated_at)
             VALUES (?, ?, ?, 'active', ?, ?)
             ON CONFLICT(workspace_id) DO UPDATE SET
               title = excluded.title,
               title_updated_at = excluded.title_updated_at,
               updated_at = excluded.updated_at`,
          );

          for (const [workspaceId, entry] of pending.entries()) {
            const existing = selectExistingStmt.get(workspaceId) as { title_updated_at: string | null } | undefined;
            if (existing?.title_updated_at && isNewerTimestamp(existing.title_updated_at, entry.updatedAt)) {
              continue;
            }
            upsertStmt.run(workspaceId, entry.title, entry.updatedAt, entry.updatedAt, nowIso);
          }

          // Prune excess titled entries oldest-first WITHOUT deleting rows that belong to active spaces or pools.
          const allTitled = db
            .prepare(
              `SELECT workspace_id, space_key, pool_id
               FROM workspaces
               WHERE title IS NOT NULL AND title_updated_at IS NOT NULL
               ORDER BY title_updated_at ASC, workspace_id ASC`,
            )
            .all() as Array<{ workspace_id: string; space_key: string | null; pool_id: string | null }>;

          if (allTitled.length > this.maxEntries) {
            const excess = allTitled.slice(0, allTitled.length - this.maxEntries);
            const deleteTitleOnlyStmt = db.prepare(
              "DELETE FROM workspaces WHERE workspace_id = ? AND space_key IS NULL AND pool_id IS NULL",
            );
            const clearTitleStmt = db.prepare(
              "UPDATE workspaces SET title = NULL, title_updated_at = NULL, updated_at = ? WHERE workspace_id = ?",
            );
            for (const row of excess) {
              if (row.space_key === null && row.pool_id === null) {
                deleteTitleOnlyStmt.run(row.workspace_id);
              } else {
                clearTitleStmt.run(nowIso, row.workspace_id);
              }
            }
          }

          bumpMetaRevision(db, TITLES_REVISION_KEY, nowIso);
          return {
            committedEntries: readTitleEntriesFromDb(db),
            versionKey: readTitlesDbVersionKey(db),
          };
        });

        // Clear flushed dirty markers only when no newer in-memory remember() overwrote them mid-flush.
        for (const [id, flushed] of pending.entries()) {
          const current = this.entries.get(id);
          if (!current || (current.title === flushed.title && current.updatedAt === flushed.updatedAt)) {
            this.dirtyIds.delete(id);
          }
        }

        // Synchronize in-memory map with committed DB state while preserving any concurrent dirty remembers.
        const nextEntries = new Map<string, StoredTitleEntry>(committedEntries);
        for (const id of this.dirtyIds) {
          const local = this.entries.get(id);
          if (!local) continue;
          const dbEntry = nextEntries.get(id);
          if (!dbEntry || isNewerTimestamp(local.updatedAt, dbEntry.updatedAt)) {
            nextEntries.delete(id);
            nextEntries.set(id, local);
          }
        }
        this.entries.clear();
        for (const [id, entry] of nextEntries.entries()) {
          this.entries.set(id, entry);
        }
        this.pruneInMemory();
        this.loaded = true;
        this.loadedDbKey = versionKey;

        if (this.dirtyVersion === snapshotVersion) {
          this.dirtyIds.clear();
          this.dirty = false;
        }
      }
    });
  }

  /** Returns true after `dispose()` has been called on this instance. */
  isDisposed(): boolean {
    return this.disposed;
  }

  /** Cancels any pending background write timer without flushing and stops future auto-scheduling. */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    for (const [key, value] of defaultCachesByRoot.entries()) {
      if (value === this) defaultCachesByRoot.delete(key);
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleFlush(): void {
    if (this.disposed) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed) return;
      void this.flush().catch(() => undefined);
    }, this.debounceMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private pruneInMemory(): void {
    if (this.entries.size <= this.maxEntries) return;
    const ordered = [...this.entries.entries()].sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
    const excess = this.entries.size - this.maxEntries;
    for (let i = 0; i < excess; i += 1) {
      const id = ordered[i]![0];
      this.entries.delete(id);
      this.dirtyIds.delete(id);
    }
  }

  private ensureLoaded(): Promise<boolean> {
    const hasDb = existsSync(this.dbPath());
    if (this.loaded) {
      if (!hasDb) {
        if (this.loadedDbKey === null) return Promise.resolve(true);
      } else {
        try {
          const db = openUnifiedDb(this.root, this.env);
          const currentKey = readTitlesDbVersionKey(db);
          if (currentKey === this.loadedDbKey) return Promise.resolve(true);
        } catch {
          return Promise.resolve(true);
        }
      }
    }
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromStorage()
        .then(() => {
          this.loaded = true;
          return true;
        })
        .catch(() => false)
        .finally(() => {
          this.loadPromise = null;
        });
    }
    return this.loadPromise;
  }

  private async loadFromStorage(): Promise<void> {
    if (!existsSync(this.dbPath())) {
      this.loadedDbKey = null;
      return;
    }

    const db = openUnifiedDb(this.root, this.env);
    const dbEntries = readTitleEntriesFromDb(db);
    const nextEntries = new Map<string, StoredTitleEntry>(dbEntries);

    for (const id of this.dirtyIds) {
      const local = this.entries.get(id);
      if (!local) continue;
      const diskEntry = nextEntries.get(id);
      if (!diskEntry || isNewerTimestamp(local.updatedAt, diskEntry.updatedAt)) {
        nextEntries.delete(id);
        nextEntries.set(id, local);
      }
    }

    this.entries.clear();
    for (const [id, entry] of nextEntries.entries()) {
      this.entries.set(id, entry);
    }
    this.pruneInMemory();
    this.loadedDbKey = readTitlesDbVersionKey(db);
  }
}

const DEFAULT_CACHE_LIMIT = 32;
const defaultCachesByRoot = new LRUCache<string, WorkspaceTitleCache>({
  max: DEFAULT_CACHE_LIMIT,
  dispose: (evicted, _key, reason) => {
    if (reason === "evict") {
      void evicted.flush().catch(() => undefined).finally(() => evicted.dispose());
    }
  },
});

/**
 * Returns a shared `WorkspaceTitleCache` keyed by resolved `pluginDataRoot(env)`.
 * Production calls share one instance; tests using isolated `PASEO_HOME` directories stay isolated.
 */
export function getDefaultWorkspaceTitleCache(env?: Record<string, string | undefined>): WorkspaceTitleCache {
  const root = path.resolve(pluginDataRoot(env));
  const existing = defaultCachesByRoot.get(root);
  if (existing && !existing.isDisposed()) return existing;
  if (existing) defaultCachesByRoot.delete(root);
  const created = new WorkspaceTitleCache({ root, env });
  defaultCachesByRoot.set(root, created);
  return created;
}
