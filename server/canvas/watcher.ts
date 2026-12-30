import path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";

/** How long a burst of file events settles before the version is read. */
const DEBOUNCE_MS = 200;
/** Healthy fallback poll interval when chokidar is watching normally. */
const HEALTHY_RECHECK_MS = 30_000;
/** Fast fallback poll interval when chokidar reports an error or no dirs are watched. */
const FAULT_RECHECK_MS = 2_000;
/** Snapshot/revision/trash subtrees never affect live design versions and must not consume watcher FDs. */
const IGNORED_SEGMENTS = new Set(["baselines", "revisions", "versions", ".trash"]);

function makeIgnored(dirs: readonly string[]): (filePath: string) => boolean {
  const normalizedDirs = dirs.map((dir) => path.resolve(dir));
  return (filePath: string) => {
    const resolved = path.resolve(filePath);
    for (const base of normalizedDirs) {
      const rel = path.relative(base, resolved);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return rel.split(/[\\/]/).some((segment) => IGNORED_SEGMENTS.has(segment));
      }
    }
    return false;
  };
}

export interface WatchSpec {
  /** Folders to watch recursively, absolute. Empty means only the recheck runs. */
  dirs: readonly string[];
  /** The version of what these folders hold; an unchanged version is not reported. */
  version(): Promise<string>;
  /** Registry key; defaults to the folders. Set it when different specs share no folders. */
  key?: string;
}

export interface WatchSubscriber {
  /** Called once with the current version, then whenever it changes. */
  onVersion(version: string): void;
  /** Called when the version cannot be read; the watch stays subscribed. */
  onError(message: string): void;
}

interface Entry {
  readonly dirs: readonly string[];
  readonly version: () => Promise<string>;
  readonly subscribers: Set<WatchSubscriber>;
  watcher: FSWatcher | null;
  debounce: ReturnType<typeof setTimeout> | null;
  recheck: NodeJS.Timeout | null;
  /** The last version handed out; "" until the first read finishes. */
  current: string;
  ready: Promise<void>;
  /** One version read at a time, so a burst cannot push out of order. */
  reading: boolean;
  /** Set when a new event arrives while `reading` is true so another scan runs right after. */
  dirty: boolean;
  /** Why file events reported an error, so a late subscriber learns it too. */
  problem: string | null;
  closed: boolean;
}

const registry = new Map<string, Entry>();

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function keyOf(spec: WatchSpec): string {
  if (spec.key) return spec.key;
  return [...new Set(spec.dirs)].sort().join("\n");
}

function notify(entry: Entry, message: string): void {
  for (const subscriber of entry.subscribers) subscriber.onError(message);
}

function recheckDelay(entry: Entry): number {
  return entry.problem !== null || entry.dirs.length === 0 ? FAULT_RECHECK_MS : HEALTHY_RECHECK_MS;
}

function scheduleRecheck(entry: Entry): void {
  if (entry.closed) return;
  if (entry.recheck) {
    clearTimeout(entry.recheck);
    entry.recheck = null;
  }
  entry.recheck = setTimeout(() => {
    entry.recheck = null;
    if (entry.closed) return;
    void refresh(entry).finally(() => scheduleRecheck(entry));
  }, recheckDelay(entry)) as unknown as NodeJS.Timeout;
  entry.recheck.unref?.();
}

function reportWatchError(entry: Entry, error: unknown): void {
  if (entry.closed) return;
  const where = entry.dirs.length === 1 ? entry.dirs[0] : entry.dirs.join(", ");
  entry.problem = `Cannot watch ${where}: ${describe(error)}`;
  console.warn(`[design-canvas] ${entry.problem}; comparing versions every ${FAULT_RECHECK_MS / 1000}s instead`);
  notify(entry, entry.problem);
  scheduleRecheck(entry);
}

