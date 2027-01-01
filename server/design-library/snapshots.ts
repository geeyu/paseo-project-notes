import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import {
  type DesignRevisionSnapshot,
  designRevisionSnapshotSchema,
  REVISIONS_DIR,
  revisionIdSchema,
  VERSIONS_DIR,
} from "../../shared/canvas/design";
import { t } from "../../shared/text";
import { atomicWriteJson } from "../atomic-io";
import { externalLockFile, withPathLock } from "../path-lock";
import {
  assertSafeSegment,
  BASELINES_DIR,
  copyDesignTree,
  copyFileOrTree,
  DEFAULT_MAX_REVISIONS,
  designLibraryRoot,
  exists,
  fingerprintCache,
  isInside,
  isSafeRelative,
  resolveSafeSubdir,
  resolveTargetDesignDir,
  REVISION_CONTENT_IGNORE,
  REVISION_MERGE_WINDOW_MS,
  REVISION_META_FILE,
  withLibraryLock,
  workingFiles,
  type CopyDesignResult,
} from "./paths";

export interface FingerprintResult {
  /** Stable 12-hex content fingerprint of the design's working files. */
  commit: string;
  files: string[];
  updatedAt: string | null;
}

/** Content fingerprint: same files and bytes -> same 12-hex commit, independent of paths and mtimes. */
export async function fingerprintDesignDir(
  dir: string,
  options: { excludeTopLevel?: ReadonlySet<string> } = {},
): Promise<FingerprintResult> {
  const excluded = options.excludeTopLevel;
  const files = (await workingFiles(dir)).filter(relative => {
    const top = relative.split("/")[0]!;
    return top !== VERSIONS_DIR && !excluded?.has(top);
  });
  files.sort();
  const hash = createHash("sha256");
  let latest = 0;
  for (const relative of files) {
    const full = path.join(dir, ...relative.split("/"));
    const data = await readFile(full);
    hash.update(relative).update("\0").update(data).update("\n");
    const info = await stat(full);
    if (info.mtimeMs > latest) latest = info.mtimeMs;
  }
  return { commit: hash.digest("hex").slice(0, 12), files, updatedAt: latest ? new Date(latest).toISOString() : null };
}

function formatRevisionId(timestampMs: number): string {
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `r-${stamp}-${randomUUID().slice(0, 4)}`;
}

/** Lists auto-captured per-round revision snapshots under `<designDir>/revisions/`, oldest first. */
export async function listRevisionSnapshots(dir: string): Promise<DesignRevisionSnapshot[]> {
  const root = path.join(path.resolve(dir), REVISIONS_DIR);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const snapshots: DesignRevisionSnapshot[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || !revisionIdSchema.safeParse(entry.name).success) continue;
    const metaPath = path.join(root, entry.name, REVISION_META_FILE);
    const raw = await readFile(metaPath, "utf8").catch(() => null);
    if (!raw) continue;
    try {
      const parsed = designRevisionSnapshotSchema.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.id === entry.name) snapshots.push(parsed.data);
    } catch {
      // Ignore malformed revision metadata instead of failing design load.
    }
  }
  snapshots.sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) || a.id.localeCompare(b.id));
  return snapshots;
}

/** Resolves `<designDir>/revisions/<revisionId>` strictly inside the revisions folder, rejecting symlinks, or null if absent/invalid. */
export async function resolveRevisionSnapshotDir(dir: string, revisionId: string): Promise<string | null> {
  if (!revisionIdSchema.safeParse(revisionId).success) return null;
  return resolveSafeSubdir(dir, REVISIONS_DIR, revisionId);
}

export interface CaptureRevisionInput {
  trigger?: "resolve" | "review" | "manual";
  commentNumbers?: readonly number[];
  summary?: string;
  now?: number;
  maxKeep?: number;
}

/**
 * Captures a lightweight read-only snapshot of a design's working tree into `<designDir>/revisions/<id>/`.
 * Deduplicates consecutive review snapshots with identical page content, merges multi-call resolves within
 * the same 3-minute round window, and prunes oldest snapshots beyond `maxKeep`.
 */
