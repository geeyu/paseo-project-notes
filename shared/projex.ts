import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { sourceSchema } from "./schema";

/**
 * Reading work items from 云效 Projex. Only the shapes live here: the plugin never writes to Projex, so a sync can
 * never change the source of truth.
 */
export const projexWorkItemSchema = z.object({
  workitemId: z.string().min(1).max(128),
  identifier: z.string().max(64).optional(),
  title: z.string().min(1).max(400),
  description: z.string().max(20000).optional(),
  state: z.string().max(64).optional(),
  url: z.string().max(512).optional(),
  updatedAt: z.string().max(40).optional(),
  source: sourceSchema,
});
export type ProjexWorkItem = z.infer<typeof projexWorkItemSchema>;

/** Whether this host can reach Projex: which organisation, which project, and what is missing. */
export const projexStatusRpc = defineRpc({
  name: "project-notes.projex.status",
  input: z.object({}),
  output: z.object({
    configured: z.boolean(),
    organizationId: z.string().nullable().optional(),
    projectId: z.string().nullable().optional(),
    /** Localised, user-facing: why it is not usable yet, or empty when it is. */
    message: z.string().optional(),
  }),
});

/** Work items this note board does not have yet, plus the existing mapping for the ones it does. */
export const projexPreviewRpc = defineRpc({
  name: "project-notes.projex.preview",
  input: z.object({ projectId: z.string().min(1).max(512) }),
  output: z.object({
    configured: z.boolean(),
    items: z.array(projexWorkItemSchema),
    message: z.string().optional(),
  }),
});

/**
 * Merges the given work items into one board. `created` are new notes, `updated` re-read work items, `kept` notes
 * edited locally after the last sync (the note wins), `skipped` ids that no longer exist in Projex.
 */
export const projexSyncRpc = defineRpc({
  name: "project-notes.projex.sync",
  input: z.object({ projectId: z.string().min(1).max(512), workitemIds: z.array(z.string().min(1).max(128)).max(200).optional() }),
  output: z.object({
    configured: z.boolean(),
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    kept: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
    message: z.string().optional(),
  }),
});
