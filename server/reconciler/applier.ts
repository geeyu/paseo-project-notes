import { randomUUID } from "node:crypto";
import type { StateEvidence } from "../../shared/canvas/design";
import type { ReconcileActionItem } from "../../shared/reconcile";
import {
  INBOX_PROJECT_ID,
  fieldsSchema,
  type LockableTaskField,
  type TaskStatus,
} from "../../shared/schema";
import {
  AGENT_META_KEYS,
  TURN_DIGEST_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
  turnDigestTimelineSchema,
} from "../../shared/space-checklist-schema";
import { t } from "../../shared/text";
import { syncSingleTaskDesignsToPool } from "../admin/board-ops";
import * as canvasStore from "../canvas/store";
import { paseoHostGateway, type PaseoHostGateway } from "../paseo-host-gateway";
import { transitionTaskState, type TaskLifecycleEvent } from "../statechart";
import { syncWorkspaceMetadataSafe, syncWorkspaceTaskStatsMetadata } from "../workspace-sync";
import {
  lockedSetOf,
  mergeSnapshot,
  type Paseo,
  type PoolSummary,
  type ReconcilePlan,
  type ReconcilerDeps,
  type WorkspaceProbe,
  type WorkspaceRunOutcome,
} from "./types";
import type { VerificationGuard } from "./verification";

const MAX_TURN_DIGEST_BYTES = 60_000;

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

/**
 * Applies validated reconciliation plans atomically with optimistic concurrency control,
 * writes undo receipts (`lastAutoTransition`), handles user undo (`undoTaskTransition`),
 * and syncs workspace summary digest / task stats metadata.
 */
export class PlanApplier {
  constructor(
    private readonly deps: ReconcilerDeps,
    private readonly guard: VerificationGuard,
  ) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  async applyPlan(
    probe: WorkspaceProbe,
    plan: ReconcilePlan,
    pools: ReadonlyArray<PoolSummary>,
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
          if (poolId !== null) {
            await syncSingleTaskDesignsToPool(this.deps.links, written.itemId, poolId, this.env()).catch(() => undefined);
          }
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
    const deferTaskDoneToBot = this.guard.shouldDeferDoneToBot(probe, isManual);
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
      if (upd.status && upd.status !== task.status) {
        // P0-4: For bot-managed workers (`paseo-bot` / `trigger-bus`), leave final `done` ownership
        // to TriggerBus while still allowing `doing` transitions, `autoSummary`, and `snapshot` updates.
        if (upd.status === "done" && deferTaskDoneToBot) {
          // Skip automatic `done` transition; TriggerBus remains sole owner of task completion.
        } else {
          const requestedTransition = transitionTaskState(
            task.status,
            toReconcilerTaskEvent(upd.status),
            { userLockedStatus: locked.has("status") },
          );
          if (requestedTransition.allowed && requestedTransition.changed) {
            if (requestedTransition.to === "done") {
              blockReason = this.guard.getAutoDoneBlockReason(task, probe);
            }
            if (blockReason) {
              const fallback = transitionTaskState(
                task.status,
                toReconcilerTaskEvent("doing"),
                { userLockedStatus: locked.has("status") },
              );
              if (fallback.allowed && fallback.changed) {
                patch.status = fallback.to;
                changes.push(`status:${task.status}->${fallback.to} (blocked auto-done)`);
              } else {
                changes.push("blocked auto-done (kept doing)");
              }
            } else {
              patch.status = requestedTransition.to;
              changes.push(`status:${task.status}->${requestedTransition.to}`);
            }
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
        // Re-check locks and statechart invariants on the latest revision so concurrent human edits always win.
        this.guard.stripLockedTaskFields(fresh, patch);
        const candidateStatus = patch.status as TaskStatus | undefined;
        if (candidateStatus && candidateStatus !== fresh.status) {
          const freshTransition = transitionTaskState(
            fresh.status,
            toReconcilerTaskEvent(candidateStatus),
            { userLockedStatus: lockedSetOf(fresh).has("status") },
          );
          if (!freshTransition.allowed || !freshTransition.changed) {
            delete patch.status;
          }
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
        if (Object.prototype.hasOwnProperty.call(patch, "poolId")) {
          const nextPoolId = (patch.poolId as string | null | undefined) ?? null;
          await syncSingleTaskDesignsToPool(this.deps.links, fresh.id, nextPoolId, this.env()).catch(() => undefined);
        }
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
      if (!design) continue;
      const validated = this.guard.validateDesignUpdate(design, upd);
      if (!validated.shouldApply) continue;

      const { targetState, decisionUpdates, stateWillChange } = validated;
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

  /** Syncs Paseo native workspace.metadata so sidebar badges reflect live task stats & digest with 0 polling. */
  async syncWorkspaceAfterRun(input: {
    paseo: Paseo;
    workspaceId: string;
    runOutcome: WorkspaceRunOutcome;
    headCommit?: string;
    turnId?: string;
    nowIso: string;
  }): Promise<void> {
    if (input.runOutcome.newSummaryText) {
      await syncWorkspaceMetadataSafe(input.paseo, input.workspaceId, {
        [WORKSPACE_META_KEYS.SUMMARY_DIGEST]: {
          text: input.runOutcome.newSummaryText.slice(0, 400),
          ...(input.turnId ? { turnId: input.turnId } : {}),
          ...(input.headCommit ? { headCommit: input.headCommit } : {}),
          at: input.nowIso,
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
}

/**
 * Emits idempotent `turn-digest` plugin timeline cards (bounded to 60 KB) and stamps
 * `AGENT_META_KEYS.LAST_DIGEST_TURN` via `PaseoHostGateway`.
 */
export class TurnDigestEmitter {
  private readonly lastDigestTurnByAgent = new Map<string, string>();
  private readonly gateway: PaseoHostGateway;

  constructor(gateway?: PaseoHostGateway) {
    this.gateway = gateway ?? paseoHostGateway;
  }

  async emitIfNeeded(input: {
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
      const metadata = await this.gateway.readAgentMetadata(input.paseo, input.agentId, input.cachedMetadata);
      if (metadata?.[AGENT_META_KEYS.LAST_DIGEST_TURN] === input.turnId) {
        this.rememberDigestTurn(input.agentId, input.turnId);
        return;
      }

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

      const appended = await this.gateway.appendAgentTimeline(input.paseo, input.agentId, {
        id: `turn-digest:${input.turnId}`,
        kind: TURN_DIGEST_TIMELINE_KIND,
        version: 1,
        data,
      });
      if (!appended) return;

      this.rememberDigestTurn(input.agentId, input.turnId);
      await this.gateway.setAgentMetadata(input.paseo, input.agentId, {
        [AGENT_META_KEYS.LAST_DIGEST_TURN]: input.turnId,
      });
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

  clear(): void {
    this.lastDigestTurnByAgent.clear();
  }
}
