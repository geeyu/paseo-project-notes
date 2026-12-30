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
import { isAgentMidTurn, wrapPaseoHost, type HostAgentSnapshot, type PaseoHostGateway } from "./paseo-host-gateway";
import { DEFAULT_GIT_TIMEOUT_MS, getRuntimeConfig, type RuntimeConfig } from "./runtime-config";
import { withTimeout } from "./timeout";

const execFileAsync = promisify(execFile);

/** Default hard timeout for read-only git archive safety probes (ms). */
export const GIT_GATE_TIMEOUT_MS = DEFAULT_GIT_TIMEOUT_MS;
const GIT_MAX_BUFFER_BYTES = 1024 * 1024;
const PASEO_LOOKUP_TIMEOUT_MS = 2_500;
const GIT_GATE_CACHE_TTL_MS = 5_000;
const gitGateExecLimit = pLimit(6);
const COMMON_GIT_WATCH_RELS = [
  "packed-refs", "refs/stash", "refs/heads", "refs/heads/main", "refs/heads/master",
  "refs/remotes/origin", "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master",
];

interface GitGateCacheEntry { result: GitWorkspaceCheckResult; expiresAt: number; watchPaths: string[]; fingerprint: string; }
const gitGateCache = new LRUCache<string, GitGateCacheEntry>({ max: 256 });
const gitGateInFlight = new Map<string, Promise<GitWorkspaceCheckResult>>();

export function clearGitGateCache(): void {
  gitGateCache.clear();
  gitGateInFlight.clear();
}

export interface GitWorkspaceCheckResult {
  isGitRepo: boolean; isLinkedWorktree: boolean; clean: boolean; timedOut?: boolean;
  cwd: string; branch: string | null; dirtyFiles: string[]; untrackedFiles: string[];
  unpushedCommits: string[]; compareRef: string | null; stashCount: number; stashes: string[];
  reasons: string[]; error?: string | null;
}
export interface PaseoAgentSnapshotLike {
  id?: string | null; workspaceId?: string | null; cwd?: string | null; title?: string | null;
  status?: string | null; archivedAt?: string | null; activeTurn?: unknown;
  pendingPermissions?: unknown[]; pendingPermissionCount?: number;
}
export interface PaseoArchiveCheckHost {
  workspaces?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    list?: (opts?: any) => Promise<unknown> | unknown;
    ref?: (id: string) => { directory?: string | null; current?: () => unknown; refresh?: () => Promise<unknown> | unknown } | null | undefined;
  };
  agents?: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    list?: (opts?: any) => Promise<unknown> | unknown;
    ref?: (id: string) => {
      current?: () => unknown;
      refresh?: () => Promise<unknown> | unknown;
      get?: () => Promise<unknown> | unknown;
    } | null | undefined;
  };
}
export interface ResolveWorkspaceCwdOptions {
  candidateAgentIds?: readonly string[];
  config?: RuntimeConfig;
  fetchWorkspace?: (id: string) => Promise<{ workspaceDirectory?: string | null; directory?: string | null; projectRootPath?: string | null; projectId?: string | null; archivedAt?: string | null } | null>;
}
export interface ResolvedWorkspaceCwd {
  cwd: string | null; projectId: string | null; found: boolean; lookupFailed: boolean; hasLookupCapability: boolean; error?: string | null;
}
export interface PendingReviewDesignInfo { designId: string; title?: string; state: string; openDecisions?: number; }
export interface ArchiveGuardWarning { guard: string; code: string; severity: "block" | "warn"; message: string; details?: Record<string, unknown>; }
export interface ArchiveGuardResult { allowed: boolean; warnings: ArchiveGuardWarning[]; }
export interface ArchiveGuardContext {
  readonly workspaceId: string; readonly bound: boolean; readonly paseo?: PaseoArchiveCheckHost;
  readonly gateway?: PaseoHostGateway; readonly candidateAgentIds: readonly string[]; readonly checkActiveTurns: boolean;
  readonly checkGit: (cwd: string) => Promise<GitWorkspaceCheckResult>; readonly config: RuntimeConfig;
  readonly pendingReviewDesigns?: readonly PendingReviewDesignInfo[]; readonly blockOnPendingReviewDesigns: boolean;
  cwd: string | null; resolvedCwd: ResolvedWorkspaceCwd | null; git: GitWorkspaceCheckResult | null;
  readonly activeTurnAgents: Array<{ agentId: string; status: string; title: string | null }>;
}
export interface ArchiveGuard { readonly id: string; evaluate(ctx: ArchiveGuardContext): Promise<ArchiveGuardResult> | ArchiveGuardResult; }
export interface WorkspaceArchiveSafetyInput {
  workspaceId: string; cwd?: string | null; bound?: boolean; paseo?: PaseoArchiveCheckHost;
  records?: readonly LaunchRecord[]; candidateAgentIds?: readonly string[];
  checkGit?: (cwd: string) => Promise<GitWorkspaceCheckResult>; checkActiveTurns?: boolean;
  timeoutMs?: number; config?: RuntimeConfig; pendingReviewDesigns?: readonly PendingReviewDesignInfo[];
  blockOnPendingReviewDesigns?: boolean; guards?: readonly ArchiveGuard[];
}
export interface WorkspaceArchiveSafetyResult {
  safe: boolean; workspaceId: string; cwd: string | null; bound: boolean;
  activeTurnAgents: Array<{ agentId: string; status: string; title: string | null }>;
  git: GitWorkspaceCheckResult | null; reasons: string[]; warnings?: ArchiveGuardWarning[];
}

const errorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    return typeof stderr === "string" && stderr.trim() ? stderr.trim() : error.message;
  }
  return String(error ?? "unknown error");
};
const isTimeoutError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const e = error as { code?: unknown; killed?: unknown; message?: unknown };
  return e.code === "ETIMEDOUT" || e.killed === true || (typeof e.message === "string" && /timed?\s*out/i.test(e.message));
};
const cleanWorkspacePath = (v: unknown): string | null =>
  typeof v === "string" && v.trim() && !v.trim().startsWith("pn:") ? v.trim() : null;
const splitNonEmptyLines = (raw: string): string[] =>
  raw.split("\n").map(line => line.replace(/\r$/, "")).filter(Boolean);
const formatIssueList = (count: number, label: string, items: readonly string[], limit: number, sep: string): string =>
  `${count} ${label}: ${items.slice(0, limit).join(sep)}${count > limit ? " ..." : ""}`;
const formatUnpushedReason = (commits: readonly string[], compareRef: string | null): string =>
  formatIssueList(commits.length, `unpushed/unmerged commit(s) (vs ${compareRef ?? "HEAD"})`, commits, 5, "; ");

function parsePorcelainV1(statusOut: string): { dirtyFiles: string[]; untrackedFiles: string[] } {
  const dirtyFiles: string[] = [], untrackedFiles: string[] = [];
  for (const line of splitNonEmptyLines(statusOut)) {
    if (line.length < 4) continue;
    (line.startsWith("?? ") ? untrackedFiles : dirtyFiles).push(line.slice(3));
  }
  return { dirtyFiles, untrackedFiles };
}

function makeGitResult(cwd: string, overrides: Partial<GitWorkspaceCheckResult> = {}): GitWorkspaceCheckResult {
  return {
    isGitRepo: false, isLinkedWorktree: false, clean: true, timedOut: false, cwd, branch: null,
    dirtyFiles: [], untrackedFiles: [], unpushedCommits: [], compareRef: null, stashCount: 0, stashes: [], reasons: [], error: null,
    ...overrides,
  };
}

async function computeWatchPathsFingerprint(paths: readonly string[]): Promise<string> {
  return (await Promise.all(paths.map(async target => {
    try { const s = await stat(target, { bigint: true }); return `${target}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.nlink}`; }
    catch { return `${target}:-`; }
  }))).join("|");
}

function buildGitWatchPaths(cwd: string, gitDir: string | null, commonDir: string | null, branch: string | null, compareRef: string | null): string[] {
  const paths = new Set<string>([cwd]);
  if (!gitDir) { paths.add(path.join(cwd, ".git")); return [...paths]; }
  const common = commonDir ?? gitDir;
  paths.add(gitDir);
  paths.add(path.join(gitDir, "HEAD"));
  paths.add(path.join(gitDir, "index"));
  for (const rel of COMMON_GIT_WATCH_RELS) paths.add(path.join(common, rel));
  if (branch && branch !== "HEAD") {
    paths.add(path.join(common, "refs/heads", branch));
    paths.add(path.join(common, "refs/remotes/origin", branch));
  }
  if (compareRef && !compareRef.includes("..")) {
    paths.add(path.join(common, compareRef.includes("/") ? "refs/remotes" : "refs/heads", compareRef));
  }
  return [...paths];
}

