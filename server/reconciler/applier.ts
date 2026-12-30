import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { StateEvidence } from "../../shared/canvas/design";
import type { ReconcileActionItem } from "../../shared/reconcile";
import { INBOX_PROJECT_ID, fieldsSchema, sanitizeUserFacingSummary, type BoardItem, type LockableTaskField, type TaskSnapshot, type TaskStatus } from "../../shared/schema";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist-schema";
import { t } from "../../shared/text";
import { syncSingleTaskDesignsToPool } from "../admin/board-ops";
import * as canvasStore from "../canvas/store";
import { transitionTaskState } from "../statechart";
import { appendTaskSummary } from "../store/summaries";
import { syncWorkspaceMetadataSafe, syncWorkspaceTaskStatsMetadata } from "../workspace-sync";
import { buildReconcileCursor, lockedSetOf, mergeSnapshot, notifyTaskTransition, toReconcilerTaskEvent, type Paseo, type PoolSummary, type ReconcilePlan, type ReconcilerDeps, type WorkspaceProbe, type WorkspaceRunOutcome } from "./types";
import type { VerificationGuard } from "./verification";

function summaryTxOpt(summary: string | undefined, probe: WorkspaceProbe, snapshot: TaskSnapshot | null | undefined, nowIso: string) {
  if (!summary) return undefined;
  return {
    inTx: (db: DatabaseSync, txResult: { itemId: string }) => {
      appendTaskSummary(db, {
        taskId: txResult.itemId, summary, workspaceId: probe.workspaceId, agentId: probe.agentId,
        branch: probe.git?.branch ?? snapshot?.branch ?? null,
        headCommit: probe.git?.headCommit ?? snapshot?.headCommit ?? null,
        source: "reconciler", createdAt: nowIso,
      });
    },
  };
}

/** Applies validated reconciliation plans atomically with optimistic concurrency control, undo receipts, and workspace metadata sync. */
export class PlanApplier {
  constructor(private readonly deps: ReconcilerDeps, private readonly guard: VerificationGuard) {}

  private env(): Record<string, string | undefined> { return this.deps.env ?? process.env; }

  private async resolveParentTask(rawParentId: string | null | undefined, probe: WorkspaceProbe): Promise<BoardItem | null> {
    const trimmed = rawParentId?.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    const active = probe.linkedTasks.filter(item => item.deletedAt === null && item.kind === "task");
    const exact = active.find(item => item.id.toLowerCase() === lower);
    if (exact) return exact;
    if (lower.length >= 8) {
      const hits = active.filter(item => item.id.toLowerCase().startsWith(lower));
      if (hits.length === 1) return hits[0]!;
    }
    if (typeof this.deps.boards.getItem === "function") {
      const direct = await this.deps.boards.getItem(lower).catch(() => null);
      if (direct && direct.item.deletedAt === null && direct.item.kind === "task") return direct.item;
      if (lower.length >= 8 && typeof this.deps.boards.findItemsByPrefix === "function") {
        const matches = (await this.deps.boards.findItemsByPrefix(lower, { includeDeleted: false, limit: 2 }).catch(() => [])).filter(m => m.item.kind === "task");
        if (matches.length === 1) return matches[0]!.item;
      }
    }
    return null;
  }

  private syncTaskStats(paseo: Paseo, workspaceId: string): Promise<unknown> {
    return syncWorkspaceTaskStatsMetadata({
      paseo, workspaceId, boards: this.deps.boards, links: this.deps.links,
      ...(this.deps.launchTaskIdsForWorkspace ? { launches: { taskIdsForWorkspace: this.deps.launchTaskIdsForWorkspace } } : {}),
      ...(this.deps.designs ? { designs: this.deps.designs } : {}),
    }).catch(() => undefined);
  }

