import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import type { LaunchRecord } from "../shared/launch";
import { isInternalOrManagedPath } from "./auto-project";
import { fetchDaemonWorkspace } from "./daemon-rpc";
import { withTimeout } from "./timeout";

const execFileAsync = promisify(execFile);

/** Default hard timeout for read-only git archive safety probes (ms). */
export const GIT_GATE_TIMEOUT_MS = 8_000;
const GIT_MAX_BUFFER_BYTES = 1024 * 1024;
const PASEO_LOOKUP_TIMEOUT_MS = 2_500;
const GIT_GATE_CACHE_TTL_MS = 5_000;
const gitGateExecLimit = pLimit(6);

interface GitGateCacheEntry {
  result: GitWorkspaceCheckResult;
  expiresAt: number;
  watchPaths: string[];
  fingerprint: string;
}

const gitGateCache = new LRUCache<string, GitGateCacheEntry>({ max: 256 });
const gitGateInFlight = new Map<string, Promise<GitWorkspaceCheckResult>>();

export function clearGitGateCache(): void {
  gitGateCache.clear();
  gitGateInFlight.clear();
}

async function computeWatchPathsFingerprint(paths: readonly string[]): Promise<string> {
  const parts = await Promise.all(
    paths.map(async target => {
      try {
        const info = await stat(target, { bigint: true });
        return `${target}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.nlink}`;
      } catch {
        return `${target}:-`;
      }
    }),
  );
  return parts.join("|");
}

function buildGitWatchPaths(
  resolvedCwd: string,
  resolvedGitDir: string | null,
  resolvedGitCommonDir: string | null,
  branch: string | null,
  compareRef: string | null,
): string[] {
  const paths = new Set<string>([resolvedCwd]);
  if (!resolvedGitDir) {
    paths.add(path.join(resolvedCwd, ".git"));
    return [...paths];
  }
  const common = resolvedGitCommonDir ?? resolvedGitDir;
  paths.add(resolvedGitDir);
  paths.add(path.join(resolvedGitDir, "HEAD"));
  paths.add(path.join(resolvedGitDir, "index"));
  paths.add(path.join(common, "packed-refs"));
  paths.add(path.join(common, "refs", "stash"));
  paths.add(path.join(common, "refs", "heads"));
  paths.add(path.join(common, "refs", "heads", "main"));
  paths.add(path.join(common, "refs", "heads", "master"));
  paths.add(path.join(common, "refs", "remotes", "origin"));
  paths.add(path.join(common, "refs", "remotes", "origin", "HEAD"));
  paths.add(path.join(common, "refs", "remotes", "origin", "main"));
  paths.add(path.join(common, "refs", "remotes", "origin", "master"));
  if (branch && branch !== "HEAD") {
    paths.add(path.join(common, "refs", "heads", branch));
    paths.add(path.join(common, "refs", "remotes", "origin", branch));
  }
  if (compareRef && !compareRef.includes("..")) {
    if (compareRef.includes("/")) {
      paths.add(path.join(common, "refs", "remotes", compareRef));
    } else {
      paths.add(path.join(common, "refs", "heads", compareRef));
    }
  }
  return [...paths];
}

