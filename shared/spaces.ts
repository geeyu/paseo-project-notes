import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { launchRecordSchema } from "./launch";
import { statusSchema } from "./schema";

/** A long-lived Paseo workspace bound to a pool or repository; tasks open pages inside it. */
export const spaceEntrySchema = z.object({
  key: z.string().min(1).max(600),
  workspaceId: z.string().min(1).max(512),
  title: z.string().max(200),
  projectId: z.string().min(1).max(512),
  poolId: z.string().max(512).nullable().optional(),
  isolation: z.enum(["local", "worktree"]),
  state: z.enum(["active", "archived"]),
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
});
export type SpaceEntry = z.infer<typeof spaceEntrySchema>;

export const spaceLogSchema = z.object({
  at: z.string().max(40),
  workspaceId: z.string().max(512),
  key: z.string().max(600),
  /** `tasks-finished` | `manual-close` | `pool-deleted` | `repo-unbound` */
  reason: z.string().max(60),
  archivedPages: z.number().int().nonnegative(),
});
export type SpaceLogEntry = z.infer<typeof spaceLogSchema>;

export const spacesFileSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), spaceEntrySchema),
  log: z.array(spaceLogSchema),
});
export type SpacesFile = z.infer<typeof spacesFileSchema>;

export const spacePageSchema = launchRecordSchema.extend({
  /** Live directory status when known: running / initializing / idle / error / closed / archived. */
  liveStatus: z.string().nullable().optional(),
  queued: z.boolean().optional(),
});
export type SpacePage = z.infer<typeof spacePageSchema>;

export const spaceTaskGroupSchema = z.object({
  itemId: z.string(),
  title: z.string().nullable(),
  status: statusSchema.nullable(),
  deleted: z.boolean(),
  active: z.boolean(),
  launchIds: z.array(z.string()),
});
export type SpaceTaskGroup = z.infer<typeof spaceTaskGroupSchema>;

export const spacePanelSpaceSchema = z.object({
  entry: spaceEntrySchema,
  running: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  activeTasks: z.number().int().nonnegative(),
  pages: z.array(spacePageSchema),
  tasks: z.array(spaceTaskGroupSchema),
});
export type SpacePanelSpace = z.infer<typeof spacePanelSpaceSchema>;

export const spacePanelRpc = defineRpc({
  name: "project-notes.space-panel",
  input: z.object({ workspaceId: z.string().max(512).optional(), key: z.string().max(600).optional() }),
  /** `log` is the shared Space archive log (`spaces.json.log`), newest last, read by the Space panel and 归档记录. */
  output: z.object({ spaces: z.array(spacePanelSpaceSchema), log: z.array(spaceLogSchema) }),
});

/** Manual close: archive the Space's pages and record it in the archive log; tasks themselves are kept. */
export const closeSpaceRpc = defineRpc({
  name: "project-notes.space-close",
  input: z.object({ workspaceId: z.string().max(512).optional(), key: z.string().max(600).optional() }),
  output: z.object({ ok: z.literal(true), entry: spaceEntrySchema }),
});
