import { randomUUID } from "node:crypto";
import path from "node:path";
import pLimit from "p-limit";
import type { StateEvidence } from "../../shared/canvas/design";
import { designRef, parseDesignRef } from "../../shared/links";
import type { ReconcileActionItem, ReconcileReport } from "../../shared/reconcile";
import type { BoardItem } from "../../shared/schema";
import { t } from "../../shared/text";
import * as canvasStore from "../canvas/store";
import {
  designLibraryRoot,
  listDesigns,
  readDesignMeta,
  readDesignState,
  type DesignMeta,
  type DesignStateSnapshot,
} from "../design-library";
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

export interface SignalGateEvaluation {
  shouldProceed: boolean;
  needSemantic: boolean;
  hasActiveTasks: boolean;
  hasOpenDesigns: boolean;
  hasCodeChange: boolean;
  hasExplicitSignal: boolean;
  hasSubstantiveChat: boolean;
}

/**
 * Zero-LLM deterministic reconciliation rules and idempotent signal gating:
 * - Stage 1 zero-cost engineering signal gate;
 * - Stage 2A deterministic workspace transitions (coding -> doing / implementing);
 * - Immediate task-completion design convergence (`onTaskCompleted`);
 * - Stock-wide deterministic reconciliation across all active Designs & Tasks (`reconcileAll`).
 */
export class DeterministicRules {
  constructor(
    private readonly deps: ReconcilerDeps,
    private readonly evidence: EvidenceCollector,
    private readonly guard: VerificationGuard,
  ) {}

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

  /** Stage 2A deterministic high-confidence workspace rules (zero hallucination, works without LLM). */
  async applyWorkspaceRules(
    probe: WorkspaceProbe,
    dryRun: boolean,
    nowIso: string,
    turnId: string | undefined,
    actions: ReconcileActionItem[],
    runOutcome: WorkspaceRunOutcome,
    paseo?: Paseo,
  ): Promise<void> {
    const hasWork = Boolean(probe.git && (probe.git.changedFiles >= 1 || probe.commitChanged));

    // 1. Active coding advances ONLY a single targeted `todo` task (sole primary bound task or unique evidence match).
    if (hasWork) {
      const targetTask = pickTargetedTodoTask(probe);
      if (targetTask && targetTask.status === "todo" && !lockedSetOf(targetTask).has("status")) {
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

  /** Stock-wide deterministic reconciliation across every active Design and Task. */
  async reconcileAllStock(
    options: { dryRun?: boolean; paseo?: Paseo },
    nowIso: string,
  ): Promise<ReconcileReport> {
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

    // Bounded concurrent pre-scan of all active designs (state + verification proof), cached for Rule 4 reuse.
    const scanLimit = pLimit(8);
    const designStateCache = new Map<string, { state: DesignStateSnapshot | null; proof: { passed: boolean; summary?: string } }>();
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

    for (const entry of activeDesigns) {
      const ref = designRef(entry.key, entry.slug);
      const dir = path.join(root, entry.key, entry.slug);
      const cached = designStateCache.get(ref);
      const state = cached?.state ?? null;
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
      const verifyProof = cached?.proof ?? { passed: false };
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
          designStateCache.set(ref, { state: { ...state, workflow: res.workflow }, proof: verifyProof });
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
          if (appliedOk && res) {
            designStateCache.set(ref, { state: { ...state, workflow: res.workflow }, proof: verifyProof });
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
          designStateCache.set(ref, { state: { ...state, workflow: res.workflow }, proof: verifyProof });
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
        let entryState = designStateCache.get(link.designId);
        if (!entryState) {
          const parsed = parseDesignRef(link.designId);
          if (!parsed) { allDelivered = false; break; }
          const dir = path.join(root, parsed.key, parsed.slug);
          const state = await readDesignState(dir).catch(() => null);
          const proof = state
            ? await this.guard.hasPassedVerifyEvidence(state.reports, dir)
            : { passed: false };
          entryState = { state, proof };
          designStateCache.set(link.designId, entryState);
        }
        const { state, proof } = entryState;
        if (!state) { allDelivered = false; break; }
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
}
