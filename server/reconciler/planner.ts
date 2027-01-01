import { mkdir } from "node:fs/promises";
import path from "node:path";
import { t } from "../../shared/text";
import { cleanupBackgroundAgent, type AnalyzeAgentHandle, type AnalyzeAgentRequest } from "../agent-cleanup";
import { pluginDataRoot } from "../store";
import { withTimeout } from "../timeout";
import {
  AUTO_LLM_TIMEOUT_MS, MANUAL_LLM_TIMEOUT_MS, MAX_TRANSCRIPT_CHARS, RECONCILE_OUTPUT_SCHEMA,
  clipError, reconcilePlanSchema,
  type Paseo, type PoolSummary, type ReconcilerDeps, type ReconcilerPaseoRuntime, type SemanticPlanResult, type WorkspaceProbe,
} from "./types";

export function parseJsonResponse(text: string): unknown {
  const candidate = (text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? text).trim();
  const start = candidate.indexOf("{"), end = candidate.lastIndexOf("}");
  return JSON.parse(start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate);
}

const MAX_PROMPT_POOLS = 40;
const MAX_PROMPT_TASKS = 20;
const MAX_PROMPT_DESIGNS = 10;

export function buildReconcilePrompt(probe: WorkspaceProbe, pools: ReadonlyArray<PoolSummary>, isManual = false): string {
  const poolItems = pools
    .slice(0, MAX_PROMPT_POOLS)
    .map(p => `- id=${p.id} name="${p.name}" repos=[${p.repoIds.join(",")}]`);
  if (pools.length > MAX_PROMPT_POOLS) {
    poolItems.push(`- (+${pools.length - MAX_PROMPT_POOLS} more)`);
  }
  const poolLines = poolItems.join("\n") || "(none)";

  const taskItems = probe.linkedTasks
    .slice(0, MAX_PROMPT_TASKS)
    .map(task =>
      `- taskId=${task.id} parentId=${task.parentId ?? "null"} status=${task.status} workType=${task.workType ?? "requirement"} poolId=${task.poolId ?? "null"} origin=${task.origin ?? "user"} locked=[${(task.lockedFields ?? []).join(",")}] title="${task.title}"`,
    );
  if (probe.linkedTasks.length > MAX_PROMPT_TASKS) {
    taskItems.push(`- (+${probe.linkedTasks.length - MAX_PROMPT_TASKS} more)`);
  }
  const taskLines = taskItems.join("\n") || "(no linked tasks)";

  const designItems = probe.linkedDesigns
    .slice(0, MAX_PROMPT_DESIGNS)
    .map(design => {
      const open = design.workflow.decisions.filter(d => d.status === "open");
      const openStr = open.map(d => `    * decisionId=${d.id} title="${d.title}" options=[${d.options.map(o => `${o.id}:${o.label}${o.recommended ? "(recommended)" : ""}`).join(" / ")}]`).join("\n");
      return `- designId=${design.designId} state=${design.workflow.state} userLockedState=${Boolean(design.workflow.userLockedState)} title="${design.title}" openDecisions=${open.length}${openStr ? `\n${openStr}` : ""}`;
    });
  if (probe.linkedDesigns.length > MAX_PROMPT_DESIGNS) {
    designItems.push(`- (+${probe.linkedDesigns.length - MAX_PROMPT_DESIGNS} more)`);
  }
  const designLines = designItems.join("\n") || "(no linked designs)";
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
        ...(facts.addedTestSkips.length > 0 ? [`addedTestSkips=[${facts.addedTestSkips.map(s => `${s.file}: ${s.line}`).join(" | ")}]`] : []),
      ].join("\n")
    : "(none)";
  const transcript = probe.excerpts.map(ex => `[${ex.role}]: ${ex.text}`).join("\n\n").slice(-MAX_TRANSCRIPT_CHARS);
  const taskRegRule = isManual
    ? "   - When NO active linked task exists in this Space AND there is concrete substantive engineering/design work (never for trivial greetings or simple Q&A), set `shouldRegisterTask=true` and provide `taskCreate` (with `parentId: null`).\n   - When active linked tasks ALREADY exist, if the conversation has clearly pivoted to a new distinct subtopic/deliverable under an existing task, set `shouldRegisterTask=true` and provide `taskCreate` WITH `parentId` set to that parent task's `taskId` (creating a focused subtask without overwriting or polluting the parent task)."
    : "   - Automatic background turn: creating new task cards is FORBIDDEN. Always set `shouldRegisterTask=false` and omit `taskCreate`.";

  return [
    "You are Paseo's background project StateReconciler. Emit strict structured JSON grounded only in objective evidence; never guess or fabricate. Write human-facing titles/summaries/reasons in the same language as the user's conversation.",
    "\nStrict Rules:",
    "1. WORKNODE TASK RECONCILIATION:",
    "   - If linked tasks already exist in this Space and work continues within the same scope, keep `shouldRegisterTask=false` and update the matching task(s) in `taskUpdates` (`autoSummary`, pointer-only `snapshot`, and `status` when clearly progressed or completed).",
    taskRegRule,
    "   - Always emit a concise 1-line `summaryText` (<=300 chars) capturing real progress.",
    "2. RESPECT HUMAN LOCKS: Never include any field listed in a task's `locked=[...]` inside `taskUpdates`. Never include any design with `userLockedState=true` inside `designUpdates`.",
    "3. CONVERGE DESIGNS & DECISIONS:",
    "   - `approved` can ONLY be triggered by the human through baseline approval (`approveDesign`), and `delivered` is NEVER set automatically by the reconciler; the background planner MUST NEVER emit `targetState: \"approved\"` or `\"delivered\"` and may ONLY set `targetState` to `\"implementing\"` (or omit/null it).",
    "   - If the user clearly resolved an option or instructed implementation in the transcript, mark matching open decisions as `resolved` (with `evidenceQuote` quoting the user) and advance the design to `implementing` (never `approved` or `delivered`).",
    "   - Never automatically converge remaining open decisions without explicit user evidence in the transcript.",
    "4. COMPACT HANDOVER SNAPSHOT & 1-LINE SUMMARY: When a bound task makes real progress, emit a concise 1-line `autoSummary` (<=300 chars) and lightweight `snapshot` (<=20 lines; commits belong in `headCommit`, designs belong on entity links — NEVER fill `snapshot.authorityRefs`).",
    "5. ACCURATE POOL ROUTING: Choose `poolId` strictly from the available pools list below (omit `poolId` when unsure).",
    "6. OBJECTIVE CODE VERIFICATION GUARD: Never mark a code-change task `done` if Deterministic Verification Evidence reports no new commit/git diff AND recent tool execution failed, or if unexplained test deletions / added `.skip`/`t.Skip` were detected.",
    `\n## Workspace\nworkspaceId=${probe.workspaceId} cwd=${probe.cwd ?? "-"} repoId=${probe.repoId ?? "-"}\nGit: ${gitStr}`,
    `\n## Deterministic Verification Evidence\n${verificationStr}`,
    `\n## Available Pools\n${poolLines}`,
    `\n## Linked Tasks\n${taskLines}`,
    `\n## Linked Designs\n${designLines}`,
    `\n## Recent Excerpts\n${transcript || "(none)"}`,
  ].join("\n");
}

