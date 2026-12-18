import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { type FileHandle, open, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as schedule } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { ensureRepo } from "./repo";
import * as registry from "./registry";

/**
 * Keeps the design repository in step with the files on disk: writing a design commits its folder
 * after a short quiet period, publishing flushes first, and a configured remote is pushed to.
 *
 * The commit is local and always allowed to succeed; a push that fails is remembered and retried
 * with backoff, so a broken network never blocks design work. Commits are path-scoped to one design
 * key, and a repository-level lock keeps concurrent flushes from colliding on the index.
 */

/** How long a write waits for the next one before it is committed. */
const DEFAULT_DEBOUNCE_MS = 5_000;
let debounceMs = DEFAULT_DEBOUNCE_MS;

export interface SyncOptions {
  /** How long writes settle before the commit; shorter for tests. */
  debounceMs?: number;
}

/** Overrides the sync timing for this process; the plugin never calls it. */
export function configure(options: SyncOptions): void {
  debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
}

/** A lock older than this was left by a crashed process. */
const LOCK_STALE_MS = 120_000;
/** How long a flush waits before its one retry at the repository lock. */
const LOCK_RETRY_MS = 500;
/** Push retry delays, used in order and then staying at the last one. */
const PUSH_BACKOFF_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];
/** Files above this are left out of the design commit; a design repository is not a media store. */
const MAX_COMMIT_BYTES = 10 * 1024 * 1024;
/** Credentials never belong in a design commit, whatever their size. */
const SECRET_FILE_RE = /(?:^|\/)\.env[^/]*$|\.pem$|\.key$/i;
/** What a design flush never stages: deleted designs and half-written imports. */
const EXCLUDED_PATHS = [":(exclude,glob)**/.trash/**", ":(exclude,glob)**/.import-*/**"];

export type SyncTrigger = "debounce" | "publish" | "manual" | "retry";

export interface FlushResult {
  /** The short SHA of the commit this flush made, or null when nothing was staged. */
  commit: string | null;
  pushed: boolean;
  pendingPush: boolean;
}

export interface DesignSyncEntry {
  designKey: string;
  /** The folder relative to the repository root. */
  dir: string;
  exists: boolean;
  lastCommit: string | null;
}

