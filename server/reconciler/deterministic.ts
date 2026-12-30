import { randomUUID } from "node:crypto";
import path from "node:path";
import pLimit from "p-limit";
import type { StateEvidence } from "../../shared/canvas/design";
import { designRef, parseDesignRef } from "../../shared/links";
import type { ReconcileActionItem, ReconcileReport } from "../../shared/reconcile";
import type { BoardItem, TaskSnapshot, TaskStatus } from "../../shared/schema";
import { t } from "../../shared/text";
import * as canvasStore from "../canvas/store";
import { designLibraryRoot, listDesigns, readDesignMeta, readDesignState, type DesignLibraryEntry, type DesignMeta, type DesignStateSnapshot } from "../design-library";
import type { LinkSnapshotIndex } from "../links";
import { TASK_TRANSITION_TABLE, transitionTaskState } from "../statechart";
import type { EvidenceCollector } from "./evidence";
import { EXPLICIT_SIGNAL_RE, buildReconcileCursor, lockedSetOf, mergeSnapshot, notifyTaskTransition, toReconcilerTaskEvent, type Paseo, type ReconcilerDeps, type WorkspaceProbe, type WorkspaceRunOutcome } from "./types";
import type { VerificationGuard } from "./verification";

export type ReconcileAction = ReconcileActionItem;
export interface ReconcileRule<TCtx = StockReconcileContext> {
  readonly id: string;
  apply(ctx: TCtx): Promise<ReconcileAction[]> | ReconcileAction[];
}
export interface WorkspaceReconcileContext {
  readonly probe: WorkspaceProbe; readonly dryRun: boolean; readonly nowIso: string; readonly turnId?: string;
  readonly paseo?: Paseo; readonly hasWork: boolean; readonly runOutcome: WorkspaceRunOutcome;
  readonly deps: ReconcilerDeps; readonly env: Record<string, string | undefined>;
}
export interface CachedDesignState { state: DesignStateSnapshot | null; proof: { passed: boolean; summary?: string }; }
export interface StockReconcileContext {
  readonly dryRun: boolean; readonly nowIso: string; readonly paseo?: Paseo; readonly root: string;
  readonly env: Record<string, string | undefined>; readonly deps: ReconcilerDeps; readonly guard: VerificationGuard;
  readonly allTasks: readonly BoardItem[]; readonly taskById: ReadonlyMap<string, BoardItem>;
  readonly activeDesigns: readonly DesignLibraryEntry[]; readonly meta: Readonly<Record<string, DesignMeta>>;
  readonly linkIndex: LinkSnapshotIndex; readonly designStateCache: Map<string, CachedDesignState>;
  readonly touchedWorkspaces: Set<string>; readonly deliveredDesignRefs: Set<string>;
}
export interface SignalGateEvaluation {
  shouldProceed: boolean; needSemantic: boolean; hasActiveTasks: boolean; hasOpenDesigns: boolean;
  hasCodeChange: boolean; hasExplicitSignal: boolean; hasSubstantiveChat: boolean;
}
export interface DeterministicRulesOptions {
  workspaceRules?: readonly ReconcileRule<WorkspaceReconcileContext>[];
  stockRules?: readonly ReconcileRule<StockReconcileContext>[];
}

const STOP_WORDS = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "task", "todo", "doing", "done", "fix", "add", "update", "impl"]);

function extractMatchTokens(title: string): string[] {
  const lower = title.trim().toLowerCase();
  if (!lower) return [];
  const tokens = new Set<string>();
  for (const part of lower.match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? []) if (!STOP_WORDS.has(part)) tokens.add(part);
  for (const cjk of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    tokens.add(cjk);
    for (let i = 0; i <= cjk.length - 2; i += 1) tokens.add(cjk.slice(i, i + 2));
  }
  return [...tokens];
}

