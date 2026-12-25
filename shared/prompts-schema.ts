import { z } from "zod";
import { BODY_MAX_LENGTH, tagsSchema } from "./schema";
import { t } from "./text";

/**
 * Pure Zod contracts for the decoupled global Prompt Library (Command Macro Engine).
 * Kept free of `@getpaseo/plugin` so the standalone CLI (`bin/notes.mjs`) bundles cleanly with prod deps only.
 */

export const promptFieldsSchema = z.object({
  title: z.string().trim().min(1, { error: () => t("schema.titleRequired") }).max(160),
  body: z.string().max(BODY_MAX_LENGTH),
  tags: tagsSchema.default([]),
  pinned: z.boolean().default(false),
});
export type PromptFields = z.infer<typeof promptFieldsSchema>;

export const promptItemSchema = promptFieldsSchema.extend({
  id: z.string().uuid(),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
});
export type PromptItem = z.infer<typeof promptItemSchema>;

export const promptsFileSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  migratedLegacyAt: z.string().nullable().optional(),
  prompts: z.array(promptItemSchema),
});
export type PromptsFile = z.infer<typeof promptsFileSchema>;

export const promptsWriteInputSchema = z.object({
  requestId: z.string().min(8).max(160).optional(),
  operation: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("create"),
      fields: promptFieldsSchema,
    }),
    z.object({
      type: z.literal("update"),
      id: z.string().uuid(),
      expectedRevision: z.number().int().positive().optional(),
      fields: promptFieldsSchema.partial(),
    }),
    z.object({
      type: z.literal("delete"),
      id: z.string().uuid(),
      expectedRevision: z.number().int().positive().optional(),
    }),
    z.object({
      type: z.literal("restore"),
      id: z.string().uuid(),
      expectedRevision: z.number().int().positive().optional(),
    }),
    z.object({
      type: z.literal("purge"),
      id: z.string().uuid(),
      expectedRevision: z.number().int().positive().optional(),
    }),
  ]),
});
export type PromptsWriteInput = z.input<typeof promptsWriteInputSchema>;