function isStrictParentDir(parentDir: string, childDir: string): boolean {
  const rel = path.relative(parentDir, childDir);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export interface GitWorkspaceCheckResult {
  isGitRepo: boolean;
  isLinkedWorktree: boolean;
  clean: boolean;
  timedOut?: boolean;
  cwd: string;
  branch: string | null;
  dirtyFiles: string[];
  untrackedFiles: string[];
  unpushedCommits: string[];
  compareRef: string | null;
  stashCount: number;
  stashes: string[];
  reasons: string[];
  error?: string | null;
}

export interface PaseoAgentSnapshotLike {
  id?: string | null;
  workspaceId?: string | null;
  cwd?: string | null;
  title?: string | null;
  status?: string | null;
  archivedAt?: string | null;
  activeTurn?: unknown;
  pendingPermissions?: unknown[];
  pendingPermissionCount?: number;
}

export interface PaseoArchiveCheckHost {
  workspaces?: {
    list?: (opts?: unknown) => Promise<{
      entries?: Array<{
        id: string;
        projectId?: string | null;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
      }>;
    }>;
    ref?: (id: string) => {
      directory?: string | null;
      current?: () => {
        projectId?: string | null;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
      } | null;
      refresh?: () => Promise<{
        projectId?: string | null;
        workspaceDirectory?: string | null;
        directory?: string | null;
        projectRootPath?: string | null;
      } | null | undefined>;
    } | null | undefined;
  };
  agents?: {
    list?: (opts?: unknown) => Promise<{
      entries?: Array<{
        agent: {
          id: string;
          workspaceId?: string | null;
          cwd?: string | null;
          title?: string | null;
          status?: string | null;
          archivedAt?: string | null;
          activeTurn?: unknown;
          pendingPermissions?: unknown[];
          pendingPermissionCount?: number;
        };
      }>;
    }>;
    ref?: (id: string) => {
      current?: () => PaseoAgentSnapshotLike | { agent?: PaseoAgentSnapshotLike | null; project?: unknown } | null | undefined;
      refresh?: () => Promise<PaseoAgentSnapshotLike | { agent?: PaseoAgentSnapshotLike | null; project?: unknown } | null | undefined>;
    } | null | undefined;
  };
}

export interface ResolveWorkspaceCwdOptions {
  candidateAgentIds?: readonly string[];
  fetchWorkspace?: (id: string) => Promise<{
    workspaceDirectory?: string | null;
    directory?: string | null;
    projectRootPath?: string | null;
    projectId?: string | null;
    archivedAt?: string | null;
  } | null>;
}

export interface ResolvedWorkspaceCwd {
  cwd: string | null;
  projectId: string | null;
  found: boolean;
  lookupFailed: boolean;
  hasLookupCapability: boolean;
  error?: string | null;
}

export interface WorkspaceArchiveSafetyInput {
  workspaceId: string;
  cwd?: string | null;
  bound?: boolean;
  paseo?: PaseoArchiveCheckHost;
  records?: readonly LaunchRecord[];
  candidateAgentIds?: readonly string[];
  /** Optional git probe override for deterministic unit testing. */
  checkGit?: (cwd: string) => Promise<GitWorkspaceCheckResult>;
  /** Check whether any non-archived agent in this workspace has an active turn or pending permission (default true). */
  checkActiveTurns?: boolean;
  timeoutMs?: number;
}

export interface WorkspaceArchiveSafetyResult {
  safe: boolean;
  workspaceId: string;
  cwd: string | null;
  bound: boolean;
  activeTurnAgents: Array<{ agentId: string; status: string; title: string | null }>;
  git: GitWorkspaceCheckResult | null;
  reasons: string[];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
    return error.message;
  }
  return String(error ?? "unknown error");
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; killed?: unknown; signal?: unknown; message?: unknown };
  if (e.code === "ETIMEDOUT" || e.killed === true) return true;
  if (typeof e.message === "string" && /timed?\s*out/i.test(e.message)) return true;
  return false;
}

function isNotGitRepoError(error: unknown): boolean {
  const msg = errorMessage(error);
  return /not a git repository/i.test(msg) || /must be run in a work tree/i.test(msg);
}

function cleanWorkspacePath(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("pn:")) return null;
  return trimmed;
}

