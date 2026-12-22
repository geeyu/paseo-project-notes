import chokidar, { type FSWatcher } from "chokidar";

/** How long a burst of file events settles before the version is read. */
const DEBOUNCE_MS = 200;
/** File events can be missed (editors that replace files, network folders); this catches up. */
const RECHECK_MS = 2000;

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

function reportWatchError(entry: Entry, error: unknown): void {
  if (entry.closed) return;
  const where = entry.dirs.length === 1 ? entry.dirs[0] : entry.dirs.join(", ");
  entry.problem = `Cannot watch ${where}: ${describe(error)}`;
  console.warn(`[design-canvas] ${entry.problem}; comparing versions every ${RECHECK_MS / 1000}s instead`);
  notify(entry, entry.problem);
}

async function refresh(entry: Entry): Promise<void> {
  if (entry.closed || entry.reading) return;
  entry.reading = true;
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
  }
}

function schedule(entry: Entry): void {
  if (entry.closed || entry.debounce) return;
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
        awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 40 },
      });
      watcher.on("all", () => {
        entry.problem = null;
        schedule(entry);
      });
      watcher.on("error", (error) => reportWatchError(entry, error));
      entry.watcher = watcher;
    } catch (error) {
      reportWatchError(entry, error);
    }
  }
  entry.recheck = setInterval(() => void refresh(entry), RECHECK_MS) as unknown as NodeJS.Timeout;
  entry.recheck.unref?.();
  return entry;
}

function close(entry: Entry, key: string): void {
  entry.closed = true;
  if (entry.watcher) {
    void entry.watcher.close().catch(() => {});
    entry.watcher = null;
  }
  clearTimeout(entry.debounce ?? undefined);
  clearInterval(entry.recheck ?? undefined);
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