function isStrictParentDir(parentDir: string, childDir: string): boolean {
  const rel = path.relative(parentDir, childDir);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function runGit(cwd: string, args: readonly string[], timeoutMs: number, config: RuntimeConfig = getRuntimeConfig()): Promise<string> {
  const remainingMs = Math.floor(timeoutMs);
  if (remainingMs <= 0) {
    const err = new Error("Git safety probe timed out");
    (err as { code?: string }).code = "ETIMEDOUT";
    throw err;
  }
  const { stdout } = await gitGateExecLimit(() =>
    execFileAsync("git", ["-c", "core.quotepath=false", "-c", "color.ui=false", ...args], {
      cwd, timeout: remainingMs, maxBuffer: GIT_MAX_BUFFER_BYTES,
      env: { ...config.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, encoding: "utf8",
    }),
  );
  return stdout;
}

// ---------------------------------------------------------------------------
// 1. Deterministic Read-Only Git Probe
// ---------------------------------------------------------------------------

export async function checkGitWorkspaceClean(
  cwd: string | null | undefined,
  options: { timeoutMs?: number; bypassCache?: boolean; config?: RuntimeConfig } = {},
): Promise<GitWorkspaceCheckResult> {
  const trimmed = typeof cwd === "string" ? cwd.trim() : "";
  if (!trimmed || trimmed.startsWith("pn:")) return makeGitResult(trimmed);

  const config = options.config ?? getRuntimeConfig();
  const resolvedTrimmed = path.resolve(trimmed);
  const totalTimeout = options.timeoutMs ?? config.gitTimeoutMs;
  const useCache = !options.bypassCache && totalTimeout > 0;

  if (useCache) {
    const cached = gitGateCache.get(resolvedTrimmed);
    if (cached && Date.now() < cached.expiresAt) {
      if ((await computeWatchPathsFingerprint(cached.watchPaths)) === cached.fingerprint) {
        if (!cached.result.isGitRepo) return cached.result;
        try {
          const live = parsePorcelainV1(await runGit(trimmed, ["status", "--porcelain=v1", "-unormal"], Math.min(totalTimeout, 1_500), config));
          if (
            live.dirtyFiles.length === cached.result.dirtyFiles.length
            && live.untrackedFiles.length === cached.result.untrackedFiles.length
            && live.dirtyFiles.every((f, i) => f === cached.result.dirtyFiles[i])
            && live.untrackedFiles.every((f, i) => f === cached.result.untrackedFiles[i])
          ) return cached.result;
        } catch { /* fall through */ }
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
      gitGateCache.set(resolvedTrimmed, {
        result, expiresAt: Date.now() + GIT_GATE_CACHE_TTL_MS, watchPaths,
        fingerprint: await computeWatchPathsFingerprint(watchPaths),
      });
    }
    return result;
  })();

  if (!useCache) return probe;
  gitGateInFlight.set(resolvedTrimmed, probe);
  try { return await probe; } finally { if (gitGateInFlight.get(resolvedTrimmed) === probe) gitGateInFlight.delete(resolvedTrimmed); }
}

async function probeGitWorkspaceCleanUncached(
  trimmed: string,
  resolvedTrimmed: string,
  totalTimeout: number,
  config: RuntimeConfig,
): Promise<{ result: GitWorkspaceCheckResult; gitDir: string | null; gitCommonDir: string | null }> {
  const nonGit = { result: makeGitResult(trimmed), gitDir: null, gitCommonDir: null };
  try {
    if (!(await stat(trimmed)).isDirectory()) return nonGit;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return nonGit;
    const detail = errorMessage(error);
    return { gitDir: null, gitCommonDir: null, result: makeGitResult(trimmed, { isGitRepo: true, clean: false, reasons: [`Unable to inspect workspace directory: ${detail}`], error: detail }) };
  }

  const deadline = Date.now() + totalTimeout;
  const rem = () => deadline - Date.now();
  const gitOpt = (args: readonly string[]) =>
    runGit(trimmed, args, rem(), config).then(s => s.trim() || null).catch(e => { if (isTimeoutError(e)) throw e; return null; });
  const refExists = (ref: string) =>
    runGit(trimmed, ["rev-parse", "--verify", "--quiet", ref], rem(), config).then(() => true).catch(e => { if (isTimeoutError(e)) throw e; return false; });
  const logCommits = async (range: string, max = 50) =>
    splitNonEmptyLines(await runGit(trimmed, ["log", "--oneline", "-n", String(max), range], rem(), config));

  let insideWorkTree = false, isLinkedWorktree = false, topLevel = "";
  let resolvedGitDir: string | null = null, resolvedGitCommonDir: string | null = null;
  try {
    const lines = splitNonEmptyLines(await runGit(trimmed, ["rev-parse", "--is-inside-work-tree", "--git-dir", "--git-common-dir", "--show-toplevel"], rem(), config));
    insideWorkTree = lines[0]?.trim() === "true";
    const gitDir = lines[1]?.trim() ?? "", gitCommonDir = lines[2]?.trim() ?? "";
    topLevel = lines[3]?.trim() ?? "";
    if (insideWorkTree && gitDir) {
      resolvedGitDir = path.resolve(trimmed, gitDir);
      resolvedGitCommonDir = gitCommonDir && gitCommonDir !== "--git-common-dir" ? path.resolve(trimmed, gitCommonDir) : resolvedGitDir;
      isLinkedWorktree = resolvedGitDir !== resolvedGitCommonDir;
    }
  } catch (error) {
    const detail = errorMessage(error);
    if (/not a git repository|must be run in a work tree/i.test(detail)) return nonGit;
    const timedOut = isTimeoutError(error);
    return {
      gitDir: null, gitCommonDir: null,
      result: makeGitResult(trimmed, {
        isGitRepo: true, clean: false, timedOut, error: detail,
        reasons: [timedOut ? `Git safety probe timed out after ${totalTimeout}ms` : `Git repository check failed: ${detail}`],
      }),
    };
  }
  if (!insideWorkTree) return nonGit;

  // Prevent `$HOME/.git` or parent dotfile repos from poisoning managed/internal workspaces.
  if (topLevel && topLevel !== "--show-toplevel") {
    const resolvedTop = path.resolve(trimmed, topLevel);
    const canonicalTrimmed = await realpath(trimmed).catch(() => resolvedTrimmed);
    if (resolvedTop !== resolvedTrimmed && resolvedTop !== canonicalTrimmed) {
      const resolvedHome = path.resolve(homedir());
      const canonicalHome = await realpath(resolvedHome).catch(() => resolvedHome);
      const topIsHome = resolvedTop === resolvedHome || resolvedTop === canonicalHome;
      const topIsStrictParent = isStrictParentDir(resolvedTop, resolvedTrimmed) || isStrictParentDir(resolvedTop, canonicalTrimmed);
      if (topIsHome || (isInternalOrManagedPath(trimmed, config.env as Record<string, string | undefined>) && topIsStrictParent)) return nonGit;
    }
  }

  let dirtyFiles: string[] = [], untrackedFiles: string[] = [], unpushedCommits: string[] = [], stashes: string[] = [];
  let compareRef: string | null = null, branch: string | null = null, stashCount = 0;

  try {
    ({ dirtyFiles, untrackedFiles } = parsePorcelainV1(await runGit(trimmed, ["status", "--porcelain=v1", "-unormal"], rem(), config)));

    if (await refExists("HEAD")) {
      branch = await gitOpt(["rev-parse", "--abbrev-ref", "HEAD"]);
      const isDetached = !branch || branch === "HEAD";
      const findUnmerged = async (knownUpstream?: string | null): Promise<{ ref: string; commits: string[] }> => {
        const up = knownUpstream !== undefined ? knownUpstream : await gitOpt(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
        if (up) return { ref: up, commits: await logCommits("@{u}..HEAD") };
        for (const c of ["origin/HEAD", "origin/main", "origin/master"] as const) {
          if (await refExists(c)) return { ref: c, commits: await logCommits(`${c}..HEAD`) };
        }
        for (const c of ["main", "master"] as const) {
          if (branch !== c && await refExists(`refs/heads/${c}`)) return { ref: c, commits: await logCommits(`${c}..HEAD`) };
        }
        return { ref: "no-upstream-or-baseline", commits: await logCommits("HEAD", 20) };
      };

      if (isLinkedWorktree || isDetached) {
        const safeRef = splitNonEmptyLines(await runGit(trimmed, ["for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/heads", "refs/remotes"], rem(), config))
          .find(r => r.startsWith("refs/remotes/") || (r.startsWith("refs/heads/") && (isDetached || r.slice(11) !== branch)));
        if (safeRef) {
          compareRef = safeRef.replace(/^refs\/(?:heads|remotes)\//, "");
        } else {
          ({ ref: compareRef, commits: unpushedCommits } = await findUnmerged());
          if (unpushedCommits.length === 0) { compareRef = "isolated-head"; unpushedCommits = await logCommits("HEAD", 20); }
        }
      } else {
        const upstream = await gitOpt(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
        if (upstream) {
          compareRef = upstream;
          unpushedCommits = await logCommits("@{u}..HEAD");
        } else {
          const remotes = splitNonEmptyLines(await runGit(trimmed, ["for-each-ref", "--contains", "HEAD", "--format=%(refname:short)", "refs/remotes"], rem(), config));
          if (remotes.length > 0) {
            compareRef = remotes[0]!;
          } else {
            ({ ref: compareRef, commits: unpushedCommits } = await findUnmerged(null));
            if (compareRef === "no-upstream-or-baseline") {
              const otherLocal = splitNonEmptyLines((await gitOpt(["for-each-ref", "--contains", "HEAD", "--format=%(refname:short)", "refs/heads"])) ?? "").filter(r => r !== branch);
              if (otherLocal.length > 0) { compareRef = otherLocal[0]!; unpushedCommits = []; }
            }
          }
        }
      }
    }

    const allStashes = splitNonEmptyLines(await runGit(trimmed, ["stash", "list", "--format=%gd: %s"], rem(), config));
    const branchStashRe = branch && branch !== "HEAD"
      ? new RegExp(`(?:^|:\\s+)(?:WIP on|On)\\s+${branch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`)
      : /(?:^|:\s+)(?:WIP on|On)\s+(?:\(no branch\)|HEAD):/;
    const relevantStashes = isLinkedWorktree ? allStashes.filter(l => branchStashRe.test(l)) : allStashes;
    stashCount = relevantStashes.length;
    stashes = relevantStashes.slice(0, 20);
  } catch (error) {
    const detail = errorMessage(error), timedOut = isTimeoutError(error);
    return {
      gitDir: resolvedGitDir, gitCommonDir: resolvedGitCommonDir,
      result: makeGitResult(trimmed, {
        isGitRepo: true, isLinkedWorktree, clean: false, timedOut, branch, dirtyFiles, untrackedFiles, unpushedCommits,
        compareRef, stashCount, stashes, error: detail,
        reasons: [timedOut ? `Git safety probe timed out after ${totalTimeout}ms` : `Git safety check failed: ${detail}`],
      }),
    };
  }

  const reasons: string[] = [];
  if (dirtyFiles.length > 0) reasons.push(formatIssueList(dirtyFiles.length, "uncommitted change(s)", dirtyFiles, 5, ", "));
  if (untrackedFiles.length > 0) reasons.push(formatIssueList(untrackedFiles.length, "untracked file(s)", untrackedFiles, 5, ", "));
  if (unpushedCommits.length > 0) reasons.push(formatUnpushedReason(unpushedCommits, compareRef));
  if (stashCount > 0) reasons.push(formatIssueList(stashCount, "git stash entry(ies)", stashes, 3, "; "));
  return {
    gitDir: resolvedGitDir, gitCommonDir: resolvedGitCommonDir,
    result: makeGitResult(trimmed, {
      isGitRepo: true, isLinkedWorktree, clean: reasons.length === 0, branch,
      dirtyFiles, untrackedFiles, unpushedCommits, compareRef, stashCount, stashes, reasons,
    }),
  };
}

// ---------------------------------------------------------------------------
// 2. PaseoHostGateway ACL Workspace Directory Resolution (Fail-Closed)
// ---------------------------------------------------------------------------

const pickWorkspaceDir = (rec: Record<string, unknown>): string | null =>
  cleanWorkspacePath(rec.workspaceDirectory) ?? cleanWorkspacePath(rec.directory) ?? cleanWorkspacePath(rec.projectRootPath);

export async function resolveWorkspaceCwd(
  paseo: PaseoArchiveCheckHost | undefined,
  workspaceId: string,
  options?: ResolveWorkspaceCwdOptions,
): Promise<ResolvedWorkspaceCwd> {
  const wsId = workspaceId.trim();
  if (!wsId || !paseo) return { cwd: null, projectId: null, found: false, lookupFailed: false, hasLookupCapability: false, error: null };

  const config = options?.config ?? getRuntimeConfig();
  const gateway = wrapPaseoHost(paseo);
  const hasRef = typeof paseo.workspaces?.ref === "function";
  const hasList = typeof paseo.workspaces?.list === "function";
  const hasLookupCapability = hasRef || hasList || typeof options?.fetchWorkspace === "function";

  let cwd: string | null = null, projectId: string | null = null, found = false, lookupFailed = false, lastError: string | null = null;

  const record = await gateway.getWorkspaceRecord(wsId, { timeoutMs: PASEO_LOOKUP_TIMEOUT_MS, includeDaemonFallback: false });
  if (record) { found = true; cwd = cleanWorkspacePath(record.cwd ?? record.worktreePath); projectId = record.projectId ?? null; }
  if (!cwd) {
    const resolved = cleanWorkspacePath(await gateway.resolveWorkspaceCwd(wsId, { timeoutMs: PASEO_LOOKUP_TIMEOUT_MS, includeDaemonFallback: false }));
    if (resolved) { found = true; cwd = resolved; }
  }
  if (!found && hasList) {
    const listed = await gateway.listWorkspaces(paseo, { timeoutMs: PASEO_LOOKUP_TIMEOUT_MS, includeInternal: true, bypassCache: true });
    if (!listed.ok) { lookupFailed = true; lastError = "workspace directory lookup failed"; }
  }
  if (!found && !lookupFailed && hasRef) {
    const ref = paseo.workspaces!.ref!(wsId);
    if (ref && typeof ref.refresh === "function") {
      try {
        const refreshed = await withTimeout(Promise.resolve(ref.refresh()), PASEO_LOOKUP_TIMEOUT_MS);
        if (refreshed && typeof refreshed === "object" && !Array.isArray(refreshed)) {
          const rec = refreshed as Record<string, unknown>;
          found = true;
          cwd = pickWorkspaceDir(rec) ?? cwd;
          projectId = (typeof rec.projectId === "string" ? rec.projectId : null) ?? projectId;
        }
      } catch (error) { lookupFailed = true; lastError ??= errorMessage(error); }
    }
  }
  if (!cwd && typeof paseo.agents?.list === "function") {
    const listed = await gateway.listAgents(paseo, { includeArchived: false, pageLimit: 200, timeoutMs: PASEO_LOOKUP_TIMEOUT_MS, bypassCache: true });
    if (listed.ok) {
      const agentCwd = cleanWorkspacePath(listed.agents.find(a => a.workspaceId === wsId && cleanWorkspacePath(a.cwd))?.cwd);
      if (agentCwd) { found = true; cwd = agentCwd; }
    } else { lookupFailed = true; lastError ??= "agent directory lookup failed"; }
  }
  if (!cwd && options?.candidateAgentIds?.length) {
    for (const agentId of new Set(options.candidateAgentIds.map(id => (typeof id === "string" ? id.trim() : "")).filter(Boolean))) {
      const snap = await gateway.inspectAgent(paseo, agentId, { timeoutMs: PASEO_LOOKUP_TIMEOUT_MS, preferCurrentFirst: true, fallbackToList: false });
      const candidateCwd = snap && (!snap.workspaceId || snap.workspaceId === wsId) ? cleanWorkspacePath(snap.cwd) : null;
      if (candidateCwd) { found = true; cwd = candidateCwd; break; }
    }
  }
  if (!cwd && !found) {
    const fetcher = options?.fetchWorkspace ?? (!config.isTest ? fetchDaemonWorkspace : null);
    if (fetcher) {
      try {
        const daemonWs = await withTimeout(Promise.resolve(fetcher(wsId)), PASEO_LOOKUP_TIMEOUT_MS);
        if (daemonWs) { found = true; cwd = pickWorkspaceDir(daemonWs as unknown as Record<string, unknown>) ?? cwd; projectId = daemonWs.projectId ?? projectId; }
      } catch (error) { lookupFailed = true; lastError ??= errorMessage(error); }
    }
  }
  return { cwd: cleanWorkspacePath(cwd), projectId, found, lookupFailed, hasLookupCapability, error: lastError };
}

// ---------------------------------------------------------------------------
// 3. ArchiveGuard[] Composite Pattern
// ---------------------------------------------------------------------------

const PASS: ArchiveGuardResult = { allowed: true, warnings: [] };
const warn = (guard: string, code: string, message: string, details?: Record<string, unknown>, severity: ArchiveGuardWarning["severity"] = "block"): ArchiveGuardWarning =>
  ({ guard, code, severity, message, ...(details ? { details } : {}) });
const verdictOf = (warnings: ArchiveGuardWarning[]): ArchiveGuardResult => ({ allowed: warnings.every(w => w.severity !== "block"), warnings });
const isAgentRunningTurn = (a: Pick<HostAgentSnapshot, "status" | "archivedAt" | "activeTurn" | "pendingPermissions" | "pendingPermissionCount">): boolean =>
  !a.archivedAt && (isAgentMidTurn(a) || (Array.isArray(a.pendingPermissions) && a.pendingPermissions.length > 0) || (typeof a.pendingPermissionCount === "number" && a.pendingPermissionCount > 0));

export class BoundWorkspaceGuard implements ArchiveGuard {
  readonly id = "bound-workspace";
  evaluate(ctx: ArchiveGuardContext): ArchiveGuardResult {
    return ctx.bound ? verdictOf([warn(this.id, "bound_workspace", "Workspace is manually bound (bound=true); automated archiving is forbidden")]) : PASS;
  }
}

export class ActiveAgentsGuard implements ArchiveGuard {
  readonly id = "active-agents";
  async evaluate(ctx: ArchiveGuardContext): Promise<ArchiveGuardResult> {
    if (!ctx.checkActiveTurns || !ctx.paseo?.agents) return PASS;
    const warnings: ArchiveGuardWarning[] = [], gateway = ctx.gateway ?? wrapPaseoHost(ctx.paseo), seen = new Set<string>();
    const record = (ag: HostAgentSnapshot) => {
      if (!ag.archivedAt && isAgentRunningTurn(ag) && !ctx.activeTurnAgents.some(x => x.agentId === ag.id)) {
        ctx.activeTurnAgents.push({ agentId: ag.id, status: ag.status ?? "running", title: ag.title ?? null });
      }
    };

    const candidateSet = new Set(ctx.candidateAgentIds);
    if (typeof ctx.paseo.agents.list === "function") {
      const listed = await gateway.listAgents(ctx.paseo, { includeArchived: false, pageLimit: 200, timeoutMs: PASEO_LOOKUP_TIMEOUT_MS, bypassCache: true });
      if (listed.ok) {
        for (const ag of listed.agents) {
          if (ag.workspaceId === ctx.workspaceId || candidateSet.has(ag.id)) {
            seen.add(ag.id);
            record(ag);
          }
        }
      } else {
        let detail = "agent directory lookup failed";
        try { await withTimeout(Promise.resolve(ctx.paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } })), PASEO_LOOKUP_TIMEOUT_MS); }
        catch (err) { detail = errorMessage(err); }
        warnings.push(warn(this.id, "active_agents_lookup_failed", `Unable to verify active turns before archive: ${detail}`));
      }
    }

    for (const agentId of ctx.candidateAgentIds) {
      if (seen.has(agentId)) continue;
      const snap = await gateway.inspectAgent(ctx.paseo, agentId, { timeoutMs: PASEO_LOOKUP_TIMEOUT_MS, fallbackToList: false });
      if (snap) { record(snap); continue; }
      if (typeof ctx.paseo.agents.ref === "function") {
        let agentRef: { current?: () => unknown; refresh?: () => Promise<unknown> | unknown; get?: () => Promise<unknown> | unknown } | null | undefined;
        try {
          agentRef = ctx.paseo.agents.ref(agentId);
        } catch (err) {
          warnings.push(warn(this.id, "active_agent_probe_failed", `Unable to verify active turn for agent ${agentId} before archive: ${errorMessage(err)}`, { agentId }));
          continue;
        }
        let probeFailed = false;
        if (agentRef && typeof agentRef.refresh === "function") {
          try { await withTimeout(Promise.resolve().then(() => agentRef!.refresh!()), PASEO_LOOKUP_TIMEOUT_MS); }
          catch (err) {
            probeFailed = true;
            warnings.push(warn(this.id, "active_agent_probe_failed", `Unable to verify active turn for agent ${agentId} before archive: ${errorMessage(err)}`, { agentId }));
          }
        }
        if (!probeFailed && agentRef && typeof agentRef.get === "function") {
          try { await withTimeout(Promise.resolve().then(() => agentRef!.get!()), PASEO_LOOKUP_TIMEOUT_MS); }
          catch (err) {
            warnings.push(warn(this.id, "active_agent_probe_failed", `Unable to verify active turn for agent ${agentId} before archive: ${errorMessage(err)}`, { agentId }));
          }
        }
      }
    }
    if (ctx.activeTurnAgents.length > 0) {
      warnings.push(warn(this.id, "active_agents", `${ctx.activeTurnAgents.length} agent(s) still running or waiting in workspace: ${ctx.activeTurnAgents.map(a => `${a.agentId}(${a.status})`).join(", ")}`, { agents: ctx.activeTurnAgents }));
    }
    return verdictOf(warnings);
  }
}

export class WorkspaceCwdGuard implements ArchiveGuard {
  readonly id = "workspace-cwd";
  async evaluate(ctx: ArchiveGuardContext): Promise<ArchiveGuardResult> {
    const warnings: ArchiveGuardWarning[] = [];
    if (!ctx.cwd) {
      if (ctx.paseo) {
        ctx.resolvedCwd = await resolveWorkspaceCwd(ctx.paseo, ctx.workspaceId, { candidateAgentIds: ctx.candidateAgentIds, config: ctx.config });
        ctx.cwd = ctx.resolvedCwd.cwd;
      } else {
        warnings.push(warn(this.id, "workspace_cwd_no_host", `Unable to inspect workspace ${ctx.workspaceId} directory before archive (no Paseo host provided)`));
      }
    }
    if (ctx.cwd) {
      ctx.git ??= await ctx.checkGit(ctx.cwd);
    } else if (ctx.resolvedCwd && !(ctx.resolvedCwd.found && ctx.resolvedCwd.projectId === null && !ctx.resolvedCwd.lookupFailed)) {
      if (ctx.resolvedCwd.projectId) warnings.push(warn(this.id, "workspace_cwd_missing_for_repo", `Unable to resolve workspace directory for repository ${ctx.resolvedCwd.projectId} to verify Git cleanliness`));
      else if (ctx.resolvedCwd.lookupFailed) warnings.push(warn(this.id, "workspace_cwd_lookup_failed", `Workspace directory lookup failed before archive: ${ctx.resolvedCwd.error ?? "unknown error"}`));
      else warnings.push(warn(this.id, "workspace_cwd_not_found", `Unable to confirm workspace ${ctx.workspaceId} directory before archive (workspace not found or metadata unavailable)`));
    }
    return verdictOf(warnings);
  }
}

export class DirtyWorktreeGuard implements ArchiveGuard {
  readonly id = "dirty-worktree";
  evaluate(ctx: ArchiveGuardContext): ArchiveGuardResult {
    const git = ctx.git;
    if (!git || !git.isGitRepo) return PASS;
    if (git.timedOut || git.error) {
      const msg = git.reasons[0] ?? (git.timedOut ? "Git safety probe timed out" : `Git safety check failed: ${git.error}`);
      return verdictOf([warn(this.id, git.timedOut ? "git_probe_timeout" : "git_probe_error", msg, { timedOut: Boolean(git.timedOut), error: git.error ?? null })]);
    }
    const warnings: ArchiveGuardWarning[] = [];
    if (git.dirtyFiles.length > 0) warnings.push(warn(this.id, "dirty_worktree", formatIssueList(git.dirtyFiles.length, "uncommitted change(s)", git.dirtyFiles, 5, ", "), { files: git.dirtyFiles }));
    if (git.untrackedFiles.length > 0) warnings.push(warn(this.id, "untracked_files", formatIssueList(git.untrackedFiles.length, "untracked file(s)", git.untrackedFiles, 5, ", "), { files: git.untrackedFiles }));
    if (git.stashCount > 0) warnings.push(warn(this.id, "git_stash", formatIssueList(git.stashCount, "git stash entry(ies)", git.stashes, 3, "; "), { count: git.stashCount, stashes: git.stashes }));
    if (warnings.length === 0 && !git.clean && git.unpushedCommits.length === 0 && git.reasons.length > 0) {
      for (const reason of git.reasons) warnings.push(warn(this.id, "dirty_worktree", reason));
    }
    return verdictOf(warnings);
  }
}

export class UnpushedCommitsGuard implements ArchiveGuard {
  readonly id = "unpushed-commits";
  evaluate(ctx: ArchiveGuardContext): ArchiveGuardResult {
    const git = ctx.git;
    if (!git || !git.isGitRepo || git.unpushedCommits.length === 0) return PASS;
    return verdictOf([warn(this.id, "unpushed_commits", formatUnpushedReason(git.unpushedCommits, git.compareRef), { compareRef: git.compareRef, commits: git.unpushedCommits })]);
  }
}

export class PendingReviewDesignGuard implements ArchiveGuard {
  readonly id = "pending-review-design";
  evaluate(ctx: ArchiveGuardContext): ArchiveGuardResult {
    const pending = (ctx.pendingReviewDesigns ?? []).filter(d => d.state === "in_review" || (d.openDecisions ?? 0) > 0);
    if (pending.length === 0) return PASS;
    const sev: ArchiveGuardWarning["severity"] = ctx.blockOnPendingReviewDesigns ? "block" : "warn";
    return verdictOf(pending.map(d => warn(this.id, "pending_review_design", `Design "${d.title ?? d.designId}" is still pending review (state=${d.state}, openDecisions=${d.openDecisions ?? 0})`, { designId: d.designId, state: d.state, openDecisions: d.openDecisions ?? 0 }, sev)));
  }
}

export class CompositeArchiveGuard implements ArchiveGuard {
  readonly id = "composite-archive-guard";
  constructor(private readonly guards: readonly ArchiveGuard[]) {}
  async evaluate(ctx: ArchiveGuardContext): Promise<ArchiveGuardResult> {
    const warnings: ArchiveGuardWarning[] = [];
    let allowed = true;
    for (const guard of this.guards) {
      const res = await guard.evaluate(ctx);
      if (!res.allowed) allowed = false;
      if (res.warnings.length > 0) warnings.push(...res.warnings);
    }
    return { allowed, warnings };
  }
}

export function createDefaultArchiveGuards(): ArchiveGuard[] {
  return [new BoundWorkspaceGuard(), new ActiveAgentsGuard(), new WorkspaceCwdGuard(), new DirtyWorktreeGuard(), new UnpushedCommitsGuard(), new PendingReviewDesignGuard()];
}

export async function checkWorkspaceArchiveSafety(input: WorkspaceArchiveSafetyInput): Promise<WorkspaceArchiveSafetyResult> {
  const wsId = input.workspaceId.trim(), config = input.config ?? getRuntimeConfig();
  const matching = (input.records ?? []).filter(r => r.workspaceId === wsId);
  const candidateAgentIds = [...new Set([
    ...(input.candidateAgentIds ?? []),
    ...matching.filter(r => !r.archivedAt && typeof r.agentId === "string" && r.agentId.trim()).map(r => r.agentId!),
  ].map(id => id.trim()).filter(Boolean))];
  const bound = Boolean(input.bound) || matching.some(r => r.bound === true);
  const ctx: ArchiveGuardContext = {
    workspaceId: wsId, bound, paseo: input.paseo, gateway: input.paseo ? wrapPaseoHost(input.paseo) : undefined,
    candidateAgentIds, checkActiveTurns: input.checkActiveTurns !== false,
    checkGit: input.checkGit ?? (dir => checkGitWorkspaceClean(dir, { timeoutMs: input.timeoutMs ?? config.gitTimeoutMs, config })),
    config, pendingReviewDesigns: input.pendingReviewDesigns, blockOnPendingReviewDesigns: input.blockOnPendingReviewDesigns !== false,
    cwd: cleanWorkspacePath(input.cwd), resolvedCwd: null, git: null, activeTurnAgents: [],
  };
  const verdict = await new CompositeArchiveGuard(input.guards ?? createDefaultArchiveGuards()).evaluate(ctx);
  const reasons = verdict.warnings.filter(w => w.severity === "block").map(w => w.message);
  return { safe: verdict.allowed && reasons.length === 0, workspaceId: wsId, cwd: ctx.cwd, bound, activeTurnAgents: ctx.activeTurnAgents, git: ctx.git, reasons, warnings: verdict.warnings };
}
