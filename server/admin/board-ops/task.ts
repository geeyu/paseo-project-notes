import { randomUUID } from "node:crypto";
import { pmTaskInputSchema, type PmTaskInput } from "../../../shared/admin-contract";
import {
  INBOX_PROJECT_ID,
  fieldsSchema,
  type BoardItem,
  type LockableTaskField,
} from "../../../shared/schema";
import {
  computeDemoteParent,
  computePromoteParent,
  defaultWorkNodeCompare,
  wouldCreateCycle,
} from "../../../shared/tree";
import { ensureSpaceProject } from "../../auto-project";
import { updateDesignMeta } from "../../design-library";
import {
  AdminError,
  allItems,
  assertWritableActor,
  resolveDesign,
  resolveTaskId,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
} from "../read-queries";
import {
  assertRawChildrenBounds,
  buildMergedSnapshot,
  deriveChildRequestId,
  MAX_BOARD_ITEMS,
  normalizeNullableId,
  notifyTaskTransition,
  syncSingleTaskDesignsToPool,
} from "./helpers";

export interface MutateTaskResult {
  task: BoardItem | undefined;
  replayed: boolean;
  linkedDesigns?: string[];
  createdChildren?: BoardItem[];
  previousParentId?: string | null;
  parentId?: string | null;
  changed?: boolean;
}