export interface DesignSyncStatus {
  repo: string;
  branch: string | null;
  /** Whether `designs/` has uncommitted changes. */
  dirty: boolean;
  /** The repository's current commit. */
  lastCommit: string | null;
  pendingPush: boolean;
  /** A push could not be reconciled with the remote and needs a person. */
  needsManual: boolean;
  designs: DesignSyncEntry[];
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function git(cwd: string, args: string[], input?: string): Promise<GitResult> {
  // The project's ES2022 lib has no Promise.withResolvers, so the executor form is used here.
  return new Promise<GitResult>((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

function failure(result: GitResult, command: string): Error {
  const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
  return new Error(`git ${command} failed: ${detail}`);
}


/** Writes for the same key collapse into one flush after the quiet period. */
const timers = new Map<string, NodeJS.Timeout>();
/** Flushes for the same repository run one after another inside this process. */
const queues = new Map<string, Promise<unknown>>();
/** Push attempts per key, to walk the backoff delays. */
const pushAttempts = new Map<string, number>();
const retryTimers = new Map<string, NodeJS.Timeout>();
const needsManual = new Set<string>();

export function touch(designKey: string | null | undefined): void {
  if (!designKey || !registry.entryForKey(designKey)) return;
  clearTimeout(timers.get(designKey));
  // lib.dom's setTimeout signature (number) is what these imports see; the runtime value is a Timeout.
  const timer = schedule(() => {
    timers.delete(designKey);
    void flush(designKey, "debounce").catch(() => {});
  }, debounceMs) as unknown as NodeJS.Timeout;
  timer.unref();
  timers.set(designKey, timer);
}

/**
 * A home-screen watch covers several workspaces at once, so only the keys whose folder actually
 * changed are queued. One `git status` answers every key instead of each change re-committing all.
 */
export async function touchDirty(designKeys: readonly string[]): Promise<void> {
  const keys = [...new Set(designKeys)].filter((key) => registry.entryForKey(key));
  if (keys.length === 0) return;
  const result = await git(registry.repoPath(), ["status", "--porcelain", "--", "designs"]).catch(() => null);
  if (!result || result.code !== 0) return;
  const paths = result.stdout
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean);
  for (const key of keys) {
    const dir = `designs/${key}`;
    if (paths.some((item) => item === dir || item.startsWith(`${dir}/`))) touch(key);
  }
}

/** Commits and pushes everything still owed; called when the plugin stops. Never throws. */
export async function flushAll(trigger: SyncTrigger = "manual"): Promise<void> {
  const keys = new Set(timers.keys());
  for (const entry of registry.listEntries()) if (entry.pendingPush) keys.add(entry.designKey);
  for (const key of keys) {
    await flush(key, trigger).catch((error: unknown) => {
      console.warn(`[design-canvas] could not flush ${key} on shutdown: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

/** Test seam: how many keys still owe a retry. */
export function pendingRetries(): number {
  return retryTimers.size;
}

/** Test seam: how many keys still wait on their debounce. */
export function pendingFlushes(): number {
  return timers.size;
}

function serialize<T>(repo: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(repo) ?? Promise.resolve();
  const next = previous.then(task, task);
  queues.set(repo, next);
  const done = () => {
    if (queues.get(repo) === next) queues.delete(repo);
  };
  next.then(done, done);
  return next;
}

/** Runs `task` while holding the repository's lock, waiting briefly when another process holds it. */
async function withRepoLock<T>(repo: string, task: () => Promise<T>): Promise<T> {
  const lock = path.join(repo, ".git", "paseo-design-sync.lock");
  const first = await acquire(lock);
  if (first) return release(first, lock, task);
  await delay(LOCK_RETRY_MS);
  const second = await acquire(lock);
  if (second) return release(second, lock, task);
  throw new Error(`Another design sync is running; could not take ${lock}`);
}

async function acquire(lock: string): Promise<FileHandle | null> {
  try {
    return await open(lock, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // A crashed process leaves the lock behind; its age is the only evidence, so old ones are taken.
  try {
    const info = await stat(lock);
    if (Date.now() - info.mtimeMs < LOCK_STALE_MS) return null;
    await rm(lock, { force: true });
    return await open(lock, "wx");
  } catch {
    return null;
  }
}

async function release<T>(handle: FileHandle, lock: string, task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } finally {
    await handle.close().catch(() => {});
    await rm(lock, { force: true }).catch(() => {});
  }
}

/** Commits this design key now and, when configured, pushes. Safe to call concurrently. */
export async function flush(designKey: string, trigger: SyncTrigger = "manual"): Promise<FlushResult> {
  const pending = timers.get(designKey);
  if (pending) {
    clearTimeout(pending);
    timers.delete(designKey);
  }
  // The repository must exist before its lock does: a registry entry outlives a deleted repository.
  const repo = await ensureRepo();
  return serialize(repo, () => withRepoLock(repo, () => flushLocked(designKey, trigger)));
}

async function flushLocked(designKey: string, trigger: SyncTrigger): Promise<FlushResult> {
  const repo = registry.repoPath();
  const entry = registry.entryForKey(designKey);
  const dir = entry?.dir ?? path.join("designs", designKey);
  const absolute = path.join(repo, dir);
  let exists = false;
  try {
    exists = (await stat(absolute)).isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) {
    const settled = await maybePush(repo, designKey, false, trigger);
    return { commit: null, pushed: settled.pushed, pendingPush: settled.pendingPush };
  }

  const added = await git(repo, ["add", "-A", "--", dir, ...EXCLUDED_PATHS]);
  if (added.code !== 0) throw failure(added, `add ${dir}`);
  const listed = await git(repo, ["diff", "--cached", "--name-only", "--", dir]);
  if (listed.code !== 0) throw failure(listed, `diff --name-only ${dir}`);
  const skipped = await skipUnsuitable(repo, listed.stdout.split("\n").filter(Boolean));
  if (skipped.length > 0) {
    const removed = await git(repo, ["update-index", "--force-remove", "--", ...skipped]);
    if (removed.code !== 0) throw failure(removed, `update-index ${dir}`);
    console.warn(`[design-canvas] kept out of the design commit: ${skipped.join(", ")}`);
  }
  const staged = await git(repo, ["diff", "--cached", "--quiet", "--", dir]);
  if (staged.code > 1) throw failure(staged, `diff --cached ${dir}`);

  let commit: string | null = null;
  if (staged.code === 1) {
    const names = await git(repo, ["diff", "--cached", "--name-only", "--", dir]);
    if (names.code !== 0) throw failure(names, `diff --name-only ${dir}`);
    const message = await commitMessage(repo, dir, designKey, names.stdout.split("\n").filter(Boolean), trigger);
    const made = await git(
      repo,
      ["-c", "commit.gpgsign=false", "commit", "--no-verify", "-F", "-", "--", dir],
      message,
    );
    if (made.code !== 0) throw failure(made, `commit ${dir}`);
    const sha = await git(repo, ["rev-parse", "--short", "HEAD"]);
    if (sha.code !== 0) throw failure(sha, "rev-parse");
    commit = sha.stdout.trim();
    registry.upsertEntry({ designKey, lastCommit: commit });
    await registry.flushRegistry();
  }

  const settled = await maybePush(repo, designKey, commit !== null, trigger);
  return { commit, pushed: settled.pushed, pendingPush: settled.pendingPush };
}

/** Staged paths that must not enter the design repository: credentials and oversized blobs. */
async function skipUnsuitable(repo: string, files: string[]): Promise<string[]> {
  const skipped: string[] = [];
  for (const file of files) {
    if (SECRET_FILE_RE.test(file)) {
      skipped.push(file);
      continue;
    }
    try {
      if ((await stat(path.join(repo, file))).size > MAX_COMMIT_BYTES) skipped.push(file);
    } catch {
      // A deletion has no size to check.
    }
  }
  return skipped;
}

/** How a commit names the workspace without writing a machine's absolute path into history. */
function workspaceTag(designKey: string): string {
  const entry = registry.entryForKey(designKey);
  const id = entry?.workspaceIds[0];
  if (id) return id;
  const dir = entry?.workspaceDirs[0];
  if (dir) return createHash("sha256").update(dir).digest("hex").slice(0, 12);
  return designKey;
}

async function commitMessage(
  repo: string,
  dir: string,
  designKey: string,
  files: string[],
  trigger: SyncTrigger,
): Promise<string> {
  // Only design folders name the commit: canvas.json and the guide sit directly in the key's folder.
  const candidates = [...new Set(files.map((file) => path.relative(dir, file).split(path.sep)[0]))];
  const slugs: string[] = [];
  for (const slug of candidates) {
    if (!slug || slug.startsWith(".")) continue;
    try {
      if ((await stat(path.join(repo, dir, slug))).isDirectory()) slugs.push(slug);
    } catch {
      // A removed design folder is not staged as a design.
    }
  }
  const title = truncate((await designTitle(repo, dir, slugs)).replace(/\s+/g, " ").trim(), 72);
  const subject = (slugs.length ? `design: ${slugs.join(", ")} — ${title}` : `design: ${designKey}`).replace(/\s+/g, " ").trim();
  return [
    subject,
    "",
    `design-key: ${designKey}`,
    `workspace: ${workspaceTag(designKey)}`,
    `trigger: ${trigger}`,
    "",
  ].join("\n");
}

/** Keeps a subject readable: one long design title never dominates the log. */
function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The first staged design's title, so a commit reads like the design it holds. */
async function designTitle(repo: string, dir: string, slugs: string[]): Promise<string> {
  if (slugs.length === 0) return "canvas";
  if (slugs.length > 1) return `${slugs.length} designs`;
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(repo, dir, slugs[0]!, "design.json"), "utf8"));
    if (parsed && typeof parsed === "object" && "title" in parsed && typeof parsed.title === "string") {
      return parsed.title;
    }
  } catch {
    // A design without a readable manifest is still worth committing.
  }
  return slugs[0]!;
}

interface PushMode {
  push: "always" | "never";
}

async function pushMode(): Promise<PushMode> {
  const file = path.join(registry.paseoHome(), "plugin-data", "project-notes", "canvas-config.json");
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (parsed && typeof parsed === "object" && "push" in parsed) {
      if (parsed.push === "never" || parsed.push === false) return { push: "never" };
    }
  } catch {
    // No config means the default.
  }
  return { push: "always" };
}

async function hasOrigin(repo: string): Promise<boolean> {
  const remote = await git(repo, ["remote", "get-url", "origin"]);
  return remote.code === 0 && remote.stdout.trim() !== "";
}

async function currentBranch(repo: string): Promise<string | null> {
  const branch = await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch.code !== 0) return null;
  const name = branch.stdout.trim();
  return name && name !== "HEAD" ? name : null;
}

function setPendingPush(designKey: string, pending: boolean): void {
  const entry = registry.entryForKey(designKey);
  if (!entry || entry.pendingPush === pending) return;
  registry.upsertEntry({ designKey, pendingPush: pending });
  void registry.flushRegistry().catch(() => {});
}

function scheduleRetry(designKey: string): void {
  clearTimeout(retryTimers.get(designKey));
  const attempt = pushAttempts.get(designKey) ?? 0;
  pushAttempts.set(designKey, attempt + 1);
  const delay = PUSH_BACKOFF_MS[Math.min(attempt, PUSH_BACKOFF_MS.length - 1)];
  const timer = schedule(() => {
    retryTimers.delete(designKey);
    void flush(designKey, "retry").catch(() => {});
  }, delay) as unknown as NodeJS.Timeout;
  timer.unref();
  retryTimers.set(designKey, timer);
}

function clearRetry(designKey: string): void {
  clearTimeout(retryTimers.get(designKey));
  retryTimers.delete(designKey);
  pushAttempts.delete(designKey);
}

/** Pushes when a commit was made or an earlier push is still owed; never throws. */
async function maybePush(
  repo: string,
  designKey: string,
  newCommit: boolean,
  trigger: SyncTrigger,
): Promise<{ pushed: boolean; pendingPush: boolean }> {
  const entry = registry.entryForKey(designKey);
  const pending = entry?.pendingPush === true;
  if (!newCommit && !pending) {
    const current = pendingPushState();
    return { pushed: false, pendingPush: current };
  }
  // A key marked for a person stays put until they sync by hand; automatic retries only add noise.
  if (needsManual.has(designKey) && trigger !== "manual") {
    return { pushed: false, pendingPush: pending };
  }
  if ((await pushMode()).push === "never") {
    setPendingPush(designKey, false);
    clearRetry(designKey);
    return { pushed: false, pendingPush: false };
  }
  if (!(await hasOrigin(repo))) {
    setPendingPush(designKey, false);
    clearRetry(designKey);
    return { pushed: false, pendingPush: false };
  }
  const result = await push(repo, designKey);
  if (result.ok) {
    setPendingPush(designKey, false);
    needsManual.delete(designKey);
    clearRetry(designKey);
    return { pushed: true, pendingPush: false };
  }
  setPendingPush(designKey, true);
  // A key a person must reconcile is not retried; a manual sync is their way back.
  if (!needsManual.has(designKey)) scheduleRetry(designKey);
  return { pushed: false, pendingPush: true };
}

interface PushResult {
  ok: boolean;
}

/**
 * Pushes HEAD once. A rejected push fetches and rebases onto the remote branch once; a rebase that
 * still fails is aborted and the key is marked for a person. There is no force anywhere.
 */
async function push(repo: string, designKey: string): Promise<PushResult> {
  const first = await git(repo, ["push", "origin", "HEAD"]);
  if (first.code === 0) return { ok: true };
  if (!/rejected|non-fast-forward|fetch first|behind/i.test(`${first.stderr}\n${first.stdout}`)) return { ok: false };

  const fetched = await git(repo, ["fetch", "origin"]);
  if (fetched.code !== 0) return { ok: false };
  const branch = await currentBranch(repo);
  if (!branch) {
    needsManual.add(designKey);
    return { ok: false };
  }
  const rebased = await git(repo, ["rebase", `origin/${branch}`]);
  if (rebased.code !== 0) {
    await git(repo, ["rebase", "--abort"]);
    needsManual.add(designKey);
    return { ok: false };
  }
  const second = await git(repo, ["push", "origin", "HEAD"]);
  if (second.code === 0) {
    needsManual.delete(designKey);
    return { ok: true };
  }
  return { ok: false };
}

function pendingPushState(): boolean {
  return registry.listEntries().some((entry) => entry.pendingPush);
}

export async function status(designKey?: string): Promise<DesignSyncStatus> {
  const repo = registry.repoPath();
  const [branch, dirty, head] = await Promise.all([
    currentBranch(repo).catch(() => null),
    git(repo, ["status", "--porcelain", "--", "designs"]).catch(() => null),
    git(repo, ["rev-parse", "--short", "HEAD"]).catch(() => null),
  ]);
  const designs: DesignSyncEntry[] = [];
  for (const entry of registry.listEntries()) {
    if (entry.state === "purged") continue;
    if (designKey && entry.designKey !== designKey) continue;
    let exists = false;
    try {
      exists = (await stat(path.join(repo, entry.dir))).isDirectory();
    } catch {
      exists = false;
    }
    designs.push({ designKey: entry.designKey, dir: entry.dir, exists, lastCommit: entry.lastCommit });
  }
  const scoped = designKey ? registry.entryForKey(designKey) : null;
  const pendingPush = designKey ? scoped?.pendingPush === true : designs.length > 0 && registry.listEntries().some((entry) => entry.pendingPush);
  return {
    repo,
    branch,
    dirty: dirty?.code === 0 && dirty.stdout.trim() !== "",
    lastCommit: head?.code === 0 ? head.stdout.trim() : null,
    pendingPush,
    needsManual: designKey ? needsManual.has(designKey) : needsManual.size > 0,
    designs,
  };
}
