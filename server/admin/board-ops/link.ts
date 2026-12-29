import { pmLinkInputSchema, type PmLinkInput } from "../../../shared/admin-contract";
import { designRef, isValidLinkEndpoints, parseDesignRef } from "../../../shared/links";
import { WORKSPACE_META_KEYS } from "../../../shared/space-checklist-schema";
import { keyFromDirectory } from "../../canvas/paths";
import { listDesigns, updateDesignMeta } from "../../design-library";
import { syncWorkspaceMetadataSafe } from "../../workspace-sync";
import {
  AdminError,
  assertWritableActor,
  designsRoot,
  isFullUuid,
  isShortUuidPrefix,
  resolveDesign,
  resolveTaskId,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
} from "../read-queries";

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
    const { item: task } = await resolveTaskId(runtime.boards, input.taskId, { includeDeleted: false });
    if (task.kind !== "task") {
      throw new AdminError("NOT_FOUND", `Task not found: ${input.taskId}`);
    }
    const extraDesignRefs: string[] = [];
    const workspaces = await runtime.loadWorkspaces().catch(() => []);
    const ws = workspaces.find(w => w.workspaceId === input.workspaceId && w.status !== "internal");
    const cwd = ws?.cwd ?? (ctx.workspaceId === input.workspaceId ? ctx.cwd : null);
    if (cwd) {
      const wsKey = keyFromDirectory(cwd);
      const legacy = await listDesigns({ root: designsRoot(runtime) }).catch(() => []);
      for (const entry of legacy) if (entry.key === wsKey) extraDesignRefs.push(designRef(entry.key, entry.slug));
    }
    const synced = await runtime.links.syncSpaceToTask(input.workspaceId, task.id, { extraDesignRefs, role: input.role });
    for (const ref of synced.syncedDesignIds) {
      const parsed = parseDesignRef(ref);
      if (parsed) {
        await updateDesignMeta(parsed.key, parsed.slug, { noteId: task.id, ...(task.poolId ? { poolId: task.poolId } : {}) }, runtime.env).catch(() => undefined);
      }
    }
    runtime.stateBus?.emit([input.workspaceId, "*"], "link");
    triggerTaskStatsSync(runtime, ctx, [input.workspaceId]);
    return { workspaceId: input.workspaceId, taskId: task.id, ...synced };
  }

  if (input.action === "link") {
    let fromId = input.fromId;
    let toId = input.toId;
    if (!isValidLinkEndpoints(input.relation, input.fromType, input.toType)) {
      throw new AdminError("VALIDATION_ERROR", `Invalid link endpoints for ${input.relation}: ${input.fromType} -> ${input.toType}`);
    }
    if (input.fromType === "task" || input.fromType === "idea") {
      if (isShortUuidPrefix(fromId)) {
        fromId = (await resolveTaskId(runtime.boards, fromId, { includeDeleted: false })).item.id;
      } else if (isFullUuid(fromId)) {
        fromId = fromId.trim().toLowerCase();
      }
    }
    if (input.toType === "task" || input.toType === "idea") {
      if (isShortUuidPrefix(toId)) {
        toId = (await resolveTaskId(runtime.boards, toId, { includeDeleted: false })).item.id;
      } else if (isFullUuid(toId)) {
        toId = toId.trim().toLowerCase();
      }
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
  const fromIsTaskOrIdea = input.fromType === "task" || input.fromType === "idea" || (!input.fromType && input.relation === "idea_origin");
  const toIsTaskOrIdea = input.toType === "task" || input.toType === "idea" || (!input.toType && (input.relation === "design_task" || input.relation === "space_task"));
  if (fromIsTaskOrIdea && fromId) {
    if (isFullUuid(fromId)) {
      fromId = fromId.trim().toLowerCase();
    } else if (isShortUuidPrefix(fromId)) {
      fromId = (await resolveTaskId(runtime.boards, fromId, { includeDeleted: true }).catch(err => {
        if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
        return { item: { id: fromId! } };
      })).item.id;
    }
  }
  if (toIsTaskOrIdea && toId) {
    if (isFullUuid(toId)) {
      toId = toId.trim().toLowerCase();
    } else if (isShortUuidPrefix(toId)) {
      toId = (await resolveTaskId(runtime.boards, toId, { includeDeleted: true }).catch(err => {
        if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
        return { item: { id: toId! } };
      })).item.id;
    }
  }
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
