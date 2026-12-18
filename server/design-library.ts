import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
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
 * The design library: each published/confirmed design is copied into an independent git repository under
 * `plugin-data/project-notes/designs/<key>/<slug>/` and committed. Archiving a note or space never touches it;
 * cleanDesign() is the only deletion path and is always explicit.
 */

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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
}

export interface ActiveDesignSource {
  key: string;
  slug: string;
  title: string;
  /** "report" when the design.json says kind: "report". */
  kind?: "design" | "report";
  description?: string;
  noteId?: string;
  /** Agent ids recorded against this workspace's designs (for linking a task by its launch agent). */
  agentIds?: string[];
  /** Paseo workspace ids recorded against this design folder. */
  workspaceIds?: string[];
  dir: string;
  artboards: DesignArtboardMeta[];
  updatedAt?: string;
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

/** This plugin's design canvas registry: the single source for both the live design workspace and status views. */
export function canvasRegistryFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(paseoHome(env), "plugin-data", "project-notes", "canvas-registry.json");
}

/** Reads this plugin's canvas registry; an absent or corrupt file yields null. */
async function readCanvasRegistry(env: Record<string, string | undefined>): Promise<{ repo?: unknown; entries?: unknown } | null> {
  let raw: string | null = null;
  try {
    raw = await readFile(canvasRegistryFile(env), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as { repo?: unknown; entries?: unknown } : null;
  } catch { return null; }
}

/**
 * Active design folders from this plugin's canvas registry, used to show live designs beside the snapshot library
 * (the library stays the archive authority once a design has been published).
 */
/** Path of the live design repository: `$PASEO_DESIGN_REPO`, else this plugin's canvas registry `repo`; null when unset. */
export async function liveDesignRepoRoot(env: Record<string, string | undefined> = process.env): Promise<string | null> {
  const configured = env.PASEO_DESIGN_REPO?.trim();
  if (configured) return configured;
  const record = await readCanvasRegistry(env);
  const repo = record?.repo;
  return typeof repo === "string" && repo.trim() ? repo.trim() : null;
}

/** Reports live beside the design keys in their own folder: <design repo>/designs/reports/<slug>/. */
export const REPORT_LIBRARY_KEY = "reports";
export async function reportLibraryRoot(env: Record<string, string | undefined> = process.env): Promise<string | null> {
  const repo = await liveDesignRepoRoot(env);
  return repo ? path.join(repo, "designs", REPORT_LIBRARY_KEY) : null;
}

export async function listReportDesigns(env: Record<string, string | undefined> = process.env): Promise<ActiveDesignSource[]> {
  const root = await reportLibraryRoot(env);
  if (!root) return [];
  const children = await readdir(root, { withFileTypes: true }).catch(() => []);
  const sources: ActiveDesignSource[] = [];
  for (const child of children) {
    if (!child.isDirectory() || child.name.startsWith(".") || !SEGMENT.test(child.name)) continue;
    const dir = path.join(root, child.name);
    const manifest = await readDesignFolderManifest(dir);
    if (!manifest || manifest.kind !== "report") continue;
    const info = await stat(path.join(dir, "design.json")).catch(() => null);
    sources.push({
      key: REPORT_LIBRARY_KEY,
      slug: child.name,
      title: manifest.title || child.name,
      kind: "report",
      ...(manifest.description ? { description: manifest.description } : {}),
      dir,
      artboards: manifest.artboards,
      ...(info ? { updatedAt: info.mtime.toISOString() } : {}),
    });
  }
  return sources;
}

export async function listActiveDesigns(env: Record<string, string | undefined> = process.env): Promise<ActiveDesignSource[]> {
  const record = await readCanvasRegistry(env);
  if (!record) return [];
  const configured = env.PASEO_DESIGN_REPO?.trim();
  const repo = configured || (typeof record.repo === "string" ? record.repo : "");
  const entries = record.entries && typeof record.entries === "object" ? Object.values(record.entries as Record<string, unknown>) : [];
  const sources: ActiveDesignSource[] = [];
  for (const rawEntry of entries) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = rawEntry as Record<string, unknown>;
    const dirRelative = typeof entry.dir === "string" ? entry.dir : "";
    if (!repo || !dirRelative || dirRelative.startsWith("/") || dirRelative.includes("..")) continue;
    const rootDir = path.join(repo, dirRelative);
    const noteId = typeof entry.noteId === "string" && entry.noteId.trim() ? entry.noteId.trim() : undefined;
    const designKey = typeof entry.designKey === "string" && entry.designKey.trim() ? entry.designKey.trim() : undefined;
    const entryKey = designKey ?? (typeof entry.key === "string" && entry.key.trim() ? entry.key.trim() : undefined);
    const key = noteId ? (noteId.startsWith("note-") ? noteId : `note-${noteId}`) : entryKey;
    if (!key || !SEGMENT.test(key)) continue;
    // A registry folder can be one design directly (design.json at its root) or a group of slugs.
    const agents = entry.agents && typeof entry.agents === "object" ? Object.values(entry.agents as Record<string, unknown>).filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
    const workspaceIds = Array.isArray(entry.workspaceIds) ? entry.workspaceIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
    const direct = await readDesignFolderManifest(rootDir);
    const slugs: Array<{ slug: string; dir: string; manifest: { title: string; description?: string; kind?: "report"; artboards: DesignArtboardMeta[] } | null }> = [];
    if (direct) slugs.push({ slug: path.basename(rootDir), dir: rootDir, manifest: direct });
    else {
      const children = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
      for (const child of children.filter(item => item.isDirectory() && !item.name.startsWith("."))) {
        const childDir = path.join(rootDir, child.name);
        const manifest = await readDesignFolderManifest(childDir);
        if (manifest) slugs.push({ slug: child.name, dir: childDir, manifest });
      }
    }
    for (const item of slugs) {
      if (!SEGMENT.test(item.slug)) continue;
      const info = await stat(path.join(item.dir, "design.json")).catch(() => null);
      sources.push({
        key,
        slug: item.slug,
        title: item.manifest?.title || item.slug,
        ...(item.manifest?.description ? { description: item.manifest.description } : {}),
        ...(item.manifest?.kind === "report" ? { kind: "report" as const } : {}),
        ...(noteId ? { noteId: noteId.replace(/^note-/, "") } : {}),
        ...(agents.length ? { agentIds: agents } : {}),
        ...(workspaceIds.length ? { workspaceIds } : {}),
        dir: item.dir,
        artboards: item.manifest?.artboards ?? [],
        ...(info ? { updatedAt: info.mtime.toISOString() } : {}),
      });
    }
  }
  return sources;
}

