import { z } from "zod";
import { tweaksListSchema } from "./tweaks";

/** Marks a workspace that uses the canvas; its agents get the design tools. */
export const CANVAS_FILE = "canvas.json";
export const MANIFEST_FILE = "design.json";
export const COMMENTS_FILE = "comments.json";
export const WORKFLOW_FILE = "workflow.json";
export const REPORTS_FILE = "reports.json";
export const REPORTS_DIR = "reports";
export const README_FILE = "README.md";
/** Deleted designs are moved here, so a deletion can be undone by moving the folder back. */
export const TRASH_DIR = ".trash";

/** Artboard sizes in CSS pixels. A design may use any size; these are the presets agents are told about. */
export const SIZE_PRESETS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1194 },
  mobile: { width: 390, height: 844 },
} as const;

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const slugSchema = /* @__PURE__ */ (() => z
  .string()
  .regex(SLUG, "Use lowercase letters, digits and dashes, starting with a letter or digit (at most 63)"))();

export const designKindSchema = /* @__PURE__ */ (() => z.enum(["prototype", "wireframe", "one-pager", "slides", "other", "report"]))();
export type DesignKind = z.infer<typeof designKindSchema>;

/** High-level design archetype: standalone diagram/sketch, technical spec, or interactive UI prototype. */
export const designArchetypeSchema = /* @__PURE__ */ (() => z.enum(["diagram", "spec", "ui"]))();
export type DesignArchetype = z.infer<typeof designArchetypeSchema>;

export const artboardKindSchema = /* @__PURE__ */ (() => z.enum(["html", "image"]))();
export type ArtboardKind = z.infer<typeof artboardKindSchema>;

/** How the phone viewer lays an artboard out: flowing document, zoomable diagram, or fixed-size screen. */
export const artboardLayoutSchema = /* @__PURE__ */ (() => z.enum(["flow", "diagram", "fixed"]))();
export type ArtboardLayout = z.infer<typeof artboardLayoutSchema>;

/** Which device an artboard is designed for. */
export const artboardViewportSchema = /* @__PURE__ */ (() => z.enum(["desktop", "mobile", "both"]))();
export type ArtboardViewport = z.infer<typeof artboardViewportSchema>;

export const stageKindSchema = /* @__PURE__ */ (() => z.enum(["concept", "structure", "flow", "screens", "delivery", "custom"]))();
export type StageKind = z.infer<typeof stageKindSchema>;

/** One chapter of a design doc, e.g. "01 概念与边界". */
export const stageSchema = /* @__PURE__ */ (() => z.object({
  id: slugSchema,
  title: z.string().min(1).max(80),
  kind: stageKindSchema.default("custom"),
  summary: z.string().max(500).optional(),
  order: z.number().int().min(0),
}))();
export type Stage = z.infer<typeof stageSchema>;

/** Structured summary for the "00 总览与决策" page. */
export const designOverviewSchema = /* @__PURE__ */ (() => z.object({
  goal: z.string().max(1000).optional(),
  audience: z.string().max(400).optional(),
  inScope: z.array(z.string().max(240)).max(20).optional(),
  outOfScope: z.array(z.string().max(240)).max(20).optional(),
  /** Agent-written aliases for the same overview fields; kept so an older manifest shape is not stripped. */
  summary: z.string().max(1000).optional(),
  goals: z.array(z.string().max(240)).max(20).optional(),
  nonGoals: z.array(z.string().max(240)).max(20).optional(),
}))();
export type DesignOverview = z.infer<typeof designOverviewSchema>;

/** An HTML page next to design.json, or an image under references/. */
const ARTBOARD_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.(?:html|webp)$/;
const HTML_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/;
const IMAGE_FILE = /^references\/[A-Za-z0-9][A-Za-z0-9._-]*\.webp$/;

