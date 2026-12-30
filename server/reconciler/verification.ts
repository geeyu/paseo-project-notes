import { execFile, type ExecFileOptions } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import pLimit from "p-limit";
import type { z } from "zod";
import { compareReportBodySchema, isUserResolvedDecision } from "../../shared/canvas/design";
import type { BoardItem } from "../../shared/schema";
import { t } from "../../shared/text";
import { isBotControlIdentity, isBotInternalWorkspaceMetadata, isBotManagedWorkerIdentity, isImSubagentIdentity } from "../paseo-host-gateway";
import { DOC_OR_RESEARCH_RE, GIT_TIMEOUT_MS, TEST_FILE_RE, TEST_SKIP_LINE_RE, lockedSetOf, type LinkedDesignProbe, type WorkspaceProbe, type llmDecisionUpdateSchema, type llmDesignUpdateSchema } from "./types";

const execFileAsync = promisify(execFile);
const GIT_BASE = ["-c", "core.quotepath=false", "-c", "color.ui=false"] as const;

export const gitExecLimit = pLimit(6);
export const gitExecOpts = (cwd: string, maxBuffer = 512 * 1024): ExecFileOptions & { encoding?: BufferEncoding } => ({
  cwd, timeout: GIT_TIMEOUT_MS, maxBuffer, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
});
export function runGitLimited(args: readonly string[], opts: ExecFileOptions & { encoding?: BufferEncoding }): Promise<{ stdout: string; stderr: string }> {
  return gitExecLimit(() => execFileAsync("git", [...args], { ...opts, encoding: "utf8" }) as Promise<{ stdout: string; stderr: string }>);
}

export interface PrecomputedGitStatusEntry { x: string; y: string; path: string; origPath?: string; }
export interface ParsedGitStatusV2 { headCommit: string | null; branch: string | null; entries: PrecomputedGitStatusEntry[]; }

const unquoteGitPath = (raw: string): string => raw.replace(/^"(.*)"$/, "$1").trim();
function sliceAfterNthSpace(line: string, n: number): string {
  let idx = -1;
  for (let i = 0; i < n; i += 1) { idx = line.indexOf(" ", idx + 1); if (idx < 0) return ""; }
  return line.slice(idx + 1);
}

/** Parses `git status --porcelain=v2 --branch -unormal` output into HEAD commit, branch, and per-file XY entries. */
export function parseGitStatusPorcelainV2(stdout: string): ParsedGitStatusV2 {
  let headCommit: string | null = null, branch: string | null = null;
  const entries: PrecomputedGitStatusEntry[] = [];
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) continue;
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice(13).trim();
      headCommit = oid && oid !== "(initial)" ? oid.slice(0, 12) : null;
    } else if (line.startsWith("# branch.head ")) {
      const head = line.slice(14).trim();
      branch = head === "(detached)" ? "HEAD" : (head || null);
    } else if (line.startsWith("1 ") && line.length >= 4) {
      const p = unquoteGitPath(sliceAfterNthSpace(line, 8));
      if (p) entries.push({ x: line[2]!, y: line[3]!, path: p });
    } else if (line.startsWith("2 ") && line.length >= 4) {
      const rest = sliceAfterNthSpace(line, 9), tab = rest.indexOf("\t");
      const p = unquoteGitPath(tab >= 0 ? rest.slice(0, tab) : rest);
      const origPath = tab >= 0 ? unquoteGitPath(rest.slice(tab + 1)) : undefined;
      if (p) entries.push({ x: line[2]!, y: line[3]!, path: p, ...(origPath ? { origPath } : {}) });
    } else if (line.startsWith("u ") && line.length >= 4) {
      const p = unquoteGitPath(sliceAfterNthSpace(line, 10));
      if (p) entries.push({ x: line[2]!, y: line[3]!, path: p });
    } else if (line.startsWith("? ")) {
      const p = unquoteGitPath(line.slice(2));
      if (p) entries.push({ x: "?", y: "?", path: p });
    }
  }
  return { headCommit, branch, entries };
}

function scanDiffForTestSkips(diffOut: string, seen: Set<string>, out: Array<{ file: string; line: string }>, limit = 20): void {
  let currentFile = "";
  for (const rawLine of diffOut.split("\n")) {
    if (out.length >= limit) break;
    if (rawLine.startsWith("+++ ")) {
      const h = rawLine.slice(4).trim();
      currentFile = h === "/dev/null" ? "" : (h.startsWith("b/") ? h.slice(2) : h);
      continue;
    }
    if (!rawLine.startsWith("+") || rawLine.startsWith("+++") || !currentFile || !TEST_FILE_RE.test(currentFile)) continue;
    const added = rawLine.slice(1);
    if (!TEST_SKIP_LINE_RE.test(added)) continue;
    const trimmed = added.trim().slice(0, 160), key = `${currentFile}\0${trimmed}`;
    if (!seen.has(key)) { seen.add(key); out.push({ file: currentFile, line: trimmed }); }
  }
}

