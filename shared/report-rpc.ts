import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  attachedReportSummarySchema,
  designLibraryEntrySchema,
  designLibraryFolderEntrySchema,
  designLibraryStartDesignInputSchema,
  designLibraryStartDesignOutputSchema,
  designLibraryUpdateMetaInputSchema,
  designLibraryUpdateMetaOutputSchema,
  exportRecordSchema,
  reportExportRpcInputSchema,
  reportExportRpcOutputSchema,
  shareHostCandidateSchema,
  shareHostConfigSchema,
} from "./report";

export const designLibraryListRpc = defineRpc({
  name: "project-notes.design-library.list",
  input: z.object({ filter: z.enum(["all", "designs", "reports"]).optional() }),
  output: z.object({
    designs: z.array(designLibraryEntrySchema),
    folders: z.array(designLibraryFolderEntrySchema).optional(),
    attachedReports: z.array(attachedReportSummarySchema).optional(),
  }),
});

export const designLibraryCleanRpc = defineRpc({
  name: "project-notes.design-library.clean",
  input: z.object({
    key: z.string().min(1).max(128),
    slug: z.string().min(1).max(128).optional(),
    confirm: z.literal(true),
  }),
  output: z.object({ removed: z.array(z.string()), commit: z.string().nullable() }),
});

export const reportExportRpc = defineRpc({
  name: "project-notes.report.export",
  input: reportExportRpcInputSchema,
  output: reportExportRpcOutputSchema,
});

export const reportListRpc = defineRpc({
  name: "project-notes.report.list",
  input: z.object({}),
  output: z.object({
    exports: z.array(exportRecordSchema),
    shareConfig: shareHostConfigSchema,
    hostCandidates: z.array(shareHostCandidateSchema),
    /** Actual address the running share hub listens on; null when no hub is running. */
    hubBindHost: z.string().nullable().optional(),
  }),
});

export const reportShareConfigRpc = defineRpc({
  name: "project-notes.report.share-config",
  input: shareHostConfigSchema,
  output: shareHostConfigSchema,
});

export const reportStopRpc = defineRpc({
  name: "project-notes.report.stop",
  input: z.object({ id: z.string().min(1).max(128) }),
  output: z.object({ id: z.string(), status: z.literal("stopped"), serverStopped: z.boolean() }),
});

export const designLibraryUpdateMetaRpc = defineRpc({
  name: "project-notes.design-library.update-meta",
  input: designLibraryUpdateMetaInputSchema,
  output: designLibraryUpdateMetaOutputSchema,
});

export const designLibraryStartDesignRpc = defineRpc({
  name: "project-notes.design-library.start-design",
  input: designLibraryStartDesignInputSchema,
  output: designLibraryStartDesignOutputSchema,
});