function resolveLinkedTasksForDesign(ctx: StockReconcileContext, entry: DesignLibraryEntry, ref: string): BoardItem[] {
  const ids = new Set<string>((ctx.linkIndex.tasksByDesign.get(ref) ?? []).map(link => link.taskId));
  const metaNoteId = ctx.meta[ref]?.noteId ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
  if (metaNoteId && ctx.taskById.has(metaNoteId)) ids.add(metaNoteId);
  return [...ids].map(id => ctx.taskById.get(id)).filter((task): task is BoardItem => Boolean(task));
}

function* unlockedStockDesigns(ctx: StockReconcileContext, skipDelivered = false) {
  for (const entry of ctx.activeDesigns) {
    const ref = designRef(entry.key, entry.slug);
    if (skipDelivered && ctx.deliveredDesignRefs.has(ref)) continue;
    const cached = ctx.designStateCache.get(ref);
    if (!cached?.state || cached.state.workflow.userLockedState) continue;
    yield { entry, ref, cached, wf: cached.state.workflow };
  }
}

async function loadDesignStateWithProof(root: string, key: string, slug: string, guard: VerificationGuard): Promise<CachedDesignState> {
  const dir = path.join(root, key, slug);
  const state = await readDesignState(dir).catch(() => null);
  const proof = state ? await guard.hasPassedVerifyEvidence(state.reports, dir) : { passed: false };
  return { state, proof };
}

async function applyStockDesignReconcile(
  ctx: StockReconcileContext,
  entry: DesignLibraryEntry,
  ref: string,
  cached: CachedDesignState,
  payload: Parameters<typeof canvasStore.reconcileDesignWorkflow>[2],
) {
  const res = await canvasStore.reconcileDesignWorkflow(path.join(ctx.root, entry.key, entry.slug), entry.slug, payload, ctx.nowIso, entry.key, ctx.env).catch(() => null);
  if (!res?.changed) return null;
  ctx.designStateCache.set(ref, { state: { ...cached.state!, workflow: res.workflow }, proof: cached.proof });
  for (const wsId of ctx.linkIndex.spacesByDesign.get(ref) ?? []) ctx.touchedWorkspaces.add(wsId);
  return res;
}

async function writeReconcilerTaskStatus(
  deps: ReconcilerDeps,
  task: BoardItem,
  from: TaskStatus,
  to: TaskStatus,
  reason: string,
  nowIso: string,
  opts: { requestPrefix: string; turnId?: string; headCommit?: string | null; snapshot?: TaskSnapshot | null; paseo?: Paseo },
): Promise<boolean> {
  const written = await deps.boards.write({
    projectId: task.projectId,
    requestId: `${opts.requestPrefix}-${randomUUID()}`,
    operation: {
      type: "update", id: task.id, expectedRevision: task.revision,
      fields: {
        status: to, lastActor: "reconciler",
        lastAutoTransition: { from, to, at: nowIso, reason: reason.slice(0, 300) },
        reconcileCursor: buildReconcileCursor(nowIso, opts.turnId, opts.headCommit),
        ...(opts.snapshot ? { snapshot: opts.snapshot } : {}),
      },
    },
  }).catch(() => null);
  if (!written) return false;
  notifyTaskTransition(deps, task.id, from, to, opts.paseo);
  return true;
}

export async function runReconcilePipeline<TCtx>(rules: readonly ReconcileRule<TCtx>[], ctx: TCtx): Promise<ReconcileAction[]> {
  const actions: ReconcileAction[] = [];
  for (const rule of rules) { const produced = await rule.apply(ctx); if (produced.length > 0) actions.push(...produced); }
  return actions;
}