/** Resolves a design folder by key + slug: the snapshot library first, then active design-canvas folders. */
export async function resolveDesignFolder(key: string, slug: string, env: Record<string, string | undefined> = process.env): Promise<{ dir: string; live: boolean; kind?: "report" } | null> {
  const safeKey = assertSafeSegment(key, "设计库 key"); // i18n-ignore
  const safeSlug = assertSafeSegment(slug, "设计 slug"); // i18n-ignore
  if (safeKey === REPORT_LIBRARY_KEY) {
    const reportRoot = await reportLibraryRoot(env);
    const reportDir = reportRoot ? path.join(reportRoot, safeSlug) : null;
    if (reportDir && (await stat(reportDir).catch(() => null))?.isDirectory()) return { dir: reportDir, live: true, kind: "report" };
  }
  const libraryDir = path.join(designLibraryRoot(env), safeKey, safeSlug);
  if ((await stat(libraryDir).catch(() => null))?.isDirectory()) return { dir: libraryDir, live: false };
  const active = await listActiveDesigns(env);
  const match = active.find(entry => entry.key === safeKey && entry.slug === safeSlug);
  return match ? { dir: match.dir, live: true } : null;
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
}

export interface CopyDesignResult {
  files: string[];
  skipped: string[];
  bytes: number;
}

/**
 * Copies a design folder's regular files (design.json, HTML pages, references, CSS) to `target`.
 * Hidden files/folders (including .git) and symlinks are never copied: a design snapshot is data, not a tree escape.
 */
