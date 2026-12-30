import type { BigIntStats } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import { REVISIONS_DIR, VERSIONS_DIR } from "../../shared/canvas/design";
import { t } from "../../shared/text";
import { statKey } from "../atomic-io";
import { withPathLock } from "../path-lock";
import { pluginDataRoot } from "../store";

export const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const BASELINES_DIR = "baselines";
export const REVISION_META_FILE = ".revision.json";
export const REVISION_CONTENT_IGNORE = new Set(["comments.json", "workflow.json", "reports.json"]);
export const DEFAULT_MAX_REVISIONS = 20;
export const REVISION_MERGE_WINDOW_MS = 3 * 60 * 1000;
export const TRASH_DIR = ".trash";

/** Reports keep their reserved key folder inside the same library root: designs/reports/<slug>/ */
export const REPORT_LIBRARY_KEY = "reports";

const ALWAYS_SKIP_DOT_ENTRIES = new Set([".git", ".DS_Store"]);

interface CachedJsonFile {
  key: string;
  value: unknown;
  mtimeMs: number;
  mtimeNs: bigint;
}

/** Bounded LRU cache for parsed metadata JSON keyed by path and stat identity; never grows unbounded. */
const jsonCache = new LRUCache<string, CachedJsonFile>({ max: 4000 });

/** Bounded LRU cache for first-level key directory names under a designs root, validated by root stat identity + nlink. */
const rootKeysCache = new LRUCache<string, { key: string; keys: Set<string> }>({ max: 64 });

export function clearJsonCache(file: string): void {
  jsonCache.delete(path.resolve(file));
}

/**
 * Returns the cached set of first-level key directory names under `root`, invalidated automatically
 * whenever the directory's inode/size/mtimeNs/ctimeNs/nlink changes.
 */
export async function listCachedDesignRootKeysForRoot(root: string): Promise<ReadonlySet<string>> {
  const resolved = path.resolve(root);
  let info: BigIntStats;
  try {
    info = await stat(resolved, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") rootKeysCache.delete(resolved);
    return new Set<string>();
  }
  if (!info.isDirectory()) {
    rootKeysCache.delete(resolved);
    return new Set<string>();
  }
  const key = `${statKey(info)}:${info.nlink}`;
  const cached = rootKeysCache.get(resolved);
  if (cached?.key === key) return cached.keys;
  const entries = await readdir(resolved, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const keys = new Set<string>();
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith(".")) keys.add(entry.name);
  }
  rootKeysCache.set(resolved, { key, keys });
  return keys;
}

/** Cached first-level key directory names under the default `designs/` library root for `env`. */
export function listCachedDesignRootKeys(
  env: Record<string, string | undefined> = process.env,
): Promise<ReadonlySet<string>> {
  return listCachedDesignRootKeysForRoot(designLibraryRoot(env));
}

