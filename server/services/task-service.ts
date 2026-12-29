import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { pmTaskInputSchema, type PmTaskInput } from "../../shared/admin-contract";
import {
  INBOX_PROJECT_ID,
  fieldsSchema,
  type BoardItem,
  type BoardSnapshot,
  type LockableTaskField,
  type WriteBoardInput,
} from "../../shared/schema";
import {
  computeDemoteParent,
  computePromoteParent,
  defaultWorkNodeCompare,
  wouldCreateCycle,
} from "../../shared/tree";
import {
  assertRawChildrenBounds,
  buildMergedSnapshot,
  deriveChildRequestId,
  MAX_BOARD_ITEMS,
  normalizeNullableId,
  notifyTaskTransition,
  syncSingleTaskDesignsToPool,
} from "../admin/board-ops/helpers";
import {
  AdminError,
  allItems,
  assertWritableActor,
  resolveDesign,
  resolveTaskId,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
  type TaskTransitionEvent,
} from "../admin/read-queries/helpers";
import { ensureSpaceProject } from "../auto-project";
import { updateDesignMeta } from "../design-library";
import type { LinkStore } from "../links";
import type { TransactionalOutbox } from "../outbox";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot, type BoardStore, type BoardWriteOptions } from "../store";
import type { TaxonomyStore } from "../taxonomy";
import { openUnifiedDb, registerAfterCommit, withUnifiedTx } from "../unified-db";
import {
  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
  syncWorkspaceTaskStatsMetadata,
  type PaseoWorkspaceSyncHost,
} from "../workspace-sync";

export interface MutateTaskResult {
  task: BoardItem | undefined;
  replayed: boolean;
  linkedDesigns?: string[];
  createdChildren?: BoardItem[];
  previousParentId?: string | null;
  parentId?: string | null;
  changed?: boolean;
}

export interface TaskServiceDeps {
  boards: BoardStore;
  links: LinkStore;
  taxonomy?: TaxonomyStore;
  launches?: {
    records?(options?: { itemId?: string; workspaceId?: string }): Promise<{
      records: ReadonlyArray<{ workspaceId?: string | null; itemId?: string | null }>;
    }>;
    taskIdsForWorkspace?(wsId: string): Promise<string[]>;
  };
  designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  stateBus?: WorkspaceStateBus;
  outbox?: Pick<TransactionalOutbox, "enqueue">;
  db?: DatabaseSync;
  rootDir?: string;
  env?: Record<string, string | undefined>;
  onHostObserved?: (paseo: unknown, workspaceId?: string | null) => void;
  syncSpaceTaskStats?: (paseo: unknown, workspaceId: string, cwd?: string | null) => void;
  onTaskDone?: (itemId: string) => Promise<void>;
  onTaskTransition?: (event: TaskTransitionEvent) => void | Promise<void>;
}

export interface ExecuteBoardWriteOptions extends BoardWriteOptions {
  paseo?: unknown;
  originRequestId?: string;
  previousItem?: BoardItem | null;
  extraWorkspaceIds?: Iterable<string | null | undefined>;
}

export interface ExecuteBoardWriteResult {
  board: BoardSnapshot;
  itemId: string;
  replayed: boolean;
  item: BoardItem | null;
  previous: BoardItem | null;
  affectedSpaces: string[];
}

/**
 * Unified Task Application Service converging all three mutation tracks:
 * UI RPC (`writeBoardRpc`), MCP/Agent Admin (`pm_task`), and legacy CLI commands (`add`/`update`/`done`/`delete`/`restore`).
 */
