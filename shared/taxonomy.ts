import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { statusSchema, workTypeSchema } from "./schema";

/**
 * Pools (需求池) and modules (模块) are the library's tree: AI 伴学 → 训练营 → tasks. They are stored once for the host,
 * independent of Paseo projects: a pool is a way to think, a Paseo project is only where an agent runs.
 */
export const poolColorSchema = z.enum(["blue", "violet", "green", "amber", "rose", "cyan", "gray"]);
export const poolSchema = z.object({
  id: z.string().min(1).max(512),
  name: z.string().trim().min(1).max(60),
  color: poolColorSchema,
  order: z.number().int(),
  createdAt: z.string(),
  /** Paseo projects (code repositories) this pool starts work in; the first is the default. */
  repoIds: z.array(z.string().max(512)).max(20).default([]),
});
export const moduleSchema = z.object({
  id: z.string().min(1).max(128),
  poolId: z.string().min(1).max(512),
  name: z.string().trim().min(1).max(60),
  order: z.number().int(),
  createdAt: z.string(),
  /** The single repository this module starts work in; null clears the binding. */
  repoId: z.string().max(512).nullable().optional(),
});
/** A saved view: the filters a person uses often, kept as a tab rather than retyped. */
export const savedFilterSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(40),
  poolId: z.string().max(512).nullable(),
  moduleId: z.string().max(128).nullable(),
  workType: workTypeSchema.nullable(),
  status: statusSchema.nullable(),
});
export const taxonomySchema = z.object({
  revision: z.number().int().nonnegative(),
  pools: z.array(poolSchema),
  modules: z.array(moduleSchema),
  /** Absent on files written before saved views existed. */
  filters: z.array(savedFilterSchema).max(40).default([]),
});
export type Taxonomy = z.infer<typeof taxonomySchema>;
export type Pool = z.infer<typeof poolSchema>;
export type Module = z.infer<typeof moduleSchema>;
export type SavedFilter = z.infer<typeof savedFilterSchema>;

export const taxonomyOperationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pool.create"), name: z.string().trim().min(1).max(60), color: poolColorSchema.optional() }),
  z.object({ type: z.literal("pool.update"), id: z.string().min(1).max(512), name: z.string().trim().min(1).max(60).optional(), color: poolColorSchema.optional(), repoIds: z.array(z.string().max(512)).max(20).optional() }),
  z.object({ type: z.literal("pool.delete"), id: z.string().min(1).max(512) }),
  z.object({ type: z.literal("module.create"), poolId: z.string().min(1).max(512), name: z.string().trim().min(1).max(60), repoId: z.string().max(512).nullable().optional() }),
  z.object({ type: z.literal("module.update"), id: z.string().min(1).max(128), name: z.string().trim().min(1).max(60).optional(), repoId: z.string().max(512).nullable().optional() }),
  z.object({ type: z.literal("module.move"), id: z.string().min(1).max(128), poolId: z.string().min(1).max(512) }),
  z.object({ type: z.literal("module.delete"), id: z.string().min(1).max(128) }),
  z.object({ type: z.literal("filter.create"), filter: savedFilterSchema.omit({ id: true }) }),
  z.object({ type: z.literal("filter.update"), id: z.string().min(1).max(128), filter: savedFilterSchema.omit({ id: true }) }),
  z.object({ type: z.literal("filter.move"), id: z.string().min(1).max(128), delta: z.union([z.literal(-1), z.literal(1)]) }),
  z.object({ type: z.literal("filter.delete"), id: z.string().min(1).max(128) }),
]);

export type TaxonomyOperation = z.infer<typeof taxonomyOperationSchema>;

export const readTaxonomyRpc = defineRpc({
  name: "project-notes.taxonomy.read",
  input: z.object({}),
  output: taxonomySchema,
});
export const writeTaxonomyRpc = defineRpc({
  name: "project-notes.taxonomy.write",
  input: z.object({
    expectedRevision: z.number().int().nonnegative(),
    operation: taxonomyOperationSchema,
  }),
  output: taxonomySchema,
});