export class LlmPlanner {
  constructor(private readonly deps: ReconcilerDeps) {}

  async plan(probe: WorkspaceProbe, pools: ReadonlyArray<PoolSummary>, paseo: Paseo | undefined, isManual = false): Promise<SemanticPlanResult> {
    if (this.deps.planWithLlm) {
      try { const plan = await this.deps.planWithLlm(probe, pools, paseo); return plan ? { status: "applied", plan } : { status: "skipped" }; }
      catch (error) { return { status: "failed", error: clipError(error) }; }
    }
    if (!paseo || !this.deps.resolveAgent) return { status: "unavailable", error: t("serverLaunch.ompUnavailable") };
    if (probe.excerpts.length === 0 && !(probe.git && (probe.git.changedFiles > 0 || (probe.git.recentCommits?.length ?? 0) > 0))) {
      return { status: "skipped" };
    }
    const agent = await this.deps.resolveAgent(paseo).catch(() => undefined);
    if (!agent) return { status: "unavailable", error: t("serverLaunch.ompUnavailable") };

    const timeoutMs = isManual ? MANUAL_LLM_TIMEOUT_MS : AUTO_LLM_TIMEOUT_MS;
    const cwd = path.join(pluginDataRoot(this.deps.env ?? process.env), "reconcile");
    await mkdir(cwd, { recursive: true }).catch(() => undefined);
    const req: AnalyzeAgentRequest = {
      cwd, background: true, autoArchive: true,
      config: {
        provider: `${agent.provider}/${agent.model}`,
        ...(agent.modeId ? { modeId: agent.modeId } : {}),
        ...(agent.thinkingOptionId ? { thinkingOptionId: agent.thinkingOptionId } : {}),
        toolPolicy: { preapproved: [], unmatched: "deny" },
      },
      outputSchema: RECONCILE_OUTPUT_SCHEMA,
      prompt: buildReconcilePrompt(probe, pools, isManual),
    };
    const cleanup = (h: AnalyzeAgentHandle | null) => h ? withTimeout(cleanupBackgroundAgent(h), 1_000).catch(() => undefined) : Promise.resolve();
    let handle: AnalyzeAgentHandle | null = null, createTimedOut = false;
    try {
      const create = this.deps.createBackgroundAgent ?? ((p, r) => (p as unknown as ReconcilerPaseoRuntime).agents?.create?.(r) ?? Promise.resolve(null));
      const createPromise = create(paseo, req);
      void createPromise.then(late => { if (createTimedOut && late) void cleanupBackgroundAgent(late); }).catch(() => undefined);
      try { handle = await withTimeout(createPromise, timeoutMs, t("analyze.timeout")); }
      catch (err) { createTimedOut = true; throw err; }
      if (!handle) return { status: "unavailable", error: t("serverLaunch.ompUnavailable") };
      const outcome = await handle.waitForFinish(timeoutMs);
      if (outcome.status === "timeout") { await cleanup(handle); return { status: "failed", error: t("analyze.timeout") }; }
      if (outcome.status === "error" || outcome.status === "permission") {
        await cleanup(handle);
        return { status: "failed", error: clipError(outcome.error || t("analyze.failed")) };
      }
      if (!outcome.lastMessage) return { status: "failed", error: t("analyze.empty") };
      return { status: "applied", plan: reconcilePlanSchema.parse(parseJsonResponse(outcome.lastMessage)) };
    } catch (error) {
      await cleanup(handle);
      return { status: "failed", error: clipError(error) };
    }
  }
}
