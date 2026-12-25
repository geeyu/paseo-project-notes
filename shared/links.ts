import { z } from "zod";

/**
 * First-class relation graph (`links.json`) decoupling entity identity from ownership/mounting.
 * Pure Zod schemas and string helpers shared across server, CLI, MCP, and client.
 */

export const linkEntityTypeSchema = z.enum(["design", "task", "project", "space", "idea"]);
export type LinkEntityType = z.infer<typeof linkEntityTypeSchema>;

export const linkRelationSchema = z.enum([
  "space_project",
  "design_task",
  "design_project",
  "design_space",
  "space_task",
  "idea_origin",
]);
export type LinkRelation = z.infer<typeof linkRelationSchema>;

export const linkRoleSchema = z.enum(["primary", "reference"]);
export type LinkRole = z.infer<typeof linkRoleSchema>;

export const linkEdgeSchema = z.object({
  id: z.string().min(1).max(1200),
  relation: linkRelationSchema,
  fromType: linkEntityTypeSchema,
  fromId: z.string().min(1).max(512),
  toType: linkEntityTypeSchema,
  toId: z.string().min(1).max(512),
  role: linkRoleSchema.optional(),
  agentId: z.string().max(160).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LinkEdge = z.infer<typeof linkEdgeSchema>;

export const linksFileSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative().default(0),
  edges: z.array(linkEdgeSchema).max(20_000).default([]),
  updatedAt: z.string(),
});
export type LinksFile = z.infer<typeof linksFileSchema>;

export const EMPTY_LINKS: LinksFile = {
  version: 1,
  revision: 0,
  edges: [],
  updatedAt: "1970-01-01T00:00:00.000Z",
};

/** Canonical design identifier across `links.json` and management APIs: `<key>/<slug>`. */
export function designRef(key: string, slug: string): string {
  return `${key}/${slug}`;
}

const SAFE_REF_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Splits `<key>/<slug>` back into safe path segments; returns null when malformed or unsafe. */
export function parseDesignRef(ref: string): { key: string; slug: string } | null {
  const trimmed = ref.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1 || trimmed.indexOf("/", slash + 1) !== -1) return null;
  const key = trimmed.slice(0, slash);
  const slug = trimmed.slice(slash + 1);
  if (!SAFE_REF_SEGMENT.test(key) || !SAFE_REF_SEGMENT.test(slug)) return null;
  return { key, slug };
}

/** Deterministic edge id so duplicate links stay idempotent without duplicating records. */
export function linkEdgeId(relation: LinkRelation, fromId: string, toId: string): string {
  return `${relation}:${fromId}->${toId}`;
}

/** True when a design library key uses the decoupled `dsn_<id>` namespace. */
export function isIndependentDesignKey(key: string): boolean {
  return /^dsn-[a-z0-9]{6,24}$/.test(key);
}

/** Endpoint types allowed for each relation. */
export const LINK_RELATION_ENDPOINTS: Record<LinkRelation, { from: LinkEntityType; to: LinkEntityType }> = {
  space_project: { from: "space", to: "project" },
  design_task: { from: "design", to: "task" },
  design_project: { from: "design", to: "project" },
  design_space: { from: "design", to: "space" },
  space_task: { from: "space", to: "task" },
  idea_origin: { from: "idea", to: "task" }, // note: idea_origin also permits `to: "design"`
};

export function isValidLinkEndpoints(relation: LinkRelation, fromType: LinkEntityType, toType: LinkEntityType): boolean {
  if (relation === "idea_origin") return fromType === "idea" && (toType === "task" || toType === "design");
  const expected = LINK_RELATION_ENDPOINTS[relation];
  return expected.from === fromType && expected.to === toType;
}