export const artboardSchema = /* @__PURE__ */ (() => z.object({
  id: slugSchema,
  title: z.string().min(1).max(120),
  /** The page (.html) or reference image (references/*.webp) in the design folder; checked against `kind`. */
  file: z
    .string()
    .regex(ARTBOARD_FILE, "An .html page, or references/<id>.webp for an image artboard"),
  /** An image artboard shows the file itself and has no page; absent means "html". */
  kind: artboardKindSchema.optional(),
  /** The artboard this one belongs beside, such as a reference image next to the screen it was taken from. */
  pairWith: slugSchema.optional(),
  /** A line about the artboard shown on the canvas, e.g. how a reference image was captured. */
  note: z.string().max(4000).optional(),
  width: z.number().int().min(160).max(4096),
  /** A fixed screen height; omit it to show the whole page at its own height. */
  height: z.number().int().min(120).max(8192).optional(),
  /** Variants of one screen share a group and sit side by side in one row. */
  group: z.string().min(1).max(120).optional(),
  /** The chapter this artboard belongs to; takes precedence over `group`. */
  stageId: slugSchema.optional(),
  /** How the phone viewer lays this artboard out; absent derives from kind and height. */
  layout: artboardLayoutSchema.optional(),
  /** Which device this artboard targets. */
  viewport: artboardViewportSchema.optional(),
  /** Where the user dragged the artboard on the canvas; without these it is laid out automatically. */
  x: z.number().int().min(-1_000_000).max(1_000_000).optional(),
  y: z.number().int().min(-1_000_000).max(1_000_000).optional(),
}))();
export type Artboard = z.infer<typeof artboardSchema>;
/** An image artboard shows its WebP file; every other one is an HTML page. */
export function artboardKind(artboard: Artboard): ArtboardKind {
  return artboard.kind ?? "html";
}

export const artboardPortSchema = /* @__PURE__ */ (() => z.enum(["auto", "right", "left", "top", "bottom"]))();
export type ArtboardPort = z.infer<typeof artboardPortSchema>;

export const connectionStyleSchema = /* @__PURE__ */ (() => z.enum(["solid", "dashed", "emphasis"]))();
export type ConnectionStyle = z.infer<typeof connectionStyleSchema>;

export const connectionColorSchema = /* @__PURE__ */ (() => z.enum(["default", "accent", "success", "danger"]))();
export type ConnectionColor = z.infer<typeof connectionColorSchema>;

/** A directional connector arrow linking two artboards on the infinite spatial whiteboard. */
export const artboardConnectionSchema = /* @__PURE__ */ (() => z.object({
  id: slugSchema,
  from: slugSchema,
  to: slugSchema,
  label: z.string().max(80).optional(),
  style: connectionStyleSchema.optional(),
  color: connectionColorSchema.optional(),
  fromPort: artboardPortSchema.optional(),
  toPort: artboardPortSchema.optional(),
}))();
export type ArtboardConnection = z.infer<typeof artboardConnectionSchema>;