export function pickTargetedTodoTask(probe: WorkspaceProbe): BoardItem | null {
  const active = probe.linkedTasks.filter(task => task.status !== "done");
  const todos = active.filter(task => task.status === "todo" && !lockedSetOf(task).has("status"));
  if (todos.length === 0) return null;
  if (active.length === 1 && todos.length === 1) return todos[0]!;
  const corpus = [probe.git?.branch ?? "", ...(probe.git?.changedPaths ?? []), ...probe.excerpts.slice(-2).map(e => e.text)].join(" ").toLowerCase();
  if (!corpus.trim()) return null;

  let best: BoardItem | null = null, bestScore = 0, secondScore = 0;
  for (const task of todos) {
    const titleLower = task.title.trim().toLowerCase();
    let score = titleLower.length >= 4 && corpus.includes(titleLower) ? 3 : 0;
    for (const token of extractMatchTokens(task.title)) if (corpus.includes(token)) score += 1;
    if (score > bestScore) { secondScore = bestScore; bestScore = score; best = task; }
    else if (score > secondScore) secondScore = score;
  }
  return best && bestScore > 0 && bestScore !== secondScore ? best : null;
}

// ---------------------------------------------------------------------------
// Workspace Stage 2A Rules & Stock-Wide Rules
// ---------------------------------------------------------------------------

export const workspaceActiveCodingTaskRule: ReconcileRule<WorkspaceReconcileContext> = {
  id: "workspace-active-coding-task",
  async apply(ctx): Promise<ReconcileAction[]> {
    if (!ctx.hasWork) return [];
    const task = pickTargetedTodoTask(ctx.probe);
    if (!task) return [];
    const tr = transitionTaskState(task.status, toReconcilerTaskEvent("doing"), { lockedFields: task.lockedFields });
    if (!tr.allowed || !tr.changed || !TASK_TRANSITION_TABLE[tr.from].START_WORK) return [];
    const count = ctx.probe.git?.changedFiles ?? 0;
    const reason = ctx.probe.commitChanged ? t("reconciler.workspaceChangesWithCommitToDoing", { count }) : t("reconciler.workspaceChangesToDoing", { count });
    const snapshot = mergeSnapshot(task.snapshot, undefined, ctx.probe.git, ctx.probe.linkedDesigns.map(d => d.designId), ctx.nowIso);
    if (!ctx.dryRun) {
      const ok = await writeReconcilerTaskStatus(ctx.deps, task, tr.from, tr.to, reason, ctx.nowIso, {
        requestPrefix: "reconcile-doing", turnId: ctx.turnId, headCommit: ctx.probe.git?.headCommit, snapshot, paseo: ctx.paseo,
      });
      if (!ok) return [];
      task.status = tr.to; task.revision += 1; task.lastActor = "reconciler";
      ctx.runOutcome.taskTransitions.push({ projectId: task.projectId, itemId: task.id, title: task.title, from: tr.from, to: tr.to, undoable: true });
    }
    return [{ entity: "task", id: task.id, title: task.title, action: "transitioned", from: tr.from, to: tr.to, reason, applied: !ctx.dryRun }];
  },
};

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
          design.dir, design.slug,
          { targetState: "implementing", actor: "reconciler", reason, evidence: { ...(ctx.probe.git?.headCommit ? { commit: ctx.probe.git.headCommit } : {}), filesChanged: ctx.probe.git?.changedFiles ?? 0 } },
          ctx.nowIso, design.key, ctx.env,
        ).catch(() => null);
        if (!res?.changed) continue;
        design.workflow = res.workflow;
        ctx.runOutcome.designTransitions.push({ workspaceId: `pn:key:${design.key}`, slug: design.slug, title: design.title, from: "approved", to: "implementing", undoable: true });
      }
      actions.push({ entity: "design", id: design.designId, title: design.title, action: "transitioned", from: "approved", to: "implementing", reason, applied: !ctx.dryRun });
    }
    return actions;
  },
};

export const createDefaultWorkspaceReconcileRules = (): ReconcileRule<WorkspaceReconcileContext>[] =>
  [workspaceActiveCodingTaskRule, workspaceApprovedDesignImplementingRule];

