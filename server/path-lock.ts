import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "./file-lock";
import { pluginDataRoot } from "./store";

/**
 * Serializes work on one path inside this process and, through a lock file beside it, across processes.
 * The in-process queue runs first so callers in the same process never spin on the lock file.
 */
const queues = new Map<string, Promise<void>>();

function canonicalizePath(targetDir: string): string {
  const resolved = path.resolve(targetDir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Places a lock file outside the target directory under the user-private plugin data root so locking a
 * missing/restored design never creates ghost folders inside the design library and survives atomic swaps.
 * Canonicalizes `targetDir` via `realpathSync` (falling back to `path.resolve`) so callers with symlinked
 * roots (e.g. macOS `/var` -> `/private/var` or Hub `realpath`) always derive the exact same lock file.
 */
export function externalLockFile(
  targetDir: string,
  purpose: string,
  env: Record<string, string | undefined> = process.env,
  lockDataRoot?: string,
): string {
  const canonical = canonicalizePath(targetDir);
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 24);
  const safePurpose = purpose.replace(/[^a-zA-Z0-9._-]/g, "_");
  const baseRoot = lockDataRoot ? canonicalizePath(lockDataRoot) : canonicalizePath(pluginDataRoot(env));
  return path.join(baseRoot, ".locks", `${hash}.${safePurpose}.lock`);
}

export async function withPathLock<T>(lockFile: string, task: (owned: () => Promise<void>) => Promise<T>): Promise<T> {
  const key = path.resolve(lockFile);
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(async () => {
    const dir = path.dirname(key);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (path.basename(dir) === ".locks") {
      await chmod(dir, 0o700).catch(() => undefined);
    }
    return withFileLock(key, owned => task(owned));
  });
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}
