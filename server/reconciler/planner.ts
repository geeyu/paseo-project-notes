import { mkdir } from "node:fs/promises";
import path from "node:path";
import { t } from "../../shared/text";
import { cleanupBackgroundAgent, type AnalyzeAgentHandle, type AnalyzeAgentRequest } from "../agent-cleanup";
import { pluginDataRoot } from "../store";
import { withTimeout } from "../timeout";
import {
  AUTO_LLM_TIMEOUT_MS,
  MANUAL_LLM_TIMEOUT_MS,
  MAX_TRANSCRIPT_CHARS,
  RECONCILE_OUTPUT_SCHEMA,
  clipError,
  reconcilePlanSchema,
  type Paseo,
  type PoolSummary,
  type ReconcilerDeps,
  type ReconcilerPaseoRuntime,
  type SemanticPlanResult,
  type WorkspaceProbe,
} from "./types";

export function parseJsonResponse(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  const slice = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate;
  return JSON.parse(slice);
}

export function buildReconcilePrompt(
  probe: WorkspaceProbe,
  pools: ReadonlyArray<PoolSummary>,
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
    "4. COMPACT HANDOVER SNAPSHOT & 1-LINE SUMMARY: When a bound task makes real progress, emit a concise 1-line `autoSummary` (<=300 chars) and pointer-only `snapshot` (<=20 lines). `snapshot.authorityRefs` is strictly for human-readable PRD/spec docs (`.md`, `spec/*.yaml`, `.proto`), external URLs (`https://`), or `viking://` URIs — NEVER include modified source code files (`.ts`/`.tsx`/`.go`/`.py`), build configs, or git commit strings (commits belong in `headCommit`, designs belong on entity links).",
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

/**
 * Stage 2B LLM semantic planner: builds the evidence-grounded prompt, invokes a tool-denied
 * sandboxed background agent with strict JSON Schema output, and degrades gracefully on timeouts/errors.
 */
export class LlmPlanner {
  constructor(private readonly deps: ReconcilerDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  async plan(
    probe: WorkspaceProbe,
    pools: ReadonlyArray<PoolSummary>,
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
    let handle: AnalyzeAgentHandle | null = null;
    let createTimedOut = false;
    try {
      const create = this.deps.createBackgroundAgent ?? ((p, r) => {
        const runtime = p as unknown as ReconcilerPaseoRuntime;
        return runtime.agents?.create ? runtime.agents.create(r) : Promise.resolve(null);
      });
      const createPromise = create(paseo, req);
      void createPromise.then(lateHandle => {
        if (createTimedOut && lateHandle) void cleanupBackgroundAgent(lateHandle);
      }).catch(() => undefined);

      try {
        handle = await withTimeout(createPromise, timeoutMs, t("analyze.timeout"));
      } catch (error) {
        createTimedOut = true;
        throw error;
      }
      if (!handle) {
        return { status: "unavailable", error: t("serverLaunch.ompUnavailable") };
      }
      const outcome = await handle.waitForFinish(timeoutMs);
      if (outcome.status === "timeout") {
        await withTimeout(cleanupBackgroundAgent(handle), 1_000).catch(() => undefined);
        return { status: "failed", error: t("analyze.timeout") };
      }
      if (outcome.status === "error" || outcome.status === "permission") {
        if (outcome.status === "permission") {
          await withTimeout(cleanupBackgroundAgent(handle), 1_000).catch(() => undefined);
        }
        return { status: "failed", error: clipError(outcome.error || t("analyze.failed")) };
      }
      if (!outcome.lastMessage) {
        return { status: "failed", error: t("analyze.empty") };
      }
      const plan = reconcilePlanSchema.parse(parseJsonResponse(outcome.lastMessage));
      return { status: "applied", plan };
    } catch (error) {
      if (handle) {
        await withTimeout(cleanupBackgroundAgent(handle), 1_000).catch(() => undefined);
      }
      return { status: "failed", error: clipError(error) };
    }
  }
}
