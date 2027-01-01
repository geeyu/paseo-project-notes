import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const workspaceStateReasonSchema = /* @__PURE__ */ (() => z.enum([
  "reconciled",
  "board",
  "link",
  "design",
  "design:comment",
  "design:tweak",
  "launch",
  "checklist",
  "attention",
  "prompt",
  "taxonomy",
]))();
export type WorkspaceStateReason = z.infer<typeof workspaceStateReasonSchema>;

/** Real-time event pushed when any task, link, or design state affecting a workspace (or the global board) changes. */
export const workspaceStateEventSchema = /* @__PURE__ */ (() => z.object({
  version: z.number().int().nonnegative(),
  workspaceId: z.string().max(160),
  reason: workspaceStateReasonSchema.default("reconciled"),
  at: z.string(),
  originRequestId: z.string().max(160).optional(),
  totals: z.record(z.string(), z.number()).optional(),
}))();
export type WorkspaceStateEvent = z.infer<typeof workspaceStateEventSchema>;

/**
 * Streams live state-version bumps for a single workspace (chat footer) or `"*"` (board / design gallery),
 * so background reconciliation and agent writes surface in the UI with zero polling lag.
 */
export const watchWorkspaceStateSub = /* @__PURE__ */ (() => defineSubscription({
  name: "project-notes.watch-workspace-state",
  input: z.object({
    workspaceId: z.string().min(1).max(160),
  }),
  event: workspaceStateEventSchema,
}))();
