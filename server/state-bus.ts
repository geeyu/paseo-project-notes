import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { WorkspaceStateEvent as BaseWorkspaceStateEvent } from "../shared/reconcile";

export type StateReason = BaseWorkspaceStateEvent["reason"];

export interface WorkspaceStateEventMeta {
  originRequestId?: string;
  totals?: Record<string, number>;
}

export type WorkspaceStateEvent = BaseWorkspaceStateEvent & WorkspaceStateEventMeta;

type Listener = (event: WorkspaceStateEvent) => void;

/**
 * Lightweight in-process pub/sub bus so any mutation (board write, link change, design workflow transition,
 * or background reconciliation) immediately wakes subscribed chat footers and board/gallery views.
 */
export class WorkspaceStateBus {
  private version = 0;
  private readonly listeners = new Map<string, Set<Listener>>();

  subscribe(workspaceId: string, listener: Listener): () => void {
    const key = workspaceId.trim() || "*";
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  emit(
    targets: string | readonly string[] = "*",
    reason: StateReason = "reconciled",
    meta?: WorkspaceStateEventMeta,
  ): void {
    const list = Array.isArray(targets) ? targets : [targets];
    const normalized = new Set<string>(["*"]);
    for (const entry of list) {
      if (typeof entry === "string" && entry.trim()) normalized.add(entry.trim());
    }
    this.version += 1;
    const at = new Date().toISOString();
    const notified = new Set<Listener>();
    for (const key of normalized) {
      const set = this.listeners.get(key);
      if (!set) continue;
      const event: WorkspaceStateEvent = {
        version: this.version,
        workspaceId: key,
        reason,
        at,
        ...(meta?.originRequestId ? { originRequestId: meta.originRequestId } : {}),
        ...(meta?.totals ? { totals: meta.totals } : {}),
      };
      for (const listener of [...set]) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        try {
          listener(event);
        } catch {
          /* subscriber errors must never disrupt state writes */
        }
      }
    }
  }

  emitAll(reason: StateReason = "reconciled", meta?: WorkspaceStateEventMeta): void {
    this.version += 1;
    const at = new Date().toISOString();
    const notified = new Set<Listener>();
    for (const [key, set] of this.listeners.entries()) {
      const event: WorkspaceStateEvent = {
        version: this.version,
        workspaceId: key,
        reason,
        at,
        ...(meta?.originRequestId ? { originRequestId: meta.originRequestId } : {}),
        ...(meta?.totals ? { totals: meta.totals } : {}),
      };
      for (const listener of [...set]) {
        if (notified.has(listener)) continue;
        notified.add(listener);
        try {
          listener(event);
        } catch {
          /* subscriber errors must never disrupt state writes */
        }
      }
    }
  }

  currentVersion(): number {
    return this.version;
  }

  clear(): void {
    this.listeners.clear();
  }
}

export interface SqliteWalWatcherOptions {
  /** Debounce delay in milliseconds before probing `PRAGMA data_version` (default 300 ms). */
  debounceMs?: number;
}

export interface SqliteWalWatcher {
  /** Immediately probes `PRAGMA data_version` and invokes `onExternalChange` if it changed. */
  checkNow(): boolean;
  /** Stops all `fs.watch` handles and clears any pending debounce timer cleanly. */
  stop(): void;
}

/**
 * Cross-process SQLite WAL change bridge: watches `boards.sqlite` / `boards.sqlite-wal` in the
 * database directory (debounced) and verifies external commits via `PRAGMA data_version`.
 * Same-connection in-process writes never change `data_version`, yielding zero false triggers
 * while immediately waking subscribers when CLI or Stdio MCP processes commit to SQLite.
 */