async function refresh(entry: Entry): Promise<void> {
  if (entry.closed) return;
  if (entry.reading) {
    entry.dirty = true;
    return;
  }
  entry.reading = true;
  entry.dirty = false;
  try {
    await entry.ready;
    if (entry.closed) return;
    const next = await entry.version();
    if (entry.closed || next === entry.current) return;
    entry.current = next;
    for (const subscriber of entry.subscribers) subscriber.onVersion(next);
  } catch (error) {
    if (!entry.closed) notify(entry, `Cannot read the design version: ${describe(error)}`);
  } finally {
    entry.reading = false;
    if (!entry.closed && entry.dirty) {
      entry.dirty = false;
      void refresh(entry);
    }
  }
}

function schedule(entry: Entry): void {
  if (entry.closed) return;
  if (entry.reading) {
    entry.dirty = true;
    return;
  }
  if (entry.debounce) return;
  entry.debounce = setTimeout(() => {
    entry.debounce = null;
    void refresh(entry);
  }, DEBOUNCE_MS);
}

function start(spec: WatchSpec, dirs: readonly string[]): Entry {
  const entry: Entry = {
    dirs,
    version: spec.version,
    subscribers: new Set(),
    watcher: null,
    debounce: null,
    recheck: null,
    current: "",
    ready: Promise.resolve(),
    reading: false,
    dirty: false,
    problem: null,
    closed: false,
  };
  entry.ready = entry.version().then(
    (version) => {
      entry.current = version;
    },
    (error: unknown) => {
      if (!entry.closed) notify(entry, `Cannot read the design version: ${describe(error)}`);
    },
  );
  if (dirs.length > 0) {
    try {
      const watcher = chokidar.watch([...dirs], {
        ignoreInitial: true,
        ignored: makeIgnored(dirs),
        awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 },
      });
      watcher.on("all", () => {
        if (entry.problem !== null) {
          entry.problem = null;
          scheduleRecheck(entry);
        }
        schedule(entry);
      });
      watcher.on("error", (error) => reportWatchError(entry, error));
      entry.watcher = watcher;
    } catch (error) {
      reportWatchError(entry, error);
    }
  }
  scheduleRecheck(entry);
  return entry;
}

function close(entry: Entry, key: string): void {
  entry.closed = true;
  if (entry.watcher) {
    void entry.watcher.close().catch(() => {});
    entry.watcher = null;
  }
  clearTimeout(entry.debounce ?? undefined);
  clearTimeout(entry.recheck ?? undefined);
  entry.debounce = null;
  entry.recheck = null;
  if (registry.get(key) === entry) registry.delete(key);
}

/**
 * Watches the folders of one spec with `chokidar`, sharing a single watcher between subscribers.
 * Returns the release function; the last release closes the watcher and its timers.
 */
export function watchVersions(spec: WatchSpec, subscriber: WatchSubscriber): () => void {
  const key = keyOf(spec);
  const dirs = [...new Set(spec.dirs)].sort();
  let entry = registry.get(key);
  if (!entry) {
    entry = start(spec, dirs);
    registry.set(key, entry);
  }
  const watching = entry;
  watching.subscribers.add(subscriber);
  void watching.ready.then(() => {
    if (watching.closed || !watching.subscribers.has(subscriber)) return;
    if (watching.current) subscriber.onVersion(watching.current);
    // The watcher had already reported a fault before this subscriber arrived.
    if (watching.problem) subscriber.onError(watching.problem);
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    watching.subscribers.delete(subscriber);
    if (watching.subscribers.size === 0) close(watching, key);
  };
}

/** Closes every active chokidar watcher and clears all timers (called on plugin unload/cleanup). */
export async function closeAllWatchers(): Promise<void> {
  const closings: Promise<void>[] = [];
  for (const [key, entry] of [...registry.entries()]) {
    entry.subscribers.clear();
    const watcher = entry.watcher;
    entry.watcher = null;
    close(entry, key);
    if (watcher) closings.push(watcher.close().catch(() => {}));
  }
  await Promise.allSettled(closings);
}
