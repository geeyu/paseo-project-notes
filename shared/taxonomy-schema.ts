import { z } from "zod";
import { statusSchema, workTypeSchema } from "./schema";

/** Explicit repoId sentinel requesting a projectless Paseo managed workspace (`kind: "managed_directory"`). */
export const NO_REPO_ID = "__none__";

/**
 * Pools (需求池 / 逻辑项目) are the library's single grouping level: a task belongs to one pool.
 * Pure Zod schema with zero Paseo SDK runtime dependency so both the plugin and standalone CLI share it.
 */
export const poolColorSchema = /* @__PURE__ */ (() => z.enum(["blue", "violet", "green", "amber", "rose", "cyan", "gray"]))();
export const poolSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(512),
  name: z.string().trim().min(1).max(60),
  color: poolColorSchema,
  order: z.number().int(),
  createdAt: z.string(),
  /** Paseo projects (code repositories) this pool starts work in; the first is the default. */
  repoIds: z.array(z.string().trim().min(1).max(512)).max(20).default([]),
}))();
/** A saved view: the filters a person uses often, kept as a tab rather than retyped. */
export const savedFilterSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(40),
  poolId: z.string().max(512).nullable(),
  workType: workTypeSchema.nullable(),
  status: statusSchema.nullable(),
}))();
export const taxonomySchema = /* @__PURE__ */ (() => z.object({
  revision: z.number().int().nonnegative(),
  pools: z.array(poolSchema),
  /** Absent on files written before saved views existed. */
  filters: z.array(savedFilterSchema).max(40).default([]),
}))();
export type Taxonomy = z.infer<typeof taxonomySchema>;
export type Pool = z.infer<typeof poolSchema>;
export type SavedFilter = z.infer<typeof savedFilterSchema>;

export const taxonomyOperationSchema = /* @__PURE__ */ (() => z.discriminatedUnion("type", [
  z.object({ type: z.literal("pool.create"), name: z.string().trim().min(1).max(60), color: poolColorSchema.optional() }),
  z.object({ type: z.literal("pool.update"), id: z.string().min(1).max(512), name: z.string().trim().min(1).max(60).optional(), color: poolColorSchema.optional(), repoIds: z.array(z.string().trim().min(1).max(512)).max(20).optional() }),
  z.object({ type: z.literal("pool.move"), id: z.string().min(1).max(512), delta: z.union([z.literal(-1), z.literal(1)]) }),
  z.object({ type: z.literal("pool.delete"), id: z.string().min(1).max(512) }),
  z.object({ type: z.literal("filter.create"), filter: savedFilterSchema.omit({ id: true }) }),
  z.object({ type: z.literal("filter.update"), id: z.string().min(1).max(128), filter: savedFilterSchema.omit({ id: true }) }),
  z.object({ type: z.literal("filter.move"), id: z.string().min(1).max(128), delta: z.union([z.literal(-1), z.literal(1)]) }),
  z.object({ type: z.literal("filter.delete"), id: z.string().min(1).max(128) }),
]))();

export type TaxonomyOperation = z.infer<typeof taxonomyOperationSchema>;
