import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  commentsFileSchema,
  type DesignWorkflowFile,
  defaultWorkflow,
  designWorkflowFileSchema,
  reportsFileSchema,
  type AttachedReportMeta,
} from "../shared/canvas/design";
import { paseoHome } from "./store";

/**
 * The design library: every design lives in one flat library under
 * `plugin-data/project-notes/designs/<key>/<slug>/`. Baselines are plain file snapshots in
 * `<designDir>/baselines/<version>/`; no git repository or external mount is involved.
 * Archiving a note or space never touches it; cleanDesign() is the only deletion path.
 */

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BASELINES_DIR = "baselines";

export function designLibraryRoot(env: Record<string, string | undefined> = process.env): string {
  return path.join(paseoHome(env), "plugin-data", "project-notes", "designs");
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
  try {
    const raw: unknown = JSON.parse(await readFile(path.join(dir, "design.json"), "utf8"));
    return parseManifestArtboards(raw);
  } catch { return null; }
}

/** Reports keep their reserved key folder inside the same library root: designs/reports/<slug>/ */
export const REPORT_LIBRARY_KEY = "reports";

/** Resolves a design folder by key + slug inside the single flat library. */
export async function resolveDesignFolder(key: string, slug: string, env: Record<string, string | undefined> = process.env): Promise<{ dir: string; live: boolean; kind?: "report" } | null> {
  const safeKey = assertSafeSegment(key, "设计库 key"); // i18n-ignore
  const safeSlug = assertSafeSegment(slug, "设计 slug"); // i18n-ignore
  const dir = path.join(designLibraryRoot(env), safeKey, safeSlug);
  if (!(await stat(dir).catch(() => null))?.isDirectory()) return null;
  const manifest = await readDesignFolderManifest(dir);
  return { dir, live: true, ...(safeKey === REPORT_LIBRARY_KEY || manifest?.kind === "report" ? { kind: "report" } : {}) };
}

