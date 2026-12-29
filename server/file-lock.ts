import * as nodeFs from "node:fs";
import { lstat, mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import lockfile from "proper-lockfile";
import { t } from "../shared/text";

/** How long a writer waits for another process's lock before giving up. */
export const LOCK_WAIT_MS = 10_000;
/**
 * How long a lock without heartbeat updates is considered stale and reclaimable by `proper-lockfile`.
 * `proper-lockfile` refreshes mtime every `stale / 2` ms while held and removes locks on process exit.
 */
export const LOCK_STALE_MS = 60_000;

export interface FileLockOptions {
  waitMs?: number;
  staleMs?: number;
}

export interface FileLockHandle {
  /** Re-checks right before a commit that the lock is still this holder's. */
  owned: () => Promise<void>;
  release: () => Promise<void>;
}

/**
 * Takes an exclusive advisory lock via `proper-lockfile` (atomic `mkdir`, automatic mtime heartbeat,
 * stale lock reclamation, and signal-exit cleanup). Uses `realpath: false` with `lockPath` as both
 * lock identity and `lockfilePath` so targets that do not yet exist can still be locked independently.
 */
export async function acquireFileLock(lock: string, options: FileLockOptions = {}): Promise<FileLockHandle> {
  const waitMs = options.waitMs ?? LOCK_WAIT_MS;
  const stale = Math.max(options.staleMs ?? LOCK_STALE_MS, 2_000);
  const resolved = path.resolve(lock);
  await mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });

  const deadline = Date.now() + waitMs;
  let compromised = false;
  let skipRmdir = false;
  let released = false;
  let releaseLock!: () => Promise<void>;

  // Guarded fs wrapper so calling `releaseLock()` after a foreign takeover still clears proper-lockfile's
  // internal heartbeat timer & registry entry without removing the foreign process's lock directory.
  const guardedFs = {
    ...nodeFs,
    rmdir: ((target: nodeFs.PathLike, cbOrOpts: unknown, maybeCb?: unknown) => {
      const cb = (typeof cbOrOpts === "function" ? cbOrOpts : maybeCb) as ((err: NodeJS.ErrnoException | null) => void) | undefined;
      if (skipRmdir) {
        cb?.(null);
        return;
      }
      if (typeof cbOrOpts === "function") {
        nodeFs.rmdir(target, cbOrOpts as (err: NodeJS.ErrnoException | null) => void);
      } else {
        nodeFs.rmdir(target, cbOrOpts as nodeFs.RmDirOptions, maybeCb as (err: NodeJS.ErrnoException | null) => void);
      }
    }) as typeof nodeFs.rmdir,
    rmdirSync: ((target: nodeFs.PathLike, opts?: nodeFs.RmDirOptions) => {
      if (skipRmdir || compromised) return;
      nodeFs.rmdirSync(target, opts);
    }) as typeof nodeFs.rmdirSync,
  };

  for (;;) {
    try {
      releaseLock = await lockfile.lock(resolved, {
        lockfilePath: resolved,
        realpath: false,
        stale,
        retries: 0,
        fs: guardedFs as never,
        onCompromised: () => {
          compromised = true;
        },
      });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // Clean up a stale pre-upgrade regular file at `lockPath` that `proper-lockfile` cannot `rmdir`.
      if (code === "ENOTDIR") {
        const info = await lstat(resolved).catch(() => null);
        if (info && !info.isDirectory() && Date.now() - info.mtimeMs >= stale) {
          await unlink(resolved).catch(() => undefined);
          continue;
        }
      }
      if (code !== "ELOCKED" && code !== "EEXIST" && code !== "ENOTDIR") throw error;
      if (Date.now() > deadline) throw new Error(t("serverStore.lockBusy"));
      await sleep(20 + Math.floor(Math.random() * 60));
    }
  }

  const acquired = await lstat(resolved, { bigint: true }).catch(() => null);
  const acquiredIno = acquired?.isDirectory() ? acquired.ino : null;

  const isStillOurs = async (): Promise<boolean> => {
    if (compromised || acquiredIno === null) return false;
    const current = await lstat(resolved, { bigint: true }).catch(() => null);
    return Boolean(current?.isDirectory() && current.ino === acquiredIno);
  };

  const owned = async (): Promise<void> => {
    if (!(await isStillOurs())) {
      compromised = true;
      throw new Error(t("serverStore.lockLost"));
    }
  };

  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    if (!(await isStillOurs())) {
      compromised = true;
      skipRmdir = true;
      try {
        await releaseLock();
      } catch {
        // Lock was already released or marked compromised.
      }
      return;
    }
    try {
      await releaseLock();
    } catch {
      // Lock was already removed or compromised.
    }
  };

  return { owned, release };
}

/** Runs `fn` inside an exclusive `proper-lockfile` lock, releasing it when `fn` settles. */
export async function withFileLock<T>(lock: string, fn: (owned: () => Promise<void>) => Promise<T>, options: FileLockOptions = {}): Promise<T> {
  const handle = await acquireFileLock(lock, options);
  try { return await fn(handle.owned); }
  finally { await handle.release(); }
}

/** Whether a non-stale holder currently owns the lock. */
export async function isFileLockHeld(lock: string, options: FileLockOptions = {}): Promise<boolean> {
  const resolved = path.resolve(lock);
  const stale = Math.max(options.staleMs ?? LOCK_STALE_MS, 2_000);
  try {
    return await lockfile.check(resolved, { lockfilePath: resolved, realpath: false, stale });
  } catch {
    return false;
  }
}