export async function copyDesignTree(sourceDir: string, targetDir: string, options: CopyDesignOptions = {}): Promise<CopyDesignResult> {
  const source = path.resolve(sourceDir);
  const target = path.resolve(targetDir);
  const result: CopyDesignResult = { files: [], skipped: [], bytes: 0 };
  const maxFileBytes = options.maxFileBytes ?? Number.POSITIVE_INFINITY;
  const maxTotalBytes = options.maxTotalBytes ?? Number.POSITIVE_INFINITY;
  await mkdir(target, { recursive: true });
  const walk = async (currentSource: string, currentTarget: string, prefix: string): Promise<void> => {
    const entries = await readdir(currentSource, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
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

async function runGit(cwd: string, args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", ["-c", "user.name=Project Notes", "-c", "user.email=project-notes@local", ...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { stdout, stderr };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("找不到 git 命令，无法操作设计库快照"); // i18n-ignore
    const failure = error as { stderr?: string; stdout?: string; message?: string; killed?: boolean };
    if (failure.killed) throw new Error("git 操作超时，设计库快照未完成"); // i18n-ignore
    const detail = (failure.stderr || failure.stdout || failure.message || String(error)).trim();
    throw new Error(`git ${args[0] ?? ""} 失败：${detail}`); // i18n-ignore
  }
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; } catch { return false; }
}

export interface SnapshotDesignInput {
  /** Library folder for the note/design group, e.g. note-<itemId> or the design slug. */
  key: string;
  /** Design folder name inside the key. */
  slug: string;
  /** Live design folder holding design.json and its pages. */
  sourceDir: string;
  title?: string;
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
  private ready: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(root: string = designLibraryRoot(), options: LibraryOptions = {}) {
    this.root = path.resolve(root);
    this.now = options.now ?? (() => new Date());
  }

  /** Serializes library mutations so two snapshots never race on index.lock. */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.catch(() => undefined).then(work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async ensureRepo(): Promise<void> {
    this.ready ??= (async () => {
      await mkdir(this.root, { recursive: true });
      if (!(await exists(path.join(this.root, ".git")))) await runGit(this.root, ["init", "-q"]);
    })().catch(error => { this.ready = null; throw error; });
    return this.ready;
  }

  private targetDir(key: string, slug: string): { key: string; slug: string; dir: string; absolute: string } {
    assertSafeSegment(key, "设计库 key"); // i18n-ignore // i18n-ignore
    assertSafeSegment(slug, "设计 slug"); // i18n-ignore // i18n-ignore
    const absolute = path.resolve(this.root, key, slug);
    if (!isInside(this.root, absolute)) throw new Error(`路径越界：${key}/${slug}`); // i18n-ignore
    return { key, slug, dir: `${key}/${slug}`, absolute };
  }

  private async head(): Promise<string | null> {
    try { return (await runGit(this.root, ["rev-parse", "HEAD"])).stdout.trim() || null; } catch { return null; }
  }

  private async commitMessage(prefix: string, dir: string, title: string | undefined, at: string): Promise<string> {
    const safeTitle = title?.replace(/\s+/g, " ").trim().slice(0, 120);
    return `${prefix} ${dir}${safeTitle ? ` — ${safeTitle}` : ""} (${at})`;
  }

  /** Copies a design folder into the library and commits it; every call makes a new commit, even for identical content. */
  snapshotDesign(input: SnapshotDesignInput): Promise<SnapshotDesignResult> {
    return this.serialize(async () => {
      const { key, slug, dir, absolute } = this.targetDir(input.key, input.slug);
      const source = path.resolve(input.sourceDir);
      const info = await stat(source).catch(() => null);
      if (!info?.isDirectory()) throw new Error(`设计目录不存在：${input.sourceDir}`); // i18n-ignore
      await this.ensureRepo();
      const createdAt = this.now().toISOString();
      const parent = path.dirname(absolute);
      await mkdir(parent, { recursive: true });
      const temp = path.join(parent, `.tmp-${slug}-${randomUUID().slice(0, 8)}`);
      let copied: CopyDesignResult;
      try {
        copied = await copyDesignTree(source, temp);
        await rm(absolute, { recursive: true, force: true });
        await rename(temp, absolute);
      } catch (error) {
        await rm(temp, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      const previous = await this.head();
      await runGit(this.root, ["add", "-A", "--", dir]);
      const message = await this.commitMessage("snapshot", dir, input.title, createdAt);
      await runGit(this.root, ["commit", "--allow-empty", "-q", "-m", message, "--", dir]);
      const commit = (await this.head()) ?? "";
      return { key, slug, dir, commit, previous, createdAt, snapshotCreated: true, files: copied.files, skipped: copied.skipped };
    });
  }

  /** Commits already-modified files under this library (e.g. a title rename) without copying a source tree. */
  ensureCommitFor(paths: string[], message?: string): Promise<string | null> {
    return this.serialize(async () => {
      if (!(await exists(path.join(this.root, ".git")))) return null;
      await runGit(this.root, ["add", "-A", "--", ...paths]);
      const cached = await runGit(this.root, ["diff", "--cached", "--quiet"]).then(() => "").catch(error => String((error as Error).message));
      if (!cached) return this.head();
      await runGit(this.root, ["commit", "-q", "-m", message ?? `update ${paths.join(", ")}`, "--", ...paths]);
      return this.head();
    });
  }

  /** Recent commit for one design folder; null when the library has no repository yet. */
  private async lastCommitFor(dir: string): Promise<{ commit: string; at: string } | null> {
    if (!(await exists(path.join(this.root, ".git")))) return null;
    try {
      const { stdout } = await runGit(this.root, ["log", "-1", "--format=%H%x00%cI", "--", dir]);
      const [commit, at] = stdout.trim().split("\0");
      return commit ? { commit, at: at ?? "" } : null;
    } catch { return null; }
  }

  /** Every design folder currently in the library, newest commit first when git knows it. */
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
        const dir = `${keyEntry.name}/${slugEntry.name}`;
        const last = await this.lastCommitFor(dir);
        entries.push({
          key: keyEntry.name,
          slug: slugEntry.name,
          title,
          dir,
          lastCommit: last?.commit ?? null,
          lastCommitAt: last?.at || null,
          updatedAt: last?.at || null,
        });
      }
    }
    return entries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.dir.localeCompare(b.dir));
  }

  /** Explicit deletion only: removes one design or a whole key group and commits the removal. */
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
      if (!removed.length) return { removed: [], commit: null };
      if (!(await exists(path.join(this.root, ".git")))) return { removed, commit: null };
      await runGit(this.root, ["add", "-A", "--", relative]);
      const cached = await runGit(this.root, ["diff", "--cached", "--quiet"]).then(() => "").catch(error => String((error as Error).message));
      if (!cached) return { removed, commit: await this.head() };
      const at = this.now().toISOString();
      const message = await this.commitMessage("clean", relative, undefined, at);
      await runGit(this.root, ["commit", "-q", "-m", message, "--", relative]);
      return { removed, commit: await this.head() };
    });
  }
}

