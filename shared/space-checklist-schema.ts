import { z } from "zod";
import { statusSchema, taskSnapshotSchema, workTypeSchema } from "./schema";

/**
 * Pure Zod schemas & helpers for Space Context Views, Global Space Inbox, and Interactive Timeline Action Cards.
 * Kept free of `@getpaseo/plugin` so the standalone CLI (`bin/notes.mjs`) bundles cleanly with prod deps only.
 */

export const WORKSPACE_META_KEYS = {
  POOL_ID: "project-notes.poolId",
  NEEDS_YOU: "project-notes.needsYou",
  TASK_STATS: "project-notes.taskStats",
  /** Legacy metadata key retained for backward compatibility on read. */
  CHECKLIST_STATS: "project-notes.checklistStats",
  SUMMARY_DIGEST: "project-notes.summaryDigest",
} as const;

export const AGENT_META_KEYS = {
  NEEDS_YOU: "project-notes.needsYou",
  LAST_DIGEST_TURN: "project-notes.lastDigestTurnId",
} as const;

/** Paseo timeline renderer `kind` MUST strictly match `/^[a-z][a-z0-9-]*$/` (no dots or uppercase). */
export const TURN_DIGEST_TIMELINE_KIND = "turn-digest" as const;
/** Interactive 1-click timeline card for tiered auto-project creation/binding/switching. */
export const PROJECT_ACTION_TIMELINE_KIND = "project-action" as const;

export const checklistItemKindSchema = z.enum(["item", "suggested", "decision_pin"]);
export type ChecklistItemKind = z.infer<typeof checklistItemKindSchema>;

export const checklistItemSourceSchema = z.enum(["user", "agent", "reconciler"]);
export type ChecklistItemSource = z.infer<typeof checklistItemSourceSchema>;

export const checklistItemSchema = z.object({
  id: z.string().min(1).max(80),
  text: z.string().trim().min(1).max(300),
  done: z.boolean(),
  locked: z.boolean().default(false),
  source: checklistItemSourceSchema.default("user"),
  kind: checklistItemKindSchema.default("item"),
  promotedTaskId: z.string().max(160).nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastTurnId: z.string().max(160).nullable().default(null),
});
export type ChecklistItem = z.infer<typeof checklistItemSchema>;

export const spaceSummaryDigestSchema = z.object({
  text: z.string().max(400),
  turnId: z.string().max(160).optional(),
  headCommit: z.string().max(64).optional(),
  at: z.string(),
});
export type SpaceSummaryDigest = z.infer<typeof spaceSummaryDigestSchema>;

export const spaceChecklistFileSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative().default(0),
  workspaceId: z.string().min(1).max(512),
  updatedAt: z.string(),
  archivedAt: z.string().nullable().optional(),
  summaryDigest: spaceSummaryDigestSchema.nullable().optional(),
  items: z.array(checklistItemSchema).max(60).default([]),
});
export type SpaceChecklistFile = z.infer<typeof spaceChecklistFileSchema>;