  async applyPlan(
    probe: WorkspaceProbe, plan: ReconcilePlan, pools: ReadonlyArray<PoolSummary>, dryRun: boolean,
    nowIso: string, turnId: string | undefined, actions: ReconcileActionItem[],
    runOutcome: WorkspaceRunOutcome, isManual = false, paseo?: Paseo,
  ): Promise<void> {
    const validPoolIds = new Set(pools.map(p => p.id)), poolById = new Map(pools.map(p => [p.id, p]));
    const designIds = probe.linkedDesigns.map(d => d.designId);
    const hasActiveTask = probe.linkedTasks.some(item => item.status !== "done");
    const reconcileCursor = buildReconcileCursor(nowIso, turnId, probe.git?.headCommit);

    const rawSummary = plan.summaryText?.trim() || plan.taskCreate?.summary?.trim() || plan.taskCreate?.snapshot?.goal?.trim()
      || (!hasActiveTask ? plan.taskCreate?.title?.trim() : undefined)
      || plan.taskUpdates.find(u => u.autoSummary?.trim())?.autoSummary?.trim()
      || plan.taskUpdates.find(u => u.reason?.trim())?.reason?.trim()
      || plan.designUpdates.find(u => u.reason?.trim())?.reason?.trim();
    const summaryText = sanitizeUserFacingSummary(rawSummary) ?? undefined;
    if (summaryText) runOutcome.newSummaryText = summaryText.slice(0, 400);

    // 1. Explicit manual organize: create root task when Space has none, or split off child subtask via `parentId`.
    if (isManual && plan.shouldRegisterTask && plan.taskCreate) {
      const spec = plan.taskCreate, parentTask = await this.resolveParentTask(spec.parentId, probe);
      if (!hasActiveTask || parentTask) {
        const isPivot = hasActiveTask && Boolean(parentTask);
        const spacePoolId = await this.deps.links.spaceProjectOf(probe.workspaceId).catch(() => null);
        const repoMatches = probe.repoId ? pools.filter(p => p.repoIds.includes(probe.repoId!)) : [];
        const poolId = (spec.poolId && validPoolIds.has(spec.poolId) ? spec.poolId : null)
          ?? parentTask?.poolId ?? spacePoolId ?? (repoMatches.length === 1 ? repoMatches[0]!.id : null);
        const repoId = probe.repoId ?? parentTask?.repoId ?? (poolId ? poolById.get(poolId)?.repoIds[0] ?? null : null);
        const snapshot = mergeSnapshot(null, spec.snapshot, probe.git, isPivot ? [] : designIds, nowIso);
        const cleanSummary = sanitizeUserFacingSummary(spec.summary.trim() || summaryText || "") ?? undefined;
        const reason = (spec.reason?.trim() || spec.summary.trim() || summaryText || t("reconciler.manualTaskCreatedReason")).slice(0, 300);

        let createdId = "new", persisted = dryRun;
        if (!dryRun) {
          const written = await this.deps.boards.write(
            {
              projectId: parentTask ? parentTask.projectId : INBOX_PROJECT_ID,
              requestId: `reconcile-create-${randomUUID()}`,
              operation: {
                type: "create",
                fields: fieldsSchema.parse({
                  kind: "task", title: spec.title, body: spec.summary, status: "doing",
                  priority: spec.priority, pinned: false, due: null, tags: [],
                  parentId: parentTask ? parentTask.id : null, poolId, repoId, workType: spec.workType,
                  origin: "auto", lastActor: "reconciler", reconcileCursor,
                  ...(cleanSummary ? { autoSummary: cleanSummary.slice(0, 300) } : {}),
                  ...(snapshot ? { snapshot } : {}),
                }),
              },
            },
            summaryTxOpt(cleanSummary, probe, snapshot, nowIso),
          ).catch(() => null);
          if (written) {
            createdId = written.itemId; persisted = true;
            if (isPivot) {
              await this.deps.links.link({ relation: "space_task", fromType: "space", fromId: probe.workspaceId, toType: "task", toId: written.itemId }).catch(() => undefined);
            } else {
              await this.deps.links.syncSpaceToTask(probe.workspaceId, written.itemId).catch(() => undefined);
              if (poolId !== null) await syncSingleTaskDesignsToPool(this.deps.links, written.itemId, poolId, this.env()).catch(() => undefined);
            }
            const createdItem = written.board.items.find(i => i.id === written.itemId);
            if (createdItem) probe.linkedTasks.unshift(createdItem);
          }
        }
        if (persisted) actions.push({ entity: "task", id: createdId, title: spec.title, action: "created", to: "doing", reason, applied: !dryRun });
      }
    }

    // 2. Guarded task updates (strictly honoring `lockedFields` and anti-hallucination auto-done guard).
    const deferDoneToBot = this.guard.shouldDeferDoneToBot(probe, isManual);
    const taskById = new Map(probe.linkedTasks.map(item => [item.id, item]));
    for (const upd of plan.taskUpdates) {
      const task = taskById.get(upd.taskId);
      if (!task) continue;
      const locked = lockedSetOf(task), patch: Record<string, unknown> = {}, changes: string[] = [];

      if (upd.title && upd.title !== task.title && !locked.has("title") && task.origin === "auto") {
        patch.title = upd.title; changes.push(`title->${upd.title}`);
      }
      if (upd.poolId !== undefined && upd.poolId !== task.poolId && !locked.has("poolId") && task.origin === "auto" && (upd.poolId === null || validPoolIds.has(upd.poolId))) {
        patch.poolId = upd.poolId;
        const nextPool = upd.poolId ? poolById.get(upd.poolId) : null;
        if (nextPool && !locked.has("repoId") && (!task.repoId || !nextPool.repoIds.includes(task.repoId))) patch.repoId = nextPool.repoIds[0] ?? null;
        changes.push(`pool->${nextPool?.name ?? "inbox"}`);
      }
      if (upd.workType && upd.workType !== task.workType && !locked.has("workType") && task.origin === "auto" && !(task.workType === "bug" && upd.workType !== "bug")) {
        patch.workType = upd.workType; changes.push(`workType->${upd.workType}`);
      }
      let blockReason: string | null = null;
      if (upd.status && upd.status !== task.status && !(upd.status === "done" && deferDoneToBot)) {
        const req = transitionTaskState(task.status, toReconcilerTaskEvent(upd.status), { userLockedStatus: locked.has("status") });
        if (req.allowed && req.changed) {
          if (req.to === "done") blockReason = this.guard.getAutoDoneBlockReason(task, probe);
          if (blockReason) {
            const fb = transitionTaskState(task.status, toReconcilerTaskEvent("doing"), { userLockedStatus: locked.has("status") });
            if (fb.allowed && fb.changed) { patch.status = fb.to; changes.push(`status:${task.status}->${fb.to} (blocked auto-done)`); }
            else changes.push("blocked auto-done (kept doing)");
          } else {
            patch.status = req.to; changes.push(`status:${task.status}->${req.to}`);
          }
        }
      }
      if (upd.snapshot) {
        const merged = mergeSnapshot(task.snapshot, upd.snapshot, probe.git, designIds, nowIso);
        if (merged) { patch.snapshot = merged; changes.push("snapshot updated"); }
      }
      const rawAuto = blockReason ? "" : (upd.autoSummary?.trim() || upd.reason?.trim() || upd.snapshot?.verified?.trim() || upd.snapshot?.completed?.[0]?.trim() || summaryText || "");
      const cleanSummary = sanitizeUserFacingSummary(rawAuto) ?? undefined;
      if (cleanSummary && (Object.keys(patch).length > 0 || Boolean(upd.autoSummary?.trim()))) {
        patch.autoSummary = cleanSummary.slice(0, 300);
        if (!changes.length) changes.push("autoSummary updated");
      }
      if (!Object.keys(patch).length) {
        if (blockReason) actions.push({ entity: "task", id: task.id, title: task.title, action: "skipped", reason: blockReason.slice(0, 300), applied: false });
        continue;
      }

      let appliedFrom: TaskStatus | null = null, appliedTo: TaskStatus | null = null;
      const effectiveReason = (blockReason || upd.reason || cleanSummary || changes.join(", ")).slice(0, 300);
      if (!dryRun) {
        const fresh = (await this.deps.boards.read(task.projectId).catch(() => null))?.items.find(i => i.id === task.id && !i.deletedAt);
        if (!fresh) continue;
        this.guard.stripLockedTaskFields(fresh, patch);
        const candStatus = patch.status as TaskStatus | undefined;
        if (candStatus && candStatus !== fresh.status) {
          const check = transitionTaskState(fresh.status, toReconcilerTaskEvent(candStatus), { userLockedStatus: lockedSetOf(fresh).has("status") });
          if (!check.allowed || !check.changed) delete patch.status;
        }
        if (!Object.keys(patch).length) continue;
        const nextStatus = patch.status as TaskStatus | undefined;
        if (nextStatus && nextStatus !== fresh.status) {
          appliedFrom = fresh.status; appliedTo = nextStatus;
          patch.lastAutoTransition = { from: fresh.status, to: nextStatus, at: nowIso, reason: effectiveReason };
        }
        patch.lastActor = "reconciler";
        patch.reconcileCursor = reconcileCursor;
        const written = await this.deps.boards.write(
          { projectId: fresh.projectId, requestId: `reconcile-upd-${randomUUID()}`, operation: { type: "update", id: fresh.id, expectedRevision: fresh.revision, fields: fieldsSchema.partial().parse(patch) } },
          summaryTxOpt(typeof patch.autoSummary === "string" ? cleanSummary : undefined, probe, (patch.snapshot as TaskSnapshot | undefined) ?? fresh.snapshot, nowIso),
        ).catch(() => null);
        if (!written) continue;
        if (Object.prototype.hasOwnProperty.call(patch, "poolId")) {
          await syncSingleTaskDesignsToPool(this.deps.links, fresh.id, (patch.poolId as string | null | undefined) ?? null, this.env()).catch(() => undefined);
        }
        if (appliedFrom && appliedTo) {
          runOutcome.taskTransitions.push({ projectId: fresh.projectId, itemId: fresh.id, title: (patch.title as string | undefined) ?? fresh.title, from: appliedFrom, to: appliedTo, undoable: true });
          notifyTaskTransition(this.deps, fresh.id, appliedFrom, appliedTo, paseo);
        }
      }
      actions.push({
        entity: "task", id: task.id, title: (patch.title as string | undefined) ?? task.title,
        action: patch.status ? "transitioned" : "updated",
        ...(patch.status ? { from: appliedFrom ?? task.status, to: (appliedTo ?? patch.status) as string } : {}),
        reason: effectiveReason, applied: !dryRun,
      });
    }

    // 3. Guarded design lifecycle & decision convergence updates.
    const designById = new Map(probe.linkedDesigns.map(d => [d.designId, d]));
    for (const upd of plan.designUpdates) {
      const design = designById.get(upd.designId);
      if (!design) continue;
      const { targetState, decisionUpdates, stateWillChange, shouldApply } = this.guard.validateDesignUpdate(design, upd);
      if (!shouldApply) continue;
      const prevState = design.workflow.state;
      const evidence: StateEvidence = {
        ...(turnId ? { turnId } : {}), ...(upd.evidenceQuote ? { quote: upd.evidenceQuote } : {}),
        ...(probe.git?.headCommit ? { commit: probe.git.headCommit } : {}), ...(probe.git ? { filesChanged: probe.git.changedFiles } : {}),
      };
      if (!dryRun) {
        const res = await canvasStore.reconcileDesignWorkflow(
          design.dir, design.slug,
          {
            ...(targetState ? { targetState } : {}), actor: "reconciler", reason: upd.reason, evidence,
            ...(targetState === "delivered" ? { delivery: { ...(probe.git?.headCommit ? { commit: probe.git.headCommit } : {}), ...(probe.git?.branch ? { branch: probe.git.branch } : {}), summary: upd.reason } } : {}),
            decisionUpdates: decisionUpdates.map(du => ({
              decisionId: du.decisionId, status: du.status === "converged" ? "resolved" : du.status,
              ...(du.chosenOptionId !== undefined ? { chosenOptionId: du.chosenOptionId } : {}),
              resolutionNote: du.resolutionNote,
              ...(du.evidenceQuote ? { evidence: { ...evidence, quote: du.evidenceQuote } } : {}),
            })),
            convergeRemainingOpen: Boolean(upd.convergeRemainingOpen && targetState === "delivered"),
          },
          nowIso, design.key, this.env(),
        ).catch(() => null);
        if (!res?.changed) continue;
        if (stateWillChange && targetState) {
          runOutcome.designTransitions.push({ workspaceId: `pn:key:${design.key}`, slug: design.slug, title: design.title, from: prevState, to: targetState, undoable: true });
        }
      }
      actions.push({ entity: "design", id: design.designId, title: design.title, action: stateWillChange ? "transitioned" : "converged", from: prevState, to: targetState ?? prevState, reason: upd.reason, applied: !dryRun });
    }
  }