export interface DesignLibraryFunctionsOptions {
  /** Designs repository root; defaults to `$PASEO_HOME/plugin-data/project-notes/designs`. */
  root?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

function libraryFor(options: DesignLibraryFunctionsOptions = {}): DesignLibrary {
  return new DesignLibrary(options.root ?? designLibraryRoot(options.env), { now: options.now });
}

/** Module-level convenience wrapper: snapshots one design into the default library. */
export function snapshotDesign(input: SnapshotDesignInput, options: DesignLibraryFunctionsOptions = {}): Promise<SnapshotDesignResult> {
  return libraryFor(options).snapshotDesign(input);
}

/** Module-level convenience wrapper: lists designs in the default library. */
export function listDesigns(options: DesignLibraryFunctionsOptions = {}): Promise<DesignLibraryEntry[]> {
  return libraryFor(options).listDesigns();
}

/** Module-level convenience wrapper: explicitly removes one design or key group from the default library. */
export async function cleanDesign(key: string, slug?: string, options: DesignLibraryFunctionsOptions = {}): Promise<CleanDesignResult> {
  const safeKey = assertSafeSegment(key, "设计库 key"); // i18n-ignore
  const env = options.env ?? process.env;
  const slugSafe = slug === undefined ? undefined : assertSafeSegment(slug, "设计 slug"); // i18n-ignore
  const removed: string[] = [];
  let commit: string | null = null;
  const repo = await liveDesignRepoRoot(env);
  if (repo) {
    const liveRoot = path.join(repo, "designs");
    const liveFolder = path.join(liveRoot, safeKey);
    const liveTargets: Array<{ relative: string; absolute: string }> = [];
    if (slugSafe !== undefined) {
      const target = path.join(liveFolder, slugSafe);
      if ((await stat(target).catch(() => null))?.isDirectory()) liveTargets.push({ relative: path.join("designs", safeKey, slugSafe), absolute: target });
    } else if ((await stat(liveFolder).catch(() => null))?.isDirectory()) {
      const children = await readdir(liveFolder, { withFileTypes: true }).catch(() => []);
      for (const child of children) if (child.isDirectory()) liveTargets.push({ relative: path.join("designs", safeKey, child.name), absolute: path.join(liveFolder, child.name) });
      if (!liveTargets.length) liveTargets.push({ relative: path.join("designs", safeKey), absolute: liveFolder });
    }
    if (liveTargets.length) {
      const trash = path.join(liveRoot, ".trash", new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14));
      for (const target of liveTargets) {
        await mkdir(path.join(trash, path.dirname(target.relative).replace(/^designs\/?/, "")), { recursive: true });
        const into = path.join(trash, path.relative("designs", target.relative));
        await mkdir(path.dirname(into), { recursive: true });
        await rename(target.absolute, into).catch(async () => { await rm(target.absolute, { recursive: true, force: true }); });
        removed.push(target.relative);
      }
      if ((await exists(path.join(repo, ".git")))) {
        const paths = liveTargets.map(target => target.relative);
        await runGit(repo, ["add", "-A", "--", ...paths]).catch(() => undefined);
        const cached = await runGit(repo, ["diff", "--cached", "--quiet"]).then(() => "").catch(error => String((error as Error).message));
        if (!cached) {
          await runGit(repo, ["commit", "-q", "-m", `design: clean ${safeKey}${slugSafe ? `/${slugSafe}` : ""}`, "--", ...paths]).catch(() => undefined);
          commit = await gitHead(repo).catch(() => null);
        } else {
          commit = await gitHead(repo).catch(() => null);
        }
      }
    }
  }
  const snap = await libraryFor(options).cleanDesign(key, slug);
  removed.push(...snap.removed);
  if (snap.commit) commit = snap.commit;
  return { removed, commit };
}

