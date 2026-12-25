import { randomUUID } from "node:crypto";
import {
  pmIdeaPromptInputSchema,
  pmLinkInputSchema,
  pmProjectInputSchema,
  pmTaskInputSchema,
  type PmIdeaPromptInput,
  type PmLinkInput,
  type PmProjectInput,
  type PmTaskInput,
} from "../../shared/admin-contract";
import { designRef, isValidLinkEndpoints, parseDesignRef } from "../../shared/links";
import { INBOX_PROJECT_ID, fieldsSchema, type BoardItem, type LockableTaskField } from "../../shared/schema";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist-schema";
import {
  computeDemoteParent,
  computePromoteParent,
  defaultWorkNodeCompare,
  wouldCreateCycle,
} from "../../shared/tree";
import {
  ensureSpaceProject,
  syncWorkspaceMetadataSafe,
  syncWorkspaceTaskStatsMetadata,
} from "../auto-project";
import { keyFromDirectory } from "../canvas/paths";
import { listDesigns, updateDesignMeta } from "../design-library";
import { applyTaxonomyOperation } from "../taxonomy";
import { createDesign } from "./design-ops";
import {
  AdminError,
  allItems,
  assertWritableActor,
  designsRoot,
  findItem,
  isInboxIdeaNode,
  resolveDesign,
  type AdminContext,
  type AdminRuntime,
  type TaskTransitionEvent,
} from "./read-queries";

function renderTemplateVars(template: string, vars: Record<string, string>): { rendered: string; missing: string[] } {
  const missing = new Set<string>();
  const rendered = template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key]!;
    missing.add(key);
    return match;
  });
  return { rendered, missing: [...missing] };
}

function notifyTaskTransition(runtime: AdminRuntime, event: TaskTransitionEvent): void {
  if (!runtime.onTaskTransition) return;
  try {
    runtime.onTaskTransition(event);
  } catch {
    // Lifecycle hooks must never fail an already-committed board write.
  }
}

function triggerTaskStatsSync(
  runtime: AdminRuntime,
  ctx: AdminContext,
  workspaceIds: Iterable<string | null | undefined>,
): void {
  if (!ctx.paseo) return;
  const seen = new Set<string>();
  for (const wsId of workspaceIds) {
    if (!wsId || wsId === "*" || seen.has(wsId)) continue;
    seen.add(wsId);
    const cwd = ctx.workspaceId === wsId ? (ctx.cwd ?? null) : null;
    void syncWorkspaceTaskStatsMetadata(
      {
        boards: runtime.boards,
        links: runtime.links,
        ...(runtime.launches ? { launches: runtime.launches } : {}),
        ...(runtime.designs ? { designs: runtime.designs } : {}),
      },
      ctx.paseo,
      wsId,
      cwd,
    ).catch(() => undefined);
  }
}

// ---- 4. pm_project -----------------------------------------------------------------