export async function detectFirstTurnBaselineAhead(
  cwd: string,
  earliestTaskCreatedAt: string | null,
  knownBranch?: string | null,
): Promise<{ ahead: boolean; baseRef: string | null }> {
  if (!cwd || cwd.startsWith("pn:")) return { ahead: false, baseRef: null };
  const opts = gitExecOpts(cwd, 128 * 1024);
  const branch = knownBranch !== undefined ? knownBranch
    : await runGitLimited(["rev-parse", "--abbrev-ref", "HEAD"], opts).then(r => r.stdout.trim() || null).catch(() => null);
  for (const candidate of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    if ((candidate === "main" || candidate === "master") && branch === candidate) continue;
    if (!(await runGitLimited(["rev-parse", "--verify", "--quiet", candidate], opts).then(() => true).catch(() => false))) continue;
    const aheadLog = await runGitLimited(["log", "--format=%H %cI", "-n", "5", `${candidate}..HEAD`], opts).then(r => r.stdout.trim()).catch(() => "");
    if (!aheadLog) continue;
    if (!earliestTaskCreatedAt) return { ahead: true, baseRef: candidate };
    const taskMs = Date.parse(earliestTaskCreatedAt);
    const hasRecent = !Number.isFinite(taskMs) || aheadLog.split("\n").some(line => {
      const commitMs = Date.parse(line.trim().split(/\s+/)[1] ?? "");
      return Number.isFinite(commitMs) && commitMs >= taskMs - 5_000;
    });
    return { ahead: hasRecent, baseRef: candidate };
  }
  return { ahead: false, baseRef: null };
}

/** Zero-token git diff/status inspection for deleted test files and newly added test skips. */
export async function probeGitVerificationSignals(
  cwd: string,
  options: { commitChanged?: boolean; prevHead?: string | null; precomputedStatus?: readonly PrecomputedGitStatusEntry[] } = {},
): Promise<{ deletedTestFiles: string[]; addedTestSkips: Array<{ file: string; line: string }> }> {
  const deleted = new Set<string>(), addedTestSkips: Array<{ file: string; line: string }> = [];
  if (!cwd || cwd.startsWith("pn:")) return { deletedTestFiles: [], addedTestSkips };
  const opts = gitExecOpts(cwd);
  const collectNameStatus = (stdout: string, target: Set<string>) => {
    for (const rawLine of stdout.split("\n")) {
      const parts = rawLine.trim().split(/\t+/), status = parts[0] ?? "", filePath = parts[2] ?? parts[1] ?? "";
      if (!filePath || !TEST_FILE_RE.test(filePath)) continue;
      if (status.startsWith("D")) deleted.add(filePath); else target.add(filePath);
    }
  };
  try {
    const unstaged = new Set<string>(), staged = new Set<string>(), committed = new Set<string>();
    let commitRange: string | null = null, hasAnyStaged = false;
    const entries = options.precomputedStatus ?? parseGitStatusPorcelainV2(
      (await runGitLimited([...GIT_BASE, "status", "--porcelain=v2", "-unormal"], opts).catch(() => null))?.stdout ?? "",
    ).entries;
    for (const e of entries) {
      if (e.x !== "." && e.x !== "?") hasAnyStaged = true;
      if (!TEST_FILE_RE.test(e.path)) continue;
      if (e.x === "D" || e.y === "D") { deleted.add(e.path); continue; }
      if (e.x !== "." && e.x !== "?") staged.add(e.path);
      if (e.y !== "." && e.y !== "?") unstaged.add(e.path);
    }
    if (hasAnyStaged) {
      const res = await runGitLimited([...GIT_BASE, "diff", "--cached", "--name-status", "--no-color", "--no-ext-diff"], opts).catch(() => null);
      if (res) collectNameStatus(res.stdout, staged);
    }
    if (options.commitChanged) {
      for (const range of options.prevHead ? [`${options.prevHead}..HEAD`, "HEAD~1..HEAD"] : ["HEAD~1..HEAD"]) {
        const res = await runGitLimited([...GIT_BASE, "diff", "--name-status", "--no-color", "--no-ext-diff", range], opts).catch(() => null);
        if (!res) continue;
        commitRange = range;
        collectNameStatus(res.stdout, committed);
        break;
      }
    }
    const diffBase = [...GIT_BASE, "diff", "--unified=0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/"];
    const seen = new Set<string>();
    const scans: Array<[string[], Set<string>]> = [[[], unstaged], [["--cached"], staged], ...(commitRange ? [[[commitRange], committed] as [string[], Set<string>]] : [])];
    for (const [extra, files] of scans) {
      if (files.size === 0 || addedTestSkips.length >= 20) continue;
      const out = (await runGitLimited([...diffBase, ...extra, "--", ...[...files].slice(0, 40)], opts).catch(() => null))?.stdout ?? "";
      scanDiffForTestSkips(out, seen, addedTestSkips);
    }
  } catch { /* ignore non-git errors */ }
  return { deletedTestFiles: [...deleted].slice(0, 20), addedTestSkips };
}

