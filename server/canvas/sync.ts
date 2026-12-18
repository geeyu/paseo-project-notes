import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { designLibraryRoot } from "../design-library";

/**
 * Local-only design library status. The library is plain files under one folder, so there is no
 * repository to commit, push or retry; write hooks are no-ops kept for call sites.
 */

export type SyncTrigger = "debounce" | "publish" | "manual" | "retry";

export interface FlushResult {
  commit: string | null;
  pushed: boolean;
  pendingPush: boolean;
}

export interface DesignSyncEntry {
  designKey: string;
  /** Folder key relative to the library root. */
  dir: string;
  exists: boolean;
  lastCommit: string | null;
}

export interface DesignSyncStatus {
  repo: string;
  branch: string | null;
  dirty: boolean;
  lastCommit: string | null;
  pendingPush: boolean;
  needsManual: boolean;
  designs: DesignSyncEntry[];
}

export function touch(_designKey: string | null | undefined): void {}

export async function touchDirty(_designKeys: readonly string[]): Promise<void> {}

export async function flushAll(_trigger: SyncTrigger = "manual"): Promise<void> {}

export async function flush(_designKey: string, _trigger: SyncTrigger = "manual"): Promise<FlushResult> {
  return { commit: null, pushed: false, pendingPush: false };
}

export async function status(designKey?: string): Promise<DesignSyncStatus> {
  const repo = designLibraryRoot();
  const entries = await readdir(repo, { withFileTypes: true }).catch(() => []);
  const designs: DesignSyncEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (designKey && entry.name !== designKey) continue;
    let exists = false;
    try {
      exists = (await stat(path.join(repo, entry.name))).isDirectory();
    } catch {
      exists = false;
    }
    designs.push({ designKey: entry.name, dir: entry.name, exists, lastCommit: null });
  }
  return {
    repo,
    branch: null,
    dirty: false,
    lastCommit: null,
    pendingPush: false,
    needsManual: false,
    designs,
  };
}
