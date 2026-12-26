import { z } from "zod";
import { statusSchema, taskSnapshotSchema, workTypeSchema } from "./schema";

/**
 * Pure Zod schemas & helpers for Space Context Views, Global Space Inbox, Side Peek, and Interactive Timeline Cards.
 * Kept free of `@getpaseo/plugin` so the standalone CLI (`bin/notes.mjs`) bundles cleanly with prod deps only.
 */

export const WORKSPACE_META_KEYS = {
  POOL_ID: "project-notes.poolId",
  /** Set to true when the user explicitly unassigns/undoes a Space's project so auto-binding never re-attaches it. */
  POOL_UNASSIGNED_BY_USER: "project-notes.poolUnassignedByUser",
  NEEDS_YOU: "project-notes.needsYou",
  TASK_STATS: "project-notes.taskStats",
  /** Pending project-action card queued when Space creation runs before its first Agent exists. */
  PENDING_PROJECT_ACTION: "project-notes.pendingProjectAction",
  /** Last reconciled Git HEAD commit hash for reload-safe `commitChanged` detection. */
  LAST_HEAD: "project-notes.lastHead",
  /** Legacy metadata key retained read-only for one release cycle. */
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

export const spaceSummaryDigestSchema = z.object({
  text: z.string().max(400),
  turnId: z.string().max(160).optional(),
  headCommit: z.string().max(64).optional(),
  at: z.string(),
});
export type SpaceSummaryDigest = z.infer<typeof spaceSummaryDigestSchema>;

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
  lastAutoTransitionAt: z.string().optional(),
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
  summaryDigest: spaceSummaryDigestSchema.nullable().optional(),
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
  /** Legacy fields tolerated on historical timeline rows. */
  checklistDoneCount: z.number().int().nonnegative().optional().default(0),
  checklistOpenCount: z.number().int().nonnegative().optional().default(0),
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
