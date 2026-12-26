import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { withTimeout } from "./timeout";
import { z } from "zod";
import type { AnalyzeInput } from "../shared/analyze";
import {
  compareReportBodySchema,
  isUserResolvedDecision,
  type DesignWorkflowFile,
  type StateEvidence,
} from "../shared/canvas/design";
import { designRef, parseDesignRef } from "../shared/links";
import type { ReconcileActionItem, ReconcileReport } from "../shared/reconcile";
import {
  INBOX_PROJECT_ID,
  fieldsSchema,
  statusSchema,
  taskSnapshotSchema,
  workTypeSchema,
  type BoardItem,
  type LockableTaskField,
  type TaskSnapshot,
  type TaskStatus,
} from "../shared/schema";
import {
  AGENT_META_KEYS,
  TURN_DIGEST_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
  turnDigestTimelineSchema,
  type TurnDigestTimelineData,
} from "../shared/space-checklist-schema";
import { t } from "../shared/text";
import type { AnalyzeAgentHandle, AnalyzeAgentRequest } from "./analyze";
import { fetchDaemonWorkspace } from "./daemon-rpc";
import { syncWorkspaceMetadataSafe, syncWorkspaceTaskStatsMetadata, type PaseoWorkspaceSyncHost } from "./workspace-sync";
import * as canvasStore from "./canvas/store";
import { keyFromDirectory } from "./canvas/paths";
import {
  designLibraryRoot,
  listDesigns,
  readDesignMeta,
  readDesignState,
  type DesignMeta,
} from "./design-library";
import type { LinkStore } from "./links";
import type { WorkspaceStateBus } from "./state-bus";
import { pluginDataRoot, type BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";

const execFileAsync = promisify(execFile);

type Paseo = PaseoWorkspaceSyncHost;

interface ReconcilerPaseoRuntime {
  workspaces?: {
    list?: (opts?: unknown) => Promise<{
      entries?: Array<{
        id: string;
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
        projectId?: string | null;
        metadata?: Record<string, unknown> | null;
      }>;
    }>;
    ref?: (id: string) => {
      directory?: string | null;
      current?: () => {
        workspaceDirectory?: string | null;
        projectRootPath?: string | null;
        projectId?: string | null;
        metadata?: Record<string, unknown> | null;
      } | null;
      refresh?: () => Promise<{
        workspaceDirectory?: string | null;
        directory?: string | null;
        projectRootPath?: string | null;
        projectId?: string | null;
        metadata?: Record<string, unknown> | null;
      } | null | undefined>;
      metadata?: Record<string, unknown> | null;
    } | null | undefined;
  };
  agents?: {
    list?: (opts?: unknown) => Promise<{
      entries?: Array<{
        agent: {
          id: string;
          workspaceId?: string | null;
          cwd?: string | null;
          background?: boolean;
          status?: string | null;
          labels?: Record<string, string> | null;
          updatedAt?: string | null;
          metadata?: Record<string, unknown> | null;
        };
      }>;
    }>;
    ref?: (id: string) => {
      metadata?: Record<string, unknown> | null;
      current?: () => {
        status?: string | null;
        cwd?: string | null;
        labels?: Record<string, string> | null;
        metadata?: Record<string, unknown> | null;
      } | null;
      refresh?: () => Promise<unknown> | unknown;
      get?: () => Promise<unknown> | unknown;
      timeline?: { refetch?: (opts: unknown) => unknown; append?: (item: unknown) => Promise<unknown> };
      setMetadata?: (patch: Record<string, unknown>) => Promise<unknown>;
    } | null | undefined;
    create?: (req: AnalyzeAgentRequest) => Promise<AnalyzeAgentHandle | null>;
  };
}

const DEFAULT_DEBOUNCE_MS = 2_500;
const GIT_TIMEOUT_MS = 2_500;
const AUTO_LLM_TIMEOUT_MS = 30_000;
const MANUAL_LLM_TIMEOUT_MS = 45_000;
const MAX_TRANSCRIPT_CHARS = 6_400;
const MAX_ERROR_CHARS = 380;
const EXPLICIT_SIGNAL_RE =
  /拍板|定稿|确认了|没问题.*(?:开始|开干|施工|写代码|实施)|按方案|开干|开始施工|开始写|上线了|已上线|发版|发测试|验收通过|合并|收工|写交接|交接|入板|建卡|记进看板|approve|lgtm|ship it|merged|delivered/i;

export interface GitProbe {
  branch: string | null;
  headCommit: string | null;
  changedFiles: number;
  changedPaths: string[];
  recentCommits?: string[];
  repoName: string | null;
}

export interface TurnExcerpt {
  role: "user" | "assistant";
  text: string;
}

/** Zero-token deterministic verification facts gathered prior to Stage 2B LLM reconciliation. */
export interface DeterministicVerificationFacts {
  hasEffectiveCodeChange: boolean;
  hasNewCommit: boolean;
  hasGitDiff: boolean;
  lastToolCallFailed: boolean;
  /** Whether the latest execution/verification tool call (bash/exec/test/build/edit) failed; never cleared by read-only tools. */
  lastExecFailed: boolean;
  lastFailureDetail: string | null;
  deletedTestFiles: string[];
  addedTestSkips: Array<{ file: string; line: string }>;
  expectsCodeChangeLabel: boolean | null;
}

export interface WorkspaceProbe {
  workspaceId: string;
  agentId: string | null;
  agentLabels?: Record<string, string> | null;
  agentMetadata?: Record<string, unknown> | null;
  workspaceMetadata?: Record<string, unknown> | null;
  skippedBotSession?: boolean;
  cwd: string | null;
  repoId: string | null;
  git: GitProbe | null;
  commitChanged: boolean;
  deterministicFacts?: DeterministicVerificationFacts;
  excerpts: TurnExcerpt[];
  linkedTasks: BoardItem[];
  linkedDesigns: Array<{
    designId: string;
    key: string;
    slug: string;
    dir: string;
    title: string;
    workflow: DesignWorkflowFile;
  }>;
}

const llmDecisionUpdateSchema = z.object({
  decisionId: z.string().min(1).max(64),
  status: z.enum(["resolved", "converged", "dropped"]),
  chosenOptionId: z.string().max(64).nullable().optional(),
  resolutionNote: z.string().min(1).max(400),
  evidenceQuote: z.string().max(300).optional(),
});

const llmDesignUpdateSchema = z.object({
  designId: z.string().min(1).max(260),
  targetState: z.enum(["implementing", "delivered"]).nullable().optional(),
  reason: z.string().min(1).max(400),
  evidenceQuote: z.string().max(300).optional(),
  convergeRemainingOpen: z.boolean().optional(),
  decisionUpdates: z.array(llmDecisionUpdateSchema).max(20).optional(),
});

const llmSnapshotSchema = z.object({
  goal: z.string().max(300).optional(),
  authorityRefs: z.array(z.string().max(240)).max(8).optional(),
  completed: z.array(z.string().max(240)).max(6).optional(),
  nextSteps: z.array(z.string().max(240)).max(6).optional(),
  pitfalls: z.array(z.string().max(240)).max(4).optional(),
  verified: z.string().max(300).optional(),
});

const llmTaskUpdateSchema = z.object({
  taskId: z.string().uuid(),
  title: z.string().trim().min(1).max(160).optional(),
  poolId: z.string().max(512).nullable().optional(),
  status: statusSchema.optional(),
  workType: workTypeSchema.optional(),
  autoSummary: z.string().max(300).optional(),
  snapshot: llmSnapshotSchema.optional(),
  reason: z.string().max(300).optional(),
});

const llmTaskCreateSchema = z.object({
  title: z.string().trim().min(1).max(160),
  poolId: z.string().max(512).nullable().optional(),
  workType: workTypeSchema.default("requirement"),
  priority: z.enum(["normal", "high"]).default("normal"),
  summary: z.string().max(1000).default(""),
  snapshot: llmSnapshotSchema.optional(),
  reason: z.string().max(300).optional(),
});

export const reconcilePlanSchema = z.object({
  shouldRegisterTask: z.boolean().default(false),
  taskCreate: llmTaskCreateSchema.nullable().optional(),
  summaryText: z.string().max(400).optional(),
  taskUpdates: z.array(llmTaskUpdateSchema).max(10).default([]),
  designUpdates: z.array(llmDesignUpdateSchema).max(10).default([]),
});
export type ReconcilePlan = z.infer<typeof reconcilePlanSchema>;

const RECONCILE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    shouldRegisterTask: { type: "boolean" },
    summaryText: { type: "string" },
    taskCreate: {
      type: "object",
      properties: {
        title: { type: "string" },
        poolId: { type: "string" },
        workType: { type: "string", enum: ["requirement", "bug", "chore"] },
        priority: { type: "string", enum: ["normal", "high"] },
        summary: { type: "string" },
        reason: { type: "string" },
        snapshot: {
          type: "object",
          properties: {
            goal: { type: "string" },
            authorityRefs: { type: "array", items: { type: "string" } },
            completed: { type: "array", items: { type: "string" } },
            nextSteps: { type: "array", items: { type: "string" } },
            pitfalls: { type: "array", items: { type: "string" } },
            verified: { type: "string" },
          },
          additionalProperties: false,
        },
      },
      required: ["title", "workType", "priority", "summary"],
      additionalProperties: false,
    },
    taskUpdates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          taskId: { type: "string" },
          title: { type: "string" },
          poolId: { type: "string" },
          status: { type: "string", enum: ["inbox", "todo", "doing", "done"] },
          workType: { type: "string", enum: ["requirement", "bug", "chore"] },
          autoSummary: { type: "string" },
          reason: { type: "string" },
          snapshot: {
            type: "object",
            properties: {
              goal: { type: "string" },
              authorityRefs: { type: "array", items: { type: "string" } },
              completed: { type: "array", items: { type: "string" } },
              nextSteps: { type: "array", items: { type: "string" } },
              pitfalls: { type: "array", items: { type: "string" } },
              verified: { type: "string" },
            },
            additionalProperties: false,
          },
        },
        required: ["taskId"],
        additionalProperties: false,
      },
    },
    designUpdates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          designId: { type: "string" },
          targetState: { type: "string", enum: ["implementing", "delivered"] },
          reason: { type: "string" },
          evidenceQuote: { type: "string" },
          convergeRemainingOpen: { type: "boolean" },
          decisionUpdates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                decisionId: { type: "string" },
                status: { type: "string", enum: ["resolved", "converged", "dropped"] },
                chosenOptionId: { type: "string" },
                resolutionNote: { type: "string" },
                evidenceQuote: { type: "string" },
              },
              required: ["decisionId", "status", "resolutionNote"],
              additionalProperties: false,
            },
          },
        },
        required: ["designId", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["shouldRegisterTask", "taskUpdates", "designUpdates"],
  additionalProperties: false,
};

export interface ReconcilerDeps {
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  stateBus?: WorkspaceStateBus;
  designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  env?: Record<string, string | undefined>;
  now?: () => number;
  debounceMs?: number;
  resolveAgent?: (paseo: Paseo) => Promise<AnalyzeInput["agent"] | undefined>;
  createBackgroundAgent?: (paseo: Paseo, req: AnalyzeAgentRequest) => Promise<AnalyzeAgentHandle | null>;
  probeGit?: (cwd: string) => Promise<GitProbe | null>;
  /** Optional deterministic verification probe override for testing without real git/timeline fixtures. */
  probeDeterministicFacts?: (probe: WorkspaceProbe) => Promise<Partial<DeterministicVerificationFacts> | null | undefined>;
  /** Optional custom planner override for deterministic testing without spawning a background LLM. */
  planWithLlm?: (probe: WorkspaceProbe, pools: ReadonlyArray<{ id: string; name: string; repoIds: string[] }>, paseo?: Paseo) => Promise<ReconcilePlan | null>;
  /** Optional launch record lookup so legacy launch-only bindings are also visible during reconciliation. */
  launchTaskIdsForWorkspace?: (workspaceId: string) => Promise<string[]>;
  /** Optional task transition callback (e.g. TaskLifecycle) invoked whenever reconciliation transitions or undoes a task status. */
  onTaskTransition?: (event: { itemId: string; previousStatus: TaskStatus; nextStatus: TaskStatus; paseo?: Paseo }) => void;
}

export type StateReconcilerDeps = ReconcilerDeps;

const TEST_FILE_RE =
  /(?:^|\/)(?:__tests__\/.*|.*(?:\.(?:test|spec)\.[^/]+|_test\.go|_test\.py|test_[^/]+\.py|Tests?\.(?:java|kt|cs|swift)))$/i;
