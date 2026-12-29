import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** Real-time event pushed when any task, link, or design state affecting a workspace (or the global board) changes. */
export const workspaceStateEventSchema = z.object({
  version: z.number().int().nonnegative(),
  workspaceId: z.string().max(160),
  reason: z.enum(["reconciled", "board", "link", "design", "launch", "checklist", "attention"]).default("reconciled"),
  at: z.string(),
});
export type WorkspaceStateEvent = z.infer<typeof workspaceStateEventSchema>;

/**
 * Streams live state-version bumps for a single workspace (chat footer) or `"*"` (board / design gallery),
 * so background reconciliation and agent writes surface in the UI with zero polling lag.
 */
export const watchWorkspaceStateSub = defineSubscription({
  name: "project-notes.watch-workspace-state",
  input: z.object({
    workspaceId: z.string().min(1).max(160),
  }),
  event: workspaceStateEventSchema,
});