export async function readJsonCached(file: string): Promise<{ value: unknown; mtimeMs: number; mtimeNs: bigint } | null> {
  const resolved = path.resolve(file);
  let info: BigIntStats;
  try {
    info = await stat(resolved, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") jsonCache.delete(resolved);
    return null;
  }
  if (!info.isFile()) { jsonCache.delete(resolved); return null; }
  const key = statKey(info);
  const cached = jsonCache.get(resolved);
  if (cached?.key === key) return { value: cached.value, mtimeMs: cached.mtimeMs, mtimeNs: cached.mtimeNs };
  let value: unknown = null;
  try {
    value = JSON.parse(await readFile(resolved, "utf8"));
  } catch {
    value = null;
  }
  const mtimeMs = Number(info.mtimeMs);
  const mtimeNs = info.mtimeNs;
  jsonCache.set(resolved, { key, value, mtimeMs, mtimeNs });
  return { value, mtimeMs, mtimeNs };
}

/** Bounded LRU cache for latest full content fingerprints used by snapshot/approve work. */
export const fingerprintCache = new LRUCache<string, { commit: string; updatedAt: string | null }>({ max: 200 });

export interface DesignLibraryEntry {
  key: string;
  slug: string;
  title: string;
  /** Path relative to the library root: `<key>/<slug>`. */
  dir: string;
  lastCommit: string | null;
  lastCommitAt: string | null;
  updatedAt: string | null;
}

export interface DesignLibraryFunctionsOptions {
  /** Designs root; defaults to `$PASEO_HOME/plugin-data/paseo-project-notes/designs`. */
  root?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

export interface LibraryOptions {
  now?: () => Date;
}

export function sortEntries(entries: Array<{ entry: DesignLibraryEntry; updatedNs: bigint }>): DesignLibraryEntry[] {
  return entries
    .sort((a, b) => (a.updatedNs < b.updatedNs ? 1 : a.updatedNs > b.updatedNs ? -1 : 0) || a.entry.dir.localeCompare(b.entry.dir))
    .map(item => item.entry);
}

export function designLibraryRoot(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "designs");
}

export function assertSafeSegment(value: string, label: string): string {
  if (!SEGMENT.test(value) || value === "." || value === "..") {
    throw new Error(t("serverDesign.invalidSegment", { label, value }));
  }
  return value;
}

export function isSafeRelative(file: string): boolean {
  if (!file || file.startsWith("/") || file.includes("\\")) return false;
  const parts = file.split("/");
  return parts.every(part => part && part !== "." && part !== "..");
}

export function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; } catch { return false; }
}

export function withLibraryLock<T>(root: string, work: (owned: () => Promise<void>) => Promise<T>): Promise<T> {
  return withPathLock(path.join(path.resolve(root), ".library.lock"), work);
}

export function resolveTargetDesignDir(root: string, key: string, slug: string): { key: string; slug: string; dir: string; absolute: string } {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const absolute = path.resolve(root, key, slug);
  if (!isInside(root, absolute)) throw new Error(t("serverDesign.pathOutOfBounds", { path: `${key}/${slug}` }));
  return { key, slug, dir: `${key}/${slug}`, absolute };
}

export interface CopyDesignOptions {
  /** Files over this size are skipped and reported in `skipped`; omitted means no per-file cap. */
  maxFileBytes?: number;
  /** Total bytes copied before remaining files are skipped. */
  maxTotalBytes?: number;
  /** Top-level entry names left out (baselines are never part of working content). */
  exclude?: readonly string[];
  /** Include dotfiles (e.g. `.revision.json`); `.git`, `.DS_Store`, and symlinks are still skipped. */
  includeDotfiles?: boolean;
  /** Include top-level `baselines/`, `revisions/`, `versions/` directories (used when preserving snapshot trees during restore). */
  includeInternalDirs?: boolean;
}

export interface CopyDesignResult {
  files: string[];
  skipped: string[];
  bytes: number;
}

/**
 * Copies a design folder's regular files (design.json, HTML pages, references, CSS) to `target`.
 * Hidden files/folders (unless `includeDotfiles: true`), `.git`, `.DS_Store`, `baselines/` and symlinks are never copied.
 */
