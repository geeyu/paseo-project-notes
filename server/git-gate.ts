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
import {
  isAgentMidTurn,
  wrapPaseoHost,
  type HostAgentSnapshot,
  type PaseoHostGateway,
} from "./paseo-host-gateway";
import {
  DEFAULT_GIT_TIMEOUT_MS,
  getRuntimeConfig,
  type RuntimeConfig,
} from "./runtime-config";
import { withTimeout } from "./timeout";

const execFileAsync = promisify(execFile);

/** Default hard timeout for read-only git archive safety probes (ms). */
export const GIT_GATE_TIMEOUT_MS = DEFAULT_GIT_TIMEOUT_MS;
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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    list?: (opts?: any) => Promise<unknown> | unknown;
    ref?: (id: string) => {
      directory?: string | null;
      current?: () => unknown;
      refresh?: () => Promise<unknown> | unknown;
    } | null | undefined;
  };
  agents?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    list?: (opts?: any) => Promise<unknown> | unknown;
    ref?: (id: string) => {
      current?: () => unknown;
      refresh?: () => Promise<unknown> | unknown;
    } | null | undefined;
  };
}

export interface ResolveWorkspaceCwdOptions {
  candidateAgentIds?: readonly string[];
  config?: RuntimeConfig;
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

export interface PendingReviewDesignInfo {
  designId: string;
  title?: string;
  state: string;
  openDecisions?: number;
}

export interface ArchiveGuardWarning {
  guard: string;
  code: string;
  severity: "block" | "warn";
  message: string;
  details?: Record<string, unknown>;
}

export interface ArchiveGuardResult {
  allowed: boolean;
  warnings: ArchiveGuardWarning[];
}

export interface ArchiveGuardContext {
  readonly workspaceId: string;
  readonly bound: boolean;
  readonly paseo?: PaseoArchiveCheckHost;
  readonly gateway?: PaseoHostGateway;
  readonly candidateAgentIds: readonly string[];
  readonly checkActiveTurns: boolean;
  readonly checkGit: (cwd: string) => Promise<GitWorkspaceCheckResult>;
  readonly config: RuntimeConfig;
  readonly pendingReviewDesigns?: readonly PendingReviewDesignInfo[];
  readonly blockOnPendingReviewDesigns: boolean;
  cwd: string | null;
  resolvedCwd: ResolvedWorkspaceCwd | null;
  git: GitWorkspaceCheckResult | null;
  readonly activeTurnAgents: Array<{ agentId: string; status: string; title: string | null }>;
}

/** Independently testable archive safety guard participating in the `CompositeArchiveGuard` pipeline. */
export interface ArchiveGuard {
  readonly id: string;
  evaluate(ctx: ArchiveGuardContext): Promise<ArchiveGuardResult> | ArchiveGuardResult;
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
  /** Optional runtime configuration override (defaults to `getRuntimeConfig()`). */
  config?: RuntimeConfig;
  /** Optional pending-review designs attached to this workspace for `PendingReviewDesignGuard`. */
  pendingReviewDesigns?: readonly PendingReviewDesignInfo[];
  /** Whether `PendingReviewDesignGuard` blocks archive (default true when designs are supplied). */
  blockOnPendingReviewDesigns?: boolean;
  /** Optional custom `ArchiveGuard[]` list overriding the default composite. */
  guards?: readonly ArchiveGuard[];
}

export interface WorkspaceArchiveSafetyResult {
  safe: boolean;
  workspaceId: string;
  cwd: string | null;
  bound: boolean;
  activeTurnAgents: Array<{ agentId: string; status: string; title: string | null }>;
  git: GitWorkspaceCheckResult | null;
  reasons: string[];
  warnings?: ArchiveGuardWarning[];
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function gitEnv(config: RuntimeConfig = getRuntimeConfig()): NodeJS.ProcessEnv {
  return {
    ...config.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
}

async function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  config: RuntimeConfig = getRuntimeConfig(),
): Promise<string> {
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
        env: gitEnv(config),
        encoding: "utf8",
      },
    ),
  );
  return stdout;
}

