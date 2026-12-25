import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { promptsFileSchema, promptsWriteInputSchema } from "./prompts-schema";

export * from "./prompts-schema";

/** Paseo RPC contracts for the decoupled Prompt Library (Command Macro Engine). */

export const promptsReadRpc = defineRpc({
  name: "project-notes.prompts.read",
  input: z.object({
    includeDeleted: z.boolean().optional(),
  }),
  output: promptsFileSchema,
});

export const promptsWriteRpc = defineRpc({
  name: "project-notes.prompts.write",
  input: promptsWriteInputSchema,
  output: z.object({
    file: promptsFileSchema,
    promptId: z.string(),
    replayed: z.boolean().default(false),
  }),
});
