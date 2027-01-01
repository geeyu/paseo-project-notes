import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  anchorSchema,
  artboardSchema,
  attachedReportMetaSchema,
  commentSchema,
  commentStatusSchema,
  compareReportBodySchema,
  designBaselineSchema,
  designDecisionSchema,
  designKindSchema,
  designRevisionSnapshotSchema,
  designVersionIdSchema,
  designVersionNodeSchema,
  designWorkflowFileSchema,
  editTextSchema,
  moveStyleSchema,
  manifestSchema,
  stageSchema,
  slugSchema,
  textTargetSchema,
} from "./design";
import { markdownBlockSchema } from "./markdown-schema";
import { tweakValueSchema } from "./tweaks";

const workspaceInput = /* @__PURE__ */ (() => z.object({ workspaceId: z.string().min(1) }))();
const designInput = /* @__PURE__ */ (() => workspaceInput.extend({ slug: slugSchema }))();

export const designSummarySchema = /* @__PURE__ */ (() => z.object({
  slug: slugSchema,
  title: z.string(),
  kind: designKindSchema.nullable(),
  artboards: z.number().int(),
  openComments: z.number().int(),
  /** Why design.json could not be read; null when it is fine. */
  error: z.string().nullable(),
}))();
export type DesignSummary = z.infer<typeof designSummarySchema>;

export const listDesigns = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.list_designs",
  input: workspaceInput,
  output: z.object({
    /** Whether the workspace has design/canvas.json. */
    initialized: z.boolean(),
    designs: z.array(designSummarySchema),
    /** Changes whenever a design is added, removed or renamed. */
    version: z.string(),
  }),
}))();

export const artboardViewSchema = /* @__PURE__ */ (() => artboardSchema.extend({
  /** The page with its local CSS, images and fonts inlined; null for an image artboard and when it could not be read. */
  html: z.string().nullable(),
  /** An image artboard's file as a data URI (`data:image/webp;base64,...`); null for an html artboard. */
  image: z.string().nullable(),
  error: z.string().nullable(),
  /** Changes whenever the page or a file it uses changes. */
  version: z.string(),
  /** A hash of the page's own HTML, which an edit must match to be written. */
  source: z.string(),
}))();
export type ArtboardView = z.infer<typeof artboardViewSchema>;

export const devAgentSchema = /* @__PURE__ */ (() => z.object({
  agentId: z.string(),
  title: z.string(),
  status: z.string(),
  /** The latest baseline version synced to this agent; null when none has been synced. */
  syncedVersion: z.string().nullable(),
}))();
export type DevAgent = z.infer<typeof devAgentSchema>;

export const designViewSchema = /* @__PURE__ */ (() => z.object({
  slug: slugSchema,
  /** The absolute folder holding this workspace's designs; canvas.json and the guide live there. */
  directory: z.string(),
  manifest: manifestSchema.nullable(),
  /** Why design.json could not be used; null when it is fine. */
  error: z.string().nullable(),
  /** Why comments.json could not be read; null when it is fine. The design itself is unaffected. */
  commentsError: z.string().nullable(),
  artboards: z.array(artboardViewSchema),
  comments: z.array(commentSchema),
  /** The tweaks the user moved away from their defaults. */
  tweakValues: z.record(z.string(), tweakValueSchema),
  version: z.string(),
  /** Normalized chapters, derived from artboard groups for older designs. */
  stages: z.array(stageSchema),
  /** Business state, baselines, decisions and pending revision changes. */
  workflow: designWorkflowFileSchema,
  /** Index of attached read-only reports; content is fetched on demand. */
  reports: z.array(attachedReportMetaSchema),
  /** Active implementation agents of the linked task, with the latest baseline each synced. */
  devAgents: z.array(devAgentSchema),
  /** Auto-captured per-round revision snapshots under revisions/, sorted oldest to newest. */
  revisions: z.array(designRevisionSnapshotSchema).default([]),
  /** True when the live working tree differs from the current saved version node fingerprint. */
  isDirty: z.boolean().optional(),
}))();
export type DesignView = z.infer<typeof designViewSchema>;

export const getDesign = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.get_design",
  input: designInput.extend({
    baselineVersion: z.string().min(1).max(32).optional(),
    /** Optional version tree node id (e.g. "v1", "v2-alt") or snapshot ref ("versions/...", "baselines/...", "revisions/...") for read-only viewing & arbitrary version compare. */
    versionId: z.string().min(1).max(160).optional(),
  }),
  output: designViewSchema,
}))();

