import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CANVAS_FILE, DESIGN_DIR } from "../../shared/canvas/design";
import { canvasRegistryFile, legacyCanvasRegistryFile } from "../design-library";

/**
 * The index from a workspace to its folder in the design repository.
 *
 * The git repository is the truth; this file only says where each workspace's designs live, so it
 * can be rebuilt by walking the repository. It is read synchronously (designRoot is a sync function
 * used everywhere) from a cache reloaded when the file changes, and written through tmp+rename.
 */

export type RegistryState = "active" | "purged";
export type RegistryKind = "note" | "workspace";

export interface RegistryEntry {
  designKey: string;
  kind: RegistryKind;
  noteId: string | null;
  /** Relative to the repository root. */
  dir: string;
  workspaceIds: string[];
  workspaceDirs: string[];
  /** The agent that created each design, by slug. */
  agents: Record<string, string>;
  state: RegistryState;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt: string;
  lastCommit: string | null;
  /** A commit could not be pushed; the next flush retries it. */
  pendingPush: boolean;
}

export interface RegistryFile {
  version: 1;
  repo: string;
  updatedAt: string;
  entries: Record<string, RegistryEntry>;
}

export interface UpsertPatch {
  designKey: string;
  kind?: RegistryKind;
  noteId?: string | null;
  workspaceIds?: readonly string[];
  workspaceDirs?: readonly string[];
  agents?: Record<string, string>;
  state?: RegistryState;
  lastCommit?: string | null;
  pendingPush?: boolean;
}

const ZERO_STAMP = "\u0000";

/** A note's directory is its id; a workspace without a note is named by a path digest. */
const NOTE_KEY_RE = /^note-[0-9a-f-]{36}$/;
const WORKSPACE_KEY_RE = /^ws-[0-9a-f]{12}$/;
const DESIGN_DIR_RE = /^designs\/(?:note-[0-9a-f-]{36}|ws-[0-9a-f]{12}|reports)$/;
/** The reserved design key of the report library; reports live in designs/reports/<slug>. */
export const REPORT_LIBRARY_KEY = "reports";

/** The one place that decides whether a registry key may be used in a path. */
export function isValidDesignKey(designKey: string): boolean {
  return NOTE_KEY_RE.test(designKey) || WORKSPACE_KEY_RE.test(designKey) || designKey === REPORT_LIBRARY_KEY;
}

/** The one place that decides whether a registry folder may be used in a path. */
export function isValidDesignDir(dir: string): boolean {
  return DESIGN_DIR_RE.test(dir);
}

/** The folder a key owns, relative to the repository root. */
export function designDirFor(designKey: string): string {
  if (!isValidDesignKey(designKey)) throw new Error(`Invalid design key: ${designKey}`);
  return `designs/${designKey}`;
}

export function paseoHome(env: Record<string, string | undefined> = process.env): string {
  const configured = env.PASEO_HOME?.trim();
  return configured || path.join(homedir(), ".paseo");
}

/** Where the design repository is configured to be: the environment, else this plugin's data folder. */
function repoRoot(): string {
  const configured = process.env.PASEO_DESIGN_REPO?.trim();
  return configured || path.join(paseoHome(), "plugin-data", "project-notes", "designs-workspace");
}

/** This plugin owns the registry; the old design-canvas file is only read as a compatibility fallback. */
export function registryFile(env: Record<string, string | undefined> = process.env): string {
  return canvasRegistryFile(env);
}

/** The legacy design-canvas index, read only when the primary file does not exist. */
export function legacyRegistryFile(env: Record<string, string | undefined> = process.env): string {
  return legacyCanvasRegistryFile(env);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];
}

function stringMap(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) if (typeof item === "string") out[key] = item;
  return out;
}

const reported = new Set<string>();

function reportOnce(message: string): void {
  if (reported.has(message)) return;
  reported.add(message);
  console.warn(`[design-canvas] ${message}`);
}

function reject(reason: string): null {
  reportOnce(`ignoring registry entry: ${reason}`);
  return null;
}