function unwrapAgentSnapshot(snap: unknown): PaseoAgentSnapshotLike | null {
  if (!snap || typeof snap !== "object") return null;
  if ("agent" in snap) {
    const inner = (snap as { agent?: unknown }).agent;
    return inner && typeof inner === "object" ? (inner as PaseoAgentSnapshotLike) : null;
  }
  return snap as PaseoAgentSnapshotLike;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

async function runGit(cwd: string, args: readonly string[], timeoutMs: number): Promise<string> {
  const remainingMs = Math.floor(timeoutMs);
  if (remainingMs <= 0) {
    const err = new Error("Git safety probe timed out");
    (err as { code?: string }).code = "ETIMEDOUT";
    throw err;
  }
  const { stdout } = await gitGateExecLimit(() =>
    execFileAsync(
      "git",
      ["-c", "core.quotepath=false", "-c", "color.ui=false", ...args],
      {
        cwd,
        timeout: remainingMs,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        env: gitEnv(),
        encoding: "utf8",
      },
    ),
  );
  return stdout;
}

async function gitRefExists(cwd: string, ref: string, remaining: () => number): Promise<boolean> {
  try {
    await runGit(cwd, ["rev-parse", "--verify", "--quiet", ref], remaining());
    return true;
  } catch (error) {
    if (isTimeoutError(error)) throw error;
    return false;
  }
}

function splitNonEmptyLines(raw: string): string[] {
  return raw
    .split("\n")
    .map(line => line.replace(/\r$/, ""))
    .filter(line => line.length > 0);
}

function emptyNonGitResult(cwd: string): GitWorkspaceCheckResult {
  return {
    isGitRepo: false,
    isLinkedWorktree: false,
    clean: true,
    timedOut: false,
    cwd,
    branch: null,
    dirtyFiles: [],
    untrackedFiles: [],
    unpushedCommits: [],
    compareRef: null,
    stashCount: 0,
    stashes: [],
    reasons: [],
    error: null,
  };
}

function stashBelongsToBranch(stashLine: string, branch: string): boolean {
  // Standard `git stash list --format=%gd: %s` format:
  // `stash@{0}: WIP on <branch>: <sha> <msg>` or `stash@{0}: On <branch>: <custom msg>`
  const re = new RegExp(`(?:^|:\\s+)(?:WIP on|On)\\s+${escapeRegExp(branch)}:`);
  return re.test(stashLine);
}

/**
 * Deterministic read-only Git safety probe executed via `execFile("git", [...])` (zero shell interpolation).
 * - Non-git directories (e.g. `managed_directory` planning Spaces) return `{ isGitRepo: false, clean: true, reasons: [] }`.
 * - Git directories check:
 *   1) `git status --porcelain=v1 -unormal` (separating tracked dirty changes vs untracked entries without blowing buffers on huge untracked trees);
 *   2) unpushed / unmerged local commits:
 *      - For linked worktrees or detached HEAD: first checks whether `HEAD` is already contained in ANY other local branch (`refs/heads`) or ANY remote tracking branch (`refs/remotes`) — if so, removing the worktree loses zero commits.
 *      - Only when truly unmerged/unpushed does it list commits via `@{u}..HEAD`, remote baselines (`origin/HEAD`, `origin/main`, `origin/master`), local baselines (`main`, `master`), or `HEAD` fallback (never silently dropping sole local commits);
 *      - Properly handles unborn branches (fresh `git init` with zero commits).
 *   3) `git stash list`: for linked worktrees, ignores unrelated stashes stored in the main repo's common `.git/refs/stash` (which removing a worktree never deletes), flagging only stashes explicitly referencing the current worktree's branch; for non-linked main repos, flags any stash.
 * - Strictly honors the total timeout deadline and fails closed (`clean: false`, `timedOut: true`) on timeout or unexpected error.
 */
export async function checkGitWorkspaceClean(
  cwd: string | null | undefined,
  options: { timeoutMs?: number; bypassCache?: boolean } = {},
): Promise<GitWorkspaceCheckResult> {
  const trimmed = typeof cwd === "string" ? cwd.trim() : "";
  if (!trimmed || trimmed.startsWith("pn:")) {
    return emptyNonGitResult(trimmed);
  }

  const resolvedTrimmed = path.resolve(trimmed);
  const totalTimeout = options.timeoutMs ?? GIT_GATE_TIMEOUT_MS;
  const useCache = !options.bypassCache && totalTimeout > 0;

  if (useCache) {
    const cached = gitGateCache.get(resolvedTrimmed);
    if (cached && Date.now() < cached.expiresAt) {
      const currentFp = await computeWatchPathsFingerprint(cached.watchPaths);
      if (currentFp === cached.fingerprint) {
        if (!cached.result.isGitRepo) {
          return cached.result;
        }
        // Always verify working-tree dirtiness with one fast `git status` so nested in-place file edits
        // (which do not update root or `.git/index` mtime) are never masked by the 5s cache, while still
        // skipping all 5-9 expensive ref/branch/unpushed/stash probes when the status & git refs match.
        try {
          const statusOut = await runGit(trimmed, ["status", "--porcelain=v1", "-unormal"], Math.min(totalTimeout, 1_500));
          const liveDirty: string[] = [];
          const liveUntracked: string[] = [];
          for (const line of splitNonEmptyLines(statusOut)) {
            if (line.startsWith("?? ")) liveUntracked.push(line.slice(3).trim());
            else if (line.length >= 4) liveDirty.push(line.slice(3).trim());
          }
          const sameFiles =
            liveDirty.length === cached.result.dirtyFiles.length &&
            liveUntracked.length === cached.result.untrackedFiles.length &&
            liveDirty.every((f, idx) => f === cached.result.dirtyFiles[idx]) &&
            liveUntracked.every((f, idx) => f === cached.result.untrackedFiles[idx]);
          if (sameFiles) {
            return cached.result;
          }
        } catch {
          /* fall through to full probe on error */
        }
      }
      gitGateCache.delete(resolvedTrimmed);
    }
    const existing = gitGateInFlight.get(resolvedTrimmed);
    if (existing) return existing;
  }

  const probe = (async (): Promise<GitWorkspaceCheckResult> => {
    const { result, gitDir, gitCommonDir } = await probeGitWorkspaceCleanUncached(trimmed, resolvedTrimmed, totalTimeout);
    if (useCache && !result.timedOut && !result.error) {
      const watchPaths = buildGitWatchPaths(resolvedTrimmed, gitDir, gitCommonDir, result.branch, result.compareRef);
      const fingerprint = await computeWatchPathsFingerprint(watchPaths);
      gitGateCache.set(resolvedTrimmed, {
        result,
        expiresAt: Date.now() + GIT_GATE_CACHE_TTL_MS,
        watchPaths,
        fingerprint,
      });
    }
    return result;
  })();

  if (!useCache) return probe;

  gitGateInFlight.set(resolvedTrimmed, probe);
  try {
    return await probe;
  } finally {
    if (gitGateInFlight.get(resolvedTrimmed) === probe) {
      gitGateInFlight.delete(resolvedTrimmed);
    }
  }
}

async function probeGitWorkspaceCleanUncached(
  trimmed: string,
  resolvedTrimmed: string,
  totalTimeout: number,
): Promise<{ result: GitWorkspaceCheckResult; gitDir: string | null; gitCommonDir: string | null }> {
  try {
    const info = await stat(trimmed);
    if (!info.isDirectory()) return { result: emptyNonGitResult(trimmed), gitDir: null, gitCommonDir: null };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { result: emptyNonGitResult(trimmed), gitDir: null, gitCommonDir: null };
    }
    const detail = errorMessage(error);
    return {
      gitDir: null,
      gitCommonDir: null,
      result: {
        isGitRepo: true,
        isLinkedWorktree: false,
        clean: false,
        timedOut: false,
        cwd: trimmed,
        branch: null,
        dirtyFiles: [],
        untrackedFiles: [],
        unpushedCommits: [],
        compareRef: null,
        stashCount: 0,
        stashes: [],
        reasons: [`Unable to inspect workspace directory: ${detail}`],
        error: detail,
      },
    };
  }

  const deadline = Date.now() + totalTimeout;
  const remaining = () => deadline - Date.now();

  // 0. Detect worktree status, linked worktree vs main repo, and repo top-level in a single git invocation.
  let insideWorkTree = false;
  let isLinkedWorktree = false;
  let topLevel = "";
  let resolvedGitDir: string | null = null;
  let resolvedGitCommonDir: string | null = null;
  try {
    const out = await runGit(
      trimmed,
      ["rev-parse", "--is-inside-work-tree", "--git-dir", "--git-common-dir", "--show-toplevel"],
      remaining(),
    );
    const lines = splitNonEmptyLines(out);
    insideWorkTree = lines[0]?.trim() === "true";
    const gitDir = lines[1]?.trim() ?? "";
    const gitCommonDir = lines[2]?.trim() ?? "";
    topLevel = lines[3]?.trim() ?? "";
    if (insideWorkTree && gitDir) {
      resolvedGitDir = path.resolve(trimmed, gitDir);
      resolvedGitCommonDir = gitCommonDir && gitCommonDir !== "--git-common-dir"
        ? path.resolve(trimmed, gitCommonDir)
        : resolvedGitDir;
      isLinkedWorktree = resolvedGitDir !== resolvedGitCommonDir;
    }
  } catch (error) {
    if (isNotGitRepoError(error)) {
      return { result: emptyNonGitResult(trimmed), gitDir: null, gitCommonDir: null };
    }
    const detail = errorMessage(error);
    const timedOut = isTimeoutError(error);
    return {
      gitDir: null,
      gitCommonDir: null,
      result: {
        isGitRepo: true,
        isLinkedWorktree: false,
        clean: false,
        timedOut,
        cwd: trimmed,
        branch: null,
        dirtyFiles: [],
        untrackedFiles: [],
        unpushedCommits: [],
        compareRef: null,
        stashCount: 0,
        stashes: [],
        reasons: [timedOut ? `Git safety probe timed out after ${totalTimeout}ms` : `Git repository check failed: ${detail}`],
        error: detail,
      },
    };
  }

  if (!insideWorkTree) {
    return { result: emptyNonGitResult(trimmed), gitDir: null, gitCommonDir: null };
  }

  // P0-8: Prevent `$HOME/.git` or parent dotfile repositories from poisoning managed/internal workspaces.
  if (topLevel && topLevel !== "--show-toplevel") {
    const resolvedTop = path.resolve(trimmed, topLevel);
    const canonicalTrimmed = await realpath(trimmed).catch(() => resolvedTrimmed);
    if (resolvedTop !== resolvedTrimmed && resolvedTop !== canonicalTrimmed) {
      const resolvedHome = path.resolve(homedir());
      const canonicalHome = await realpath(resolvedHome).catch(() => resolvedHome);
      const topIsHome = resolvedTop === resolvedHome || resolvedTop === canonicalHome;
      const topIsStrictParent =
        isStrictParentDir(resolvedTop, resolvedTrimmed)
        || isStrictParentDir(resolvedTop, canonicalTrimmed);
      if (topIsHome || (isInternalOrManagedPath(trimmed) && topIsStrictParent)) {
        return { result: emptyNonGitResult(trimmed), gitDir: null, gitCommonDir: null };
      }
    }
  }

  const dirtyFiles: string[] = [];
  const untrackedFiles: string[] = [];
  let unpushedCommits: string[] = [];
  let compareRef: string | null = null;
  let stashCount = 0;
  let stashes: string[] = [];
  let branch: string | null = null;
  const reasons: string[] = [];

  try {
    // 1. Working tree status (`-unormal` keeps output bounded for large untracked directories).
    const statusOut = await runGit(trimmed, ["status", "--porcelain=v1", "-unormal"], remaining());
    for (const line of splitNonEmptyLines(statusOut)) {
      if (line.length < 3) continue;
      const xy = line.slice(0, 2);
      const filePath = line.slice(3);
      if (xy === "??") untrackedFiles.push(filePath);
      else dirtyFiles.push(filePath);
    }

    // 2. Unpushed / unmerged local commits (unborn branch with no HEAD commit cleanly skips commit diffing).
    const hasHead = await gitRefExists(trimmed, "HEAD", remaining);
    if (hasHead) {
      branch = await runGit(trimmed, ["rev-parse", "--abbrev-ref", "HEAD"], remaining())
        .then(s => s.trim() || null)
        .catch(err => {
          if (isTimeoutError(err)) throw err;
          return null;
        });
      const isDetachedHead = !branch || branch === "HEAD";

      const findUnmergedCommits = async (): Promise<{ ref: string; commits: string[] }> => {
        const upstream = await runGit(trimmed, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], remaining())
          .then(s => s.trim() || null)
          .catch(err => {
            if (isTimeoutError(err)) throw err;
            return null;
          });
        if (upstream) {
          const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "50", "@{u}..HEAD"], remaining());
          return { ref: upstream, commits: splitNonEmptyLines(logOut) };
        }
        const remoteBaselines = ["origin/HEAD", "origin/main", "origin/master"] as const;
        for (const candidate of remoteBaselines) {
          if (await gitRefExists(trimmed, candidate, remaining)) {
            const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "50", `${candidate}..HEAD`], remaining());
            const commits = splitNonEmptyLines(logOut);
            if (commits.length > 0) return { ref: candidate, commits };
            return { ref: candidate, commits: [] };
          }
        }
        const localBaselines = ["main", "master"] as const;
        for (const candidate of localBaselines) {
          if (branch !== candidate && await gitRefExists(trimmed, `refs/heads/${candidate}`, remaining)) {
            const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "50", `${candidate}..HEAD`], remaining());
            return { ref: candidate, commits: splitNonEmptyLines(logOut) };
          }
        }
        const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "20", "HEAD"], remaining());
        return { ref: "no-upstream-or-baseline", commits: splitNonEmptyLines(logOut) };
      };

      if (isLinkedWorktree || isDetachedHead) {
        // P0-4: For linked worktrees / detached HEAD, FIRST check if HEAD is already contained by ANY other
        // local branch (`refs/heads`) or ANY remote tracking branch (`refs/remotes`). If so, archiving/removing
        // this worktree can NEVER lose any commit.
        const containingRefs = await runGit(
          trimmed,
          ["for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/heads", "refs/remotes"],
          remaining(),
        ).then(splitNonEmptyLines);

        const safeRef = containingRefs.find(fullRef => {
          if (fullRef.startsWith("refs/remotes/")) return true;
          if (fullRef.startsWith("refs/heads/")) {
            const localName = fullRef.slice("refs/heads/".length);
            return isDetachedHead || localName !== branch;
          }
          return false;
        });

        if (safeRef) {
          compareRef = safeRef.replace(/^refs\/(?:heads|remotes)\//, "");
          unpushedCommits = [];
        } else {
          // HEAD is truly isolated (not contained in any other local or remote branch).
          const found = await findUnmergedCommits();
          compareRef = found.ref;
          unpushedCommits = found.commits;
          if (unpushedCommits.length === 0) {
            // Defensive fail-closed fallback: HEAD was not contained in any other branch, so list HEAD directly.
            const fallbackLog = await runGit(trimmed, ["log", "--oneline", "-n", "20", "HEAD"], remaining());
            compareRef = "isolated-head";
            unpushedCommits = splitNonEmptyLines(fallbackLog);
          }
        }
      } else {
        // Non-linked main repository on a named branch.
        const upstream = await runGit(trimmed, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], remaining())
          .then(s => s.trim() || null)
          .catch(err => {
            if (isTimeoutError(err)) throw err;
            return null;
          });

        if (upstream) {
          compareRef = upstream;
          const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "50", "@{u}..HEAD"], remaining());
          unpushedCommits = splitNonEmptyLines(logOut);
        } else {
          const containingRemotes = await runGit(
            trimmed,
            ["for-each-ref", "--contains", "HEAD", "--format=%(refname:short)", "refs/remotes"],
            remaining(),
          ).then(splitNonEmptyLines);

          if (containingRemotes.length > 0) {
            compareRef = containingRemotes[0]!;
            unpushedCommits = [];
          } else {
            const found = await findUnmergedCommits();
            compareRef = found.ref;
            unpushedCommits = found.commits;
            if (compareRef === "no-upstream-or-baseline") {
              // Check if any OTHER local branch already contains HEAD before flagging sole local commits.
              const otherLocal = await runGit(
                trimmed,
                ["for-each-ref", "--contains", "HEAD", "--format=%(refname:short)", "refs/heads"],
                remaining(),
              )
                .then(lines => splitNonEmptyLines(lines).filter(ref => ref !== branch))
                .catch(err => {
                  if (isTimeoutError(err)) throw err;
                  return [];
                });
              if (otherLocal.length > 0) {
                compareRef = otherLocal[0]!;
                unpushedCommits = [];
              }
            }
          }
        }
      }
    }

    // 3. `git stash list` (P0-3: linked worktrees share common `.git/refs/stash`, which removing a worktree never deletes).
    const stashOut = await runGit(trimmed, ["stash", "list", "--format=%gd: %s"], remaining());
    const allStashes = splitNonEmptyLines(stashOut);
    const relevantStashes = isLinkedWorktree
      ? (branch && branch !== "HEAD" ? allStashes.filter(line => stashBelongsToBranch(line, branch!)) : [])
      : allStashes;
    stashCount = relevantStashes.length;
    stashes = relevantStashes.slice(0, 20);
  } catch (error) {
    const detail = errorMessage(error);
    const timedOut = isTimeoutError(error);
    return {
      gitDir: resolvedGitDir,
      gitCommonDir: resolvedGitCommonDir,
      result: {
        isGitRepo: true,
        isLinkedWorktree,
        clean: false,
        timedOut,
        cwd: trimmed,
        branch,
        dirtyFiles,
        untrackedFiles,
        unpushedCommits,
        compareRef,
        stashCount,
        stashes,
        reasons: [timedOut ? `Git safety probe timed out after ${totalTimeout}ms` : `Git safety check failed: ${detail}`],
        error: detail,
      },
    };
  }

  if (dirtyFiles.length > 0) {
    const sample = dirtyFiles.slice(0, 5).join(", ");
    reasons.push(`${dirtyFiles.length} uncommitted change(s): ${sample}${dirtyFiles.length > 5 ? " ..." : ""}`);
  }
  if (untrackedFiles.length > 0) {
    const sample = untrackedFiles.slice(0, 5).join(", ");
    reasons.push(`${untrackedFiles.length} untracked file(s): ${sample}${untrackedFiles.length > 5 ? " ..." : ""}`);
  }
  if (unpushedCommits.length > 0) {
    const sample = unpushedCommits.slice(0, 5).join("; ");
    reasons.push(
      `${unpushedCommits.length} unpushed/unmerged commit(s) (vs ${compareRef ?? "HEAD"}): ${sample}${unpushedCommits.length > 5 ? " ..." : ""}`,
    );
  }
  if (stashCount > 0) {
    const sample = stashes.slice(0, 3).join("; ");
    reasons.push(`${stashCount} git stash entry(ies): ${sample}${stashCount > 3 ? " ..." : ""}`);
  }

  return {
    gitDir: resolvedGitDir,
    gitCommonDir: resolvedGitCommonDir,
    result: {
      isGitRepo: true,
      isLinkedWorktree,
      clean: reasons.length === 0,
      timedOut: false,
      cwd: trimmed,
      branch,
      dirtyFiles,
      untrackedFiles,
      unpushedCommits,
      compareRef,
      stashCount,
      stashes,
      reasons,
      error: null,
    },
  };
}

