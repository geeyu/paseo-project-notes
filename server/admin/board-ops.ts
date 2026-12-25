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
import { INBOX_PROJECT_ID, fieldsSchema, type LockableTaskField } from "../../shared/schema";
import {
  WORKSPACE_META_KEYS,
  computeChecklistStats,
  type SpaceChecklistMutationOp,
} from "../../shared/space-checklist-schema";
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

// ---- 4. pm_project -----------------------------------------------------------------

export async function mutateProject(runtime: AdminRuntime, raw: PmProjectInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "projects");
  const input = pmProjectInputSchema.parse(raw);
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

async function resolveChecklistTargetProject(
  runtime: AdminRuntime,
  workspaceId: string,
  explicitPoolId?: string | null,
): Promise<{ projectId: string; poolId: string | null; repoId?: string | null }> {
  const tax = await runtime.taxonomy.read().catch(() => null);
  const pools = tax?.pools ?? [];

  let wsRepoId: string | null = null;
  const liveWorkspaces = await runtime.loadWorkspaces().catch(() => []);
  const liveWs = liveWorkspaces.find(w => w.workspaceId === workspaceId);
  if (liveWs?.projectId) {
    wsRepoId = liveWs.projectId;
  } else {
    const spacesFile = await runtime.spaces.read().catch(() => null);
    const storedWs = spacesFile ? Object.values(spacesFile.entries).find(e => e.workspaceId === workspaceId) : undefined;
    if (storedWs?.projectId) wsRepoId = storedWs.projectId;
  }

  let resolvedPoolId: string | null = null;
  if (explicitPoolId && explicitPoolId !== "unassigned") {
    resolvedPoolId = explicitPoolId;
  } else if (explicitPoolId !== "unassigned") {
    const linkedPoolId = await runtime.links.spaceProjectOf(workspaceId).catch(() => null);
    if (linkedPoolId) {
      resolvedPoolId = linkedPoolId;
    } else if (wsRepoId) {
      const matched = pools.filter(pool => pool.repoIds.includes(wsRepoId!));
      if (matched.length === 1) resolvedPoolId = matched[0]!.id;
    }
  }

  const pool = resolvedPoolId ? pools.find(p => p.id === resolvedPoolId) ?? null : null;
  const repoId = wsRepoId ?? pool?.repoIds[0] ?? null;
  return { projectId: INBOX_PROJECT_ID, poolId: resolvedPoolId, repoId };
}

// ---- 5. pm_task --------------------------------------------------------------------

