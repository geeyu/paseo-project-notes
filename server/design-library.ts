import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { BigIntStats, Stats } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import {
  commentsFileSchema,
  type DesignRevisionSnapshot,
  designRevisionSnapshotSchema,
  type DesignWorkflowFile,
  defaultWorkflow,
  designWorkflowFileSchema,
  manifestSchema,
  REVISIONS_DIR,
  revisionIdSchema,
  reportsFileSchema,
  type AttachedReportMeta,
} from "../shared/canvas/design";
import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { atomicWriteJson, statKey } from "./atomic-io";
import { externalLockFile, withPathLock } from "./path-lock";
import { pluginDataRoot } from "./store";

/**
 * The design library: every design lives in one flat library under
 * `plugin-data/paseo-project-notes/designs/<key>/<slug>/`.
 * Baselines are plain file snapshots in `<designDir>/baselines/<version>/`; no git repository or external mount is involved.
 * Archiving a note or space never touches it; cleanDesign() is the only deletion path.
 */

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BASELINES_DIR = "baselines";
const REVISION_META_FILE = ".revision.json";
const REVISION_CONTENT_IGNORE = new Set(["comments.json", "workflow.json", "reports.json"]);
const DEFAULT_MAX_REVISIONS = 20;
const REVISION_MERGE_WINDOW_MS = 3 * 60 * 1000;
const TRASH_DIR = ".trash";

interface CachedJsonFile {
  key: string;
  value: unknown;
  mtimeMs: number;
  mtimeNs: bigint;
}

/** Bounded LRU cache for parsed metadata JSON keyed by path and stat identity; never grows unbounded. */
const jsonCache = new LRUCache<string, CachedJsonFile>({ max: 500 });

function clearJsonCache(file: string): void {
  jsonCache.delete(path.resolve(file));
}

async function readJsonCached(file: string): Promise<{ value: unknown; mtimeMs: number; mtimeNs: bigint } | null> {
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
const fingerprintCache = new LRUCache<string, { commit: string; updatedAt: string | null }>({ max: 200 });

function sortEntries(entries: Array<{ entry: DesignLibraryEntry; updatedNs: bigint }>): DesignLibraryEntry[] {
  return entries
    .sort((a, b) => (a.updatedNs < b.updatedNs ? 1 : a.updatedNs > b.updatedNs ? -1 : 0) || a.entry.dir.localeCompare(b.entry.dir))
    .map(item => item.entry);
}

export function designLibraryRoot(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "designs");
}

export interface DesignArtboardMeta {
  id: string;
  title: string;
  file: string;
  width?: number;
  height?: number;
  group?: string;
  stageId?: string;
}

function isSafeRelative(file: string): boolean {
  if (!file || file.startsWith("/") || file.includes("\\")) return false;
  const parts = file.split("/");
  return parts.every(part => part && part !== "." && part !== "..");
}

function parseManifestArtboards(raw: unknown): { title: string; description?: string; kind?: "report"; artboards: DesignArtboardMeta[] } | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const title = typeof record.title === "string" && record.title.trim() ? record.title : "";
  const description = typeof record.description === "string" && record.description.trim() ? record.description : undefined;
  const list = Array.isArray(record.artboards) ? record.artboards : [];
  const artboards: DesignArtboardMeta[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || typeof entry.file !== "string") continue;
    if (!SEGMENT.test(entry.id) || !isSafeRelative(entry.file)) continue;
    artboards.push({
      id: entry.id,
      title: typeof entry.title === "string" && entry.title.trim() ? entry.title : entry.id,
      file: entry.file,
      ...(typeof entry.width === "number" ? { width: Math.trunc(entry.width) } : {}),
      ...(typeof entry.height === "number" ? { height: Math.trunc(entry.height) } : {}),
      ...(typeof entry.group === "string" && entry.group.trim() ? { group: entry.group.trim().slice(0, 200) } : {}),
      ...(typeof entry.stageId === "string" && entry.stageId.trim() ? { stageId: entry.stageId.trim().slice(0, 128) } : {}),
    });
  }
  return { title, ...(description ? { description } : {}), ...(record.kind === "report" ? { kind: "report" as const } : {}), artboards };
}

/** Reads design.json without throwing; missing or malformed manifests return null. */
export async function readDesignFolderManifest(dir: string): Promise<{ title: string; description?: string; kind?: "report"; artboards: DesignArtboardMeta[] } | null> {
  const cached = await readJsonCached(path.join(dir, "design.json"));
  return cached ? parseManifestArtboards(cached.value) : null;
}

/** Reports keep their reserved key folder inside the same library root: designs/reports/<slug>/ */
export const REPORT_LIBRARY_KEY = "reports";

