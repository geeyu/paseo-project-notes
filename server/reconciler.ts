import type { ReconcileActionItem, ReconcileReport } from "../shared/reconcile";
import type { TaskStatus } from "../shared/schema";
import { PlanApplier } from "./reconciler/applier";
import { DeterministicRules } from "./reconciler/deterministic";
import { EvidenceCollector } from "./reconciler/evidence";
import { LlmPlanner } from "./reconciler/planner";
import { type Paseo, type ReconcilerDeps, type WorkspaceRunOutcome } from "./reconciler/types";
import { VerificationGuard } from "./reconciler/verification";

export { PlanApplier } from "./reconciler/applier";
export {
  DeterministicRules, createDefaultStockReconcileRules, createDefaultWorkspaceReconcileRules,
  designDeliveryConvergenceRule, designImplementingSyncRule, designOpenDecisionConvergenceRule,
  runReconcilePipeline, taskDeliveredCompletionRule, workspaceActiveCodingTaskRule, workspaceApprovedDesignImplementingRule,
  type ReconcileAction, type ReconcileRule, type StockReconcileContext, type WorkspaceReconcileContext,
} from "./reconciler/deterministic";
export { EvidenceCollector, defaultProbeGit } from "./reconciler/evidence";
export { LlmPlanner, buildReconcilePrompt } from "./reconciler/planner";
export {
  DEFAULT_DEBOUNCE_MS, reconcilePlanSchema,
  type DeterministicVerificationFacts, type GitProbe, type ReconcilePlan,
  type ReconcilerDeps, type StateReconcilerDeps, type TurnExcerpt, type WorkspaceProbe,
} from "./reconciler/types";
export { VerificationGuard, probeGitVerificationSignals } from "./reconciler/verification";

interface WorkspaceReconcileInput {
  workspaceId: string;
  agentId?: string;
  turnId?: string | null;
  trigger?: string;
  paseo?: Paseo;
  dryRun?: boolean;
  allowAutoLlm?: boolean;
}

function workspaceReport(dryRun: boolean, ranAt: string, extra: Partial<Omit<ReconcileReport, "scope" | "dryRun" | "ranAt">> = {}): ReconcileReport {
  return { scope: "workspace", dryRun, checkedTasks: 0, checkedDesigns: 0, changedCount: 0, aiStatus: "skipped", actions: [], ranAt, ...extra };
}

/**
 * Reconciliation coordinator for `paseo-project-notes`.
 * Composes `EvidenceCollector`, `VerificationGuard`, `DeterministicRules`, `LlmPlanner`, and `PlanApplier`.
 */
export class StateReconciler {
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly pending = new Map<string, {
    input: WorkspaceReconcileInput;
    promise: Promise<ReconcileReport>;
    resolve: (report: ReconcileReport) => void;
    reject: (error: unknown) => void;
  }>();
  private stopped = false;
  private readonly evidence: EvidenceCollector;
  private readonly guard = new VerificationGuard();
  private readonly deterministic: DeterministicRules;
  private readonly planner: LlmPlanner;
  private readonly applier: PlanApplier;

  constructor(private readonly deps: ReconcilerDeps) {
    this.evidence = new EvidenceCollector(deps);
    this.deterministic = new DeterministicRules(deps, this.evidence, this.guard);
    this.planner = new LlmPlanner(deps);
    this.applier = new PlanApplier(deps, this.guard);
  }

  private nowIso(): string { return new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString(); }

  /** Serialized fire-and-forget workspace reconciliation trigger. */
  scheduleWorkspace(input: { workspaceId: string; agentId?: string; turnId?: string | null; trigger: string; paseo?: Paseo }): void {
    if (this.stopped || !input.workspaceId) return;
    void this.reconcileWorkspace({ ...input, dryRun: false }).catch(err =>
      console.error(`[project-notes] reconcile workspace ${input.workspaceId} failed:`, err),
    );
  }

  /** Immediately converges linked designs to `delivered` when a task completes. */
  async onTaskCompleted(taskId: string, options: { commit?: string; summary?: string } = {}): Promise<ReconcileActionItem[]> {
    return this.stopped ? [] : this.deterministic.reconcileOnTaskCompleted(taskId, options, this.nowIso());
  }

  /** Reverts the last automatic status transition on a task, locks `status`, runs lifecycle, and syncs stats. */
  async undoTaskTransition(input: { projectId: string; itemId: string; paseo?: Paseo }): Promise<{ ok: true; restoredStatus: TaskStatus }> {
    return this.applier.undoTaskTransition(input);
  }

  private mergePendingInput(prev: WorkspaceReconcileInput, next: WorkspaceReconcileInput): WorkspaceReconcileInput {
    const isManual = prev.trigger === "manual" || next.trigger === "manual";
    const mergedAllowAutoLlm =
      prev.allowAutoLlm !== undefined || next.allowAutoLlm !== undefined
        ? Boolean(prev.allowAutoLlm || next.allowAutoLlm)
        : undefined;
    const merged: WorkspaceReconcileInput = {
      ...prev,
      ...next,
      workspaceId: next.workspaceId,
      ...(next.agentId !== undefined ? { agentId: next.agentId } : prev.agentId !== undefined ? { agentId: prev.agentId } : {}),
      ...(next.turnId !== undefined ? { turnId: next.turnId } : prev.turnId !== undefined ? { turnId: prev.turnId } : {}),
      ...(next.paseo !== undefined ? { paseo: next.paseo } : prev.paseo !== undefined ? { paseo: prev.paseo } : {}),
      ...(isManual ? { trigger: "manual" } : next.trigger !== undefined ? { trigger: next.trigger } : prev.trigger !== undefined ? { trigger: prev.trigger } : {}),
      dryRun: false,
    };
    if (mergedAllowAutoLlm !== undefined) {
      merged.allowAutoLlm = mergedAllowAutoLlm;
    } else {
      delete merged.allowAutoLlm;
    }
    return merged;
  }

