import { randomUUID } from "node:crypto";
import path from "node:path";
import pLimit from "p-limit";
import type { StateEvidence } from "../../shared/canvas/design";
import { designRef, parseDesignRef } from "../../shared/links";
import type { ReconcileActionItem, ReconcileReport } from "../../shared/reconcile";
import type { BoardItem, TaskStatus } from "../../shared/schema";
import { t } from "../../shared/text";
import * as canvasStore from "../canvas/store";
import {
  designLibraryRoot,
  listDesigns,
  readDesignMeta,
  readDesignState,
  type DesignLibraryEntry,
  type DesignMeta,
  type DesignStateSnapshot,
} from "../design-library";
import type { LinkSnapshotIndex } from "../links";
import {
  TASK_TRANSITION_TABLE,
  transitionTaskState,
  type TaskLifecycleEvent,
} from "../statechart";
import type { EvidenceCollector } from "./evidence";
import {
  EXPLICIT_SIGNAL_RE,
  lockedSetOf,
  mergeSnapshot,
  type Paseo,
  type ReconcilerDeps,
  type WorkspaceProbe,
  type WorkspaceRunOutcome,
} from "./types";
import type { VerificationGuard } from "./verification";

export type ReconcileAction = ReconcileActionItem;

/** Composable deterministic reconciliation pipeline stage. */
export interface ReconcileRule<TCtx = StockReconcileContext> {
  readonly id: string;
  apply(ctx: TCtx): Promise<ReconcileAction[]> | ReconcileAction[];
}

export interface WorkspaceReconcileContext {
  readonly probe: WorkspaceProbe;
  readonly dryRun: boolean;
  readonly nowIso: string;
  readonly turnId?: string;
  readonly paseo?: Paseo;
  readonly hasWork: boolean;
  readonly runOutcome: WorkspaceRunOutcome;
  readonly deps: ReconcilerDeps;
  readonly env: Record<string, string | undefined>;
}

export interface CachedDesignState {
  state: DesignStateSnapshot | null;
  proof: { passed: boolean; summary?: string };
}

