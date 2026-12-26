import { z } from "zod";

/** Pure persistence schema for `spaces.json` with zero Paseo SDK runtime dependency. */
export const spaceEntrySchema = z.object({
  key: z.string().min(1).max(600),
  workspaceId: z.string().min(1).max(512),
  title: z.string().max(200),
  projectId: z.string().min(1).max(512).nullable(),
  poolId: z.string().max(512).nullable().optional(),
  isolation: z.enum(["local", "worktree", "managed"]),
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
