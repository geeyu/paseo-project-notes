import { z } from "zod";

/**
 * Pure Zod schemas and UID helpers for v0.26 Unified EntityNode Projection & Cross-Tree Graph.
 * Zero `@getpaseo/plugin` imports so CLI (`bin/notes.mjs`) and cold ESM bundles stay 100% devDependency-free.
 */
export const ENTITY_NODE_KINDS = ["task", "design", "space", "decision", "prompt"] as const;
export const entityNodeKindSchema = z.enum(ENTITY_NODE_KINDS);
export type EntityNodeKind = z.infer<typeof entityNodeKindSchema>;

export const ENTITY_RELATION_KINDS = [
  "parent_child",
  "design_task",
  "design_space",
  "space_task",
  "design_decision",
  "idea_origin",
] as const;
export const entityRelationKindSchema = z.enum(ENTITY_RELATION_KINDS);
export type EntityRelationKind = z.infer<typeof entityRelationKindSchema>;

export const entityNodeMetaSchema = z.object({
  taskProjectId: z.string().optional(),
  designKey: z.string().optional(),
  designSlug: z.string().optional(),
  decisionId: z.string().optional(),
  decisionStatus: z.string().optional(),
  decisionChosenOption: z.string().nullable().optional(),
  workspaceId: z.string().optional(),
  agentId: z.string().nullable().optional(),
  archived: z.boolean().optional(),
  versionCount: z.number().int().nonnegative().optional(),
  branchCount: z.number().int().nonnegative().optional(),
  workingVersion: z.string().optional(),
  activeBaseline: z.string().nullable().optional(),
  openDecisions: z.number().int().nonnegative().optional(),
  openComments: z.number().int().nonnegative().optional(),
  lockedFields: z.array(z.string()).optional(),
  userLockedState: z.boolean().optional(),
  pinned: z.boolean().optional(),
  priority: z.string().optional(),
  workType: z.string().optional(),
  tags: z.array(z.string()).optional(),
}).passthrough();
export type EntityNodeMeta = z.infer<typeof entityNodeMetaSchema>;

export const entityNodeSchema = z.object({
  uid: z.string().min(1),
  kind: entityNodeKindSchema,
  id: z.string().min(1),
  title: z.string(),
  subtitle: z.string().optional(),
  snippet: z.string().optional(),
  status: z.string(),
  poolId: z.string().nullable(),
  poolName: z.string().nullable().optional(),
  parentUid: z.string().nullable().optional(),
  updatedAt: z.string(),
  meta: entityNodeMetaSchema.default({}),
});
export type EntityNode = z.infer<typeof entityNodeSchema>;

export const entityRelationEdgeSchema = z.object({
  id: z.string().min(1),
  relation: entityRelationKindSchema,
  fromUid: z.string().min(1),
  toUid: z.string().min(1),
  role: z.string().nullable().optional(),
  mutable: z.boolean().default(false),
});
export type EntityRelationEdge = z.infer<typeof entityRelationEdgeSchema>;

export const entityBacklinkEntrySchema = z.object({
  edge: entityRelationEdgeSchema,
  node: entityNodeSchema,
});
export type EntityBacklinkEntry = z.infer<typeof entityBacklinkEntrySchema>;

export const entityBacklinksResponseSchema = z.object({
  node: entityNodeSchema.nullable(),
  incoming: z.array(entityBacklinkEntrySchema),
  outgoing: z.array(entityBacklinkEntrySchema),
  counts: z.object({
    total: z.number().int().nonnegative(),
    task: z.number().int().nonnegative(),
    design: z.number().int().nonnegative(),
    space: z.number().int().nonnegative(),
    decision: z.number().int().nonnegative(),
    prompt: z.number().int().nonnegative(),
  }),
});
export type EntityBacklinksResponse = z.infer<typeof entityBacklinksResponseSchema>;

export const entityGraphTaskItemSchema = z.object({
  node: entityNodeSchema,
  depth: z.number().int().nonnegative(),
  parentUid: z.string().nullable(),
  childCount: z.number().int().nonnegative(),
  linkedSpaceUids: z.array(z.string()),
  linkedDesignUids: z.array(z.string()),
});
export type EntityGraphTaskItem = z.infer<typeof entityGraphTaskItemSchema>;

export const entityGraphSpaceItemSchema = z.object({
  node: entityNodeSchema,
  archived: z.boolean(),
  agentId: z.string().nullable(),
  linkedTaskUids: z.array(z.string()),
  linkedDesignUids: z.array(z.string()),
});
export type EntityGraphSpaceItem = z.infer<typeof entityGraphSpaceItemSchema>;