export const manifestSchema = /* @__PURE__ */ (() => z
  .object({
    version: z.literal(1),
    title: z.string().min(1).max(200),
    kind: designKindSchema,
    /** Explicit design archetype (`diagram` | `spec` | `ui`); omitted derives from kind/stages/artboards. */
    archetype: designArchetypeSchema.optional(),
    description: z.string().max(4000).optional(),
    /** Chapters in reading order; absent derives one chapter per artboard group. */
    stages: z.array(stageSchema).max(20).optional(),
    /** Structured summary for the overview page; description is the fallback. */
    overview: designOverviewSchema.optional(),
    artboards: z.array(artboardSchema).min(1).max(48),
    /** Directional edges connecting artboards into a spatial flow / mind-map / storytelling board. */
    connections: z.array(artboardConnectionSchema).max(160).optional(),
    /** Optional guided storytelling sequence of artboard IDs for progressive reveal on the whiteboard. */
    storyOrder: z.array(slugSchema).max(48).optional(),
    /** Controls the canvas shows beside the design, each driving a CSS custom property. */
    tweaks: tweaksListSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const ids = new Set<string>();
    const files = new Set<string>();
    const stageIds = new Set<string>();
    manifest.stages?.forEach((stage, index) => {
      if (stageIds.has(stage.id)) {
        ctx.addIssue({ code: "custom", path: ["stages", index, "id"], message: `Duplicate stage id ${stage.id}` });
      }
      stageIds.add(stage.id);
    });
    manifest.artboards.forEach((artboard, index) => {
      if (ids.has(artboard.id)) {
        ctx.addIssue({ code: "custom", path: ["artboards", index, "id"], message: `Duplicate artboard id ${artboard.id}` });
      }
      if (artboard.kind === "image") {
        if (!IMAGE_FILE.test(artboard.file)) {
          ctx.addIssue({ code: "custom", path: ["artboards", index, "file"], message: `An image artboard uses references/<id>.webp, not ${artboard.file}` });
        }
      } else {
        if (!HTML_FILE.test(artboard.file)) {
          ctx.addIssue({ code: "custom", path: ["artboards", index, "file"], message: `An html artboard uses an .html file name in the design folder, without a path: ${artboard.file}` });
        }
        if (files.has(artboard.file)) {
          ctx.addIssue({ code: "custom", path: ["artboards", index, "file"], message: `Two artboards use ${artboard.file}` });
        }
        files.add(artboard.file);
      }
      if (manifest.stages && artboard.stageId !== undefined && !stageIds.has(artboard.stageId)) {
        ctx.addIssue({ code: "custom", path: ["artboards", index, "stageId"], message: `stageId must name a stage in stages, not ${artboard.stageId}` });
      }
      ids.add(artboard.id);
    });
    manifest.artboards.forEach((artboard, index) => {
      if (artboard.pairWith !== undefined && (!ids.has(artboard.pairWith) || artboard.pairWith === artboard.id)) {
        ctx.addIssue({ code: "custom", path: ["artboards", index, "pairWith"], message: `pairWith must name another artboard, not ${artboard.pairWith}` });
      }
    });
    const connIds = new Set<string>();
    manifest.connections?.forEach((conn, index) => {
      if (connIds.has(conn.id)) {
        ctx.addIssue({ code: "custom", path: ["connections", index, "id"], message: `Duplicate connection id ${conn.id}` });
      }
      connIds.add(conn.id);
      if (!ids.has(conn.from)) {
        ctx.addIssue({ code: "custom", path: ["connections", index, "from"], message: `Connection from must name an artboard, not ${conn.from}` });
      }
      if (!ids.has(conn.to) || conn.to === conn.from) {
        ctx.addIssue({ code: "custom", path: ["connections", index, "to"], message: `Connection to must name another artboard, not ${conn.to}` });
      }
    });
    manifest.storyOrder?.forEach((boardId, index) => {
      if (!ids.has(boardId)) {
        ctx.addIssue({ code: "custom", path: ["storyOrder", index], message: `storyOrder entry must name an artboard, not ${boardId}` });
      }
    });
  }))();
export type Manifest = z.infer<typeof manifestSchema>;

export const rectSchema = /* @__PURE__ */ (() => z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
}))();
export type Rect = z.infer<typeof rectSchema>;

/** Where a comment points. Found again by `dcId`, then `path`, then the remembered position. */
export const anchorSchema = /* @__PURE__ */ (() => z.object({
  artboardId: slugSchema,
  /** The element's `data-dc-id`, when the agent gave it one. */
  dcId: z.string().max(120).optional(),
  /** A CSS selector from the body, e.g. `body > main:nth-of-type(1) > button:nth-of-type(2)`. */
  path: z.string().max(2000),
  tag: z.string().max(40),
  /** The start of the element's text. */
  text: z.string().max(200),
  /** The start of the element's HTML. */
  html: z.string().max(1200),
  /** The element's box in the page when the comment was written. */
  rect: rectSchema,
}))();
export type Anchor = z.infer<typeof anchorSchema>;

