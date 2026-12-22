import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** Writers replace files by rename, so inode + size + mtimeNs + ctimeNs uniquely identifies one on-disk snapshot. */
export function statKey(info: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): string {
  return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

const IGNORED_DIR_SYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EBADF", "EPERM", "EACCES"]);

/** Flushes a directory entry table to disk; tolerates platforms (e.g. Windows) that forbid fsync on directories. */
export async function syncDirectory(folder: string): Promise<void> {
  let dir;
  try {
    dir = await open(folder, "r");
    await dir.sync();
  } catch (error) {
    if (!IGNORED_DIR_SYNC_CODES.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally {
    await dir?.close();
  }
}

export interface AtomicWriteOptions {
  /** Call fsync on the temp file before renaming it into place. */
  fsync?: boolean;
  /** Call fsync on the parent directory (and any extra directories listed in `extraSyncDirs`) after rename. */
  fsyncDir?: boolean;
  extraSyncDirs?: readonly string[];
  /** File mode (e.g. 0o600). When set (or when `fsync` is true), opens with exclusive create (`wx`). */
  mode?: number;
  /** Directory mode (e.g. 0o700) enforced via mkdir + chmod when `ensureDir` is not false. */
  dirMode?: number;
  /** Create parent directory automatically (default true). */
  ensureDir?: boolean;
  /** Hook invoked right before `rename`, e.g. to verify a cross-process lock is still held. */
  beforeRename?: () => Promise<void> | void;
}

/**
 * Atomically replaces `file` by writing a sibling temp file and renaming it into place.
 * Always cleans up the temp file on failure so partial writes never leak on disk.
 */
export async function atomicWriteFile(
  file: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const folder = path.dirname(file);
  if (options.ensureDir !== false) {
    if (options.dirMode !== undefined) {
      await mkdir(folder, { recursive: true, mode: options.dirMode });
      await chmod(folder, options.dirMode);
    } else {
      await mkdir(folder, { recursive: true });
    }
  }
  const tmp = `${file}.${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  let handle;
  try {
    if (options.fsync || options.mode !== undefined) {
      handle = await open(tmp, "wx", options.mode ?? 0o666);
      if (typeof content === "string") await handle.writeFile(content, "utf8");
      else await handle.writeFile(content);
      if (options.fsync) await handle.sync();
      await handle.close();
      handle = undefined;
    } else if (typeof content === "string") {
      await writeFile(tmp, content, "utf8");
    } else {
      await writeFile(tmp, content);
    }
    await options.beforeRename?.();
    await rename(tmp, file);
    if (options.fsyncDir) {
      await syncDirectory(folder);
      for (const extra of options.extraSyncDirs ?? []) {
        if (extra !== folder) await syncDirectory(extra);
      }
    }
  } finally {
    await handle?.close().catch(() => {});
    await unlink(tmp).catch(() => {});
  }
}

/** Atomically writes pretty-printed JSON with a trailing newline. */
export function atomicWriteJson(file: string, value: unknown, options: AtomicWriteOptions = {}): Promise<void> {
  return atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`, options);
}