export function createSqliteWalWatcher(
  dbPath: string,
  getDataVersion: () => number | null,
  onExternalChange: (nextVersion: number, previousVersion: number | null) => void,
  options: SqliteWalWatcherOptions = {},
): SqliteWalWatcher {
  const resolvedDbPath = path.resolve(dbPath);
  const dbDir = path.dirname(resolvedDbPath);
  const dbName = path.basename(resolvedDbPath);
  const walName = `${dbName}-wal`;
  const debounceMs = Math.max(0, options.debounceMs ?? 300);

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dbWatcher: FSWatcher | null = null;
  let ancestorWatcher: FSWatcher | null = null;
  let watchedAncestorDir: string | null = null;

  const isDirectory = (dirPath: string): boolean => {
    try {
      return statSync(dirPath).isDirectory();
    } catch {
      return false;
    }
  };

  const findNearestExistingAncestor = (targetDir: string): { ancestorDir: string; expectedChild: string } | null => {
    let child = targetDir;
    let current = path.dirname(child);
    while (current !== child) {
      if (isDirectory(current)) {
        return { ancestorDir: current, expectedChild: path.basename(child) };
      }
      child = current;
      current = path.dirname(child);
    }
    return null;
  };

  const safeGetVersion = (): number | null => {
    try {
      const value = getDataVersion();
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  };

  let lastVersion: number | null = safeGetVersion();

  const checkNow = (): boolean => {
    if (stopped) return false;
    const next = safeGetVersion();
    if (next === null) return false;
    if (lastVersion !== null && next === lastVersion) return false;
    const prev = lastVersion;
    lastVersion = next;
    try {
      onExternalChange(next, prev);
    } catch {
      /* listener errors must never break watcher lifecycle */
    }
    return true;
  };

  const scheduleCheck = (): void => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!stopped) checkNow();
    }, debounceMs);
    (timer as { unref?: () => void }).unref?.();
  };

  const closeAncestorWatcher = (): void => {
    if (!ancestorWatcher) return;
    try {
      ancestorWatcher.close();
    } catch {
      /* ignore */
    }
    ancestorWatcher = null;
    watchedAncestorDir = null;
  };

  const attachDbWatcher = (): boolean => {
    if (stopped || dbWatcher || !existsSync(dbDir)) return Boolean(dbWatcher);
    try {
      const watcher = watch(dbDir, (_eventType, filename) => {
        if (stopped) return;
        if (filename != null) {
          const name = String(filename);
          if (name !== dbName && name !== walName) return;
        }
        scheduleCheck();
      });
      watcher.on("error", () => {
        /* ignore transient fs errors such as directory teardown */
      });
      watcher.unref?.();
      dbWatcher = watcher;
      closeAncestorWatcher();
      return true;
    } catch {
      return false;
    }
  };

  const attachNearestAncestorWatcher = (): void => {
    if (stopped || dbWatcher) return;
    if (attachDbWatcher()) {
      scheduleCheck();
      return;
    }
    const nearest = findNearestExistingAncestor(dbDir);
    if (!nearest) {
      closeAncestorWatcher();
      return;
    }
    if (ancestorWatcher && watchedAncestorDir === nearest.ancestorDir) {
      return;
    }
    closeAncestorWatcher();
    try {
      const { ancestorDir, expectedChild } = nearest;
      const watcher = watch(ancestorDir, (_eventType, filename) => {
        if (stopped) return;
        if (filename != null && String(filename) !== expectedChild) return;
        if (attachDbWatcher()) {
          scheduleCheck();
          return;
        }
        attachNearestAncestorWatcher();
      });
      watcher.on("error", () => {
        /* ignore transient fs errors */
      });
      watcher.unref?.();
      ancestorWatcher = watcher;
      watchedAncestorDir = ancestorDir;
      // Close the race window if `dbDir` or `expectedChild` appeared between `statSync` and `watch()`.
      if (attachDbWatcher()) {
        scheduleCheck();
      } else if (isDirectory(path.join(ancestorDir, expectedChild))) {
        attachNearestAncestorWatcher();
      }
    } catch {
      /* ignore unavailable fs.watch on ancestor */
    }
  };

  if (!attachDbWatcher()) {
    attachNearestAncestorWatcher();
  }

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (dbWatcher) {
      try {
        dbWatcher.close();
      } catch {
        /* ignore */
      }
      dbWatcher = null;
    }
    closeAncestorWatcher();
  };

  return { checkNow, stop };
}