export const designDeliveryConvergenceRule: ReconcileRule<StockReconcileContext> = {
  id: "design-delivery-convergence",
  async apply(ctx): Promise<ReconcileAction[]> {
    const actions: ReconcileAction[] = [];
    for (const { entry, ref, cached, wf } of unlockedStockDesigns(ctx)) {
      const linked = resolveLinkedTasksForDesign(ctx, entry, ref);
      const open = wf.decisions.filter(d => d.status === "open");
      const autoOpen = open.filter(d => d.actor !== "user");
      const allDone = linked.length > 0 && linked.every(task => task.status === "done");
      const latestDone = linked.filter(task => task.status === "done").sort((a, b) => (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt))[0];
      const latestDoneAt = latestDone?.completedAt ?? latestDone?.updatedAt ?? "";
      const eligible = wf.state === "approved" || wf.state === "implementing"
        || (wf.state === "in_review" && (cached.proof.passed || (allDone && (!latestDoneAt || wf.updatedAt <= latestDoneAt))))
        || (wf.state === "drafting" && cached.proof.passed);
      if (!((allDone || cached.proof.passed) && eligible && (wf.state !== "delivered" || autoOpen.length > 0))) continue;

      const reason = allDone ? t("reconciler.allLinkedTasksDoneReason", { title: latestDone?.title ?? "" }) : (cached.proof.summary || t("reconciler.verifiedReportReason"));
      const evidence: StateEvidence = { ...(latestDone ? { taskId: latestDone.id } : {}), ...(latestDone?.snapshot?.headCommit ? { commit: latestDone.snapshot.headCommit } : {}), note: reason };
      let settledCount = open.length;
      if (!ctx.dryRun) {
        const res = await applyStockDesignReconcile(ctx, entry, ref, cached, {
          targetState: "delivered", actor: "reconciler", reason, evidence,
          delivery: { ...(latestDone ? { taskId: latestDone.id } : {}), ...(latestDone?.snapshot?.headCommit ? { commit: latestDone.snapshot.headCommit } : {}), summary: reason },
          convergeRemainingOpen: true,
        });
        if (!res) continue;
        settledCount = res.settledDecisionIds.length;
      }
      ctx.deliveredDesignRefs.add(ref);
      actions.push({
        entity: "design", id: ref, title: entry.title, action: wf.state !== "delivered" ? "transitioned" : "converged", from: wf.state, to: "delivered",
        reason: settledCount > 0 ? t("reconciler.reasonWithConvergedDecisions", { reason, count: settledCount }) : reason, applied: !ctx.dryRun,
      });
    }
    return actions;
  },
};

export const designOpenDecisionConvergenceRule: ReconcileRule<StockReconcileContext> = {
  id: "design-open-decision-convergence",
  async apply(ctx): Promise<ReconcileAction[]> {
    const actions: ReconcileAction[] = [];
    for (const { entry, ref, cached, wf } of unlockedStockDesigns(ctx, true)) {
      if (wf.state !== "approved" && wf.state !== "delivered") continue;
      const open = wf.decisions.filter(d => d.status === "open"), autoOpen = open.filter(d => d.actor !== "user");
      if (autoOpen.length === 0) continue;
      const reason = wf.state === "delivered" ? t("reconciler.convergeDeliveredReason") : t("reconciler.convergeApprovedReason");
      if (!ctx.dryRun) {
        const res = await applyStockDesignReconcile(ctx, entry, ref, cached, {
          actor: "reconciler", reason,
          decisionUpdates: autoOpen.map(d => {
            const rec = d.options.find(o => o.recommended);
            return {
              decisionId: d.id, status: "resolved" as const, chosenOptionId: rec?.id ?? d.options[0]?.id ?? null,
              resolutionNote: rec ? t("reconciler.convergeResolutionAdoptedRecommended", { reason, label: rec.label }) : reason,
            };
          }),
        });
        if (!res) continue;
      }
      actions.push({ entity: "decision", id: ref, title: entry.title, action: "converged", from: `${autoOpen.length} open`, to: `${open.length - autoOpen.length} open`, reason, applied: !ctx.dryRun });
    }
    return actions;
  },
};