export interface StockReconcileContext {
  readonly dryRun: boolean;
  readonly nowIso: string;
  readonly paseo?: Paseo;
  readonly root: string;
  readonly env: Record<string, string | undefined>;
  readonly deps: ReconcilerDeps;
  readonly guard: VerificationGuard;
  readonly allTasks: readonly BoardItem[];
  readonly taskById: ReadonlyMap<string, BoardItem>;
  readonly activeDesigns: readonly DesignLibraryEntry[];
  readonly meta: Readonly<Record<string, DesignMeta>>;
  readonly linkIndex: LinkSnapshotIndex;
  readonly designStateCache: Map<string, CachedDesignState>;
  readonly touchedWorkspaces: Set<string>;
  /** Design refs handled by `DesignDeliveryConvergenceRule` so later design rules skip them cleanly. */
  readonly deliveredDesignRefs: Set<string>;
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

function toReconcilerTaskEvent(target: TaskStatus): TaskLifecycleEvent {
  switch (target) {
    case "doing":
      return { type: "START_WORK", actor: "reconciler" };
    case "done":
      return { type: "COMPLETE", actor: "reconciler" };
    case "todo":
      return { type: "REOPEN", target: "todo", actor: "reconciler" };
    case "inbox":
      return { type: "MOVE_INBOX", actor: "reconciler" };
  }
}

function resolveLinkedTasksForDesign(ctx: StockReconcileContext, entry: DesignLibraryEntry, ref: string): BoardItem[] {
  const linkedTaskIds = new Set<string>((ctx.linkIndex.tasksByDesign.get(ref) ?? []).map(link => link.taskId));
  const metaNoteId = ctx.meta[ref]?.noteId ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
  if (metaNoteId && ctx.taskById.has(metaNoteId)) linkedTaskIds.add(metaNoteId);
  return [...linkedTaskIds]
    .map(id => ctx.taskById.get(id))
    .filter((task): task is BoardItem => Boolean(task));
}

/** Executes a sequence of `ReconcileRule` stages in order and aggregates all emitted actions. */
export async function runReconcilePipeline<TCtx>(
  rules: readonly ReconcileRule<TCtx>[],
  ctx: TCtx,
): Promise<ReconcileAction[]> {
  const actions: ReconcileAction[] = [];
  for (const rule of rules) {
    const produced = await rule.apply(ctx);
    if (produced.length > 0) actions.push(...produced);
  }
  return actions;
}

/**
 * Picks at most one `todo` task to advance deterministically to `doing`:
 * - When a Space has a single active (non-done) linked task and it is `todo`, pick it.
 * - When multiple active tasks are bound, advance ONLY if a single `todo` task uniquely matches objective git/turn evidence.
 */
export function pickTargetedTodoTask(probe: WorkspaceProbe): BoardItem | null {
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

// ---------------------------------------------------------------------------
// Workspace Stage 2A Rules
// ---------------------------------------------------------------------------

/** Stage 2A Rule 1: Active coding advances a single targeted `todo` task to `doing` through `TASK_TRANSITION_TABLE`. */
export const workspaceActiveCodingTaskRule: ReconcileRule<WorkspaceReconcileContext> = {
  id: "workspace-active-coding-task",
  async apply(ctx): Promise<ReconcileAction[]> {
    if (!ctx.hasWork) return [];
    const targetTask = pickTargetedTodoTask(ctx.probe);
    if (!targetTask) return [];

    const transition = transitionTaskState(
      targetTask.status,
      toReconcilerTaskEvent("doing"),
      { lockedFields: targetTask.lockedFields },
    );
    if (!transition.allowed || !transition.changed || !TASK_TRANSITION_TABLE[transition.from].START_WORK) {
      return [];
    }

    const changedFiles = ctx.probe.git?.changedFiles ?? 0;
    const reason = ctx.probe.commitChanged
      ? t("reconciler.workspaceChangesWithCommitToDoing", { count: changedFiles })
      : t("reconciler.workspaceChangesToDoing", { count: changedFiles });
    const autoSummary = reason.slice(0, 300);
    const snapshot = mergeSnapshot(
      targetTask.snapshot,
      undefined,
      ctx.probe.git,
      ctx.probe.linkedDesigns.map(d => d.designId),
      ctx.nowIso,
    );
    const reconcileCursor = {
      ...(ctx.turnId ? { turnId: ctx.turnId } : {}),
      ...(ctx.probe.git?.headCommit ? { headCommit: ctx.probe.git.headCommit } : {}),
      at: ctx.nowIso,
    };

    let persisted = ctx.dryRun;
    if (!ctx.dryRun) {
      const written = await ctx.deps.boards.write({
        projectId: targetTask.projectId,
        requestId: `reconcile-doing-${randomUUID()}`,
        operation: {
          type: "update",
          id: targetTask.id,
          expectedRevision: targetTask.revision,
          fields: {
            status: transition.to,
            lastActor: "reconciler",
            autoSummary,
            lastAutoTransition: {
              from: transition.from,
              to: transition.to,
              at: ctx.nowIso,
              reason: reason.slice(0, 300),
            },
            reconcileCursor,
            ...(snapshot ? { snapshot } : {}),
          },
        },
      }).catch(() => null);
      if (written) {
        persisted = true;
        targetTask.status = transition.to;
        targetTask.revision += 1;
        targetTask.autoSummary = autoSummary;
        targetTask.lastActor = "reconciler";
        if (ctx.deps.onTaskTransition) {
          try {
            ctx.deps.onTaskTransition({
              itemId: targetTask.id,
              previousStatus: transition.from,
              nextStatus: transition.to,
              ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
            });
          } catch {
            /* Lifecycle hooks must never fail an already-committed reconciliation. */
          }
        }
      }
    }

    if (!persisted) return [];
    if (!ctx.dryRun) {
      ctx.runOutcome.taskTransitions.push({
        projectId: targetTask.projectId,
        itemId: targetTask.id,
        title: targetTask.title,
        from: transition.from,
        to: transition.to,
        undoable: true,
      });
      ctx.runOutcome.newSummaryText ??= autoSummary;
    }
    return [{
      entity: "task",
      id: targetTask.id,
      title: targetTask.title,
      action: "transitioned",
      from: transition.from,
      to: transition.to,
      reason,
      applied: !ctx.dryRun,
    }];
  },
};

/** Stage 2A Rule 2: Active coding advances linked `approved` designs to `implementing` (respecting `userLockedState`). */
export const workspaceApprovedDesignImplementingRule: ReconcileRule<WorkspaceReconcileContext> = {
  id: "workspace-approved-design-implementing",
  async apply(ctx): Promise<ReconcileAction[]> {
    if (!ctx.hasWork) return [];
    const actions: ReconcileAction[] = [];
    for (const design of ctx.probe.linkedDesigns) {
      if (design.workflow.state !== "approved" || design.workflow.userLockedState) continue;
      const reason = t("reconciler.workspaceCodingImplementing", { count: ctx.probe.git?.changedFiles ?? 0 });
      if (!ctx.dryRun) {
        const res = await canvasStore.reconcileDesignWorkflow(
          design.dir,
          design.slug,
          {
            targetState: "implementing",
            actor: "reconciler",
            reason,
            evidence: {
              ...(ctx.probe.git?.headCommit ? { commit: ctx.probe.git.headCommit } : {}),
              filesChanged: ctx.probe.git?.changedFiles ?? 0,
            },
          },
          ctx.nowIso,
          design.key,
          ctx.env,
        ).catch(() => null);
        if (!res?.changed) continue;
        design.workflow = res.workflow;
        ctx.runOutcome.designTransitions.push({
          workspaceId: `pn:key:${design.key}`,
          slug: design.slug,
          title: design.title,
          from: "approved",
          to: "implementing",
          undoable: true,
        });
        ctx.runOutcome.newSummaryText ??= reason.slice(0, 300);
      }
      actions.push({
        entity: "design",
        id: design.designId,
        title: design.title,
        action: "transitioned",
        from: "approved",
        to: "implementing",
        reason,
        applied: !ctx.dryRun,
      });
    }
    return actions;
  },
};

export function createDefaultWorkspaceReconcileRules(): ReconcileRule<WorkspaceReconcileContext>[] {
  return [workspaceActiveCodingTaskRule, workspaceApprovedDesignImplementingRule];
}

// ---------------------------------------------------------------------------
// Stock-Wide Reconcile Rules (decomposed from monolithic `reconcileAllStock`)
// ---------------------------------------------------------------------------

/** Stock Rule 1: Linked tasks are all `done` OR design has a passed structured compare verify report -> `delivered` + converge open decisions. */
export const designDeliveryConvergenceRule: ReconcileRule<StockReconcileContext> = {
  id: "design-delivery-convergence",
  async apply(ctx): Promise<ReconcileAction[]> {
    const actions: ReconcileAction[] = [];
    for (const entry of ctx.activeDesigns) {
      const ref = designRef(entry.key, entry.slug);
      const dir = path.join(ctx.root, entry.key, entry.slug);
      const cached = ctx.designStateCache.get(ref);
      const state = cached?.state ?? null;
      if (!state) continue;
      const wf = state.workflow;
      if (wf.userLockedState) continue;

      const linkedTasks = resolveLinkedTasksForDesign(ctx, entry, ref);
      const openDecisions = wf.decisions.filter(d => d.status === "open");
      const autoConvergeableOpen = openDecisions.filter(d => d.actor !== "user");
      const openCount = openDecisions.length;
      const verifyProof = cached?.proof ?? { passed: false };
      const allLinkedTasksDone = linkedTasks.length > 0 && linkedTasks.every(task => task.status === "done");
      const latestDoneTask = linkedTasks
        .filter(task => task.status === "done")
        .sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt))[0];
      const latestDoneAt = latestDoneTask?.completedAt ?? latestDoneTask?.updatedAt ?? "";

      // Never auto-deliver a design actively being revised (v1.1 revising after v1.0 shipped) or a fresh drafting stub
      // without objective verification proof.
      const eligibleForDelivery = wf.state === "approved"
        || wf.state === "implementing"
        || (wf.state === "in_review" && (verifyProof.passed || (allLinkedTasksDone && (!latestDoneAt || wf.updatedAt <= latestDoneAt))))
        || (wf.state === "drafting" && verifyProof.passed);

      if (!((allLinkedTasksDone || verifyProof.passed) && eligibleForDelivery && (wf.state !== "delivered" || autoConvergeableOpen.length > 0))) {
        continue;
      }

      const reason = allLinkedTasksDone
        ? t("reconciler.allLinkedTasksDoneReason", { title: latestDoneTask?.title ?? "" })
        : (verifyProof.summary || t("reconciler.verifiedReportReason"));
      const evidence: StateEvidence = {
        ...(latestDoneTask ? { taskId: latestDoneTask.id } : {}),
        ...(latestDoneTask?.snapshot?.headCommit ? { commit: latestDoneTask.snapshot.headCommit } : {}),
        note: reason,
      };
      let settledCount = openCount;
      if (!ctx.dryRun) {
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
          ctx.nowIso,
          entry.key,
          ctx.env,
        ).catch(() => null);
        if (!res?.changed) continue;
        ctx.designStateCache.set(ref, { state: { ...state, workflow: res.workflow }, proof: verifyProof });
        settledCount = res.settledDecisionIds.length;
        for (const wsId of ctx.linkIndex.spacesByDesign.get(ref) ?? []) ctx.touchedWorkspaces.add(wsId);
      }

      ctx.deliveredDesignRefs.add(ref);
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
        applied: !ctx.dryRun,
      });
    }
    return actions;
  },
};

