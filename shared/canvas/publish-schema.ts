import { z } from "zod";

/** A link the canvas puts on an anchor: only http(s), so a `javascript:` URL cannot run from a hub reply. */
export const reportUrlSchema = /* @__PURE__ */ (() => z
  .string()
  .max(2000)
  .refine((value) => /^https?:\/\/[^\s]+$/i.test(value), "must be an http(s) URL"))();

/** Shape returned when publishing a design to the built-in share server. */
export const publishedReportSchema = /* @__PURE__ */ (() => z.object({
  id: z.string(),
  url: reportUrlSchema,
  title: z.string(),
  artboards: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      file: z.string(),
      /** The screenshot the hub took of the artboard; null when it could not. */
      png: z.string().nullable(),
    }),
  ),
  /** The snapshot commit this publish created or reused, if snapshotting was enabled. */
  snapshot: z.string().optional(),
  /** Whether this publish made a snapshot, or reused the latest one because nothing changed. */
  snapshotCreated: z.boolean().optional(),
  /** The snapshot before this one; null on the first publish. */
  previous: z.string().nullable().optional(),
  /** The page comparing this snapshot with the previous one; null when there is nothing to compare. */
  compareUrl: reportUrlSchema.nullable().optional(),
  /** How many snapshots the report holds. */
  versions: z.number().int().min(0).optional(),
  /** The report's PDF, once one was exported. */
  pdfUrl: reportUrlSchema.nullable().optional(),
  /** Direct zero-chrome interactive Demo URL (`.../demo.html`), when exported for a design. */
  demoUrl: reportUrlSchema.optional(),
}))();

export type PublishedReport = z.infer<typeof publishedReportSchema>;