  /** Reconciles one active Space against real git diff, conversation turns, and linked Tasks/Designs. */
  async reconcileWorkspace(input: WorkspaceReconcileInput): Promise<ReconcileReport> {
    if (this.stopped) return workspaceReport(Boolean(input.dryRun), this.nowIso(), { skippedReason: "stopped" });
    if (input.dryRun) return this.executeWorkspaceReconcile(input);

    const key = input.workspaceId;
    if (this.inFlight.has(key)) {
      const existing = this.pending.get(key);
      if (existing) {
        existing.input = this.mergePendingInput(existing.input, input);
        return existing.promise;
      }
      let resolve!: (report: ReconcileReport) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<ReconcileReport>((res, rej) => { resolve = res; reject = rej; });
      this.pending.set(key, { input: { ...input, dryRun: false }, promise, resolve, reject });
      return promise;
    }

    let resolveFirst!: (report: ReconcileReport) => void;
    let rejectFirst!: (error: unknown) => void;
    const firstPromise = new Promise<ReconcileReport>((res, rej) => { resolveFirst = res; rejectFirst = rej; });

    let loop!: Promise<void>;
    loop = (async () => {
      let current: {
        input: WorkspaceReconcileInput;
        resolve: (report: ReconcileReport) => void;
        reject: (error: unknown) => void;
      } | undefined = {
        input: { ...input, dryRun: false },
        resolve: resolveFirst,
        reject: rejectFirst,
      };
      try {
        while (current) {
          try {
            const report = this.stopped
              ? workspaceReport(false, this.nowIso(), { skippedReason: "stopped" })
              : await this.executeWorkspaceReconcile(current.input);
            current.resolve(report);
          } catch (error) {
            current.reject(error);
          }
          const next = this.pending.get(key);
          if (next) {
            this.pending.delete(key);
            current = next;
          } else {
            current = undefined;
          }
        }
      } finally {
        if (this.inFlight.get(key) === loop) this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, loop);
    return firstPromise;
  }

  private async executeWorkspaceReconcile(input: WorkspaceReconcileInput): Promise<ReconcileReport> {
    const nowIso = this.nowIso(), dryRun = Boolean(input.dryRun), isManual = input.trigger === "manual";
    const allowAutoLlm = Boolean(input.allowAutoLlm ?? this.deps.allowAutoLlm ?? false);
    const probe = await this.evidence.probeWorkspace(input.workspaceId, input.agentId, input.paseo, { dryRun, skipIfBotSession: !isManual });
    const counts = { checkedTasks: probe.linkedTasks.length, checkedDesigns: probe.linkedDesigns.length };

    if (!isManual && this.guard.isBotOrOrchestratorSession(probe)) {
      return workspaceReport(dryRun, nowIso, { ...counts, skippedReason: "orchestrator_or_bot_session" });
    }
    const gate = this.deterministic.evaluateSignalGate(probe, isManual, input.trigger, allowAutoLlm);
    if (!gate.shouldProceed) return workspaceReport(dryRun, nowIso, { ...counts, skippedReason: "no_engineering_signal" });

    const actions: ReconcileActionItem[] = [];
    const pools = (await this.deps.taxonomy.read().catch(() => null))?.pools ?? [];
    const turnId = input.turnId?.trim() || undefined;
    const runOutcome: WorkspaceRunOutcome = { taskTransitions: [], designTransitions: [], newSummaryText: null };
    await this.deterministic.applyWorkspaceRules(probe, dryRun, nowIso, turnId, actions, runOutcome, input.paseo);

    let aiStatus: ReconcileReport["aiStatus"] = "skipped", aiError: string | undefined;
    if (gate.needSemantic && (isManual || allowAutoLlm)) {
      const semantic = await this.planner.plan(probe, pools, input.paseo, isManual);
      aiStatus = semantic.status;
      if (semantic.status === "applied") {
        await this.applier.applyPlan(probe, semantic.plan, pools, dryRun, nowIso, turnId, actions, runOutcome, isManual, input.paseo);
      } else if ("error" in semantic && semantic.error) {
        aiError = semantic.error;
      }
    }

    const hasApplied = actions.some(a => a.applied);
    if (!dryRun && input.paseo && (hasApplied || ((isManual || allowAutoLlm) && runOutcome.newSummaryText))) {
      await this.applier.syncWorkspaceAfterRun({ paseo: input.paseo, workspaceId: input.workspaceId, runOutcome, headCommit: probe.git?.headCommit ?? undefined, turnId, nowIso });
    }
    if (!dryRun && hasApplied) this.deps.stateBus?.emit([input.workspaceId, "*"], "reconciled");
    return workspaceReport(dryRun, nowIso, {
      ...counts, changedCount: actions.filter(a => a.action !== "skipped").length, aiStatus, ...(aiError ? { error: aiError } : {}), actions,
    });
  }

  /** Stock-wide deterministic reconciliation across every active Design and Task. */
  async reconcileAll(options: { dryRun?: boolean; paseo?: Paseo } = {}): Promise<ReconcileReport> {
    return this.deterministic.reconcileAllStock(options, this.nowIso());
  }

  /** Drains in-flight runs during plugin unload. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.evidence.clear();
    await Promise.allSettled([...this.inFlight.values()]);
  }
}
