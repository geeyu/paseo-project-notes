import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const LIFECYCLE_SETTINGS_ID = "lifecycle";

/**
 * What finishing a task does to the agents it started. Archiving a worktree-backed workspace also removes its
 * worktree, so completed work stops taking disk; undoing completion brings the workspace and its conversation back.
 */
export const lifecycleSettings = defineSettings({
  id: LIFECYCLE_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    archiveOnDone: z.boolean().default(true),
    restoreOnReopen: z.boolean().default(true),
  }),
});
export type LifecycleSettings = z.infer<typeof lifecycleSettings.schema>;