/** Cheap enough to poll: the same version `get_design` returns, without reading the pages. */
export const getDesignVersion = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.get_design_version",
  input: designInput,
  output: z.object({ version: z.string() }),
}))();

/** A change signal: the new version, or why the version could not be read. */
const versionEventSchema = /* @__PURE__ */ (() => z.discriminatedUnion("type", [
  z.object({ type: z.literal("changed"), version: z.string() }),
  z.object({ type: z.literal("error"), message: z.string().max(500) }),
]))();

/** Pushes one design's version whenever its files change; the same version `get_design` returns. */
export const watchDesign = /* @__PURE__ */ (() => defineSubscription({
  name: "project-notes.canvas.watch_design",
  // Without a slug it watches the workspace's whole design folder, for panels that have none yet.
  input: z.object({ workspaceId: z.string().min(1), slug: slugSchema.optional() }),
  event: versionEventSchema,
}))();

export const addComment = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.add_comment",
  input: designInput.extend({ body: z.string().trim().min(1).max(4000), anchor: anchorSchema }),
  output: z.object({ comment: commentSchema }),
}))();

export const updateComment = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.update_comment",
  input: designInput.extend({
    id: z.string(),
    body: z.string().trim().min(1).max(4000).optional(),
    status: commentStatusSchema.optional(),
  }),
  output: z.object({ comment: commentSchema }),
}))();

export const deleteComment = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.delete_comment",
  input: designInput.extend({ id: z.string() }),
  output: z.object({}),
}))();

/** Marks comments as handed to the agent, after the message carrying them went out. */
export const markCommentsSent = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.mark_comments_sent",
  input: designInput.extend({ ids: z.array(z.string()).min(1) }),
  output: z.object({}),
}))();

/** Writes a dragged element's new position into its page, if the page is still the one the canvas showed. */
export const moveElement = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.move_element",
  input: designInput.extend({
    artboardId: slugSchema,
    dcId: z.string().min(1).max(120),
    style: moveStyleSchema,
    /** The `source` hash the canvas last saw. */
    expected: z.string(),
  }),
  output: z.object({ source: z.string(), version: z.string() }),
}))();

/** Remembers where an artboard was dragged; null puts it back in the automatic layout. */
export const moveArtboard = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.move_artboard",
  input: designInput.extend({
    artboardId: slugSchema,
    position: z.object({ x: z.number().int(), y: z.number().int() }).nullable(),
  }),
  output: z.object({}),
}))();

/** Renames a design: its title in design.json, not its folder. */
export const renameDesign = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.rename_design",
  input: designInput.extend({ title: z.string().trim().min(1).max(200) }),
  output: z.object({ title: z.string() }),
}))();

/** Moves a design to design/.trash/, from where it can be moved back by hand. */
export const deleteDesign = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.delete_design",
  input: designInput,
  output: z.object({ trashedTo: z.string() }),
}))();

/** Replaces one text node's text in its page, if the page is still the one the canvas showed. */
export const editText = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.edit_text",
  input: designInput.extend({
    artboardId: slugSchema,
    target: textTargetSchema,
    before: editTextSchema,
    after: editTextSchema,
    expected: z.string(),
  }),
  output: z.object({ source: z.string(), version: z.string() }),
}))();

/** Saves tweak values and regenerates tweaks.css. */
export const saveTweaks = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.save_tweaks",
  input: designInput.extend({
    values: z.record(z.string(), tweakValueSchema),
  }),
  output: z.object({
    values: z.record(z.string(), tweakValueSchema),
    /** Each artboard's version after the write. */
    versions: z.record(z.string(), z.string()),
  }),
}))();

/** The design as a zip to share: its folder, laid out as under design/. */
export const exportDesign = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.export_design",
  input: designInput,
  output: z.object({ fileName: z.string(), base64: z.string() }),
}))();

/** Unpacks an exported design into the workspace's design/ folder, under a free name. */
export const importDesign = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.import_design",
  input: workspaceInput.extend({ base64: z.string().min(1).max(40_000_000) }),
  output: z.object({
    slug: slugSchema,
    title: z.string(),
    /** Shared files the workspace already had with other contents, left as they were. */
    kept: z.array(z.string()),
  }),
}))();

/** A link the canvas puts on an anchor: only http(s), so a `javascript:` URL cannot run from a hub reply. */
const reportUrlSchema = /* @__PURE__ */ (() => z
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

/** Publishes the design through the built-in share server, creating a snapshot and shareable read-only page. */
export const publishDesign = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.publish_design",
  input: designInput.extend({ title: z.string().trim().min(1).max(200).optional() }),
  output: publishedReportSchema,
}))();