/**
 * A workspace folder must be absolute, must not be the filesystem root, and must not contain the
 * design repository: a workspace is somewhere designs are read from, never a folder above the repo.
 */
function isUsableWorkspaceDir(dir: string): boolean {
  if (!path.isAbsolute(dir)) return false;
  const resolved = path.resolve(dir);
  if (resolved === path.parse(resolved).root) return false;
  return !contains(resolved, path.resolve(repoPath()));
}

function workspaceDirList(designKey: string, value: unknown): string[] {
  const kept: string[] = [];
  for (const dir of stringList(value)) {
    if (isUsableWorkspaceDir(dir)) kept.push(dir);
    else reportOnce(`ignoring workspace folder "${dir}" of ${designKey}`);
  }
  return kept;
}

function coerceEntry(designKey: string, value: unknown): RegistryEntry | null {
  if (!isObject(value)) return null;
  if (!isValidDesignKey(designKey)) return reject(`invalid design key "${designKey}"`);
  // The key alone decides the folder; a recorded folder that differs is repaired, never honoured.
  const dir = designDirFor(designKey);
  const recorded = typeof value.dir === "string" && value.dir.trim() ? value.dir.trim() : dir;
  if (recorded !== dir) reportOnce(`design folder "${recorded}" of ${designKey} normalized to "${dir}"`);
  const state: RegistryState = value.state === "purged" ? "purged" : "active";
  const kind: RegistryKind = value.kind === "note" ? "note" : "workspace";
  const note = typeof value.noteId === "string" && value.noteId ? value.noteId : null;
  const time = typeof value.updatedAt === "string" ? value.updatedAt : new Date().toISOString();
  return {
    designKey,
    kind,
    noteId: note,
    dir,
    workspaceIds: stringList(value.workspaceIds),
    workspaceDirs: workspaceDirList(designKey, value.workspaceDirs),
    agents: stringMap(value.agents),
    state,
    createdAt: typeof value.createdAt === "string" ? value.createdAt : time,
    updatedAt: time,
    lastOpenedAt: typeof value.lastOpenedAt === "string" ? value.lastOpenedAt : time,
    lastCommit: typeof value.lastCommit === "string" ? value.lastCommit : null,
    pendingPush: value.pendingPush === true,
  };
}

function coerceRegistry(value: unknown): RegistryFile | null {
  if (!isObject(value) || !isObject(value.entries)) return null;
  const entries: Record<string, RegistryEntry> = {};
  for (const [key, entry] of Object.entries(value.entries)) {
    const parsed = coerceEntry(key, entry);
    if (parsed) entries[key] = parsed;
  }
  return {
    version: 1,
    repo: repoRoot(),
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date().toISOString(),
    entries,
  };
}

/** A change to the file's identity: writing it anew leaves another mtime and size. */
function stampOf(file: string): string {
  try {
    const info = statSync(file);
    return `${file}:${info.mtimeMs}:${info.size}`;
  } catch {
    return `${file}:missing`;
  }
}

let stamped = ZERO_STAMP;
let loadedData: RegistryFile | null = null;
let loadedError: string | null = null;

function load(): void {
  const primary = registryFile();
  let file = primary;
  try { statSync(primary); } catch {
    try { statSync(legacyRegistryFile()); file = legacyRegistryFile(); } catch { /* neither exists */ }
  }
  const stamp = stampOf(file);
  if (stamp === stamped) return;
  stamped = stamp;
  loadedData = null;
  loadedError = null;
  canonicalCache.clear();
  if (stamp.endsWith(":missing")) return;
  try {
    const parsed = coerceRegistry(JSON.parse(readFileSync(file, "utf8")));
    loadedData = parsed;
    if (!parsed) loadedError = `${file} is not a design registry`;
  } catch (error) {
    loadedError = error instanceof Error ? error.message : String(error);
  }
}

/** Entries written in this process but not yet flushed, overlaid on the file's. */
const pending = new Map<string, RegistryEntry>();

function entries(): Record<string, RegistryEntry> {
  load();
  if (pending.size === 0) return loadedData?.entries ?? {};
  return { ...(loadedData?.entries ?? {}), ...Object.fromEntries(pending) };
}