export const designImplementingSyncRule: ReconcileRule<StockReconcileContext> = {
  id: "design-implementing-sync",
  async apply(ctx): Promise<ReconcileAction[]> {
    const actions: ReconcileAction[] = [];
    for (const { entry, ref, cached, wf } of unlockedStockDesigns(ctx, true)) {
      if (wf.state !== "approved") continue;
      const doingTask = resolveLinkedTasksForDesign(ctx, entry, ref).find(task => task.status === "doing");
      if (!doingTask) continue;
      const reason = t("reconciler.linkedTaskDoingReason", { title: doingTask.title });
      if (!ctx.dryRun) {
        const res = await applyStockDesignReconcile(ctx, entry, ref, cached, { targetState: "implementing", actor: "reconciler", reason, evidence: { taskId: doingTask.id } });
        if (!res) continue;
      }
      actions.push({ entity: "design", id: ref, title: entry.title, action: "transitioned", from: "approved", to: "implementing", reason, applied: !ctx.dryRun });
    }
    return actions;
  },
};

export const taskDeliveredCompletionRule: ReconcileRule<StockReconcileContext> = {
  id: "task-delivered-completion",
  async apply(ctx): Promise<ReconcileAction[]> {
    const actions: ReconcileAction[] = [];
    for (const task of ctx.allTasks) {
      const tr = transitionTaskState(task.status, toReconcilerTaskEvent("done"), { lockedFields: task.lockedFields });
      if (!tr.allowed || !tr.changed || !TASK_TRANSITION_TABLE[tr.from].COMPLETE) continue;
      const designLinks = ctx.linkIndex.designsByTask.get(task.id) ?? [];
      if (!designLinks.length) continue;

      let allDelivered = true, verified = false;
      for (const link of designLinks) {
        let entryState = ctx.designStateCache.get(link.designId);
        if (!entryState) {
          const parsed = parseDesignRef(link.designId);
          if (!parsed) { allDelivered = false; break; }
          entryState = await loadDesignStateWithProof(ctx.root, parsed.key, parsed.slug, ctx.guard);
          ctx.designStateCache.set(link.designId, entryState);
        }
        const { state, proof } = entryState;
        const ok = state && (state.workflow.state === "delivered" || (ctx.dryRun && proof.passed && !state.workflow.userLockedState && state.workflow.state !== "revising"));
        if (!ok) { allDelivered = false; break; }
        if (proof.passed || state.workflow.delivery?.commit) verified = true;
      }
      if (!allDelivered || !verified) continue;

      const reason = t("reconciler.allDesignsDeliveredReason");
      if (!ctx.dryRun) {
        const ok = await writeReconcilerTaskStatus(ctx.deps, task, tr.from, tr.to, reason, ctx.nowIso, { requestPrefix: "reconcile-task", paseo: ctx.paseo });
        if (!ok) continue;
        for (const wsId of ctx.linkIndex.spacesByTask.get(task.id) ?? []) ctx.touchedWorkspaces.add(wsId);
      }
      actions.push({ entity: "task", id: task.id, title: task.title, action: "transitioned", from: tr.from, to: tr.to, reason, applied: !ctx.dryRun });
    }
    return actions;
  },
};

export const createDefaultStockReconcileRules = (): ReconcileRule<StockReconcileContext>[] =>
  [designDeliveryConvergenceRule, designOpenDecisionConvergenceRule, designImplementingSyncRule, taskDeliveredCompletionRule];

export class DeterministicRules {
  private readonly workspaceRules: readonly ReconcileRule<WorkspaceReconcileContext>[];
  private readonly stockRules: readonly ReconcileRule<StockReconcileContext>[];

  constructor(private readonly deps: ReconcilerDeps, private readonly evidence: EvidenceCollector, private readonly guard: VerificationGuard, options: DeterministicRulesOptions = {}) {
    this.workspaceRules = options.workspaceRules ?? createDefaultWorkspaceReconcileRules();
    this.stockRules = options.stockRules ?? createDefaultStockReconcileRules();
  }

