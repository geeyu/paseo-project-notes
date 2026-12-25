import { z } from "zod";
import { statusSchema } from "./schema";

/**
 * Pure Zod schemas & helpers for Space Live Checklist & Global Space Inbox (Zero-Burden Flow).
 * Kept free of `@getpaseo/plugin` so the standalone CLI (`bin/notes.mjs`) bundles cleanly with prod deps only.
 */

export const WORKSPACE_META_KEYS = {
  POOL_ID: "project-notes.poolId",
  NEEDS_YOU: "project-notes.needsYou",
  CHECKLIST_STATS: "project-notes.checklistStats",
  SUMMARY_DIGEST: "project-notes.summaryDigest",
} as const;

export const AGENT_META_KEYS = {
  NEEDS_YOU: "project-notes.needsYou",
  LAST_DIGEST_TURN: "project-notes.lastDigestTurnId",
} as const;

/** Paseo timeline renderer `kind` MUST strictly match `/^[a-z][a-z0-9-]*$/` (no dots or uppercase). */
export const TURN_DIGEST_TIMELINE_KIND = "turn-digest" as const;

export const checklistItemKindSchema = z.enum(["item", "suggested", "decision_pin"]);
export type ChecklistItemKind = z.infer<typeof checklistItemKindSchema>;

export const checklistItemSourceSchema = z.enum(["user", "agent", "reconciler"]);
export type ChecklistItemSource = z.infer<typeof checklistItemSourceSchema>;

export const checklistItemSchema = z.object({
  id: z.string().min(1).max(80),
  text: z.string().trim().min(1).max(300),
  done: z.boolean(),
  /** True once created/edited/toggled by the human; background reconcilers must never overwrite or clear it. */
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
  checklistOpen: z.number().int().nonnegative(),
  checklistDone: z.number().int().nonnegative(),
  checklistSuggested: z.number().int().nonnegative(),
  summaryDigest: spaceSummaryDigestSchema.nullable().optional(),
  items: z.array(checklistItemSchema),
  linkedTasks: z.array(z.object({
    projectId: z.string(),
    itemId: z.string(),
    title: z.string(),
    status: statusSchema,
    autoSummary: z.string().optional(),
    lastActor: z.enum(["user", "reconciler", "agent"]).optional(),
    hasUndo: z.boolean().optional(),
  })),
  linkedDesigns: z.array(z.object({
    key: z.string(),
    slug: z.string(),
    title: z.string(),
    lifecycleState: z.string(),
    openDecisions: z.number().int().nonnegative(),
    needsDevSync: z.boolean().optional(),
  })),
  updatedAt: z.string(),
});
export type SpaceInboxEntry = z.infer<typeof spaceInboxEntrySchema>;

export const spaceInboxSnapshotSchema = z.object({
  generatedAt: z.string(),
  needsYou: z.array(needsYouItemSchema),
  spaces: z.array(spaceInboxEntrySchema),
  totals: z.object({
    needsYouCount: z.number().int().nonnegative(),
    activeSpacesWithChecklist: z.number().int().nonnegative(),
    openChecklistItems: z.number().int().nonnegative(),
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
  })).default([]),
  designTransitions: z.array(z.object({
    workspaceId: z.string(),
    slug: z.string(),
    title: z.string(),
    from: z.string(),
    to: z.string(),
    undoable: z.boolean().default(true),
  })).default([]),
  at: z.string(),
});
export type TurnDigestTimelineData = z.infer<typeof turnDigestTimelineSchema>;