/** Resolves a design folder by key + slug inside the single flat library. */
export async function resolveDesignFolder(key: string, slug: string, env: Record<string, string | undefined> = process.env): Promise<{ dir: string; live: boolean; kind?: "report" } | null> {
  const safeKey = assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  const safeSlug = assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const dir = path.join(designLibraryRoot(env), safeKey, safeSlug);
  if (!(await stat(dir).catch(() => null))?.isDirectory()) return null;
  const manifest = await readDesignFolderManifest(dir);
  return { dir, live: true, ...(safeKey === REPORT_LIBRARY_KEY || manifest?.kind === "report" ? { kind: "report" } : {}) };
}

export function assertSafeSegment(value: string, label: string): string {
  if (!SEGMENT.test(value) || value === "." || value === "..") {
    throw new Error(t("serverDesign.invalidSegment", { label, value }));
  }
  return value;
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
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
}

const ALWAYS_SKIP_DOT_ENTRIES = new Set([".git", ".DS_Store"]);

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
  await mkdir(target, { recursive: true });
  const walk = async (currentSource: string, currentTarget: string, prefix: string): Promise<void> => {
    const entries = await readdir(currentSource, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (ALWAYS_SKIP_DOT_ENTRIES.has(entry.name)) continue;
      if (!includeDotfiles && entry.name.startsWith(".")) continue;
      if (prefix === "" && (entry.name === BASELINES_DIR || entry.name === REVISIONS_DIR || exclude.has(entry.name))) continue;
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

/** Regular working files of a design folder, relative and sorted; baselines, hidden entries and symlinks skipped. */
async function workingFiles(dir: string, prefix = "", out: string[] = []): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (prefix === "" && (entry.name === BASELINES_DIR || entry.name === REVISIONS_DIR)) continue;
    if (entry.isSymbolicLink()) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { await workingFiles(full, relative, out); continue; }
    if (entry.isFile()) out.push(relative);
  }
  return out;
}

export interface FingerprintResult {
  /** Stable 12-hex content fingerprint of the design's working files. */
  commit: string;
  files: string[];
  updatedAt: string | null;
}