export async function captureRevisionSnapshot(dir: string, input: CaptureRevisionInput = {}, env?: NodeJS.ProcessEnv): Promise<DesignRevisionSnapshot | null> {
  const resolved = path.resolve(dir);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) return null;
  return withPathLock(externalLockFile(resolved, "revisions", env), async () => {
    const fingerprint = await fingerprintDesignDir(resolved, { excludeTopLevel: REVISION_CONTENT_IGNORE });
    if (fingerprint.files.length === 0) return null;

    const trigger = input.trigger ?? "resolve";
    const nowMs = input.now ?? Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const commentNumbers = [...new Set((input.commentNumbers ?? []).filter((n) => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b);
    const summary = input.summary?.trim() ? input.summary.trim().slice(0, 500) : undefined;
    const maxKeep = Math.max(1, Math.min(100, Math.trunc(input.maxKeep ?? DEFAULT_MAX_REVISIONS)));

    const existing = await listRevisionSnapshots(resolved);
    const latest = existing.at(-1);
    const revisionsRoot = path.join(resolved, REVISIONS_DIR);

    if (latest && latest.commit === fingerprint.commit) {
      if (trigger === "review") return latest;
      const latestAt = Date.parse(latest.createdAt) || 0;
      if (trigger === "resolve" && Math.abs(nowMs - latestAt) <= REVISION_MERGE_WINDOW_MS) {
        const mergedNumbers = [...new Set([...latest.commentNumbers, ...commentNumbers])].sort((a, b) => a - b);
        const mergedSummary = [latest.summary, summary].filter(Boolean).join("; ").slice(0, 500) || undefined;
        const updated: DesignRevisionSnapshot = designRevisionSnapshotSchema.parse({
          ...latest,
          commentNumbers: mergedNumbers,
          ...(mergedSummary ? { summary: mergedSummary } : {}),
        });
        await atomicWriteJson(path.join(revisionsRoot, latest.id, REVISION_META_FILE), updated);
        return updated;
      }
    }

    const id = formatRevisionId(nowMs);
    const record: DesignRevisionSnapshot = designRevisionSnapshotSchema.parse({
      id,
      createdAt,
      commit: fingerprint.commit,
      trigger,
      commentNumbers,
      ...(summary ? { summary } : {}),
    });
    const target = path.join(revisionsRoot, id);
    await mkdir(revisionsRoot, { recursive: true });
    const staging = path.join(revisionsRoot, `.tmp-${id}-${randomUUID().slice(0, 6)}`);
    try {
      await copyDesignTree(resolved, staging);
      await writeFile(path.join(staging, REVISION_META_FILE), `${JSON.stringify(record, null, 2)}\n`, "utf8");
      await rename(staging, target);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    // Prune oldest snapshots above retention budget.
    const nextList = [...existing, record];
    if (nextList.length > maxKeep) {
      const obsolete = nextList.slice(0, nextList.length - maxKeep);
      for (const old of obsolete) {
        await rm(path.join(revisionsRoot, old.id), { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return record;
  });
}

export interface SnapshotDesignInput {
  /** Library folder for the note/design group, e.g. note-<itemId> or the design slug. */
  key: string;
  /** Design folder name inside the key. */
  slug: string;
  /** Live design folder holding design.json and its pages. */
  sourceDir: string;
  title?: string;
  /** Baseline version to store under `<designDir>/baselines/<version>/`; omitted when importing an external source. */
  version?: string;
}

export interface SnapshotDesignResult {
  key: string;
  slug: string;
  /** Path relative to the library root: `<key>/<slug>`. */
  dir: string;
  commit: string;
  previous: string | null;
  createdAt: string;
  snapshotCreated: true;
  files: string[];
  skipped: string[];
}

/** Fingerprint of the newest baseline folder, to report `previous` on a new baseline. */
async function previousBaselineCommit(absolute: string): Promise<string | null> {
  const baselinesRoot = path.join(absolute, BASELINES_DIR);
  const entries = await readdir(baselinesRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."));
  if (!dirs.length) return null;
  const limit = pLimit(12);
  const withTimes = await Promise.all(dirs.map(entry => limit(async () => ({
    name: entry.name,
    at: (await stat(path.join(baselinesRoot, entry.name)).catch(() => null))?.mtimeMs ?? 0,
  }))));
  withTimes.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
  const latest = withTimes.at(-1)!;
  return (await fingerprintDesignDir(path.join(baselinesRoot, latest.name))).commit;
}

const PRESERVED_HISTORY_DIRS = [VERSIONS_DIR, BASELINES_DIR, REVISIONS_DIR] as const;

async function realpathOrResolve(target: string): Promise<string> {
  const resolved = path.resolve(target);
  try {
    return await realpath(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return resolved;
    throw error;
  }
}

/**
 * Unlocked snapshot implementation; callers hold `withLibraryLock(root, ...)`.
 * When `sourceDir` resolves to the live library folder (including via symlinks), snapshots its working tree
 * into `baselines/<version>/`. When `sourceDir` is an external source (import/export), replaces working files
 * atomically into `<root>/<key>/<slug>/` while preserving any existing `versions/`, `baselines/`, and `revisions/`.
 */
export async function snapshotDesignInRoot(
  root: string,
  input: SnapshotDesignInput,
  now: () => Date,
): Promise<SnapshotDesignResult> {
  const { key, slug, dir, absolute } = resolveTargetDesignDir(root, input.key, input.slug);
  const source = path.resolve(input.sourceDir);
  const info = await stat(source).catch(() => null);
  if (!info?.isDirectory()) throw new Error(t("serverDesign.dirMissing", { dir: input.sourceDir }));
  const createdAt = now().toISOString();

  const [realSource, realAbsolute] = await Promise.all([
    realpathOrResolve(source),
    realpathOrResolve(absolute),
  ]);

  if (realSource === realAbsolute) {
    const previous = await previousBaselineCommit(absolute);
    let files: string[] = [];
    let skipped: string[] = [];
    if (input.version !== undefined) {
      const version = assertSafeSegment(input.version, t("serverDesign.segmentBaselineVersion"));
      const baselinesRoot = path.join(absolute, BASELINES_DIR);
      const target = path.join(baselinesRoot, version);
      await mkdir(baselinesRoot, { recursive: true });
      const staging = path.join(baselinesRoot, `.tmp-${version}-${randomUUID().slice(0, 8)}`);
      try {
        const copied = await copyDesignTree(absolute, staging);
        files = copied.files;
        skipped = copied.skipped;
        await rm(target, { recursive: true, force: true });
        await rename(staging, target);
      } catch (error) {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    } else {
      files = await workingFiles(absolute);
    }
    const fingerprint = await fingerprintDesignDir(absolute);
    fingerprintCache.set(absolute, { commit: fingerprint.commit, updatedAt: fingerprint.updatedAt });
    return {
      key, slug, dir, commit: fingerprint.commit, previous,
      createdAt, snapshotCreated: true, files, skipped,
    };
  }

  await mkdir(path.dirname(absolute), { recursive: true });
  const existingLstat = await lstat(absolute).catch(() => null);
  const existingIsRealDir = Boolean(existingLstat && !existingLstat.isSymbolicLink() && existingLstat.isDirectory());
  const previous = existingIsRealDir ? (await fingerprintDesignDir(absolute)).commit : null;
  const temp = path.join(path.dirname(absolute), `.tmp-${slug}-${randomUUID().slice(0, 8)}`);
  const backup = path.join(path.dirname(absolute), `.old-${slug}-${randomUUID().slice(0, 8)}`);
  let copied: CopyDesignResult;
  let movedExistingToBackup = false;
  const movedHistoryDirs: string[] = [];
  try {
    copied = await copyDesignTree(source, temp);
    if (existingIsRealDir) {
      await rename(absolute, backup);
      movedExistingToBackup = true;
      for (const historyDir of PRESERVED_HISTORY_DIRS) {
        const srcHist = path.join(backup, historyDir);
        const histInfo = await lstat(srcHist).catch(() => null);
        if (histInfo && !histInfo.isSymbolicLink() && histInfo.isDirectory()) {
          await rename(srcHist, path.join(temp, historyDir));
          movedHistoryDirs.push(historyDir);
        }
      }
    } else if (existingLstat) {
      await rm(absolute, { recursive: true, force: true });
    }
    await rename(temp, absolute);
    if (movedExistingToBackup) {
      await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (error) {
    if (movedExistingToBackup) {
      for (const historyDir of movedHistoryDirs) {
        await rename(path.join(temp, historyDir), path.join(backup, historyDir)).catch(() => undefined);
      }
      await rename(backup, absolute).catch(() => undefined);
    }
    await rm(temp, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const fingerprint = await fingerprintDesignDir(absolute);
  fingerprintCache.set(absolute, { commit: fingerprint.commit, updatedAt: fingerprint.updatedAt });
  return {
    key, slug, dir, commit: fingerprint.commit, previous,
    createdAt, snapshotCreated: true, files: copied.files, skipped: copied.skipped,
  };
}

export interface RestoreDesignSnapshotInput {
  key: string;
  slug: string;
  /** Baseline version folder name under `<designDir>/baselines/`. */
  version: string;
  targetDir: string;
}

const PRESERVED_ON_RESTORE = new Set([BASELINES_DIR, REVISIONS_DIR, VERSIONS_DIR, "workflow.json", "comments.json", "reports.json", "reports"]);

/**
 * Replaces a live design folder's working files with `<baselines/<version>/`, keeping the live
 * `baselines/`, `revisions/` (including `.revision.json`), `workflow.json`, `comments.json`, `reports.json` and `reports/` untouched.
 */
export async function restoreDesignSnapshot(
  input: RestoreDesignSnapshotInput,
  options: { root?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ files: string[] }> {
  const key = assertSafeSegment(input.key, t("serverDesign.segmentLibraryKey"));
  const slug = assertSafeSegment(input.slug, t("serverDesign.segmentDesignSlug"));
  const version = assertSafeSegment(input.version, t("serverDesign.segmentBaselineVersion"));
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  if (!/^v\d+\.\d+$/.test(version)) {
    throw new Error(t("serverDesign.invalidSegment", { label: t("serverDesign.segmentBaselineVersion"), value: input.version }));
  }
  const designDirPath = path.join(root, key, slug);
  if (!isInside(root, designDirPath)) throw new Error(t("serverDesign.pathOutOfBounds", { path: `${key}/${slug}/${version}` }));
  return withLibraryLock(root, async (owned) => {
    const [realRoot, designLinfo, realDesignDir] = await Promise.all([
      realpath(root).catch(() => null),
      lstat(designDirPath).catch(() => null),
      realpath(designDirPath).catch(() => null),
    ]);
    if (!realRoot || !designLinfo || designLinfo.isSymbolicLink() || !designLinfo.isDirectory() || !realDesignDir || !isInside(realRoot, realDesignDir)) {
      throw new Error(t("serverDesign.baselineNotFound", { version, design: `${key}/${slug}` }));
    }
    const source = await resolveSafeSubdir(designDirPath, BASELINES_DIR, version);
    if (!source) throw new Error(t("serverDesign.baselineNotFound", { version, design: `${key}/${slug}` }));
    const entries = await workingFiles(source);
    if (!entries.length) throw new Error(t("serverDesign.baselineEmpty", { version, design: `${key}/${slug}` }));
    for (const entry of entries) {
      if (!isSafeRelative(entry)) throw new Error(t("serverDesign.unsafeSnapshotFile", { file: entry }));
    }
    const targetDir = path.resolve(input.targetDir);
    const staging = `${targetDir}.restore-${randomUUID().slice(0, 8)}`;
    try {
      await mkdir(staging, { recursive: true });
      for (const entry of entries) {
        if (PRESERVED_ON_RESTORE.has(entry.split("/")[0]!)) continue;
        const target = path.join(staging, ...entry.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(path.join(source, ...entry.split("/")), target);
      }
      for (const preserved of PRESERVED_ON_RESTORE) {
        const current = path.join(targetDir, preserved);
        if (!(await exists(current))) continue;
        const into = path.join(staging, preserved);
        await mkdir(path.dirname(into), { recursive: true });
        await copyFileOrTree(current, into, { includeDotfiles: true, includeInternalDirs: true });
      }
      await owned();
      const backup = `${targetDir}.old-${randomUUID().slice(0, 8)}`;
      const hasTarget = await exists(targetDir);
      if (hasTarget) await rename(targetDir, backup);
      try {
        await rename(staging, targetDir);
      } catch (error) {
        if (hasTarget) await rename(backup, targetDir).catch(() => undefined);
        throw error;
      }
      if (hasTarget) await rm(backup, { recursive: true, force: true }).catch(() => undefined);
      fingerprintCache.delete(targetDir);
      return { files: entries };
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  });
}
