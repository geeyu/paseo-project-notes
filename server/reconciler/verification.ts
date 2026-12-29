import { execFile, type ExecFileOptions } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import pLimit from "p-limit";
import type { z } from "zod";
import { compareReportBodySchema, isUserResolvedDecision } from "../../shared/canvas/design";
import type { BoardItem } from "../../shared/schema";
import { t } from "../../shared/text";
import {
  isBotControlIdentity,
  isBotInternalWorkspaceMetadata,
  isBotManagedWorkerIdentity,
  isImSubagentIdentity,
} from "../paseo-host-gateway";
import {
  DOC_OR_RESEARCH_RE,
  GIT_TIMEOUT_MS,
  TEST_FILE_RE,
  TEST_SKIP_LINE_RE,
  lockedSetOf,
  type LinkedDesignProbe,
  type WorkspaceProbe,
  type llmDecisionUpdateSchema,
  type llmDesignUpdateSchema,
} from "./types";

const execFileAsync = promisify(execFile);

/** Global concurrency limiter for background reconciler `git` subprocesses (prevents spawn storms across 50+ active Spaces). */
export const gitExecLimit = pLimit(6);

export function runGitLimited(
  args: readonly string[],
  opts: ExecFileOptions & { encoding?: BufferEncoding },
): Promise<{ stdout: string; stderr: string }> {
  return gitExecLimit(() =>
    execFileAsync("git", [...args], { ...opts, encoding: "utf8" }) as Promise<{ stdout: string; stderr: string }>,
  );
}

export interface PrecomputedGitStatusEntry {
  /** Index/staged status char (`'.'` when unmodified, `'?'` when untracked). */
  x: string;
  /** Worktree/unstaged status char (`'.'` when unmodified, `'?'` when untracked). */
  y: string;
  path: string;
  origPath?: string;
}

export interface ParsedGitStatusV2 {
  headCommit: string | null;
  branch: string | null;
  entries: PrecomputedGitStatusEntry[];
}

function unquoteGitPath(raw: string): string {
  return raw.replace(/^"(.*)"$/, "$1").trim();
}

function sliceAfterNthSpace(line: string, n: number): string {
  let idx = -1;
  for (let i = 0; i < n; i += 1) {
    idx = line.indexOf(" ", idx + 1);
    if (idx < 0) return "";
  }
  return line.slice(idx + 1);
}

/** Parses `git status --porcelain=v2 --branch -unormal` output into HEAD commit, branch, and per-file XY entries. */
export function parseGitStatusPorcelainV2(stdout: string): ParsedGitStatusV2 {
  let headCommit: string | null = null;
  let branch: string | null = null;
  const entries: PrecomputedGitStatusEntry[] = [];

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      headCommit = oid && oid !== "(initial)" ? oid.slice(0, 12) : null;
      continue;
    }
    if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length).trim();
      branch = head === "(detached)" ? "HEAD" : (head || null);
      continue;
    }
    if (line.startsWith("# ") || line.startsWith("! ")) continue;

    if (line.startsWith("1 ") && line.length >= 4) {
      const filePath = unquoteGitPath(sliceAfterNthSpace(line, 8));
      if (filePath) entries.push({ x: line[2]!, y: line[3]!, path: filePath });
    } else if (line.startsWith("2 ") && line.length >= 4) {
      const pathAndOrig = sliceAfterNthSpace(line, 9);
      const tabIdx = pathAndOrig.indexOf("\t");
      const filePath = unquoteGitPath(tabIdx >= 0 ? pathAndOrig.slice(0, tabIdx) : pathAndOrig);
      const origPath = tabIdx >= 0 ? unquoteGitPath(pathAndOrig.slice(tabIdx + 1)) : undefined;
      if (filePath) {
        entries.push({ x: line[2]!, y: line[3]!, path: filePath, ...(origPath ? { origPath } : {}) });
      }
    } else if (line.startsWith("u ") && line.length >= 4) {
      const filePath = unquoteGitPath(sliceAfterNthSpace(line, 10));
      if (filePath) entries.push({ x: line[2]!, y: line[3]!, path: filePath });
    } else if (line.startsWith("? ")) {
      const filePath = unquoteGitPath(line.slice(2));
      if (filePath) entries.push({ x: "?", y: "?", path: filePath });
    }
  }

  return { headCommit, branch, entries };
}