export async function copyDesignTree(sourceDir: string, targetDir: string, options: CopyDesignOptions = {}): Promise<CopyDesignResult> {
  const source = path.resolve(sourceDir);
  const target = path.resolve(targetDir);
  const result: CopyDesignResult = { files: [], skipped: [], bytes: 0 };
  const maxFileBytes = options.maxFileBytes ?? Number.POSITIVE_INFINITY;
  const maxTotalBytes = options.maxTotalBytes ?? Number.POSITIVE_INFINITY;
  const exclude = new Set(options.exclude ?? []);
  const includeDotfiles = options.includeDotfiles === true;
  const includeInternalDirs = options.includeInternalDirs === true;
  await mkdir(target, { recursive: true });
  const walk = async (currentSource: string, currentTarget: string, prefix: string): Promise<void> => {
    const entries = await readdir(currentSource, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ALWAYS_SKIP_DOT_ENTRIES.has(entry.name)) continue;
      if (!includeDotfiles && entry.name.startsWith(".")) continue;
      if (
        prefix === ""
        && (exclude.has(entry.name)
          || (!includeInternalDirs && (entry.name === BASELINES_DIR || entry.name === REVISIONS_DIR || entry.name === VERSIONS_DIR)))
      ) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const from = path.join(currentSource, entry.name);
      const to = path.join(currentTarget, entry.name);
      if (entry.isSymbolicLink()) { result.skipped.push(relative); continue; }
      if (entry.isDirectory()) { await mkdir(to, { recursive: true }); await walk(from, to, relative); continue; }
      if (!entry.isFile()) { result.skipped.push(relative); continue; }
      const info = await stat(from);
      if (info.size > maxFileBytes || result.bytes + info.size > maxTotalBytes) { result.skipped.push(relative); continue; }
      await copyFile(from, to);
      result.files.push(relative);
      result.bytes += info.size;
    }
  };
  await walk(source, target, "");
  return result;
}

export async function copyFileOrTree(source: string, target: string, options: CopyDesignOptions = {}): Promise<void> {
  const info = await lstat(source);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await copyDesignTree(source, target, options);
    return;
  }
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
}

/** Regular working files of a design folder, relative and sorted; baselines, hidden entries and symlinks skipped. */
export async function workingFiles(dir: string, prefix = "", out: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (prefix === "" && (entry.name === BASELINES_DIR || entry.name === REVISIONS_DIR || entry.name === VERSIONS_DIR)) continue;
    if (entry.isSymbolicLink()) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { await workingFiles(full, relative, out); continue; }
    if (entry.isFile()) out.push(relative);
  }
  return out;
}

/**
 * Safely resolves `<designDir>/<subDirName>/<segment>`, rejecting any symlink at either
 * `<subDirName>` or `<segment>` and verifying `realpath(targetDir)` stays strictly inside `realpath(designDir)`.
 */
export async function resolveSafeSubdir(
  designDir: string,
  subDirName: string,
  segment: string,
): Promise<string | null> {
  if (
    !subDirName
    || subDirName === "."
    || subDirName === ".."
    || subDirName.includes("/")
    || subDirName.includes("\\")
    || subDirName.includes("\0")
  ) return null;
  if (
    !segment
    || segment === "."
    || segment === ".."
    || segment.includes("/")
    || segment.includes("\\")
    || segment.includes("\0")
  ) return null;

  const resolvedDesignDir = path.resolve(designDir);
  const realDesignDir = await realpath(resolvedDesignDir).catch(() => null);
  if (!realDesignDir) return null;

  const parentDir = path.resolve(resolvedDesignDir, subDirName);
  if (!isInside(resolvedDesignDir, parentDir) || parentDir === resolvedDesignDir) return null;
  const parentLinfo = await lstat(parentDir).catch(() => null);
  if (!parentLinfo || parentLinfo.isSymbolicLink() || !parentLinfo.isDirectory()) return null;
  const realParent = await realpath(parentDir).catch(() => null);
  if (!realParent || !isInside(realDesignDir, realParent) || realParent === realDesignDir) return null;

  const candidate = path.resolve(parentDir, segment);
  if (!isInside(parentDir, candidate) || candidate === parentDir) return null;
  const candLinfo = await lstat(candidate).catch(() => null);
  if (!candLinfo || candLinfo.isSymbolicLink() || !candLinfo.isDirectory()) return null;
  const realTarget = await realpath(candidate).catch(() => null);
  if (
    !realTarget
    || !isInside(realParent, realTarget)
    || !isInside(realDesignDir, realTarget)
    || realTarget === realParent
  ) return null;
  return realTarget;
}