/** Stock Rule 2: Design is already `approved` or `delivered` with lingering non-user `openDecisions` -> converge them. */
export const designOpenDecisionConvergenceRule: ReconcileRule<StockReconcileContext> = {
  id: "design-open-decision-convergence",
  async apply(ctx): Promise<ReconcileAction[]> {
    const actions: ReconcileAction[] = [];
    for (const entry of ctx.activeDesigns) {
      const ref = designRef(entry.key, entry.slug);
      if (ctx.deliveredDesignRefs.has(ref)) continue;
      const dir = path.join(ctx.root, entry.key, entry.slug);
      const cached = ctx.designStateCache.get(ref);
      const state = cached?.state ?? null;
      if (!state) continue;
      const wf = state.workflow;
      if (wf.userLockedState) continue;
      if (wf.state !== "approved" && wf.state !== "delivered") continue;

      const openDecisions = wf.decisions.filter(d => d.status === "open");
      const autoConvergeableOpen = openDecisions.filter(d => d.actor !== "user");
      if (autoConvergeableOpen.length === 0) continue;

      const reason = wf.state === "delivered"
        ? t("reconciler.convergeDeliveredReason")
        : t("reconciler.convergeApprovedReason");
      let appliedOk = true;
      if (!ctx.dryRun) {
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
          ctx.nowIso,
          entry.key,
          ctx.env,
        ).catch(() => null);
        appliedOk = Boolean(res?.changed);
        if (appliedOk && res) {
          ctx.designStateCache.set(ref, { state: { ...state, workflow: res.workflow }, proof: cached?.proof ?? { passed: false } });
          for (const wsId of ctx.linkIndex.spacesByDesign.get(ref) ?? []) ctx.touchedWorkspaces.add(wsId);
        }
      }
      if (appliedOk) {
        actions.push({
          entity: "decision",
          id: ref,
          title: entry.title,
          action: "converged",
          from: `${autoConvergeableOpen.length} open`,
          to: `${openDecisions.length - autoConvergeableOpen.length} open`,
          reason,
          applied: !ctx.dryRun,
        });
      }
    }
    return actions;
  },
};