export async function mutateProject(runtime: AdminRuntime, raw: PmProjectInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "projects");
  const input = pmProjectInputSchema.parse(raw);

  if (input.action === "ensure_space") {
    const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
    if (!workspaceId) {
      throw new AdminError("VALIDATION_ERROR", "ensure_space requires workspaceId (or an active Paseo Space)");
    }
    let wsRepoId: string | null = input.repoIds?.[0] ?? null;
    let wsName: string | null = null;
    let wsCwd: string | null = workspaceId === ctx.workspaceId ? (ctx.cwd ?? null) : null;
    if (!wsRepoId || !wsName || !wsCwd) {
      const live = await runtime.loadWorkspaces().catch(() => []);
      const hit = live.find(w => w.workspaceId === workspaceId);
      if (hit) {
        wsRepoId ??= hit.projectId ?? null;
        wsName ??= hit.name ?? null;
        wsCwd ??= hit.cwd ?? null;
      }
    }
    const result = await ensureSpaceProject(
      {
        taxonomy: runtime.taxonomy,
        links: runtime.links,
        boards: runtime.boards,
        ...(runtime.launches ? { launches: runtime.launches } : {}),
        stateBus: runtime.stateBus,
      },
      {
        workspaceId,
        ...(input.poolId !== undefined ? { poolId: input.poolId } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(wsRepoId ? { repoId: wsRepoId } : {}),
        ...(input.repoIds ? { repoIds: input.repoIds } : {}),
        ...(wsName ? { workspaceName: wsName } : {}),
        ...(wsCwd ? { cwd: wsCwd } : {}),
        confidence: input.confidence,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        migrateSpaceTasks: input.migrateSpaceTasks,
        agentId: ctx.agentId ?? null,
        emitCard: true,
        paseo: ctx.paseo,
      },
    );
    triggerTaskStatsSync(runtime, ctx, [workspaceId]);
    const latestTax = result.poolId ? await runtime.taxonomy.read().catch(() => null) : null;
    const targetPool = result.poolId ? latestTax?.pools.find(p => p.id === result.poolId) : undefined;
    return { ...result, project: targetPool ?? undefined };
  }

  const current = await runtime.taxonomy.read();
  if (input.action === "create") {
    let createdId = "";
    const next = await runtime.taxonomy.write(current.revision, value => {
      const afterCreate = applyTaxonomyOperation(value, { type: "pool.create", name: input.name, ...(input.color ? { color: input.color } : {}) });
      const created = afterCreate.pools.find(p => !value.pools.some(old => old.id === p.id)) ?? afterCreate.pools.at(-1)!;
      createdId = created.id;
      return input.repoIds?.length
        ? applyTaxonomyOperation(afterCreate, { type: "pool.update", id: created.id, repoIds: input.repoIds })
        : afterCreate;
    });
    const finalPool = next.pools.find(p => p.id === createdId) ?? next.pools.at(-1)!;
    return { project: finalPool, revision: next.revision };
  }
  if (input.action === "update") {
    if (!current.pools.some(p => p.id === input.id)) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
    const next = await runtime.taxonomy.write(current.revision, value =>
      applyTaxonomyOperation(value, {
        type: "pool.update",
        id: input.id,
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.color !== undefined ? { color: input.color } : {}),
        ...(input.repoIds !== undefined ? { repoIds: input.repoIds } : {}),
      }),
    );
    return { project: next.pools.find(p => p.id === input.id), revision: next.revision };
  }
  // delete
  if (!current.pools.some(p => p.id === input.id)) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
  const [items, linkIndex] = await Promise.all([allItems(runtime), runtime.links.snapshotIndex()]);
  const hasTasks = items.some(item => item.deletedAt === null && item.kind === "task" && (item.poolId ?? item.projectId) === input.id);
  const hasDesigns = (linkIndex.designsByProject.get(input.id)?.length ?? 0) > 0;
  if (hasTasks || hasDesigns) {
    throw new AdminError("PROJECT_IN_USE", `Project ${input.id} still has active tasks or linked designs`);
  }
  const next = await runtime.taxonomy.write(current.revision, value =>
    applyTaxonomyOperation(value, { type: "pool.delete", id: input.id }),
  );
  return { deleted: input.id, revision: next.revision };
}

// ---- 5. pm_task --------------------------------------------------------------------