export function taskExpectsCodeChange(task: BoardItem, probe: WorkspaceProbe): boolean {
  const labelFlag = probe.deterministicFacts?.expectsCodeChangeLabel;
  if (labelFlag !== null && labelFlag !== undefined) return labelFlag;
  if (probe.cwd !== null && probe.git === null && probe.repoId === null) return false;
  if (!(task.repoId && task.repoId !== "__none__") && !(probe.repoId && probe.repoId !== "__none__")) return false;
  return !((task.tags ?? []).some(tag => DOC_OR_RESEARCH_RE.test(tag)) || (task.workType === "chore" && DOC_OR_RESEARCH_RE.test(task.title)));
}

export function getAutoDoneBlockReason(task: BoardItem, probe: WorkspaceProbe): string | null {
  const facts = probe.deterministicFacts;
  if (!facts) return null;
  const expectsCode = taskExpectsCodeChange(task, probe);
  if (facts.deletedTestFiles.length > 0 || facts.addedTestSkips.length > 0) {
    const parts = [
      ...(facts.deletedTestFiles.length > 0 ? [`deleted: ${facts.deletedTestFiles.slice(0, 3).join(", ")}`] : []),
      ...(facts.addedTestSkips.length > 0 ? [`skipped: ${facts.addedTestSkips.slice(0, 3).map(s => s.file).join(", ")}`] : []),
    ];
    return t("reconciler.blockedDoneTestRegression", { detail: parts.join("; ") });
  }
  const execFailed = facts.lastExecFailed || facts.lastToolCallFailed;
  if (expectsCode && !facts.hasNewCommit && !facts.hasGitDiff) {
    const base = t("reconciler.blockedDoneNoCodeChange");
    return execFailed && facts.lastFailureDetail ? `${base} (${facts.lastFailureDetail})` : base;
  }
  if (execFailed && (expectsCode || facts.hasEffectiveCodeChange)) {
    const base = t("reconciler.blockedDoneExecFailed");
    return facts.lastFailureDetail ? `${base} (${facts.lastFailureDetail})` : base;
  }
  return null;
}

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
    } catch { /* ignore */ }
  }
  return { passed: false };
}

export interface ValidatedDesignUpdate {
  targetState: "implementing" | "delivered" | undefined;
  decisionUpdates: Array<z.infer<typeof llmDecisionUpdateSchema>>;
  stateWillChange: boolean;
  shouldApply: boolean;
}

export class VerificationGuard {
  getAutoDoneBlockReason = getAutoDoneBlockReason;
  hasPassedVerifyEvidence = hasPassedVerifyEvidence;

  isBotOrOrchestratorSession(probe: WorkspaceProbe): boolean {
    return Boolean(
      probe.skippedBotSession || isBotInternalWorkspaceMetadata(probe.workspaceMetadata)
      || isBotControlIdentity(probe.agentLabels, probe.agentMetadata) || isImSubagentIdentity(probe.agentLabels, probe.agentMetadata),
    );
  }

  shouldDeferDoneToBot(probe: WorkspaceProbe, isManual: boolean): boolean {
    return !isManual && isBotManagedWorkerIdentity(probe.agentLabels, probe.agentMetadata, probe.workspaceMetadata);
  }

  stripLockedTaskFields(freshTask: BoardItem, patch: Record<string, unknown>): void {
    const locked = lockedSetOf(freshTask);
    for (const f of ["title", "poolId", "repoId", "workType", "priority", "status"] as const) if (locked.has(f)) delete patch[f];
  }

  validateDesignUpdate(design: LinkedDesignProbe, upd: z.infer<typeof llmDesignUpdateSchema>): ValidatedDesignUpdate {
    if (design.workflow.userLockedState) return { targetState: undefined, decisionUpdates: [], stateWillChange: false, shouldApply: false };
    const raw: string | null | undefined = upd.targetState;
    const targetState: "implementing" | "delivered" | undefined = raw === "implementing" || raw === "delivered" ? raw : undefined;
    const decisionUpdates = (upd.decisionUpdates ?? []).filter(du => {
      const cur = design.workflow.decisions.find(d => d.id === du.decisionId);
      return Boolean(cur && !isUserResolvedDecision(cur));
    });
    const stateWillChange = Boolean(targetState && targetState !== design.workflow.state);
    return { targetState, decisionUpdates, stateWillChange, shouldApply: stateWillChange || decisionUpdates.length > 0 || Boolean(upd.convergeRemainingOpen && targetState === "delivered") };
  }
}