async function gitRefExists(
  cwd: string,
  ref: string,
  remaining: () => number,
  config: RuntimeConfig,
): Promise<boolean> {
  try {
    await runGit(cwd, ["rev-parse", "--verify", "--quiet", ref], remaining(), config);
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
  const re = new RegExp(`(?:^|:\\s+)(?:WIP on|On)\\s+${escapeRegExp(branch)}:`);
  return re.test(stashLine);
}

// ---------------------------------------------------------------------------
// 1. Deterministic Read-Only Git Probe
// ---------------------------------------------------------------------------

export async function checkGitWorkspaceClean(
  cwd: string | null | undefined,
  options: { timeoutMs?: number; bypassCache?: boolean; config?: RuntimeConfig } = {},
): Promise<GitWorkspaceCheckResult> {
  const trimmed = typeof cwd === "string" ? cwd.trim() : "";
  if (!trimmed || trimmed.startsWith("pn:")) {
    return emptyNonGitResult(trimmed);
  }

  const config = options.config ?? getRuntimeConfig();
  const resolvedTrimmed = path.resolve(trimmed);
  const totalTimeout = options.timeoutMs ?? config.gitTimeoutMs;
  const useCache = !options.bypassCache && totalTimeout > 0;

  if (useCache) {
    const cached = gitGateCache.get(resolvedTrimmed);
    if (cached && Date.now() < cached.expiresAt) {
      const currentFp = await computeWatchPathsFingerprint(cached.watchPaths);
      if (currentFp === cached.fingerprint) {
        if (!cached.result.isGitRepo) {
          return cached.result;
        }
        try {
          const statusOut = await runGit(trimmed, ["status", "--porcelain=v1", "-unormal"], Math.min(totalTimeout, 1_500), config);
          const liveDirty: string[] = [];
          const liveUntracked: string[] = [];
          for (const line of splitNonEmptyLines(statusOut)) {
            if (line.startsWith("?? ")) liveUntracked.push(line.slice(3).trim());
            else if (line.length >= 4) liveDirty.push(line.slice(3).trim());
          }
          const sameFiles =
            liveDirty.length === cached.result.dirtyFiles.length
            && liveUntracked.length === cached.result.untrackedFiles.length
            && liveDirty.every((f, idx) => f === cached.result.dirtyFiles[idx])
            && liveUntracked.every((f, idx) => f === cached.result.untrackedFiles[idx]);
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
    const { result, gitDir, gitCommonDir } = await probeGitWorkspaceCleanUncached(trimmed, resolvedTrimmed, totalTimeout, config);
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
  config: RuntimeConfig,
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
      config,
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

  // Prevent `$HOME/.git` or parent dotfile repositories from poisoning managed/internal workspaces.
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
      if (topIsHome || (isInternalOrManagedPath(trimmed, config.env as Record<string, string | undefined>) && topIsStrictParent)) {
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
    const statusOut = await runGit(trimmed, ["status", "--porcelain=v1", "-unormal"], remaining(), config);
    for (const line of splitNonEmptyLines(statusOut)) {
      if (line.length < 3) continue;
      const xy = line.slice(0, 2);
      const filePath = line.slice(3);
      if (xy === "??") untrackedFiles.push(filePath);
      else dirtyFiles.push(filePath);
    }

    const hasHead = await gitRefExists(trimmed, "HEAD", remaining, config);
    if (hasHead) {
      branch = await runGit(trimmed, ["rev-parse", "--abbrev-ref", "HEAD"], remaining(), config)
        .then(s => s.trim() || null)
        .catch(err => {
          if (isTimeoutError(err)) throw err;
          return null;
        });
      const isDetachedHead = !branch || branch === "HEAD";

      const findUnmergedCommits = async (): Promise<{ ref: string; commits: string[] }> => {
        const upstream = await runGit(trimmed, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], remaining(), config)
          .then(s => s.trim() || null)
          .catch(err => {
            if (isTimeoutError(err)) throw err;
            return null;
          });
        if (upstream) {
          const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "50", "@{u}..HEAD"], remaining(), config);
          return { ref: upstream, commits: splitNonEmptyLines(logOut) };
        }
        for (const candidate of ["origin/HEAD", "origin/main", "origin/master"] as const) {
          if (await gitRefExists(trimmed, candidate, remaining, config)) {
            const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "50", `${candidate}..HEAD`], remaining(), config);
            return { ref: candidate, commits: splitNonEmptyLines(logOut) };
          }
        }
        for (const candidate of ["main", "master"] as const) {
          if (branch !== candidate && await gitRefExists(trimmed, `refs/heads/${candidate}`, remaining, config)) {
            const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "50", `${candidate}..HEAD`], remaining(), config);
            return { ref: candidate, commits: splitNonEmptyLines(logOut) };
          }
        }
        const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "20", "HEAD"], remaining(), config);
        return { ref: "no-upstream-or-baseline", commits: splitNonEmptyLines(logOut) };
      };

      if (isLinkedWorktree || isDetachedHead) {
        const containingRefs = await runGit(
          trimmed,
          ["for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/heads", "refs/remotes"],
          remaining(),
          config,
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
          const found = await findUnmergedCommits();
          compareRef = found.ref;
          unpushedCommits = found.commits;
          if (unpushedCommits.length === 0) {
            const fallbackLog = await runGit(trimmed, ["log", "--oneline", "-n", "20", "HEAD"], remaining(), config);
            compareRef = "isolated-head";
            unpushedCommits = splitNonEmptyLines(fallbackLog);
          }
        }
      } else {
        const upstream = await runGit(trimmed, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], remaining(), config)
          .then(s => s.trim() || null)
          .catch(err => {
            if (isTimeoutError(err)) throw err;
            return null;
          });

        if (upstream) {
          compareRef = upstream;
          const logOut = await runGit(trimmed, ["log", "--oneline", "-n", "50", "@{u}..HEAD"], remaining(), config);
          unpushedCommits = splitNonEmptyLines(logOut);
        } else {
          const containingRemotes = await runGit(
            trimmed,
            ["for-each-ref", "--contains", "HEAD", "--format=%(refname:short)", "refs/remotes"],
            remaining(),
            config,
          ).then(splitNonEmptyLines);

          if (containingRemotes.length > 0) {
            compareRef = containingRemotes[0]!;
            unpushedCommits = [];
          } else {
            const found = await findUnmergedCommits();
            compareRef = found.ref;
            unpushedCommits = found.commits;
            if (compareRef === "no-upstream-or-baseline") {
              const otherLocal = await runGit(
                trimmed,
                ["for-each-ref", "--contains", "HEAD", "--format=%(refname:short)", "refs/heads"],
                remaining(),
                config,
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

    const stashOut = await runGit(trimmed, ["stash", "list", "--format=%gd: %s"], remaining(), config);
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

// ---------------------------------------------------------------------------
// 2. PaseoHostGateway ACL Workspace Directory Resolution (Fail-Closed)
// ---------------------------------------------------------------------------

/**
 * Resolves a Paseo workspace's filesystem directory and optional repo `projectId` strictly via
 * `PaseoHostGateway` while tracking host lookup failures so callers can enforce Fail-Closed semantics.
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

  const config = options?.config ?? getRuntimeConfig();
  const gateway = wrapPaseoHost(paseo);
  const hasRefLookup = typeof paseo.workspaces?.ref === "function";
  const hasListLookup = typeof paseo.workspaces?.list === "function";
  const hasLookupCapability = hasRefLookup || hasListLookup || typeof options?.fetchWorkspace === "function";

  let cwd: string | null = null;
  let projectId: string | null = null;
  let found = false;
  let lookupFailed = false;
  let lastError: string | null = null;

  // 1. Authoritative ACL workspace record lookup (`getWorkspaceRecord` + `resolveWorkspaceCwd`).
  const record = await gateway.getWorkspaceRecord(wsId, {
    timeoutMs: PASEO_LOOKUP_TIMEOUT_MS,
    includeDaemonFallback: false,
  });
  if (record) {
    found = true;
    cwd = cleanWorkspacePath(record.cwd ?? record.worktreePath);
    projectId = record.projectId ?? null;
  }
  if (!cwd) {
    const resolvedByGateway = await gateway.resolveWorkspaceCwd(wsId, {
      timeoutMs: PASEO_LOOKUP_TIMEOUT_MS,
      includeDaemonFallback: false,
    });
    const cleanResolved = cleanWorkspacePath(resolvedByGateway);
    if (cleanResolved) {
      found = true;
      cwd = cleanResolved;
    }
  }

  // Detect workspace lookup failure so Fail-Closed guards distinguish errors from missing workspaces.
  if (!found && hasListLookup) {
    const listed = await gateway.listWorkspaces(paseo, {
      timeoutMs: PASEO_LOOKUP_TIMEOUT_MS,
      includeInternal: true,
      bypassCache: true,
    });
    if (!listed.ok) {
      lookupFailed = true;
      lastError = "workspace directory lookup failed";
    }
  }
  if (!found && !lookupFailed && hasRefLookup) {
    const ref = paseo.workspaces!.ref!(wsId);
    if (ref && typeof ref.refresh === "function") {
      try {
        const refreshed = await withTimeout(Promise.resolve(ref.refresh()), PASEO_LOOKUP_TIMEOUT_MS);
        if (refreshed && typeof refreshed === "object" && !Array.isArray(refreshed)) {
          const rec = refreshed as Record<string, unknown>;
          found = true;
          cwd = cleanWorkspacePath(typeof rec.workspaceDirectory === "string" ? rec.workspaceDirectory : null)
            ?? cleanWorkspacePath(typeof rec.directory === "string" ? rec.directory : null)
            ?? cleanWorkspacePath(typeof rec.projectRootPath === "string" ? rec.projectRootPath : null)
            ?? cwd;
          projectId = (typeof rec.projectId === "string" ? rec.projectId : null) ?? projectId;
        }
      } catch (error) {
        lookupFailed = true;
        lastError ??= errorMessage(error);
      }
    }
  }

  // 2. Active workspace agents via `PaseoHostGateway.listAgents` (preserves cwd for agents missing from workspaces.list).
  if (!cwd && typeof paseo.agents?.list === "function") {
    const listedAgents = await gateway.listAgents(paseo, {
      includeArchived: false,
      pageLimit: 200,
      timeoutMs: PASEO_LOOKUP_TIMEOUT_MS,
      bypassCache: true,
    });
    if (listedAgents.ok) {
      const matched = listedAgents.agents.find(a => a.workspaceId === wsId && cleanWorkspacePath(a.cwd));
      const agentCwd = cleanWorkspacePath(matched?.cwd);
      if (agentCwd) {
        found = true;
        cwd = agentCwd;
      }
    } else {
      lookupFailed = true;
      lastError ??= "agent directory lookup failed";
    }
  }

  // 3. Projectless Spaces omitted from `agents.list()`: inspect candidate agents via `PaseoHostGateway.inspectAgent`.
  if (!cwd && options?.candidateAgentIds?.length) {
    const uniqueAgentIds = [...new Set(
      options.candidateAgentIds
        .map(id => (typeof id === "string" ? id.trim() : ""))
        .filter(Boolean),
    )];
    for (const agentId of uniqueAgentIds) {
      if (cwd) break;
      const snap = await gateway.inspectAgent(paseo, agentId, {
        timeoutMs: PASEO_LOOKUP_TIMEOUT_MS,
        preferCurrentFirst: true,
        fallbackToList: false,
      });
      if (snap && (!snap.workspaceId || snap.workspaceId === wsId)) {
        const candidateCwd = cleanWorkspacePath(snap.cwd);
        if (candidateCwd) {
          found = true;
          cwd = candidateCwd;
          break;
        }
      }
    }
  }

  // 4. Final loopback daemon fallback outside test runtime (`RuntimeConfig.isTest`).
  if (!cwd && !found) {
    const fetcher: NonNullable<ResolveWorkspaceCwdOptions["fetchWorkspace"]> | null =
      options?.fetchWorkspace
      ?? (!config.isTest ? fetchDaemonWorkspace : null);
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

  return {
    cwd: cleanWorkspacePath(cwd),
    projectId,
    found,
    lookupFailed,
    hasLookupCapability,
    error: lastError,
  };
}

// ---------------------------------------------------------------------------
// 3. ArchiveGuard[] Composite Pattern
// ---------------------------------------------------------------------------

function isAgentRunningTurn(agent: Pick<HostAgentSnapshot, "status" | "archivedAt" | "activeTurn" | "pendingPermissions" | "pendingPermissionCount">): boolean {
  if (agent.archivedAt) return false;
  if (isAgentMidTurn(agent)) return true;
  if (Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0) return true;
  if (typeof agent.pendingPermissionCount === "number" && agent.pendingPermissionCount > 0) return true;
  return false;
}

/** Guard 1: Forbids automated archiving of manually bound external workspaces (`bound === true`). */
export class BoundWorkspaceGuard implements ArchiveGuard {
  readonly id = "bound-workspace";

  evaluate(ctx: ArchiveGuardContext): ArchiveGuardResult {
    if (!ctx.bound) return { allowed: true, warnings: [] };
    return {
      allowed: false,
      warnings: [{
        guard: this.id,
        code: "bound_workspace",
        severity: "block",
        message: "Workspace is manually bound (bound=true); automated archiving is forbidden",
      }],
    };
  }
}

/** Guard 2: Fails closed if any active agent is mid-turn / awaiting permission or cannot be verified via `PaseoHostGateway`. */
export class ActiveAgentsGuard implements ArchiveGuard {
  readonly id = "active-agents";

  async evaluate(ctx: ArchiveGuardContext): Promise<ArchiveGuardResult> {
    if (!ctx.checkActiveTurns || !ctx.paseo?.agents) {
      return { allowed: true, warnings: [] };
    }
    const warnings: ArchiveGuardWarning[] = [];
    const gateway = ctx.gateway ?? wrapPaseoHost(ctx.paseo);
    const seenAgentIds = new Set<string>();

    if (typeof ctx.paseo.agents.list === "function") {
      const listed = await gateway.listAgents(ctx.paseo, {
        includeArchived: false,
        pageLimit: 200,
        timeoutMs: PASEO_LOOKUP_TIMEOUT_MS,
        bypassCache: true,
      });
      if (listed.ok) {
        for (const ag of listed.agents) {
          seenAgentIds.add(ag.id);
          if (ag.workspaceId !== ctx.workspaceId || ag.archivedAt) continue;
          if (isAgentRunningTurn(ag)) {
            ctx.activeTurnAgents.push({
              agentId: ag.id,
              status: ag.status ?? "running",
              title: ag.title ?? null,
            });
          }
        }
      } else {
        let detail = "agent directory lookup failed";
        try {
          await withTimeout(
            Promise.resolve(ctx.paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } })),
            PASEO_LOOKUP_TIMEOUT_MS,
          );
        } catch (error) {
          detail = errorMessage(error);
        }
        warnings.push({
          guard: this.id,
          code: "active_agents_lookup_failed",
          severity: "block",
          message: `Unable to verify active turns before archive: ${detail}`,
        });
      }
    }

    // Probe candidate agents omitted from plugin `agents.list()` (projectless Spaces) via `PaseoHostGateway`.
    for (const agentId of ctx.candidateAgentIds) {
      if (seenAgentIds.has(agentId)) continue;
      const snap = await gateway.inspectAgent(ctx.paseo, agentId, {
        timeoutMs: PASEO_LOOKUP_TIMEOUT_MS,
        fallbackToList: false,
      });
      if (snap) {
        if (snap.workspaceId && snap.workspaceId !== ctx.workspaceId) continue;
        if (snap.archivedAt) continue;
        if (isAgentRunningTurn(snap)) {
          if (!ctx.activeTurnAgents.some(existing => existing.agentId === snap.id)) {
            ctx.activeTurnAgents.push({
              agentId: snap.id,
              status: snap.status ?? "running",
              title: snap.title ?? null,
            });
          }
        }
        continue;
      }

      // Distinguish a missing/archived agent from an explicit probe throw (Fail-Closed).
      if (typeof ctx.paseo.agents.ref === "function") {
        const agentRef = ctx.paseo.agents.ref(agentId);
        if (agentRef && typeof agentRef.refresh === "function") {
          try {
            await withTimeout(Promise.resolve(agentRef.refresh()), PASEO_LOOKUP_TIMEOUT_MS);
          } catch (error) {
            warnings.push({
              guard: this.id,
              code: "active_agent_probe_failed",
              severity: "block",
              message: `Unable to verify active turn for agent ${agentId} before archive: ${errorMessage(error)}`,
              details: { agentId },
            });
          }
        }
      }
    }

    if (ctx.activeTurnAgents.length > 0) {
      const list = ctx.activeTurnAgents.map(a => `${a.agentId}(${a.status})`).join(", ");
      warnings.push({
        guard: this.id,
        code: "active_agents",
        severity: "block",
        message: `${ctx.activeTurnAgents.length} agent(s) still running or waiting in workspace: ${list}`,
        details: { agents: ctx.activeTurnAgents },
      });
    }

    return { allowed: warnings.every(w => w.severity !== "block"), warnings };
  }
}

/** Guard 3: Resolves workspace directory + runs Git probe, failing closed if directory cannot be confirmed. */
export class WorkspaceCwdGuard implements ArchiveGuard {
  readonly id = "workspace-cwd";

  async evaluate(ctx: ArchiveGuardContext): Promise<ArchiveGuardResult> {
    const warnings: ArchiveGuardWarning[] = [];
    if (!ctx.cwd) {
      if (ctx.paseo) {
        ctx.resolvedCwd = await resolveWorkspaceCwd(ctx.paseo, ctx.workspaceId, {
          candidateAgentIds: ctx.candidateAgentIds,
          config: ctx.config,
        });
        ctx.cwd = ctx.resolvedCwd.cwd;
      } else {
        warnings.push({
          guard: this.id,
          code: "workspace_cwd_no_host",
          severity: "block",
          message: `Unable to inspect workspace ${ctx.workspaceId} directory before archive (no Paseo host provided)`,
        });
      }
    }

    if (ctx.cwd) {
      if (!ctx.git) {
        ctx.git = await ctx.checkGit(ctx.cwd);
      }
    } else if (ctx.resolvedCwd) {
      const confirmedProjectlessNoDir =
        ctx.resolvedCwd.found && ctx.resolvedCwd.projectId === null && !ctx.resolvedCwd.lookupFailed;
      if (!confirmedProjectlessNoDir) {
        if (ctx.resolvedCwd.projectId) {
          warnings.push({
            guard: this.id,
            code: "workspace_cwd_missing_for_repo",
            severity: "block",
            message: `Unable to resolve workspace directory for repository ${ctx.resolvedCwd.projectId} to verify Git cleanliness`,
          });
        } else if (ctx.resolvedCwd.lookupFailed) {
          warnings.push({
            guard: this.id,
            code: "workspace_cwd_lookup_failed",
            severity: "block",
            message: `Workspace directory lookup failed before archive: ${ctx.resolvedCwd.error ?? "unknown error"}`,
          });
        } else {
          warnings.push({
            guard: this.id,
            code: "workspace_cwd_not_found",
            severity: "block",
            message: `Unable to confirm workspace ${ctx.workspaceId} directory before archive (workspace not found or metadata unavailable)`,
          });
        }
      }
    }

    return { allowed: warnings.every(w => w.severity !== "block"), warnings };
  }
}

/** Guard 4: Flags dirty tracked files, untracked files, relevant git stashes, and git probe errors/timeouts. */
export class DirtyWorktreeGuard implements ArchiveGuard {
  readonly id = "dirty-worktree";

  evaluate(ctx: ArchiveGuardContext): ArchiveGuardResult {
    const git = ctx.git;
    if (!git || !git.isGitRepo) return { allowed: true, warnings: [] };
    const warnings: ArchiveGuardWarning[] = [];

    if (git.timedOut || git.error) {
      const msg = git.reasons[0] ?? (git.timedOut ? "Git safety probe timed out" : `Git safety check failed: ${git.error}`);
      warnings.push({
        guard: this.id,
        code: git.timedOut ? "git_probe_timeout" : "git_probe_error",
        severity: "block",
        message: msg,
        details: { timedOut: Boolean(git.timedOut), error: git.error ?? null },
      });
      return { allowed: false, warnings };
    }

    if (git.dirtyFiles.length > 0) {
      const sample = git.dirtyFiles.slice(0, 5).join(", ");
      warnings.push({
        guard: this.id,
        code: "dirty_worktree",
        severity: "block",
        message: `${git.dirtyFiles.length} uncommitted change(s): ${sample}${git.dirtyFiles.length > 5 ? " ..." : ""}`,
        details: { files: git.dirtyFiles },
      });
    }
    if (git.untrackedFiles.length > 0) {
      const sample = git.untrackedFiles.slice(0, 5).join(", ");
      warnings.push({
        guard: this.id,
        code: "untracked_files",
        severity: "block",
        message: `${git.untrackedFiles.length} untracked file(s): ${sample}${git.untrackedFiles.length > 5 ? " ..." : ""}`,
        details: { files: git.untrackedFiles },
      });
    }
    if (git.stashCount > 0) {
      const sample = git.stashes.slice(0, 3).join("; ");
      warnings.push({
        guard: this.id,
        code: "git_stash",
        severity: "block",
        message: `${git.stashCount} git stash entry(ies): ${sample}${git.stashCount > 3 ? " ..." : ""}`,
        details: { count: git.stashCount, stashes: git.stashes },
      });
    }

    // Preserve any custom git reason provided by test doubles when structured arrays were left empty.
    if (warnings.length === 0 && !git.clean && git.unpushedCommits.length === 0 && git.reasons.length > 0) {
      for (const reason of git.reasons) {
        warnings.push({
          guard: this.id,
          code: "dirty_worktree",
          severity: "block",
          message: reason,
        });
      }
    }

    return { allowed: warnings.every(w => w.severity !== "block"), warnings };
  }
}

/** Guard 5: Flags unpushed or unmerged commits that would be lost if the worktree/workspace were archived. */
export class UnpushedCommitsGuard implements ArchiveGuard {
  readonly id = "unpushed-commits";

  evaluate(ctx: ArchiveGuardContext): ArchiveGuardResult {
    const git = ctx.git;
    if (!git || !git.isGitRepo || git.unpushedCommits.length === 0) {
      return { allowed: true, warnings: [] };
    }
    const sample = git.unpushedCommits.slice(0, 5).join("; ");
    return {
      allowed: false,
      warnings: [{
        guard: this.id,
        code: "unpushed_commits",
        severity: "block",
        message: `${git.unpushedCommits.length} unpushed/unmerged commit(s) (vs ${git.compareRef ?? "HEAD"}): ${sample}${git.unpushedCommits.length > 5 ? " ..." : ""}`,
        details: { compareRef: git.compareRef, commits: git.unpushedCommits },
      }],
    };
  }
}

/** Guard 6: Flags pending-review designs (`in_review` or unresolved open decisions) attached to the workspace. */
export class PendingReviewDesignGuard implements ArchiveGuard {
  readonly id = "pending-review-design";

  evaluate(ctx: ArchiveGuardContext): ArchiveGuardResult {
    const designs = ctx.pendingReviewDesigns ?? [];
    if (designs.length === 0) return { allowed: true, warnings: [] };
    const pending = designs.filter(d => d.state === "in_review" || (d.openDecisions ?? 0) > 0);
    if (pending.length === 0) return { allowed: true, warnings: [] };

    const severity: ArchiveGuardWarning["severity"] = ctx.blockOnPendingReviewDesigns ? "block" : "warn";
    const warnings: ArchiveGuardWarning[] = pending.map(design => ({
      guard: this.id,
      code: "pending_review_design",
      severity,
      message: `Design "${design.title ?? design.designId}" is still pending review (state=${design.state}, openDecisions=${design.openDecisions ?? 0})`,
      details: { designId: design.designId, state: design.state, openDecisions: design.openDecisions ?? 0 },
    }));
    return { allowed: severity !== "block", warnings };
  }
}

/** Composite pattern aggregating an ordered `ArchiveGuard[]` pipeline into a single `ArchiveGuard`. */
export class CompositeArchiveGuard implements ArchiveGuard {
  readonly id = "composite-archive-guard";

  constructor(private readonly guards: readonly ArchiveGuard[]) {}

  async evaluate(ctx: ArchiveGuardContext): Promise<ArchiveGuardResult> {
    const warnings: ArchiveGuardWarning[] = [];
    let allowed = true;
    for (const guard of this.guards) {
      const result = await guard.evaluate(ctx);
      if (!result.allowed) allowed = false;
      if (result.warnings.length > 0) warnings.push(...result.warnings);
    }
    return { allowed, warnings };
  }
}

export function createDefaultArchiveGuards(): ArchiveGuard[] {
  return [
    new BoundWorkspaceGuard(),
    new ActiveAgentsGuard(),
    new WorkspaceCwdGuard(),
    new DirtyWorktreeGuard(),
    new UnpushedCommitsGuard(),
    new PendingReviewDesignGuard(),
  ];
}

/**
 * Combined Fail-Closed pre-archive safety gate powered by `CompositeArchiveGuard` + `PaseoHostGateway`.
 */
export async function checkWorkspaceArchiveSafety(
  input: WorkspaceArchiveSafetyInput,
): Promise<WorkspaceArchiveSafetyResult> {
  const wsId = input.workspaceId.trim();
  const config = input.config ?? getRuntimeConfig();
  const matchingRecords = (input.records ?? []).filter(r => r.workspaceId === wsId);
  const candidateAgentIds = [...new Set([
    ...(input.candidateAgentIds ?? []),
    ...matchingRecords
      .filter(r => !r.archivedAt && typeof r.agentId === "string" && r.agentId.trim().length > 0)
      .map(r => r.agentId!),
  ].map(id => id.trim()).filter(Boolean))];
  const bound = Boolean(input.bound) || matchingRecords.some(r => r.bound === true);

  const ctx: ArchiveGuardContext = {
    workspaceId: wsId,
    bound,
    paseo: input.paseo,
    gateway: input.paseo ? wrapPaseoHost(input.paseo) : undefined,
    candidateAgentIds,
    checkActiveTurns: input.checkActiveTurns !== false,
    checkGit: input.checkGit ?? ((dir: string) => checkGitWorkspaceClean(dir, {
      timeoutMs: input.timeoutMs ?? config.gitTimeoutMs,
      config,
    })),
    config,
    pendingReviewDesigns: input.pendingReviewDesigns,
    blockOnPendingReviewDesigns: input.blockOnPendingReviewDesigns !== false,
    cwd: cleanWorkspacePath(input.cwd),
    resolvedCwd: null,
    git: null,
    activeTurnAgents: [],
  };

  const composite = new CompositeArchiveGuard(input.guards ?? createDefaultArchiveGuards());
  const verdict = await composite.evaluate(ctx);
  const reasons = verdict.warnings.filter(w => w.severity === "block").map(w => w.message);

  return {
    safe: verdict.allowed && reasons.length === 0,
    workspaceId: wsId,
    cwd: ctx.cwd,
    bound,
    activeTurnAgents: ctx.activeTurnAgents,
    git: ctx.git,
    reasons,
    warnings: verdict.warnings,
  };
}