const PX = "-?\\d+(?:\\.\\d+)?px";

/**
 * The inline style a move writes: `translate` for elements in the page's flow, `left` and `top`
 * for positioned ones. An empty string removes the property.
 */
export const moveStyleSchema = /* @__PURE__ */ (() => z
  .object({
    translate: z.string().regex(new RegExp(`^(?:|${PX} ${PX})$`)),
    left: z.string().regex(new RegExp(`^(?:|${PX})$`)),
    top: z.string().regex(new RegExp(`^(?:|${PX})$`)),
  })
  .partial()
  .refine((style) => Object.keys(style).length > 0, "Nothing to change"))();
export type MoveStyle = z.infer<typeof moveStyleSchema>;

/**
 * One text node in a page, found the way the browser built it: the nearest element with a
 * data-dc-id (or <body>), then element children by position, then the text node by position
 * among that element's text nodes.
 */
export const textTargetSchema = /* @__PURE__ */ (() => z.object({
  dcId: z.string().min(1).max(120).optional(),
  path: z.array(z.number().int().min(0).max(100_000)).max(64),
  index: z.number().int().min(0).max(100_000),
}))();
export type TextTarget = z.infer<typeof textTargetSchema>;

/** Text an edit may write; a page's text node is rarely longer. */
export const editTextSchema = /* @__PURE__ */ (() => z.string().max(20_000))();

export const commentStatusSchema = /* @__PURE__ */ (() => z.enum(["pending", "sent", "resolved"]))();
export type CommentStatus = z.infer<typeof commentStatusSchema>;

export const commentSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().regex(/^c-[a-z0-9]{4,32}$/),
  /** Shown on the pin; never reused within a design. */
  number: z.number().int().min(1),
  body: z.string().min(1).max(4000),
  anchor: anchorSchema,
  status: commentStatusSchema,
  createdAt: z.number(),
  sentAt: z.number().optional(),
  resolvedAt: z.number().optional(),
  /** What the agent says it changed. */
  resolution: z.string().max(2000).optional(),
}))();
export type Comment = z.infer<typeof commentSchema>;

export const commentsFileSchema = /* @__PURE__ */ (() => z.object({
  version: z.literal(1),
  nextNumber: z.number().int().min(1),
  comments: z.array(commentSchema),
}))();
export type CommentsFile = z.infer<typeof commentsFileSchema>;

export const EMPTY_COMMENTS: CommentsFile = { version: 1, nextNumber: 1, comments: [] };

export const canvasFileSchema = /* @__PURE__ */ (() => z.looseObject({
  version: z.literal(1),
  /** The agent that created each design, so the home screen can return to its chat. */
  agents: z.record(z.string(), z.string()).optional(),
}))();

/** Open comments are the ones the agent still has to act on. */
export function isOpen(comment: Comment): boolean {
  return comment.status !== "resolved";
}

// ---- Workflow (business state, baselines, decisions, revisions) --------------------------

export const CORE_DESIGN_STATES = ["drafting", "in_review", "approved"] as const;
export type CoreDesignLifecycleState = (typeof CORE_DESIGN_STATES)[number];

/** Single boundary normalizer collapsing legacy 6-state values into the 3 canonical design states. */
export function normalizeCoreDesignState(state: string | null | undefined): CoreDesignLifecycleState {
  if (state === "in_review") return "in_review";
  if (state === "approved" || state === "implementing" || state === "delivered") return "approved";
  return "drafting";
}

function preprocessLegacyDesignState(raw: unknown): unknown {
  if (raw === "implementing" || raw === "delivered") return "approved";
  if (raw === "revising") return "drafting";
  return raw;
}