/**
 * Resolves a Paseo workspace's filesystem directory and optional repo projectId while tracking lookup failures
 * so callers can enforce Fail-Closed semantics when workspace inspection fails or times out.
 */
export async function resolveWorkspaceCwd(
  paseo: PaseoArchiveCheckHost | undefined,
  workspaceId: string,
  options?: ResolveWorkspaceCwdOptions,
): Promise<ResolvedWorkspaceCwd> {
  const wsId = workspaceId.trim();
  if (!wsId || !paseo) {
    return { cwd: null, projectId: null, found: false, lookupFailed: false, hasLookupCapability: false, error: null };
  }

  let cwd: string | null = null;
  let projectId: string | null = null;
  let found = false;
  let lookupFailed = false;
  let lastError: string | null = null;

  const ref = paseo.workspaces?.ref?.(wsId);
  const hasRefLookup = Boolean(ref && (typeof ref.current === "function" || typeof ref.refresh === "function" || typeof ref.directory === "string"));
  const hasListLookup = typeof paseo.workspaces?.list === "function";
  const hasLookupCapability = hasRefLookup || hasListLookup || typeof options?.fetchWorkspace === "function";

  if (ref) {
    const current = ref.current?.() ?? null;
    if (current) {
      found = true;
      cwd = cleanWorkspacePath(current.workspaceDirectory)
        ?? cleanWorkspacePath(current.projectRootPath)
        ?? cleanWorkspacePath(ref.directory);
      projectId = current.projectId ?? null;
    } else if (cleanWorkspacePath(ref.directory)) {
      found = true;
      cwd = cleanWorkspacePath(ref.directory);
    }
    if (!cwd && typeof ref.refresh === "function") {
      try {
        const refreshed = await withTimeout(Promise.resolve(ref.refresh()), PASEO_LOOKUP_TIMEOUT_MS);
        if (refreshed) {
          found = true;
          cwd = cleanWorkspacePath(refreshed.workspaceDirectory)
            ?? cleanWorkspacePath(refreshed.directory)
            ?? cleanWorkspacePath(refreshed.projectRootPath)
            ?? cwd;
          projectId = refreshed.projectId ?? projectId;
        }
      } catch (error) {
        lookupFailed = true;
        lastError = errorMessage(error);
      }
    }
  }

  if (!cwd && hasListLookup) {
    try {
      const listed = await withTimeout(
        Promise.resolve(paseo.workspaces!.list!({ page: { limit: 200 } })),
        PASEO_LOOKUP_TIMEOUT_MS,
      );
      const hit = listed?.entries?.find(entry => entry.id === wsId);
      if (hit) {
        found = true;
        cwd = cleanWorkspacePath(hit.workspaceDirectory) ?? cleanWorkspacePath(hit.projectRootPath) ?? cwd;
        projectId = hit.projectId ?? projectId;
      }
    } catch (error) {
      lookupFailed = true;
      lastError ??= errorMessage(error);
    }
  }

  if (!cwd && typeof paseo.agents?.list === "function") {
    try {
      const listedAgents = await withTimeout(
        Promise.resolve(paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } })),
        PASEO_LOOKUP_TIMEOUT_MS,
      );
      const matchedAgent = listedAgents?.entries?.find(entry => entry.agent.workspaceId === wsId && cleanWorkspacePath(entry.agent.cwd))?.agent;
      const agentCwd = cleanWorkspacePath(matchedAgent?.cwd);
      if (agentCwd) {
        found = true;
        cwd = agentCwd;
      }
    } catch (error) {
      lookupFailed = true;
      lastError ??= errorMessage(error);
    }
  }

  // P0-1: Projectless workspaces are omitted from plugin `workspaces.list()` / `agents.list()`;
  // probe known candidate agents directly via `agents.ref(id)` (`current()` then `refresh()`).
  if (!cwd && typeof paseo.agents?.ref === "function" && options?.candidateAgentIds?.length) {
    const uniqueAgentIds = [...new Set(
      options.candidateAgentIds
        .map(id => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    )];
    let agentProbeError: string | null = null;
    for (const agentId of uniqueAgentIds) {
      if (cwd) break;
      const agentRef = paseo.agents.ref(agentId);
      if (!agentRef) continue;
      try {
        const currentSnap = typeof agentRef.current === "function" ? unwrapAgentSnapshot(agentRef.current()) : null;
        if (currentSnap && (!currentSnap.workspaceId || currentSnap.workspaceId === wsId)) {
          const candidateCwd = cleanWorkspacePath(currentSnap.cwd);
          if (candidateCwd) {
            found = true;
            cwd = candidateCwd;
            break;
          }
        }
      } catch (error) {
        agentProbeError ??= errorMessage(error);
      }
      if (!cwd && typeof agentRef.refresh === "function") {
        try {
          const refreshedSnap = unwrapAgentSnapshot(
            await withTimeout(Promise.resolve(agentRef.refresh()), PASEO_LOOKUP_TIMEOUT_MS),
          );
          if (refreshedSnap && (!refreshedSnap.workspaceId || refreshedSnap.workspaceId === wsId)) {
            const candidateCwd = cleanWorkspacePath(refreshedSnap.cwd);
            if (candidateCwd) {
              found = true;
              cwd = candidateCwd;
              break;
            }
          }
        } catch (error) {
          agentProbeError ??= errorMessage(error);
        }
      }
    }
    if (!cwd && agentProbeError) {
      lookupFailed = true;
      lastError ??= agentProbeError;
    }
  }

  // P0-1: Final loopback daemon fallback when plugin SDK omitted the projectless workspace entirely.
  if (!cwd && !found) {
    const fetcher: NonNullable<ResolveWorkspaceCwdOptions["fetchWorkspace"]> | null =
      options?.fetchWorkspace
      ?? (!(process.env.VITEST || process.env.NODE_ENV === "test") ? fetchDaemonWorkspace : null);
    if (fetcher) {
      try {
        const daemonWs = await withTimeout(Promise.resolve(fetcher(wsId)), PASEO_LOOKUP_TIMEOUT_MS);
        if (daemonWs) {
          found = true;
          cwd = cleanWorkspacePath(daemonWs.workspaceDirectory)
            ?? cleanWorkspacePath(daemonWs.directory)
            ?? cleanWorkspacePath(daemonWs.projectRootPath)
            ?? cwd;
          projectId = daemonWs.projectId ?? projectId;
        }
      } catch (error) {
        lookupFailed = true;
        lastError ??= errorMessage(error);
      }
    }
  }

  const cleanCwd = cleanWorkspacePath(cwd);
  return {
    cwd: cleanCwd,
    projectId,
    found,
    lookupFailed,
    hasLookupCapability,
    error: lastError,
  };
}