async function gitHead(root: string): Promise<string | null> {
  const { stdout } = await execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER });
  return stdout.trim() || null;
}

// ExecFile's promise wrapper types stdin/stdout as strings; this reads a snapshot file as bytes.
function runGitBuffer(cwd: string, args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, encoding: "buffer", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      (error, stdout, stderr) => {
        if (error) {
          const detail = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");
          reject(new Error(`git ${args[0] ?? ""} 失败：${detail.trim() || error.message}`)); // i18n-ignore
          return;
        }
        resolve(stdout as unknown as Buffer);
      },
    );
  });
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
  commit: string;
  targetDir: string;
}

/** Replaces a live design folder with the files of one baseline commit from the snapshot library. */
export async function restoreDesignSnapshot(input: RestoreDesignSnapshotInput, options: { root?: string } = {}): Promise<{ files: string[] }> {
  const key = assertSafeSegment(input.key, "设计库 key"); // i18n-ignore
  const slug = assertSafeSegment(input.slug, "设计 slug"); // i18n-ignore
  const root = path.resolve(options.root ?? designLibraryRoot());
  if (!(await exists(path.join(root, ".git")))) throw new Error("设计库尚未初始化，无法还原基线"); // i18n-ignore
  if (!/^[0-9a-f]{7,64}$/i.test(input.commit)) throw new Error(`非法的基线 commit：${input.commit}`); // i18n-ignore
  const prefix = `${key}/${slug}/`;
  const { stdout } = await runGit(root, ["ls-tree", "-r", "--name-only", input.commit, "--", `${key}/${slug}`]);
  const entries = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length));
  if (!entries.length) throw new Error(`基线 ${input.commit} 中没有 ${key}/${slug}`); // i18n-ignore
  for (const entry of entries) {
    if (!isSafeRelative(entry)) throw new Error(`快照文件路径不安全：${entry}`); // i18n-ignore
  }
  const targetDir = path.resolve(input.targetDir);
  const staging = `${targetDir}.restore-${randomUUID().slice(0, 8)}`;
  try {
    await mkdir(staging, { recursive: true });
    for (const entry of entries) {
      const content = await runGitBuffer(root, ["show", `${input.commit}:${prefix}${entry}`]);
      const target = path.join(staging, ...entry.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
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

/** Renames one design's title (snapshot library first, then the live design folder); the folder name stays technical. */
export async function renameLibraryDesign(key: string, slug: string, title: string, env: Record<string, string | undefined> = process.env): Promise<{ title: string }> {
  assertSafeSegment(key, "设计库 key"); // i18n-ignore
  assertSafeSegment(slug, "设计 slug"); // i18n-ignore
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error("设计稿名称不能为空"); // i18n-ignore
  const libraryDir = path.join(designLibraryRoot(env), key, slug);
  const live = (await stat(libraryDir).catch(() => null))?.isDirectory() ? null : (await listActiveDesigns(env)).find(entry => entry.key === key && entry.slug === slug);
  const dir = live ? live.dir : libraryDir;
  const manifestFile = path.join(dir, "design.json");
  const manifest = await readDesignFolderManifest(dir);
  if (!manifest) throw new Error(`设计不存在：${key}/${slug}`); // i18n-ignore
  const raw: unknown = JSON.parse(await readFile(manifestFile, "utf8"));
  if (!raw || typeof raw !== "object") throw new Error(`design.json 无法解析：${key}/${slug}`); // i18n-ignore
  await writeFile(manifestFile, `${JSON.stringify({ ...(raw as Record<string, unknown>), title: clean }, null, 2)}\n`, "utf8");
  if (!live) {
    const library = new DesignLibrary(designLibraryRoot(env));
    // commit only the manifest change when the library repo exists
    try {
      await library.ensureCommitFor([`${key}/${slug}/design.json`], `rename ${key}/${slug} — ${clean}`);
    } catch { /* the title is already saved; git history catches up on the next snapshot */ }
  }
  return { title: clean };
}

/** Creates a new empty design under a folder, committed to the snapshot library when git is available. */
export async function createLibraryDesign(folderKey: string, title: string, env: Record<string, string | undefined> = process.env): Promise<{ key: string; slug: string; title: string }> {
  assertSafeSegment(folderKey, "文件夹 key"); // i18n-ignore
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error("设计稿名称不能为空"); // i18n-ignore
  const library = new DesignLibrary(designLibraryRoot(env));
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 12);
  const slug = `design-${stamp}-${randomUUID().slice(0, 4)}`;
  const key = folderKey;
  if (!SEGMENT.test(slug)) throw new Error(`无法生成设计 slug：${slug}`); // i18n-ignore
  const repo = await liveDesignRepoRoot(env);
  const activeEntries = await listActiveDesigns(env).catch(() => []);
  const isLiveFolder = activeEntries.some(entry => entry.key === key);
  const liveDir = repo && isLiveFolder ? path.join(repo, "designs", key, slug) : null;
  if (liveDir && (await stat(liveDir).catch(() => null))?.isDirectory()) throw new Error(`design exists: ${key}/${slug}`); // i18n-ignore
  const absolute = liveDir ?? path.join(designLibraryRoot(env), key, slug);
  const source = path.join(path.dirname(designLibraryRoot(env)), `.new-${slug}-${randomUUID().slice(0, 6)}`);
  await mkdir(source, { recursive: true });
  const html = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${clean.replace(/[<>&]/g, "")}</title>\n</head>\n<body style="margin:0;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;background:#f6f7f9;color:#1f2328">\n  <div style="text-align:center;max-width:560px;padding:32px">\n    <h1 style="font-size:24px;margin:0 0 12px">${clean.replace(/[<>&]/g, "")}</h1>\n    <p style="color:#6b7280;font-size:14px;line-height:1.6">New design. Ask the agent to draft the first screen, or edit the canvas directly.</p>\n  </div>\n</body>\n</html>\n`;
  const manifest = { version: 1, title: clean, kind: "prototype", artboards: [{ id: "index", title: "Home", file: "index.html", width: 1440, group: "Main" }] };
  if (liveDir && repo) {
    // A live folder writes straight into the design repository, so the canvas agent can keep editing it.
    await mkdir(liveDir, { recursive: true });
    await writeFile(path.join(liveDir, "index.html"), html, "utf8");
    await writeFile(path.join(liveDir, "design.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await runGit(repo, ["add", "-A", "--", path.join("designs", key, slug)]).catch(() => undefined);
    await runGit(repo, ["commit", "-q", "-m", `design: add ${key}/${slug}`, "--", path.join("designs", key, slug)]).catch(() => undefined);
    await rm(source, { recursive: true, force: true }).catch(() => undefined);
    return { key, slug, title: clean };
  }
  await writeFile(path.join(source, "index.html"), html, "utf8");
  await writeFile(path.join(source, "design.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  try {
    await library.snapshotDesign({ key, slug, sourceDir: source, title: clean });
  } finally {
    await rm(source, { recursive: true, force: true }).catch(() => undefined);
  }
  void absolute;
  return { key, slug, title: clean };
}
