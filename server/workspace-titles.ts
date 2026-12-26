import { readFile } from "node:fs/promises";
import path from "node:path";
import { sanitizeDisplayTitle } from "../shared/display-labels";
import { atomicWriteJson } from "./atomic-io";
import { withFileLock } from "./file-lock";
import { pluginDataRoot } from "./store";

const DEFAULT_MAX_ENTRIES = 1_000;
const DEFAULT_DEBOUNCE_MS = 1_500;
const FILE_NAME = "workspace-titles.json";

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

/**
 * Lightweight persistent cache of human-friendly workspace titles (`workspace-titles.json`).
 * Keeps real titles available across daemon restarts, Space archival, or missing plugin SDK
 * workspace descriptors without ever blocking hot request paths.
 */
export class WorkspaceTitleCache {
  readonly file: string;
  private readonly debounceMs: number;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, StoredTitleEntry>();
  private loaded = false;
  private loadPromise: Promise<boolean> | null = null;
  private dirty = false;
  private dirtyVersion = 0;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(rootOrOptions?: string | WorkspaceTitleCacheOptions) {
    if (typeof rootOrOptions === "string") {
      this.file = path.join(rootOrOptions, FILE_NAME);
      this.debounceMs = DEFAULT_DEBOUNCE_MS;
      this.maxEntries = DEFAULT_MAX_ENTRIES;
    } else {
      const root = rootOrOptions?.root ?? pluginDataRoot(rootOrOptions?.env);
      this.file = path.join(root, FILE_NAME);
      this.debounceMs = rootOrOptions?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
      this.maxEntries = Math.max(1, rootOrOptions?.maxEntries ?? DEFAULT_MAX_ENTRIES);
    }
  }

  /**
   * Synchronously records the first non-placeholder, non-ID friendly title from `candidates`.
   * Schedules a 1.5s debounced atomic disk write only when the stored title actually changes.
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

  /** Immediately cancels any pending debounce timer and atomically flushes pending changes to disk. */
  async flush(): Promise<void> {
    this.clearTimer();
    const run = this.writeQueue.catch(() => undefined).then(async () => {
      while (this.dirty) {
        const snapshotVersion = this.dirtyVersion;
        await withFileLock(`${this.file}.lock`, async owned => {
          const diskEntries = await this.readDiskEntries();
          this.loaded = true;
          this.mergeEntries(diskEntries);
          this.prune();
          const payload: WorkspaceTitlesFile = {
            version: 1,
            entries: Object.fromEntries(this.entries.entries()),
          };
          await atomicWriteJson(this.file, payload, { beforeRename: owned });
        });
        if (this.dirtyVersion === snapshotVersion) {
          this.dirty = false;
        }
      }
    });
    this.writeQueue = run.catch(() => undefined);
    await run;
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
    if (this.loaded) return Promise.resolve(true);
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk()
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

  private async readDiskEntries(): Promise<Map<string, StoredTitleEntry>> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return new Map();
      throw error;
    }
    if (!raw.trim()) return new Map();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return new Map();
    }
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

  private async loadFromDisk(): Promise<void> {
    const diskEntries = await this.readDiskEntries();
    this.mergeEntries(diskEntries);
    this.prune();
  }
}

const DEFAULT_CACHE_LIMIT = 32;
const defaultCachesByRoot = new Map<string, WorkspaceTitleCache>();

/**
 * Returns a shared `WorkspaceTitleCache` keyed by resolved `pluginDataRoot(env)`.
 * Production calls share one instance; tests using isolated `PASEO_HOME` directories stay isolated.
 */
export function getDefaultWorkspaceTitleCache(env?: Record<string, string | undefined>): WorkspaceTitleCache {
  const root = path.resolve(pluginDataRoot(env));
  const existing = defaultCachesByRoot.get(root);
  if (existing && !existing.isDisposed()) {
    defaultCachesByRoot.delete(root);
    defaultCachesByRoot.set(root, existing);
    return existing;
  }
  if (existing) defaultCachesByRoot.delete(root);
  const created = new WorkspaceTitleCache({ root });
  defaultCachesByRoot.set(root, created);
  while (defaultCachesByRoot.size > DEFAULT_CACHE_LIMIT) {
    const oldest = defaultCachesByRoot.keys().next().value;
    if (oldest === undefined) break;
    const evicted = defaultCachesByRoot.get(oldest);
    defaultCachesByRoot.delete(oldest);
    if (evicted) {
      void evicted.flush().catch(() => undefined).finally(() => evicted.dispose());
    }
  }
  return created;
}
