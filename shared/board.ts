import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { dashboardUpdateSchema, noteVersionSchema, projectSchema, snapshotSchema, writeBoardInputSchema, type NoteFields, type NoteKind } from "./schema";
import { MEDIA_REFS_PER_REQUEST, mediaRefSchema, mediaUploadInputSchema } from "./media";

export * from "./schema";

export function newFields(kind: NoteKind, status: NoteFields["status"] = "todo", filing: { poolId?: string | null; workType?: NoteFields["workType"] } = {}): NoteFields {
  return { kind, status, title: "", body: "", priority: "normal", pinned: false, parentId: null,
    ...(kind === "task" ? { poolId: filing.poolId ?? null, workType: filing.workType ?? "requirement" } : {}) };
}

export const projectsRpc = defineRpc({
  name: "project-notes.projects",
  input: z.object({}),
  output: z.object({ projects: z.array(projectSchema) }),
});
export const readBoardRpc = defineRpc({
  name: "project-notes.read",
  input: z.object({ projectId: z.string().min(1).max(512) }),
  output: snapshotSchema,
});
export const readDashboardRpc = defineRpc({
  name: "project-notes.dashboard",
  input: z.object({ revision: z.string().max(128).optional(), refreshProjectIds: z.array(z.string().min(1).max(512)).max(4000).optional() }),
  output: dashboardUpdateSchema,
});
export const writeBoardRpc = defineRpc({
  name: "project-notes.write",
  input: writeBoardInputSchema,
  output: z.object({ board: snapshotSchema, itemId: z.string(), replayed: z.boolean() }),
});

/** Stores one pasted image and returns the reference a body embeds. Idempotent: the file name is the content hash. */
export const uploadMediaRpc = defineRpc({
  name: "project-notes.media.upload",
  input: mediaUploadInputSchema,
  output: z.object({ ref: mediaRefSchema }),
});

/** Stores an image the desktop file picker chose, by its on-disk path: the bytes never travel through the client. */
export const uploadMediaPathRpc = defineRpc({
  name: "project-notes.media.upload-path",
  input: z.object({ path: z.string().min(1).max(4096) }),
  output: z.object({ ref: mediaRefSchema }),
});
/** Resolves body image references to data URLs, so clients render them without reaching the host's filesystem. */
export const readMediaRpc = defineRpc({
  name: "project-notes.media.read",
  input: z.object({ refs: z.array(mediaRefSchema).max(MEDIA_REFS_PER_REQUEST) }),
  output: z.object({ images: z.array(z.object({ ref: mediaRefSchema, dataUrl: z.string(), width: z.number().int().nonnegative(), height: z.number().int().nonnegative() })) }),
});

/** Full historical bodies are requested only when the detail view opens them. */
export const readHistoryRpc = defineRpc({
  name: "project-notes.history",
  input: z.object({ projectId: z.string().min(1).max(512), itemId: z.string().uuid() }),
  output: z.object({ versions: z.array(noteVersionSchema), missing: z.boolean().default(false), missingCount: z.number().int().nonnegative().default(0), itemRevision: z.number().int().positive() }),
});