function isAgentRunningTurn(agent: {
  status?: string | null;
  archivedAt?: string | null;
  activeTurn?: unknown;
  pendingPermissions?: unknown[];
  pendingPermissionCount?: number;
}): boolean {
  if (agent.archivedAt) return false;
  if (agent.activeTurn) return true;
  if (Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0) return true;
  if (typeof agent.pendingPermissionCount === "number" && agent.pendingPermissionCount > 0) return true;
  const status = (agent.status ?? "").toLowerCase();
  return status === "running" || status === "initializing" || status === "waiting" || status === "waiting_permission";
}

/**
 * Combined Fail-Closed pre-archive safety gate for automated archiving (`pm_space_action(archive)` / `TaskLifecycle`).
 * Refuses archiving whenever:
 * - the Space is manually bound (`bound === true`);
 * - any non-archived agent in the Space is running an active turn or awaiting permission;
 * - workspace directory lookup fails / times out / cannot confirm a projectless directory-free Space;
 * - the underlying Git workspace has dirty files, untracked files, unpushed/unmerged commits, or relevant stashes;
 * - or any required safety probe fails unexpectedly.
 */
export async function checkWorkspaceArchiveSafety(
  input: WorkspaceArchiveSafetyInput,
): Promise<WorkspaceArchiveSafetyResult> {
  const wsId = input.workspaceId.trim();
  const reasons: string[] = [];
  const activeTurnAgents: Array<{ agentId: string; status: string; title: string | null }> = [];

  const matchingRecords = (input.records ?? []).filter(r => r.workspaceId === wsId);
  const candidateAgentIds = [...new Set([
    ...(input.candidateAgentIds ?? []),
    ...matchingRecords
      .filter(r => !r.archivedAt && typeof r.agentId === "string" && r.agentId.trim().length > 0)
      .map(r => r.agentId!),
  ].map(id => id.trim()).filter(Boolean))];
  const bound = Boolean(input.bound) || matchingRecords.some(r => r.bound === true);
  if (bound) {
    reasons.push("Workspace is manually bound (bound=true); automated archiving is forbidden");
  }

  if (input.checkActiveTurns !== false && input.paseo?.agents) {
    const seenAgentIds = new Set<string>();
    if (typeof input.paseo.agents.list === "function") {
      try {
        const listed = await withTimeout(
          Promise.resolve(input.paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } })),
          PASEO_LOOKUP_TIMEOUT_MS,
        );
        for (const entry of listed?.entries ?? []) {
          const ag = entry.agent;
          seenAgentIds.add(ag.id);
          if (ag.workspaceId !== wsId || ag.archivedAt) continue;
          if (isAgentRunningTurn(ag)) {
            activeTurnAgents.push({
              agentId: ag.id,
              status: ag.status ?? "running",
              title: ag.title ?? null,
            });
          }
        }
      } catch (error) {
        reasons.push(`Unable to verify active turns before archive: ${errorMessage(error)}`);
      }
    }

    // P0-2: Also probe remaining candidate agents omitted from plugin `agents.list()` (projectless Spaces).
    if (typeof input.paseo.agents.ref === "function" && candidateAgentIds.length > 0) {
      for (const agentId of candidateAgentIds) {
        if (seenAgentIds.has(agentId)) continue;
        const agentRef = input.paseo.agents.ref(agentId);
        if (!agentRef) continue;
        try {
          let rawSnap: unknown = null;
          if (typeof agentRef.refresh === "function") {
            rawSnap = await withTimeout(Promise.resolve(agentRef.refresh()), PASEO_LOOKUP_TIMEOUT_MS);
          } else if (typeof agentRef.current === "function") {
            rawSnap = agentRef.current();
          } else {
            continue;
          }
          const ag = unwrapAgentSnapshot(rawSnap);
          if (!ag) continue;
          if (ag.workspaceId && ag.workspaceId !== wsId) continue;
          if (ag.archivedAt) continue;
          if (isAgentRunningTurn(ag)) {
            const resolvedAgentId = typeof ag.id === "string" && ag.id.trim() ? ag.id.trim() : agentId;
            if (!activeTurnAgents.some(existing => existing.agentId === resolvedAgentId)) {
              activeTurnAgents.push({
                agentId: resolvedAgentId,
                status: ag.status ?? "running",
                title: ag.title ?? null,
              });
            }
          }
        } catch (error) {
          reasons.push(`Unable to verify active turn for agent ${agentId} before archive: ${errorMessage(error)}`);
        }
      }
    }

    if (activeTurnAgents.length > 0) {
      const list = activeTurnAgents.map(a => `${a.agentId}(${a.status})`).join(", ");
      reasons.push(`${activeTurnAgents.length} agent(s) still running or waiting in workspace: ${list}`);
    }
  }

  let cwd = cleanWorkspacePath(input.cwd);
  let resolved: ResolvedWorkspaceCwd | null = null;
  if (!cwd) {
    if (input.paseo) {
      resolved = await resolveWorkspaceCwd(input.paseo, wsId, { candidateAgentIds });
      cwd = resolved.cwd;
    } else {
      reasons.push(`Unable to inspect workspace ${wsId} directory before archive (no Paseo host provided)`);
    }
  }

  let git: GitWorkspaceCheckResult | null = null;
  if (cwd) {
    const checkFn = input.checkGit ?? ((dir: string) => checkGitWorkspaceClean(dir, { timeoutMs: input.timeoutMs ?? GIT_GATE_TIMEOUT_MS }));
    git = await checkFn(cwd);
    if (!git.clean) {
      reasons.push(...git.reasons);
    }
  } else if (resolved) {
    // P1-2: Only confirmed directory-less projectless Spaces (`found === true && projectId === null && !lookupFailed`)
    // may skip the Git check; lookup failures, timeouts, unknown workspaces, or repo-backed workspaces missing cwd fail closed.
    const confirmedProjectlessNoDir = resolved.found && resolved.projectId === null && !resolved.lookupFailed;
    if (!confirmedProjectlessNoDir) {
      if (resolved.projectId) {
        reasons.push(`Unable to resolve workspace directory for repository ${resolved.projectId} to verify Git cleanliness`);
      } else if (resolved.lookupFailed) {
        reasons.push(`Workspace directory lookup failed before archive: ${resolved.error ?? "unknown error"}`);
      } else {
        reasons.push(`Unable to confirm workspace ${wsId} directory before archive (workspace not found or metadata unavailable)`);
      }
    }
  }

  return {
    safe: reasons.length === 0,
    workspaceId: wsId,
    cwd,
    bound,
    activeTurnAgents,
    git,
    reasons,
  };
}