export const designLifecycleStateSchema = /* @__PURE__ */ (() =>
  z.preprocess(preprocessLegacyDesignState, z.enum(CORE_DESIGN_STATES)))();
export type DesignLifecycleState = CoreDesignLifecycleState;

export const decisionStatusSchema = /* @__PURE__ */ (() => z.enum(["open", "resolved", "converged", "dropped"]))();
export type DecisionStatus = z.infer<typeof decisionStatusSchema>;

export const stateActorSchema = /* @__PURE__ */ (() => z.enum(["user", "reconciler", "agent"]))();
export type StateActor = z.infer<typeof stateActorSchema>;

export const stateEvidenceSchema = /* @__PURE__ */ (() => z.object({
  turnId: z.string().max(160).optional(),
  quote: z.string().max(500).optional(),
  commit: z.string().max(64).optional(),
  taskId: z.string().max(160).optional(),
  filesChanged: z.number().int().nonnegative().optional(),
  note: z.string().max(500).optional(),
}))();
export type StateEvidence = z.infer<typeof stateEvidenceSchema>;

export const decisionOptionSchema = /* @__PURE__ */ (() => z.object({
  id: slugSchema,
  label: z.string().min(1).max(120),
  description: z.string().max(600).optional(),
  recommended: z.boolean().optional(),
}))();
export type DecisionOption = z.infer<typeof decisionOptionSchema>;

export const designDecisionSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().regex(/^d-[a-z0-9]{4,32}$/),
  title: z.string().min(1).max(200),
  context: z.string().max(2000).optional(),
  stageId: slugSchema.optional(),
  artboardId: slugSchema.optional(),
  blocking: z.boolean().default(true),
  options: z.array(decisionOptionSchema).max(6).default([]),
  status: decisionStatusSchema,
  chosenOptionId: slugSchema.nullable().optional(),
  resolutionNote: z.string().max(2000).optional(),
  /** Who settled this decision; absent on legacy resolved decisions (treated as user). */
  actor: stateActorSchema.optional(),
  /** Traceable conversation quote or commit evidence when converged/resolved automatically. */
  evidence: stateEvidenceSchema.optional(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable().optional(),
}))();
export type DesignDecision = z.infer<typeof designDecisionSchema>;

/** True when a human explicitly settled this decision (legacy resolved without actor counts as human). */
export function isUserResolvedDecision(decision: Pick<DesignDecision, "status" | "actor">): boolean {
  return decision.status === "resolved" && decision.actor !== "reconciler" && decision.actor !== "agent";
}

export const workflowTransitionAuditSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(4).max(64),
  from: designLifecycleStateSchema,
  to: designLifecycleStateSchema,
  actor: stateActorSchema,
  reason: z.string().max(500),
  evidence: stateEvidenceSchema.optional(),
  at: z.string(),
  /** Decisions automatically settled in this transition so one-click undo can reopen them too. */
  settledDecisionIds: z.array(z.string().max(64)).max(100).optional(),
}))();
export type WorkflowTransitionAudit = z.infer<typeof workflowTransitionAuditSchema>;

export const designDeliverySchema = /* @__PURE__ */ (() => z.object({
  deliveredAt: z.string(),
  commit: z.string().max(64).optional(),
  branch: z.string().max(200).optional(),
  taskId: z.string().max(160).optional(),
  summary: z.string().max(800).optional(),
  actor: stateActorSchema.default("reconciler"),
}))();
export type DesignDelivery = z.infer<typeof designDeliverySchema>;

export const artboardChangeKindSchema = /* @__PURE__ */ (() => z.enum(["added", "modified", "deprecated"]))();
export type ArtboardChangeKind = z.infer<typeof artboardChangeKindSchema>;

export const revisionChangeItemSchema = /* @__PURE__ */ (() => z.object({
  artboardId: slugSchema.optional(),
  stageId: slugSchema.optional(),
  kind: artboardChangeKindSchema,
  summary: z.string().min(1).max(400),
}))();
export type RevisionChangeItem = z.infer<typeof revisionChangeItemSchema>;