export async function mutateTask(runtime: AdminRuntime, raw: PmTaskInput, ctx: AdminContext = {}) {
  const input = pmTaskInputSchema.parse(raw);
  const requestId = input.requestId ?? `admin-${randomUUID()}`;
  const actor = ctx.agentId ? ("agent" as const) : ("user" as const);
  assertWritableActor(ctx, "project tasks");

  if (input.action === "create") {
    let parentTask: BoardItem | null = null;
    if (input.parentId) {
      parentTask = await findItem(runtime, input.parentId);
      if (!parentTask || parentTask.kind !== "task" || parentTask.deletedAt !== null) {
        throw new AdminError("NOT_FOUND", `Parent task not found: ${input.parentId}`);
      }
    }

    let tax = await runtime.taxonomy.read().catch(() => null);
    let poolId: string | null = null;
    if (input.projectId !== undefined) {
      poolId = input.projectId === "unassigned" ? null : (input.projectId ?? null);
      if (poolId && tax && tax.pools.length > 0 && !tax.pools.some(p => p.id === poolId)) {
        throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${poolId}. Valid ids: ${tax.pools.map(p => p.id).join(", ")}`);
      }
    } else if (parentTask?.poolId) {
      poolId = parentTask.poolId;
    } else if (ctx.workspaceId) {
      poolId = await runtime.links.spaceProjectOf(ctx.workspaceId).catch(() => null);
      if (!poolId) {
        const live = await runtime.loadWorkspaces().catch(() => []);
        const hit = live.find(w => w.workspaceId === ctx.workspaceId);
        const ensured = await ensureSpaceProject(
          {
            taxonomy: runtime.taxonomy,
            links: runtime.links,
            boards: runtime.boards,
            ...(runtime.launches ? { launches: runtime.launches } : {}),
            stateBus: runtime.stateBus,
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

    let repoId = input.repoId ?? parentTask?.repoId ?? null;
    if (!repoId && poolId) {
      const pool = tax?.pools.find(p => p.id === poolId);
      repoId = pool?.repoIds[0] ?? null;
    }

    const fields = fieldsSchema.parse({
      kind: "task",
      title: input.title,
      body: input.body,
      status: input.status,
      priority: input.priority,
      pinned: input.pinned,
      due: input.due ?? null,
      tags: input.tags ?? [],
      parentId: input.parentId ?? null,
      poolId,
      repoId,
      workType: input.workType,
      lastActor: actor,
      ...(input.autoSummary !== undefined ? { autoSummary: input.autoSummary } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
    });

    // Validate all design links up front so an invalid designId never leaves an orphan task.
    const resolvedDesigns = await Promise.all((input.linkDesignIds ?? []).map(arg => resolveDesign(runtime, arg, ctx)));
    const written = await runtime.boards.write({
      projectId: parentTask ? parentTask.projectId : INBOX_PROJECT_ID,
      requestId,
      operation: { type: "create", fields },
    });
    const linkedDesigns: string[] = [];
    for (const resolved of resolvedDesigns) {
      await runtime.links.link({ relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: written.itemId, role: "primary" });
      await updateDesignMeta(resolved.key, resolved.slug, { noteId: written.itemId, ...(poolId ? { poolId } : {}) }, runtime.env).catch(() => undefined);
      linkedDesigns.push(resolved.designId);
    }

    const shouldBindSpace = Boolean(ctx.workspaceId) && (input.bindCurrentSpace ?? true);
    if (shouldBindSpace && ctx.workspaceId) {
      const indexBefore = await runtime.links.snapshotIndex().catch(() => null);
      const existingSpaceTaskIds = (indexBefore?.tasksBySpace.get(ctx.workspaceId) ?? []).filter(id => id !== written.itemId);
      // Prevent cross-task design contamination when a second task is created inside an already-bound Space.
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
    runtime.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
    if (shouldBindSpace && ctx.workspaceId) {
      triggerTaskStatsSync(runtime, ctx, [ctx.workspaceId]);
    }
    return { task: item, replayed: written.replayed, linkedDesigns };
  }

  const existing = await findItem(runtime, input.id);
  if (!existing || existing.kind !== "task") throw new AdminError("NOT_FOUND", `Task not found: ${input.id}`);
  const expectedRevision = input.expectedRevision ?? existing.revision;
  if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
    throw new AdminError("CONFLICT_REVISION", `Task ${input.id} revision is ${existing.revision}, expected ${input.expectedRevision}`);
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
      const target = input.parentId ?? null;
      if (target !== null) {
        const parentExists = activeTasks.some(item => item.id === target);
        if (!parentExists) throw new AdminError("NOT_FOUND", `Parent task not found: ${target}`);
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
      // mode === "demote"
      if (input.targetSiblingId) {
        const target = activeTasks.find(item => item.id === input.targetSiblingId);
        if (!target) throw new AdminError("NOT_FOUND", `Target sibling task not found: ${input.targetSiblingId}`);
        if (target.id === existing.id || wouldCreateCycle(activeTasks, existing.id, target.id)) {
          throw new AdminError("VALIDATION_ERROR", `Cannot demote task ${existing.id} under ${input.targetSiblingId}: cycle or self-reference`);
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
    if (input.autoSummary !== undefined) patch.autoSummary = input.autoSummary;
    if (input.snapshot !== undefined) patch.snapshot = input.snapshot;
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
      const nextParent = input.parentId ?? null;
      if (nextParent !== null) {
        const activeTasks = (await allItems(runtime)).filter(item => item.deletedAt === null && item.kind === "task");
        if (!activeTasks.some(item => item.id === nextParent)) {
          throw new AdminError("NOT_FOUND", `Parent task not found: ${nextParent}`);
        }
        if (wouldCreateCycle(activeTasks, existing.id, nextParent)) {
          throw new AdminError("VALIDATION_ERROR", `Cannot set parentId=${nextParent} on task ${existing.id}: cycle detected`);
        }
      }
      patch.parentId = nextParent;
    }
    if (input.projectId !== undefined) {
      const nextPoolId = input.projectId === "unassigned" ? null : input.projectId;
      checkLock("poolId", nextPoolId !== (existing.poolId ?? null));
      const tax = await runtime.taxonomy.read().catch(() => null);
      if (nextPoolId && tax && tax.pools.length > 0 && !tax.pools.some(p => p.id === nextPoolId)) {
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
    if (input.repoId !== undefined) { checkLock("repoId", input.repoId !== (existing.repoId ?? null)); patch.repoId = input.repoId; }
    if (input.status !== undefined) { checkLock("status", input.status !== existing.status); patch.status = input.status; }
    if (input.workType !== undefined) { checkLock("workType", input.workType !== existing.workType); patch.workType = input.workType; }
    if (input.priority !== undefined) { checkLock("priority", input.priority !== existing.priority); patch.priority = input.priority; }
    if (input.pinned !== undefined) patch.pinned = input.pinned;
    if (input.due !== undefined) patch.due = input.due;
    if (input.tags !== undefined) patch.tags = input.tags;
    if (input.autoSummary !== undefined) patch.autoSummary = input.autoSummary;
    if (input.snapshot !== undefined) patch.snapshot = input.snapshot;
    if (Object.keys(patch).length > 0) patch.lastActor = actor;
  }

  const written = await runtime.boards.write({
    projectId: existing.projectId,
    requestId,
    operation: { type: "update", id: existing.id, expectedRevision, fields: fieldsSchema.partial().parse(patch) },
  });
  const updatedTask = written.board.items.find(i => i.id === existing.id);
  // Keep single-task designs' project ownership aligned when a task moves pools.
  if (patch.poolId !== undefined && patch.poolId !== existing.poolId) {
    const nextPoolId = patch.poolId as string | null;
    const linkIndex = await runtime.links.snapshotIndex().catch(() => null);
    for (const link of linkIndex?.designsByTask.get(existing.id) ?? []) {
      const peerTasks = linkIndex?.tasksByDesign.get(link.designId) ?? [];
      if (peerTasks.length > 1) continue;
      const parsed = parseDesignRef(link.designId);
      if (!parsed) continue;
      await updateDesignMeta(parsed.key, parsed.slug, { poolId: nextPoolId }, runtime.env).catch(() => undefined);
      await runtime.links.unlink({ relation: "design_project", fromType: "design", fromId: link.designId }).catch(() => undefined);
      if (nextPoolId) {
        await runtime.links.link({ relation: "design_project", fromType: "design", fromId: link.designId, toType: "project", toId: nextPoolId }).catch(() => undefined);
      }
    }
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

// ---- 6. pm_idea_prompt -------------------------------------------------------------

export async function mutateIdeaPrompt(runtime: AdminRuntime, raw: PmIdeaPromptInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "ideas and prompts");
  const input = pmIdeaPromptInputSchema.parse(raw);
  const actor = ctx.agentId ? ("agent" as const) : ("user" as const);

  if (input.action === "idea_create") {
    const requestId = input.requestId ?? `admin-${randomUUID()}`;
    const fields = fieldsSchema.parse({
      kind: "task",
      title: input.title,
      body: input.body,
      status: "inbox",
      priority: input.priority,
      pinned: input.pinned,
      tags: input.tags ?? [],
      parentId: null,
      poolId: input.projectId === "unassigned" ? null : (input.projectId ?? null),
      lastActor: actor,
    });
    const written = await runtime.boards.write({ projectId: INBOX_PROJECT_ID, requestId, operation: { type: "create", fields } });
    runtime.stateBus?.emit("*", "board");
    return { idea: written.board.items.find(i => i.id === written.itemId), replayed: written.replayed };
  }

  if (input.action === "idea_archive") {
    const idea = await findItem(runtime, input.id);
    if (!idea || !isInboxIdeaNode(idea)) throw new AdminError("NOT_FOUND", `Idea not found: ${input.id}`);
    const written = await runtime.boards.write({
      projectId: idea.projectId,
      requestId: input.requestId ?? `admin-${randomUUID()}`,
      operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
    });
    runtime.stateBus?.emit("*", "board");
    return { archived: idea.id, replayed: written.replayed };
  }

  if (input.action === "idea_to_task") {
    const idea = await findItem(runtime, input.id);
    if (!idea || !isInboxIdeaNode(idea) || idea.deletedAt !== null) {
      throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
    }
    const targetProjectId = input.projectId !== undefined
      ? (input.projectId === "unassigned" ? null : input.projectId)
      : (idea.poolId ?? null);

    if (!input.keepIdea) {
      // Unified Notion WorkNode model: in-place transition inbox -> todo preserving the exact same UUID.
      const tax = await runtime.taxonomy.read().catch(() => null);
      if (targetProjectId && tax && tax.pools.length > 0 && !tax.pools.some(p => p.id === targetProjectId)) {
        throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${targetProjectId}`);
      }
      const nextPool = targetProjectId ? tax?.pools.find(p => p.id === targetProjectId) : undefined;
      const nextRepoId = nextPool
        ? (idea.repoId && nextPool.repoIds.includes(idea.repoId) ? idea.repoId : (nextPool.repoIds[0] ?? null))
        : (idea.repoId ?? null);
      const written = await runtime.boards.write({
        projectId: idea.projectId,
        requestId: input.requestId ?? `admin-${randomUUID()}`,
        operation: {
          type: "update",
          id: idea.id,
          expectedRevision: idea.revision,
          fields: fieldsSchema.partial().parse({
            kind: "task",
            status: "todo",
            workType: input.workType,
            poolId: targetProjectId,
            repoId: nextRepoId,
            lastActor: actor,
          }),
        },
      });
      const updatedTask = written.board.items.find(i => i.id === idea.id)!;
      const linkIndexAfter = await runtime.links.snapshotIndex().catch(() => null);
      const affectedSpaces = [...(linkIndexAfter?.spacesByTask.get(idea.id) ?? [])];
      if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
      runtime.stateBus?.emit([...affectedSpaces, "*"], "board");
      triggerTaskStatsSync(runtime, ctx, affectedSpaces);
      return { sourceIdeaId: idea.id, task: updatedTask, inPlace: true, replayed: written.replayed };
    }

    // Only duplicate when caller explicitly requests keepIdea=true.
    const created = await mutateTask(runtime, {
      action: "create",
      title: idea.title,
      body: idea.body,
      projectId: targetProjectId,
      workType: input.workType,
      priority: idea.priority,
      tags: idea.tags,
      bindCurrentSpace: false,
      requestId: input.requestId,
    }, ctx);
    const createdTask = created.task!;
    await runtime.links.link({ relation: "idea_origin", fromType: "idea", fromId: idea.id, toType: "task", toId: createdTask.id });
    return { sourceIdeaId: idea.id, task: createdTask, inPlace: false, linkCreated: "idea_origin", replayed: created.replayed };
  }

  if (input.action === "idea_to_design") {
    const idea = await findItem(runtime, input.id);
    if (!idea || !isInboxIdeaNode(idea) || idea.deletedAt !== null) {
      throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
    }
    const slug = input.slug ?? `idea-${idea.id.slice(0, 8)}`;
    const created = await createDesign(runtime, {
      slug,
      title: idea.title,
      archetype: input.archetype,
      description: idea.body.slice(0, 3900) || undefined,
      projectId: input.projectId ?? idea.poolId ?? null,
      taskIds: input.keepIdea && idea.kind === "task" ? [idea.id] : [],
      bindCurrentSpace: input.bindCurrentSpace,
      artboards: [{ id: "overview", title: idea.title, width: 1440, layout: input.archetype === "diagram" ? "diagram" : "flow" }],
    }, ctx);
    await runtime.links.link({ relation: "idea_origin", fromType: "idea", fromId: idea.id, toType: "design", toId: created.designId });
    if (!input.keepIdea) {
      await runtime.boards.write({
        projectId: idea.projectId,
        requestId: `promote-design-${idea.id}`,
        operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
      }).catch(() => undefined);
    }
    runtime.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
    return { sourceIdeaId: idea.id, design: created, linkCreated: "idea_origin" };
  }

  if (input.action === "prompt_create") {
    const written = await runtime.prompts.write({
      ...(input.requestId ? { requestId: input.requestId } : {}),
      operation: {
        type: "create",
        fields: {
          title: input.title,
          body: input.body,
          tags: input.tags ?? [],
          pinned: input.pinned,
        },
      },
    });
    const prompt = written.file.prompts.find(p => p.id === written.promptId);
    runtime.stateBus?.emit("*", "board");
    return { prompt, replayed: written.replayed };
  }

  const prompt = await runtime.prompts.get(input.id);
  if (!prompt || prompt.deletedAt !== null) throw new AdminError("NOT_FOUND", `Prompt not found: ${input.id}`);

  if (input.action === "prompt_render") {
    const template = prompt.body || prompt.title;
    const { rendered, missing } = renderTemplateVars(template, input.vars);
    return { id: prompt.id, title: prompt.title, rendered, missingVariables: missing };
  }

  if (input.action === "prompt_delete") {
    const written = await runtime.prompts.write({
      ...(input.requestId ? { requestId: input.requestId } : {}),
      operation: { type: "delete", id: prompt.id, expectedRevision: prompt.revision },
    });
    runtime.stateBus?.emit("*", "board");
    return { deleted: prompt.id, replayed: written.replayed };
  }

  const patch: { title?: string; body?: string; tags?: string[]; pinned?: boolean } = {};
  if (input.title !== undefined) patch.title = input.title;
  if (input.body !== undefined) patch.body = input.body;
  if (input.tags !== undefined) patch.tags = input.tags;
  if (input.pinned !== undefined) patch.pinned = input.pinned;
  const written = await runtime.prompts.write({
    ...(input.requestId ? { requestId: input.requestId } : {}),
    operation: { type: "update", id: prompt.id, expectedRevision: prompt.revision, fields: patch },
  });
  runtime.stateBus?.emit("*", "board");
  return { prompt: written.file.prompts.find(p => p.id === prompt.id), replayed: written.replayed };
}