  async undoTaskTransition(input: { projectId: string; itemId: string; paseo?: Paseo }): Promise<{ ok: true; restoredStatus: TaskStatus }> {
    const task = (await this.deps.boards.read(input.projectId)).items.find(item => item.id === input.itemId && item.deletedAt === null);
    if (!task) throw new Error(`Task not found: ${input.itemId}`);
    if (!task.lastAutoTransition) throw new Error(`Task has no automatic status transition to undo: ${input.itemId}`);
    const restoredStatus: TaskStatus = task.lastAutoTransition.from;
    const lockedFields: LockableTaskField[] = [...new Set([...(task.lockedFields ?? []), "status" as const])];
    await this.deps.boards.write({
      projectId: input.projectId, requestId: `undo-task-transition-${randomUUID()}`,
      operation: { type: "update", id: task.id, expectedRevision: task.revision, fields: { status: restoredStatus, lastAutoTransition: null, lockedFields, lastActor: "user" } },
    });
    if (task.status !== restoredStatus) notifyTaskTransition(this.deps, task.id, task.status, restoredStatus, input.paseo);
    const linkedSpaces = (await this.deps.links.snapshotIndex().catch(() => null))?.spacesByTask.get(task.id) ?? [];
    this.deps.stateBus?.emit([...linkedSpaces, "*"], "board");
    if (input.paseo && linkedSpaces.length > 0) await Promise.all(linkedSpaces.map(wsId => this.syncTaskStats(input.paseo!, wsId)));
    return { ok: true, restoredStatus };
  }

  async syncWorkspaceAfterRun(input: { paseo: Paseo; workspaceId: string; runOutcome: WorkspaceRunOutcome; headCommit?: string; turnId?: string; nowIso: string }): Promise<void> {
    if (input.runOutcome.newSummaryText) {
      await syncWorkspaceMetadataSafe(input.paseo, input.workspaceId, {
        [WORKSPACE_META_KEYS.SUMMARY_DIGEST]: {
          text: input.runOutcome.newSummaryText.slice(0, 400),
          ...(input.turnId ? { turnId: input.turnId } : {}), ...(input.headCommit ? { headCommit: input.headCommit } : {}), at: input.nowIso,
        },
      }).catch(() => undefined);
    }
    await this.syncTaskStats(input.paseo, input.workspaceId);
  }
}