export const spaceChecklistStatsSchema = z.object({
  open: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  suggested: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type SpaceChecklistStats = z.infer<typeof spaceChecklistStatsSchema>;

/** Zero-polling task & design counts synced into `workspace.metadata[WORKSPACE_META_KEYS.TASK_STATS]`. */
export const spaceTaskStatsSchema = z.object({
  active: z.number().int().nonnegative(),
  doing: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  inbox: z.number().int().nonnegative().default(0),
  designs: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
});
export type SpaceTaskStats = z.infer<typeof spaceTaskStatsSchema>;

export const spaceNeedsYouMetaSchema = z.object({
  count: z.number().int().nonnegative(),
  reason: z.enum(["permission", "error", "decision", "review"]),
  at: z.string(),
});
export type SpaceNeedsYouMeta = z.infer<typeof spaceNeedsYouMetaSchema>;

export function emptySpaceChecklist(workspaceId: string): SpaceChecklistFile {
  return {
    version: 1,
    revision: 0,
    workspaceId,
    updatedAt: "1970-01-01T00:00:00.000Z",
    archivedAt: null,
    summaryDigest: null,
    items: [],
  };
}

export function computeChecklistStats(file: SpaceChecklistFile): SpaceChecklistStats {
  let open = 0;
  let done = 0;
  let suggested = 0;
  for (const item of file.items) {
    if (item.kind === "suggested") {
      if (!item.done) suggested += 1;
      continue;
    }
    if (item.done) done += 1;
    else open += 1;
  }
  return { open, done, suggested, updatedAt: file.updatedAt };
}

export const spaceChecklistMutationOpSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("add"),
    text: z.string().trim().min(1).max(300),
    kind: checklistItemKindSchema.optional(),
    source: checklistItemSourceSchema.optional(),
  }),
  z.object({
    type: z.literal("toggle"),
    id: z.string().min(1).max(80),
    done: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("edit"),
    id: z.string().min(1).max(80),
    text: z.string().trim().min(1).max(300),
  }),
  z.object({
    type: z.literal("remove"),
    id: z.string().min(1).max(80),
  }),
  z.object({
    type: z.literal("accept"),
    id: z.string().min(1).max(80),
  }),
  z.object({
    type: z.literal("dismiss"),
    id: z.string().min(1).max(80),
  }),
  z.object({
    type: z.literal("promote_task"),
    id: z.string().min(1).max(80),
    poolId: z.string().max(512).nullable().optional(),
  }),
  z.object({
    type: z.literal("clear_done"),
  }),
]);
export type SpaceChecklistMutationOp = z.infer<typeof spaceChecklistMutationOpSchema>;

export const needsYouItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["permission", "error", "decision", "design_review", "dev_sync"]),
  title: z.string().max(240),
  subtitle: z.string().max(300).optional(),
  workspaceId: z.string().max(512).nullable().optional(),
  agentId: z.string().max(160).nullable().optional(),
  designKey: z.string().max(200).nullable().optional(),
  designSlug: z.string().max(120).nullable().optional(),
  itemId: z.string().max(160).nullable().optional(),
  poolId: z.string().max(512).nullable().optional(),
  count: z.number().int().positive().optional(),
  at: z.string(),
});
export type NeedsYouItem = z.infer<typeof needsYouItemSchema>;

export const spaceInboxTaskSchema = z.object({
  projectId: z.string(),
  itemId: z.string(),
  parentId: z.string().uuid().nullable().optional().default(null),
  title: z.string(),
  body: z.string().default(""),
  status: statusSchema,
  workType: workTypeSchema.default("requirement"),
  priority: z.enum(["normal", "high"]).default("normal"),
  pinned: z.boolean().default(false),
  poolId: z.string().max(512).nullable().optional().default(null),
  repoId: z.string().max(512).nullable().optional().default(null),
  revision: z.number().int().positive().default(1),
  autoSummary: z.string().optional(),
  snapshot: taskSnapshotSchema.nullable().optional(),
  lastActor: z.enum(["user", "reconciler", "agent"]).optional(),
  hasUndo: z.boolean().optional(),
  /** Bidirectional Task -> Design references (`<key>/<slug>`). */
  designRefs: z.array(z.string()).default([]),
  createdAt: z.string().default(""),
  updatedAt: z.string().default(""),
});
export type SpaceInboxTask = z.infer<typeof spaceInboxTaskSchema>;

export const spaceInboxDesignSchema = z.object({
  key: z.string(),
  slug: z.string(),
  title: z.string(),
  lifecycleState: z.string(),
  openDecisions: z.number().int().nonnegative(),
  needsDevSync: z.boolean().optional(),
  activeBaseline: z.string().nullable().optional(),
  workingVersion: z.string().nullable().optional(),
  /** Bidirectional Design -> Task IDs. */
  taskIds: z.array(z.string()).default([]),
});
export type SpaceInboxDesign = z.infer<typeof spaceInboxDesignSchema>;

