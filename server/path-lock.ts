import { mkdir } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "./file-lock";

/**
 * Serializes work on one path inside this process and, through a lock file beside it, across processes.
 * The in-process queue runs first so callers in the same process never spin on the lock file.
 */
const queues = new Map<string, Promise<void>>();

export async function withPathLock<T>(lockFile: string, task: () => Promise<T>): Promise<T> {
  const key = path.resolve(lockFile);
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(async () => {
    await mkdir(path.dirname(key), { recursive: true, mode: 0o700 });
    return withFileLock(key, async () => task());
  });
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}
