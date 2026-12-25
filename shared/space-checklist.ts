import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  spaceChecklistFileSchema,
  spaceChecklistMutationOpSchema,
  spaceChecklistStatsSchema,
  spaceInboxSnapshotSchema,
} from "./space-checklist-schema";

export * from "./space-checklist-schema";

/**
 * Paseo RPC contracts for Space Live Checklist & Global Space Inbox.
 */

export const spaceChecklistReadRpc = defineRpc({
  name: "project-notes.space.checklist-read",
  input: z.object({
    workspaceId: z.string().min(1).max(512),
  }),
  output: spaceChecklistFileSchema,
});

export const spaceChecklistMutateRpc = defineRpc({
  name: "project-notes.space.checklist-mutate",
  input: z.object({
    workspaceId: z.string().min(1).max(512),
    expectedRevision: z.number().int().nonnegative().optional(),
    op: spaceChecklistMutationOpSchema,
  }),
  output: z.object({
    file: spaceChecklistFileSchema,
    stats: spaceChecklistStatsSchema,
    promotedTaskId: z.string().nullable().optional(),
    promotedProjectId: z.string().nullable().optional(),
  }),
});

export const spaceSetProjectRpc = defineRpc({
  name: "project-notes.space.set-project",
  input: z.object({
    workspaceId: z.string().min(1).max(512),
    poolId: z.string().max(512).nullable(),
  }),
  output: z.object({
    ok: z.literal(true),
    workspaceId: z.string(),
    poolId: z.string().nullable(),
  }),
});

export const spaceInboxRpc = defineRpc({
  name: "project-notes.space.inbox",
  input: z.object({
    poolId: z.string().max(512).nullable().optional(),
    workspaceId: z.string().max(512).optional(),
  }),
  output: spaceInboxSnapshotSchema,
});

export const spaceDismissNeedsYouRpc = defineRpc({
  name: "project-notes.space.dismiss-needs-you",
  input: z.object({
    designRefs: z.array(z.string().min(1).max(320)).min(1).max(100),
    archive: z.boolean().optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    dismissedCount: z.number().int().nonnegative(),
  }),
});