/** Reads one artboard from a design folder, inlining linked local stylesheets so it renders in an opaque iframe. */
export async function readArtboardDocument(designDir: string, file: string): Promise<{ html: string; artboard: DesignArtboardMeta }> {
  if (!isSafeRelative(file)) throw new Error(`非法的画板文件：${file}`); // i18n-ignore
  const root = path.resolve(designDir);
  const target = path.resolve(root, file);
  if (!isInside(root, target)) throw new Error(`画板路径越界：${file}`); // i18n-ignore
  const manifest = await readDesignFolderManifest(root);
  const artboard = manifest?.artboards.find(item => item.file === file);
  if (!artboard) throw new Error(`design.json 中没有该画板：${file}`); // i18n-ignore
  let html = await readFile(target, "utf8");
  // Inline local stylesheets (design.css and siblings); remote URLs stay untouched and are blocked by the sandbox.
  const links = [...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*>/gi)];
  for (const match of links) {
    const tag = match[0];
    const href = /href=["']([^"']+)["']/i.exec(tag)?.[1];
    if (!href || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
    const relative = href.replace(/^\.\//, "").replace(/[?#].*$/, "");
    if (!isSafeRelative(relative)) continue;
    const cssPath = path.resolve(root, relative);
    if (!isInside(root, cssPath)) continue;
    const css = await readFile(cssPath, "utf8").catch(() => null);
    if (css === null) continue;
    html = html.replace(tag, `<style data-inlined-from="${relative}">${css}</style>`);
  }
  return { html, artboard };
}

export function assertSafeSegment(value: string, label: string): string { // i18n-ignore
  if (!SEGMENT.test(value) || value === "." || value === "..") throw new Error(`非法的${label}：${value}`); // i18n-ignore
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
}

export interface CopyDesignResult {
  files: string[];
  skipped: string[];
  bytes: number;
}

/**
 * Copies a design folder's regular files (design.json, HTML pages, references, CSS) to `target`.
 * Hidden files/folders, `baselines/` and symlinks are never copied: a design snapshot is data, not a tree escape.
 */
export async function copyDesignTree(sourceDir: string, targetDir: string, options: CopyDesignOptions = {}): Promise<CopyDesignResult> {
  const source = path.resolve(sourceDir);
  const target = path.resolve(targetDir);
  const result: CopyDesignResult = { files: [], skipped: [], bytes: 0 };
  const maxFileBytes = options.maxFileBytes ?? Number.POSITIVE_INFINITY;
  const maxTotalBytes = options.maxTotalBytes ?? Number.POSITIVE_INFINITY;
  const exclude = new Set(options.exclude ?? []);
  await mkdir(target, { recursive: true });
  const walk = async (currentSource: string, currentTarget: string, prefix: string): Promise<void> => {
    const entries = await readdir(currentSource, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (prefix === "" && (entry.name === BASELINES_DIR || exclude.has(entry.name))) continue;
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
    if (prefix === "" && entry.name === BASELINES_DIR) continue;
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
export async function fingerprintDesignDir(dir: string): Promise<FingerprintResult> {
  const files = await workingFiles(dir);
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

export class DesignLibrary {
  readonly root: string;
  private readonly now: () => Date;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(root: string = designLibraryRoot(), options: LibraryOptions = {}) {
    this.root = path.resolve(root);
    this.now = options.now ?? (() => new Date());
  }

  /** Serializes library mutations so two snapshots never race on the same folder. */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private targetDir(key: string, slug: string): { key: string; slug: string; dir: string; absolute: string } {
    assertSafeSegment(key, "设计库 key"); // i18n-ignore
    assertSafeSegment(slug, "设计 slug"); // i18n-ignore
    const absolute = path.resolve(this.root, key, slug);
    if (!isInside(this.root, absolute)) throw new Error(`路径越界：${key}/${slug}`); // i18n-ignore
    return { key, slug, dir: `${key}/${slug}`, absolute };
  }

  /** Fingerprint of the newest baseline folder, to report `previous` on a new baseline. */
  private async previousBaselineCommit(absolute: string): Promise<string | null> {
    const baselinesRoot = path.join(absolute, BASELINES_DIR);
    const entries = await readdir(baselinesRoot, { withFileTypes: true }).catch(() => []);
    const dirs = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."));
    if (!dirs.length) return null;
    const withTimes = await Promise.all(dirs.map(async entry => ({
      name: entry.name,
      at: (await stat(path.join(baselinesRoot, entry.name)).catch(() => null))?.mtimeMs ?? 0,
    })));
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
      if (!info?.isDirectory()) throw new Error(`设计目录不存在：${input.sourceDir}`); // i18n-ignore
      const createdAt = this.now().toISOString();

      if (source === absolute) {
        const previous = await this.previousBaselineCommit(absolute);
        let files: string[] = [];
        let skipped: string[] = [];
        if (input.version !== undefined) {
          const version = assertSafeSegment(input.version, "基线版本"); // i18n-ignore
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
      return {
        key, slug, dir, commit: fingerprint.commit, previous,
        createdAt, snapshotCreated: true, files: copied.files, skipped: copied.skipped,
      };
    });
  }

  /** Every design folder currently in the library, newest updated first. */
  async listDesigns(): Promise<DesignLibraryEntry[]> {
    const rootEntries = await readdir(this.root, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    const entries: DesignLibraryEntry[] = [];
    for (const keyEntry of rootEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."))) {
      const keyPath = path.join(this.root, keyEntry.name);
      const slugEntries = await readdir(keyPath, { withFileTypes: true }).catch(() => []);
      for (const slugEntry of slugEntries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."))) {
        const absolute = path.join(keyPath, slugEntry.name);
        let title = slugEntry.name;
        try {
          const manifest: unknown = JSON.parse(await readFile(path.join(absolute, "design.json"), "utf8"));
          if (manifest && typeof manifest === "object" && "title" in manifest && typeof manifest.title === "string" && manifest.title.trim()) {
            title = manifest.title;
          }
        } catch { /* a folder without a readable manifest still lists by its slug */ }
        const fingerprint = await fingerprintDesignDir(absolute).catch(() => ({ commit: "", files: [], updatedAt: null }));
        entries.push({
          key: keyEntry.name,
          slug: slugEntry.name,
          title,
          dir: `${keyEntry.name}/${slugEntry.name}`,
          lastCommit: fingerprint.commit || null,
          lastCommitAt: fingerprint.updatedAt,
          updatedAt: fingerprint.updatedAt,
        });
      }
    }
    return entries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.dir.localeCompare(b.dir));
  }

  /** Explicit deletion only: removes one design or a whole key group from the flat library. */
  cleanDesign(key: string, slug?: string): Promise<CleanDesignResult> {
    return this.serialize(async () => {
      assertSafeSegment(key, "设计库 key"); // i18n-ignore
      const parts = [key];
      if (slug !== undefined) { assertSafeSegment(slug, "设计 slug"); parts.push(slug); } // i18n-ignore
      const relative = parts.join("/");
      const absolute = path.resolve(this.root, ...parts);
      if (!isInside(this.root, absolute) || absolute === this.root) throw new Error(`路径越界：${relative}`); // i18n-ignore
      const removed: string[] = [];
      const removeOne = async (pathRelative: string, pathAbsolute: string) => {
        if (await exists(pathAbsolute)) { await rm(pathAbsolute, { recursive: true, force: true }); removed.push(pathRelative); }
      };
      if (slug !== undefined) await removeOne(relative, absolute);
      else {
        const slugs = await readdir(absolute, { withFileTypes: true }).catch(error => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        });
        for (const entry of slugs) await removeOne(`${relative}/${entry.name}`, path.join(absolute, entry.name));
        await rm(absolute, { recursive: true, force: true }).catch(() => undefined);
        if (removed.length) removed.push(relative);
      }
      return { removed, commit: null };
    });
  }
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; } catch { return false; }
}

export interface DesignLibraryFunctionsOptions {
  /** Designs root; defaults to `$PASEO_HOME/plugin-data/project-notes/designs`. */
  root?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

function libraryFor(options: DesignLibraryFunctionsOptions = {}): DesignLibrary {
  return new DesignLibrary(options.root ?? designLibraryRoot(options.env), { now: options.now });
}

/** Module-level convenience wrapper: snapshots one design (baseline or external import) into the library. */
export function snapshotDesign(input: SnapshotDesignInput, options: DesignLibraryFunctionsOptions = {}): Promise<SnapshotDesignResult> {
  return libraryFor(options).snapshotDesign(input);
}

/** Module-level convenience wrapper: lists designs in the default library. */
export function listDesigns(options: DesignLibraryFunctionsOptions = {}): Promise<DesignLibraryEntry[]> {
  return libraryFor(options).listDesigns();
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
  try {
    const parsed = designWorkflowFileSchema.safeParse(JSON.parse(await readFile(path.join(dir, "workflow.json"), "utf8")));
    if (parsed.success) workflow = parsed.data;
  } catch { /* no workflow.json yet */ }
  try {
    const parsed = reportsFileSchema.safeParse(JSON.parse(await readFile(path.join(dir, "reports.json"), "utf8")));
    if (parsed.success) reports = parsed.data.reports;
  } catch { /* no attached reports yet */ }
  try {
    const parsed = commentsFileSchema.safeParse(JSON.parse(await readFile(path.join(dir, "comments.json"), "utf8")));
    if (parsed.success) openComments = parsed.data.comments.filter((comment) => comment.status !== "resolved").length;
  } catch { /* no comments yet */ }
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

const PRESERVED_ON_RESTORE = new Set([BASELINES_DIR, "workflow.json", "comments.json", "reports.json", "reports"]);

/**
 * Replaces a live design folder's working files with `<baselines/<version>/`, keeping the live
 * `baselines/`, `workflow.json`, `comments.json`, `reports.json` and `reports/` untouched.
 */
export async function restoreDesignSnapshot(input: RestoreDesignSnapshotInput, options: { root?: string } = {}): Promise<{ files: string[] }> {
  const key = assertSafeSegment(input.key, "设计库 key"); // i18n-ignore
  const slug = assertSafeSegment(input.slug, "设计 slug"); // i18n-ignore
  const version = assertSafeSegment(input.version, "基线版本"); // i18n-ignore
  const root = path.resolve(options.root ?? designLibraryRoot());
  if (!/^v\d+\.\d+$/.test(version)) throw new Error(`非法的基线版本：${input.version}`); // i18n-ignore
  const source = path.join(root, key, slug, BASELINES_DIR, version);
  if (!isInside(root, source)) throw new Error(`路径越界：${key}/${slug}/${version}`); // i18n-ignore
  const info = await stat(source).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`设计库中没有基线 ${version}：${key}/${slug}`); // i18n-ignore
  const entries = await workingFiles(source);
  if (!entries.length) throw new Error(`基线 ${version} 为空：${key}/${slug}`); // i18n-ignore
  for (const entry of entries) {
    if (!isSafeRelative(entry)) throw new Error(`快照文件路径不安全：${entry}`); // i18n-ignore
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
      await copyFileOrTree(current, into);
    }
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
    return { files: entries };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function copyFileOrTree(source: string, target: string): Promise<void> {
  const info = await stat(source);
  if (info.isDirectory()) {
    await copyDesignTree(source, target);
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
  return path.join(paseoHome(env), "plugin-data", "project-notes", "design-folders.json");
}

export async function readDesignFolders(env: Record<string, string | undefined> = process.env): Promise<Record<string, DesignFolderMeta>> {
  try {
    const raw: unknown = JSON.parse(await readFile(designFoldersFile(env), "utf8"));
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
  assertSafeSegment(folderKey, "文件夹 key"); // i18n-ignore
  const all = await readDesignFolders(env);
  const previous = all[folderKey] ?? {};
  const next: DesignFolderMeta = {
    ...(patch.title !== undefined ? (patch.title.trim() ? { title: patch.title.trim().slice(0, 120) } : {}) : previous.title ? { title: previous.title } : {}),
    ...(patch.note !== undefined ? (patch.note.trim() ? { note: patch.note.trim().slice(0, 2000) } : {}) : previous.note ? { note: previous.note } : {}),
    updatedAt: new Date().toISOString(),
  };
  all[folderKey] = next;
  await mkdir(path.dirname(designFoldersFile(env)), { recursive: true });
  const temporary = `${designFoldersFile(env)}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(all, null, 2)}\n`, "utf8");
  await rename(temporary, designFoldersFile(env));
  return next;
}

/** Per-design ownership metadata (project pool + optional task binding), keyed `${key}/${slug}`. */
export interface DesignMeta {
  poolId?: string | null;
  noteId?: string | null;
  updatedAt?: string;
}

export function designMetaFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(paseoHome(env), "plugin-data", "project-notes", "design-meta.json");
}

export async function readDesignMeta(env: Record<string, string | undefined> = process.env): Promise<Record<string, DesignMeta>> {
  try {
    const raw: unknown = JSON.parse(await readFile(designMetaFile(env), "utf8"));
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, DesignMeta> = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      const parts = id.split("/");
      if (parts.length !== 2 || !SEGMENT.test(parts[0]!) || !SEGMENT.test(parts[1]!) || !value || typeof value !== "object") continue;
      const record = value as Record<string, unknown>;
      const poolId = record.poolId === null ? null : typeof record.poolId === "string" && record.poolId.trim() ? record.poolId.trim().slice(0, 512) : undefined;
      const noteId = record.noteId === null ? null : typeof record.noteId === "string" && record.noteId.trim() ? record.noteId.trim().slice(0, 160) : undefined;
      out[id] = {
        ...(poolId !== undefined ? { poolId } : {}),
        ...(noteId !== undefined ? { noteId } : {}),
        ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
      };
    }
    return out;
  } catch { return {}; }
}

/** Merges a patch into one design's metadata; `null` explicitly unbinds the pool or task. */
export async function updateDesignMeta(
  key: string,
  slug: string,
  patch: { poolId?: string | null; noteId?: string | null },
  env: Record<string, string | undefined> = process.env,
): Promise<DesignMeta> {
  assertSafeSegment(key, "设计库 key"); // i18n-ignore
  assertSafeSegment(slug, "设计 slug"); // i18n-ignore
  const all = await readDesignMeta(env);
  const id = `${key}/${slug}`;
  const previous = all[id] ?? {};
  const normalize = (value: string | null | undefined, max: number): string | null | undefined =>
    value === undefined ? undefined : (value?.trim() ? value.trim().slice(0, max) : null);
  const poolId = normalize(patch.poolId, 512);
  const noteId = normalize(patch.noteId, 160);
  const next: DesignMeta = {
    ...previous,
    ...(poolId !== undefined ? { poolId } : {}),
    ...(noteId !== undefined ? { noteId } : {}),
    updatedAt: new Date().toISOString(),
  };
  all[id] = next;
  const file = designMetaFile(env);
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(all, null, 2)}\n`, "utf8");
  await rename(temporary, file);
  return next;
}

/** Renames one design's title in its design.json; the folder name stays technical. */
export async function renameLibraryDesign(key: string, slug: string, title: string, env: Record<string, string | undefined> = process.env): Promise<{ title: string }> {
  assertSafeSegment(key, "设计库 key"); // i18n-ignore
  assertSafeSegment(slug, "设计 slug"); // i18n-ignore
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error("设计稿名称不能为空"); // i18n-ignore
  const dir = path.join(designLibraryRoot(env), key, slug);
  const manifestFile = path.join(dir, "design.json");
  const manifest = await readDesignFolderManifest(dir);
  if (!manifest) throw new Error(`设计不存在：${key}/${slug}`); // i18n-ignore
  const raw: unknown = JSON.parse(await readFile(manifestFile, "utf8"));
  if (!raw || typeof raw !== "object") throw new Error(`design.json 无法解析：${key}/${slug}`); // i18n-ignore
  await writeFile(manifestFile, `${JSON.stringify({ ...(raw as Record<string, unknown>), title: clean }, null, 2)}\n`, "utf8");
  return { title: clean };
}

/** Creates a new empty design directly inside the flat library under its folder key. */
export async function createLibraryDesign(folderKey: string, title: string, env: Record<string, string | undefined> = process.env): Promise<{ key: string; slug: string; title: string }> {
  assertSafeSegment(folderKey, "文件夹 key"); // i18n-ignore
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error("设计稿名称不能为空"); // i18n-ignore
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 12);
  const slug = `design-${stamp}-${randomUUID().slice(0, 4)}`;
  if (!SEGMENT.test(slug)) throw new Error(`无法生成设计 slug：${slug}`); // i18n-ignore
  const key = folderKey;
  const absolute = path.join(designLibraryRoot(env), key, slug);
  if ((await stat(absolute).catch(() => null))?.isDirectory()) throw new Error(`design exists: ${key}/${slug}`); // i18n-ignore
  const source = path.join(path.dirname(designLibraryRoot(env)), `.new-${slug}-${randomUUID().slice(0, 6)}`);
  await mkdir(source, { recursive: true });
  const html = `<!doctype html>\n<html lang="zh-CN" data-dc-starter="true">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>${clean.replace(/[<>&]/g, "")}</title>\n</head>\n<body style="margin:0;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;background:#f6f7f9;color:#1f2328">\n  <div data-dc-starter="true" style="width:100%;max-width:340px;margin:16px;padding:24px;border-radius:16px;background:#fff;border:1px solid #e5e7eb;box-shadow:0 8px 24px rgba(15,23,42,0.06);text-align:center">\n    <div style="width:44px;height:44px;margin:0 auto 14px;border-radius:12px;background:#eef2ff;color:#4f46e5;display:grid;place-items:center;font-size:20px">✦</div>\n    <h1 style="font-size:18px;margin:0 0 8px">${clean.replace(/[<>&]/g, "")}</h1>\n    <p style="margin:0 0 10px;color:#111827;font-size:14px;font-weight:600">已创建空白设计画板 · 尚未绘制具体界面</p>\n    <p style="margin:0;color:#6b7280;font-size:13px;line-height:1.7">点击下方「让 Agent 出稿」即可开始绘制设计稿，也可切回对话直接告诉 Agent 你的想法。</p>\n  </div>\n</body>\n</html>\n`; // i18n-ignore
  const manifest = {
    version: 1, title: clean, kind: "prototype",
    stages: [{ id: "initial", title: "初始", kind: "custom", order: 1 }], // i18n-ignore
    artboards: [{ id: "starter", title: "空白画板", file: "index.html", width: 390, height: 844, group: "初始", stageId: "initial", layout: "fixed", viewport: "mobile" }], // i18n-ignore
  };
  try {
    await writeFile(path.join(source, "index.html"), html, "utf8");
    await writeFile(path.join(source, "design.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await mkdir(path.dirname(absolute), { recursive: true });
    if (await exists(absolute)) throw new Error(`design exists: ${key}/${slug}`); // i18n-ignore
    await rename(source, absolute);
  } catch (error) {
    await rm(source, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return { key, slug, title: clean };
}
