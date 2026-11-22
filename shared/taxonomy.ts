import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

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
});
export const moduleSchema = z.object({
  id: z.string().min(1).max(128),
  poolId: z.string().min(1).max(512),
  name: z.string().trim().min(1).max(60),
  order: z.number().int(),
  createdAt: z.string(),
});
export const taxonomySchema = z.object({
  revision: z.number().int().nonnegative(),
  pools: z.array(poolSchema),
  modules: z.array(moduleSchema),
});
export type Taxonomy = z.infer<typeof taxonomySchema>;
export type Pool = z.infer<typeof poolSchema>;
export type Module = z.infer<typeof moduleSchema>;

export const taxonomyOperationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pool.create"), name: z.string().trim().min(1).max(60), color: poolColorSchema.optional() }),
  z.object({ type: z.literal("pool.update"), id: z.string().min(1).max(512), name: z.string().trim().min(1).max(60).optional(), color: poolColorSchema.optional() }),
  z.object({ type: z.literal("pool.delete"), id: z.string().min(1).max(512) }),
  z.object({ type: z.literal("module.create"), poolId: z.string().min(1).max(512), name: z.string().trim().min(1).max(60) }),
  z.object({ type: z.literal("module.update"), id: z.string().min(1).max(128), name: z.string().trim().min(1).max(60) }),
  z.object({ type: z.literal("module.move"), id: z.string().min(1).max(128), poolId: z.string().min(1).max(512) }),
  z.object({ type: z.literal("module.delete"), id: z.string().min(1).max(128) }),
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
