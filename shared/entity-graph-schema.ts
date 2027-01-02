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