/** The message that hands the design to an agent implementing it in the app; nothing is sent. */
export const handoffDesign = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.handoff_design",
  input: designInput.extend({ reportUrl: z.string().max(2000).optional() }),
  output: z.object({ prompt: z.string() }),
}))();

// ---- Design workflow actions ------------------------------------------------------------

/** Agent/user marks a finished draft ready for the person to review. */
export const submitReview = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.submit_review",
  input: designInput,
  output: z.object({ workflow: designWorkflowFileSchema }),
}))();

/** User confirms the design, snapshots it into the design library and locks a baseline. */
export const approveDesign = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.approve_design",
  input: designInput.extend({
    note: z.string().max(1000).optional(),
    acceptRecommendedDefaults: z.boolean().optional(),
    requestId: z.string().min(1).max(160),
    /** The conversation the caller immediately hands the confirmed design to; marking it here avoids a second sync. */
    syncedAgentId: z.string().min(1).max(160).optional(),
  }),
  output: z.object({
    workflow: designWorkflowFileSchema,
    baseline: designBaselineSchema,
    snapshotCommit: z.string(),
  }),
}))();

/** User starts a revision on a confirmed design; the existing baseline stays intact. */
export const startRevision = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.start_revision",
  input: designInput.extend({ reason: z.string().max(1000).optional() }),
  output: z.object({ workflow: designWorkflowFileSchema }),
}))();

/** User discards an unconfirmed revision, restoring the active baseline snapshot. */
export const discardRevision = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.discard_revision",
  input: designInput.extend({ confirm: z.literal(true), requestId: z.string().min(1).max(160).optional() }),
  output: z.object({ workflow: designWorkflowFileSchema }),
}))();

/** User resolves (or re-resolves) a design decision. */
export const resolveDecision = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.resolve_decision",
  input: designInput.extend({
    decisionId: z.string().min(1).max(64),
    chosenOptionId: slugSchema.nullable().optional(),
    resolutionNote: z.string().max(2000).optional(),
  }),
  output: z.object({ decision: designDecisionSchema, workflow: designWorkflowFileSchema }),
}))();

/** User sends a baseline's change summary to an active implementation agent. */
export const syncRevisionToDev = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.sync_revision_to_dev",
  input: designInput.extend({
    baselineVersion: z.string().min(1).max(32),
    targetAgentId: z.string().min(1).max(160).optional(),
    requestId: z.string().min(1).max(160),
  }),
  output: z.object({
    syncedAgentId: z.string(),
    sentMessagePreview: z.string(),
    workflow: designWorkflowFileSchema,
  }),
}))();

/** Reads one attached report's content on demand. */
export const getReport = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.get_report",
  input: designInput.extend({ reportId: z.string().min(1).max(64) }),
  output: z.object({
    meta: attachedReportMetaSchema,
    markdown: z.string().optional(),
    blocks: z.array(markdownBlockSchema).optional(),
    html: z.string().optional(),
    compare: compareReportBodySchema.optional(),
  }),
}))();

export const gateIssueCategorySchema = /* @__PURE__ */ (() => z.enum(["html", "css", "color", "svg", "a11y"]))();
export type GateIssueCategory = z.infer<typeof gateIssueCategorySchema>;

export const gateIssueSchema = /* @__PURE__ */ (() => z.object({
  severity: z.enum(["error", "warning"]),
  source: z.enum(["design-check", "ui-gate"]),
  code: z.string().max(80),
  category: gateIssueCategorySchema.optional(),
  message: z.string().max(500),
  hint: z.string().max(400).optional(),
  artboardId: z.string().max(128).optional(),
  file: z.string().max(512).optional(),
  selector: z.string().max(240).optional(),
}))();
export type GateIssue = z.infer<typeof gateIssueSchema>;

export const runDesignGateOutputSchema = /* @__PURE__ */ (() => z.object({
  passed: z.boolean(),
  errors: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  artboardCount: z.number().int().nonnegative(),
  summary: z.string().max(400),
  checkedAt: z.string(),
  byCategory: z.record(z.string().max(24), z.number().int().nonnegative()).optional(),
  externalUiGate: z.object({
    status: z.enum(["passed", "failed", "skipped", "unavailable"]),
    message: z.string().max(400),
  }),
  issues: z.array(gateIssueSchema),
  reportId: z.string().max(64).optional(),
}))();
export type RunDesignGateOutput = z.infer<typeof runDesignGateOutputSchema>;