export async function mutateTask(runtime: AdminRuntime, raw: PmTaskInput, ctx: AdminContext = {}): Promise<MutateTaskResult> {
  if (raw && typeof raw === "object" && (raw as { action?: unknown }).action === "create") {
    assertRawChildrenBounds((raw as { children?: unknown }).children);
  }
  const input = pmTaskInputSchema.parse(raw);
  const requestId = input.requestId ?? `admin-${randomUUID()}`;
  const actor = ctx.agentId ? ("agent" as const) : ("user" as const);
  const nowIso = new Date(runtime.now()).toISOString();
  assertWritableActor(ctx, "project tasks");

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
        throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${poolId}. Valid ids: ${tax.pools.map(p => p.id).join(", ")}`);
      }
    } else if (parentTask?.poolId) {
      poolId = parentTask.poolId;
    } else if (ctx.workspaceId) {
      poolId = await runtime.links.spaceProjectOf(ctx.workspaceId).catch(() => null);
      if (!poolId) {
        const live = await runtime.loadWorkspaces().catch(() => []);
        const hit = live.find(w => w.workspaceId === ctx.workspaceId && w.status !== "internal" && w.status !== "archived");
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

    // Pre-resolve every design ref across root + entire children[] tree so an invalid ref never leaves orphan tasks.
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

    const written = await runtime.boards.write({
      projectId: boardProjectId,
      requestId,
      operation: { type: "create", fields },
    });
    const linkedDesigns: string[] = [];
    for (const arg of input.linkDesignIds ?? []) {
      const resolved = resolvedDesignMap.get(arg)!;
      await runtime.links.link({ relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: written.itemId, role: "primary" });
      await updateDesignMeta(resolved.key, resolved.slug, { noteId: written.itemId, ...(poolId ? { poolId } : {}) }, runtime.env).catch(() => undefined);
      linkedDesigns.push(resolved.designId);
    }

    const shouldBindSpace = Boolean(ctx.workspaceId) && (input.bindCurrentSpace ?? true);
    if (shouldBindSpace && ctx.workspaceId) {
      const indexBefore = await runtime.links.snapshotIndex().catch(() => null);
      const existingSpaceTaskIds = (indexBefore?.tasksBySpace.get(ctx.workspaceId) ?? []).filter(id => id !== written.itemId);
      const shouldSyncDesigns = input.syncDesigns !== undefined ? input.syncDesigns : existingSpaceTaskIds.length === 0;
      if (shouldSyncDesigns) {
        const synced = await runtime.links.syncSpaceToTask(ctx.workspaceId, written.itemId);
        for (const id of synced.syncedDesignIds) if (!linkedDesigns.includes(id)) linkedDesigns.push(id);
      } else {
        await runtime.links.link({
          relation: "space_task",
          fromType: "space",
          fromId: ctx.workspaceId,
          toType: "task",
          toId: written.itemId,
        });
      }
    }

    const item = written.board.items.find(i => i.id === written.itemId)!;
    const createdChildren: BoardItem[] = [];
    const createSubtree = async (nodes: readonly ParsedChildNode[] | undefined, parentId: string, pathPrefix: string) => {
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
          await runtime.links.link({ relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: childWritten.itemId, role: "primary" });
          await updateDesignMeta(resolved.key, resolved.slug, { noteId: childWritten.itemId, ...(poolId ? { poolId } : {}) }, runtime.env).catch(() => undefined);
        }
        if (shouldBindSpace && ctx.workspaceId) {
          await runtime.links.link({
            relation: "space_task",
            fromType: "space",
            fromId: ctx.workspaceId,
            toType: "task",
            toId: childWritten.itemId,
          });
        }
        const createdChild = childWritten.board.items.find(i => i.id === childWritten.itemId)!;
        createdChildren.push(createdChild);
        await createSubtree(child.children, createdChild.id, childPath);
      }
    };
    if (input.children?.length) {
      await createSubtree(input.children as readonly ParsedChildNode[], item.id, "");
    }

    runtime.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
    if (shouldBindSpace && ctx.workspaceId) {
      triggerTaskStatsSync(runtime, ctx, [ctx.workspaceId]);
    }
    return {
      task: item,
      replayed: written.replayed,
      linkedDesigns,
      ...(input.children !== undefined ? { createdChildren } : {}),
    };
  }

  const resolvedExisting = await resolveTaskId(runtime.boards, input.id, { includeDeleted: input.action === "restore" });
  const existing = resolvedExisting.item;
  if (existing.kind !== "task") throw new AdminError("NOT_FOUND", `Task not found: ${input.id}`);
  const expectedRevision = input.expectedRevision ?? existing.revision;
  if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
    throw new AdminError("CONFLICT_REVISION", `Task ${existing.id} revision is ${existing.revision}, expected ${input.expectedRevision}`);
  }

  if (input.action === "delete" || input.action === "restore") {
    const written = await runtime.boards.write({
      projectId: existing.projectId,
      requestId,
      operation: { type: input.action, id: existing.id, expectedRevision },
    });
    const updatedTask = written.board.items.find(i => i.id === existing.id);
    const linkIndexAfter = await runtime.links.snapshotIndex().catch(() => null);
    const affectedSpaces = [...(linkIndexAfter?.spacesByTask.get(existing.id) ?? [])];
    if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
    runtime.stateBus?.emit([...affectedSpaces, "*"], "board");
    triggerTaskStatsSync(runtime, ctx, affectedSpaces);
    if (!written.replayed && input.action === "delete" && existing.deletedAt === null && updatedTask?.deletedAt) {
      notifyTaskTransition(runtime, {
        itemId: existing.id,
        previousStatus: existing.status,
        nextStatus: updatedTask.status,
        deleted: true,
        ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
      });
    } else if (!written.replayed && input.action === "restore" && existing.deletedAt !== null && updatedTask && updatedTask.deletedAt === null) {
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
          throw new AdminError("VALIDATION_ERROR", `Cannot reparent task ${existing.id} under ${target}: cycle detected`);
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
        const resolvedTarget = await resolveTaskId(runtime.boards, input.targetSiblingId, { includeDeleted: false });
        const target = resolvedTarget.item;
        if (target.kind !== "task") throw new AdminError("NOT_FOUND", `Target sibling task not found: ${input.targetSiblingId}`);
        if (target.id === existing.id || wouldCreateCycle(activeTasks, existing.id, target.id)) {
          throw new AdminError("VALIDATION_ERROR", `Cannot demote task ${existing.id} under ${target.id}: cycle or self-reference`);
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

    const written = await runtime.boards.write({
      projectId: existing.projectId,
      requestId,
      operation: {
        type: "update",
        id: existing.id,
        expectedRevision,
        fields: fieldsSchema.partial().parse({ parentId: nextParentId, lastActor: actor }),
      },
    });
    const updatedTask = written.board.items.find(i => i.id === existing.id);
    const affectedSpaces = [...(linkIndex?.spacesByTask.get(existing.id) ?? [])];
    if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
    runtime.stateBus?.emit([...affectedSpaces, "*"], "board");
    triggerTaskStatsSync(runtime, ctx, affectedSpaces);
    return { task: updatedTask, previousParentId, parentId: nextParentId, changed: true, replayed: written.replayed };
  }

  const patch: Record<string, unknown> = {};
  const locked = new Set<LockableTaskField>(existing.lockedFields ?? []);
  if (input.action === "transition") {
    if (input.status !== existing.status && locked.has("status") && !input.force) {
      throw new AdminError("FORBIDDEN_AGENT_ACTION", "Task field 'status' was explicitly locked by the user; pass force=true only on explicit user instruction");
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
        throw new AdminError("FORBIDDEN_AGENT_ACTION", `Task field '${field}' was explicitly locked by the user; pass force=true only on explicit user instruction`);
      }
    };
    if (input.title !== undefined) { checkLock("title", input.title !== existing.title); patch.title = input.title; }
    if (input.body !== undefined) patch.body = input.body;
    if (input.parentId !== undefined) {
      let nextParent: string | null = null;
      if (input.parentId !== null) {
        const resolvedParent = await resolveTaskId(runtime.boards, input.parentId, { includeDeleted: false });
        if (resolvedParent.item.kind !== "task") {
          throw new AdminError("NOT_FOUND", `Parent task not found: ${input.parentId}`);
        }
        nextParent = resolvedParent.item.id;
        const activeTasks = (await allItems(runtime)).filter(item => item.deletedAt === null && item.kind === "task");
        if (wouldCreateCycle(activeTasks, existing.id, nextParent)) {
          throw new AdminError("VALIDATION_ERROR", `Cannot set parentId=${nextParent} on task ${existing.id}: cycle detected`);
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
    if (input.workType !== undefined) { checkLock("workType", input.workType !== existing.workType); patch.workType = input.workType; }
    if (input.priority !== undefined) { checkLock("priority", input.priority !== existing.priority); patch.priority = input.priority; }
    if (input.pinned !== undefined) patch.pinned = input.pinned;
    if (input.due !== undefined) patch.due = input.due;
    if (input.tags !== undefined) patch.tags = input.tags;
    if (input.autoSummary !== undefined) patch.autoSummary = input.autoSummary;
    if (input.snapshot !== undefined) {
      patch.snapshot = buildMergedSnapshot(existing.snapshot, input.snapshot, nowIso, actor);
    }
    if (Object.keys(patch).length > 0) patch.lastActor = actor;
  }

  const written = await runtime.boards.write(
    {
      projectId: existing.projectId,
      requestId,
      operation: { type: "update", id: existing.id, expectedRevision, fields: fieldsSchema.partial().parse(patch) },
    },
    { clearAutoTransitionOnStatus: true },
  );
  const updatedTask = written.board.items.find(i => i.id === existing.id);
  if (patch.poolId !== undefined && patch.poolId !== existing.poolId) {
    await syncSingleTaskDesignsToPool(runtime.links, existing.id, patch.poolId as string | null, runtime.env);
  }
  const linkIndexAfter = await runtime.links.snapshotIndex().catch(() => null);
  const affectedSpaces = [...(linkIndexAfter?.spacesByTask.get(existing.id) ?? [])];
  if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
  runtime.stateBus?.emit([...affectedSpaces, "*"], "board");
  triggerTaskStatsSync(runtime, ctx, affectedSpaces);
  if (updatedTask && !written.replayed && existing.status !== updatedTask.status) {
    if (updatedTask.status === "done" && (!ctx.paseo || !runtime.onTaskTransition)) {
      await runtime.onTaskDone?.(existing.id).catch(() => undefined);
    }
    notifyTaskTransition(runtime, {
      itemId: existing.id,
      previousStatus: existing.status,
      nextStatus: updatedTask.status,
      ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
    });
  }
  return { task: updatedTask, replayed: written.replayed };
}
