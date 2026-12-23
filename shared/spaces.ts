import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { launchRecordSchema } from "./launch";
import { statusSchema } from "./schema";
import { spaceEntrySchema, spaceLogSchema } from "./spaces-schema";

export {
  spaceEntrySchema,
  spaceLogSchema,
  spacesFileSchema,
  type SpaceEntry,
  type SpaceLogEntry,
  type SpacesFile,
} from "./spaces-schema";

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
