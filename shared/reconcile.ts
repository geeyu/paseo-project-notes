import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { designLifecycleStateSchema, slugSchema } from "./canvas/design";

export {
  watchWorkspaceStateSub,
  workspaceStateEventSchema,
  type WorkspaceStateEvent,
} from "./workspace-state-sub";

export const reconcileActionItemSchema = /* @__PURE__ */ (() => z.object({
  entity: z.enum(["task", "design", "decision"]),
  id: z.string().max(260),
  title: z.string().max(200),
  action: z.enum(["created", "updated", "transitioned", "converged", "skipped"]),
  from: z.string().max(80).optional(),
  to: z.string().max(80).optional(),
  reason: z.string().max(500),
  applied: z.boolean(),
}))();
export type ReconcileActionItem = z.infer<typeof reconcileActionItemSchema>;

export const reconcileNowRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.reconcile-now",
  input: z.object({
    scope: z.enum(["workspace", "all"]).default("all"),
    workspaceId: z.string().min(1).max(160).optional(),
    agentId: z.string().min(1).max(160).optional(),
    dryRun: z.boolean().default(false),
  }),
  output: z.object({
    scope: z.enum(["workspace", "all"]),
    dryRun: z.boolean(),
    checkedTasks: z.number().int().nonnegative(),
    checkedDesigns: z.number().int().nonnegative(),
    changedCount: z.number().int().nonnegative(),
    skippedReason: z.string().max(200).optional(),
    aiStatus: z.enum(["applied", "unavailable", "failed", "skipped"]).optional(),
    error: z.string().max(400).optional(),
    actions: z.array(reconcileActionItemSchema),
    ranAt: z.string(),
  }),
}))();
export type ReconcileReport = z.infer<typeof reconcileNowRpc.output>;

export const undoReconcileDesignInputSchema = /* @__PURE__ */ (() => z.object({
  workspaceId: z.string().min(1).max(512),
  slug: slugSchema,
  /** Also reopen decisions that were automatically converged during the undone transition. */
  reopenDecisions: z.boolean().default(true),
}))();

export const undoReconcileDesignRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.canvas.undo_reconcile",
  input: undoReconcileDesignInputSchema,
  output: z.object({
    restoredState: designLifecycleStateSchema,
    reopenedDecisions: z.number().int().nonnegative(),
  }),
}))();

export const reopenDecisionRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.canvas.reopen_decision",
  input: z.object({
    workspaceId: z.string().min(1).max(512),
    slug: slugSchema,
    decisionId: z.string().min(1).max(64),
  }),
  output: z.object({
    decisionId: z.string(),
    status: z.literal("open"),
  }),
}))();

export const undoTaskTransitionRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.task.undo-auto-transition",
  input: z.object({
    projectId: z.string().min(1).max(512),
    itemId: z.string().uuid(),
  }),
  output: z.object({
    ok: z.literal(true),
    restoredStatus: z.enum(["inbox", "todo", "doing", "done"]),
  }),
}))();