/** Stock Rule 3: Design is `approved` and has an actively `doing` linked task -> `implementing`. */
export const designImplementingSyncRule: ReconcileRule<StockReconcileContext> = {
  id: "design-implementing-sync",
  async apply(ctx): Promise<ReconcileAction[]> {
    const actions: ReconcileAction[] = [];
    for (const entry of ctx.activeDesigns) {
      const ref = designRef(entry.key, entry.slug);
      if (ctx.deliveredDesignRefs.has(ref)) continue;
      const dir = path.join(ctx.root, entry.key, entry.slug);
      const cached = ctx.designStateCache.get(ref);
      const state = cached?.state ?? null;
      if (!state) continue;
      const wf = state.workflow;
      if (wf.userLockedState || wf.state !== "approved") continue;

      const linkedTasks = resolveLinkedTasksForDesign(ctx, entry, ref);
      const doingTask = linkedTasks.find(task => task.status === "doing");
      if (!doingTask) continue;

      const reason = t("reconciler.linkedTaskDoingReason", { title: doingTask.title });
      if (!ctx.dryRun) {
        const res = await canvasStore.reconcileDesignWorkflow(
          dir,
          entry.slug,
          {
            targetState: "implementing",
            actor: "reconciler",
            reason,
            evidence: { taskId: doingTask.id },
          },
          ctx.nowIso,
          entry.key,
          ctx.env,
        ).catch(() => null);
        if (!res?.changed) continue;
        ctx.designStateCache.set(ref, { state: { ...state, workflow: res.workflow }, proof: cached?.proof ?? { passed: false } });
        for (const wsId of ctx.linkIndex.spacesByDesign.get(ref) ?? []) ctx.touchedWorkspaces.add(wsId);
      }
      actions.push({
        entity: "design",
        id: ref,
        title: entry.title,
        action: "transitioned",
        from: "approved",
        to: "implementing",
        reason,
        applied: !ctx.dryRun,
      });
    }
    return actions;
  },
};