export async function mutateTask(runtime: AdminRuntime, raw: PmTaskInput, ctx: AdminContext = {}) {
  const input = pmTaskInputSchema.parse(raw);

  if (input.action === "checklist") {
    const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
    if (!workspaceId) {
      throw new AdminError("VALIDATION_ERROR", "checklist action requires workspaceId (or an active Paseo Space)");
    }
    const op = input.checklistOp ?? "list";
    if (op === "list") {
      const file = await runtime.checklists.read(workspaceId);
      return { workspaceId, file, stats: computeChecklistStats(file) };
    }
    assertWritableActor(ctx, "space checklists");

    let mutationOp: SpaceChecklistMutationOp;
    if (op === "add") {
      if (!input.text?.trim()) {
        throw new AdminError("VALIDATION_ERROR", "checklist add requires non-empty text");
      }
      mutationOp = { type: "add", text: input.text.trim(), source: ctx.agentId ? "agent" : "user" };
    } else if (op === "toggle") {
      if (!input.checklistId) {
        throw new AdminError("VALIDATION_ERROR", "checklist toggle requires checklistId");
      }
      mutationOp = {
        type: "toggle",
        id: input.checklistId,
        ...(input.done !== undefined ? { done: input.done } : {}),
      };
    } else if (op === "promote_task") {
      if (!input.checklistId) {
        throw new AdminError("VALIDATION_ERROR", "checklist promote_task requires checklistId");
      }
      mutationOp = {
        type: "promote_task",
        id: input.checklistId,
        ...(input.poolId !== undefined ? { poolId: input.poolId } : {}),
      };
    } else {
      mutationOp = { type: "clear_done" };
    }

    const result = await runtime.checklists.mutate({
      workspaceId,
      op: mutationOp,
      ...(op === "promote_task"
        ? { resolveProjectId: (wsId, poolId) => resolveChecklistTargetProject(runtime, wsId, poolId) }
        : {}),
    });
    if (ctx.paseo) {
      void runtime.checklists.syncWorkspaceMetadata(ctx.paseo, workspaceId, {
        [WORKSPACE_META_KEYS.CHECKLIST_STATS]: result.stats,
      }).catch(() => undefined);
    }
    return { workspaceId, ...result };
  }

  const requestId = input.requestId ?? `admin-${randomUUID()}`;
  assertWritableActor(ctx, "project tasks");

  if (input.action === "create") {
    const tax = await runtime.taxonomy.read().catch(() => null);
    const poolId = input.projectId === "unassigned" ? null : (input.projectId ?? null);
    if (poolId && tax && tax.pools.length > 0 && !tax.pools.some(p => p.id === poolId)) {
      throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${poolId}. Valid ids: ${tax.pools.map(p => p.id).join(", ")}`);
    }
    let repoId = input.repoId ?? null;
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
      poolId,
      repoId,
      workType: input.workType,
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
    });
    // Validate all design links up front so an invalid designId never leaves an orphan task.
    const resolvedDesigns = await Promise.all((input.linkDesignIds ?? []).map(arg => resolveDesign(runtime, arg, ctx)));
    const written = await runtime.boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId,
      operation: { type: "create", fields },
    });
    const linkedDesigns: string[] = [];
    for (const resolved of resolvedDesigns) {
      await runtime.links.link({ relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: written.itemId, role: "primary" });
      await updateDesignMeta(resolved.key, resolved.slug, { noteId: written.itemId, ...(poolId ? { poolId } : {}) }, runtime.env).catch(() => undefined);
      linkedDesigns.push(resolved.designId);
    }
    if (input.bindCurrentSpace && ctx.workspaceId) {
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
    runtime.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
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

  const patch: Record<string, unknown> = {};
  const locked = new Set<LockableTaskField>(existing.lockedFields ?? []);
  if (input.action === "transition") {
    if (input.status !== existing.status && locked.has("status") && !input.force) {
      throw new AdminError("FORBIDDEN_AGENT_ACTION", "Task field 'status' was explicitly locked by the user; pass force=true only on explicit user instruction");
    }
    patch.status = input.status;
  } else {
    const checkLock = (field: LockableTaskField, changed: boolean) => {
      if (changed && locked.has(field) && !input.force) {
        throw new AdminError("FORBIDDEN_AGENT_ACTION", `Task field '${field}' was explicitly locked by the user; pass force=true only on explicit user instruction`);
      }
    };
    if (input.title !== undefined) { checkLock("title", input.title !== existing.title); patch.title = input.title; }
    if (input.body !== undefined) patch.body = input.body;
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
    if (input.snapshot !== undefined) patch.snapshot = input.snapshot;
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

  if (input.action === "idea_create") {
    const requestId = input.requestId ?? `admin-${randomUUID()}`;
    const fields = fieldsSchema.parse({
      kind: "idea",
      title: input.title,
      body: input.body,
      status: "todo",
      priority: input.priority,
      pinned: input.pinned,
      tags: input.tags ?? [],
      poolId: input.projectId === "unassigned" ? null : (input.projectId ?? null),
    });
    const written = await runtime.boards.write({ projectId: INBOX_PROJECT_ID, requestId, operation: { type: "create", fields } });
    return { idea: written.board.items.find(i => i.id === written.itemId), replayed: written.replayed };
  }

  if (input.action === "idea_archive") {
    const idea = await findItem(runtime, input.id);
    if (!idea || idea.kind !== "idea") throw new AdminError("NOT_FOUND", `Idea not found: ${input.id}`);
    const written = await runtime.boards.write({
      projectId: idea.projectId,
      requestId: input.requestId ?? `admin-${randomUUID()}`,
      operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
    });
    return { archived: idea.id, replayed: written.replayed };
  }

  if (input.action === "idea_to_task") {
    const idea = await findItem(runtime, input.id);
    if (!idea || idea.kind !== "idea" || idea.deletedAt !== null) throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
    const created = await mutateTask(runtime, {
      action: "create",
      title: idea.title,
      body: idea.body,
      projectId: input.projectId ?? idea.poolId ?? null,
      workType: input.workType,
      priority: idea.priority,
      tags: idea.tags,
      requestId: input.requestId,
    }, ctx);
    const createdTask = created.task!;
    await runtime.links.link({ relation: "idea_origin", fromType: "idea", fromId: idea.id, toType: "task", toId: createdTask.id });
    if (!input.keepIdea) {
      await runtime.boards.write({
        projectId: idea.projectId,
        requestId: `promote-${idea.id}`,
        operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
      }).catch(() => undefined);
    }
    return { sourceIdeaId: idea.id, task: createdTask, linkCreated: "idea_origin" };
  }

  if (input.action === "idea_to_design") {
    const idea = await findItem(runtime, input.id);
    if (!idea || idea.kind !== "idea" || idea.deletedAt !== null) throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
    const slug = input.slug ?? `idea-${idea.id.slice(0, 8)}`;
    const created = await createDesign(runtime, {
      slug,
      title: idea.title,
      archetype: input.archetype,
      description: idea.body.slice(0, 3900) || undefined,
      projectId: input.projectId ?? idea.poolId ?? null,
      taskIds: [],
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
    return { sourceIdeaId: idea.id, design: created, linkCreated: "idea_origin" };
  }

  if (input.action === "prompt_create") {
    const fields = fieldsSchema.parse({
      kind: "prompt",
      title: input.title,
      body: input.body,
      status: "todo",
      priority: "normal",
      pinned: input.pinned,
      tags: input.tags ?? [],
      poolId: null,
    });
    const written = await runtime.boards.write({
      projectId: INBOX_PROJECT_ID,
      requestId: input.requestId ?? `admin-${randomUUID()}`,
      operation: { type: "create", fields },
    });
    return { prompt: written.board.items.find(i => i.id === written.itemId), replayed: written.replayed };
  }

  const prompt = await findItem(runtime, input.id);
  if (!prompt || prompt.kind !== "prompt" || prompt.deletedAt !== null) throw new AdminError("NOT_FOUND", `Prompt not found: ${input.id}`);

  if (input.action === "prompt_render") {
    const template = prompt.body || prompt.title;
    const { rendered, missing } = renderTemplateVars(template, input.vars);
    return { id: prompt.id, title: prompt.title, rendered, missingVariables: missing };
  }

  if (input.action === "prompt_delete") {
    const written = await runtime.boards.write({
      projectId: prompt.projectId,
      requestId: input.requestId ?? `admin-${randomUUID()}`,
      operation: { type: "delete", id: prompt.id, expectedRevision: prompt.revision },
    });
    return { deleted: prompt.id, replayed: written.replayed };
  }

  const patch: Record<string, unknown> = {};
  if (input.title !== undefined) patch.title = input.title;
  if (input.body !== undefined) patch.body = input.body;
  if (input.tags !== undefined) patch.tags = input.tags;
  if (input.pinned !== undefined) patch.pinned = input.pinned;
  const written = await runtime.boards.write({
    projectId: prompt.projectId,
    requestId: input.requestId ?? `admin-${randomUUID()}`,
    operation: { type: "update", id: prompt.id, expectedRevision: prompt.revision, fields: fieldsSchema.partial().parse(patch) },
  });
  return { prompt: written.board.items.find(i => i.id === prompt.id), replayed: written.replayed };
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
        void runtime.checklists.syncWorkspaceMetadata(ctx.paseo, fromId, {
          [WORKSPACE_META_KEYS.POOL_ID]: toId,
        }).catch(() => undefined);
      }
      runtime.stateBus?.emit([fromId, "*"], "link");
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
    if (input.fromType === "space") runtime.stateBus?.emit([fromId, "*"], "link");
    else if (input.toType === "space") runtime.stateBus?.emit([toId, "*"], "link");
    else if (ctx.workspaceId) runtime.stateBus?.emit([ctx.workspaceId, "*"], "link");
    else runtime.stateBus?.emitAll("link");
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
      void runtime.checklists.syncWorkspaceMetadata(ctx.paseo, wsId, {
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
  return { removed: removed.removed };
}
