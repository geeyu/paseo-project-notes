import { randomUUID } from "node:crypto";
import { pmIdeaPromptInputSchema, type PmIdeaPromptInput } from "../../../shared/admin-contract";
import { INBOX_PROJECT_ID, fieldsSchema } from "../../../shared/schema";
import { TaskService } from "../../services/task-service";
import { createDesign } from "../design-ops";
import {
  AdminError,
  assertWritableActor,
  isInboxIdeaNode,
  resolvePromptId,
  resolveTaskId,
  type AdminContext,
  type AdminRuntime,
} from "../read-queries";
import { normalizeNullableId, renderTemplateVars } from "./helpers";
import { mutateTask } from "./task";

function taskServiceFor(runtime: AdminRuntime): TaskService {
  return new TaskService({
    boards: runtime.boards,
    links: runtime.links,
    taxonomy: runtime.taxonomy,
    launches: runtime.launches,
    designs: runtime.designs,
    stateBus: runtime.stateBus,
    outbox: runtime.outbox,
    env: runtime.env,
    onHostObserved: runtime.onHostObserved,
    onTaskDone: runtime.onTaskDone,
    onTaskTransition: runtime.onTaskTransition,
  });
}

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
      poolId: (() => {
        const normalized = normalizeNullableId(input.projectId);
        return !normalized || normalized === "unassigned" ? null : normalized;
      })(),
      lastActor: actor,
    });
    const written = await taskServiceFor(runtime).writeBoard(
      { projectId: INBOX_PROJECT_ID, requestId, operation: { type: "create", fields } },
      { paseo: ctx.paseo },
    );
    return { idea: written.item ?? written.board.items.find(i => i.id === written.itemId), replayed: written.replayed };
  }

  if (input.action === "idea_archive") {
    const { item: idea } = await resolveTaskId(runtime.boards, input.id, { includeDeleted: false });
    if (!isInboxIdeaNode(idea)) throw new AdminError("NOT_FOUND", `Idea not found: ${input.id}`);
    const written = await taskServiceFor(runtime).writeBoard(
      {
        projectId: idea.projectId,
        requestId: input.requestId ?? `admin-${randomUUID()}`,
        operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
      },
      { previousItem: idea, paseo: ctx.paseo },
    );
    return { archived: idea.id, replayed: written.replayed };
  }

  if (input.action === "idea_to_task") {
    const { item: idea } = await resolveTaskId(runtime.boards, input.id, { includeDeleted: false });
    if (!isInboxIdeaNode(idea)) {
      throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
    }
    const normalizedTarget = input.projectId !== undefined ? normalizeNullableId(input.projectId) : undefined;
    const targetProjectId = normalizedTarget !== undefined
      ? (!normalizedTarget || normalizedTarget === "unassigned" ? null : normalizedTarget)
      : (idea.poolId ?? null);

    if (!input.keepIdea) {
      const tax = await runtime.taxonomy.read().catch(() => null);
      if (targetProjectId && tax && !tax.pools.some(p => p.id === targetProjectId)) {
        throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${targetProjectId}`);
      }
      const nextPool = targetProjectId ? tax?.pools.find(p => p.id === targetProjectId) : undefined;
      const nextRepoId = nextPool
        ? (idea.repoId && nextPool.repoIds.includes(idea.repoId) ? idea.repoId : (nextPool.repoIds[0] ?? null))
        : (idea.repoId ?? null);
      const written = await taskServiceFor(runtime).writeBoard(
        {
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
        },
        {
          clearAutoTransitionOnStatus: true,
          previousItem: idea,
          paseo: ctx.paseo,
          ...(ctx.workspaceId ? { extraWorkspaceIds: [ctx.workspaceId] } : {}),
        },
      );
      const updatedTask = written.item ?? written.board.items.find(i => i.id === idea.id)!;
      return { sourceIdeaId: idea.id, task: updatedTask, inPlace: true, replayed: written.replayed };
    }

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
    const { item: idea } = await resolveTaskId(runtime.boards, input.id, { includeDeleted: false });
    if (!isInboxIdeaNode(idea)) {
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
      await taskServiceFor(runtime).writeBoard(
        {
          projectId: idea.projectId,
          requestId: `promote-design-${idea.id}`,
          operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
        },
        { previousItem: idea, paseo: ctx.paseo },
      ).catch(() => undefined);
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

  const prompt = await resolvePromptId(runtime.prompts, input.id, { includeDeleted: false });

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