/**
 * Stock Rule 4: Non-done tasks whose linked designs are all `delivered` with verified delivery proof
 * -> mark task `done` strictly through `transitionTaskState` / `TASK_TRANSITION_TABLE`.
 */
export const taskDeliveredCompletionRule: ReconcileRule<StockReconcileContext> = {
  id: "task-delivered-completion",
  async apply(ctx): Promise<ReconcileAction[]> {
    const actions: ReconcileAction[] = [];
    for (const task of ctx.allTasks) {
      const transition = transitionTaskState(
        task.status,
        toReconcilerTaskEvent("done"),
        { lockedFields: task.lockedFields },
      );
      if (!transition.allowed || !transition.changed || !TASK_TRANSITION_TABLE[transition.from].COMPLETE) {
        continue;
      }

      const designLinks = ctx.linkIndex.designsByTask.get(task.id) ?? [];
      if (!designLinks.length) continue;

      let allDelivered = true;
      let verifiedDelivery = false;
      for (const link of designLinks) {
        let entryState = ctx.designStateCache.get(link.designId);
        if (!entryState) {
          const parsed = parseDesignRef(link.designId);
          if (!parsed) { allDelivered = false; break; }
          const dir = path.join(ctx.root, parsed.key, parsed.slug);
          const state = await readDesignState(dir).catch(() => null);
          const proof = state
            ? await ctx.guard.hasPassedVerifyEvidence(state.reports, dir)
            : { passed: false };
          entryState = { state, proof };
          ctx.designStateCache.set(link.designId, entryState);
        }
        const { state, proof } = entryState;
        if (!state) { allDelivered = false; break; }
        const isDeliveredNow = state.workflow.state === "delivered"
          || (ctx.dryRun && proof.passed && !state.workflow.userLockedState && state.workflow.state !== "revising");
        if (!isDeliveredNow) { allDelivered = false; break; }
        if (proof.passed || state.workflow.delivery?.commit) verifiedDelivery = true;
      }

      if (!allDelivered || !verifiedDelivery) continue;

      const reason = t("reconciler.allDesignsDeliveredReason");
      if (!ctx.dryRun) {
        const written = await ctx.deps.boards.write({
          projectId: task.projectId,
          requestId: `reconcile-task-${randomUUID()}`,
          operation: {
            type: "update",
            id: task.id,
            expectedRevision: task.revision,
            fields: {
              status: transition.to,
              lastActor: "reconciler",
              autoSummary: reason.slice(0, 300),
              lastAutoTransition: {
                from: transition.from,
                to: transition.to,
                at: ctx.nowIso,
                reason: reason.slice(0, 300),
              },
              reconcileCursor: { at: ctx.nowIso },
            },
          },
        }).catch(() => null);
        if (!written) continue;
        if (ctx.deps.onTaskTransition) {
          try {
            ctx.deps.onTaskTransition({
              itemId: task.id,
              previousStatus: transition.from,
              nextStatus: transition.to,
              ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
            });
          } catch {
            /* Lifecycle hooks must never fail an already-committed reconciliation. */
          }
        }
        for (const wsId of ctx.linkIndex.spacesByTask.get(task.id) ?? []) ctx.touchedWorkspaces.add(wsId);
      }

      actions.push({
        entity: "task",
        id: task.id,
        title: task.title,
        action: "transitioned",
        from: transition.from,
        to: transition.to,
        reason,
        applied: !ctx.dryRun,
      });
    }
    return actions;
  },
};