export const entityGraphDesignVersionSchema = z.object({
  id: z.string(),
  label: z.string(),
  branch: z.string(),
  parentId: z.string().nullable(),
  isCurrent: z.boolean(),
  isPrimary: z.boolean(),
  baselineVersion: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type EntityGraphDesignVersion = z.infer<typeof entityGraphDesignVersionSchema>;

export const entityGraphDesignItemSchema = z.object({
  node: entityNodeSchema,
  versionCount: z.number().int().nonnegative(),
  branchCount: z.number().int().nonnegative(),
  currentVersionId: z.string().nullable(),
  primaryVersionId: z.string().nullable(),
  versions: z.array(entityGraphDesignVersionSchema),
  decisions: z.array(entityNodeSchema),
  linkedTaskUids: z.array(z.string()),
  linkedSpaceUids: z.array(z.string()),
});
export type EntityGraphDesignItem = z.infer<typeof entityGraphDesignItemSchema>;

export const entityGraphSnapshotSchema = z.object({
  focusUid: z.string().nullable(),
  nodes: z.array(entityNodeSchema),
  edges: z.array(entityRelationEdgeSchema),
  trees: z.object({
    tasks: z.array(entityGraphTaskItemSchema),
    spaces: z.array(entityGraphSpaceItemSchema),
    designs: z.array(entityGraphDesignItemSchema),
  }),
  generatedAt: z.string(),
});
export type EntityGraphSnapshot = z.infer<typeof entityGraphSnapshotSchema>;

export const entityActivitySourceSchema = z.enum([
  "domain_event",
  "task_summary",
  "workspace_event",
  "design_decision",
  "design_report",
  "design_comment",
  "design_delivery",
]);
export type EntityActivitySource = z.infer<typeof entityActivitySourceSchema>;

export const entityActivityEventSchema = z.object({
  id: z.string().min(1),
  uid: z.string().min(1),
  kind: entityNodeKindSchema,
  eventType: z.string().min(1),
  actor: z.string().min(1),
  title: z.string(),
  detail: z.string().optional(),
  timestamp: z.string(),
  source: entityActivitySourceSchema,
  commit: z.string().optional(),
  branch: z.string().optional(),
  locked: z.boolean().optional(),
});
export type EntityActivityEvent = z.infer<typeof entityActivityEventSchema>;

export function formatEntityUid(kind: EntityNodeKind, id: string): string {
  return `${kind}:${id}`;
}

export function parseEntityUid(uid: string): { kind: EntityNodeKind; id: string } | null {
  const sep = uid.indexOf(":");
  if (sep <= 0) return null;
  const rawKind = uid.slice(0, sep);
  const id = uid.slice(sep + 1).trim();
  if (!id) return null;
  const parsedKind = entityNodeKindSchema.safeParse(rawKind);
  if (!parsedKind.success) return null;
  return { kind: parsedKind.data, id };
}

export function decisionEntityId(designKey: string, designSlug: string, decisionId: string): string {
  return `${designKey}/${designSlug}#${decisionId}`;
}

const SAFE_ENTITY_REF_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_DECISION_ID = /^[^\u0000-\u001f\u007f/\\]{1,128}$/;

export function parseDecisionEntityId(rawId: string): { key: string; slug: string; decisionId: string } | null {
  if (!rawId || rawId.includes("\0") || rawId.includes("\\")) return null;
  const hashIdx = rawId.lastIndexOf("#");
  if (hashIdx <= 0 || hashIdx >= rawId.length - 1) return null;
  const refPart = rawId.slice(0, hashIdx);
  const decisionId = rawId.slice(hashIdx + 1).trim();
  const slashIdx = refPart.indexOf("/");
  if (slashIdx <= 0 || slashIdx >= refPart.length - 1) return null;
  const key = refPart.slice(0, slashIdx).trim();
  const slug = refPart.slice(slashIdx + 1).trim();
  if (!SAFE_ENTITY_REF_SEGMENT.test(key) || !SAFE_ENTITY_REF_SEGMENT.test(slug) || !SAFE_DECISION_ID.test(decisionId)) {
    return null;
  }
  if (key === "." || key === ".." || slug === "." || slug === "..") return null;
  return { key, slug, decisionId };
}

// ---- v1.0 Saved Views, Portfolio Rollup & Task↔Design Synergy ----

export const SAVED_VIEW_LAYOUTS = ["list", "tree", "board", "canvas"] as const;
export const savedViewLayoutSchema = z.enum(SAVED_VIEW_LAYOUTS);
export type SavedViewLayout = z.infer<typeof savedViewLayoutSchema>;

export const savedViewSortSchema = z.enum(["updated_desc", "title_asc", "status"]);
export type SavedViewSort = z.infer<typeof savedViewSortSchema>;

export const savedViewFiltersSchema = z.object({
  kinds: z.array(entityNodeKindSchema).max(5).optional(),
  statuses: z.array(z.string().min(1).max(40)).max(20).optional(),
  tags: z.array(z.string().min(1).max(40)).max(20).optional(),
  poolIds: z.array(z.string().min(1).max(160)).max(30).optional(),
  query: z.string().max(300).optional(),
  sortBy: savedViewSortSchema.optional(),
});
export type SavedViewFilters = z.infer<typeof savedViewFiltersSchema>;

export const savedViewSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().trim().min(1).max(80),
  layout: savedViewLayoutSchema,
  filters: savedViewFiltersSchema.default({}),
  pinned: z.boolean().default(false),
  sortOrder: z.number().int().default(0),
  builtin: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SavedView = z.infer<typeof savedViewSchema>;

export const savedViewLaneSchema = z.object({
  key: z.string(),
  label: z.string(),
  items: z.array(entityNodeSchema),
});
export type SavedViewLane = z.infer<typeof savedViewLaneSchema>;

export const savedViewTreeItemSchema = z.object({
  node: entityNodeSchema,
  depth: z.number().int().nonnegative(),
  parentUid: z.string().nullable(),
});
export type SavedViewTreeItem = z.infer<typeof savedViewTreeItemSchema>;

export const savedViewQueryOutputSchema = z.object({
  layout: savedViewLayoutSchema,
  total: z.number().int().nonnegative(),
  items: z.array(entityNodeSchema),
  lanes: z.array(savedViewLaneSchema),
  tree: z.array(savedViewTreeItemSchema),
  edges: z.array(entityRelationEdgeSchema),
  generatedAt: z.string(),
});
export type SavedViewQueryOutput = z.infer<typeof savedViewQueryOutputSchema>;

export const portfolioHealthSchema = z.enum(["healthy", "at_risk", "blocked"]);
export type PortfolioHealth = z.infer<typeof portfolioHealthSchema>;

export const portfolioBlockingDecisionSchema = z.object({
  uid: z.string(),
  designId: z.string(),
  designKey: z.string(),
  designSlug: z.string(),
  designTitle: z.string(),
  decisionId: z.string(),
  title: z.string(),
  updatedAt: z.string(),
});
export type PortfolioBlockingDecision = z.infer<typeof portfolioBlockingDecisionSchema>;

export const portfolioEvidenceItemSchema = z.object({
  kind: z.enum(["report", "baseline", "snapshot"]),
  title: z.string(),
  ref: z.string(),
  entityUid: z.string(),
  updatedAt: z.string(),
});
export type PortfolioEvidenceItem = z.infer<typeof portfolioEvidenceItemSchema>;

export const portfolioProjectRollupSchema = z.object({
  poolId: z.string().nullable(),
  poolName: z.string(),
  color: z.string().nullable().optional(),
  repoCount: z.number().int().nonnegative(),
  activeSpaceCount: z.number().int().nonnegative(),
  taskCounts: z.object({
    inbox: z.number().int().nonnegative(),
    todo: z.number().int().nonnegative(),
    doing: z.number().int().nonnegative(),
    done: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    overdue: z.number().int().nonnegative(),
    completionRate: z.number().min(0).max(100),
  }),
  designCounts: z.object({
    drafting: z.number().int().nonnegative(),
    inReview: z.number().int().nonnegative(),
    approved: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  blockingDecisions: z.array(portfolioBlockingDecisionSchema),
  evidenceCount: z.number().int().nonnegative(),
  latestEvidence: z.array(portfolioEvidenceItemSchema),
  health: portfolioHealthSchema,
  healthReasons: z.array(z.string()),
  updatedAt: z.string(),
});
export type PortfolioProjectRollup = z.infer<typeof portfolioProjectRollupSchema>;

export const portfolioRollupOutputSchema = z.object({
  generatedAt: z.string(),
  summary: z.object({
    totalProjects: z.number().int().nonnegative(),
    blockedProjects: z.number().int().nonnegative(),
    atRiskProjects: z.number().int().nonnegative(),
    healthyProjects: z.number().int().nonnegative(),
    totalActiveTasks: z.number().int().nonnegative(),
    totalDoneTasks: z.number().int().nonnegative(),
    overallCompletionRate: z.number().min(0).max(100),
    totalDesigns: z.number().int().nonnegative(),
    approvedDesigns: z.number().int().nonnegative(),
    totalBlockingDecisions: z.number().int().nonnegative(),
    totalEvidence: z.number().int().nonnegative(),
  }),
  projects: z.array(portfolioProjectRollupSchema),
});
export type PortfolioRollupOutput = z.infer<typeof portfolioRollupOutputSchema>;

export const taskForkDesignBranchInputSchema = z.object({
  taskId: z.string().min(1).max(160),
  designId: z.string().min(1).max(260).optional(),
  branch: z.string().trim().min(1).max(64).optional(),
  fromVersionId: z.string().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(80).optional(),
  note: z.string().max(1000).optional(),
});
export type TaskForkDesignBranchInput = z.infer<typeof taskForkDesignBranchInputSchema>;

export const taskForkDesignBranchOutputSchema = z.object({
  taskId: z.string(),
  designId: z.string(),
  designKey: z.string(),
  designSlug: z.string(),
  branch: z.string(),
  versionId: z.string(),
  versionLabel: z.string(),
  linkCreated: z.boolean(),
});
export type TaskForkDesignBranchOutput = z.infer<typeof taskForkDesignBranchOutputSchema>;
