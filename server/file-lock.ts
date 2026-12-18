import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readlink, stat, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { t } from "../shared/text";

/** How long a writer waits for another process's lock before giving up. */
export const LOCK_WAIT_MS = 10_000;
/**
 * A lock whose holder cannot be checked from here (unreadable, or written on another host or in another PID namespace)
 * is reclaimed only after this long. A holder keeps its lock for one read-modify-write of a small file, normally well
 * under a second, so a minute is clearly overdue.
 */
export const LOCK_STALE_MS = 60_000;

export interface FileLockOptions {
  waitMs?: number;
  staleMs?: number;
}

/**
 * Who holds a lock. The lock file holds one JSON line: pid, a random token for this holder, host name, PID namespace
 * and (Linux) process start time. 0.8.0 and earlier wrote `<pid> <time>`, which still parses: no token, same host.
 */
interface LockOwner { pid: number; token: string | null; host: string | null; ns: string | null; start: string | null }
const pidSchema = z.number().int().positive().max(0x7fffffff);
const lockSchema = z.object({ pid: pidSchema, token: z.string().min(1), host: z.string(), ns: z.string().nullable(), start: z.string().nullable() });
function parseOwner(raw: string): LockOwner | null {
  try { return lockSchema.parse(JSON.parse(raw)); } catch { /* not the current format */ }
  const legacy = /^(\d+) \S+\n?$/.exec(raw), pid = pidSchema.safeParse(Number(legacy?.[1]));
  return pid.success ? { pid: pid.data, token: null, host: null, ns: null, start: null } : null;
}
/** Linux start time of a process (field 22 of /proc/<pid>/stat, clock ticks since boot); null elsewhere. */
async function startTime(pid: number | "self"): Promise<string | null> {
  try {
    const line = await readFile(`/proc/${pid}/stat`, "utf8");
    // Field 2 is the command name in parentheses and may contain spaces, so count the fields after the last ")".
    return line.slice(line.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch { return null; }
}
type Identity = { host: string; ns: string | null; start: string | null };
let identity: Promise<Identity> | undefined;
/** This process as its lock files describe it. */
function self(): Promise<Identity> {
  return identity ??= Promise.all([readlink("/proc/self/ns/pid").catch(() => null), startTime("self")]).then(([ns, start]) => ({ host: hostname(), ns, start }));
}
/** "gone": the holder exited, so its lock can go at once. "alive": wait for it. "unknown": its pid means nothing here. */
async function holderState(owner: LockOwner | null): Promise<"alive" | "gone" | "unknown"> {
  if (!owner) return "unknown";
  const me = await self();
  // A pid only names a process on the same host and in the same PID namespace (a sandboxed CLI may have its own).
  if (owner.host !== null && (owner.host !== me.host || owner.ns !== me.ns)) return "unknown";
  try { process.kill(owner.pid, 0); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return "gone"; } // EPERM: it runs as another user
  if (owner.start && me.start) {
    const start = await startTime(owner.pid);
    if (start !== null && start !== owner.start) return "gone"; // the pid now names a different process
  }
  return "alive";
}
interface SeenLock { owner: LockOwner | null; ageMs: number }
/** Reads a lock file once, content and age from the same open file; null when there is none. */
async function inspect(lock: string): Promise<SeenLock | null> {
  let handle;
  try { handle = await open(lock, "r"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; }
  try {
    const info = await handle.stat(), buffer = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return { owner: parseOwner(buffer.subarray(0, bytesRead).toString("utf8")), ageMs: Date.now() - info.mtimeMs };
  } finally { await handle.close(); }
}

export interface FileLockHandle {
  /** Re-checks right before a commit that the lock is still this holder's. */
  owned: () => Promise<void>;
  release: () => Promise<void>;
}

/**
 * Takes an exclusive lock file. A waiter takes a lock over only when its holder has exited (or, when the holder cannot
 * be checked, once the lock is clearly overdue), and a holder removes the lock only while it is still its own.
 */
export async function acquireFileLock(lock: string, options: FileLockOptions = {}): Promise<FileLockHandle> {
  const waitMs = options.waitMs ?? LOCK_WAIT_MS, staleMs = options.staleMs ?? LOCK_STALE_MS;
  const folder = path.dirname(lock);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const token = randomUUID(), me = await self();
  const record = JSON.stringify({ pid: process.pid, token, host: me.host, ns: me.ns, start: me.start, at: new Date().toISOString() }) + "\n";
  const deadline = Date.now() + waitMs;
  const reclaimable = async (seen: SeenLock) => {
    const state = await holderState(seen.owner);
    return state === "gone" || (state === "unknown" && seen.ageMs > staleMs);
  };
  /**
   * Removes a lock judged stale. Two waiters can judge the same stale lock; the slower one must not then delete the lock
   * the faster one has taken since. So a guard file admits one reclaimer at a time, and the lock is judged again under it.
   */
  const reclaim = async (): Promise<boolean> => {
    const guard = lock + ".reclaim";
    let handle;
    try { handle = await open(guard, "wx", 0o600); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // A guard lives for one check and one unlink. One this old was left by a reclaimer that died in between.
      const age = await stat(guard).then(info => Date.now() - info.mtimeMs, () => 0);
      if (age > staleMs) await unlink(guard).catch(() => {});
      return false;
    }
    try {
      const seen = await inspect(lock);
      if (!seen) return true;
      if (!(await reclaimable(seen))) return false;
      await unlink(lock).catch(e => { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; });
      return true;
    } finally { await handle.close().catch(() => {}); await unlink(guard).catch(() => {}); }
  };
  for (;;) {
    let handle;
    try { handle = await open(lock, "wx", 0o600); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    if (handle) {
      try { await handle.writeFile(record, "utf8"); await handle.close(); }
      catch (e) { await handle.close().catch(() => {}); await unlink(lock).catch(() => {}); throw e; }
      break;
    }
    const seen = await inspect(lock);
    if (!seen) continue; // released meanwhile
    if (await reclaimable(seen) && await reclaim()) continue;
    if (Date.now() > deadline) throw new Error(seen.owner ? t("serverStore.lockBusyPid", { pid: seen.owner.pid }) : t("serverStore.lockBusy"));
    await sleep(20 + Math.floor(Math.random() * 60));
  }
  const assertOwned = async (): Promise<void> => {
    if ((await inspect(lock))?.owner?.token !== token) throw new Error(t("serverStore.lockLost"));
  };
  let released = false;
  const release = async (): Promise<void> => {
    if (released) return;
    released = true;
    try { if ((await inspect(lock))?.owner?.token === token) await unlink(lock); }
    catch { /* a lock that cannot be read or removed waits for the holder check */ }
  };
  return { owned: assertOwned, release };
}

/** Runs `fn` inside an exclusive lock file, releasing it when `fn` settles. */
export async function withFileLock<T>(lock: string, fn: (owned: () => Promise<void>) => Promise<T>, options: FileLockOptions = {}): Promise<T> {
  const handle = await acquireFileLock(lock, options);
  try { return await fn(handle.owned); }
  finally { await handle.release(); }
}

/** Whether a live holder currently owns the lock; a stale or unreadable-old lock reads as free. */
export async function isFileLockHeld(lock: string, options: FileLockOptions = {}): Promise<boolean> {
  const seen = await inspect(lock).catch(() => null);
  if (!seen) return false;
  const state = await holderState(seen.owner);
  return state === "alive" || (state === "unknown" && seen.ageMs <= (options.staleMs ?? LOCK_STALE_MS));
}