/**
 * The repository's only location: the configured one. The registry's `repo` field is written for
 * display, but a recorded location never decides where files are read or written.
 */
export function repoPath(): string {
  return repoRoot();
}

export function entryForKey(designKey: string): RegistryEntry | null {
  if (pending.has(designKey)) return pending.get(designKey) ?? null;
  return entries()[designKey] ?? null;
}

/** Resolves symlinks; paths that no longer exist (an archived workspace) resolve as written. */
function canonical(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function contains(base: string, target: string): boolean {
  if (base === target) return true;
  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  return target.startsWith(prefix);
}

const canonicalCache = new Map<string, string>();

function canonicalCached(dir: string): string {
  const cached = canonicalCache.get(dir);
  if (cached !== undefined) return cached;
  const resolved = canonical(dir);
  if (canonicalCache.size > 512) canonicalCache.clear();
  canonicalCache.set(dir, resolved);
  return resolved;
}

/**
 * Every active entry whose workspace is this directory or the closest ancestor of it, newest first.
 * Several keys may share one workspace folder (a reused Space); `key` narrows the result to one key.
 */
export function entriesForDir(dir: string, designKey?: string): RegistryEntry[] {
  const target = canonicalCached(dir);
  const candidates = Object.values(entries()).filter(
    (entry) => entry.state !== "purged" && (designKey === undefined || entry.designKey === designKey),
  );
  const exact = candidates.filter((entry) =>
    entry.workspaceDirs.some((candidate) => canonicalCached(candidate) === target),
  );
  if (exact.length > 0) return exact.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // Otherwise the closest registered folder above the target owns it (an agent's cwd is a subfolder).
  let best: RegistryEntry[] = [];
  let bestLength = -1;
  for (const entry of candidates) {
    for (const candidate of entry.workspaceDirs) {
      const base = canonicalCached(candidate);
      if (base === target || !contains(base, target)) continue;
      if (base.length > bestLength) {
        best = [entry];
        bestLength = base.length;
      } else if (base.length === bestLength && !best.includes(entry)) {
        best.push(entry);
      }
    }
  }
  return best.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * The entry whose workspace is this directory or the closest ancestor of it, since an agent's cwd
 * can be a folder inside the workspace. With `key`, only that key is considered; without it the
 * most recently updated entry is returned (callers that must refuse an ambiguous shared folder use
 * `entriesForDir`).
 */
export function entryForDir(dir: string, designKey?: string): RegistryEntry | null {
  return entriesForDir(dir, designKey)[0] ?? null;
}

/**
 * Whether this workspace uses the canvas. With `key`, checks that key's design folder. Without,
 * only an unambiguous single-key folder answers; a folder shared by several keys is ambiguous.
 */
export function isInitializedForWorkspace(dir: string, designKey?: string): boolean {
  if (designKey !== undefined) {
    const entry = entryForDir(dir, designKey);
    if (entry) {
      try {
        return statSync(path.join(repoPath(), entry.dir)).isDirectory();
      } catch {
        return false;
      }
    }
    if (entriesForDir(dir).length > 0) return false;
    try {
      return statSync(path.join(dir, DESIGN_DIR, CANVAS_FILE)).isFile();
    } catch {
      return false;
    }
  }
  const matches = entriesForDir(dir);
  if (matches.length === 1) {
    try {
      return statSync(path.join(repoPath(), matches[0]!.dir)).isDirectory();
    } catch {
      return false;
    }
  }
  if (matches.length > 1) return false;
  try {
    return statSync(path.join(dir, DESIGN_DIR, CANVAS_FILE)).isFile();
  } catch {
    return false;
  }
}

export function listEntries(): RegistryEntry[] {
  return Object.values(entries()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function status(): { file: string; repo: string; error: string | null; entries: RegistryEntry[] } {
  load();
  return { file: registryFile(), repo: repoPath(), error: loadedError, entries: listEntries() };
}

/** Records an entry: merged with what is known, then flushed after a short pause. */
export function upsertEntry(patch: UpsertPatch): RegistryEntry {
  if (!isValidDesignKey(patch.designKey)) throw new Error(`Invalid design key: ${patch.designKey}`);
  const now = new Date().toISOString();
  const current = entryForKey(patch.designKey);
  const workspaceIds = stringList([...(current?.workspaceIds ?? []), ...(patch.workspaceIds ?? [])]);
  const workspaceDirs = stringList([...(current?.workspaceDirs ?? []), ...(patch.workspaceDirs ?? [])]);
  const entry: RegistryEntry = {
    designKey: patch.designKey,
    kind: patch.kind ?? current?.kind ?? "workspace",
    noteId: patch.noteId !== undefined ? patch.noteId : (current?.noteId ?? null),
    dir: designDirFor(patch.designKey),
    workspaceIds: [...new Set(workspaceIds)],
    workspaceDirs: [...new Set(workspaceDirs.map((item) => path.resolve(item)))],
    agents: { ...(current?.agents ?? {}), ...(patch.agents ?? {}) },
    state: patch.state ?? current?.state ?? "active",
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
    lastOpenedAt: now,
    lastCommit: patch.lastCommit !== undefined ? patch.lastCommit : (current?.lastCommit ?? null),
    pendingPush: patch.pendingPush !== undefined ? patch.pendingPush : (current?.pendingPush ?? false),
  };
  pending.set(entry.designKey, entry);
  canonicalCache.clear();
  scheduleFlush();
  return entry;
}

/** Remembers which agent created which design. */
export function setAgents(designKey: string, agents: Record<string, string>): RegistryEntry | null {
  if (!entryForKey(designKey)) return null;
  return upsertEntry({ designKey, agents });
}

/**
 * Records that this key uses a workspace folder. Several keys may share one folder, so claiming
 * never removes the folder from another key; it only updates this key's own entry.
 */
export function claimWorkspaceDir(designKey: string, dir: string): void {
  const entry = entryForKey(designKey);
  if (!entry) return;
  const resolved = path.resolve(dir);
  const target = canonicalCached(resolved);
  if (entry.workspaceDirs.some((item) => canonicalCached(item) === target)) return;
  pending.set(designKey, {
    ...entry,
    workspaceDirs: [...entry.workspaceDirs, resolved],
    updatedAt: new Date().toISOString(),
  });
  canonicalCache.clear();
  scheduleFlush();
}

let flushTimer: ReturnType<typeof setTimeout> | null = null;
let chain: Promise<void> = Promise.resolve();

function scheduleFlush(delay = 400): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushRegistry().catch(() => {});
  }, delay);
}

/** Writes pending entries now, in order with every earlier flush. */
export function flushRegistry(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  chain = chain.then(writePending, writePending);
  return chain;
}

async function writePending(): Promise<void> {
  if (pending.size === 0) return;
  const batch = new Map(pending);
  pending.clear();
  try {
    const file = registryFile();
    let current: RegistryFile | null = null;
    try {
      current = coerceRegistry(JSON.parse(readFileSync(file, "utf8")));
      if (!current) throw new Error(`${file} is not a design registry`);
    } catch (error) {
      current = null;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Keep the unreadable file: the entries it held may still be recovered by hand.
        try {
          renameSync(file, `${file}.bad-${Date.now()}`);
        } catch {
          // No file to keep.
        }
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // First write: carry over entries from the legacy registry without modifying it.
        try {
          current = coerceRegistry(JSON.parse(readFileSync(legacyRegistryFile(), "utf8")));
        } catch {
          current = null;
        }
      }
    }
    const entries = { ...(current?.entries ?? {}) };
    for (const [key, entry] of batch) entries[key] = entry;
    const data: RegistryFile = { version: 1, repo: repoRoot(), updatedAt: new Date().toISOString(), entries };
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(temporary, file);
    stamped = ZERO_STAMP;
    loadedData = null;
    loadedError = null;
  } catch (error) {
    // The entries stay readable in memory and are retried, so a full disk does not break the canvas.
    for (const [key, entry] of batch) if (!pending.has(key)) pending.set(key, entry);
    loadedError = error instanceof Error ? error.message : String(error);
    scheduleFlush(2000);
  }
}
