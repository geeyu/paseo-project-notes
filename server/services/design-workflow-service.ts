import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  adminDesignTransitionInputSchema,
  type AdminDesignTransitionInput,
} from "../../shared/admin-contract";
import type { DesignLifecycleState } from "../../shared/canvas/design";
import { designRef, parseDesignRef } from "../../shared/links";
import {
  AdminError,
  assertWritableActor,
  isShortUuidPrefix,
  resolveDesign,
  resolveTaskId,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
} from "../admin/read-queries/helpers";
import * as canvasStore from "../canvas/store";
import {
  cleanDesign as cleanDesignFiles,
  renameLibraryDesign,
  setLibraryDesignState,
  updateDesignMeta,
  type CleanDesignResult,
} from "../design-library";
import { deleteDesignMeta } from "../design-library/meta";
import type { LinkStore } from "../links";
import type { TransactionalOutbox } from "../outbox";
import { reportRoot } from "../report";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot } from "../store";
import { openUnifiedDb, registerAfterCommit, withUnifiedTx } from "../unified-db";
import { OUTBOX_KIND_WORKSPACE_SYNC_STATS } from "../workspace-sync";

export interface DesignWorkflowServiceDeps {
  links: LinkStore;
  stateBus?: WorkspaceStateBus;
  outbox?: Pick<TransactionalOutbox, "enqueue">;
  db?: DatabaseSync;
  rootDir?: string;
  env?: Record<string, string | undefined>;
  onHostObserved?: (paseo: unknown, workspaceId?: string | null) => void;
  syncSpaceTaskStats?: (paseo: unknown, workspaceId: string, cwd?: string | null) => void;
}

/**
 * Unified Design Workflow & Catalog Mutation Application Service converging UI (`rpc-design.ts`)
 * and MCP/Agent Admin (`admin/design-ops.ts`), ensuring SQLite `design_records`, `LinkStore`,
 * `stateBus`, and `TransactionalOutbox` `TASK_STATS` projections stay strictly consistent.
 */