export const designBaselineSchema = /* @__PURE__ */ (() => z.object({
  version: z.string().regex(/^v\d+\.\d+$/),
  commit: z.string().min(7).max(64),
  approvedAt: z.string(),
  note: z.string().max(1000).optional(),
  changes: z.array(revisionChangeItemSchema).max(60).default([]),
  /** Development agent ids whose session has received this baseline's changes. */
  syncedAgentIds: z.array(z.string().max(160)).max(20).default([]),
}))();
export type DesignBaseline = z.infer<typeof designBaselineSchema>;

export const REVISIONS_DIR = "revisions";
export const VERSIONS_DIR = "versions";
export const revisionIdSchema = /* @__PURE__ */ (() => z.string().regex(/^r-[a-z0-9-]{4,30}$/))();
export const designVersionIdSchema = /* @__PURE__ */ (() => z.string().regex(/^[a-z0-9][a-z0-9._-]{0,48}$/))();

export const designVersionNodeSchema = /* @__PURE__ */ (() => z.object({
  id: designVersionIdSchema,
  /** Human-readable version label, e.g. "v1", "v2", "v2-卡片方案B". */
  label: z.string().trim().min(1).max(80),
  /** Parent version node ID forming a directed acyclic version/fork tree; null for root versions. */
  parentId: designVersionIdSchema.nullable().default(null),
  /** Logical branch name (e.g. "main", "explore-compact"). */
  branch: z.string().trim().min(1).max(64).default("main"),
  /** Relative immutable snapshot directory inside the design folder, e.g. "versions/v1" or "baselines/v1.0". */
  snapshotRef: z.string().min(1).max(160),
  fingerprint: z.string().min(7).max(64),
  approved: z.boolean().default(false),
  note: z.string().max(1000).optional(),
  createdAt: z.string(),
  createdBy: z.enum(["user", "agent"]).default("user"),
}))();
export type DesignVersionNode = z.infer<typeof designVersionNodeSchema>;

export const designRevisionSnapshotSchema = /* @__PURE__ */ (() => z.object({
  id: revisionIdSchema,
  createdAt: z.string(),
  commit: z.string().min(7).max(64),
  trigger: z.enum(["resolve", "review", "manual"]).default("resolve"),
  commentNumbers: z.array(z.number().int().min(1)).max(200).default([]),
  summary: z.string().max(500).optional(),
}))();
export type DesignRevisionSnapshot = z.infer<typeof designRevisionSnapshotSchema>;

export const designWorkflowFileSchema = /* @__PURE__ */ (() => z.object({
  version: z.literal(1),
  state: designLifecycleStateSchema,
  activeBaseline: z.string().nullable(),
  workingVersion: z.string().default("v1.0"),
  pendingChanges: z.array(revisionChangeItemSchema).max(60).default([]),
  baselines: z.array(designBaselineSchema).max(100).default([]),
  decisions: z.array(designDecisionSchema).max(100).default([]),
  updatedAt: z.string(),
  /** Request ids already applied, so approve/discard/sync replays answer with the same result. */
  processedRequestIds: z.array(z.string().min(1).max(160)).max(200).optional(),
  /** Delivery proof recorded once implementation ships (commit, taskId, summary). */
  delivery: designDeliverySchema.nullable().optional(),
  /** Chronological audit log of automatic and manual lifecycle transitions (capped at 40). */
  stateHistory: z.array(workflowTransitionAuditSchema).max(40).optional(),
  /** Actor responsible for the latest lifecycle state change. */
  lastActor: stateActorSchema.optional(),
  /** Set when the human manually undid or overrode a reconciler transition, pausing auto-advancement until new explicit user action. */
  userLockedState: z.boolean().optional(),
  /** Version & fork tree nodes (`v1 -> v2 -> v2-alt`); immutable snapshots under `versions/` are never auto-pruned. */
  versions: z.array(designVersionNodeSchema).max(200).optional(),
  /** Version node ID that the current working directory was checked out from or most recently saved as. */
  currentVersionId: designVersionIdSchema.nullable().optional(),
  /** Designated primary/canonical version node ID for this design. */
  primaryVersionId: designVersionIdSchema.nullable().optional(),
}))();
export type DesignWorkflowFile = z.infer<typeof designWorkflowFileSchema>;

