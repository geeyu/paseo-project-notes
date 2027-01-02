import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  attachedReportSummarySchema,
  designLibraryCreateBlankInputSchema,
  designLibraryCreateBlankOutputSchema,
  designLibraryEntrySchema,
  designLibraryFolderEntrySchema,
  designLibraryStartDesignInputSchema,
  designLibraryStartDesignOutputSchema,
  designLibraryUpdateMetaInputSchema,
  designLibraryUpdateMetaOutputSchema,
  designTemplateIdSchema,
  designTemplateMetaSchema,
  designTemplateSaveInputSchema,
  exportRecordSchema,
  reportExportRpcInputSchema,
  reportExportRpcOutputSchema,
  shareHostCandidateSchema,
  shareHostConfigSchema,
} from "./report-schema";

const designLibraryListEntrySchema = /* @__PURE__ */ (() => designLibraryEntrySchema.extend({
  openCommentCount: z.number().int().nonnegative().optional(),
}))();

export const designLibraryListRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.design-library.list",
  input: z.object({
    filter: z.enum(["all", "designs", "reports"]).optional(),
    /** Optional Paseo workspace id; when set, the server resolves its directory design key (`ws-<hash>`) for Space-scoped lookup. */
    workspaceId: z.string().min(1).max(160).optional(),
    /** When false, omits full comment arrays (`comments: []`) while preserving accurate `commentCount` and `openCommentCount`. */
    includeComments: z.boolean().optional(),
    /** Optional task/item id pushdown filter: scans and builds only designs linked to this task. */
    itemId: z.string().max(160).optional(),
    /** When true with `workspaceId` (or resolved `workspaceDesignKey`), scans and builds only designs matching that Space. */
    onlyWorkspace: z.boolean().optional(),
  }),
  output: z.object({
    designs: z.array(designLibraryListEntrySchema),
    folders: z.array(designLibraryFolderEntrySchema).optional(),
    attachedReports: z.array(attachedReportSummarySchema).optional(),
    /** Directory-derived design key (`ws-<hash>`) of the requested `workspaceId`, when resolvable. */
    workspaceDesignKey: z.string().max(128).nullable().optional(),
  }),
}))();

export const designLibraryCleanRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.design-library.clean",
  input: z.object({
    key: z.string().min(1).max(128),
    slug: z.string().min(1).max(128).optional(),
    confirm: z.literal(true),
  }),
  output: z.object({ removed: z.array(z.string()), commit: z.string().nullable() }),
}))();

export const reportExportRpc = /* @__PURE__ */ defineRpc({
  name: "project-notes.report.export",
  input: reportExportRpcInputSchema,
  output: reportExportRpcOutputSchema,
});

export const reportListRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.report.list",
  input: z.object({}),
  output: z.object({
    exports: z.array(exportRecordSchema),
    shareConfig: shareHostConfigSchema,
    hostCandidates: z.array(shareHostCandidateSchema),
    /** Actual address the running share hub listens on; null when no hub is running. */
    hubBindHost: z.string().nullable().optional(),
  }),
}))();

export const reportShareConfigRpc = /* @__PURE__ */ defineRpc({
  name: "project-notes.report.share-config",
  input: shareHostConfigSchema,
  output: shareHostConfigSchema,
});

export const reportStopRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.report.stop",
  input: z.object({ id: z.string().min(1).max(128) }),
  output: z.object({ id: z.string(), status: z.literal("stopped"), serverStopped: z.boolean() }),
}))();

export const designLibraryUpdateMetaRpc = /* @__PURE__ */ defineRpc({
  name: "project-notes.design-library.update-meta",
  input: designLibraryUpdateMetaInputSchema,
  output: designLibraryUpdateMetaOutputSchema,
});

export const designLibraryStartDesignRpc = /* @__PURE__ */ defineRpc({
  name: "project-notes.design-library.start-design",
  input: designLibraryStartDesignInputSchema,
  output: designLibraryStartDesignOutputSchema,
});

export const designLibraryCreateBlankRpc = /* @__PURE__ */ defineRpc({
  name: "project-notes.design-library.create-blank",
  input: designLibraryCreateBlankInputSchema,
  output: designLibraryCreateBlankOutputSchema,
});

export const designTemplateListRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.design.templates.list",
  input: z.object({}),
  output: z.object({
    templates: z.array(designTemplateMetaSchema),
    warnings: z.array(z.string()).default([]),
  }),
}))();

export const designTemplateSaveRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.design.templates.save",
  input: designTemplateSaveInputSchema,
  output: z.object({
    template: designTemplateMetaSchema,
  }),
}))();

export const designTemplateDeleteRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.design.templates.delete",
  input: z.object({
    templateId: designTemplateIdSchema,
  }),
  output: z.object({
    ok: z.literal(true),
    deleted: z.boolean(),
  }),
}))();