/** Runs built-in AST/APCA/OKLCH quality gate (+ optional external ui-gate) and optionally attaches a report. */
export const runDesignGate = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.run_gate",
  input: designInput.extend({
    includeExternalUiGate: z.boolean().optional(),
    attachReport: z.boolean().optional(),
  }),
  output: runDesignGateOutputSchema,
}))();

// ---- Design version & fork tree RPCs + manual artboard creation ------------------------

/** Captures current working design into an immutable version node under `versions/<id>/` (linear advance on current branch). */
export const saveDesignVersion = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.save_version",
  input: designInput.extend({
    label: z.string().trim().min(1).max(80).optional(),
    note: z.string().max(1000).optional(),
    approved: z.boolean().optional(),
    branch: z.string().trim().min(1).max(64).optional(),
  }),
  output: z.object({
    versionNode: designVersionNodeSchema,
    workflow: designWorkflowFileSchema,
  }),
}))();

/** Forks a new branch version node from any existing version node (or current working state) and checks it out. */
export const forkDesignVersion = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.fork_version",
  input: designInput.extend({
    fromVersionId: designVersionIdSchema.optional(),
    branch: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(80).optional(),
    note: z.string().max(1000).optional(),
  }),
  output: z.object({
    versionNode: designVersionNodeSchema,
    workflow: designWorkflowFileSchema,
  }),
}))();

/** Checks out any version node in the version tree into the live working directory (auto-protecting unsaved edits first). */
export const switchDesignVersion = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.switch_version",
  input: designInput.extend({
    versionId: designVersionIdSchema,
  }),
  output: z.object({
    activeVersion: designVersionNodeSchema,
    autoSavedVersion: designVersionNodeSchema.nullable().optional(),
    workflow: designWorkflowFileSchema,
  }),
}))();

/** Designates any version node in the tree as the design's primary version. */
export const setPrimaryDesignVersion = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.set_primary_version",
  input: designInput.extend({
    versionId: designVersionIdSchema,
  }),
  output: z.object({
    primaryVersionId: designVersionIdSchema,
    workflow: designWorkflowFileSchema,
  }),
}))();

/** Manually appends a new editable artboard to an existing design without requiring an AI agent. */
export const addManualArtboard = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.add_manual_artboard",
  input: designInput.extend({
    title: z.string().trim().min(1).max(120),
    description: z.string().max(4000).optional(),
    layout: z.enum(["flow", "diagram", "fixed"]).optional(),
    stageId: slugSchema.optional(),
  }),
  output: z.object({
    artboard: artboardSchema,
    version: z.string(),
  }),
}))();

/** Manually updates an existing artboard's title, viewport width, or group. */
export const updateManualArtboard = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.update_manual_artboard",
  input: designInput.extend({
    artboardId: slugSchema,
    title: z.string().trim().min(1).max(120).optional(),
    width: z.number().int().min(280).max(2560).optional(),
    group: z.string().trim().min(1).max(80).optional(),
  }),
  output: z.object({
    artboard: artboardSchema,
    version: z.string(),
  }),
}))();

/** Manually removes an artboard from the working draft (refusing to delete the last remaining artboard). */
export const deleteManualArtboard = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.delete_manual_artboard",
  input: designInput.extend({
    artboardId: slugSchema,
  }),
  output: z.object({
    removedId: z.string(),
    remainingCount: z.number().int().nonnegative(),
    version: z.string(),
  }),
}))();

/** Reads an HTML artboard's raw disk HTML (never inlined), source hash, and blocks-template eligibility. */
export const getArtboardSource = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.get-artboard-source",
  input: z.object({ workspaceId: z.string().min(1), slug: slugSchema, artboardId: slugSchema }),
  output: z.object({ rawHtml: z.string(), source: z.string(), isBlocksTemplate: z.boolean() }),
}))();

/** Manually saves structured block content or raw HTML for an HTML artboard. */
export const saveArtboardContent = /* @__PURE__ */ (() => defineRpc({
  name: "project-notes.canvas.save_artboard_content",
  input: z.object({
    workspaceId: z.string().min(1),
    slug: slugSchema,
    artboardId: slugSchema,
    mode: z.enum(["blocks", "html"]),
    title: z.string().trim().min(1).max(160).optional(),
    subtitle: z.string().max(1000).optional(),
    blocks: z.array(z.object({ heading: z.string().max(160), body: z.string().max(4000) })).max(20).optional(),
    html: z.string().max(250_000).optional(),
    expectedSource: z.string().min(1).max(128).optional(),
    allowDestructiveOverwrite: z.boolean().optional(),
  }),
  output: z.object({ artboard: artboardSchema, html: z.string(), source: z.string() }),
}))();