export function createDefaultStockReconcileRules(): ReconcileRule<StockReconcileContext>[] {
  return [
    designDeliveryConvergenceRule,
    designOpenDecisionConvergenceRule,
    designImplementingSyncRule,
    taskDeliveredCompletionRule,
  ];
}

export interface SignalGateEvaluation {
  shouldProceed: boolean;
  needSemantic: boolean;
  hasActiveTasks: boolean;
  hasOpenDesigns: boolean;
  hasCodeChange: boolean;
  hasExplicitSignal: boolean;
  hasSubstantiveChat: boolean;
}

export interface DeterministicRulesOptions {
  workspaceRules?: readonly ReconcileRule<WorkspaceReconcileContext>[];
  stockRules?: readonly ReconcileRule<StockReconcileContext>[];
}

/**
 * Zero-LLM deterministic reconciliation rules and idempotent signal gating:
 * - Stage 1 zero-cost engineering signal gate;
 * - Stage 2A composable `ReconcileRule[]` workspace transitions (enforcing `TASK_TRANSITION_TABLE`);
 * - Immediate task-completion design convergence (`onTaskCompleted`);
 * - Stock-wide composable `ReconcileRule[]` pipeline across all active Designs & Tasks (`reconcileAll`).
 */
export class DeterministicRules {
  private readonly workspaceRules: readonly ReconcileRule<WorkspaceReconcileContext>[];
  private readonly stockRules: readonly ReconcileRule<StockReconcileContext>[];

  constructor(
    private readonly deps: ReconcilerDeps,
    private readonly evidence: EvidenceCollector,
    private readonly guard: VerificationGuard,
    options: DeterministicRulesOptions = {},
  ) {
    this.workspaceRules = options.workspaceRules ?? createDefaultWorkspaceReconcileRules();
    this.stockRules = options.stockRules ?? createDefaultStockReconcileRules();
  }

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  /** Stage 1 zero-cost signal gate: short-circuits pure trivial greetings at 0 LLM cost. */
  evaluateSignalGate(probe: WorkspaceProbe, isManual: boolean, trigger?: string): SignalGateEvaluation {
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
    const forceProbe = isManual || trigger === "workspace.archive.after";
    const needSemantic = isManual || hasCodeChange || hasOpenDesigns || hasActiveTasks || hasExplicitSignal || hasSubstantiveChat;
    return {
      shouldProceed: forceProbe || hasActiveTasks || hasOpenDesigns || hasCodeChange || hasExplicitSignal || hasSubstantiveChat,
      needSemantic,
      hasActiveTasks,
      hasOpenDesigns,
      hasCodeChange,
      hasExplicitSignal,
      hasSubstantiveChat,
    };
  }