/** Content fingerprint: same files and bytes → same 12-hex commit, independent of paths and mtimes. */
export async function fingerprintDesignDir(
  dir: string,
  options: { excludeTopLevel?: ReadonlySet<string> } = {},
): Promise<FingerprintResult> {
  const excluded = options.excludeTopLevel;
  const files = (await workingFiles(dir)).filter(relative => !excluded?.has(relative.split("/")[0]!));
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

/** Resolves `<designDir>/revisions/<revisionId>` strictly inside the revisions folder, or null if absent/invalid. */
export async function resolveRevisionSnapshotDir(dir: string, revisionId: string): Promise<string | null> {
  if (!revisionIdSchema.safeParse(revisionId).success) return null;
  const revisionsRoot = path.resolve(dir, REVISIONS_DIR);
  const target = path.resolve(revisionsRoot, revisionId);
  if (!isInside(revisionsRoot, target) || target === revisionsRoot) return null;
  const info = await stat(target).catch(() => null);
  return info?.isDirectory() ? target : null;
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

export interface CleanDesignResult {
  removed: string[];
  commit: string | null;
}

interface LibraryOptions {
  now?: () => Date;
}

function withLibraryLock<T>(root: string, work: (owned: () => Promise<void>) => Promise<T>): Promise<T> {
  return withPathLock(path.join(path.resolve(root), ".library.lock"), work);
}

export class DesignLibrary {
  readonly root: string;
  private now: () => Date;

  constructor(root: string = designLibraryRoot(), options: LibraryOptions = {}) {
    this.root = path.resolve(root);
    this.now = options.now ?? (() => new Date());
  }

  setNow(now: () => Date): void {
    this.now = now;
  }

  /** Serializes library mutations in-process and across processes on the resolved library root. */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    return withLibraryLock(this.root, work);
  }

  private targetDir(key: string, slug: string): { key: string; slug: string; dir: string; absolute: string } {
    assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
    assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
    const absolute = path.resolve(this.root, key, slug);
    if (!isInside(this.root, absolute)) throw new Error(t("serverDesign.pathOutOfBounds", { path: `${key}/${slug}` }));
    return { key, slug, dir: `${key}/${slug}`, absolute };
  }

  /** Fingerprint of the newest baseline folder, to report `previous` on a new baseline. */
  private async previousBaselineCommit(absolute: string): Promise<string | null> {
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

  /**
   * When `sourceDir` is the live library folder, snapshots its working tree into `baselines/<version>/`.
   * When `sourceDir` is an external source (import/export), copies it into `<root>/<key>/<slug>/`.
   * Both return a stable 12-hex content fingerprint as `commit`.
   */
  snapshotDesign(input: SnapshotDesignInput): Promise<SnapshotDesignResult> {
    return this.serialize(async () => {
      const { key, slug, dir, absolute } = this.targetDir(input.key, input.slug);
      const source = path.resolve(input.sourceDir);
      const info = await stat(source).catch(() => null);
      if (!info?.isDirectory()) throw new Error(t("serverDesign.dirMissing", { dir: input.sourceDir }));
      const createdAt = this.now().toISOString();

      if (source === absolute) {
        const previous = await this.previousBaselineCommit(absolute);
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
      const existed = await stat(absolute).catch(() => null);
      const previous = existed?.isDirectory() ? (await fingerprintDesignDir(absolute)).commit : null;
      const temp = path.join(path.dirname(absolute), `.tmp-${slug}-${randomUUID().slice(0, 8)}`);
      let copied: CopyDesignResult;
      try {
        copied = await copyDesignTree(source, temp);
        await rm(absolute, { recursive: true, force: true });
        await rename(temp, absolute);
      } catch (error) {
        await rm(temp, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      const fingerprint = await fingerprintDesignDir(absolute);
      fingerprintCache.set(absolute, { commit: fingerprint.commit, updatedAt: fingerprint.updatedAt });
      return {
        key, slug, dir, commit: fingerprint.commit, previous,
        createdAt, snapshotCreated: true, files: copied.files, skipped: copied.skipped,
      };
    });
  }

  /** One entry from metadata files only: design.json, workflow.json and reports.json. */
  private async entryFor(key: string, slug: string): Promise<{ entry: DesignLibraryEntry; updatedNs: bigint }> {
    const absolute = path.join(this.root, key, slug);
    const manifestFile = await readJsonCached(path.join(absolute, "design.json"));
    const manifest = manifestFile ? parseManifestArtboards(manifestFile.value) : null;
    const title = manifest?.title || slug;
    const workflowFile = await readJsonCached(path.join(absolute, "workflow.json"));
    let lastCommit: string | null = null;
    let baselineUpdatedAt: string | null = null;
    if (workflowFile) {
      const parsed = designWorkflowFileSchema.safeParse(workflowFile.value);
      if (parsed.success) {
        const baseline = parsed.data.baselines.find(candidate => candidate.version === parsed.data.activeBaseline) ?? parsed.data.baselines.at(-1);
        if (baseline) {
          lastCommit = baseline.commit;
          baselineUpdatedAt = baseline.approvedAt ?? null;
        }
      }
    }
    const reportsFile = await readJsonCached(path.join(absolute, "reports.json"));
    const cachedFingerprint = fingerprintCache.get(absolute);
    if (!lastCommit && cachedFingerprint) lastCommit = cachedFingerprint.commit;
    const timesNs = [manifestFile?.mtimeNs, workflowFile?.mtimeNs, reportsFile?.mtimeNs]
      .filter((value): value is bigint => typeof value === "bigint" && value > 0n);
    const updatedNs = timesNs.length ? timesNs.reduce((max, value) => (value > max ? value : max), 0n) : 0n;
    const updatedAt = updatedNs > 0n
      ? new Date(Number(updatedNs / 1_000_000n)).toISOString()
      : baselineUpdatedAt ?? cachedFingerprint?.updatedAt ?? null;
    return {
      updatedNs,
      entry: {
        key,
        slug,
        title,
        dir: `${key}/${slug}`,
        lastCommit: lastCommit || null,
        lastCommitAt: updatedAt,
        updatedAt,
      },
    };
  }

  /** Every design folder currently in the library, newest updated first. */
  async listDesigns(): Promise<DesignLibraryEntry[]> {
    const rootEntries = await readdir(this.root, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    const keyNames = rootEntries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
      .map(entry => entry.name);
    return this.listDesignsForKeys(keyNames);
  }

  /** Only the named key folders, used by status polling to avoid walking the whole library. */
  async listDesignsForKeys(keys: readonly string[]): Promise<DesignLibraryEntry[]> {
    const validKeys = [...new Set(keys)].filter(key => SEGMENT.test(key) && key !== "." && key !== "..");
    const keyLimit = pLimit(8);
    const entryLimit = pLimit(12);
    const nested = await Promise.all(validKeys.map(key => keyLimit(async () => {
      const keyPath = path.join(this.root, key);
      const slugEntries = await readdir(keyPath, { withFileTypes: true }).catch(() => []);
      const slugs = slugEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."));
      return Promise.all(slugs.map(slugEntry => entryLimit(() => this.entryFor(key, slugEntry.name))));
    })));
    return sortEntries(nested.flat());
  }

  /** Explicit deletion only: removes one design or a whole key group from the flat library. */
  cleanDesign(key: string, slug?: string): Promise<CleanDesignResult> {
    return this.serialize(async () => {
      assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
      const parts = [key];
      if (slug !== undefined) { assertSafeSegment(slug, t("serverDesign.segmentDesignSlug")); parts.push(slug); }
      const relative = parts.join("/");
      const absolute = path.resolve(this.root, ...parts);
      if (!isInside(this.root, absolute) || absolute === this.root) throw new Error(t("serverDesign.pathOutOfBounds", { path: relative }));
      const removed: string[] = [];
      const removeOne = async (pathRelative: string, pathAbsolute: string) => {
        if (await exists(pathAbsolute)) { await rm(pathAbsolute, { recursive: true, force: true }); removed.push(pathRelative); }
      };
      if (slug !== undefined) {
        const absolute = path.resolve(this.root, key, slug);
        fingerprintCache.delete(absolute);
        await removeOne(relative, absolute);
        await removeTrashMatching(this.root, key, slug, removed);
      } else {
        const keyPath = path.resolve(this.root, key);
        const slugs = await readdir(keyPath, { withFileTypes: true }).catch(error => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        });
        for (const entry of slugs) {
          if (entry.name === TRASH_DIR) continue;
          await removeOne(`${relative}/${entry.name}`, path.join(keyPath, entry.name));
          fingerprintCache.delete(path.join(keyPath, entry.name));
        }
        await removeTrashMatching(this.root, key, undefined, removed);
        await rm(keyPath, { recursive: true, force: true }).catch(() => undefined);
        if (removed.length) removed.push(relative);
      }
      return { removed, commit: null };
    });
  }

  /** Moves one design folder into `<root>/<key>/.trash/`, serialized with every other library write. */
  trashDesign(key: string, slug: string, now: number = Date.now()): Promise<{ trashedTo: string }> {
    return this.serialize(() => trashLibraryDesignAt(this.root, key, slug, now));
  }
}

async function removeTrashMatching(root: string, key: string, slug: string | undefined, removed: string[]): Promise<void> {
  const trash = path.join(root, key, TRASH_DIR);
  const entries = await readdir(trash, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (slug !== undefined && !(entry.name === slug || entry.name.startsWith(`${slug}-`))) continue;
    await rm(path.join(trash, entry.name), { recursive: true, force: true }).catch(() => undefined);
    removed.push(`${key}/${TRASH_DIR}/${entry.name}`);
  }
  await rm(trash, { recursive: false, force: true }).catch(() => undefined);
}

async function trashLibraryDesignAt(root: string, key: string, slug: string, nowMs: number): Promise<{ trashedTo: string }> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const rootAbsolute = path.resolve(root);
  const keyDir = path.join(rootAbsolute, key);
  const dir = path.join(keyDir, slug);
  if (!isInside(rootAbsolute, dir)) throw new Error(t("serverDesign.pathOutOfBounds", { path: `${key}/${slug}` }));
  let info: Stats;
  try {
    info = await lstat(dir);
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === "ENOENT" ? new Error(t("serverDesign.designNotFound", { design: `${key}/${slug}` })) : error;
  }
  if (!info.isDirectory() && !info.isSymbolicLink()) throw new Error(t("serverDesign.designNotFound", { design: `${key}/${slug}` }));
  const trash = path.join(keyDir, TRASH_DIR);
  await mkdir(trash, { recursive: true });
  const stamp = new Date(nowMs).toISOString().replace(/\.\d+Z$/, "Z").replace(/[:]/g, "-");
  let target = path.join(trash, `${slug}-${stamp}`);
  for (let n = 2; await exists(target); n += 1) target = path.join(trash, `${slug}-${stamp}-${n}`);
  await rename(dir, target);
  fingerprintCache.delete(dir);
  return { trashedTo: path.relative(keyDir, target) };
}

/** Moves a library design into the shared `.trash/` folder under its key. */
export function trashLibraryDesign(key: string, slug: string, now: number = Date.now(), options: DesignLibraryFunctionsOptions = {}): Promise<{ trashedTo: string }> {
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  return withLibraryLock(root, () => trashLibraryDesignAt(root, key, slug, now));
}

export interface TrashedDesignEntry {
  key: string;
  name: string;
  slug: string;
  dir: string;
}

/** Designs currently waiting in the library trash; an empty list when there is none. */
export async function listDesignTrash(key?: string, options: DesignLibraryFunctionsOptions = {}): Promise<TrashedDesignEntry[]> {
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  const keys = key !== undefined ? [assertSafeSegment(key, t("serverDesign.segmentLibraryKey"))] : (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => entry.name);
  const entries: TrashedDesignEntry[] = [];
  for (const keyName of keys) {
    const trash = path.join(root, keyName, TRASH_DIR);
    const items = await readdir(trash, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const slug = item.name.replace(/-\d{4}-\d{2}-\d{2}T.*$/, "") || item.name;
      entries.push({ key: keyName, name: item.name, slug, dir: `${keyName}/${TRASH_DIR}/${item.name}` });
    }
  }
  return entries;
}

/** Explicitly empties trashed copies (optionally one design slug) without touching live designs. */
export async function cleanDesignTrash(key: string, slug?: string, options: DesignLibraryFunctionsOptions = {}): Promise<{ removed: string[] }> {
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  const safeKey = assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  const safeSlug = slug !== undefined ? assertSafeSegment(slug, t("serverDesign.segmentDesignSlug")) : undefined;
  return withLibraryLock(root, async () => {
    const removed: string[] = [];
    await removeTrashMatching(root, safeKey, safeSlug, removed);
    return { removed };
  });
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; } catch { return false; }
}

export interface DesignLibraryFunctionsOptions {
  /** Designs root; defaults to `$PASEO_HOME/plugin-data/paseo-project-notes/designs`. */
  root?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

const libraries = new LRUCache<string, DesignLibrary>({ max: 32 });

function libraryFor(options: DesignLibraryFunctionsOptions = {}): DesignLibrary {
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  let library = libraries.get(root);
  if (!library) {
    library = new DesignLibrary(root, { now: options.now });
    libraries.set(root, library);
  } else if (options.now) {
    library.setNow(options.now);
  }
  return library;
}

/** Module-level convenience wrapper: snapshots one design (baseline or external import) into the library. */
export function snapshotDesign(input: SnapshotDesignInput, options: DesignLibraryFunctionsOptions = {}): Promise<SnapshotDesignResult> {
  return libraryFor(options).snapshotDesign(input);
}

/** Module-level convenience wrapper: lists designs in the default library. */
export function listDesigns(options: DesignLibraryFunctionsOptions = {}): Promise<DesignLibraryEntry[]> {
  return libraryFor(options).listDesigns();
}

/** Lists only the named key folders; status polling never scans the whole library. */
export function listDesignsForKeys(keys: readonly string[], options: DesignLibraryFunctionsOptions = {}): Promise<DesignLibraryEntry[]> {
  return libraryFor(options).listDesignsForKeys(keys);
}

/** Module-level convenience wrapper: explicitly removes one design or key group from the default library. */
export function cleanDesign(key: string, slug?: string, options: DesignLibraryFunctionsOptions = {}): Promise<CleanDesignResult> {
  return libraryFor(options).cleanDesign(key, slug);
}

export interface DesignStateSnapshot {
  workflow: DesignWorkflowFile;
  reports: AttachedReportMeta[];
  openComments: number;
}

/** Reads workflow.json, reports.json and open comment count from a design folder; missing files fall back. */
export async function readDesignState(dir: string): Promise<DesignStateSnapshot> {
  let workflow = defaultWorkflow();
  let reports: AttachedReportMeta[] = [];
  let openComments = 0;
  const workflowFile = await readJsonCached(path.join(dir, "workflow.json"));
  if (workflowFile) {
    const parsed = designWorkflowFileSchema.safeParse(workflowFile.value);
    if (parsed.success) workflow = parsed.data;
  }
  const reportsFile = await readJsonCached(path.join(dir, "reports.json"));
  if (reportsFile) {
    const parsed = reportsFileSchema.safeParse(reportsFile.value);
    if (parsed.success) reports = parsed.data.reports;
  }
  const commentsFile = await readJsonCached(path.join(dir, "comments.json"));
  if (commentsFile) {
    const parsed = commentsFileSchema.safeParse(commentsFile.value);
    if (parsed.success) openComments = parsed.data.comments.filter((comment) => comment.status !== "resolved").length;
  }
  return { workflow, reports, openComments };
}

/** A workflow stage is an implementation stage unless its id says design. */
export function isImplementationStage(workflowStage: string | null | undefined): boolean {
  if (!workflowStage) return true;
  return !/(?:^|[-_])(?:design|designer)(?:$|[-_])/i.test(workflowStage);
}

export interface LaunchRecordLike {
  stage?: string | null;
  archivedAt?: string | null;
  agentId?: string | null;
  bound?: boolean | null;
  workflowStage?: string | null;
}

/** A started, unarchived implementation launch owned by the plugin; manually bound workspaces are not development pages. */
export function isImplementationLaunch(record: LaunchRecordLike): boolean {
  return record.stage === "started" && record.archivedAt === null && Boolean(record.agentId) && record.bound !== true && isImplementationStage(record.workflowStage);
}

/** True when a confirmed baseline exists and an active implementation agent has not synced it. */
export function needsDevSyncFor(workflow: DesignWorkflowFile, activeImplementationAgentIds: readonly string[]): boolean {
  if (!workflow.activeBaseline || activeImplementationAgentIds.length === 0) return false;
  const baseline = workflow.baselines.find((candidate) => candidate.version === workflow.activeBaseline);
  if (!baseline) return false;
  return activeImplementationAgentIds.some((agentId) => !baseline.syncedAgentIds.includes(agentId));
}

export interface RestoreDesignSnapshotInput {
  key: string;
  slug: string;
  /** Baseline version folder name under `<designDir>/baselines/`. */
  version: string;
  targetDir: string;
}

const PRESERVED_ON_RESTORE = new Set([BASELINES_DIR, REVISIONS_DIR, "workflow.json", "comments.json", "reports.json", "reports"]);

/**
 * Replaces a live design folder's working files with `<baselines/<version>/`, keeping the live
 * `baselines/`, `revisions/` (including `.revision.json`), `workflow.json`, `comments.json`, `reports.json` and `reports/` untouched.
 */
export async function restoreDesignSnapshot(input: RestoreDesignSnapshotInput, options: { root?: string } = {}): Promise<{ files: string[] }> {
  const key = assertSafeSegment(input.key, t("serverDesign.segmentLibraryKey"));
  const slug = assertSafeSegment(input.slug, t("serverDesign.segmentDesignSlug"));
  const version = assertSafeSegment(input.version, t("serverDesign.segmentBaselineVersion"));
  const root = path.resolve(options.root ?? designLibraryRoot());
  if (!/^v\d+\.\d+$/.test(version)) {
    throw new Error(t("serverDesign.invalidSegment", { label: t("serverDesign.segmentBaselineVersion"), value: input.version }));
  }
  const source = path.join(root, key, slug, BASELINES_DIR, version);
  if (!isInside(root, source)) throw new Error(t("serverDesign.pathOutOfBounds", { path: `${key}/${slug}/${version}` }));
  return withLibraryLock(root, async (owned) => {
    const info = await stat(source).catch(() => null);
    if (!info?.isDirectory()) throw new Error(t("serverDesign.baselineNotFound", { version, design: `${key}/${slug}` }));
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
        await copyFileOrTree(current, into, { includeDotfiles: true });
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

async function copyFileOrTree(source: string, target: string, options: CopyDesignOptions = {}): Promise<void> {
  const info = await lstat(source);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await copyDesignTree(source, target, options);
    return;
  }
  await mkdir(path.dirname(target), { recursive: true });
  await copyFile(source, target);
}

/** Editable folder metadata (name + note) kept beside the libraries, so folders can be renamed and annotated. */
export interface DesignFolderMeta {
  title?: string;
  note?: string;
  updatedAt?: string;
}

export function designFoldersFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "design-folders.json");
}

export async function readDesignFolders(env: Record<string, string | undefined> = process.env): Promise<Record<string, DesignFolderMeta>> {
  try {
    const cached = await readJsonCached(designFoldersFile(env));
    const raw: unknown = cached?.value ?? null;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, DesignFolderMeta> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!SEGMENT.test(key) || !value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      out[key] = {
        ...(typeof record.title === "string" && record.title.trim() ? { title: record.title.trim().slice(0, 120) } : {}),
        ...(typeof record.note === "string" && record.note.trim() ? { note: record.note.trim().slice(0, 2000) } : {}),
        ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
      };
    }
    return out;
  } catch { return {}; }
}

export async function updateDesignFolder(folderKey: string, patch: { title?: string; note?: string }, env: Record<string, string | undefined> = process.env): Promise<DesignFolderMeta> {
  assertSafeSegment(folderKey, t("serverDesign.segmentFolderKey"));
  const file = designFoldersFile(env);
  return withPathLock(`${file}.lock`, async (owned) => {
    const all = await readDesignFolders(env);
    const previous = all[folderKey] ?? {};
    const next: DesignFolderMeta = {
      ...(patch.title !== undefined ? (patch.title.trim() ? { title: patch.title.trim().slice(0, 120) } : {}) : previous.title ? { title: previous.title } : {}),
      ...(patch.note !== undefined ? (patch.note.trim() ? { note: patch.note.trim().slice(0, 2000) } : {}) : previous.note ? { note: previous.note } : {}),
      updatedAt: new Date().toISOString(),
    };
    all[folderKey] = next;
    await atomicWriteJson(file, all, { beforeRename: owned });
    clearJsonCache(file);
    return next;
  });
}

/** Per-design ownership & manual archive metadata (project pool, task binding, archive override), keyed `${key}/${slug}`. */
export interface DesignMeta {
  poolId?: string | null;
  noteId?: string | null;
  archived?: boolean;
  dismissedNeedsYouAt?: string | null;
  updatedAt?: string;
}

export function designMetaFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(pluginDataRoot(env), "design-meta.json");
}

export async function readDesignMeta(env: Record<string, string | undefined> = process.env): Promise<Record<string, DesignMeta>> {
  try {
    const cached = await readJsonCached(designMetaFile(env));
    const raw: unknown = cached?.value ?? null;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, DesignMeta> = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      const parts = id.split("/");
      const valid = (parts.length === 1 && SEGMENT.test(parts[0]!)) || (parts.length === 2 && SEGMENT.test(parts[0]!) && SEGMENT.test(parts[1]!));
      if (!valid || !value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      const poolId = record.poolId === null ? null : typeof record.poolId === "string" && record.poolId.trim() ? record.poolId.trim().slice(0, 512) : undefined;
      const noteId = record.noteId === null ? null : typeof record.noteId === "string" && record.noteId.trim() ? record.noteId.trim().slice(0, 160) : undefined;
      const archived = typeof record.archived === "boolean" ? record.archived : undefined;
      const dismissedNeedsYouAt = typeof record.dismissedNeedsYouAt === "string" && record.dismissedNeedsYouAt.trim()
        ? record.dismissedNeedsYouAt.trim()
        : undefined;
      out[id] = {
        ...(poolId !== undefined ? { poolId } : {}),
        ...(noteId !== undefined ? { noteId } : {}),
        ...(archived !== undefined ? { archived } : {}),
        ...(dismissedNeedsYouAt !== undefined ? { dismissedNeedsYouAt } : {}),
        ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
      };
    }
    return out;
  } catch { return {}; }
}

function normalizeMetaValue(value: string | null | undefined, max: number): string | null | undefined {
  return value === undefined ? undefined : (value?.trim() ? value.trim().slice(0, max) : null);
}

async function writeDesignMetaAll(all: Record<string, DesignMeta>, env: Record<string, string | undefined>, beforeRename?: () => Promise<void>): Promise<void> {
  const file = designMetaFile(env);
  await atomicWriteJson(file, all, { beforeRename });
  clearJsonCache(file);
}

/** Merges a patch into one design's metadata; `null` explicitly unbinds the pool/task or clears manual archive override. */
export async function updateDesignMeta(
  key: string,
  slug: string,
  patch: { poolId?: string | null; noteId?: string | null; archived?: boolean | null; dismissedNeedsYouAt?: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<DesignMeta> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const file = designMetaFile(env);
  return withPathLock(`${file}.lock`, async (owned) => {
    const all = await readDesignMeta(env);
    const id = `${key}/${slug}`;
    const previous = all[id] ?? {};
    const poolId = normalizeMetaValue(patch.poolId, 512);
    const noteId = normalizeMetaValue(patch.noteId, 160);
    const next: DesignMeta = {
      ...previous,
      ...(poolId !== undefined ? { poolId } : {}),
      ...(noteId !== undefined ? { noteId } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (patch.archived === null) delete next.archived;
    else if (typeof patch.archived === "boolean") next.archived = patch.archived;
    if (patch.dismissedNeedsYouAt === null) delete next.dismissedNeedsYouAt;
    else if (typeof patch.dismissedNeedsYouAt === "string" && patch.dismissedNeedsYouAt.trim()) {
      next.dismissedNeedsYouAt = patch.dismissedNeedsYouAt.trim();
    }
    all[id] = next;
    await writeDesignMetaAll(all, env, owned);
    return next;
  });
}

/**
 * Manually sets a design's lifecycle state in `workflow.json` without triggering implementation,
 * agent launches, blocking decision checks, or baseline snapshot copies.
 */
export async function setLibraryDesignState(
  key: string,
  slug: string,
  state: DesignWorkflowFile["state"],
  env: Record<string, string | undefined> = process.env,
): Promise<{ state: DesignWorkflowFile["state"]; updatedAt: string }> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const dir = path.join(designLibraryRoot(env), key, slug);
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) throw new Error(t("serverDesign.designNotFound", { design: `${key}/${slug}` }));
  const workflowFile = path.join(dir, "workflow.json");
  return withPathLock(externalLockFile(dir, "workflow", env), async (owned) => {
    let current = defaultWorkflow();
    const raw = await readFile(workflowFile, "utf8").catch(() => null);
    if (raw !== null) {
      try {
        const parsed = designWorkflowFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) current = parsed.data;
      } catch { /* fall back to default workflow */ }
    }
    if (state === "approved") {
      if (current.state === "approved") {
        return { state: current.state, updatedAt: current.updatedAt };
      }
      throw new Error("VALIDATION_ERROR: Cannot set design state directly to approved without locking a baseline snapshot; use approveDesign instead");
    }
    const nowIso = new Date().toISOString();
    const order: Record<DesignWorkflowFile["state"], number> = {
      drafting: 0,
      in_review: 1,
      approved: 2,
      implementing: 3,
      delivered: 4,
      revising: 2,
    };
    const isManualRollback = order[state] < order[current.state];
    const delivery = state === "delivered"
      ? (current.delivery ?? { deliveredAt: nowIso, summary: t("serverDesign.manualDeliveredSummary"), actor: "user" as const })
      : state === "drafting" || state === "in_review" || isManualRollback ? null : current.delivery;
    const next = designWorkflowFileSchema.parse({
      ...current,
      state,
      ...(delivery !== undefined ? { delivery } : {}),
      lastActor: "user",
      userLockedState: state === "drafting" || state === "in_review" || isManualRollback,
      stateHistory: [
        ...(current.stateHistory ?? []),
        {
          id: `t-${randomBytes(4).toString("hex")}`,
          from: current.state,
          to: state,
          actor: "user" as const,
          reason: t("serverDesign.manualStateReason", { state }),
          at: nowIso,
        },
      ].slice(-40),
      updatedAt: nowIso,
    });
    await atomicWriteJson(workflowFile, next, { beforeRename: owned });
    clearJsonCache(workflowFile);
    return { state: next.state, updatedAt: next.updatedAt };
  });
}

/** Default ownership for every design under one workspace/library key, e.g. a newly started independent design. */
export async function updateDesignKeyMeta(
  key: string,
  patch: { poolId?: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<DesignMeta> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  const file = designMetaFile(env);
  return withPathLock(`${file}.lock`, async (owned) => {
    const all = await readDesignMeta(env);
    const previous = all[key] ?? {};
    const poolId = normalizeMetaValue(patch.poolId, 512);
    const next: DesignMeta = {
      ...previous,
      ...(poolId !== undefined ? { poolId } : {}),
      updatedAt: new Date().toISOString(),
    };
    all[key] = next;
    await writeDesignMetaAll(all, env, owned);
    return next;
  });
}

/** Renames one design's title in its design.json; validated and written atomically under a file lock. */
export async function renameLibraryDesign(key: string, slug: string, title: string, env: Record<string, string | undefined> = process.env): Promise<{ title: string }> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error(t("serverDesign.titleRequired"));
  const dir = path.join(designLibraryRoot(env), key, slug);
  const manifestFile = path.join(dir, "design.json");
  return withPathLock(externalLockFile(dir, "manifest", env), async (owned) => {
    const raw = await readFile(manifestFile, "utf8").catch(() => null);
    if (raw === null) throw new Error(t("serverDesign.designNotFound", { design: `${key}/${slug}` }));
    let parsedRaw: unknown;
    try { parsedRaw = JSON.parse(raw); } catch { throw new Error(t("serverDesign.manifestUnparseable", { design: `${key}/${slug}` })); }
    if (!parsedRaw || typeof parsedRaw !== "object") throw new Error(t("serverDesign.manifestUnparseable", { design: `${key}/${slug}` }));
    const checked = manifestSchema.safeParse({ ...(parsedRaw as Record<string, unknown>), title: clean });
    if (!checked.success) throw new Error(t("serverDesign.manifestValidationFailed", { design: `${key}/${slug}` }));
    await atomicWriteJson(manifestFile, checked.data, { beforeRename: owned });
    clearJsonCache(manifestFile);
    return { title: checked.data.title };
  });
}

/** Creates a new empty design directly inside the flat library under its folder key. */
export async function createLibraryDesign(folderKey: string, title: string, env: Record<string, string | undefined> = process.env): Promise<{ key: string; slug: string; title: string }> {
  assertSafeSegment(folderKey, t("serverDesign.segmentFolderKey"));
  return withLibraryLock(designLibraryRoot(env), () => createLibraryDesignUnlocked(folderKey, title, env));
}

async function createLibraryDesignUnlocked(folderKey: string, title: string, env: Record<string, string | undefined>): Promise<{ key: string; slug: string; title: string }> {
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error(t("serverDesign.titleRequired"));
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 12);
  const slug = `design-${stamp}-${randomUUID().slice(0, 4)}`;
  if (!SEGMENT.test(slug)) throw new Error(t("serverDesign.slugGenerationFailed", { slug }));
  const key = folderKey;
  const absolute = path.join(designLibraryRoot(env), key, slug);
  if ((await stat(absolute).catch(() => null))?.isDirectory()) throw new Error(t("serverDesign.designExists", { design: `${key}/${slug}` }));
  const source = path.join(path.dirname(designLibraryRoot(env)), `.new-${slug}-${randomUUID().slice(0, 6)}`);
  await mkdir(source, { recursive: true });
  const htmlLang = currentLanguage().toLowerCase().startsWith("en") ? "en" : "zh-CN";
  const stageTitle = t("serverDesign.starterStageTitle");
  const artboardTitle = t("serverDesign.starterArtboardTitle");
  const starterHeading = t("serverDesign.starterHeading");
  const starterHint = t("serverDesign.starterHint");
  const html = `<!doctype html>\n<html lang="${htmlLang}" data-dc-starter="true">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>${clean.replace(/[<>&]/g, "")}</title>\n</head>\n<body style="margin:0;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;background:#f6f7f9;color:#1f2328">\n  <div data-dc-starter="true" style="width:100%;max-width:340px;margin:16px;padding:24px;border-radius:16px;background:#fff;border:1px solid #e5e7eb;box-shadow:0 8px 24px rgba(15,23,42,0.06);text-align:center">\n    <div style="width:44px;height:44px;margin:0 auto 14px;border-radius:12px;background:#eef2ff;color:#4f46e5;display:grid;place-items:center;font-size:20px">✦</div>\n    <h1 style="font-size:18px;margin:0 0 8px">${clean.replace(/[<>&]/g, "")}</h1>\n    <p style="margin:0 0 10px;color:#111827;font-size:14px;font-weight:600">${starterHeading}</p>\n    <p style="margin:0;color:#6b7280;font-size:13px;line-height:1.7">${starterHint}</p>\n  </div>\n</body>\n</html>\n`;
  const manifest = {
    version: 1, title: clean, kind: "prototype",
    stages: [{ id: "initial", title: stageTitle, kind: "custom", order: 1 }],
    artboards: [{ id: "starter", title: artboardTitle, file: "index.html", width: 390, height: 844, group: stageTitle, stageId: "initial", layout: "fixed", viewport: "mobile" }],
  };
  try {
    await writeFile(path.join(source, "index.html"), html, "utf8");
    await writeFile(path.join(source, "design.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await mkdir(path.dirname(absolute), { recursive: true });
    if (await exists(absolute)) throw new Error(t("serverDesign.designExists", { design: `${key}/${slug}` }));
    await rename(source, absolute);
  } catch (error) {
    await rm(source, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return { key, slug, title: clean };
}