  private env(): Record<string, string | undefined> { return this.deps.env ?? process.env; }

  evaluateSignalGate(probe: WorkspaceProbe, isManual: boolean, trigger?: string, allowAutoLlm = false): SignalGateEvaluation {
    const hasActiveTasks = probe.linkedTasks.some(task => task.status !== "done");
    const hasOpenDesigns = probe.linkedDesigns.some(d => d.workflow.state !== "delivered" || d.workflow.decisions.some(dec => dec.status === "open"));
    const hasWork = Boolean(probe.git && (probe.git.changedFiles >= 1 || probe.commitChanged));
    const hasCodeChange = Boolean(probe.git && (probe.git.changedFiles >= 2 || probe.commitChanged));
    const latestUser = [...probe.excerpts].reverse().find(e => e.role === "user")?.text ?? "";
    const latestAssistant = [...probe.excerpts].reverse().find(e => e.role === "assistant")?.text ?? "";
    const hasExplicitSignal = Boolean(latestUser && EXPLICIT_SIGNAL_RE.test(latestUser) && (probe.git || probe.linkedDesigns.length > 0 || probe.linkedTasks.length > 0));
    const hasSubstantiveChat = probe.excerpts.length >= 2 && latestAssistant.trim().length >= 80;

    if (!isManual && !allowAutoLlm) {
      return { shouldProceed: hasWork && (hasActiveTasks || hasOpenDesigns), needSemantic: false, hasActiveTasks, hasOpenDesigns, hasCodeChange, hasExplicitSignal, hasSubstantiveChat };
    }
    const any = hasActiveTasks || hasOpenDesigns || hasCodeChange || hasExplicitSignal || hasSubstantiveChat;
    return { shouldProceed: isManual || trigger === "workspace.archive.after" || any, needSemantic: isManual || any, hasActiveTasks, hasOpenDesigns, hasCodeChange, hasExplicitSignal, hasSubstantiveChat };
  }

  async applyWorkspaceRules(
    probe: WorkspaceProbe, dryRun: boolean, nowIso: string, turnId: string | undefined,
    actions: ReconcileActionItem[], runOutcome: WorkspaceRunOutcome, paseo?: Paseo,
  ): Promise<void> {
    const produced = await runReconcilePipeline(this.workspaceRules, {
      probe, dryRun, nowIso, turnId, paseo,
      hasWork: Boolean(probe.git && (probe.git.changedFiles >= 1 || probe.commitChanged)),
      runOutcome, deps: this.deps, env: this.env(),
    });
    if (produced.length > 0) actions.push(...produced);
  }