  /** Stage 2A deterministic high-confidence workspace rules executed via the `ReconcileRule[]` pipeline. */
  async applyWorkspaceRules(
    probe: WorkspaceProbe,
    dryRun: boolean,
    nowIso: string,
    turnId: string | undefined,
    actions: ReconcileActionItem[],
    runOutcome: WorkspaceRunOutcome,
    paseo?: Paseo,
  ): Promise<void> {
    const ctx: WorkspaceReconcileContext = {
      probe,
      dryRun,
      nowIso,
      turnId,
      paseo,
      hasWork: Boolean(probe.git && (probe.git.changedFiles >= 1 || probe.commitChanged)),
      runOutcome,
      deps: this.deps,
      env: this.env(),
    };
    const produced = await runReconcilePipeline(this.workspaceRules, ctx);
    if (produced.length > 0) actions.push(...produced);
  }

  /** Immediate deterministic convergence when a task transitions to `done`. */
  async reconcileOnTaskCompleted(
    taskId: string,
    options: { commit?: string; summary?: string },
    nowIso: string,
  ): Promise<ReconcileActionItem[]> {
    const actions: ReconcileActionItem[] = [];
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
    const taskById = await this.evidence.loadActiveItemsByIds(candidateTaskIds);
    const task = taskById.get(taskId);
    if (!task || task.status !== "done") return actions;
    const root = designLibraryRoot(this.env());
    const touchedWorkspaces = new Set<string>(linkIndex.spacesByTask.get(taskId) ?? []);

    for (const ref of linkedDesigns) {
      const parsed = parseDesignRef(ref.designId);
      if (!parsed) continue;
      // Only auto-deliver when every active task linked to this design is done.
      const peerTaskIds = (linkIndex.tasksByDesign.get(ref.designId) ?? []).map(link => link.taskId);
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

  /** Stock-wide deterministic reconciliation executed via the composable `ReconcileRule[]` pipeline. */
  async reconcileAllStock(
    options: { dryRun?: boolean; paseo?: Paseo },
    nowIso: string,
  ): Promise<ReconcileReport> {
    const dryRun = Boolean(options.dryRun);
    const env = this.env();
    const root = designLibraryRoot(env);

    const [boards, entries, meta, linkIndex] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      listDesigns({ root }).catch(() => []),
      readDesignMeta(env).catch(() => ({} as Record<string, DesignMeta>)),
      this.deps.links.snapshotIndex(),
    ]);

    const allTasks = boards.flatMap(b => b.items).filter(item => item.deletedAt === null && item.kind === "task");
    const taskById = new Map(allTasks.map(item => [item.id, item]));
    const activeDesigns = entries.filter(e => e.key !== "reports" && !meta[designRef(e.key, e.slug)]?.archived);
    const touchedWorkspaces = new Set<string>();

    // Bounded concurrent pre-scan of all active designs (state + verification proof), cached for pipeline reuse.
    const scanLimit = pLimit(8);
    const designStateCache = new Map<string, CachedDesignState>();
    await Promise.all(
      activeDesigns.map(entry =>
        scanLimit(async () => {
          const ref = designRef(entry.key, entry.slug);
          const dir = path.join(root, entry.key, entry.slug);
          const state = await readDesignState(dir).catch(() => null);
          const proof = state
            ? await this.guard.hasPassedVerifyEvidence(state.reports, dir)
            : { passed: false };
          designStateCache.set(ref, { state, proof });
        }),
      ),
    );

    const ctx: StockReconcileContext = {
      dryRun,
      nowIso,
      paseo: options.paseo,
      root,
      env,
      deps: this.deps,
      guard: this.guard,
      allTasks,
      taskById,
      activeDesigns,
      meta,
      linkIndex,
      designStateCache,
      touchedWorkspaces,
      deliveredDesignRefs: new Set<string>(),
    };

    const actions = await runReconcilePipeline(this.stockRules, ctx);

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
}
