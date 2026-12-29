import type { ReconcileActionItem, ReconcileReport } from "../shared/reconcile";
import type { TaskStatus } from "../shared/schema";
import { PlanApplier, TurnDigestEmitter } from "./reconciler/applier";
import {
  DeterministicRules,
  createDefaultStockReconcileRules,
  createDefaultWorkspaceReconcileRules,
  designDeliveryConvergenceRule,
  designImplementingSyncRule,
  designOpenDecisionConvergenceRule,
  runReconcilePipeline,
  taskDeliveredCompletionRule,
  workspaceActiveCodingTaskRule,
  workspaceApprovedDesignImplementingRule,
  type ReconcileAction,
  type ReconcileRule,
  type StockReconcileContext,
  type WorkspaceReconcileContext,
} from "./reconciler/deterministic";
import { EvidenceCollector, defaultProbeGit } from "./reconciler/evidence";
import { LlmPlanner, buildReconcilePrompt } from "./reconciler/planner";
import {
  DEFAULT_DEBOUNCE_MS,
  clipError,
  reconcilePlanSchema,
  type DeterministicVerificationFacts,
  type GitProbe,
  type Paseo,
  type ReconcilePlan,
  type ReconcilerDeps,
  type StateReconcilerDeps,
  type TurnExcerpt,
  type WorkspaceProbe,
  type WorkspaceRunOutcome,
} from "./reconciler/types";
import { VerificationGuard, probeGitVerificationSignals } from "./reconciler/verification";

export {
  DEFAULT_DEBOUNCE_MS,
  DeterministicRules,
  EvidenceCollector,
  LlmPlanner,
  PlanApplier,
  TurnDigestEmitter,
  VerificationGuard,
  buildReconcilePrompt,
  createDefaultStockReconcileRules,
  createDefaultWorkspaceReconcileRules,
  defaultProbeGit,
  designDeliveryConvergenceRule,
  designImplementingSyncRule,
  designOpenDecisionConvergenceRule,
  probeGitVerificationSignals,
  reconcilePlanSchema,
  runReconcilePipeline,
  taskDeliveredCompletionRule,
  workspaceActiveCodingTaskRule,
  workspaceApprovedDesignImplementingRule,
};
export type {
  DeterministicVerificationFacts,
  GitProbe,
  ReconcileAction,
  ReconcilePlan,
  ReconcileRule,
  ReconcilerDeps,
  StateReconcilerDeps,
  StockReconcileContext,
  TurnExcerpt,
  WorkspaceProbe,
  WorkspaceReconcileContext,
};

/**
 * Event-driven background reconciliation coordinator for `paseo-project-notes`.
 * Composes `EvidenceCollector`, `VerificationGuard`, `DeterministicRules`, `LlmPlanner`,
 * `PlanApplier`, and `TurnDigestEmitter` with debounced single-flight per-workspace scheduling.
 */
export class StateReconciler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Map<string, Promise<ReconcileReport>>();
  private readonly rerunQueued = new Map<string, { workspaceId: string; agentId?: string; turnId?: string | null; trigger: string; paseo?: Paseo }>();
  private stopped = false;

  private readonly evidence: EvidenceCollector;
  private readonly guard: VerificationGuard;
  private readonly deterministic: DeterministicRules;
  private readonly planner: LlmPlanner;
  private readonly applier: PlanApplier;
  private readonly digestEmitter: TurnDigestEmitter;

  constructor(private readonly deps: ReconcilerDeps) {
    this.evidence = new EvidenceCollector(deps);
    this.guard = new VerificationGuard();
    this.deterministic = new DeterministicRules(deps, this.evidence, this.guard);
    this.planner = new LlmPlanner(deps);
    this.applier = new PlanApplier(deps, this.guard);
    this.digestEmitter = new TurnDigestEmitter(deps.hostGateway);
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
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

  /** Called immediately when a task transitions to `done` so linked designs converge to `delivered` without waiting for a turn. */
  async onTaskCompleted(taskId: string, options: { commit?: string; summary?: string } = {}): Promise<ReconcileActionItem[]> {
    if (this.stopped) return [];
    const nowIso = new Date(this.now()).toISOString();
    return this.deterministic.reconcileOnTaskCompleted(taskId, options, nowIso);
  }

  /** Reverts the last automatic status transition on a task, clears it, locks `status`, runs lifecycle, and syncs stats. */
  async undoTaskTransition(input: {
    projectId: string;
    itemId: string;
    paseo?: Paseo;
  }): Promise<{ ok: true; restoredStatus: TaskStatus }> {
    return this.applier.undoTaskTransition(input);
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
    const probe = await this.evidence.probeWorkspace(input.workspaceId, input.agentId, input.paseo, {
      dryRun,
      skipIfBotSession: !isManual,
    });

    // P0-4 / P1-2: Never run background reconciliation on Bot control sessions, bot workspaces, or IM subagents.
    if (!isManual && this.guard.isBotOrOrchestratorSession(probe)) {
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

    // Stage 1: zero-cost signal gate.
    const gate = this.deterministic.evaluateSignalGate(probe, isManual, input.trigger);
    if (!gate.shouldProceed) {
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

    // Stage 2A: deterministic high-confidence rules.
    await this.deterministic.applyWorkspaceRules(probe, dryRun, nowIso, turnId, actions, runOutcome, input.paseo);

    // Stage 2B: background LLM semantic planner + guarded applier.
    let aiStatus: ReconcileReport["aiStatus"] = "skipped";
    let aiError: string | undefined;
    if (gate.needSemantic) {
      const semantic = await this.planner.plan(probe, pools, input.paseo, isManual);
      aiStatus = semantic.status;
      if (semantic.status === "applied") {
        await this.applier.applyPlan(probe, semantic.plan, pools, dryRun, nowIso, turnId, actions, runOutcome, isManual, input.paseo);
      } else if ("error" in semantic && semantic.error) {
        aiError = semantic.error;
      }
    }

    const hasAppliedChanges = actions.some(a => a.applied);
    if (!dryRun && input.paseo && (hasAppliedChanges || runOutcome.newSummaryText)) {
      await this.applier.syncWorkspaceAfterRun({
        paseo: input.paseo,
        workspaceId: input.workspaceId,
        runOutcome,
        headCommit: probe.git?.headCommit ?? undefined,
        turnId,
        nowIso,
      });
    }

    const effectiveAgentId = input.agentId ?? probe.agentId;
    const hasSubstantiveDigest =
      runOutcome.taskTransitions.length > 0
      || runOutcome.designTransitions.length > 0
      || Boolean(runOutcome.newSummaryText);
    if (!dryRun && input.trigger !== "workspace.archive.after" && effectiveAgentId && turnId && input.paseo && hasSubstantiveDigest) {
      await this.digestEmitter.emitIfNeeded({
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
    return this.deterministic.reconcileAllStock(options, nowIso);
  }

  /** Cancels pending debounce timers and waits for in-flight runs during plugin unload. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.rerunQueued.clear();
    this.evidence.clear();
    this.digestEmitter.clear();
    await Promise.allSettled([...this.inFlight.values()]);
  }
}