// ---- Attached reports (read-only documents living beside the design) ---------------------

export const attachedReportKindSchema = /* @__PURE__ */ (() => z.enum(["research", "review", "verify", "note"]))();
export type AttachedReportKind = z.infer<typeof attachedReportKindSchema>;

export const attachedReportFormatSchema = /* @__PURE__ */ (() => z.enum(["markdown", "html", "compare"]))();
export type AttachedReportFormat = z.infer<typeof attachedReportFormatSchema>;

export const attachedReportMetaSchema = /* @__PURE__ */ (() => z.object({
  id: z.string().regex(/^r-[a-z0-9-]{4,48}$/),
  title: z.string().min(1).max(200),
  kind: attachedReportKindSchema,
  format: attachedReportFormatSchema,
  file: z.string().regex(/^reports\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|html|json)$/),
  summary: z.string().max(500).optional(),
  baselineVersion: z.string().nullable().optional(),
  stageId: slugSchema.optional(),
  createdBy: z.enum(["agent", "user"]).default("agent"),
  createdAt: z.string(),
  updatedAt: z.string(),
}))();
export type AttachedReportMeta = z.infer<typeof attachedReportMetaSchema>;

export const reportsFileSchema = /* @__PURE__ */ (() => z.object({
  version: z.literal(1),
  reports: z.array(attachedReportMetaSchema).max(100),
}))();
export type ReportsFile = z.infer<typeof reportsFileSchema>;

export const compareReportBodySchema = /* @__PURE__ */ (() => z.object({
  baselineVersion: z.string().optional(),
  verdict: z.enum(["pass", "pass_with_notes", "blocked"]),
  summary: z.string().max(2000),
  pairs: z.array(z.object({
    title: z.string().max(120),
    artboardId: slugSchema,
    referenceFile: z.string(),
    note: z.string().max(500).optional(),
    matched: z.boolean(),
  })).max(40),
  checklist: z.array(z.object({
    id: z.string().max(40),
    label: z.string().max(300),
    checked: z.boolean(),
    evidence: z.string().max(500).optional(),
  })).max(100),
}))();
export type CompareReportBody = z.infer<typeof compareReportBodySchema>;

/** A workflow for a design that has never been written to workflow.json yet. */
export function defaultWorkflow(nowIso: string = new Date().toISOString()): DesignWorkflowFile {
  return {
    version: 1,
    state: "drafting",
    activeBaseline: null,
    workingVersion: "v1.0",
    pendingChanges: [],
    baselines: [],
    decisions: [],
    updatedAt: nowIso,
  };
}

function stageIdFromTitle(title: string, used: Set<string>): string {
  const base = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  const stem = base || "stage";
  let id = stem;
  for (let n = 2; used.has(id); n++) id = `${stem}-${n}`;
  used.add(id);
  return id;
}

/** The manifest's chapters, or synthetic chapters derived from artboard groups in order. */
export function normalizeStages(manifest: Pick<Manifest, "stages" | "artboards"> | null | undefined): Stage[] {
  if (!manifest) return [];
  if (manifest.stages?.length) {
    return [...manifest.stages].sort((a, b) => a.order - b.order);
  }
  const titles: string[] = [];
  for (const artboard of manifest.artboards) {
    const title = artboard.group?.trim() || "画板"; // i18n-ignore
    if (!titles.includes(title)) titles.push(title);
  }
  const used = new Set<string>();
  return titles.map((title, index) => ({
    id: title === "画板" ? stageIdFromTitle("artboards", used) : stageIdFromTitle(title, used), // i18n-ignore
    title,
    kind: "custom" as const,
    order: index,
  }));
}