export const spaceInboxEntrySchema = z.object({
  workspaceId: z.string(),
  title: z.string(),
  projectId: z.string().nullable().optional(),
  poolId: z.string().nullable().optional(),
  poolName: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  agentStatus: z.string().nullable().optional(),
  attention: z.string().nullable().optional(),
  archived: z.boolean().default(false),
  checklistOpen: z.number().int().nonnegative().default(0),
  checklistDone: z.number().int().nonnegative().default(0),
  checklistSuggested: z.number().int().nonnegative().default(0),
  summaryDigest: spaceSummaryDigestSchema.nullable().optional(),
  items: z.array(checklistItemSchema).default([]),
  linkedTasks: z.array(spaceInboxTaskSchema).default([]),
  linkedDesigns: z.array(spaceInboxDesignSchema).default([]),
  updatedAt: z.string(),
});
export type SpaceInboxEntry = z.infer<typeof spaceInboxEntrySchema>;

export const spaceInboxSnapshotSchema = z.object({
  generatedAt: z.string(),
  needsYou: z.array(needsYouItemSchema),
  spaces: z.array(spaceInboxEntrySchema),
  totals: z.object({
    needsYouCount: z.number().int().nonnegative(),
    activeSpaces: z.number().int().nonnegative().default(0),
    activeTasks: z.number().int().nonnegative().default(0),
    activeSpacesWithChecklist: z.number().int().nonnegative().default(0),
    openChecklistItems: z.number().int().nonnegative().default(0),
    inboxTasks: z.number().int().nonnegative().default(0),
    todoTasks: z.number().int().nonnegative(),
    doingTasks: z.number().int().nonnegative(),
    doneTasks: z.number().int().nonnegative(),
  }),
});
export type SpaceInboxSnapshot = z.infer<typeof spaceInboxSnapshotSchema>;

export const turnDigestTimelineSchema = z.object({
  turnId: z.string().max(160),
  summary: z.string().max(400),
  headCommit: z.string().max(64).optional(),
  checklistDoneCount: z.number().int().nonnegative().default(0),
  checklistOpenCount: z.number().int().nonnegative().default(0),
  taskTransitions: z.array(z.object({
    projectId: z.string(),
    itemId: z.string(),
    title: z.string(),
    from: statusSchema,
    to: statusSchema,
    undoable: z.boolean().default(true),
  })).max(20).default([]),
  designTransitions: z.array(z.object({
    workspaceId: z.string(),
    slug: z.string(),
    title: z.string(),
    from: z.string(),
    to: z.string(),
    undoable: z.boolean().default(true),
  })).max(20).default([]),
  at: z.string(),
});
export type TurnDigestTimelineData = z.infer<typeof turnDigestTimelineSchema>;

/** Interactive timeline card for tiered auto-project creation, binding, and mid-session switching. */
export const projectActionTimelineSchema = z.object({
  actionId: z.string().min(1).max(160),
  mode: z.enum(["applied", "proposal"]),
  kind: z.enum(["auto_create_pool", "auto_bind_pool", "switch_pool", "create_and_switch_pool"]),
  workspaceId: z.string().min(1).max(512),
  title: z.string().max(240),
  reason: z.string().max(400).optional(),
  targetPoolId: z.string().max(512).nullable().default(null),
  targetPoolName: z.string().max(120),
  previousPoolId: z.string().max(512).nullable().default(null),
  previousPoolName: z.string().max(120).nullable().default(null),
  repoId: z.string().max(512).nullable().default(null),
  migrateSpaceTasks: z.boolean().default(true),
  migratedTasks: z.number().int().nonnegative().default(0),
  at: z.string(),
});
export type ProjectActionTimelineData = z.infer<typeof projectActionTimelineSchema>;

/** Params schema for the Paseo native single-slot Side Peek workspace panel (`page-peek`). Rejects `{}` so it stays hidden from manual tab launchers. */
export const pagePeekParamsSchema = z.object({
  entityType: z.enum(["task", "design"]),
  entityId: z.string().min(1).max(260),
  projectId: z.string().max(512).optional(),
  slug: z.string().max(120).optional(),
});
export type PagePeekParams = z.infer<typeof pagePeekParamsSchema>;