function normalizePorcelainPath(raw: string): string {
  const arrowIdx = raw.indexOf(" -> ");
  const chosen = arrowIdx >= 0 ? raw.slice(arrowIdx + 4) : raw;
  return chosen.replace(/^"(.*)"$/, "$1").trim();
}

function scanDiffForTestSkips(
  diffOut: string,
  seen: Set<string>,
  out: Array<{ file: string; line: string }>,
  limit = 20,
): void {
  let currentFile = "";
  for (const rawLine of diffOut.split("\n")) {
    if (out.length >= limit) break;
    if (rawLine.startsWith("+++ ")) {
      const header = rawLine.slice(4).trim();
      currentFile = header === "/dev/null" ? "" : (header.startsWith("b/") ? header.slice(2) : header);
      continue;
    }
    if (!rawLine.startsWith("+") || rawLine.startsWith("+++")) continue;
    if (!currentFile || !TEST_FILE_RE.test(currentFile)) continue;
    const addedContent = rawLine.slice(1);
    if (TEST_SKIP_LINE_RE.test(addedContent)) {
      const trimmedLine = addedContent.trim().slice(0, 160);
      const dedupeKey = `${currentFile}\0${trimmedLine}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        out.push({ file: currentFile, line: trimmedLine });
      }
    }
  }
}

/**
 * First-turn commit helper when no prior `LAST_HEAD` cursor exists yet: checks whether HEAD is strictly ahead
 * of a default baseline ref (`origin/HEAD`, `origin/main`, `origin/master`, or another local `main`/`master`)
 * or whether the HEAD commit timestamp is at or after the earliest linked task creation time.
 */
export async function detectFirstTurnBaselineAhead(
  cwd: string,
  earliestTaskCreatedAt: string | null,
  knownBranch?: string | null,
): Promise<{ ahead: boolean; baseRef: string | null }> {
  if (!cwd || cwd.startsWith("pn:")) return { ahead: false, baseRef: null };
  const opts = { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 128 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } };
  const branch = knownBranch !== undefined
    ? knownBranch
    : await runGitLimited(["rev-parse", "--abbrev-ref", "HEAD"], opts)
        .then(r => r.stdout.trim() || null)
        .catch(() => null);
  const candidates = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];
  for (const candidate of candidates) {
    if ((candidate === "main" || candidate === "master") && branch === candidate) continue;
    const exists = await runGitLimited(["rev-parse", "--verify", "--quiet", candidate], opts)
      .then(() => true)
      .catch(() => false);
    if (!exists) continue;
    const aheadLog = await runGitLimited(["log", "--format=%H %cI", "-n", "5", `${candidate}..HEAD`], opts)
      .then(r => r.stdout.trim())
      .catch(() => "");
    if (!aheadLog) continue;
    if (!earliestTaskCreatedAt) {
      return { ahead: true, baseRef: candidate };
    }
    const taskMs = Date.parse(earliestTaskCreatedAt);
    const lines = aheadLog.split("\n").map(l => l.trim()).filter(Boolean);
    const hasRecent = !Number.isFinite(taskMs) || lines.some(line => {
      const iso = line.split(/\s+/)[1] ?? "";
      const commitMs = Date.parse(iso);
      // Allow 5s clock jitter between task creation and first git commit.
      return Number.isFinite(commitMs) && commitMs >= taskMs - 5_000;
    });
    if (hasRecent) return { ahead: true, baseRef: candidate };
    return { ahead: false, baseRef: candidate };
  }
  return { ahead: false, baseRef: null };
}

/**
 * Zero-token deterministic git diff/status inspection for test deletions and newly added test skips
 * (`.skip`, `t.Skip`, `xit`, `@pytest.mark.skip`, `#[ignore]`).
 * P1-4: Filters ONLY matching test files first across unstaged, staged (`--cached`), and `prevHead..HEAD`
 * commit ranges before running `git diff --unified=0 -- <testFiles>`, preventing false positives in non-test
 * files and preventing huge non-test diffs from exhausting `maxBuffer`. Never throws.
 */
export async function probeGitVerificationSignals(
  cwd: string,
  options: { commitChanged?: boolean; prevHead?: string | null; precomputedStatus?: readonly PrecomputedGitStatusEntry[] } = {},
): Promise<{ deletedTestFiles: string[]; addedTestSkips: Array<{ file: string; line: string }> }> {
  const deletedTestFiles = new Set<string>();
  const addedTestSkips: Array<{ file: string; line: string }> = [];
  if (!cwd || cwd.startsWith("pn:")) return { deletedTestFiles: [], addedTestSkips };
  const opts = {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
  };
  const gitBase = ["-c", "core.quotepath=false", "-c", "color.ui=false"];

  try {
    const unstagedTestFiles = new Set<string>();
    const stagedTestFiles = new Set<string>();
    const committedTestFiles = new Set<string>();
    let commitRange: string | null = null;
    let hasAnyStaged = false;

    // 1. Working tree + index status (reuses precomputed status from `defaultProbeGit` when available).
    if (options.precomputedStatus !== undefined) {
      for (const entry of options.precomputedStatus) {
        if (entry.x !== "." && entry.x !== "?") hasAnyStaged = true;
        const filePath = entry.path;
        if (!TEST_FILE_RE.test(filePath)) continue;
        if (entry.x === "D" || entry.y === "D") {
          deletedTestFiles.add(filePath);
          continue;
        }
        if (entry.x !== "." && entry.x !== "?") stagedTestFiles.add(filePath);
        if (entry.y !== "." && entry.y !== "?") unstagedTestFiles.add(filePath);
      }
    } else {
      const statusRes = await runGitLimited([...gitBase, "status", "--porcelain=v1", "-unormal"], opts).catch(() => null);
      for (const rawLine of (statusRes?.stdout ?? "").split("\n")) {
        const line = rawLine.replace(/\r$/, "");
        if (line.length < 4) continue;
        const xy = line.slice(0, 2);
        if (xy[0] !== " " && xy[0] !== "?") hasAnyStaged = true;
        const filePath = normalizePorcelainPath(line.slice(3));
        if (!TEST_FILE_RE.test(filePath)) continue;
        if (xy[0] === "D" || xy[1] === "D") {
          deletedTestFiles.add(filePath);
          continue;
        }
        if (xy[0] !== " " && xy[0] !== "?") stagedTestFiles.add(filePath);
        if (xy[1] !== " " && xy[1] !== "?") unstagedTestFiles.add(filePath);
      }
    }

    // 2. Explicit staged name-status scan (only when staged entries exist; catches staged renames/deletes cleanly).
    if (hasAnyStaged) {
      const stagedNames = await runGitLimited(
        [...gitBase, "diff", "--cached", "--name-status", "--no-color", "--no-ext-diff"],
        opts,
      ).catch(() => null);
      for (const rawLine of (stagedNames?.stdout ?? "").split("\n")) {
        const parts = rawLine.trim().split(/\t+/);
        const statusCode = parts[0] ?? "";
        const filePath = parts[2] ?? parts[1] ?? "";
        if (!filePath || !TEST_FILE_RE.test(filePath)) continue;
        if (statusCode.startsWith("D")) deletedTestFiles.add(filePath);
        else stagedTestFiles.add(filePath);
      }
    }

    // 3. Multi-commit range scan (`prevHead..HEAD`, falling back to `HEAD~1..HEAD`).
    if (options.commitChanged) {
      const candidateRanges = options.prevHead ? [`${options.prevHead}..HEAD`, "HEAD~1..HEAD"] : ["HEAD~1..HEAD"];
      for (const range of candidateRanges) {
        const nameStatus = await runGitLimited(
          [...gitBase, "diff", "--name-status", "--no-color", "--no-ext-diff", range],
          opts,
        ).catch(() => null);
        if (!nameStatus) continue;
        commitRange = range;
        for (const rawLine of nameStatus.stdout.split("\n")) {
          const parts = rawLine.trim().split(/\t+/);
          const statusCode = parts[0] ?? "";
          const filePath = parts[2] ?? parts[1] ?? "";
          if (!filePath || !TEST_FILE_RE.test(filePath)) continue;
          if (statusCode.startsWith("D")) deletedTestFiles.add(filePath);
          else committedTestFiles.add(filePath);
        }
        break;
      }
    }

    // 4. Run focused `--unified=0` diffs ONLY on changed test files (unstaged, staged, and committed).
    const diffBase = [...gitBase, "diff", "--unified=0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"];
    const seenSkips = new Set<string>();

    if (unstagedTestFiles.size > 0) {
      const targets = [...unstagedTestFiles].slice(0, 40);
      const out = (await runGitLimited([...diffBase, "--", ...targets], opts).catch(() => null))?.stdout ?? "";
      scanDiffForTestSkips(out, seenSkips, addedTestSkips);
    }
    if (stagedTestFiles.size > 0 && addedTestSkips.length < 20) {
      const targets = [...stagedTestFiles].slice(0, 40);
      const out = (await runGitLimited([...diffBase, "--cached", "--", ...targets], opts).catch(() => null))?.stdout ?? "";
      scanDiffForTestSkips(out, seenSkips, addedTestSkips);
    }
    if (commitRange && committedTestFiles.size > 0 && addedTestSkips.length < 20) {
      const targets = [...committedTestFiles].slice(0, 40);
      const out = (await runGitLimited([...diffBase, commitRange, "--", ...targets], opts).catch(() => null))?.stdout ?? "";
      scanDiffForTestSkips(out, seenSkips, addedTestSkips);
    }
  } catch {
    /* ignore non-git or transient git errors */
  }
  return { deletedTestFiles: [...deletedTestFiles].slice(0, 20), addedTestSkips };
}

export function taskExpectsCodeChange(task: BoardItem, probe: WorkspaceProbe): boolean {
  const labelFlag = probe.deterministicFacts?.expectsCodeChangeLabel;
  if (labelFlag === true) return true;
  if (labelFlag === false) return false;
  // P1-8: A verified projectless non-git workspace (resolved cwd, no git repo, no repoId) should never require git commits.
  if (labelFlag === null && probe.cwd !== null && probe.git === null && probe.repoId === null) return false;
  const hasCodeRepo =
    Boolean(task.repoId && task.repoId !== "__none__")
    || Boolean(probe.repoId && probe.repoId !== "__none__");
  if (!hasCodeRepo) return false;
  const isPureDocOrResearch =
    (task.tags ?? []).some(tag => DOC_OR_RESEARCH_RE.test(tag))
    || (task.workType === "chore" && DOC_OR_RESEARCH_RE.test(task.title));
  return !isPureDocOrResearch;
}

/**
 * P0-5 hard guardrail preventing unearned automatic `done` transitions:
 * 1. Test deletions or newly added test skips ALWAYS block auto-done (even with git diff);
 * 2. Latest execution/test tool failure (`lastExecFailed`) ALWAYS blocks auto-done (even with git diff,
 *    and never washed out by subsequent read-only tool calls);
 * 3. Tasks expecting code changes (`expectsCodeChange=true`, or repo-linked non-doc/research tasks)
 *    with neither new commit nor git diff ALWAYS block auto-done (prevents verbal-only fake completions).
 */
export function getAutoDoneBlockReason(task: BoardItem, probe: WorkspaceProbe): string | null {
  const facts = probe.deterministicFacts;
  if (!facts) return null;
  const expectsCode = taskExpectsCodeChange(task, probe);

  if (facts.deletedTestFiles.length > 0 || facts.addedTestSkips.length > 0) {
    const parts: string[] = [];
    if (facts.deletedTestFiles.length > 0) {
      parts.push(`deleted: ${facts.deletedTestFiles.slice(0, 3).join(", ")}`);
    }
    if (facts.addedTestSkips.length > 0) {
      parts.push(`skipped: ${facts.addedTestSkips.slice(0, 3).map(s => s.file).join(", ")}`);
    }
    return t("reconciler.blockedDoneTestRegression", { detail: parts.join("; ") });
  }

  if (expectsCode && !facts.hasNewCommit && !facts.hasGitDiff) {
    const base = t("reconciler.blockedDoneNoCodeChange");
    return (facts.lastExecFailed || facts.lastToolCallFailed) && facts.lastFailureDetail
      ? `${base} (${facts.lastFailureDetail})`
      : base;
  }

  if (facts.lastExecFailed || facts.lastToolCallFailed) {
    if (expectsCode || facts.hasEffectiveCodeChange) {
      const base = t("reconciler.blockedDoneExecFailed");
      return facts.lastFailureDetail ? `${base} (${facts.lastFailureDetail})` : base;
    }
  }

  return null;
}

/**
 * Only structured `compare` verification reports with explicit `pass` / `pass_with_notes` verdicts
 * qualify as objective delivery-verification proof. Static design-phase quality gate reports
 * (`r-quality-gate`, HTML/Markdown drafts, or `blocked` compare verdicts) are strictly excluded.
 */
export async function hasPassedVerifyEvidence(
  reports: ReadonlyArray<{ id?: string; kind: string; format: string; file: string }>,
  dir: string,
): Promise<{ passed: boolean; summary?: string }> {
  for (const report of reports) {
    if (report.id === "r-quality-gate" || report.format !== "compare") continue;
    const raw = await readFile(path.join(dir, report.file), "utf8").catch(() => null);
    if (!raw) continue;
    try {
      const parsed = compareReportBodySchema.safeParse(JSON.parse(raw));
      if (parsed.success && (parsed.data.verdict === "pass" || parsed.data.verdict === "pass_with_notes")) {
        return { passed: true, summary: parsed.data.summary.trim().slice(0, 300) };
      }
    } catch { /* ignore malformed */ }
  }
  return { passed: false };
}

export interface ValidatedDesignUpdate {
  targetState: "implementing" | "delivered" | undefined;
  decisionUpdates: Array<z.infer<typeof llmDecisionUpdateSchema>>;
  stateWillChange: boolean;
  shouldApply: boolean;
}

/**
 * Verification & anti-hallucination guard enforcing human locks (`lockedFields`, `userLockedState`,
 * `isUserResolvedDecision`), human baseline approval boundaries, bot session isolation, and P0-5 auto-done checks.
 */
export class VerificationGuard {
  /** True when background reconciliation must skip a Bot control session, bot workspace, or IM subagent. */
  isBotOrOrchestratorSession(probe: WorkspaceProbe): boolean {
    return Boolean(
      probe.skippedBotSession
      || isBotInternalWorkspaceMetadata(probe.workspaceMetadata)
      || isBotControlIdentity(probe.agentLabels, probe.agentMetadata)
      || isImSubagentIdentity(probe.agentLabels, probe.agentMetadata),
    );
  }

  /** P0-4: For bot-managed workers (`paseo-bot` / `trigger-bus`), TriggerBus owns final `done` transitions. */
  shouldDeferDoneToBot(probe: WorkspaceProbe, isManual: boolean): boolean {
    return !isManual && isBotManagedWorkerIdentity(probe.agentLabels, probe.agentMetadata, probe.workspaceMetadata);
  }

  getAutoDoneBlockReason(task: BoardItem, probe: WorkspaceProbe): string | null {
    return getAutoDoneBlockReason(task, probe);
  }

  /** Strips any field locked on the latest persisted revision so concurrent human edits always win. */
  stripLockedTaskFields(freshTask: BoardItem, patch: Record<string, unknown>): void {
    const freshLocked = lockedSetOf(freshTask);
    for (const field of ["title", "poolId", "repoId", "workType", "priority", "status"] as const) {
      if (freshLocked.has(field)) delete patch[field];
    }
  }

  /**
   * Validates an LLM design update against human authority locks:
   * - skips when `userLockedState` is true;
   * - permits ONLY `"implementing" | "delivered"` (never `"approved"`, which requires human baseline approval);
   * - filters out any decision already resolved by the human (`isUserResolvedDecision`).
   */
  validateDesignUpdate(
    design: LinkedDesignProbe,
    upd: z.infer<typeof llmDesignUpdateSchema>,
  ): ValidatedDesignUpdate {
    if (design.workflow.userLockedState) {
      return { targetState: undefined, decisionUpdates: [], stateWillChange: false, shouldApply: false };
    }
    const rawTargetState: string | null | undefined = upd.targetState;
    const targetState: "implementing" | "delivered" | undefined =
      rawTargetState === "implementing" || rawTargetState === "delivered"
        ? rawTargetState
        : undefined;
    const decisionUpdates = (upd.decisionUpdates ?? []).filter(du => {
      const current = design.workflow.decisions.find(d => d.id === du.decisionId);
      return Boolean(current && !isUserResolvedDecision(current));
    });
    const stateWillChange = Boolean(targetState && targetState !== design.workflow.state);
    const shouldApply =
      stateWillChange
      || decisionUpdates.length > 0
      || Boolean(upd.convergeRemainingOpen && targetState === "delivered");
    return { targetState, decisionUpdates, stateWillChange, shouldApply };
  }

  hasPassedVerifyEvidence(
    reports: ReadonlyArray<{ id?: string; kind: string; format: string; file: string }>,
    dir: string,
  ): Promise<{ passed: boolean; summary?: string }> {
    return hasPassedVerifyEvidence(reports, dir);
  }
}