/** How the phone viewer lays out an artboard; image and fixed-height artboards stay fixed-size. */
export function effectiveArtboardLayout(artboard: Pick<Artboard, "layout" | "kind" | "height">): ArtboardLayout {
  if (artboard.layout) return artboard.layout;
  return artboard.kind === "image" || artboard.height !== undefined ? "fixed" : "flow";
}

/** Derives a design's archetype when the manifest omits `archetype`. */
export function effectiveDesignArchetype(
  manifest: Pick<Manifest, "archetype" | "kind" | "stages" | "artboards"> | null | undefined,
): DesignArchetype {
  if (!manifest) return "ui";
  if (manifest.archetype) return manifest.archetype;
  if (manifest.artboards.length <= 2 && manifest.artboards.every((artboard) => artboard.layout === "diagram")) {
    return "diagram";
  }
  const hasScreensStage = Boolean(manifest.stages?.some((stage) => stage.kind === "screens"));
  if (manifest.kind === "one-pager" && !hasScreensStage) return "spec";
  if (manifest.stages?.length && !hasScreensStage && manifest.stages.some((stage) => stage.kind === "structure" || stage.kind === "flow")) {
    return "spec";
  }
  return "ui";
}

/** The next minor version after a baseline: v1.0 → v1.1, v2.3 → v2.4; no baseline starts at v1.0. */
export function nextMinorVersion(activeBaseline: string | null | undefined): string {
  if (!activeBaseline) return "v1.0";
  const match = /^v(\d+)\.(\d+)$/.exec(activeBaseline);
  if (!match) return "v1.0";
  return `v${match[1]}.${Number(match[2]) + 1}`;
}

/**
 * Returns the canonical version tree for a design workflow.
 * For legacy designs that only have linear `baselines[]`, projects them into a linear `main` version tree.
 */
export function deriveVersionTree(workflow: Pick<DesignWorkflowFile, "versions" | "baselines" | "activeBaseline" | "currentVersionId" | "primaryVersionId"> | null | undefined): {
  versions: DesignVersionNode[];
  currentVersionId: string | null;
  primaryVersionId: string | null;
  branchCount: number;
} {
  if (!workflow) return { versions: [], currentVersionId: null, primaryVersionId: null, branchCount: 0 };
  if (workflow.versions && workflow.versions.length > 0) {
    const branches = new Set(workflow.versions.map((v) => v.branch));
    return {
      versions: workflow.versions,
      currentVersionId: workflow.currentVersionId ?? workflow.versions[workflow.versions.length - 1]?.id ?? null,
      primaryVersionId: workflow.primaryVersionId ?? workflow.versions.find((v) => v.approved)?.id ?? workflow.versions[workflow.versions.length - 1]?.id ?? null,
      branchCount: branches.size,
    };
  }
  const derived: DesignVersionNode[] = [];
  let prevId: string | null = null;
  for (const b of workflow.baselines ?? []) {
    const id = b.version.toLowerCase();
    derived.push({
      id,
      label: b.version,
      parentId: prevId,
      branch: "main",
      snapshotRef: `baselines/${b.version}`,
      fingerprint: b.commit,
      approved: true,
      ...(b.note ? { note: b.note } : {}),
      createdAt: b.approvedAt,
      createdBy: "user",
    });
    prevId = id;
  }
  const activeId = workflow.activeBaseline ? workflow.activeBaseline.toLowerCase() : prevId;
  return {
    versions: derived,
    currentVersionId: workflow.currentVersionId ?? activeId,
    primaryVersionId: workflow.primaryVersionId ?? activeId,
    branchCount: derived.length > 0 ? 1 : 0,
  };
}