const TEST_SKIP_LINE_RE =
  /(?:\b(?:it|test|describe|suite|context|specify)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bt\.Skip(?:f|Now)?\s*\(|@pytest\.mark\.skip\b|unittest\.skip\b|#\[ignore\])/i;
const DOC_OR_RESEARCH_RE =
  /(?:^|\b)(?:docs?|documentation|research|spike|investigation|rfc|design-only)(?:\b|$)|调研|文档|方案调研|设计评审/i;
const READ_ONLY_TOOL_RE =
  /^(?:read_file|view_file|read|cat|grep|grep_search|find|find_by_name|list_dir|list|ls|glob|search|tree|pm_overview|pm_query|pm_get|web_search|read_url|search_web)$/i;

// Keep these label/metadata helpers pure & local (zero `@getpaseo/*` runtime imports) because `server/reconciler.ts` is bundled into `bin/notes.mjs`.
const LABEL_IM_CONNECTION = "im/connection";
const LABEL_IM_SUBAGENT = "im/subagent";
const LABEL_PASEO_ROLE = "paseo.role";
const LABEL_MANAGED_BY = "paseo.managed-by";
const LABEL_WAKE_OWNER = "paseo.wake.owner";
const LABEL_NOTIFY_OWNER = "paseo.notify.owner";
const META_BOT_WORKSPACE_KIND = "paseo-bot.kind";

function readMetaString(meta: Readonly<Record<string, unknown>> | null | undefined, key: string): string | null {
  const val = meta?.[key];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function isBotWorkspaceMetadata(wsMeta: Readonly<Record<string, unknown>> | null | undefined): boolean {
  return Boolean(readMetaString(wsMeta, META_BOT_WORKSPACE_KIND));
}

function isBotControlSession(
  labels: Readonly<Record<string, string>> | null | undefined,
  agentMeta?: Readonly<Record<string, unknown>> | null,
): boolean {
  if (labels && (Boolean(labels[LABEL_IM_CONNECTION]?.trim()) || labels[LABEL_PASEO_ROLE] === "orchestrator")) {
    return true;
  }
  return Boolean(readMetaString(agentMeta, LABEL_IM_CONNECTION)) || readMetaString(agentMeta, LABEL_PASEO_ROLE) === "orchestrator";
}

function isImSubagent(
  labels: Readonly<Record<string, string>> | null | undefined,
  agentMeta?: Readonly<Record<string, unknown>> | null,
): boolean {
  return Boolean(labels?.[LABEL_IM_SUBAGENT]?.trim()) || Boolean(readMetaString(agentMeta, LABEL_IM_SUBAGENT));
}

function isBotManagedWorker(
  labels: Readonly<Record<string, string>> | null | undefined,
  agentMeta?: Readonly<Record<string, unknown>> | null,
  wsMeta?: Readonly<Record<string, unknown>> | null,
): boolean {
  if (labels && (labels[LABEL_MANAGED_BY] === "paseo-bot" || labels[LABEL_WAKE_OWNER] === "trigger-bus")) {
    return true;
  }
  if (readMetaString(agentMeta, LABEL_MANAGED_BY) === "paseo-bot" || readMetaString(agentMeta, LABEL_WAKE_OWNER) === "trigger-bus") {
    return true;
  }
  return readMetaString(wsMeta, LABEL_NOTIFY_OWNER) === "paseo-bot";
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
async function detectFirstTurnBaselineAhead(
  cwd: string,
  earliestTaskCreatedAt: string | null,
): Promise<{ ahead: boolean; baseRef: string | null }> {
  if (!cwd || cwd.startsWith("pn:")) return { ahead: false, baseRef: null };
  const opts = { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 128 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" } };
  const branch = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts)
    .then(r => r.stdout.trim() || null)
    .catch(() => null);
  const candidates = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];
  for (const candidate of candidates) {
    if ((candidate === "main" || candidate === "master") && branch === candidate) continue;
    const exists = await execFileAsync("git", ["rev-parse", "--verify", "--quiet", candidate], opts)
      .then(() => true)
      .catch(() => false);
    if (!exists) continue;
    const aheadLog = await execFileAsync("git", ["log", "--format=%H %cI", "-n", "5", `${candidate}..HEAD`], opts)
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
  options: { commitChanged?: boolean; prevHead?: string | null } = {},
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

    // 1. Working tree + index status (`-unormal` stays fast on large untracked folders).
    const statusRes = await execFileAsync("git", [...gitBase, "status", "--porcelain=v1", "-unormal"], opts).catch(() => null);
    for (const rawLine of (statusRes?.stdout ?? "").split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      if (line.length < 4) continue;
      const xy = line.slice(0, 2);
      const filePath = normalizePorcelainPath(line.slice(3));
      if (!TEST_FILE_RE.test(filePath)) continue;
      if (xy[0] === "D" || xy[1] === "D") {
        deletedTestFiles.add(filePath);
        continue;
      }
      if (xy[0] !== " " && xy[0] !== "?") stagedTestFiles.add(filePath);
      if (xy[1] !== " " && xy[1] !== "?") unstagedTestFiles.add(filePath);
    }

    // 2. Explicit staged name-status scan (catches staged renames/deletes cleanly).
    const stagedNames = await execFileAsync(
      "git",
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

    // 3. Multi-commit range scan (`prevHead..HEAD`, falling back to `HEAD~1..HEAD`).
    if (options.commitChanged) {
      const candidateRanges = options.prevHead ? [`${options.prevHead}..HEAD`, "HEAD~1..HEAD"] : ["HEAD~1..HEAD"];
      for (const range of candidateRanges) {
        const nameStatus = await execFileAsync(
          "git",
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
      const out = (await execFileAsync("git", [...diffBase, "--", ...targets], opts).catch(() => null))?.stdout ?? "";
      scanDiffForTestSkips(out, seenSkips, addedTestSkips);
    }
    if (stagedTestFiles.size > 0 && addedTestSkips.length < 20) {
      const targets = [...stagedTestFiles].slice(0, 40);
      const out = (await execFileAsync("git", [...diffBase, "--cached", "--", ...targets], opts).catch(() => null))?.stdout ?? "";
      scanDiffForTestSkips(out, seenSkips, addedTestSkips);
    }
    if (commitRange && committedTestFiles.size > 0 && addedTestSkips.length < 20) {
      const targets = [...committedTestFiles].slice(0, 40);
      const out = (await execFileAsync("git", [...diffBase, commitRange, "--", ...targets], opts).catch(() => null))?.stdout ?? "";
      scanDiffForTestSkips(out, seenSkips, addedTestSkips);
    }
  } catch {
    /* ignore non-git or transient git errors */
  }
  return { deletedTestFiles: [...deletedTestFiles].slice(0, 20), addedTestSkips };
}

function taskExpectsCodeChange(task: BoardItem, probe: WorkspaceProbe): boolean {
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
function getAutoDoneBlockReason(task: BoardItem, probe: WorkspaceProbe): string | null {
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

/** Runs lightweight git status + HEAD probes (plus recent commits when working tree is clean); returns null outside a git repo. */
export async function defaultProbeGit(cwd: string): Promise<GitProbe | null> {
  if (!cwd || cwd.startsWith("pn:")) return null;
  try {
    const opts = { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 512 * 1024 };
    const [headRes, branchRes, statusRes] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--short=12", "HEAD"], opts).catch(() => null),
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], opts).catch(() => null),
      execFileAsync("git", ["status", "--porcelain"], opts).catch(() => null),
    ]);
    if (!headRes && !statusRes) return null;
    const headCommit = headRes?.stdout?.trim() || null;
    const branch = branchRes?.stdout?.trim() || null;
    const lines = (statusRes?.stdout ?? "").split("\n").map(l => l.trimEnd()).filter(Boolean);
    const changedPaths = lines
      .map(line => line.slice(3).trim())
      .filter(Boolean)
      .slice(0, 30);
    let recentCommits: string[] | undefined;
    if (lines.length === 0) {
      const logRes = await execFileAsync("git", ["log", "-n", "3", "--stat", "--oneline"], opts).catch(() => null);
      const logLines = (logRes?.stdout ?? "")
        .split("\n")
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 24);
      if (logLines.length > 0) recentCommits = logLines;
    }
    return {
      branch,
      headCommit,
      changedFiles: lines.length,
      changedPaths,
      ...(recentCommits ? { recentCommits } : {}),
      repoName: path.basename(cwd) || null,
    };
  } catch {
    return null;
  }
}

function clipError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const chars = Array.from(text.trim());
  return chars.length <= MAX_ERROR_CHARS ? text.trim() : `${chars.slice(0, MAX_ERROR_CHARS - 1).join("")}…`;
}

function parseJsonResponse(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  const slice = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate;
  return JSON.parse(slice);
}

export function buildReconcilePrompt(
  probe: WorkspaceProbe,
  pools: ReadonlyArray<{ id: string; name: string; repoIds: string[] }>,
  isManual = false,
): string {
  const poolLines = pools.map(p => `- id=${p.id} name="${p.name}" repos=[${p.repoIds.join(",")}]`).join("\n") || "(none)";
  const taskLines = probe.linkedTasks.map(task => {
    const locked = (task.lockedFields ?? []).join(",");
    return `- taskId=${task.id} parentId=${task.parentId ?? "null"} status=${task.status} workType=${task.workType ?? "requirement"} poolId=${task.poolId ?? "null"} origin=${task.origin ?? "user"} locked=[${locked}] title="${task.title}"`;
  }).join("\n") || "(no linked tasks)";
  const designLines = probe.linkedDesigns.map(design => {
    const open = design.workflow.decisions.filter(d => d.status === "open");
    const openStr = open.map(d => {
      const opts = d.options.map(o => `${o.id}:${o.label}${o.recommended ? "(recommended)" : ""}`).join(" / ");
      return `    * decisionId=${d.id} title="${d.title}" options=[${opts}]`;
    }).join("\n");
    return `- designId=${design.designId} state=${design.workflow.state} userLockedState=${Boolean(design.workflow.userLockedState)} title="${design.title}" openDecisions=${open.length}${openStr ? `\n${openStr}` : ""}`;
  }).join("\n") || "(no linked designs)";
  const gitStr = probe.git
    ? [
        `repo=${probe.git.repoName ?? "-"} branch=${probe.git.branch ?? "-"} HEAD=${probe.git.headCommit ?? "-"} commitChanged=${probe.commitChanged} changedFiles=${probe.git.changedFiles} sample=[${probe.git.changedPaths.slice(0, 10).join(", ")}]`,
        ...(probe.git.recentCommits?.length ? [`Recent commits:\n${probe.git.recentCommits.join("\n")}`] : []),
      ].join("\n")
    : "(not a git directory)";
  const facts = probe.deterministicFacts;
  const verificationStr = facts
    ? [
        `hasEffectiveCodeChange=${facts.hasEffectiveCodeChange} hasNewCommit=${facts.hasNewCommit} hasGitDiff=${facts.hasGitDiff} lastExecFailed=${facts.lastExecFailed} lastToolCallFailed=${facts.lastToolCallFailed} expectsCodeChangeLabel=${facts.expectsCodeChangeLabel ?? "unset"}`,
        ...(facts.lastFailureDetail ? [`lastFailureDetail=${facts.lastFailureDetail}`] : []),
        ...(facts.deletedTestFiles.length > 0 ? [`deletedTestFiles=[${facts.deletedTestFiles.join(", ")}]`] : []),
        ...(facts.addedTestSkips.length > 0
          ? [`addedTestSkips=[${facts.addedTestSkips.map(s => `${s.file}: ${s.line}`).join(" | ")}]`]
          : []),
      ].join("\n")
    : "(none)";
  const transcript = probe.excerpts
    .map(ex => `[${ex.role}]: ${ex.text}`)
    .join("\n\n")
    .slice(-MAX_TRANSCRIPT_CHARS);

  const taskRegistrationRule = isManual
    ? "   - Only when NO active linked task exists in this Space AND there is concrete substantive engineering/design work (never for trivial greetings or simple Q&A), you may set `shouldRegisterTask=true` and provide `taskCreate`."
    : "   - Automatic background turn: creating new task cards is FORBIDDEN. Always set `shouldRegisterTask=false` and omit `taskCreate`.";

  return [
    "You are Paseo's background project StateReconciler. Emit strict structured JSON grounded only in objective evidence; never guess or fabricate. Write human-facing titles/summaries/reasons in the same language as the user's conversation.",
    "",
    "Strict Rules:",
    "1. WORKNODE TASK RECONCILIATION:",
    "   - If linked tasks already exist in this Space, keep `shouldRegisterTask=false` and update the matching task(s) in `taskUpdates` (`autoSummary`, pointer-only `snapshot`, and `status` when clearly progressed or completed).",
    taskRegistrationRule,
    "   - Always emit a concise 1-line `summaryText` (<=300 chars) capturing real progress.",
    "2. RESPECT HUMAN LOCKS: Never include any field listed in a task's `locked=[...]` inside `taskUpdates`. Never include any design with `userLockedState=true` inside `designUpdates`.",
    "3. CONVERGE DESIGNS & DECISIONS:",
    "   - `approved` can ONLY be triggered by the human through baseline approval (`approveDesign`); the background planner MUST NEVER emit `targetState: \"approved\"` and may ONLY set `targetState` to `\"implementing\"` or `\"delivered\"`.",
    "   - If the user clearly resolved an option or instructed implementation in the transcript, mark matching open decisions as `resolved` (with `evidenceQuote` quoting the user) and advance the design to `implementing` (never `approved`).",
    "   - If the transcript or git evidence confirms implementation is complete, verified, or merged, advance the design to `delivered` with `convergeRemainingOpen=true`.",
    "4. COMPACT HANDOVER SNAPSHOT & 1-LINE SUMMARY: When a bound task makes real progress, emit a concise 1-line `autoSummary` (<=300 chars) and pointer-only `snapshot` (<=20 lines).",
    "5. ACCURATE POOL ROUTING: Choose `poolId` strictly from the available pools list below (omit `poolId` when unsure).",
    "6. OBJECTIVE CODE VERIFICATION GUARD: Never mark a code-change task `done` if Deterministic Verification Evidence reports no new commit/git diff AND recent tool execution failed, or if unexplained test deletions / added `.skip`/`t.Skip` were detected.",
    "",
    `## Workspace\nworkspaceId=${probe.workspaceId} cwd=${probe.cwd ?? "-"} repoId=${probe.repoId ?? "-"}\nGit: ${gitStr}`,
    "",
    `## Deterministic Verification Evidence\n${verificationStr}`,
    "",
    `## Available Pools\n${poolLines}`,
    "",
    `## Linked Tasks\n${taskLines}`,
    "",
    `## Linked Designs\n${designLines}`,
    "",
    `## Recent Excerpts\n${transcript || "(none)"}`,
  ].join("\n");
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "task", "todo", "doing", "done", "fix", "add", "update", "impl",
]);

function extractMatchTokens(title: string): string[] {
  const lower = title.trim().toLowerCase();
  if (!lower) return [];
  const tokens = new Set<string>();
  for (const part of lower.match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []) {
    if (!STOP_WORDS.has(part)) tokens.add(part);
  }
  for (const cjk of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    tokens.add(cjk);
    if (cjk.length > 2) {
      for (let i = 0; i <= cjk.length - 2; i += 1) tokens.add(cjk.slice(i, i + 2));
    }
  }
  return [...tokens];
}

/**
 * Picks at most one `todo` task to advance deterministically to `doing`:
 * - When a Space has a single active (non-done) linked task and it is `todo`, pick it.
 * - When multiple active tasks are bound, advance ONLY if a single `todo` task uniquely matches objective git/turn evidence.
 */
function pickTargetedTodoTask(probe: WorkspaceProbe): BoardItem | null {
  const activeTasks = probe.linkedTasks.filter(task => task.status !== "done");
  const unlockedTodos = activeTasks.filter(task => task.status === "todo" && !lockedSetOf(task).has("status"));
  if (unlockedTodos.length === 0) return null;
  if (activeTasks.length === 1 && unlockedTodos.length === 1) {
    return unlockedTodos[0]!;
  }

  const evidenceCorpus = [
    probe.git?.branch ?? "",
    ...(probe.git?.changedPaths ?? []),
    ...probe.excerpts.slice(-2).map(ex => ex.text),
  ]
    .join(" ")
    .toLowerCase();
  if (!evidenceCorpus.trim()) return null;

  let bestTask: BoardItem | null = null;
  let bestScore = 0;
  let secondScore = 0;
  for (const task of unlockedTodos) {
    const titleLower = task.title.trim().toLowerCase();
    let score = 0;
    if (titleLower.length >= 4 && evidenceCorpus.includes(titleLower)) score += 3;
    for (const token of extractMatchTokens(task.title)) {
      if (evidenceCorpus.includes(token)) score += 1;
    }
    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      bestTask = task;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }
  if (!bestTask || bestScore <= 0 || bestScore === secondScore) return null;
  return bestTask;
}

interface WorkspaceRunOutcome {
  taskTransitions: TurnDigestTimelineData["taskTransitions"];
  designTransitions: TurnDigestTimelineData["designTransitions"];
  newSummaryText: string | null;
}

type SemanticPlanResult =
  | { status: "applied"; plan: ReconcilePlan }
  | { status: "unavailable"; error: string }
  | { status: "failed"; error: string }
  | { status: "skipped"; error?: string };

function lockedSetOf(task: BoardItem): Set<LockableTaskField> {
  return new Set(task.lockedFields ?? []);
}

function mergeSnapshot(
  existing: TaskSnapshot | null | undefined,
  incoming: z.infer<typeof llmSnapshotSchema> | undefined,
  git: GitProbe | null,
  designIds: readonly string[],
  nowIso: string,
): TaskSnapshot | null {
  if (!incoming && !git && !existing) return null;
  const refs = new Set<string>(existing?.authorityRefs ?? []);
  for (const id of designIds) refs.add(`design:${id}`);
  for (const r of incoming?.authorityRefs ?? []) if (r.trim()) refs.add(r.trim());
  return taskSnapshotSchema.parse({
    updatedAt: nowIso,
    ...(incoming?.goal ?? existing?.goal ? { goal: incoming?.goal ?? existing?.goal } : {}),
    ...(refs.size > 0 ? { authorityRefs: [...refs].slice(0, 8) } : {}),
    ...(git?.repoName ?? existing?.repo ? { repo: git?.repoName ?? existing?.repo } : {}),
    ...(git?.branch ?? existing?.branch ? { branch: git?.branch ?? existing?.branch } : {}),
    ...(git?.headCommit ?? existing?.headCommit ? { headCommit: git?.headCommit ?? existing?.headCommit } : {}),
    ...(incoming?.completed ?? existing?.completed ? { completed: (incoming?.completed ?? existing?.completed)!.slice(0, 6) } : {}),
    ...(incoming?.nextSteps ?? existing?.nextSteps ? { nextSteps: (incoming?.nextSteps ?? existing?.nextSteps)!.slice(0, 6) } : {}),
    ...(incoming?.pitfalls ?? existing?.pitfalls ? { pitfalls: (incoming?.pitfalls ?? existing?.pitfalls)!.slice(0, 4) } : {}),
    ...(incoming?.verified ?? existing?.verified ? { verified: incoming?.verified ?? existing?.verified } : {}),
    source: "reconciler",
  });
}

/**
 * Only structured `compare` verification reports with explicit `pass` / `pass_with_notes` verdicts
 * qualify as objective delivery-verification proof. Static design-phase quality gate reports
 * (`r-quality-gate`, HTML/Markdown drafts, or `blocked` compare verdicts) are strictly excluded.
 */
function hasPassedVerifyEvidence(reports: ReadonlyArray<{ id?: string; kind: string; format: string; file: string }>, dir: string): Promise<{ passed: boolean; summary?: string }> {
  return (async () => {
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
  })();
}

/**
 * Event-driven background reconciliation loop for `paseo-project-notes`.
 * Keeps Tasks, Designs, Decisions, and Handover Snapshots automatically aligned with objective
 * engineering reality without distracting foreground coding agents or creating chat spam.
 */
export class StateReconciler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Map<string, Promise<ReconcileReport>>();
  private readonly rerunQueued = new Map<string, { workspaceId: string; agentId?: string; turnId?: string | null; trigger: string; paseo?: Paseo }>();
  private readonly lastHeadByWorkspace = new Map<string, string>();
  private readonly lastDigestTurnByAgent = new Map<string, string>();
  private stopped = false;

  constructor(private readonly deps: ReconcilerDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  /** Debounced, single-flight async trigger from `agent.turn.after` / `workspace.archive.after`. */
  scheduleWorkspace(input: {
    workspaceId: string;
    agentId?: string;
    turnId?: string | null;
    trigger: string;
    paseo?: Paseo;
  }): void {
    if (this.stopped || !input.workspaceId) return;
    const key = input.workspaceId;
    if (this.inFlight.has(key)) {
      this.rerunQueued.set(key, input);
      return;
    }
    const existingTimer = this.timers.get(key);
    if (existingTimer) clearTimeout(existingTimer);
    const delay = this.deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    if (delay <= 0) {
      this.launchWorkspaceRun(input);
      return;
    }
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (this.stopped) return;
      this.launchWorkspaceRun(input);
    }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.timers.set(key, timer);
  }

  private launchWorkspaceRun(input: {
    workspaceId: string;
    agentId?: string;
    turnId?: string | null;
    trigger: string;
    paseo?: Paseo;
  }): void {
    const key = input.workspaceId;
    const run = this.executeWorkspaceReconcile({
      workspaceId: input.workspaceId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      trigger: input.trigger,
      paseo: input.paseo,
      dryRun: false,
    })
      .catch((error): ReconcileReport => {
        console.error(`[project-notes] reconcile workspace ${key} failed:`, error);
        return {
          scope: "workspace",
          dryRun: false,
          checkedTasks: 0,
          checkedDesigns: 0,
          changedCount: 0,
          skippedReason: error instanceof Error ? error.message.slice(0, 180) : String(error).slice(0, 180),
          aiStatus: "failed",
          error: clipError(error),
          actions: [],
          ranAt: new Date(this.now()).toISOString(),
        };
      })
      .finally(() => {
        if (this.inFlight.get(key) === run) this.inFlight.delete(key);
        const queued = this.rerunQueued.get(key);
        if (queued && !this.stopped) {
          this.rerunQueued.delete(key);
          this.launchWorkspaceRun(queued);
        }
      });
    this.inFlight.set(key, run);
  }

  /** Loads only the requested active (non-deleted) task IDs via indexed lookup, with safe fallbacks for minimal mocks. */
  private async loadActiveItemsByIds(ids: ReadonlySet<string>): Promise<Map<string, BoardItem>> {
    const out = new Map<string, BoardItem>();
    if (ids.size === 0) return out;
    const boards = this.deps.boards as Partial<Pick<BoardStore, "getItemsByIds" | "getItem" | "readAll">>;
    if (typeof boards.getItemsByIds === "function") {
      const hits = await boards.getItemsByIds(ids, { includeDeleted: false }).catch(() => new Map());
      for (const [id, entry] of hits) {
        if (entry.item.deletedAt === null) out.set(id, entry.item);
      }
      return out;
    }
    if (typeof boards.getItem === "function") {
      const hits = await Promise.all([...ids].map(id => boards.getItem!(id).catch(() => null)));
      for (const hit of hits) {
        if (hit && hit.item.deletedAt === null) out.set(hit.item.id, hit.item);
      }
      return out;
    }
    if (typeof boards.readAll === "function") {
      const snapshots = await boards.readAll().catch(() => []);
      for (const board of snapshots) {
        for (const item of board.items) {
          if (item.deletedAt === null && ids.has(item.id)) out.set(item.id, item);
        }
      }
    }
    return out;
  }

  /** Called immediately when a task transitions to `done` so linked designs converge to `delivered` without waiting for a turn. */
  async onTaskCompleted(taskId: string, options: { commit?: string; summary?: string } = {}): Promise<ReconcileActionItem[]> {
    if (this.stopped) return [];
    const actions: ReconcileActionItem[] = [];
    const nowIso = new Date(this.now()).toISOString();
    const linkIndex = await this.deps.links.snapshotIndex().catch(() => null);
    if (!linkIndex) return actions;
    const linkedDesigns = linkIndex.designsByTask.get(taskId) ?? [];
    if (!linkedDesigns.length) return actions;
    const candidateTaskIds = new Set<string>([taskId]);
    for (const ref of linkedDesigns) {
      for (const peer of linkIndex.tasksByDesign.get(ref.designId) ?? []) {
        if (peer.taskId) candidateTaskIds.add(peer.taskId);
      }
    }
    const taskById = await this.loadActiveItemsByIds(candidateTaskIds);
    const task = taskById.get(taskId);
    if (!task || task.status !== "done") return actions;
    const root = designLibraryRoot(this.env());
    const touchedWorkspaces = new Set<string>(linkIndex.spacesByTask.get(taskId) ?? []);

    for (const ref of linkedDesigns) {
      const parsed = parseDesignRef(ref.designId);
      if (!parsed) continue;
      // Only auto-deliver when every active task linked to this design is done.
      const peerTaskIds = (linkIndex.tasksByDesign.get(ref.designId) ?? []).map(t => t.taskId);
      const hasUnfinishedPeer = peerTaskIds.some(id => {
        const peer = taskById.get(id);
        return peer && peer.status !== "done";
      });
      if (hasUnfinishedPeer) continue;
      const dir = path.join(root, parsed.key, parsed.slug);
      const state = await readDesignState(dir).catch(() => null);
      if (!state) continue;
      const wf = state.workflow;
      if (wf.userLockedState) continue;
      const needsDelivery = wf.state === "in_review" || wf.state === "approved" || wf.state === "implementing";
      const hasOpen = wf.decisions.some(d => d.status === "open");
      if (!needsDelivery && !(wf.state === "delivered" && hasOpen)) continue;
      const customSummary = options.summary?.trim() || "";
      const res = await canvasStore.reconcileDesignWorkflow(
        dir,
        parsed.slug,
        {
          targetState: "delivered",
          actor: "reconciler",
          reason: customSummary || t("reconciler.taskCompletedReason", { title: task.title }),
          evidence: {
            taskId: task.id,
            ...(options.commit ?? task.snapshot?.headCommit ? { commit: options.commit ?? task.snapshot?.headCommit } : {}),
          },
          delivery: {
            taskId: task.id,
            ...(options.commit ?? task.snapshot?.headCommit ? { commit: options.commit ?? task.snapshot?.headCommit } : {}),
            ...(task.snapshot?.branch ? { branch: task.snapshot.branch } : {}),
            summary: customSummary || t("reconciler.taskCompletedDeliverySummary", { title: task.title }),
          },
          convergeRemainingOpen: true,
        },
        nowIso,
        parsed.key,
        this.env(),
      ).catch(() => null);
      if (res?.changed) {
        actions.push({
          entity: "design",
          id: ref.designId,
          title: parsed.slug,
          action: "transitioned",
          from: wf.state,
          to: "delivered",
          reason: res.settledDecisionIds.length
            ? t("reconciler.taskCompletedAutoDeliveredWithDecisions", { title: task.title, count: res.settledDecisionIds.length })
            : t("reconciler.taskCompletedAutoDelivered", { title: task.title }),
          applied: true,
        });
        for (const wsId of linkIndex.spacesByDesign.get(ref.designId) ?? []) touchedWorkspaces.add(wsId);
      }
    }
    if (actions.length > 0) {
      this.deps.stateBus?.emit([...touchedWorkspaces, "*"], "reconciled");
    }
    return actions;
  }

  /** Reverts the last automatic status transition on a task, clears it, locks `status`, runs lifecycle, and syncs stats. */
  async undoTaskTransition(input: {
    projectId: string;
    itemId: string;
    paseo?: Paseo;
  }): Promise<{ ok: true; restoredStatus: TaskStatus }> {
    const board = await this.deps.boards.read(input.projectId);
    const task = board.items.find(item => item.id === input.itemId && item.deletedAt === null);
    if (!task) throw new Error(`Task not found: ${input.itemId}`);
    const last = task.lastAutoTransition;
    if (!last) throw new Error(`Task has no automatic status transition to undo: ${input.itemId}`);
    const previousStatus: TaskStatus = task.status;
    const restoredStatus: TaskStatus = last.from;
    const lockedFields: LockableTaskField[] = [...new Set([...(task.lockedFields ?? []), "status" as const])];

    await this.deps.boards.write({
      projectId: input.projectId,
      requestId: `undo-task-transition-${randomUUID()}`,
      operation: {
        type: "update",
        id: task.id,
        expectedRevision: task.revision,
        fields: {
          status: restoredStatus,
          lastAutoTransition: null,
          lockedFields,
          lastActor: "user",
        },
      },
    });

    if (previousStatus !== restoredStatus && this.deps.onTaskTransition) {
      try {
        this.deps.onTaskTransition({
          itemId: task.id,
          previousStatus,
          nextStatus: restoredStatus,
          ...(input.paseo ? { paseo: input.paseo } : {}),
        });
      } catch {
        // Lifecycle hooks must never fail an already-committed undo.
      }
    }

    const linkIndex = await this.deps.links.snapshotIndex().catch(() => null);
    const linkedSpaces = linkIndex?.spacesByTask.get(task.id) ?? [];
    this.deps.stateBus?.emit([...linkedSpaces, "*"], "board");
    if (input.paseo && linkedSpaces.length > 0) {
      await Promise.all(
        linkedSpaces.map(wsId =>
          syncWorkspaceTaskStatsMetadata({
            paseo: input.paseo,
            workspaceId: wsId,
            boards: this.deps.boards,
            links: this.deps.links,
            ...(this.deps.launchTaskIdsForWorkspace
              ? { launches: { taskIdsForWorkspace: this.deps.launchTaskIdsForWorkspace } }
              : {}),
            ...(this.deps.designs ? { designs: this.deps.designs } : {}),
          }).catch(() => undefined),
        ),
      );
    }
    return { ok: true, restoredStatus };
  }

  /** Reconciles one active Space against real git diff, conversation turns, and linked Tasks/Designs. */
  async reconcileWorkspace(input: {
    workspaceId: string;
    agentId?: string;
    turnId?: string | null;
    trigger?: string;
    paseo?: Paseo;
    dryRun?: boolean;
  }): Promise<ReconcileReport> {
    if (this.stopped) {
      return {
        scope: "workspace",
        dryRun: Boolean(input.dryRun),
        checkedTasks: 0,
        checkedDesigns: 0,
        changedCount: 0,
        skippedReason: "stopped",
        aiStatus: "skipped",
        actions: [],
        ranAt: new Date(this.now()).toISOString(),
      };
    }
    if (input.dryRun) {
      return this.executeWorkspaceReconcile(input);
    }
    // Serialize non-dry-run workspace reconciliations through `inFlight` so manual RPCs never race with background hooks
    // and `stop()` reliably drains every active writer.
    const key = input.workspaceId;
    const prev = this.inFlight.get(key);
    const run = (prev ? prev.catch(() => undefined) : Promise.resolve()).then(() =>
      this.stopped
        ? {
            scope: "workspace" as const,
            dryRun: false,
            checkedTasks: 0,
            checkedDesigns: 0,
            changedCount: 0,
            skippedReason: "stopped",
            aiStatus: "skipped" as const,
            actions: [],
            ranAt: new Date(this.now()).toISOString(),
          }
        : this.executeWorkspaceReconcile(input),
    );
    this.inFlight.set(key, run);
    try {
      return await run;
    } finally {
      if (this.inFlight.get(key) === run) this.inFlight.delete(key);
    }
  }

  private async executeWorkspaceReconcile(input: {
    workspaceId: string;
    agentId?: string;
    turnId?: string | null;
    trigger?: string;
    paseo?: Paseo;
    dryRun?: boolean;
  }): Promise<ReconcileReport> {
    const nowIso = new Date(this.now()).toISOString();
    const dryRun = Boolean(input.dryRun);
    const isManual = input.trigger === "manual";
    const probe = await this.probeWorkspace(input.workspaceId, input.agentId, input.paseo, {
      dryRun,
      skipIfBotSession: !isManual,
    });

    // P0-4 / P1-2: Never run background reconciliation (LLM calls, LAST_HEAD writes, or timeline cards)
    // on Bot control sessions, bot-owned workspaces (`paseo-bot.kind`), or IM subagents.
    if (
      !isManual
      && (
        probe.skippedBotSession
        || isBotWorkspaceMetadata(probe.workspaceMetadata)
        || isBotControlSession(probe.agentLabels, probe.agentMetadata)
        || isImSubagent(probe.agentLabels, probe.agentMetadata)
      )
    ) {
      return {
        scope: "workspace",
        dryRun,
        checkedTasks: probe.linkedTasks.length,
        checkedDesigns: probe.linkedDesigns.length,
        changedCount: 0,
        skippedReason: "orchestrator_or_bot_session",
        aiStatus: "skipped",
        actions: [],
        ranAt: nowIso,
      };
    }

    // Stage 1: zero-cost signal gate. Pure trivial greetings short-circuit at 0 LLM cost;
    // substantive multi-turn chats, code edits, open designs, active tasks, and manual triggers proceed.
    const hasActiveTasks = probe.linkedTasks.some(task => task.status !== "done");
    const hasOpenDesigns = probe.linkedDesigns.some(
      d => d.workflow.state !== "delivered" || d.workflow.decisions.some(dec => dec.status === "open"),
    );
    const hasCodeChange = Boolean(probe.git && (probe.git.changedFiles >= 2 || probe.commitChanged));
    const latestUser = [...probe.excerpts].reverse().find(e => e.role === "user")?.text ?? "";
    const latestAssistant = [...probe.excerpts].reverse().find(e => e.role === "assistant")?.text ?? "";
    const hasExplicitSignal = Boolean(
      latestUser && EXPLICIT_SIGNAL_RE.test(latestUser) && (probe.git || probe.linkedDesigns.length > 0 || probe.linkedTasks.length > 0),
    );
    const hasSubstantiveChat = probe.excerpts.length >= 2 && latestAssistant.trim().length >= 80;
    const forceProbe = isManual || input.trigger === "workspace.archive.after";

    if (!forceProbe && !hasActiveTasks && !hasOpenDesigns && !hasCodeChange && !hasExplicitSignal && !hasSubstantiveChat) {
      return {
        scope: "workspace",
        dryRun,
        checkedTasks: probe.linkedTasks.length,
        checkedDesigns: probe.linkedDesigns.length,
        changedCount: 0,
        skippedReason: "no_engineering_signal",
        aiStatus: "skipped",
        actions: [],
        ranAt: nowIso,
      };
    }

    const actions: ReconcileActionItem[] = [];
    const tax = await this.deps.taxonomy.read().catch(() => null);
    const pools = tax?.pools ?? [];
    const turnId = input.turnId?.trim() || undefined;
    const runOutcome: WorkspaceRunOutcome = {
      taskTransitions: [],
      designTransitions: [],
      newSummaryText: null,
    };

    // Stage 2A: deterministic high-confidence rules (zero hallucination, works even without LLM).
    await this.applyDeterministicWorkspaceRules(probe, dryRun, nowIso, turnId, actions, runOutcome, isManual, input.paseo);

    // Stage 2B: background LLM semantic reconciliation (always runs on manual AI organize or substantive turns).
    const needSemantic = isManual || hasCodeChange || hasOpenDesigns || hasActiveTasks || hasExplicitSignal || hasSubstantiveChat;
    let aiStatus: ReconcileReport["aiStatus"] = "skipped";
    let aiError: string | undefined;
    if (needSemantic) {
      const semantic = await this.runSemanticPlanner(probe, pools, input.paseo, isManual);
      aiStatus = semantic.status;
      if (semantic.status === "applied") {
        await this.applyReconcilePlan(probe, semantic.plan, pools, dryRun, nowIso, turnId, actions, runOutcome, isManual, input.paseo);
      } else if ("error" in semantic && semantic.error) {
        aiError = semantic.error;
      }
    }

    // Sync Paseo native workspace.metadata so sidebar badges reflect live task stats & digest with 0 polling.
    const hasAppliedChanges = actions.some(a => a.applied);
    if (!dryRun && input.paseo && (hasAppliedChanges || runOutcome.newSummaryText)) {
      if (runOutcome.newSummaryText) {
        await syncWorkspaceMetadataSafe(input.paseo, input.workspaceId, {
          [WORKSPACE_META_KEYS.SUMMARY_DIGEST]: {
            text: runOutcome.newSummaryText.slice(0, 400),
            ...(turnId ? { turnId } : {}),
            ...(probe.git?.headCommit ? { headCommit: probe.git.headCommit } : {}),
            at: nowIso,
          },
        }).catch(() => undefined);
      }
      await syncWorkspaceTaskStatsMetadata({
        paseo: input.paseo,
        workspaceId: input.workspaceId,
        boards: this.deps.boards,
        links: this.deps.links,
        ...(this.deps.launchTaskIdsForWorkspace
          ? { launches: { taskIdsForWorkspace: this.deps.launchTaskIdsForWorkspace } }
          : {}),
        ...(this.deps.designs ? { designs: this.deps.designs } : {}),
      }).catch(() => undefined);
    }

    // Append idempotent turn-digest timeline card when substantive transitions or new summary occurred.
    const effectiveAgentId = input.agentId ?? probe.agentId;
    const hasSubstantiveDigest =
      runOutcome.taskTransitions.length > 0
      || runOutcome.designTransitions.length > 0
      || Boolean(runOutcome.newSummaryText);
    if (!dryRun && input.trigger !== "workspace.archive.after" && effectiveAgentId && turnId && input.paseo && hasSubstantiveDigest) {
      await this.appendTurnDigestIfNeeded({
        paseo: input.paseo,
        agentId: effectiveAgentId,
        cachedMetadata: probe.agentMetadata ?? null,
        turnId,
        headCommit: probe.git?.headCommit ?? undefined,
        runOutcome,
        nowIso,
      });
    }

    if (!dryRun && hasAppliedChanges) {
      this.deps.stateBus?.emit([input.workspaceId, "*"], "reconciled");
    }

    return {
      scope: "workspace",
      dryRun,
      checkedTasks: probe.linkedTasks.length,
      checkedDesigns: probe.linkedDesigns.length,
      changedCount: actions.filter(a => a.action !== "skipped").length,
      aiStatus,
      ...(aiError ? { error: aiError } : {}),
      actions,
      ranAt: nowIso,
    };
  }

  /**
   * Stock-wide deterministic reconciliation across every active Design and Task.
   * Safe to run with `dryRun: true` first to preview every stale card/design before applying.
   */
  async reconcileAll(options: { dryRun?: boolean; paseo?: Paseo } = {}): Promise<ReconcileReport> {
    const nowIso = new Date(this.now()).toISOString();
    const dryRun = Boolean(options.dryRun);
    const actions: ReconcileActionItem[] = [];
    const root = designLibraryRoot(this.env());

    const [boards, entries, meta, linkIndex] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      listDesigns({ root }).catch(() => []),
      readDesignMeta(this.env()).catch(() => ({} as Record<string, DesignMeta>)),
      this.deps.links.snapshotIndex(),
    ]);

    const allTasks = boards.flatMap(b => b.items).filter(item => item.deletedAt === null && item.kind === "task");
    const taskById = new Map(allTasks.map(item => [item.id, item]));
    const activeDesigns = entries.filter(e => e.key !== "reports" && !meta[designRef(e.key, e.slug)]?.archived);
    const touchedWorkspaces = new Set<string>();

    for (const entry of activeDesigns) {
      const ref = designRef(entry.key, entry.slug);
      const dir = path.join(root, entry.key, entry.slug);
      const state = await readDesignState(dir).catch(() => null);
      if (!state) continue;
      const wf = state.workflow;
      if (wf.userLockedState) continue;

      const linkedTaskIds = new Set<string>((linkIndex.tasksByDesign.get(ref) ?? []).map(t => t.taskId));
      const metaNoteId = meta[ref]?.noteId ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
      if (metaNoteId && taskById.has(metaNoteId)) linkedTaskIds.add(metaNoteId);
      const linkedTasks = [...linkedTaskIds].map(id => taskById.get(id)).filter((t): t is BoardItem => Boolean(t));

      const openDecisions = wf.decisions.filter(d => d.status === "open");
      const autoConvergeableOpen = openDecisions.filter(d => d.actor !== "user");
      const openCount = openDecisions.length;
      const verifyProof = await hasPassedVerifyEvidence(state.reports, dir);
      const allLinkedTasksDone = linkedTasks.length > 0 && linkedTasks.every(t => t.status === "done");
      const anyLinkedTaskDoing = linkedTasks.some(t => t.status === "doing");
      const latestDoneTask = linkedTasks
        .filter(t => t.status === "done")
        .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt))[0];
      const latestDoneAt = latestDoneTask?.completedAt ?? latestDoneTask?.updatedAt ?? "";
      // Never auto-deliver a design actively being revised (v1.1 revising after v1.0 shipped) or a fresh drafting stub
      // without objective verification proof.
      const eligibleForDelivery = wf.state === "approved"
        || wf.state === "implementing"
        || (wf.state === "in_review" && (verifyProof.passed || (allLinkedTasksDone && (!latestDoneAt || wf.updatedAt <= latestDoneAt))))
        || (wf.state === "drafting" && verifyProof.passed);

      // Rule 1: Linked tasks are all `done` OR design has a passed structured compare verify report → `delivered` + converge open decisions.
      if ((allLinkedTasksDone || verifyProof.passed) && eligibleForDelivery && (wf.state !== "delivered" || autoConvergeableOpen.length > 0)) {
        const reason = allLinkedTasksDone
          ? t("reconciler.allLinkedTasksDoneReason", { title: latestDoneTask?.title ?? "" })
          : (verifyProof.summary || t("reconciler.verifiedReportReason"));
        const evidence: StateEvidence = {
          ...(latestDoneTask ? { taskId: latestDoneTask.id } : {}),
          ...(latestDoneTask?.snapshot?.headCommit ? { commit: latestDoneTask.snapshot.headCommit } : {}),
          note: reason,
        };
        let settledCount = openCount;
        if (!dryRun) {
          const res = await canvasStore.reconcileDesignWorkflow(
            dir,
            entry.slug,
            {
              targetState: "delivered",
              actor: "reconciler",
              reason,
              evidence,
              delivery: {
                ...(latestDoneTask ? { taskId: latestDoneTask.id } : {}),
                ...(latestDoneTask?.snapshot?.headCommit ? { commit: latestDoneTask.snapshot.headCommit } : {}),
                summary: reason,
              },
              convergeRemainingOpen: true,
            },
            nowIso,
            entry.key,
            this.env(),
          ).catch(() => null);
          if (!res?.changed) continue;
          settledCount = res.settledDecisionIds.length;
          for (const wsId of linkIndex.spacesByDesign.get(ref) ?? []) touchedWorkspaces.add(wsId);
        }
        actions.push({
          entity: "design",
          id: ref,
          title: entry.title,
          action: wf.state !== "delivered" ? "transitioned" : "converged",
          from: wf.state,
          to: "delivered",
          reason: settledCount > 0
            ? t("reconciler.reasonWithConvergedDecisions", { reason, count: settledCount })
            : reason,
          applied: !dryRun,
        });
        continue;
      }

      // Rule 2: Design is already `approved` or `delivered` with lingering `openDecisions` (never auto-re-converge human-reopened decisions).
      if ((wf.state === "approved" || wf.state === "delivered") && autoConvergeableOpen.length > 0) {
        const reason = wf.state === "delivered"
          ? t("reconciler.convergeDeliveredReason")
          : t("reconciler.convergeApprovedReason");
        let appliedOk = true;
        if (!dryRun) {
          const res = await canvasStore.reconcileDesignWorkflow(
            dir,
            entry.slug,
            {
              actor: "reconciler",
              reason,
              decisionUpdates: autoConvergeableOpen.map(d => {
                const recommended = d.options.find(o => o.recommended);
                return {
                  decisionId: d.id,
                  status: "converged" as const,
                  chosenOptionId: recommended?.id ?? d.options[0]?.id ?? null,
                  resolutionNote: recommended
                    ? t("reconciler.convergeResolutionAdoptedRecommended", { reason, label: recommended.label })
                    : reason,
                };
              }),
            },
            nowIso,
            entry.key,
            this.env(),
          ).catch(() => null);
          appliedOk = Boolean(res?.changed);
          if (appliedOk) {
            for (const wsId of linkIndex.spacesByDesign.get(ref) ?? []) touchedWorkspaces.add(wsId);
          }
        }
        if (appliedOk) {
          actions.push({
            entity: "decision",
            id: ref,
            title: entry.title,
            action: "converged",
            from: `${autoConvergeableOpen.length} open`,
            to: `${openCount - autoConvergeableOpen.length} open`,
            reason,
            applied: !dryRun,
          });
        }
      }

      // Rule 3: Design is `approved` and has an actively `doing` linked task → `implementing`.
      if (wf.state === "approved" && anyLinkedTaskDoing) {
        const doingTask = linkedTasks.find(t => t.status === "doing")!;
        const reason = t("reconciler.linkedTaskDoingReason", { title: doingTask.title });
        if (!dryRun) {
          const res = await canvasStore.reconcileDesignWorkflow(
            dir,
            entry.slug,
            {
              targetState: "implementing",
              actor: "reconciler",
              reason,
              evidence: { taskId: doingTask.id },
            },
            nowIso,
            entry.key,
            this.env(),
          ).catch(() => null);
          if (!res?.changed) continue;
          for (const wsId of linkIndex.spacesByDesign.get(ref) ?? []) touchedWorkspaces.add(wsId);
        }
        actions.push({
          entity: "design",
          id: ref,
          title: entry.title,
          action: "transitioned",
          from: "approved",
          to: "implementing",
          reason,
          applied: !dryRun,
        });
      }
    }

    // Rule 4: Non-done tasks whose linked designs are all already `delivered` (and have verified delivery proof) → mark task `done` if status not user-locked.
    for (const task of allTasks) {
      if (task.status === "done") continue;
      if (lockedSetOf(task).has("status")) continue;
      const designLinks = linkIndex.designsByTask.get(task.id) ?? [];
      if (!designLinks.length) continue;
      let allDelivered = true;
      let verifiedDelivery = false;
      for (const link of designLinks) {
        const parsed = parseDesignRef(link.designId);
        if (!parsed) { allDelivered = false; break; }
        const dir = path.join(root, parsed.key, parsed.slug);
        const state = await readDesignState(dir).catch(() => null);
        if (!state) { allDelivered = false; break; }
        const proof = await hasPassedVerifyEvidence(state.reports, dir);
        const isDeliveredNow = state.workflow.state === "delivered"
          || (dryRun && proof.passed && !state.workflow.userLockedState && state.workflow.state !== "revising");
        if (!isDeliveredNow) { allDelivered = false; break; }
        if (proof.passed || state.workflow.delivery?.commit) verifiedDelivery = true;
      }
      if (allDelivered && verifiedDelivery) {
        const reason = t("reconciler.allDesignsDeliveredReason");
        if (!dryRun) {
          const written = await this.deps.boards.write({
            projectId: task.projectId,
            requestId: `reconcile-task-${randomUUID()}`,
            operation: {
              type: "update",
              id: task.id,
              expectedRevision: task.revision,
              fields: {
                status: "done",
                lastActor: "reconciler",
                autoSummary: reason.slice(0, 300),
                lastAutoTransition: {
                  from: task.status,
                  to: "done",
                  at: nowIso,
                  reason: reason.slice(0, 300),
                },
                reconcileCursor: { at: nowIso },
              },
            },
          }).catch(() => null);
          if (!written) continue;
          if (this.deps.onTaskTransition) {
            try {
              this.deps.onTaskTransition({
                itemId: task.id,
                previousStatus: task.status,
                nextStatus: "done",
                ...(options.paseo ? { paseo: options.paseo } : {}),
              });
            } catch {
              /* Lifecycle hooks must never fail an already-committed reconciliation. */
            }
          }
          for (const wsId of linkIndex.spacesByTask.get(task.id) ?? []) touchedWorkspaces.add(wsId);
        }
        actions.push({
          entity: "task",
          id: task.id,
          title: task.title,
          action: "transitioned",
          from: task.status,
          to: "done",
          reason,
          applied: !dryRun,
        });
      }
    }

    if (!dryRun && actions.some(a => a.applied)) {
      this.deps.stateBus?.emit([...touchedWorkspaces, "*"], "reconciled");
    }

    return {
      scope: "all",
      dryRun,
      checkedTasks: allTasks.length,
      checkedDesigns: activeDesigns.length,
      changedCount: actions.length,
      aiStatus: "skipped",
      actions,
      ranAt: nowIso,
    };
  }

  private async probeWorkspace(
    workspaceId: string,
    agentId: string | undefined,
    paseo: Paseo | undefined,
    opts: { dryRun?: boolean; skipIfBotSession?: boolean } = {},
  ): Promise<WorkspaceProbe> {
    const [linkIndex, legacyTaskIds] = await Promise.all([
      this.deps.links.snapshotIndex(),
      this.deps.launchTaskIdsForWorkspace ? this.deps.launchTaskIdsForWorkspace(workspaceId).catch(() => []) : Promise.resolve([]),
    ]);

    const taskIdSet = new Set<string>([...(linkIndex.tasksBySpace.get(workspaceId) ?? []), ...legacyTaskIds]);
    const fetchedItems = taskIdSet.size > 0
      ? await this.deps.boards.getItemsByIds(taskIdSet, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>())
      : new Map<string, { item: BoardItem; projectId: string }>();
    const linkedTasks = [...fetchedItems.values()]
      .map(entry => entry.item)
      .filter((t): t is BoardItem => t.deletedAt === null && t.kind === "task")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    let cwd: string | null = null;
    let repoId: string | null = null;
    let workspaceMetaHead: string | null = null;
    let workspaceMetadata: Record<string, unknown> | null = null;
    let resolvedAgentId = agentId ?? null;
    let agentLabels: Record<string, string> | null = null;
    let agentStatus: string | null = null;
    let agentMetadata: Record<string, unknown> | null = null;
    let sawExecToolCall = false;
    let lastToolCallFailed = false;
    let lastExecFailed = false;
    let lastFailureDetail: string | null = null;
    const excerpts: TurnExcerpt[] = [];
    const runtimePaseo = paseo as unknown as ReconcilerPaseoRuntime | undefined;

    if (runtimePaseo) {
      try {
        const wsRef = runtimePaseo.workspaces?.ref?.(workspaceId);
        const refMeta = wsRef?.current?.()?.metadata ?? wsRef?.metadata ?? null;
        if (refMeta && typeof refMeta === "object") {
          workspaceMetadata = refMeta;
        }
        const rawRefHead = refMeta?.[WORKSPACE_META_KEYS.LAST_HEAD];
        if (typeof rawRefHead === "string" && rawRefHead.trim()) {
          workspaceMetaHead = rawRefHead.trim();
        }
      } catch { /* ignore */ }

      try {
        const wsList = runtimePaseo.workspaces?.list
          ? await withTimeout(runtimePaseo.workspaces.list({ page: { limit: 200 } }), 4_000).catch(() => null)
          : null;
        const ws = wsList?.entries?.find(e => e.id === workspaceId);
        if (ws) {
          cwd = ws.workspaceDirectory ?? ws.projectRootPath ?? null;
          repoId = ws.projectId ?? null;
          if (ws.metadata && typeof ws.metadata === "object") {
            workspaceMetadata = { ...(workspaceMetadata ?? {}), ...ws.metadata };
          }
          const rawWsHead = ws.metadata?.[WORKSPACE_META_KEYS.LAST_HEAD];
          if (!workspaceMetaHead && typeof rawWsHead === "string" && rawWsHead.trim()) {
            workspaceMetaHead = rawWsHead.trim();
          }
        } else {
          // Projectless/managed Spaces are omitted from plugin `workspaces.list()`; fall back to direct `ref().refresh()`,
          // and then loopback daemon `fetchDaemonWorkspace()` when `ref().refresh()` returns `null`.
          const wsRef = runtimePaseo.workspaces?.ref?.(workspaceId);
          const refreshed = typeof wsRef?.refresh === "function"
            ? await withTimeout(Promise.resolve(wsRef.refresh()), 2_000).catch(() => null)
            : null;
          const direct = refreshed ?? wsRef?.current?.() ?? null;
          if (direct) {
            const directDir = "directory" in direct && typeof direct.directory === "string" ? direct.directory : null;
            cwd = direct.workspaceDirectory ?? directDir ?? direct.projectRootPath ?? wsRef?.directory ?? null;
            repoId = direct.projectId ?? null;
            if (direct.metadata && typeof direct.metadata === "object") {
              workspaceMetadata = { ...(workspaceMetadata ?? {}), ...direct.metadata };
            }
            const rawDirectHead = direct.metadata?.[WORKSPACE_META_KEYS.LAST_HEAD];
            if (!workspaceMetaHead && typeof rawDirectHead === "string" && rawDirectHead.trim()) {
              workspaceMetaHead = rawDirectHead.trim();
            }
          }
          if (!refreshed && (!cwd || !workspaceMetaHead || !workspaceMetadata)) {
            const daemonSnap = await fetchDaemonWorkspace(workspaceId).catch(() => null);
            if (daemonSnap) {
              cwd ??= daemonSnap.workspaceDirectory ?? null;
              repoId ??= daemonSnap.projectId ?? null;
              if (daemonSnap.metadata && typeof daemonSnap.metadata === "object") {
                workspaceMetadata = { ...(workspaceMetadata ?? {}), ...daemonSnap.metadata };
              }
              const rawDaemonHead = daemonSnap.metadata?.[WORKSPACE_META_KEYS.LAST_HEAD];
              if (!workspaceMetaHead && typeof rawDaemonHead === "string" && rawDaemonHead.trim()) {
                workspaceMetaHead = rawDaemonHead.trim();
              }
            }
          }
        }
      } catch { /* ignore */ }

      // Early zero-side-effect exit for bot-owned workspaces (`paseo-bot.kind`) before any agent/timeline/git/design probes.
      if (opts.skipIfBotSession && isBotWorkspaceMetadata(workspaceMetadata)) {
        return {
          workspaceId,
          agentId: resolvedAgentId,
          agentLabels,
          agentMetadata,
          workspaceMetadata,
          skippedBotSession: true,
          cwd,
          repoId,
          git: null,
          commitChanged: false,
          excerpts: [],
          linkedTasks,
          linkedDesigns: [],
        };
      }

      if (runtimePaseo.agents?.list) {
        try {
          const agents = await withTimeout(runtimePaseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }), 4_000).catch(() => null);
          const candidate = resolvedAgentId
            ? agents?.entries?.map(e => e.agent).find(a => a.id === resolvedAgentId)
            : agents?.entries
                ?.map(e => e.agent)
                .filter(a => a.workspaceId === workspaceId && !a.background && !a.labels?.["paseo.parent-agent-id"])
                .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))[0];
          if (candidate) {
            resolvedAgentId ??= candidate.id;
            if (!cwd && candidate.cwd) cwd = candidate.cwd;
            if (candidate.status) agentStatus = candidate.status;
            if (candidate.labels && typeof candidate.labels === "object") agentLabels = { ...candidate.labels };
            if (candidate.metadata && typeof candidate.metadata === "object") agentMetadata = candidate.metadata;
          }
        } catch { /* ignore */ }
      }

      if (resolvedAgentId && runtimePaseo.agents?.ref) {
        try {
          const handle = runtimePaseo.agents.ref(resolvedAgentId);
          const currentSnap = handle?.current?.() ?? null;
          if (!agentMetadata) {
            const currentMeta = currentSnap?.metadata ?? handle?.metadata ?? null;
            if (currentMeta && typeof currentMeta === "object") agentMetadata = currentMeta;
          }
          if (!agentLabels && currentSnap?.labels && typeof currentSnap.labels === "object") {
            agentLabels = { ...currentSnap.labels };
          }
          if (!agentStatus && typeof currentSnap?.status === "string") {
            agentStatus = currentSnap.status;
          }
          if (!cwd && typeof currentSnap?.cwd === "string" && currentSnap.cwd.trim()) {
            cwd = currentSnap.cwd.trim();
          }
          // P0-6: Hydrate agent labels/status/cwd/metadata for projectless Spaces omitted from `agents.list()`.
          if ((!agentLabels || !agentStatus || !cwd) && handle) {
            let refreshed: unknown = null;
            if (typeof handle.refresh === "function") {
              refreshed = await withTimeout(Promise.resolve(handle.refresh()), 3_000).catch(() => null);
            }
            if (!refreshed && typeof handle.get === "function") {
              refreshed = await withTimeout(Promise.resolve(handle.get()), 3_000).catch(() => null);
            }
            if (refreshed && typeof refreshed === "object") {
              const rawObj = refreshed as Record<string, unknown>;
              const candidate = (
                "agent" in rawObj
                  ? (rawObj.agent && typeof rawObj.agent === "object" ? rawObj.agent : null)
                  : rawObj
              ) as {
                labels?: Record<string, string> | null;
                status?: string | null;
                cwd?: string | null;
                metadata?: Record<string, unknown> | null;
              } | null;
              if (candidate) {
                if (!agentLabels && candidate.labels && typeof candidate.labels === "object") {
                  agentLabels = { ...candidate.labels };
                }
                if (!agentStatus && typeof candidate.status === "string" && candidate.status.trim()) {
                  agentStatus = candidate.status;
                }
                if (!cwd && typeof candidate.cwd === "string" && candidate.cwd.trim()) {
                  cwd = candidate.cwd.trim();
                }
                if (!agentMetadata && candidate.metadata && typeof candidate.metadata === "object") {
                  agentMetadata = candidate.metadata;
                }
              }
            }
          }
          // Early zero-side-effect exit once bot control or IM subagent identity is known, BEFORE timeline/git/LAST_HEAD/design scans.
          if (
            opts.skipIfBotSession
            && (isBotControlSession(agentLabels, agentMetadata) || isImSubagent(agentLabels, agentMetadata))
          ) {
            return {
              workspaceId,
              agentId: resolvedAgentId,
              agentLabels,
              agentMetadata,
              workspaceMetadata,
              skippedBotSession: true,
              cwd,
              repoId,
              git: null,
              commitChanged: false,
              excerpts: [],
              linkedTasks,
              linkedDesigns: [],
            };
          }
          if (typeof handle?.timeline?.refetch === "function") {
            const page = await withTimeout(
              Promise.resolve(handle.timeline.refetch({ direction: "tail", limit: 24, projection: "projected", wholeTurns: true })),
              5_000,
            ) as { entries?: unknown[]; rows?: unknown[]; agent?: unknown } | null;
            if (page?.agent && typeof page.agent === "object") {
              const pageAgent = page.agent as {
                labels?: Record<string, string> | null;
                status?: string | null;
                metadata?: Record<string, unknown> | null;
                cwd?: string | null;
              };
              if (!agentLabels && pageAgent.labels && typeof pageAgent.labels === "object") {
                agentLabels = { ...pageAgent.labels };
              }
              if (!agentStatus && typeof pageAgent.status === "string" && pageAgent.status.trim()) {
                agentStatus = pageAgent.status;
              }
              if (!agentMetadata && pageAgent.metadata && typeof pageAgent.metadata === "object") {
                agentMetadata = pageAgent.metadata;
              }
              if (!cwd && typeof pageAgent.cwd === "string" && pageAgent.cwd.trim()) {
                cwd = pageAgent.cwd.trim();
              }
            }
            for (const row of page?.entries ?? page?.rows ?? []) {
              const item = (row as { item?: Record<string, unknown> } | null)?.item;
              if (!item) continue;
              if (item.type === "user_message" && typeof item.text === "string" && item.text.trim()) {
                excerpts.push({ role: "user", text: item.text.trim().slice(0, 800) });
              } else if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) {
                excerpts.push({ role: "assistant", text: item.text.trim().slice(0, 1600) });
              } else if (
                item.type === "tool_result"
                || item.type === "tool_call"
                || item.type === "tool"
                || item.type === "command_execution"
                || item.type === "mcp_tool_call"
              ) {
                const toolName =
                  (typeof item.name === "string" ? item.name : null)
                  ?? (typeof item.toolName === "string" ? item.toolName : null)
                  ?? (typeof item.tool === "string" ? item.tool : null)
                  ?? "";
                const detail = item.detail && typeof item.detail === "object" ? (item.detail as Record<string, unknown>) : null;
                const detailType = typeof detail?.type === "string" ? detail.type.toLowerCase() : "";
                // P1-B: Real Paseo projected `ToolCallTimelineItem` carries structured `detail.type` (`read|search|fetch` vs `shell|edit|write`).
                const isReadOnlyTool =
                  detailType === "read" || detailType === "search" || detailType === "fetch"
                    ? true
                    : detailType === "shell" || detailType === "edit" || detailType === "write" || detailType === "worktree_setup"
                      ? false
                      : item.type !== "command_execution" && Boolean(toolName) && READ_ONLY_TOOL_RE.test(toolName);
                const nestedResult = item.result && typeof item.result === "object" ? (item.result as Record<string, unknown>) : null;
                const detailExitCode = typeof detail?.exitCode === "number" ? detail.exitCode : null;
                const failed =
                  item.isError === true
                  || item.status === "error"
                  || item.status === "failed"
                  || Boolean(item.error)
                  || (typeof item.exitCode === "number" && item.exitCode !== 0)
                  || (detailExitCode !== null && detailExitCode !== 0)
                  || nestedResult?.isError === true;
                lastToolCallFailed = failed;
                if (!isReadOnlyTool) {
                  sawExecToolCall = true;
                  lastExecFailed = failed;
                }
                if (failed) {
                  const detailCommand = typeof detail?.command === "string" && detail.command.trim() ? detail.command.trim() : null;
                  const detailOutput = typeof detail?.output === "string" && detail.output.trim() ? detail.output.trim() : null;
                  const rawErr =
                    (typeof item.error === "string" ? item.error : null)
                    ?? (item.error && typeof item.error === "object" && typeof (item.error as { message?: unknown }).message === "string"
                      ? (item.error as { message: string }).message
                      : null)
                    ?? (typeof item.text === "string" ? item.text : null)
                    ?? (typeof nestedResult?.text === "string" ? nestedResult.text : null)
                    ?? (detailExitCode !== null && detailExitCode !== 0
                      ? (detailOutput
                          ? `${detailCommand ? `${detailCommand} ` : ""}(exit ${detailExitCode}): ${detailOutput}`
                          : `${detailCommand ?? (toolName || "shell")} exited with code ${detailExitCode}`)
                      : null)
                    ?? (toolName ? `tool ${toolName} failed` : "tool call failed");
                  lastFailureDetail = rawErr.trim().slice(0, 200);
                } else if (!isReadOnlyTool) {
                  // Only a subsequent successful execution/verification tool call clears a prior execution failure.
                  lastFailureDetail = null;
                }
              } else if (item.type === "error" || item.type === "turn_error") {
                lastToolCallFailed = true;
                lastExecFailed = true;
                const rawErr =
                  (typeof item.message === "string" ? item.message : null)
                  ?? (typeof item.text === "string" ? item.text : null)
                  ?? "turn execution error";
                lastFailureDetail = rawErr.trim().slice(0, 200);
              }
            }
            // P2: `PaseoAgentHandle.current()` is populated after `timeline.refetch()`; re-read to backfill labels/status/metadata.
            const afterTimelineSnap = handle?.current?.() ?? null;
            if (afterTimelineSnap) {
              if (!agentLabels && afterTimelineSnap.labels && typeof afterTimelineSnap.labels === "object") {
                agentLabels = { ...afterTimelineSnap.labels };
              }
              if (!agentStatus && typeof afterTimelineSnap.status === "string") {
                agentStatus = afterTimelineSnap.status;
              }
              if (!cwd && typeof afterTimelineSnap.cwd === "string" && afterTimelineSnap.cwd.trim()) {
                cwd = afterTimelineSnap.cwd.trim();
              }
              if (!agentMetadata && afterTimelineSnap.metadata && typeof afterTimelineSnap.metadata === "object") {
                agentMetadata = afterTimelineSnap.metadata;
              }
            }
          }
        } catch { /* ignore timeline fetch error */ }
      }
    }

    // Re-check after timeline refetch backfill before running git / LAST_HEAD / design scans.
    if (
      opts.skipIfBotSession
      && (isBotControlSession(agentLabels, agentMetadata) || isImSubagent(agentLabels, agentMetadata))
    ) {
      return {
        workspaceId,
        agentId: resolvedAgentId,
        agentLabels,
        agentMetadata,
        workspaceMetadata,
        skippedBotSession: true,
        cwd,
        repoId,
        git: null,
        commitChanged: false,
        excerpts: [],
        linkedTasks,
        linkedDesigns: [],
      };
    }

    const git = cwd ? await (this.deps.probeGit ?? defaultProbeGit)(cwd) : null;
    const cursorHead = [...linkedTasks]
      .filter(task => Boolean(task.reconcileCursor?.headCommit))
      .sort((a, b) => (b.reconcileCursor?.at ?? "").localeCompare(a.reconcileCursor?.at ?? ""))[0]
      ?.reconcileCursor?.headCommit ?? null;
    const prevHead = this.lastHeadByWorkspace.get(workspaceId) ?? workspaceMetaHead ?? cursorHead ?? undefined;
    let commitChanged = Boolean(git?.headCommit && prevHead && git.headCommit !== prevHead);
    let effectivePrevHead: string | null = prevHead ?? null;
    if (!commitChanged && !prevHead && git?.headCommit && cwd) {
      // P0-5 first-turn fallback: if no LAST_HEAD existed yet, check whether HEAD is ahead of default baseline with a recent commit.
      const earliestTaskCreatedAt = linkedTasks.length > 0
        ? [...linkedTasks].map(t => t.createdAt).sort()[0] ?? null
        : null;
      const firstTurn = await detectFirstTurnBaselineAhead(cwd, earliestTaskCreatedAt).catch(() => ({ ahead: false, baseRef: null }));
      if (firstTurn.ahead) {
        commitChanged = true;
        effectivePrevHead = firstTurn.baseRef;
      }
    }
    if (!opts.dryRun && git?.headCommit) {
      if (this.lastHeadByWorkspace.size >= 256 && !this.lastHeadByWorkspace.has(workspaceId)) {
        const oldest = this.lastHeadByWorkspace.keys().next().value;
        if (oldest) this.lastHeadByWorkspace.delete(oldest);
      }
      this.lastHeadByWorkspace.set(workspaceId, git.headCommit);
      if (paseo && workspaceMetaHead !== git.headCommit) {
        await syncWorkspaceMetadataSafe(paseo, workspaceId, {
          [WORKSPACE_META_KEYS.LAST_HEAD]: git.headCommit,
        }).catch(() => undefined);
      }
    }

    // Collect designs attached to this Space or its linked tasks. Directory-key matches (`cwdKey`) are only
    // included when they are NOT already owned by another unrelated task, preventing cross-task hijacking in shared repos.
    const designRefSet = new Set<string>(linkIndex.designsBySpace.get(workspaceId) ?? []);
    for (const task of linkedTasks) {
      for (const link of linkIndex.designsByTask.get(task.id) ?? []) designRefSet.add(link.designId);
    }
    const root = designLibraryRoot(this.env());
    const allDesigns = await listDesigns({ root }).catch(() => []);
    const cwdKey = cwd && !cwd.startsWith("pn:") ? keyFromDirectory(cwd) : null;
    const meta = await readDesignMeta(this.env()).catch(() => ({} as Record<string, DesignMeta>));
    const linkedDesigns: WorkspaceProbe["linkedDesigns"] = [];
    for (const entry of allDesigns) {
      if (entry.key === "reports") continue;
      const ref = designRef(entry.key, entry.slug);
      if (meta[ref]?.archived) continue;
      const directMatch = designRefSet.has(ref);
      const cwdMatch = Boolean(cwdKey) && entry.key === cwdKey;
      if (!directMatch && !cwdMatch) continue;
      if (!directMatch && cwdMatch) {
        const ownerTaskIds = new Set<string>((linkIndex.tasksByDesign.get(ref) ?? []).map(t => t.taskId));
        if (meta[ref]?.noteId) ownerTaskIds.add(meta[ref]!.noteId!);
        const ownedElsewhere = [...ownerTaskIds].some(id => !taskIdSet.has(id));
        if (ownedElsewhere) continue;
      }
      const dir = path.join(root, entry.key, entry.slug);
      const state = await readDesignState(dir).catch(() => null);
      if (!state) continue;
      linkedDesigns.push({ designId: ref, key: entry.key, slug: entry.slug, dir, title: entry.title, workflow: state.workflow });
    }

    if (!sawExecToolCall && !lastExecFailed) {
      const needsMeta = agentMetadata?.[AGENT_META_KEYS.NEEDS_YOU];
      const needsError = Boolean(needsMeta && typeof needsMeta === "object" && (needsMeta as { reason?: unknown }).reason === "error");
      if (agentStatus === "error" || agentStatus === "failed" || needsError) {
        lastToolCallFailed = true;
        lastExecFailed = true;
        lastFailureDetail = "Latest agent execution ended with error";
      }
    }
    if (lastExecFailed) lastToolCallFailed = true;

    const gitSignals = cwd
      ? await probeGitVerificationSignals(cwd, { commitChanged, prevHead: effectivePrevHead }).catch(() => ({ deletedTestFiles: [], addedTestSkips: [] }))
      : { deletedTestFiles: [], addedTestSkips: [] };
    const rawExpects = agentLabels?.["paseo.expects-code-change"];
    const expectsCodeChangeLabel = rawExpects === "true" ? true : rawExpects === "false" ? false : null;
    const hasNewCommit = commitChanged;
    const hasGitDiff = Boolean(git && git.changedFiles > 0);
    const deterministicFacts: DeterministicVerificationFacts = {
      hasEffectiveCodeChange: hasNewCommit || hasGitDiff,
      hasNewCommit,
      hasGitDiff,
      lastToolCallFailed,
      lastExecFailed,
      lastFailureDetail,
      deletedTestFiles: gitSignals.deletedTestFiles,
      addedTestSkips: gitSignals.addedTestSkips,
      expectsCodeChangeLabel,
    };

    const probe: WorkspaceProbe = {
      workspaceId,
      agentId: resolvedAgentId,
      agentLabels,
      agentMetadata,
      workspaceMetadata,
      cwd,
      repoId,
      git,
      commitChanged,
      deterministicFacts,
      excerpts: excerpts.slice(-8),
      linkedTasks,
      linkedDesigns,
    };

    if (this.deps.probeDeterministicFacts) {
      const override = await this.deps.probeDeterministicFacts(probe).catch(() => null);
      if (override) {
        const merged: DeterministicVerificationFacts = {
          ...deterministicFacts,
          ...override,
        };
        if (override.lastExecFailed === undefined && override.lastToolCallFailed !== undefined) {
          merged.lastExecFailed = override.lastToolCallFailed;
        }
        if (override.lastToolCallFailed === undefined && override.lastExecFailed !== undefined) {
          merged.lastToolCallFailed = override.lastExecFailed;
        }
        if (override.hasEffectiveCodeChange === undefined) {
          merged.hasEffectiveCodeChange = merged.hasNewCommit || merged.hasGitDiff;
        }
        probe.deterministicFacts = merged;
      }
    }

    return probe;
  }

  private async applyDeterministicWorkspaceRules(
    probe: WorkspaceProbe,
    dryRun: boolean,
    nowIso: string,
    turnId: string | undefined,
    actions: ReconcileActionItem[],
    runOutcome: WorkspaceRunOutcome,
    isManual = false,
    paseo?: Paseo,
  ): Promise<void> {
    const hasWork = Boolean(probe.git && (probe.git.changedFiles >= 1 || probe.commitChanged));
    const deferTaskDoneToBot = !isManual && isBotManagedWorker(probe.agentLabels, probe.agentMetadata, probe.workspaceMetadata);

    // 1. Active coding advances ONLY a single targeted `todo` task (sole primary bound task or unique evidence match).
    if (hasWork) {
      const targetTask = pickTargetedTodoTask(probe);
      const targetStatus: TaskStatus = "doing";
      if (
        targetTask
        && targetTask.status === "todo"
        && !lockedSetOf(targetTask).has("status")
        && !(deferTaskDoneToBot && (targetStatus as TaskStatus) === "done")
      ) {
        const changedFiles = probe.git?.changedFiles ?? 0;
        const reason = probe.commitChanged
          ? t("reconciler.workspaceChangesWithCommitToDoing", { count: changedFiles })
          : t("reconciler.workspaceChangesToDoing", { count: changedFiles });
        const autoSummary = reason.slice(0, 300);
        const snapshot = mergeSnapshot(targetTask.snapshot, undefined, probe.git, probe.linkedDesigns.map(d => d.designId), nowIso);
        const reconcileCursor = {
          ...(turnId ? { turnId } : {}),
          ...(probe.git?.headCommit ? { headCommit: probe.git.headCommit } : {}),
          at: nowIso,
        };
        let persisted = dryRun;
        if (!dryRun) {
          const written = await this.deps.boards.write({
            projectId: targetTask.projectId,
            requestId: `reconcile-doing-${randomUUID()}`,
            operation: {
              type: "update",
              id: targetTask.id,
              expectedRevision: targetTask.revision,
              fields: {
                status: "doing",
                lastActor: "reconciler",
                autoSummary,
                lastAutoTransition: {
                  from: "todo",
                  to: "doing",
                  at: nowIso,
                  reason: reason.slice(0, 300),
                },
                reconcileCursor,
                ...(snapshot ? { snapshot } : {}),
              },
            },
          }).catch(() => null);
          if (written) {
            persisted = true;
            targetTask.status = "doing";
            targetTask.revision += 1;
            targetTask.autoSummary = autoSummary;
            targetTask.lastActor = "reconciler";
            if (this.deps.onTaskTransition) {
              try {
                this.deps.onTaskTransition({
                  itemId: targetTask.id,
                  previousStatus: "todo",
                  nextStatus: "doing",
                  ...(paseo ? { paseo } : {}),
                });
              } catch {
                /* Lifecycle hooks must never fail an already-committed reconciliation. */
              }
            }
          }
        }
        if (persisted) {
          actions.push({
            entity: "task",
            id: targetTask.id,
            title: targetTask.title,
            action: "transitioned",
            from: "todo",
            to: "doing",
            reason,
            applied: !dryRun,
          });
          if (!dryRun) {
            runOutcome.taskTransitions.push({
              projectId: targetTask.projectId,
              itemId: targetTask.id,
              title: targetTask.title,
              from: "todo",
              to: "doing",
              undoable: true,
            });
            runOutcome.newSummaryText ??= autoSummary;
          }
        }
      }
    }

    // 2. Active coding advances linked `approved` design → `implementing` (unless user locked).
    if (hasWork) {
      for (const design of probe.linkedDesigns) {
        if (design.workflow.state !== "approved" || design.workflow.userLockedState) continue;
        const reason = t("reconciler.workspaceCodingImplementing", { count: probe.git?.changedFiles ?? 0 });
        if (!dryRun) {
          const res = await canvasStore.reconcileDesignWorkflow(
            design.dir,
            design.slug,
            {
              targetState: "implementing",
              actor: "reconciler",
              reason,
              evidence: {
                ...(probe.git?.headCommit ? { commit: probe.git.headCommit } : {}),
                filesChanged: probe.git?.changedFiles ?? 0,
              },
            },
            nowIso,
            design.key,
            this.env(),
          ).catch(() => null);
          if (!res?.changed) continue;
          design.workflow = res.workflow;
          runOutcome.designTransitions.push({
            workspaceId: `pn:key:${design.key}`,
            slug: design.slug,
            title: design.title,
            from: "approved",
            to: "implementing",
            undoable: true,
          });
          runOutcome.newSummaryText ??= reason.slice(0, 300);
        }
        actions.push({
          entity: "design",
          id: design.designId,
          title: design.title,
          action: "transitioned",
          from: "approved",
          to: "implementing",
          reason,
          applied: !dryRun,
        });
      }
    }
  }

  private async runSemanticPlanner(
    probe: WorkspaceProbe,
    pools: ReadonlyArray<{ id: string; name: string; repoIds: string[] }>,
    paseo: Paseo | undefined,
    isManual = false,
  ): Promise<SemanticPlanResult> {
    if (this.deps.planWithLlm) {
      try {
        const plan = await this.deps.planWithLlm(probe, pools, paseo);
        return plan ? { status: "applied", plan } : { status: "skipped" };
      } catch (error) {
        return { status: "failed", error: clipError(error) };
      }
    }
    if (!paseo || !this.deps.resolveAgent) {
      return { status: "unavailable", error: t("serverLaunch.ompUnavailable") };
    }
    const hasEvidence = probe.excerpts.length > 0
      || Boolean(probe.git && (probe.git.changedFiles > 0 || (probe.git.recentCommits?.length ?? 0) > 0));
    if (!hasEvidence) {
      return { status: "skipped" };
    }
    const agent = await this.deps.resolveAgent(paseo).catch(() => undefined);
    if (!agent) {
      return { status: "unavailable", error: t("serverLaunch.ompUnavailable") };
    }

    const timeoutMs = isManual ? MANUAL_LLM_TIMEOUT_MS : AUTO_LLM_TIMEOUT_MS;
    const cwd = path.join(pluginDataRoot(this.env()), "reconcile");
    await mkdir(cwd, { recursive: true }).catch(() => undefined);
    const req: AnalyzeAgentRequest = {
      cwd,
      background: true,
      autoArchive: true,
      config: {
        provider: `${agent.provider}/${agent.model}`,
        ...(agent.modeId ? { modeId: agent.modeId } : {}),
        ...(agent.thinkingOptionId ? { thinkingOptionId: agent.thinkingOptionId } : {}),
        toolPolicy: { preapproved: [], unmatched: "deny" },
      },
      outputSchema: RECONCILE_OUTPUT_SCHEMA,
      prompt: buildReconcilePrompt(probe, pools, isManual),
    };
    try {
      const create = this.deps.createBackgroundAgent ?? ((p, r) => {
        const runtime = p as unknown as ReconcilerPaseoRuntime;
        return runtime.agents?.create ? runtime.agents.create(r) : Promise.resolve(null);
      });
      const handle = await withTimeout(create(paseo, req), timeoutMs, t("analyze.timeout"));
      if (!handle) {
        return { status: "unavailable", error: t("serverLaunch.ompUnavailable") };
      }
      const outcome = await handle.waitForFinish(timeoutMs);
      if (outcome.status === "timeout") {
        return { status: "failed", error: t("analyze.timeout") };
      }
      if (outcome.status === "error" || outcome.status === "permission") {
        return { status: "failed", error: clipError(outcome.error || t("analyze.failed")) };
      }
      if (!outcome.lastMessage) {
        return { status: "failed", error: t("analyze.empty") };
      }
      const plan = reconcilePlanSchema.parse(parseJsonResponse(outcome.lastMessage));
      return { status: "applied", plan };
    } catch (error) {
      return { status: "failed", error: clipError(error) };
    }
  }

  private async applyReconcilePlan(
    probe: WorkspaceProbe,
    plan: ReconcilePlan,
    pools: ReadonlyArray<{ id: string; name: string; repoIds: string[] }>,
    dryRun: boolean,
    nowIso: string,
    turnId: string | undefined,
    actions: ReconcileActionItem[],
    runOutcome: WorkspaceRunOutcome,
    isManual = false,
    paseo?: Paseo,
  ): Promise<void> {
    const validPoolIds = new Set(pools.map(p => p.id));
    const poolById = new Map(pools.map(p => [p.id, p]));
    const designIds = probe.linkedDesigns.map(d => d.designId);

    const hasActiveTask = probe.linkedTasks.some(t => t.status !== "done");
    const summaryText =
      plan.summaryText?.trim()
      || plan.taskCreate?.summary?.trim()
      || plan.taskCreate?.snapshot?.goal?.trim()
      || (!hasActiveTask ? plan.taskCreate?.title?.trim() : undefined)
      || plan.taskUpdates.find(u => u.autoSummary?.trim())?.autoSummary?.trim()
      || plan.taskUpdates.find(u => u.reason?.trim())?.reason?.trim()
      || plan.designUpdates.find(u => u.reason?.trim())?.reason?.trim()
      || undefined;

    if (summaryText) runOutcome.newSummaryText = summaryText.slice(0, 400);

    // 1. Only on explicit manual AI organize when the Space still has zero active tasks and the LLM found
    // concrete substantive deliverables, create a real WorkNode task and bind it to the current Space.
    if (isManual && !hasActiveTask && plan.shouldRegisterTask && plan.taskCreate) {
      const spec = plan.taskCreate;
      const spacePoolId = await this.deps.links.spaceProjectOf(probe.workspaceId).catch(() => null);
      const repoMatchedPools = probe.repoId ? pools.filter(p => p.repoIds.includes(probe.repoId!)) : [];
      const fallbackPoolId = repoMatchedPools.length === 1 ? repoMatchedPools[0]!.id : null;
      const poolId = (spec.poolId && validPoolIds.has(spec.poolId) ? spec.poolId : null)
        ?? spacePoolId
        ?? fallbackPoolId
        ?? null;
      const repoId = probe.repoId ?? (poolId ? poolById.get(poolId)?.repoIds[0] ?? null : null);
      const snapshot = mergeSnapshot(null, spec.snapshot, probe.git, designIds, nowIso);
      const autoSummary = (spec.summary.trim() || summaryText || spec.title).slice(0, 300);
      const reason = (spec.reason?.trim() || spec.summary.trim() || summaryText || t("reconciler.manualTaskCreatedReason")).slice(0, 300);

      let createdId = "new";
      let persisted = dryRun;
      if (!dryRun) {
        const written = await this.deps.boards.write({
          projectId: INBOX_PROJECT_ID,
          requestId: `reconcile-create-${randomUUID()}`,
          operation: {
            type: "create",
            fields: fieldsSchema.parse({
              kind: "task",
              title: spec.title,
              body: spec.summary,
              status: "doing",
              priority: spec.priority,
              pinned: false,
              due: null,
              tags: [],
              parentId: null,
              poolId,
              repoId,
              workType: spec.workType,
              origin: "auto",
              lastActor: "reconciler",
              autoSummary,
              ...(snapshot ? { snapshot } : {}),
              reconcileCursor: {
                ...(turnId ? { turnId } : {}),
                ...(probe.git?.headCommit ? { headCommit: probe.git.headCommit } : {}),
                at: nowIso,
              },
            }),
          },
        }).catch(() => null);
        if (written) {
          createdId = written.itemId;
          persisted = true;
          await this.deps.links.syncSpaceToTask(probe.workspaceId, written.itemId).catch(() => undefined);
          const createdItem = written.board.items.find(i => i.id === written.itemId);
          if (createdItem) probe.linkedTasks.unshift(createdItem);
        }
      }
      if (persisted) {
        actions.push({
          entity: "task",
          id: createdId,
          title: spec.title,
          action: "created",
          to: "doing",
          reason,
          applied: !dryRun,
        });
      }
    }

    // 2. Apply guarded task updates (strictly honoring `lockedFields`).
    const deferTaskDoneToBot = !isManual && isBotManagedWorker(probe.agentLabels, probe.agentMetadata, probe.workspaceMetadata);
    const taskById = new Map(probe.linkedTasks.map(t => [t.id, t]));
    const reconcileCursor = {
      ...(turnId ? { turnId } : {}),
      ...(probe.git?.headCommit ? { headCommit: probe.git.headCommit } : {}),
      at: nowIso,
    };

    for (const upd of plan.taskUpdates) {
      const task = taskById.get(upd.taskId);
      if (!task) continue;
      const locked = lockedSetOf(task);
      const patch: Record<string, unknown> = {};
      const changes: string[] = [];

      if (upd.title && upd.title !== task.title && !locked.has("title") && task.origin === "auto") {
        patch.title = upd.title;
        changes.push(`title->${upd.title}`);
      }
      if (upd.poolId !== undefined && upd.poolId !== task.poolId && !locked.has("poolId") && task.origin === "auto") {
        if (upd.poolId === null || validPoolIds.has(upd.poolId)) {
          patch.poolId = upd.poolId;
          const nextPool = upd.poolId ? poolById.get(upd.poolId) : null;
          if (nextPool && !locked.has("repoId") && (!task.repoId || !nextPool.repoIds.includes(task.repoId))) {
            patch.repoId = nextPool.repoIds[0] ?? null;
          }
          changes.push(`pool->${nextPool?.name ?? "inbox"}`);
        }
      }
      if (upd.workType && upd.workType !== task.workType && !locked.has("workType") && task.origin === "auto") {
        // Never downgrade a bug automatically.
        if (!(task.workType === "bug" && upd.workType !== "bug")) {
          patch.workType = upd.workType;
          changes.push(`workType->${upd.workType}`);
        }
      }
      let blockReason: string | null = null;
      if (upd.status && upd.status !== task.status && !locked.has("status")) {
        // P0-4: For bot-managed workers (`paseo-bot` / `trigger-bus`), leave final `done` ownership
        // to TriggerBus while still allowing `doing` transitions, `autoSummary`, and `snapshot` updates.
        if (upd.status === "done" && deferTaskDoneToBot) {
          // Skip automatic `done` transition; TriggerBus remains sole owner of task completion.
        } else {
          if (upd.status === "done") {
            blockReason = getAutoDoneBlockReason(task, probe);
          }
          if (blockReason) {
            if (task.status !== "doing") {
              patch.status = "doing";
              changes.push(`status:${task.status}->doing (blocked auto-done)`);
            } else {
              changes.push("blocked auto-done (kept doing)");
            }
          } else {
            patch.status = upd.status;
            changes.push(`status:${task.status}->${upd.status}`);
          }
        }
      }
      if (upd.snapshot) {
        const merged = mergeSnapshot(task.snapshot, upd.snapshot, probe.git, designIds, nowIso);
        if (merged) {
          patch.snapshot = merged;
          changes.push("snapshot updated");
        }
      }
      const candidateAutoSummary = (
        blockReason
          ? blockReason
          : (upd.autoSummary?.trim()
            || upd.reason?.trim()
            || upd.snapshot?.verified?.trim()
            || upd.snapshot?.completed?.[0]?.trim()
            || summaryText
            || "")
      ).slice(0, 300);
      if (candidateAutoSummary && (Object.keys(patch).length > 0 || upd.autoSummary?.trim() || Boolean(blockReason))) {
        patch.autoSummary = candidateAutoSummary;
        if (!changes.length) changes.push("autoSummary updated");
      }
      if (!Object.keys(patch).length) continue;

      let appliedFrom: TaskStatus | null = null;
      let appliedTo: TaskStatus | null = null;
      const effectiveReason = (blockReason ? candidateAutoSummary : (upd.reason || candidateAutoSummary || changes.join(", "))).slice(0, 300);

      if (!dryRun) {
        const latestBoard = await this.deps.boards.read(task.projectId).catch(() => null);
        const fresh = latestBoard?.items.find(i => i.id === task.id && !i.deletedAt);
        if (!fresh) continue;
        // Re-check locks on the latest revision so concurrent human edits always win.
        const freshLocked = lockedSetOf(fresh);
        for (const field of ["title", "poolId", "repoId", "workType", "status"] as const) {
          if (freshLocked.has(field)) delete patch[field];
        }
        if (!Object.keys(patch).length) continue;
        const nextStatus = patch.status as TaskStatus | undefined;
        if (nextStatus && nextStatus !== fresh.status) {
          appliedFrom = fresh.status;
          appliedTo = nextStatus;
          patch.lastAutoTransition = {
            from: fresh.status,
            to: nextStatus,
            at: nowIso,
            reason: effectiveReason,
          };
        }
        patch.lastActor = "reconciler";
        patch.reconcileCursor = reconcileCursor;
        const written = await this.deps.boards.write({
          projectId: fresh.projectId,
          requestId: `reconcile-upd-${randomUUID()}`,
          operation: {
            type: "update",
            id: fresh.id,
            expectedRevision: fresh.revision,
            fields: fieldsSchema.partial().parse(patch),
          },
        }).catch(() => null);
        if (!written) continue;
        if (appliedFrom && appliedTo) {
          runOutcome.taskTransitions.push({
            projectId: fresh.projectId,
            itemId: fresh.id,
            title: (patch.title as string | undefined) ?? fresh.title,
            from: appliedFrom,
            to: appliedTo,
            undoable: true,
          });
          if (this.deps.onTaskTransition) {
            try {
              this.deps.onTaskTransition({
                itemId: fresh.id,
                previousStatus: appliedFrom,
                nextStatus: appliedTo,
                ...(paseo ? { paseo } : {}),
              });
            } catch {
              /* Lifecycle hooks must never fail an already-committed reconciliation. */
            }
          }
        }
      }
      actions.push({
        entity: "task",
        id: task.id,
        title: (patch.title as string | undefined) ?? task.title,
        action: patch.status ? "transitioned" : "updated",
        ...(patch.status ? { from: appliedFrom ?? task.status, to: (appliedTo ?? patch.status) as string } : {}),
        reason: effectiveReason,
        applied: !dryRun,
      });
    }

    // 3. Apply guarded design lifecycle & decision convergence updates.
    const designById = new Map(probe.linkedDesigns.map(d => [d.designId, d]));
    for (const upd of plan.designUpdates) {
      const design = designById.get(upd.designId);
      if (!design || design.workflow.userLockedState) continue;
      // Only `"implementing" | "delivered"` transitions are permitted; `"approved"` requires human baseline approval.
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
      if (!stateWillChange && !decisionUpdates.length && !(upd.convergeRemainingOpen && targetState === "delivered")) continue;

      const prevState = design.workflow.state;
      const evidence: StateEvidence = {
        ...(turnId ? { turnId } : {}),
        ...(upd.evidenceQuote ? { quote: upd.evidenceQuote } : {}),
        ...(probe.git?.headCommit ? { commit: probe.git.headCommit } : {}),
        ...(probe.git ? { filesChanged: probe.git.changedFiles } : {}),
      };
      if (!dryRun) {
        const res = await canvasStore.reconcileDesignWorkflow(
          design.dir,
          design.slug,
          {
            ...(targetState ? { targetState } : {}),
            actor: "reconciler",
            reason: upd.reason,
            evidence,
            ...(targetState === "delivered" ? {
              delivery: {
                ...(probe.git?.headCommit ? { commit: probe.git.headCommit } : {}),
                ...(probe.git?.branch ? { branch: probe.git.branch } : {}),
                summary: upd.reason,
              },
            } : {}),
            decisionUpdates: decisionUpdates.map(du => ({
              decisionId: du.decisionId,
              status: du.status,
              ...(du.chosenOptionId !== undefined ? { chosenOptionId: du.chosenOptionId } : {}),
              resolutionNote: du.resolutionNote,
              ...(du.evidenceQuote ? { evidence: { ...evidence, quote: du.evidenceQuote } } : {}),
            })),
            convergeRemainingOpen: Boolean(upd.convergeRemainingOpen && targetState === "delivered"),
          },
          nowIso,
          design.key,
          this.env(),
        ).catch(() => null);
        if (!res?.changed) continue;
        if (stateWillChange && targetState) {
          runOutcome.designTransitions.push({
            workspaceId: `pn:key:${design.key}`,
            slug: design.slug,
            title: design.title,
            from: prevState,
            to: targetState,
            undoable: true,
          });
        }
      }
      actions.push({
        entity: "design",
        id: design.designId,
        title: design.title,
        action: stateWillChange ? "transitioned" : "converged",
        from: prevState,
        to: targetState ?? prevState,
        reason: upd.reason,
        applied: !dryRun,
      });
    }
  }

  private async readAgentMetadata(
    paseo: Paseo,
    agentId: string,
    cachedMetadata: Record<string, unknown> | null,
  ): Promise<Record<string, unknown> | null> {
    try {
      const handle = (paseo as unknown as {
        agents?: {
          ref?: (id: string) => {
            metadata?: Record<string, unknown> | null;
            current?: () => { metadata?: Record<string, unknown> | null } | null;
            refresh?: () => Promise<unknown> | unknown;
            get?: () => Promise<unknown> | unknown;
          };
          list?: (opts: unknown) => Promise<{ entries?: Array<{ agent?: { id?: string; metadata?: Record<string, unknown> | null } }> }>;
        };
      }).agents;
      const ref = typeof handle?.ref === "function" ? handle.ref(agentId) : null;
      const fromCurrent = ref?.current?.()?.metadata;
      if (fromCurrent && typeof fromCurrent === "object") return fromCurrent;
      if (ref?.metadata && typeof ref.metadata === "object") return ref.metadata;
      if (cachedMetadata) return cachedMetadata;
      const directRead = typeof ref?.refresh === "function"
        ? ref.refresh
        : typeof ref?.get === "function"
          ? ref.get
          : null;
      if (directRead) {
        const refreshed = await withTimeout(Promise.resolve(directRead.call(ref)), 1_500).catch(() => null);
        if (refreshed && typeof refreshed === "object") {
          const rec = refreshed as Record<string, unknown>;
          const candidate = (rec.agent && typeof rec.agent === "object" ? rec.agent : rec) as {
            metadata?: unknown;
          };
          if (candidate.metadata && typeof candidate.metadata === "object") {
            return candidate.metadata as Record<string, unknown>;
          }
        }
      }
      if (typeof handle?.list === "function") {
        const listed = await withTimeout(
          Promise.resolve(handle.list({ filter: { includeArchived: false }, page: { limit: 200 } })),
          3_000,
        ).catch(() => null);
        const found = listed?.entries?.find(entry => entry.agent?.id === agentId)?.agent?.metadata;
        if (found && typeof found === "object") return found;
      }
    } catch {
      /* ignore metadata probe failure */
    }
    return cachedMetadata;
  }

  private async appendTurnDigestIfNeeded(input: {
    paseo: Paseo;
    agentId: string;
    cachedMetadata: Record<string, unknown> | null;
    turnId: string;
    headCommit?: string;
    runOutcome: WorkspaceRunOutcome;
    nowIso: string;
  }): Promise<void> {
    try {
      if (this.lastDigestTurnByAgent.get(input.agentId) === input.turnId) return;
      const metadata = await this.readAgentMetadata(input.paseo, input.agentId, input.cachedMetadata);
      if (metadata?.[AGENT_META_KEYS.LAST_DIGEST_TURN] === input.turnId) {
        this.rememberDigestTurn(input.agentId, input.turnId);
        return;
      }

      const refFn = (input.paseo as unknown as { agents?: { ref?: (id: string) => unknown } }).agents?.ref;
      if (typeof refFn !== "function") return;
      const handle = refFn.call(
        (input.paseo as unknown as { agents: unknown }).agents,
        input.agentId,
      ) as {
        timeline?: { append?: (item: unknown) => Promise<unknown> };
        setMetadata?: (patch: Record<string, unknown>) => Promise<unknown>;
      } | null | undefined;
      if (typeof handle?.timeline?.append !== "function") return;

      const MAX_TURN_DIGEST_BYTES = 60_000;
      let summary = (
        input.runOutcome.newSummaryText
        || input.runOutcome.taskTransitions[0]?.title
        || input.runOutcome.designTransitions[0]?.title
        || "Turn reconciled"
      ).slice(0, 400);
      let taskTransitions = input.runOutcome.taskTransitions.slice(0, 20).map(item => ({
        ...item,
        title: item.title.slice(0, 200),
      }));
      let designTransitions = input.runOutcome.designTransitions.slice(0, 20).map(item => ({
        ...item,
        title: item.title.slice(0, 200),
      }));

      const buildData = () =>
        turnDigestTimelineSchema.parse({
          turnId: input.turnId,
          summary,
          ...(input.headCommit ? { headCommit: input.headCommit } : {}),
          taskTransitions,
          designTransitions,
          at: input.nowIso,
        });

      let data = buildData();
      while (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_TURN_DIGEST_BYTES) {
        if (taskTransitions.length > 0 || designTransitions.length > 0) {
          if (taskTransitions.length >= designTransitions.length && taskTransitions.length > 0) {
            taskTransitions = taskTransitions.slice(0, -1);
          } else {
            designTransitions = designTransitions.slice(0, -1);
          }
        } else if (summary.length > 16) {
          summary = summary.slice(0, Math.floor(summary.length / 2));
        } else {
          break;
        }
        data = buildData();
      }
      if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_TURN_DIGEST_BYTES) return;

      await handle.timeline.append({
        type: "plugin",
        id: `turn-digest:${input.turnId}`,
        kind: TURN_DIGEST_TIMELINE_KIND,
        version: 1,
        data,
      });
      this.rememberDigestTurn(input.agentId, input.turnId);
      if (typeof handle.setMetadata === "function") {
        await handle.setMetadata({ [AGENT_META_KEYS.LAST_DIGEST_TURN]: input.turnId }).catch(() => undefined);
      }
    } catch {
      /* Host without timeline.append / entityMetadata must never break reconciliation */
    }
  }

  private rememberDigestTurn(agentId: string, turnId: string): void {
    this.lastDigestTurnByAgent.delete(agentId);
    this.lastDigestTurnByAgent.set(agentId, turnId);
    if (this.lastDigestTurnByAgent.size > 256) {
      const oldest = this.lastDigestTurnByAgent.keys().next().value;
      if (oldest !== undefined) this.lastDigestTurnByAgent.delete(oldest);
    }
  }

  /** Cancels pending debounce timers and waits for in-flight runs during plugin unload. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.rerunQueued.clear();
    this.lastHeadByWorkspace.clear();
    this.lastDigestTurnByAgent.clear();
    await Promise.allSettled([...this.inFlight.values()]);
  }
}