export class DesignWorkflowService {
  constructor(private readonly deps: DesignWorkflowServiceDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  private collectDesignSpacesInTx(db: DatabaseSync, ref: string): string[] {
    const spaces = new Set<string>();
    try {
      const directRows = db
        .prepare(
          "SELECT to_id FROM entity_links WHERE relation = 'design_space' AND from_type = 'design' AND from_id = ?",
        )
        .all(ref) as Array<{ to_id: string }>;
      for (const row of directRows) {
        const clean = row.to_id?.trim();
        if (clean && clean !== "*") spaces.add(clean);
      }
      const taskSpaceRows = db
        .prepare(
          `SELECT DISTINCT st.from_id AS ws_id
           FROM entity_links dt
           JOIN entity_links st
             ON st.relation = 'space_task' AND st.to_type = 'task' AND st.to_id = dt.to_id
           WHERE dt.relation = 'design_task' AND dt.from_type = 'design' AND dt.from_id = ?`,
        )
        .all(ref) as Array<{ ws_id: string }>;
      for (const row of taskSpaceRows) {
        const clean = row.ws_id?.trim();
        if (clean && clean !== "*") spaces.add(clean);
      }
    } catch {
      /* ignore if synthetic mock db omits entity_links */
    }
    return [...spaces];
  }

  private emitAndSyncSpaces(
    affectedSpaces: Iterable<string>,
    paseo?: unknown,
    options?: { alreadyEnqueued?: ReadonlySet<string>; alreadyEmitted?: boolean },
  ): void {
    const cleanSpaces = [...new Set([...affectedSpaces].filter(ws => ws && ws !== "*"))];
    const remainingSpaces = cleanSpaces.filter(wsId => !options?.alreadyEnqueued?.has(wsId));
    const shouldEmit = !options?.alreadyEmitted || remainingSpaces.length > 0;

    if (paseo && this.deps.outbox && remainingSpaces.length > 0) {
      for (const wsId of remainingSpaces) this.deps.onHostObserved?.(paseo, wsId);
      try {
        const db = this.deps.db ?? openUnifiedDb(this.deps.rootDir ?? pluginDataRoot(this.env()), this.env());
        withUnifiedTx(db, () => {
          for (const wsId of remainingSpaces) {
            this.deps.outbox!.enqueue(
              OUTBOX_KIND_WORKSPACE_SYNC_STATS,
              { workspaceId: wsId },
              { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
            );
          }
          if (shouldEmit && this.deps.stateBus) {
            registerAfterCommit(db, () => {
              this.deps.stateBus!.emit([...cleanSpaces, "*"], "design");
            });
          }
        });
        return;
      } catch {
        // Fall through to direct emit + fallback stats sync.
      }
    }

    if (shouldEmit) {
      this.deps.stateBus?.emit([...cleanSpaces, "*"], "design");
    }
    if (paseo) {
      for (const wsId of remainingSpaces) this.deps.syncSpaceTaskStats?.(paseo, wsId);
    }
  }

  /** Updates a design's title, lifecycle state, ownership links, and SQLite `design_records` (`designLibraryUpdateMetaRpc`). */
  async updateMeta(input: {
    key: string;
    slug: string;
    poolId?: string | null;
    noteId?: string | null;
    taskIds?: string[];
    title?: string;
    lifecycleState?: DesignLifecycleState;
    archived?: boolean | null;
    paseo?: unknown;
  }) {
    const env = this.env();
    const { key, slug, poolId, noteId, taskIds, title, lifecycleState, archived, paseo } = input;
    const renamed = title !== undefined ? await renameLibraryDesign(key, slug, title, env) : null;
    const state = lifecycleState !== undefined ? await setLibraryDesignState(key, slug, lifecycleState, env) : null;
    const ref = designRef(key, slug);
    if (taskIds !== undefined) await this.deps.links.setDesignTasks(ref, taskIds, "primary");
    else if (noteId !== undefined) await this.deps.links.setDesignTasks(ref, noteId ? [noteId] : [], "primary");
    const effectiveNoteId = taskIds !== undefined ? (taskIds[0] ?? null) : noteId;
    const meta = await updateDesignMeta(
      key,
      slug,
      {
        ...(poolId !== undefined ? { poolId } : {}),
        ...(effectiveNoteId !== undefined ? { noteId: effectiveNoteId } : {}),
        ...(archived !== undefined ? { archived } : {}),
      },
      env,
    );

    const enqueuedInTx = new Set<string>();
    const txSpaces = new Set<string>();
    let emittedInTx = false;
    if (poolId !== undefined) {
      const inTx = (db: DatabaseSync) => {
        const cleanSpaces = this.collectDesignSpacesInTx(db, ref);
        for (const wsId of cleanSpaces) txSpaces.add(wsId);
        if (paseo && this.deps.outbox && cleanSpaces.length > 0) {
          for (const wsId of cleanSpaces) {
            this.deps.onHostObserved?.(paseo, wsId);
            this.deps.outbox.enqueue(
              OUTBOX_KIND_WORKSPACE_SYNC_STATS,
              { workspaceId: wsId },
              { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
            );
            enqueuedInTx.add(wsId);
          }
        }
        if (this.deps.stateBus) {
          registerAfterCommit(db, () => {
            emittedInTx = true;
            this.deps.stateBus!.emit([...cleanSpaces, "*"], "design");
          });
        }
      };
      if (poolId) {
        await this.deps.links.link(
          { relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: poolId },
          { inTx },
        );
      } else {
        await this.deps.links.unlink(
          { relation: "design_project", fromType: "design", fromId: ref },
          { inTx },
        );
      }
    }

    const linkIdx = await this.deps.links.snapshotIndex().catch(() => null);
    const affectedSpaces = new Set<string>([...txSpaces, ...(linkIdx?.spacesByDesign.get(ref) ?? [])]);
    for (const taskLink of linkIdx?.tasksByDesign.get(ref) ?? []) {
      for (const wsId of linkIdx?.spacesByTask.get(taskLink.taskId) ?? []) affectedSpaces.add(wsId);
    }
    this.emitAndSyncSpaces(affectedSpaces, paseo, {
      alreadyEnqueued: enqueuedInTx,
      alreadyEmitted: emittedInTx,
    });
    return {
      key,
      slug,
      ...(renamed ? { title: renamed.title } : {}),
      ...(state ? { lifecycleState: state.state } : {}),
      ...(taskIds !== undefined ? { taskIds } : {}),
      ...meta,
    };
  }

  /**
   * Cleans a design (or entire key folder) from disk, deletes its SQLite `design_records` via
   * `deleteDesignMeta`, removes `LinkStore` edges, logs audit trail, emits `stateBus`, and refreshes `TASK_STATS`.
   */
  async cleanDesign(input: {
    key: string;
    slug?: string;
    paseo?: unknown;
  }): Promise<CleanDesignResult> {
    const env = this.env();
    const { key, slug, paseo } = input;

    // Capture affected Spaces BEFORE removing LinkStore edges so subscribers & TASK_STATS stay consistent.
    const linkIdx = await this.deps.links.snapshotIndex().catch(() => null);
    const affectedSpaces = new Set<string>();
    const collectSpacesForRef = (ref: string) => {
      for (const wsId of linkIdx?.spacesByDesign.get(ref) ?? []) affectedSpaces.add(wsId);
      for (const taskLink of linkIdx?.tasksByDesign.get(ref) ?? []) {
        for (const wsId of linkIdx?.spacesByTask.get(taskLink.taskId) ?? []) affectedSpaces.add(wsId);
      }
    };
    if (slug) {
      collectSpacesForRef(designRef(key, slug));
    } else if (linkIdx) {
      const prefix = `${key}/`;
      for (const ref of linkIdx.spacesByDesign.keys()) {
        if (ref.startsWith(prefix)) collectSpacesForRef(ref);
      }
      for (const ref of linkIdx.tasksByDesign.keys()) {
        if (ref.startsWith(prefix)) collectSpacesForRef(ref);
      }
    }

    const result = await cleanDesignFiles(key, slug, { env });

    const cleanSpaces = [...new Set([...affectedSpaces].filter(ws => ws && ws !== "*"))];
    const enqueuedInTx = new Set<string>();
    let emittedInTx = false;
    const enqueueCleanInTx = (db: DatabaseSync) => {
      if (paseo && this.deps.outbox && cleanSpaces.length > 0) {
        for (const wsId of cleanSpaces) {
          this.deps.onHostObserved?.(paseo, wsId);
          this.deps.outbox.enqueue(
            OUTBOX_KIND_WORKSPACE_SYNC_STATS,
            { workspaceId: wsId },
            { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
          );
          enqueuedInTx.add(wsId);
        }
      }
      if (this.deps.stateBus) {
        registerAfterCommit(db, () => {
          emittedInTx = true;
          this.deps.stateBus!.emit([...cleanSpaces, "*"], "design");
        });
      }
    };

    // Remove SQLite `design_records` rows and `LinkStore` edges for cleaned designs.
    if (slug) {
      const ref = designRef(key, slug);
      await deleteDesignMeta(key, slug, env).catch(() => undefined);
      await this.deps.links.unlink({ toType: "design", toId: ref }).catch(() => undefined);
      await this.deps.links.unlink({ fromType: "design", fromId: ref }, { inTx: enqueueCleanInTx }).catch(() => undefined);
    } else {
      await deleteDesignMeta(key, undefined, env).catch(() => undefined);
      const removedRefs = result.removed.filter(p => p.includes("/") && !p.includes("/.trash/"));
      for (let i = 0; i < removedRefs.length; i += 1) {
        const removedPath = removedRefs[i]!;
        const parsed = parseDesignRef(removedPath);
        if (parsed) {
          await deleteDesignMeta(parsed.key, parsed.slug, env).catch(() => undefined);
        }
        await this.deps.links.unlink({ toType: "design", toId: removedPath }).catch(() => undefined);
        await this.deps.links
          .unlink(
            { fromType: "design", fromId: removedPath },
            i === removedRefs.length - 1 ? { inTx: enqueueCleanInTx } : undefined,
          )
          .catch(() => undefined);
      }
    }

    if (result.removed.length) {
      const root = reportRoot(env);
      const line = JSON.stringify({
        at: new Date().toISOString(),
        key,
        ...(slug ? { slug } : {}),
        removed: result.removed,
        commit: result.commit,
      });
      await mkdir(root, { recursive: true })
        .then(() => appendFile(path.join(root, "design-library-clean.log"), `${line}\n`, "utf8"))
        .catch(() => undefined);
    }

    this.emitAndSyncSpaces(affectedSpaces, paseo, {
      alreadyEnqueued: enqueuedInTx,
      alreadyEmitted: emittedInTx,
    });
    return result;
  }

  /** Executes an agent/MCP `design_transition` action with unified notifications & `TASK_STATS` sync. */
  async transitionAdminDesign(
    runtime: AdminRuntime,
    raw: AdminDesignTransitionInput,
    ctx: AdminContext = {},
  ) {
    assertWritableActor(ctx, "designs");
    const input = adminDesignTransitionInputSchema.parse(raw);
    const resolved = await resolveDesign(runtime, input.designId, ctx);
    const ts = runtime.now();
    const nowIso = new Date(ts).toISOString();

    let resolvedTaskId = input.taskId;
    if (resolvedTaskId && isShortUuidPrefix(resolvedTaskId)) {
      const hit = await resolveTaskId(runtime.boards, resolvedTaskId, { includeDeleted: false }).catch(err => {
        if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
        return null;
      });
      if (hit) resolvedTaskId = hit.item.id;
    }

    const notify = async () => {
      const linkIndex = await runtime.links.snapshotIndex().catch(() => null);
      const affected = new Set<string>();
      if (ctx.workspaceId && ctx.workspaceId !== "*") affected.add(ctx.workspaceId);
      for (const wsId of linkIndex?.spacesByDesign.get(resolved.designId) ?? []) {
        if (wsId && wsId !== "*") affected.add(wsId);
      }
      for (const taskLink of linkIndex?.tasksByDesign.get(resolved.designId) ?? []) {
        for (const wsId of linkIndex?.spacesByTask.get(taskLink.taskId) ?? []) {
          if (wsId && wsId !== "*") affected.add(wsId);
        }
      }
      const adminOutbox = runtime.outbox ?? this.deps.outbox;
      const adminStateBus = runtime.stateBus ?? this.deps.stateBus;
      const observeHost = runtime.onHostObserved ?? this.deps.onHostObserved;
      const cleanAffected = [...affected];
      if (ctx.paseo && adminOutbox && cleanAffected.length > 0) {
        for (const wsId of cleanAffected) observeHost?.(ctx.paseo, wsId);
        try {
          const db = this.deps.db ?? openUnifiedDb(this.deps.rootDir ?? pluginDataRoot(runtime.env), runtime.env);
          withUnifiedTx(db, () => {
            for (const wsId of cleanAffected) {
              adminOutbox.enqueue(
                OUTBOX_KIND_WORKSPACE_SYNC_STATS,
                { workspaceId: wsId, ...(ctx.workspaceId === wsId && ctx.cwd ? { cwd: ctx.cwd } : {}) },
                { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
              );
            }
            if (adminStateBus) {
              registerAfterCommit(db, () => {
                adminStateBus.emit([...cleanAffected, "*"], "design");
              });
            }
          });
          return;
        } catch {
          // Fall through to direct emit + triggerTaskStatsSync fallback.
        }
      }
      adminStateBus?.emit(cleanAffected.length > 0 ? [...cleanAffected, "*"] : "*", "design");
      triggerTaskStatsSync(runtime, ctx, cleanAffected);
    };

    if (input.action === "submit_review") {
      const workflow = await canvasStore.submitReview(resolved.dir, resolved.slug, nowIso, resolved.key, runtime.env);
      const snap = await canvasStore
        .captureRevisionSnapshot(resolved.dir, resolved.slug, { trigger: "review", now: ts }, resolved.key, runtime.env)
        .catch(() => null);
      await notify();
      return {
        designId: resolved.designId,
        state: workflow.state,
        workflow,
        ...(snap ? { revisionSnapshotId: snap.id } : {}),
      };
    }
    if (input.action === "start_revision") {
      const workflow = await canvasStore.startRevision(
        resolved.dir,
        resolved.slug,
        input.reason,
        nowIso,
        resolved.key,
        runtime.env,
      );
      await notify();
      return { designId: resolved.designId, state: workflow.state, workflow };
    }
    if (input.action === "start_implementing") {
      const res = await canvasStore.reconcileDesignWorkflow(
        resolved.dir,
        resolved.slug,
        {
          targetState: "implementing",
          actor: "agent",
          reason: input.reason || input.summary || "Started implementation",
          evidence: {
            ...(input.commit ? { commit: input.commit } : {}),
            ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
          },
          ...(input.force ? { force: true } : {}),
        },
        nowIso,
        resolved.key,
        runtime.env,
      );
      if (!res.changed && res.workflow.userLockedState && !input.force && res.workflow.state !== "implementing") {
        throw new AdminError(
          "FORBIDDEN_AGENT_ACTION",
          `Design ${resolved.designId} state was locked by the user; pass force=true only on explicit user instruction`,
        );
      }
      await notify();
      return { designId: resolved.designId, state: res.workflow.state, workflow: res.workflow };
    }
    if (input.action === "mark_delivered") {
      const res = await canvasStore.reconcileDesignWorkflow(
        resolved.dir,
        resolved.slug,
        {
          targetState: "delivered",
          actor: "agent",
          reason: input.summary || input.reason || "Design implemented and verified",
          evidence: {
            ...(input.commit ? { commit: input.commit } : {}),
            ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
          },
          delivery: {
            ...(input.commit ? { commit: input.commit } : {}),
            ...(input.branch ? { branch: input.branch } : {}),
            ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
            summary: input.summary || input.reason || "Design implemented and delivered",
          },
          convergeRemainingOpen: input.convergeOpenDecisions !== false,
          ...(input.force ? { force: true } : {}),
        },
        nowIso,
        resolved.key,
        runtime.env,
      );
      if (!res.changed && res.workflow.userLockedState && !input.force && res.workflow.state !== "delivered") {
        throw new AdminError(
          "FORBIDDEN_AGENT_ACTION",
          `Design ${resolved.designId} state was locked by the user; pass force=true only on explicit user instruction`,
        );
      }
      await notify();
      return {
        designId: resolved.designId,
        state: res.workflow.state,
        workflow: res.workflow,
        settledDecisionIds: res.settledDecisionIds,
      };
    }

    const archived = input.action === "archive";
    const meta = await updateDesignMeta(resolved.key, resolved.slug, { archived }, runtime.env);
    await notify();
    return { designId: resolved.designId, archived: Boolean(meta.archived) };
  }
}
