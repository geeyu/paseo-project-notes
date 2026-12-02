import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import type { InferResult } from "./infer";
import { kindSchema, workTypeSchema } from "./schema";

const poolRefSchema = z.object({ id: z.string().min(1).max(512), name: z.string().min(1).max(60) });
const moduleRefSchema = z.object({ id: z.string().min(1).max(128), poolId: z.string().min(1).max(512), name: z.string().min(1).max(60) });

/** The Agent preset the editor sends; absent means local inference only. */
export const analyzeAgentSchema = z.object({
  provider: z.string().min(1).max(512),
  model: z.string().min(1).max(512),
  modeId: z.string().max(256).optional(),
  thinkingOptionId: z.string().max(256).optional(),
});

export const inferResultSchema: z.ZodType<InferResult> = z.object({
  title: z.string(),
  workType: workTypeSchema,
  priority: z.enum(["normal", "high"]),
  tags: z.array(z.string()),
  poolId: z.string().nullable(),
  moduleId: z.string().nullable(),
});

export const analyzeInputSchema = z.object({
  projectId: z.string().min(1).max(512),
  itemId: z.string().uuid().optional(),
  body: z.string(),
  title: z.string().optional(),
  kind: kindSchema,
  pools: z.array(poolRefSchema),
  modules: z.array(moduleRefSchema),
  knownTags: z.array(z.string()),
  agent: analyzeAgentSchema.optional(),
});

export const analyzeResultSchema = z.object({
  suggestion: inferResultSchema.nullable(),
  source: z.enum(["local", "ai"]),
  error: z.string().optional(),
});

export const analyzeRpc = defineRpc({
  name: "project-notes.analyze",
  input: analyzeInputSchema,
  output: analyzeResultSchema,
});

export type AnalyzeAgent = z.infer<typeof analyzeAgentSchema>;
export type AnalyzeInput = z.infer<typeof analyzeInputSchema>;
export type AnalyzeResult = z.infer<typeof analyzeResultSchema>;
