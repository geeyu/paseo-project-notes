import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { dashboardUpdateSchema, itemSchema, noteVersionSchema, projectSchema, snapshotSchema, taskSummaryEntrySchema, writeBoardInputSchema, type NoteFields, type NoteKind } from "./schema";
import { MEDIA_REFS_PER_REQUEST, mediaRefSchema, mediaUploadInputSchema } from "./media";

export * from "./schema";

export function newFields(kind: NoteKind, status: NoteFields["status"] = "todo", filing: { poolId?: string | null; workType?: NoteFields["workType"] } = {}): NoteFields {
  return { kind, status, title: "", body: "", priority: "normal", pinned: false,
    ...(kind === "task" ? { poolId: filing.poolId ?? null, workType: filing.workType ?? "requirement" } : {}) };
}

export const projectsRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.projects",
  input: z.object({}),
  output: z.object({ projects: z.array(projectSchema) }),
}))();
export const readDashboardRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.dashboard",
  input: z.object({
    revision: z.string().max(128).optional(),
    refreshProjectIds: z.array(z.string().min(1).max(512)).max(4000).optional(),
    projection: z.enum(["full", "summary"]).optional(),
    includeTrash: z.boolean().optional(),
  }),
  output: dashboardUpdateSchema,
}))();
export const writeBoardRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.write",
  input: writeBoardInputSchema,
  output: z.object({
    board: snapshotSchema,
    itemId: z.string(),
    replayed: z.boolean(),
    compact: z.boolean().optional(),
    item: itemSchema.nullable().optional(),
    deletedItemId: z.string().optional(),
    boardRevision: z.number().int().nonnegative().optional(),
    dashboardRevision: z.string().optional(),
  }),
}))();
export const searchItemsRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.search",
  input: z.object({
    query: z.string().min(1).max(200),
    projectId: z.string().max(512).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  output: z.object({ ids: z.array(z.string()) }),
}))();

/** Focused single-task context read (~5 KB) for Side Peek and ChatFooter without fetching the full multi-board dashboard. */
export const readTaskContextRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.task-context",
  input: z.object({
    itemId: z.string().min(8).max(64),
    projectId: z.string().min(1).max(512).optional(),
  }),
  output: z.object({
    task: itemSchema.nullable(),
    ancestors: z.array(itemSchema),
    descendants: z.array(itemSchema),
    linkedSpaces: z.array(z.object({
      workspaceId: z.string(),
      title: z.string(),
      poolId: z.string().nullable().optional(),
      poolName: z.string().nullable().optional(),
      agentId: z.string().nullable().optional(),
      agentStatus: z.string().nullable().optional(),
      archived: z.boolean().default(false),
    })),
    linkedDesigns: z.array(z.object({
      key: z.string(),
      slug: z.string(),
      title: z.string(),
      lifecycleState: z.string(),
      openDecisions: z.number().int().nonnegative(),
      artboardCount: z.number().int().nonnegative().optional(),
      needsDevSync: z.boolean().optional(),
      activeBaseline: z.string().nullable().optional(),
      workingVersion: z.string().nullable().optional(),
      versionCount: z.number().int().nonnegative().optional(),
      branchCount: z.number().int().nonnegative().optional(),
      currentVersionId: z.string().max(64).nullable().optional(),
      primaryVersionId: z.string().max(64).nullable().optional(),
    })),
    /** Chronological (newest-first) concise AI/session summaries attached under this task node. */
    summaries: z.array(taskSummaryEntrySchema).optional(),
  }),
}))();

/** Stores one pasted image and returns the reference a body embeds. Idempotent: the file name is the content hash. */
export const uploadMediaRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.media.upload",
  input: mediaUploadInputSchema,
  output: z.object({ ref: mediaRefSchema }),
}))();

/** Stores an image the desktop file picker chose, by its on-disk path: the bytes never travel through the client. */
export const uploadMediaPathRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.media.upload-path",
  input: z.object({ path: z.string().min(1).max(4096) }),
  output: z.object({ ref: mediaRefSchema }),
}))();
/** Resolves body image references to data URLs, so clients render them without reaching the host's filesystem. */
export const readMediaRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.media.read",
  input: z.object({ refs: z.array(mediaRefSchema).max(MEDIA_REFS_PER_REQUEST) }),
  output: z.object({ images: z.array(z.object({ ref: mediaRefSchema, dataUrl: z.string(), width: z.number().int().nonnegative(), height: z.number().int().nonnegative() })) }),
}))();

/** Full historical bodies are requested only when the detail view opens them. */
export const readHistoryRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.history",
  input: z.object({ projectId: z.string().min(1).max(512), itemId: z.string().uuid() }),
  output: z.object({ versions: z.array(noteVersionSchema), missing: z.boolean().default(false), missingCount: z.number().int().nonnegative().default(0), itemRevision: z.number().int().positive() }),
}))();