export class TaskService {
  constructor(private readonly deps: TaskServiceDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  private collectTaskSpacesInTx(
    db: DatabaseSync,
    itemId: string,
    extraWorkspaceIds?: Iterable<string | null | undefined>,
  ): string[] {
    const spaces = new Set<string>();
    for (const rawId of extraWorkspaceIds ?? []) {
      const clean = rawId?.trim();
      if (clean && clean !== "*") spaces.add(clean);
    }
    if (itemId) {
      try {
        const linkRows = db
          .prepare(
            "SELECT from_id FROM entity_links WHERE relation = 'space_task' AND to_type = 'task' AND to_id = ?",
          )
          .all(itemId) as Array<{ from_id: string }>;
        for (const row of linkRows) {
          const clean = row.from_id?.trim();
          if (clean && clean !== "*") spaces.add(clean);
        }
      } catch {
        /* ignore if synthetic mock db omits entity_links */
      }
      try {
        const runRows = db
          .prepare("SELECT DISTINCT workspace_id FROM execution_runs WHERE item_id = ? AND workspace_id IS NOT NULL")
          .all(itemId) as Array<{ workspace_id: string }>;
        for (const row of runRows) {
          const clean = row.workspace_id?.trim();
          if (clean && clean !== "*") spaces.add(clean);
        }
      } catch {
        /* ignore if synthetic mock db omits execution_runs */
      }
    }
    return [...spaces];
  }

  private scheduleStatsAndEmit(
    affectedSpaces: readonly string[],
    paseo: unknown,
    originRequestId?: string,
    options?: { alreadyEnqueued?: ReadonlySet<string>; alreadyEmitted?: boolean },
  ): void {
    const cleanSpaces = [...new Set(affectedSpaces.filter(ws => ws && ws !== "*"))];
    const remainingSpaces = cleanSpaces.filter(wsId => !options?.alreadyEnqueued?.has(wsId));
    const shouldEmit = !options?.alreadyEmitted || remainingSpaces.length > 0;
    const meta = originRequestId ? { originRequestId } : undefined;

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
              this.deps.stateBus!.emit([...cleanSpaces, "*"], "board", meta);
            });
          }
        });
        return;
      } catch {
        // Fall through to direct emit + fallback stats sync if outbox is unavailable during teardown.
      }
    }

    if (shouldEmit) {
      this.deps.stateBus?.emit([...cleanSpaces, "*"], "board", meta);
    }
    if (!paseo || remainingSpaces.length === 0) return;
    if (this.deps.syncSpaceTaskStats) {
      for (const wsId of remainingSpaces) this.deps.syncSpaceTaskStats(paseo, wsId);
      return;
    }
    for (const wsId of remainingSpaces) {
      void syncWorkspaceTaskStatsMetadata({
        paseo: paseo as PaseoWorkspaceSyncHost,
        workspaceId: wsId,
        boards: this.deps.boards,
        links: this.deps.links,
        ...(this.deps.launches ? { launches: this.deps.launches } : {}),
        ...(this.deps.designs ? { designs: this.deps.designs } : {}),
      }).catch(() => undefined);
    }
  }

  private async dispatchTaskTransition(event: TaskTransitionEvent): Promise<void> {
    if (this.deps.onTaskTransition) {
      try {
        await Promise.resolve(this.deps.onTaskTransition(event));
      } catch {
        // Lifecycle hooks must never fail an already-committed board write.
      }
      return;
    }
    if (
      !event.deleted
      && !event.restored
      && event.previousStatus !== event.nextStatus
      && event.nextStatus === "done"
    ) {
      await this.deps.onTaskDone?.(event.itemId).catch(() => undefined);
    }
  }

  /**
   * Authoritative low-level board write entry point backing UI `writeBoardRpc` and legacy CLI
   * (`add` / `update` / `done` / `delete` / `restore`) with unified lock enforcement, design pool
   * alignment, lifecycle / design `delivered` convergence, `stateBus`, and Transactional Outbox sync.
   */
  async writeBoard(
    input: WriteBoardInput,
    options: ExecuteBoardWriteOptions = {},
  ): Promise<ExecuteBoardWriteResult> {
    const targetId = "id" in input.operation ? input.operation.id : null;
    const needsBeforeDiff =
      options.previousItem === undefined
      && targetId !== null
      && input.operation.type !== "purge"
      && input.operation.type !== "repairHistory";
    const previous = options.previousItem !== undefined
      ? options.previousItem
      : needsBeforeDiff
        ? ((await this.deps.boards.getItem(targetId).catch(() => null))?.item ?? null)
        : null;

    const originRequestId = options.originRequestId ?? input.requestId;
    const meta = originRequestId ? { originRequestId } : undefined;
    const enqueuedInTx = new Set<string>();
    const txAffectedSpaces = new Set<string>();
    let emittedInTx = false;

    const result = await this.deps.boards.write(input, {
      ...(options.deriveUserLocks !== undefined ? { deriveUserLocks: options.deriveUserLocks } : {}),
      ...(options.clearAutoTransitionOnStatus !== undefined
        ? { clearAutoTransitionOnStatus: options.clearAutoTransitionOnStatus }
        : {}),
      ...(options.compact !== undefined ? { compact: options.compact } : {}),
      ...(options.force !== undefined ? { force: options.force } : {}),
      inTx: (db, txResult) => {
        const cleanSpaces = this.collectTaskSpacesInTx(db, txResult.itemId, options.extraWorkspaceIds);
        for (const wsId of cleanSpaces) txAffectedSpaces.add(wsId);
        if (options.paseo && this.deps.outbox && cleanSpaces.length > 0) {
          for (const wsId of cleanSpaces) {
            this.deps.onHostObserved?.(options.paseo, wsId);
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
            this.deps.stateBus!.emit([...cleanSpaces, "*"], "board", meta);
          });
        }
        options.inTx?.(db, txResult);
      },
    });

    const current = result.item ?? result.board.items.find(item => item.id === result.itemId) ?? null;

    if (!result.replayed && current && current.kind === "task") {
      if (previous) {
        if ((previous.poolId ?? null) !== (current.poolId ?? null)) {
          await syncSingleTaskDesignsToPool(
            this.deps.links,
            current.id,
            current.poolId ?? null,
            this.env(),
          ).catch(() => undefined);
        }
        if (!previous.deletedAt && current.deletedAt) {
          await this.dispatchTaskTransition({
            itemId: current.id,
            previousStatus: previous.status,
            nextStatus: current.status,
            deleted: true,
            ...(options.paseo ? { paseo: options.paseo as PaseoWorkspaceSyncHost } : {}),
          });
        } else if (previous.deletedAt && !current.deletedAt) {
          await this.dispatchTaskTransition({
            itemId: current.id,
            previousStatus: previous.status,
            nextStatus: current.status,
            restored: true,
            ...(options.paseo ? { paseo: options.paseo as PaseoWorkspaceSyncHost } : {}),
          });
        } else if (!current.deletedAt && previous.status !== current.status) {
          await this.dispatchTaskTransition({
            itemId: current.id,
            previousStatus: previous.status,
            nextStatus: current.status,
            ...(options.paseo ? { paseo: options.paseo as PaseoWorkspaceSyncHost } : {}),
          });
        }
      } else if (input.operation.type === "create" && current.status === "done") {
        await this.dispatchTaskTransition({
          itemId: current.id,
          previousStatus: "todo",
          nextStatus: "done",
          ...(options.paseo ? { paseo: options.paseo as PaseoWorkspaceSyncHost } : {}),
        });
      }
    }

    const [linkIdx, launchRes] = await Promise.all([
      this.deps.links.snapshotIndex().catch(() => null),
      this.deps.launches?.records
        ? this.deps.launches.records({ itemId: result.itemId }).catch(() => ({ records: [] }))
        : Promise.resolve({ records: [] }),
    ]);
    const affected = new Set<string>(txAffectedSpaces);
    for (const wsId of linkIdx?.spacesByTask.get(result.itemId) ?? []) affected.add(wsId);
    for (const rec of launchRes.records) {
      if (rec.workspaceId) affected.add(rec.workspaceId);
    }
    for (const wsId of options.extraWorkspaceIds ?? []) {
      if (wsId && wsId !== "*") affected.add(wsId);
    }
    const affectedSpaces = [...affected];

    if (!result.replayed) {
      this.scheduleStatsAndEmit(affectedSpaces, options.paseo, originRequestId, {
        alreadyEnqueued: enqueuedInTx,
        alreadyEmitted: emittedInTx,
      });
    }

    return {
      board: result.board,
      itemId: result.itemId,
      replayed: result.replayed,
      item: current,
      previous,
      affectedSpaces,
    };
  }

  /**
   * Authoritative high-level WorkNode mutation entry point backing `pm_task` (MCP / Agent / Admin CLI).
   */
  async mutateAdminTask(
    runtime: AdminRuntime,
    raw: PmTaskInput,
    ctx: AdminContext = {},
  ): Promise<MutateTaskResult> {
    if (raw && typeof raw === "object" && (raw as { action?: unknown }).action === "create") {
      assertRawChildrenBounds((raw as { children?: unknown }).children);
    }
    const input = pmTaskInputSchema.parse(raw);
    const requestId = input.requestId ?? `admin-${randomUUID()}`;
    const actor = ctx.agentId ? ("agent" as const) : ("user" as const);
    const nowIso = new Date(runtime.now()).toISOString();
    assertWritableActor(ctx, "project tasks");

    const adminOutbox = runtime.outbox ?? this.deps.outbox;
    const adminStateBus = runtime.stateBus ?? this.deps.stateBus;
    const observeHost = runtime.onHostObserved ?? this.deps.onHostObserved;

    if (input.action === "create") {
      let parentTask: BoardItem | null = null;
      if (input.parentId) {
        const resolvedParent = await resolveTaskId(runtime.boards, input.parentId, { includeDeleted: false });
        if (resolvedParent.item.kind !== "task") {
          throw new AdminError("NOT_FOUND", `Parent task not found: ${input.parentId}`);
        }
        parentTask = resolvedParent.item;
      }

      let tax = await runtime.taxonomy.read().catch(() => null);
      let poolId: string | null = null;
      if (input.projectId !== undefined) {
        const normalized = normalizeNullableId(input.projectId);
        poolId = !normalized || normalized === "unassigned" ? null : normalized;
        if (poolId && tax && !tax.pools.some(p => p.id === poolId)) {
          throw new AdminError(
            "VALIDATION_ERROR",
            `Unknown project/pool id: ${poolId}. Valid ids: ${tax.pools.map(p => p.id).join(", ")}`,
          );
        }
      } else if (parentTask?.poolId) {
        poolId = parentTask.poolId;
      } else if (ctx.workspaceId) {
        poolId = await runtime.links.spaceProjectOf(ctx.workspaceId).catch(() => null);
        if (!poolId) {
          const live = await runtime.loadWorkspaces().catch(() => []);
          const hit = live.find(
            w => w.workspaceId === ctx.workspaceId && w.status !== "internal" && w.status !== "archived",
          );
          const ensured = await ensureSpaceProject(
            {
              taxonomy: runtime.taxonomy,
              links: runtime.links,
              boards: runtime.boards,
              ...(runtime.launches ? { launches: runtime.launches } : {}),
              stateBus: runtime.stateBus,
              env: runtime.env,
            },
            {
              workspaceId: ctx.workspaceId,
              repoId: hit?.projectId ?? input.repoId ?? null,
              workspaceName: hit?.name ?? null,
              cwd: ctx.cwd ?? hit?.cwd ?? null,
              confidence: "high",
              migrateSpaceTasks: false,
              agentId: ctx.agentId ?? null,
              emitCard: Boolean(ctx.paseo),
              paseo: ctx.paseo,
            },
          ).catch(() => null);
          if (ensured?.poolId) {
            poolId = ensured.poolId;
            tax = await runtime.taxonomy.read().catch(() => tax);
          }
        }
      }

      let repoId = (input.repoId !== undefined ? normalizeNullableId(input.repoId) : null) ?? parentTask?.repoId ?? null;
      if (!repoId && poolId) {
        const pool = tax?.pools.find(p => p.id === poolId);
        repoId = pool?.repoIds[0] ?? null;
      }

      const rootSnapshot = buildMergedSnapshot(null, input.snapshot, nowIso, actor);
      const boardProjectId = parentTask ? parentTask.projectId : INBOX_PROJECT_ID;
      const fields = fieldsSchema.parse({
        kind: "task",
        title: input.title,
        body: input.body,
        status: input.status,
        priority: input.priority,
        pinned: input.pinned,
        due: input.due ?? null,
        tags: input.tags ?? [],
        parentId: parentTask ? parentTask.id : null,
        poolId,
        repoId,
        workType: input.workType,
        lastActor: actor,
        ...(input.autoSummary !== undefined ? { autoSummary: input.autoSummary } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
        ...(rootSnapshot !== undefined ? { snapshot: rootSnapshot } : {}),
      });

      type ParsedChildNode = NonNullable<typeof input.children>[number] & { children?: ParsedChildNode[] };
      const countParsedNodes = (nodes: readonly ParsedChildNode[] | undefined): number => {
        if (!nodes?.length) return 0;
        let count = 0;
        for (const node of nodes) count += 1 + countParsedNodes(node.children);
        return count;
      };
      const totalNodes = 1 + countParsedNodes(input.children as readonly ParsedChildNode[] | undefined);
      const isReplayedRoot = typeof runtime.boards.hasReceipt === "function"
        ? await runtime.boards.hasReceipt(boardProjectId, requestId).catch(() => false)
        : false;
      if (!isReplayedRoot) {
        const currentBoard = await runtime.boards.read(boardProjectId);
        if (currentBoard.items.length + totalNodes > MAX_BOARD_ITEMS) {
          throw new AdminError(
            "VALIDATION_ERROR",
            `Board "${boardProjectId}" has ${currentBoard.items.length} items; creating ${totalNodes} task(s) would exceed the ${MAX_BOARD_ITEMS}-item board limit`,
          );
        }
      }

      const uniqueDesignRefs = new Set<string>(input.linkDesignIds ?? []);
      const collectChildDesignRefs = (nodes: readonly ParsedChildNode[] | undefined) => {
        if (!nodes?.length) return;
        for (const node of nodes) {
          for (const ref of node.linkDesignIds ?? []) uniqueDesignRefs.add(ref);
          collectChildDesignRefs(node.children);
        }
      };
      collectChildDesignRefs(input.children as readonly ParsedChildNode[] | undefined);
      const resolvedDesignMap = new Map<string, Awaited<ReturnType<typeof resolveDesign>>>();
      await Promise.all(
        [...uniqueDesignRefs].map(async arg => {
          resolvedDesignMap.set(arg, await resolveDesign(runtime, arg, ctx));
        }),
      );

      const shouldBindSpace = Boolean(ctx.workspaceId) && (input.bindCurrentSpace ?? true);
      const hasChildren = Boolean(input.children?.length);
      let emittedRootInTx = false;
      let enqueuedSpaceStatsInTx = false;

      const written = await runtime.boards.write(
        {
          projectId: boardProjectId,
          requestId,
          operation: { type: "create", fields },
        },
        !shouldBindSpace && !hasChildren && adminStateBus
          ? {
              inTx: db => {
                registerAfterCommit(db, () => {
                  emittedRootInTx = true;
                  adminStateBus.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
                });
              },
            }
          : undefined,
      );
      const linkedDesigns: string[] = [];
      for (const arg of input.linkDesignIds ?? []) {
        const resolved = resolvedDesignMap.get(arg)!;
        await runtime.links.link({
          relation: "design_task",
          fromType: "design",
          fromId: resolved.designId,
          toType: "task",
          toId: written.itemId,
          role: "primary",
        });
        await updateDesignMeta(
          resolved.key,
          resolved.slug,
          { noteId: written.itemId, ...(poolId ? { poolId } : {}) },
          runtime.env,
        ).catch(() => undefined);
        linkedDesigns.push(resolved.designId);
      }

      if (shouldBindSpace && ctx.workspaceId) {
        const cleanWsId = ctx.workspaceId.trim();
        const indexBefore = await runtime.links.snapshotIndex().catch(() => null);
        const existingSpaceTaskIds = (indexBefore?.tasksBySpace.get(ctx.workspaceId) ?? []).filter(
          id => id !== written.itemId,
        );
        const shouldSyncDesigns = input.syncDesigns !== undefined
          ? input.syncDesigns
          : existingSpaceTaskIds.length === 0;
        if (shouldSyncDesigns) {
          const synced = await runtime.links.syncSpaceToTask(ctx.workspaceId, written.itemId);
          for (const id of synced.syncedDesignIds) if (!linkedDesigns.includes(id)) linkedDesigns.push(id);
        } else {
          await runtime.links.link(
            {
              relation: "space_task",
              fromType: "space",
              fromId: ctx.workspaceId,
              toType: "task",
              toId: written.itemId,
            },
            {
              inTx: db => {
                if (ctx.paseo && adminOutbox && cleanWsId && cleanWsId !== "*") {
                  observeHost?.(ctx.paseo, cleanWsId);
                  adminOutbox.enqueue(
                    OUTBOX_KIND_WORKSPACE_SYNC_STATS,
                    { workspaceId: cleanWsId, ...(ctx.cwd ? { cwd: ctx.cwd } : {}) },
                    { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${cleanWsId}`, db },
                  );
                  enqueuedSpaceStatsInTx = true;
                }
                if (!hasChildren && adminStateBus) {
                  registerAfterCommit(db, () => {
                    emittedRootInTx = true;
                    adminStateBus.emit([cleanWsId, "*"], "board");
                  });
                }
              },
            },
          );
        }
      }

      const item = written.board.items.find(i => i.id === written.itemId)!;
      const createdChildren: BoardItem[] = [];
      const createSubtree = async (
        nodes: readonly ParsedChildNode[] | undefined,
        parentId: string,
        pathPrefix: string,
      ) => {
        if (!nodes?.length) return;
        for (let idx = 0; idx < nodes.length; idx += 1) {
          const child = nodes[idx]!;
          const childPath = pathPrefix ? `${pathPrefix}.${idx}` : `${idx}`;
          const childSnapshot = buildMergedSnapshot(null, child.snapshot, nowIso, actor);
          const childFields = fieldsSchema.parse({
            kind: "task",
            title: child.title,
            body: child.body,
            status: child.status,
            priority: child.priority,
            pinned: child.pinned,
            due: child.due ?? null,
            tags: child.tags ?? [],
            parentId,
            poolId,
            repoId,
            workType: child.workType,
            lastActor: actor,
            ...(child.autoSummary !== undefined ? { autoSummary: child.autoSummary } : {}),
            ...(input.origin ? { origin: input.origin } : {}),
            ...(childSnapshot !== undefined ? { snapshot: childSnapshot } : {}),
          });
          const childWritten = await runtime.boards.write({
            projectId: boardProjectId,
            requestId: deriveChildRequestId(requestId, childPath),
            operation: { type: "create", fields: childFields },
          });
          for (const arg of child.linkDesignIds ?? []) {
            const resolved = resolvedDesignMap.get(arg)!;
            await runtime.links.link({
              relation: "design_task",
              fromType: "design",
              fromId: resolved.designId,
              toType: "task",
              toId: childWritten.itemId,
              role: "primary",
            });
            await updateDesignMeta(
              resolved.key,
              resolved.slug,
              { noteId: childWritten.itemId, ...(poolId ? { poolId } : {}) },
              runtime.env,
            ).catch(() => undefined);
          }
          if (shouldBindSpace && ctx.workspaceId) {
            const cleanWsId = ctx.workspaceId.trim();
            await runtime.links.link(
              {
                relation: "space_task",
                fromType: "space",
                fromId: ctx.workspaceId,
                toType: "task",
                toId: childWritten.itemId,
              },
              ctx.paseo && adminOutbox && cleanWsId && cleanWsId !== "*"
                ? {
                    inTx: db => {
                      observeHost?.(ctx.paseo, cleanWsId);
                      adminOutbox.enqueue(
                        OUTBOX_KIND_WORKSPACE_SYNC_STATS,
                        { workspaceId: cleanWsId, ...(ctx.cwd ? { cwd: ctx.cwd } : {}) },
                        { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${cleanWsId}`, db },
                      );
                      enqueuedSpaceStatsInTx = true;
                    },
                  }
                : undefined,
            );
          }
          const createdChild = childWritten.board.items.find(i => i.id === childWritten.itemId)!;
          createdChildren.push(createdChild);
          await createSubtree(child.children, createdChild.id, childPath);
        }
      };
      if (input.children?.length) {
        await createSubtree(input.children as readonly ParsedChildNode[], item.id, "");
      }

      if (!emittedRootInTx) {
        adminStateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
      }
      if (shouldBindSpace && ctx.workspaceId && !enqueuedSpaceStatsInTx) {
        triggerTaskStatsSync(runtime, ctx, [ctx.workspaceId]);
      }
      return {
        task: item,
        replayed: written.replayed,
        linkedDesigns,
        ...(input.children !== undefined ? { createdChildren } : {}),
      };
    }

    const resolvedExisting = await resolveTaskId(runtime.boards, input.id, {
      includeDeleted: input.action === "restore",
    });
    const existing = resolvedExisting.item;
    if (existing.kind !== "task") throw new AdminError("NOT_FOUND", `Task not found: ${input.id}`);
    const expectedRevision = input.expectedRevision ?? existing.revision;
    if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
      throw new AdminError(
        "CONFLICT_REVISION",
        `Task ${existing.id} revision is ${existing.revision}, expected ${input.expectedRevision}`,
      );
    }

    if (input.action === "delete" || input.action === "restore") {
      const enqueuedInTx = new Set<string>();
      const txSpaces = new Set<string>();
      let emittedInTx = false;
      const written = await runtime.boards.write(
        {
          projectId: existing.projectId,
          requestId,
          operation: { type: input.action, id: existing.id, expectedRevision },
        },
        {
          inTx: db => {
            const cleanSpaces = this.collectTaskSpacesInTx(db, existing.id, ctx.workspaceId ? [ctx.workspaceId] : []);
            for (const wsId of cleanSpaces) txSpaces.add(wsId);
            if (ctx.paseo && adminOutbox && cleanSpaces.length > 0) {
              for (const wsId of cleanSpaces) {
                observeHost?.(ctx.paseo, wsId);
                adminOutbox.enqueue(
                  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
                  { workspaceId: wsId, ...(ctx.workspaceId === wsId && ctx.cwd ? { cwd: ctx.cwd } : {}) },
                  { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
                );
                enqueuedInTx.add(wsId);
              }
            }
            if (adminStateBus) {
              registerAfterCommit(db, () => {
                emittedInTx = true;
                adminStateBus.emit([...cleanSpaces, "*"], "board");
              });
            }
          },
        },
      );
      const updatedTask = written.board.items.find(i => i.id === existing.id);
      if (!written.replayed) {
        const linkIndexAfter = await runtime.links.snapshotIndex().catch(() => null);
        const affectedSet = new Set<string>(txSpaces);
        for (const wsId of linkIndexAfter?.spacesByTask.get(existing.id) ?? []) affectedSet.add(wsId);
        if (ctx.workspaceId && ctx.workspaceId !== "*") affectedSet.add(ctx.workspaceId);
        const remainingSpaces = [...affectedSet].filter(wsId => !enqueuedInTx.has(wsId));
        if (!emittedInTx || remainingSpaces.length > 0) {
          adminStateBus?.emit([...affectedSet, "*"], "board");
        }
        if (remainingSpaces.length > 0) {
          triggerTaskStatsSync(runtime, ctx, remainingSpaces);
        }
      }
      if (!written.replayed && input.action === "delete" && existing.deletedAt === null && updatedTask?.deletedAt) {
        notifyTaskTransition(runtime, {
          itemId: existing.id,
          previousStatus: existing.status,
          nextStatus: updatedTask.status,
          deleted: true,
          ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
        });
      } else if (
        !written.replayed
        && input.action === "restore"
        && existing.deletedAt !== null
        && updatedTask
        && updatedTask.deletedAt === null
      ) {
        notifyTaskTransition(runtime, {
          itemId: existing.id,
          previousStatus: existing.status,
          nextStatus: updatedTask.status,
          restored: true,
          ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
        });
      }
      return { task: updatedTask, replayed: written.replayed };
    }

    if (input.action === "reparent") {
      if (existing.deletedAt !== null) {
        throw new AdminError("NOT_FOUND", `Active task not found: ${input.id}`);
      }
      const [all, linkIndex] = await Promise.all([
        allItems(runtime),
        runtime.links.snapshotIndex().catch(() => null),
      ]);
      const activeTasks = all.filter(item => item.deletedAt === null && item.kind === "task");
      const previousParentId = existing.parentId ?? null;
      let nextParentId: string | null = previousParentId;

      if (input.mode === "set_parent") {
        let target: string | null = null;
        if (input.parentId) {
          const resolvedParent = await resolveTaskId(runtime.boards, input.parentId, { includeDeleted: false });
          if (resolvedParent.item.kind !== "task") {
            throw new AdminError("NOT_FOUND", `Parent task not found: ${input.parentId}`);
          }
          target = resolvedParent.item.id;
          if (wouldCreateCycle(activeTasks, existing.id, target)) {
            throw new AdminError(
              "VALIDATION_ERROR",
              `Cannot reparent task ${existing.id} under ${target}: cycle detected`,
            );
          }
        }
        nextParentId = target;
      } else if (input.mode === "promote") {
        const promoted = computePromoteParent(activeTasks, existing.id);
        if (promoted === undefined) {
          return { task: existing, previousParentId, parentId: previousParentId, changed: false, replayed: false };
        }
        nextParentId = promoted;
      } else {
        if (input.targetSiblingId) {
          const resolvedTarget = await resolveTaskId(runtime.boards, input.targetSiblingId, {
            includeDeleted: false,
          });
          const target = resolvedTarget.item;
          if (target.kind !== "task") {
            throw new AdminError("NOT_FOUND", `Target sibling task not found: ${input.targetSiblingId}`);
          }
          if (target.id === existing.id || wouldCreateCycle(activeTasks, existing.id, target.id)) {
            throw new AdminError(
              "VALIDATION_ERROR",
              `Cannot demote task ${existing.id} under ${target.id}: cycle or self-reference`,
            );
          }
          nextParentId = target.id;
        } else {
          const taskSpaces = linkIndex?.spacesByTask.get(existing.id) ?? [];
          const scopeSpaceId = ctx.workspaceId && taskSpaces.includes(ctx.workspaceId)
            ? ctx.workspaceId
            : (taskSpaces[0] ?? null);
          const scopedTasks = scopeSpaceId
            ? (() => {
                const wsSet = new Set(linkIndex?.tasksBySpace.get(scopeSpaceId) ?? []);
                return activeTasks.filter(item => wsSet.has(item.id));
              })()
            : activeTasks.filter(item => (item.poolId ?? null) === (existing.poolId ?? null));
          const orderedSiblingIds = [...scopedTasks]
            .filter(item => (item.parentId ?? null) === previousParentId)
            .sort(defaultWorkNodeCompare)
            .map(item => item.id);
          const demoted = computeDemoteParent(activeTasks, existing.id, { orderedSiblingIds });
          if (!demoted) {
            return { task: existing, previousParentId, parentId: previousParentId, changed: false, replayed: false };
          }
          nextParentId = demoted;
        }
      }

      if (nextParentId === previousParentId) {
        return { task: existing, previousParentId, parentId: nextParentId, changed: false, replayed: false };
      }

      const enqueuedInTx = new Set<string>();
      const txSpaces = new Set<string>();
      let emittedInTx = false;
      const written = await runtime.boards.write(
        {
          projectId: existing.projectId,
          requestId,
          operation: {
            type: "update",
            id: existing.id,
            expectedRevision,
            fields: fieldsSchema.partial().parse({ parentId: nextParentId, lastActor: actor }),
          },
        },
        {
          inTx: db => {
            const cleanSpaces = this.collectTaskSpacesInTx(db, existing.id, ctx.workspaceId ? [ctx.workspaceId] : []);
            for (const wsId of cleanSpaces) txSpaces.add(wsId);
            if (ctx.paseo && adminOutbox && cleanSpaces.length > 0) {
              for (const wsId of cleanSpaces) {
                observeHost?.(ctx.paseo, wsId);
                adminOutbox.enqueue(
                  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
                  { workspaceId: wsId, ...(ctx.workspaceId === wsId && ctx.cwd ? { cwd: ctx.cwd } : {}) },
                  { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
                );
                enqueuedInTx.add(wsId);
              }
            }
            if (adminStateBus) {
              registerAfterCommit(db, () => {
                emittedInTx = true;
                adminStateBus.emit([...cleanSpaces, "*"], "board");
              });
            }
          },
        },
      );
      const updatedTask = written.board.items.find(i => i.id === existing.id);
      if (!written.replayed) {
        const affectedSet = new Set<string>(txSpaces);
        for (const wsId of linkIndex?.spacesByTask.get(existing.id) ?? []) affectedSet.add(wsId);
        if (ctx.workspaceId && ctx.workspaceId !== "*") affectedSet.add(ctx.workspaceId);
        const remainingSpaces = [...affectedSet].filter(wsId => !enqueuedInTx.has(wsId));
        if (!emittedInTx || remainingSpaces.length > 0) {
          adminStateBus?.emit([...affectedSet, "*"], "board");
        }
        if (remainingSpaces.length > 0) {
          triggerTaskStatsSync(runtime, ctx, remainingSpaces);
        }
      }
      return { task: updatedTask, previousParentId, parentId: nextParentId, changed: true, replayed: written.replayed };
    }

    const patch: Record<string, unknown> = {};
    const locked = new Set<LockableTaskField>(existing.lockedFields ?? []);
    if (input.action === "transition") {
      if (input.status !== existing.status && locked.has("status") && !input.force) {
        throw new AdminError(
          "FORBIDDEN_AGENT_ACTION",
          "Task field 'status' was explicitly locked by the user; pass force=true only on explicit user instruction",
        );
      }
      patch.status = input.status;
      patch.lastAutoTransition = null;
      if (input.autoSummary !== undefined) patch.autoSummary = input.autoSummary;
      if (input.snapshot !== undefined) {
        patch.snapshot = buildMergedSnapshot(existing.snapshot, input.snapshot, nowIso, actor);
      }
      patch.lastActor = actor;
    } else {
      const checkLock = (field: LockableTaskField, changed: boolean) => {
        if (changed && locked.has(field) && !input.force) {
          throw new AdminError(
            "FORBIDDEN_AGENT_ACTION",
            `Task field '${field}' was explicitly locked by the user; pass force=true only on explicit user instruction`,
          );
        }
      };
      if (input.title !== undefined) {
        checkLock("title", input.title !== existing.title);
        patch.title = input.title;
      }
      if (input.body !== undefined) patch.body = input.body;
      if (input.parentId !== undefined) {
        let nextParent: string | null = null;
        if (input.parentId !== null) {
          const resolvedParent = await resolveTaskId(runtime.boards, input.parentId, { includeDeleted: false });
          if (resolvedParent.item.kind !== "task") {
            throw new AdminError("NOT_FOUND", `Parent task not found: ${input.parentId}`);
          }
          nextParent = resolvedParent.item.id;
          const activeTasks = (await allItems(runtime)).filter(
            item => item.deletedAt === null && item.kind === "task",
          );
          if (wouldCreateCycle(activeTasks, existing.id, nextParent)) {
            throw new AdminError(
              "VALIDATION_ERROR",
              `Cannot set parentId=${nextParent} on task ${existing.id}: cycle detected`,
            );
          }
        }
        patch.parentId = nextParent;
      }
      if (input.projectId !== undefined) {
        const normalized = normalizeNullableId(input.projectId);
        const nextPoolId = !normalized || normalized === "unassigned" ? null : normalized;
        checkLock("poolId", nextPoolId !== (existing.poolId ?? null));
        const tax = await runtime.taxonomy.read().catch(() => null);
        if (nextPoolId && tax && !tax.pools.some(p => p.id === nextPoolId)) {
          throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${nextPoolId}`);
        }
        patch.poolId = nextPoolId;
        if (input.repoId === undefined && nextPoolId && tax) {
          const nextPool = tax.pools.find(p => p.id === nextPoolId);
          if (nextPool && (!existing.repoId || !nextPool.repoIds.includes(existing.repoId))) {
            patch.repoId = nextPool.repoIds[0] ?? null;
          }
        }
      }
      if (input.repoId !== undefined) {
        const nextRepoId = normalizeNullableId(input.repoId);
        checkLock("repoId", nextRepoId !== (existing.repoId ?? null));
        patch.repoId = nextRepoId;
      }
      if (input.status !== undefined) {
        checkLock("status", input.status !== existing.status);
        patch.status = input.status;
        patch.lastAutoTransition = null;
      }
      if (input.workType !== undefined) {
        checkLock("workType", input.workType !== existing.workType);
        patch.workType = input.workType;
      }
      if (input.priority !== undefined) {
        checkLock("priority", input.priority !== existing.priority);
        patch.priority = input.priority;
      }
      if (input.pinned !== undefined) patch.pinned = input.pinned;
      if (input.due !== undefined) patch.due = input.due;
      if (input.tags !== undefined) patch.tags = input.tags;
      if (input.autoSummary !== undefined) patch.autoSummary = input.autoSummary;
      if (input.snapshot !== undefined) {
        patch.snapshot = buildMergedSnapshot(existing.snapshot, input.snapshot, nowIso, actor);
      }
      if (Object.keys(patch).length > 0) patch.lastActor = actor;
    }

    const enqueuedInTx = new Set<string>();
    const txSpaces = new Set<string>();
    let emittedInTx = false;
    const written = await runtime.boards.write(
      {
        projectId: existing.projectId,
        requestId,
        operation: { type: "update", id: existing.id, expectedRevision, fields: fieldsSchema.partial().parse(patch) },
      },
      {
        clearAutoTransitionOnStatus: true,
        force: Boolean(input.force),
        inTx: db => {
          const cleanSpaces = this.collectTaskSpacesInTx(db, existing.id, ctx.workspaceId ? [ctx.workspaceId] : []);
          for (const wsId of cleanSpaces) txSpaces.add(wsId);
          if (ctx.paseo && adminOutbox && cleanSpaces.length > 0) {
            for (const wsId of cleanSpaces) {
              observeHost?.(ctx.paseo, wsId);
              adminOutbox.enqueue(
                OUTBOX_KIND_WORKSPACE_SYNC_STATS,
                { workspaceId: wsId, ...(ctx.workspaceId === wsId && ctx.cwd ? { cwd: ctx.cwd } : {}) },
                { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${wsId}`, db },
              );
              enqueuedInTx.add(wsId);
            }
          }
          if (adminStateBus) {
            registerAfterCommit(db, () => {
              emittedInTx = true;
              adminStateBus.emit([...cleanSpaces, "*"], "board");
            });
          }
        },
      },
    );
    const updatedTask = written.board.items.find(i => i.id === existing.id);
    if (patch.poolId !== undefined && patch.poolId !== existing.poolId) {
      await syncSingleTaskDesignsToPool(runtime.links, existing.id, patch.poolId as string | null, runtime.env);
    }
    if (!written.replayed) {
      const linkIndexAfter = await runtime.links.snapshotIndex().catch(() => null);
      const affectedSet = new Set<string>(txSpaces);
      for (const wsId of linkIndexAfter?.spacesByTask.get(existing.id) ?? []) affectedSet.add(wsId);
      if (ctx.workspaceId && ctx.workspaceId !== "*") affectedSet.add(ctx.workspaceId);
      const remainingSpaces = [...affectedSet].filter(wsId => !enqueuedInTx.has(wsId));
      if (!emittedInTx || remainingSpaces.length > 0) {
        adminStateBus?.emit([...affectedSet, "*"], "board");
      }
      if (remainingSpaces.length > 0) {
        triggerTaskStatsSync(runtime, ctx, remainingSpaces);
      }
    }
    if (updatedTask && !written.replayed && existing.status !== updatedTask.status) {
      if (runtime.onTaskTransition) {
        notifyTaskTransition(runtime, {
          itemId: existing.id,
          previousStatus: existing.status,
          nextStatus: updatedTask.status,
          ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
        });
      } else if (updatedTask.status === "done") {
        await runtime.onTaskDone?.(existing.id).catch(() => undefined);
      }
    }
    return { task: updatedTask, replayed: written.replayed };
  }
}
