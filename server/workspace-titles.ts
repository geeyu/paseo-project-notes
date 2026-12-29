import { existsSync } from "node:fs";
import path from "node:path";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import { sanitizeDisplayTitle } from "../shared/display-labels";
import { pluginDataRoot } from "./store";
import {
  migrateJsonDocumentIfNeeded,
  openUnifiedDb,
  readStateDocument,
  readStateDocumentVersion,
  unifiedDbPath,
  withUnifiedTx,
  writeStateDocument,
} from "./unified-db";

const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_DEBOUNCE_MS = 1_500;
const FILE_NAME = "workspace-titles.json";
const NAMESPACE = "workspace_titles";

interface StoredTitleEntry {
  title: string;
  updatedAt: string;
}

interface WorkspaceTitlesFile {
  version: 1;
  entries: Record<string, StoredTitleEntry>;
}

export interface WorkspaceTitleCacheOptions {
  root?: string;
  env?: Record<string, string | undefined>;
  debounceMs?: number;
  maxEntries?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNewerTimestamp(candidate: string, current: string): boolean {
  const candMs = Date.parse(candidate);
  const currMs = Date.parse(current);
  if (Number.isFinite(candMs) && Number.isFinite(currMs) && candMs !== currMs) {
    return candMs > currMs;
  }
  return candidate > current;
}

function parseTitleEntries(parsed: unknown): Map<string, StoredTitleEntry> {
  const out = new Map<string, StoredTitleEntry>();
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.entries)) return out;
  for (const [wsId, value] of Object.entries(parsed.entries)) {
    const id = wsId.trim();
    if (!id || !isPlainRecord(value)) continue;
    const clean = sanitizeDisplayTitle(typeof value.title === "string" ? value.title : null, { allowPlaceholder: false });
    if (!clean) continue;
    const updatedAt = typeof value.updatedAt === "string" && value.updatedAt.trim()
      ? value.updatedAt.trim()
      : "1970-01-01T00:00:00.000Z";
    out.set(id, { title: clean, updatedAt });
  }
  return out;
}

function sanitizeTitlesDocument(raw: unknown): WorkspaceTitlesFile {
  const parsed = parseTitleEntries(raw);
  return {
    version: 1,
    entries: Object.fromEntries(parsed.entries()),
  };
}

/**
 * Persistent cache of human-friendly workspace titles backed by unified SQLite WAL
 * (`boards.sqlite`, namespace `workspace_titles`), serialized with `p-queue` (`concurrency: 1`)
 * and automatic lossless migration from legacy `workspace-titles.json`.
 */
export class WorkspaceTitleCache {
  readonly file: string;
  private readonly root: string;
  private readonly env?: Record<string, string | undefined>;
  private readonly debounceMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, StoredTitleEntry>();
  private loaded = false;
  private loadedDbKey: string | null = null;
  private loadPromise: Promise<boolean> | null = null;
  private dirty = false;
  private dirtyVersion = 0;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly writeQueue = new PQueue({ concurrency: 1 });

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

    // Delete + re-insert keeps Map insertion order aligned with update recency for same-ms ties.
    this.entries.delete(id);
    this.entries.set(id, { title: cleanTitle, updatedAt: new Date().toISOString() });
    this.prune();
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

  /** Immediately cancels any pending debounce timer and atomically flushes pending changes to SQLite WAL. */
  async flush(): Promise<void> {
    this.clearTimer();
    await this.writeQueue.add(async () => {
      while (this.dirty) {
        const snapshotVersion = this.dirtyVersion;
        const db = openUnifiedDb(this.root, this.env);
        if (existsSync(this.file)) {
          await migrateJsonDocumentIfNeeded(db, NAMESPACE, this.file, sanitizeTitlesDocument, { backupLegacy: true })
            .catch(() => undefined);
        }
        const written = withUnifiedTx(db, () => {
          const persisted = readStateDocument<unknown>(db, NAMESPACE);
          const diskEntries = persisted ? parseTitleEntries(persisted.payload) : new Map<string, StoredTitleEntry>();
          this.loaded = true;
          this.mergeEntries(diskEntries);
          this.prune();
          const payload: WorkspaceTitlesFile = {
            version: 1,
            entries: Object.fromEntries(this.entries.entries()),
          };
          return writeStateDocument(db, NAMESPACE, payload);
        });
        this.loadedDbKey = `v${written.version}:${written.updatedAt}`;
        if (this.dirtyVersion === snapshotVersion) {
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

  private prune(): void {
    if (this.entries.size <= this.maxEntries) return;
    const ordered = [...this.entries.entries()].sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
    const excess = this.entries.size - this.maxEntries;
    for (let i = 0; i < excess; i += 1) {
      this.entries.delete(ordered[i]![0]);
    }
  }

  private ensureLoaded(): Promise<boolean> {
    const hasLegacy = existsSync(this.file);
    const hasDb = existsSync(unifiedDbPath(this.root, this.env));
    if (this.loaded && !hasLegacy) {
      if (!hasDb) {
        if (this.loadedDbKey === null) return Promise.resolve(true);
      } else {
        try {
          const db = openUnifiedDb(this.root, this.env);
          const ver = readStateDocumentVersion(db, NAMESPACE);
          const currentKey = ver ? `v${ver.version}:${ver.updatedAt}` : null;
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

  private mergeEntries(incoming: ReadonlyMap<string, StoredTitleEntry>): void {
    for (const [id, diskEntry] of incoming.entries()) {
      const local = this.entries.get(id);
      if (!local) {
        this.entries.set(id, diskEntry);
      } else if (isNewerTimestamp(diskEntry.updatedAt, local.updatedAt)) {
        this.entries.delete(id);
        this.entries.set(id, diskEntry);
      }
    }
  }

  private async loadFromStorage(): Promise<void> {
    const hasLegacy = existsSync(this.file);
    const hasDb = existsSync(unifiedDbPath(this.root, this.env));
    if (!hasLegacy && !hasDb) {
      this.loadedDbKey = null;
      return;
    }

    const db = openUnifiedDb(this.root, this.env);
    if (hasLegacy) {
      await migrateJsonDocumentIfNeeded(db, NAMESPACE, this.file, sanitizeTitlesDocument, { backupLegacy: true })
        .catch(() => undefined);
    }
    const stored = readStateDocument<unknown>(db, NAMESPACE);
    if (!stored) {
      this.loadedDbKey = null;
      return;
    }
    this.mergeEntries(parseTitleEntries(stored.payload));
    this.prune();
    this.loadedDbKey = `v${stored.version}:${stored.updatedAt}`;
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