  async reconcileOnTaskCompleted(taskId: string, options: { commit?: string; summary?: string }, nowIso: string): Promise<ReconcileActionItem[]> {
    const actions: ReconcileActionItem[] = [];
    const linkIndex = await this.deps.links.snapshotIndex().catch(() => null);
    const linkedDesigns = linkIndex?.designsByTask.get(taskId) ?? [];
    if (!linkIndex || !linkedDesigns.length) return actions;

    const candidateIds = new Set<string>([taskId]);
    for (const ref of linkedDesigns) for (const peer of linkIndex.tasksByDesign.get(ref.designId) ?? []) if (peer.taskId) candidateIds.add(peer.taskId);
    const taskById = await this.evidence.loadActiveItemsByIds(candidateIds);
    const task = taskById.get(taskId);
    if (!task || task.status !== "done") return actions;

    const env = this.env(), root = designLibraryRoot(env);
    const touchedWorkspaces = new Set<string>(linkIndex.spacesByTask.get(taskId) ?? []);
    const commit = options.commit ?? task.snapshot?.headCommit, customSummary = options.summary?.trim() || "";

    for (const ref of linkedDesigns) {
      const parsed = parseDesignRef(ref.designId);
      if (!parsed) continue;
      if ((linkIndex.tasksByDesign.get(ref.designId) ?? []).some(l => { const p = taskById.get(l.taskId); return p && p.status !== "done"; })) continue;
      const dir = path.join(root, parsed.key, parsed.slug);
      const state = await readDesignState(dir).catch(() => null);
      if (!state || state.workflow.userLockedState) continue;
      const wf = state.workflow;
      if (!(wf.state === "in_review" || wf.state === "approved" || wf.state === "implementing") && !(wf.state === "delivered" && wf.decisions.some(d => d.status === "open"))) continue;

      const res = await canvasStore.reconcileDesignWorkflow(
        dir, parsed.slug,
        {
          targetState: "delivered", actor: "reconciler",
          reason: customSummary || t("reconciler.taskCompletedReason", { title: task.title }),
          evidence: { taskId: task.id, ...(commit ? { commit } : {}) },
          delivery: { taskId: task.id, ...(commit ? { commit } : {}), ...(task.snapshot?.branch ? { branch: task.snapshot.branch } : {}), summary: customSummary || t("reconciler.taskCompletedDeliverySummary", { title: task.title }) },
          convergeRemainingOpen: true,
        },
        nowIso, parsed.key, env,
      ).catch(() => null);
      if (!res?.changed) continue;
      actions.push({
        entity: "design", id: ref.designId, title: parsed.slug, action: "transitioned", from: wf.state, to: "delivered",
        reason: res.settledDecisionIds.length
          ? t("reconciler.taskCompletedAutoDeliveredWithDecisions", { title: task.title, count: res.settledDecisionIds.length })
          : t("reconciler.taskCompletedAutoDelivered", { title: task.title }),
        applied: true,
      });
      for (const wsId of linkIndex.spacesByDesign.get(ref.designId) ?? []) touchedWorkspaces.add(wsId);
    }
    if (actions.length > 0) this.deps.stateBus?.emit([...touchedWorkspaces, "*"], "reconciled");
    return actions;
  }

  async reconcileAllStock(options: { dryRun?: boolean; paseo?: Paseo }, nowIso: string): Promise<ReconcileReport> {
    const dryRun = Boolean(options.dryRun), env = this.env(), root = designLibraryRoot(env);
    const [boards, entries, meta, linkIndex] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      listDesigns({ root }).catch(() => []),
      readDesignMeta(env).catch(() => ({} as Record<string, DesignMeta>)),
      this.deps.links.snapshotIndex(),
    ]);
    const allTasks = boards.flatMap(b => b.items).filter(item => item.deletedAt === null && item.kind === "task");
    const activeDesigns = entries.filter(e => e.key !== "reports" && !meta[designRef(e.key, e.slug)]?.archived);
    const designStateCache = new Map<string, CachedDesignState>();
    const scanLimit = pLimit(8);
    await Promise.all(activeDesigns.map(entry => scanLimit(async () => {
      designStateCache.set(designRef(entry.key, entry.slug), await loadDesignStateWithProof(root, entry.key, entry.slug, this.guard));
    })));
    const touchedWorkspaces = new Set<string>();
    const actions = await runReconcilePipeline(this.stockRules, {
      dryRun, nowIso, paseo: options.paseo, root, env, deps: this.deps, guard: this.guard,
      allTasks, taskById: new Map(allTasks.map(item => [item.id, item])), activeDesigns, meta,
      linkIndex, designStateCache, touchedWorkspaces, deliveredDesignRefs: new Set<string>(),
    });
    if (!dryRun && actions.some(a => a.applied)) this.deps.stateBus?.emit([...touchedWorkspaces, "*"], "reconciled");
    return { scope: "all", dryRun, checkedTasks: allTasks.length, checkedDesigns: activeDesigns.length, changedCount: actions.length, aiStatus: "skipped", actions, ranAt: nowIso };
  }
}