// ---- 7. pm_link --------------------------------------------------------------------

export async function mutateLink(runtime: AdminRuntime, raw: PmLinkInput, ctx: AdminContext = {}) {
  const input = pmLinkInputSchema.parse(raw);
  if (input.action !== "list") assertWritableActor(ctx, "project links");
  if (input.action === "list") {
    const edges = await runtime.links.list({
      ...(input.relation ? { relation: input.relation } : {}),
      ...(input.fromType ? { fromType: input.fromType } : {}),
      ...(input.fromId ? { fromId: input.fromId } : {}),
      ...(input.toType ? { toType: input.toType } : {}),
      ...(input.toId ? { toId: input.toId } : {}),
    });
    return { total: edges.length, edges };
  }

  if (input.action === "sync_space_to_task") {
    const task = await findItem(runtime, input.taskId);
    if (!task || task.kind !== "task" || task.deletedAt !== null) {
      throw new AdminError("NOT_FOUND", `Task not found: ${input.taskId}`);
    }
    const extraDesignRefs: string[] = [];
    const workspaces = await runtime.loadWorkspaces().catch(() => []);
    const ws = workspaces.find(w => w.workspaceId === input.workspaceId);
    const cwd = ws?.cwd ?? (ctx.workspaceId === input.workspaceId ? ctx.cwd : null);
    if (cwd) {
      const wsKey = keyFromDirectory(cwd);
      const legacy = await listDesigns({ root: designsRoot(runtime) }).catch(() => []);
      for (const entry of legacy) if (entry.key === wsKey) extraDesignRefs.push(designRef(entry.key, entry.slug));
    }
    const synced = await runtime.links.syncSpaceToTask(input.workspaceId, input.taskId, { extraDesignRefs, role: input.role });
    for (const ref of synced.syncedDesignIds) {
      const parsed = parseDesignRef(ref);
      if (parsed) {
        await updateDesignMeta(parsed.key, parsed.slug, { noteId: input.taskId, ...(task.poolId ? { poolId: task.poolId } : {}) }, runtime.env).catch(() => undefined);
      }
    }
    runtime.stateBus?.emit([input.workspaceId, "*"], "link");
    triggerTaskStatsSync(runtime, ctx, [input.workspaceId]);
    return { workspaceId: input.workspaceId, taskId: input.taskId, ...synced };
  }

  if (input.action === "link") {
    let fromId = input.fromId;
    let toId = input.toId;
    if (!isValidLinkEndpoints(input.relation, input.fromType, input.toType)) {
      throw new AdminError("VALIDATION_ERROR", `Invalid link endpoints for ${input.relation}: ${input.fromType} -> ${input.toType}`);
    }
    if (input.relation === "space_project") {
      const existingEdges = await runtime.links.list({ relation: "space_project", fromType: "space", fromId });
      const alreadyLinked = existingEdges.some(edge => edge.toId === toId);
      await runtime.links.setSpaceProject(fromId, toId);
      if (ctx.paseo) {
        void syncWorkspaceMetadataSafe(ctx.paseo, fromId, {
          [WORKSPACE_META_KEYS.POOL_ID]: toId,
        }).catch(() => undefined);
      }
      runtime.stateBus?.emit([fromId, "*"], "link");
      triggerTaskStatsSync(runtime, ctx, [fromId]);
      const [edge] = await runtime.links.list({ relation: "space_project", fromType: "space", fromId, toType: "project", toId });
      return { edge, created: !alreadyLinked };
    }
    if (input.fromType === "design") fromId = (await resolveDesign(runtime, fromId, ctx)).designId;
    if (input.toType === "design") toId = (await resolveDesign(runtime, toId, ctx)).designId;
    const result = await runtime.links.link({
      relation: input.relation,
      fromType: input.fromType,
      fromId,
      toType: input.toType,
      toId,
      ...(input.role ? { role: input.role } : {}),
    });
    // Keep design-meta.json aligned for legacy readers.
    if (input.relation === "design_project" || input.relation === "design_task") {
      const parsed = parseDesignRef(fromId);
      if (parsed) {
        await updateDesignMeta(
          parsed.key,
          parsed.slug,
          input.relation === "design_project" ? { poolId: toId } : { noteId: toId },
          runtime.env,
        ).catch(() => undefined);
      }
    }
    const touchedSpaces: string[] = [];
    if (input.fromType === "space") touchedSpaces.push(fromId);
    else if (input.toType === "space") touchedSpaces.push(toId);
    else if (ctx.workspaceId) touchedSpaces.push(ctx.workspaceId);
    if (touchedSpaces.length) runtime.stateBus?.emit([...touchedSpaces, "*"], "link");
    else runtime.stateBus?.emitAll("link");
    triggerTaskStatsSync(runtime, ctx, touchedSpaces);
    return result;
  }

  // unlink
  let fromId = input.fromId;
  let toId = input.toId;
  if (input.fromType === "design" && fromId) fromId = (await resolveDesign(runtime, fromId, ctx).catch(() => ({ designId: fromId! }))).designId;
  if (input.toType === "design" && toId) toId = (await resolveDesign(runtime, toId, ctx).catch(() => ({ designId: toId! }))).designId;
  const removed = await runtime.links.unlink({
    ...(input.relation ? { relation: input.relation } : {}),
    ...(input.fromType ? { fromType: input.fromType } : {}),
    ...(fromId ? { fromId } : {}),
    ...(input.toType ? { toType: input.toType } : {}),
    ...(toId ? { toId } : {}),
  });
  const touchedDesigns = new Set<string>();
  const touchedSpaces = new Set<string>(["*"]);
  const unlinkedSpaceProjects = new Set<string>();
  if (ctx.workspaceId) touchedSpaces.add(ctx.workspaceId);
  for (const edge of removed.removedEdges) {
    if (edge.fromType === "space") touchedSpaces.add(edge.fromId);
    if (edge.toType === "space") touchedSpaces.add(edge.toId);
    if (edge.relation === "space_project" && edge.fromType === "space") {
      unlinkedSpaceProjects.add(edge.fromId);
    }
    if (edge.fromType === "design" && (edge.relation === "design_project" || edge.relation === "design_task")) {
      touchedDesigns.add(edge.fromId);
    }
  }
  if (ctx.paseo && unlinkedSpaceProjects.size > 0) {
    for (const wsId of unlinkedSpaceProjects) {
      void syncWorkspaceMetadataSafe(ctx.paseo, wsId, {
        [WORKSPACE_META_KEYS.POOL_ID]: null,
      }).catch(() => undefined);
    }
  }
  if (touchedDesigns.size > 0) {
    const index = await runtime.links.snapshotIndex();
    for (const ref of touchedDesigns) {
      const parsed = parseDesignRef(ref);
      if (!parsed) continue;
      const remainingTasks = index.tasksByDesign.get(ref) ?? [];
      await updateDesignMeta(parsed.key, parsed.slug, {
        poolId: index.projectByDesign.get(ref) ?? null,
        noteId: remainingTasks[0]?.taskId ?? null,
      }, runtime.env).catch(() => undefined);
    }
  }
  if (touchedSpaces.size > 1) runtime.stateBus?.emit([...touchedSpaces], "link");
  else runtime.stateBus?.emitAll("link");
  triggerTaskStatsSync(runtime, ctx, touchedSpaces);
  return { removed: removed.removed };
}
