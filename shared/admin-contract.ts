import { z } from "zod";
import {
  artboardChangeKindSchema,
  artboardConnectionSchema,
  artboardSchema,
  attachedReportFormatSchema,
  attachedReportKindSchema,
  compareReportBodySchema,
  CORE_DESIGN_STATES,
  designArchetypeSchema,
  designKindSchema,
  designLifecycleStateSchema,
  designOverviewSchema,
  designVersionIdSchema,
  slugSchema,
  stageSchema,
  stateEvidenceSchema,
} from "./canvas/design";
import { UI_TOKEN_THEMES, uiTokenThemeSchema, type UiTokenTheme } from "./canvas/themes";
import { tweaksListSchema } from "./canvas/tweaks";
import { linkEntityTypeSchema, linkRelationSchema, linkRoleSchema } from "./links";
import { dueSchema, kindSchema, statusSchema, tagsSchema, taskOriginSchema, workTypeSchema } from "./schema";
import { poolColorSchema } from "./taxonomy-schema";

/**
 * Single Source of Truth for the plugin management API across:
 * 1) Paseo Agent Tools (12 orthogonal tools injected into interactive agents)
 * 2) Unified CLI (`bin/notes.mjs`)
 * 3) Stdio MCP Bridge (`notes mcp`)
 * 4) Machine-readable schema manifest (`notes meta schema --json`) for automated Skill maintenance.
 */

export const ADMIN_SCHEMA_VERSION = 1;

export const taskIdRefSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{8}[0-9a-fA-F-]{0,28}$/, "Expected a full UUID or an 8+ hex char prefix")
  .meta({ id: "TaskIdRef", description: "Full UUID or unique 8+ hex char prefix" });

export const adminErrorCodeSchema = z.enum([
  "NOT_FOUND",
  "CONFLICT_REVISION",
  "FORBIDDEN_AGENT_ACTION",
  "VALIDATION_ERROR",
  "PROJECT_IN_USE",
  "ALREADY_EXISTS",
  "UNAVAILABLE",
]);
export type AdminErrorCode = z.infer<typeof adminErrorCodeSchema>;

export const adminEntityQuerySchema = z.enum([
  "projects",
  "repos",
  "tasks",
  "ideas",
  "prompts",
  "designs",
  "spaces",
  "links",
  "reports",
  "shares",
]);
export type AdminEntityQuery = z.infer<typeof adminEntityQuerySchema>;

export const adminEntityGetSchema = z.enum([
  "project",
  "task",
  "idea",
  "prompt",
  "design",
  "space",
]);
export type AdminEntityGet = z.infer<typeof adminEntityGetSchema>;

// ---- 1. pm_overview ------------------------------------------------------------------

export const pmOverviewInputSchema = z.object({
  scope: z.enum(["context", "all"]).default("context").describe("context focuses on current Space + compact summary; all includes full project/design overview"),
  workspaceId: z.string().max(512).optional().describe("Explicit Paseo workspace id; auto-filled in Paseo sessions"),
  include: z.array(z.enum(["currentSpace", "projects", "boardSummary", "designs", "ideas", "prompts", "shares"])).optional()
    .describe("Sections to include; omitted returns a balanced compact snapshot"),
});
export type PmOverviewInput = z.input<typeof pmOverviewInputSchema>;

// ---- 2. pm_query ---------------------------------------------------------------------

export const pmQueryInputSchema = z.object({
  entity: adminEntityQuerySchema.describe("Resource collection to list/filter"),
  projectId: z.string().max(512).optional().describe("Filter by project/pool id (or 'unassigned')"),
  status: statusSchema.optional().describe("Filter tasks by inbox | todo | doing | done"),
  workType: workTypeSchema.optional().describe("Filter tasks by requirement | bug | chore"),
  lifecycleState: designLifecycleStateSchema.optional().describe("Filter designs by drafting | in_review | approved"),
  archetype: designArchetypeSchema.optional().describe("Filter designs by diagram | spec | ui"),
  taskId: z.string().max(160).optional().describe("Filter designs/spaces/links connected to this task"),
  workspaceId: z.string().max(512).optional().describe("Filter designs/tasks/links connected to this Space"),
  unlinkedOnly: z.boolean().optional().describe("For designs: only return designs with zero linked tasks"),
  query: z.string().max(200).optional().describe("Case-insensitive substring match against title/body/slug/tags"),
  includeDone: z.boolean().optional().describe("For tasks: include done items (default false unless status='done')"),
  includeArchived: z.boolean().optional().describe("For designs/spaces: include archived entries"),
  includeTrash: z.boolean().optional().describe("For tasks/ideas/prompts: list trashed items"),
  limit: z.number().int().min(1).max(200).default(50).describe("Maximum items to return"),
});
export type PmQueryInput = z.input<typeof pmQueryInputSchema>;

// ---- 3. pm_get -----------------------------------------------------------------------

export const pmGetInputSchema = z.object({
  entity: adminEntityGetSchema.describe("Entity type to inspect"),
  id: z.string().min(1).max(512).describe("Entity id (task/idea/prompt UUID or 8+ char prefix, project/pool id, workspaceId, or designId '<key>/<slug>' or unique slug)"),
  include: z.array(z.enum(["history", "links", "manifest", "workflow", "comments", "resolvedComments", "reports", "tweaks", "diff", "guide"])).optional()
    .describe("Optional sub-sections to include (pass 'guide' on a design to fetch its archetype-tailored authoring guide)"),
  diffFrom: z.string().max(128).optional().describe("For design diff: baseline version (e.g. 'v1.0') or revision snapshot id; defaults to activeBaseline"),
  diffTo: z.string().max(128).optional().describe("For design diff: target baseline/revision or 'working' (default)"),
});
export type PmGetInput = z.input<typeof pmGetInputSchema>;

// ---- 4. pm_project -------------------------------------------------------------------

export const pmProjectInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    name: z.string().trim().min(1).max(60),
    color: poolColorSchema.optional(),
    repoIds: z.array(z.string().trim().min(1).max(512)).max(20).optional(),
  }),
  z.object({
    action: z.literal("update"),
    id: z.string().min(1).max(512),
    name: z.string().trim().min(1).max(60).optional(),
    color: poolColorSchema.optional(),
    repoIds: z.array(z.string().trim().min(1).max(512)).max(20).optional(),
  }),
  z.object({
    action: z.literal("delete"),
    id: z.string().min(1).max(512),
  }),
  z.object({
    action: z.literal("ensure_space"),
    workspaceId: z.string().min(1).max(512).optional().describe("Target Space workspaceId; defaults to current Paseo Space"),
    poolId: z.string().min(1).max(512).nullable().optional().describe("Existing logical project/pool id to bind or switch to (or null to unassign)"),
    name: z.string().trim().min(1).max(60).optional().describe("Logical project name to match or auto-create if no pool exists yet"),
    color: poolColorSchema.optional(),
    repoIds: z.array(z.string().trim().min(1).max(512)).max(20).optional(),
    confidence: z.enum(["high", "low"]).default("high").describe("high = auto-apply immediately with 1-click undo card; low = when Space is already bound elsewhere, emit a 1-click confirmation card first"),
    reason: z.string().max(400).optional().describe("Concise factual reason shown on the timeline action card"),
    migrateSpaceTasks: z.boolean().default(true).describe("When switching Space project, also move unlocked tasks in this Space to the target project"),
  }),
]);
export type PmProjectInput = z.input<typeof pmProjectInputSchema>;

// ---- 5. pm_task ----------------------------------------------------------------------

const pmTaskSnapshotSchema = z.object({
  updatedAt: z.string().optional(),
  goal: z.string().max(300).optional(),
  authorityRefs: z.array(z.string().max(240)).max(8).optional().describe("Docs (.md/.yaml/.proto), https://, or viking:// URIs only (no code/commits)"),
  repo: z.string().max(160).optional(),
  branch: z.string().max(200).optional(),
  headCommit: z.string().max(64).optional(),
  completed: z.array(z.string().max(240)).max(6).optional(),
  nextSteps: z.array(z.string().max(240)).max(6).optional(),
  pitfalls: z.array(z.string().max(240)).max(4).optional(),
  verified: z.string().max(300).optional(),
  source: z.enum(["reconciler", "agent", "user"]).optional(),
}).meta({ id: "TaskSnapshot" });

const requestIdSchema = z.string().min(8).max(160);
const expectedRevisionSchema = z.number().int().positive();
const linkDesignIdsSchema = z.array(z.string().min(1).max(260)).max(20);

const pmTaskChildBaseSchema = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().max(32_000).default(""),
  status: statusSchema.default("todo"),
  workType: workTypeSchema.default("requirement"),
  priority: z.enum(["normal", "high"]).default("normal"),
  pinned: z.boolean().default(false),
  due: dueSchema.nullable().optional(),
  tags: tagsSchema.optional(),
  autoSummary: z.string().max(300).optional(),
  linkDesignIds: linkDesignIdsSchema.optional(),
  snapshot: pmTaskSnapshotSchema.nullable().optional(),
});

export type PmTaskChildOutput = z.output<typeof pmTaskChildBaseSchema> & {
  children?: PmTaskChildOutput[] | undefined;
};
export type PmTaskChildInput = z.input<typeof pmTaskChildBaseSchema> & {
  children?: PmTaskChildInput[] | undefined;
};

export const pmTaskChildSchema: z.ZodType<PmTaskChildOutput, PmTaskChildInput> = pmTaskChildBaseSchema.extend({
  children: z.array(z.lazy(() => pmTaskChildSchema)).max(30).optional(),
}).meta({ id: "PmTaskChild" });

export const pmTaskInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    title: z.string().trim().min(1).max(160),
    body: z.string().max(32_000).default(""),
    parentId: taskIdRefSchema.nullable().optional().describe("Parent task UUID/prefix"),
    projectId: z.string().max(512).nullable().optional().describe("Target project/pool id"),
    repoId: z.string().max(512).nullable().optional(),
    status: statusSchema.default("todo"),
    workType: workTypeSchema.default("requirement"),
    priority: z.enum(["normal", "high"]).default("normal"),
    pinned: z.boolean().default(false),
    due: dueSchema.nullable().optional(),
    tags: tagsSchema.optional(),
    autoSummary: z.string().max(300).optional().describe("1-line AI summary"),
    linkDesignIds: linkDesignIdsSchema.optional().describe("Designs ('<key>/<slug>' or slug) to link"),
    forkDesign: z.object({
      designId: z.string().min(1).max(260).optional(),
      branch: z.string().trim().min(1).max(64).optional(),
      fromVersionId: z.string().min(1).max(64).optional(),
      label: z.string().trim().min(1).max(80).optional(),
    }).optional().describe("Fork design branch"),
    bindCurrentSpace: z.boolean().optional().describe("Link current Space (default true in Space)"),
    syncDesigns: z.boolean().optional().describe("Sync Space designs to task"),
    origin: taskOriginSchema.optional(),
    snapshot: pmTaskSnapshotSchema.nullable().optional().describe("Handover snapshot (updatedAt/source auto-filled)"),
    children: z.array(pmTaskChildSchema).max(30).optional().describe("Nested subtasks (max 30 nodes, depth 5)"),
    requestId: requestIdSchema.optional(),
  }),
  z.object({
    action: z.literal("update"),
    id: taskIdRefSchema,
    title: z.string().trim().min(1).max(160).optional(),
    body: z.string().max(32_000).optional(),
    parentId: taskIdRefSchema.nullable().optional().describe("New parent UUID/prefix or null for root"),
    projectId: z.string().max(512).nullable().optional(),
    repoId: z.string().max(512).nullable().optional(),
    status: statusSchema.optional(),
    workType: workTypeSchema.optional(),
    priority: z.enum(["normal", "high"]).optional(),
    pinned: z.boolean().optional(),
    due: dueSchema.nullable().optional(),
    tags: tagsSchema.optional(),
    autoSummary: z.string().max(300).optional().describe("1-line AI summary"),
    snapshot: pmTaskSnapshotSchema.nullable().optional().describe("Merge handover snapshot (null clears)"),
    force: z.boolean().optional().describe("Override user-locked fields"),
    expectedRevision: expectedRevisionSchema.optional(),
    requestId: requestIdSchema.optional(),
  }),
  z.object({
    action: z.literal("transition"),
    id: taskIdRefSchema,
    status: statusSchema,
    autoSummary: z.string().max(300).optional().describe("1-line completion summary"),
    snapshot: pmTaskSnapshotSchema.nullable().optional().describe("Merge handover snapshot"),
    force: z.boolean().optional().describe("Override user-locked status"),
    expectedRevision: expectedRevisionSchema.optional(),
    requestId: requestIdSchema.optional(),
  }),
  z.object({
    action: z.literal("reparent"),
    id: taskIdRefSchema,
    mode: z.enum(["set_parent", "promote", "demote"]).default("set_parent").describe("set_parent | promote | demote"),
    parentId: taskIdRefSchema.nullable().optional(),
    targetSiblingId: taskIdRefSchema.nullable().optional(),
    expectedRevision: expectedRevisionSchema.optional(),
    requestId: requestIdSchema.optional(),
  }),
  z.object({
    action: z.literal("delete"),
    id: taskIdRefSchema,
    expectedRevision: expectedRevisionSchema.optional(),
    requestId: requestIdSchema.optional(),
  }),
  z.object({
    action: z.literal("restore"),
    id: taskIdRefSchema,
    expectedRevision: expectedRevisionSchema.optional(),
    requestId: requestIdSchema.optional(),
  }),
]);
export type PmTaskInput = z.input<typeof pmTaskInputSchema>;

// ---- 6. pm_idea_prompt ---------------------------------------------------------------

export const pmIdeaPromptInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("idea_create"),
    title: z.string().trim().min(1).max(160),
    body: z.string().max(32_000).default(""),
    projectId: z.string().max(512).nullable().optional(),
    priority: z.enum(["normal", "high"]).default("normal"),
    pinned: z.boolean().default(false),
    tags: tagsSchema.optional(),
    requestId: z.string().min(8).max(160).optional(),
  }),
  z.object({
    action: z.literal("idea_archive"),
    id: taskIdRefSchema,
    requestId: z.string().min(8).max(160).optional(),
  }),
  z.object({
    action: z.literal("idea_to_task"),
    id: taskIdRefSchema,
    projectId: z.string().max(512).nullable().optional(),
    workType: workTypeSchema.default("requirement"),
    keepIdea: z.boolean().default(false),
    requestId: z.string().min(8).max(160).optional(),
  }),
  z.object({
    action: z.literal("idea_to_design"),
    id: taskIdRefSchema,
    archetype: designArchetypeSchema.default("diagram"),
    slug: slugSchema.optional(),
    projectId: z.string().max(512).nullable().optional(),
    bindCurrentSpace: z.boolean().default(true),
    keepIdea: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("prompt_create"),
    title: z.string().trim().min(1).max(160),
    body: z.string().max(32_000),
    tags: tagsSchema.optional(),
    pinned: z.boolean().default(false),
    requestId: z.string().min(8).max(160).optional(),
  }),
  z.object({
    action: z.literal("prompt_update"),
    id: taskIdRefSchema,
    title: z.string().trim().min(1).max(160).optional(),
    body: z.string().max(32_000).optional(),
    tags: tagsSchema.optional(),
    pinned: z.boolean().optional(),
    requestId: z.string().min(8).max(160).optional(),
  }),
  z.object({
    action: z.literal("prompt_render"),
    id: taskIdRefSchema,
    vars: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    action: z.literal("prompt_delete"),
    id: taskIdRefSchema,
    requestId: z.string().min(8).max(160).optional(),
  }),
]);
export type PmIdeaPromptInput = z.input<typeof pmIdeaPromptInputSchema>;

// ---- 7. pm_link ----------------------------------------------------------------------

export const pmLinkInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("link"),
    relation: linkRelationSchema,
    fromType: linkEntityTypeSchema,
    fromId: z.string().min(1).max(512),
    toType: linkEntityTypeSchema,
    toId: z.string().min(1).max(512),
    role: linkRoleSchema.optional(),
  }),
  z.object({
    action: z.literal("unlink"),
    relation: linkRelationSchema.optional(),
    fromType: linkEntityTypeSchema.optional(),
    fromId: z.string().min(1).max(512).optional(),
    toType: linkEntityTypeSchema.optional(),
    toId: z.string().min(1).max(512).optional(),
  }),
  z.object({
    action: z.literal("list"),
    relation: linkRelationSchema.optional(),
    fromType: linkEntityTypeSchema.optional(),
    fromId: z.string().min(1).max(512).optional(),
    toType: linkEntityTypeSchema.optional(),
    toId: z.string().min(1).max(512).optional(),
  }),
  z.object({
    action: z.literal("sync_space_to_task"),
    workspaceId: z.string().min(1).max(512),
    taskId: taskIdRefSchema,
    role: linkRoleSchema.default("primary"),
  }),
]).superRefine((value, ctx) => {
  if (value.action === "unlink" && !value.relation && !value.fromType && !value.fromId && !value.toType && !value.toId) {
    ctx.addIssue({ code: "custom", message: "unlink requires at least one filter field (relation, fromId, or toId)" });
  }
});
export type PmLinkInput = z.input<typeof pmLinkInputSchema>;

// ---- 8. design_create ----------------------------------------------------------------

export { UI_TOKEN_THEMES, uiTokenThemeSchema, type UiTokenTheme };

export const adminDesignCreateInputSchema = z.object({
  slug: slugSchema.describe("Folder slug, e.g. payment-flow or pricing-page"),
  title: z.string().min(1).max(200).describe("Human-readable design title"),
  templateId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,47}$/).optional().describe("Optional reusable built-in or local template id (arch-blueprint | api-contract | mobile-prototype | data-dashboard | local id); scaffolds 0-error artboards & tokens automatically"),
  archetype: designArchetypeSchema.optional().describe("diagram (single SVG/flowchart/ER), spec (tech architecture/API), or ui (interactive screens)"),
  theme: uiTokenThemeSchema.optional().describe("Optional verified UI token preset (minimal-tool | tactile-playful | obsidian-dark | editorial-paper | glass-ios | high-contrast-pro): writes tokens.css into the design folder and links it in placeholder HTML"),
  kind: designKindSchema.optional().describe("prototype, wireframe, one-pager, slides or other; inferred from archetype when omitted"),
  description: z.string().max(4000).optional(),
  overview: designOverviewSchema.optional(),
  stages: z.array(stageSchema).min(1).max(20).optional(),
  artboards: z
    .array(artboardSchema.extend({
      file: artboardSchema.shape.file.optional(),
      width: artboardSchema.shape.width.default(1440),
    }))
    .min(1)
    .max(48)
    .optional()
    .describe("Artboards to scaffold (optional when templateId is provided); file defaults to <id>.html and width defaults to 1440"),
  connections: z.array(artboardConnectionSchema).max(160).optional().describe("Optional directional connector arrows linking artboards into a spatial flow / mind-map storytelling board"),
  storyOrder: z.array(slugSchema).max(48).optional().describe("Optional guided presentation order of artboard IDs for progressive reveal on the infinite whiteboard"),
  projectId: z.string().max(512).nullable().optional().describe("Optional project/pool id to associate"),
  taskIds: z.array(taskIdRefSchema).max(20).optional().describe("Optional task ids (UUID or 8+ hex prefix) to associate (empty array = standalone design)"),
  bindCurrentSpace: z.boolean().default(true).describe("Attach this design to the current Space in the plugin SQLite graph so it shows immediately in the chat footer"),
  workspaceId: z.string().max(512).optional().describe("Explicit workspace id override"),
}).superRefine((val, ctx) => {
  if (!val.templateId && (!val.artboards || val.artboards.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["artboards"],
      message: "Either artboards (non-empty) or templateId must be provided",
    });
  }
});
export type AdminDesignCreateInput = z.input<typeof adminDesignCreateInputSchema>;

// ---- 9. design_mutate ----------------------------------------------------------------

export const adminDesignMutateInputSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add_decision"),
    designId: z.string().min(1).max(260).describe("Design ref '<key>/<slug>' or unique slug"),
    id: z.string().regex(/^d-[a-z0-9]{4,32}$/).optional(),
    title: z.string().min(1).max(200),
    context: z.string().max(2000).optional(),
    stageId: slugSchema.optional(),
    artboardId: slugSchema.optional(),
    blocking: z.boolean().optional(),
    options: z.array(z.object({
      id: slugSchema.optional(),
      label: z.string().min(1).max(120),
      description: z.string().max(600).optional(),
      recommended: z.boolean().optional(),
    })).min(1).max(4),
  }),
  z.object({
    op: z.literal("record_change"),
    designId: z.string().min(1).max(260),
    artboardId: slugSchema.optional(),
    stageId: slugSchema.optional(),
    kind: artboardChangeKindSchema,
    summary: z.string().min(1).max(400),
  }),
  z.object({
    op: z.literal("add_report"),
    designId: z.string().min(1).max(260),
    id: z.string().regex(/^r-[a-z0-9-]{4,48}$/).optional(),
    title: z.string().min(1).max(200),
    kind: attachedReportKindSchema,
    format: attachedReportFormatSchema,
    summary: z.string().max(500).optional(),
    stageId: slugSchema.optional(),
    fileName: z.string().max(120).optional(),
    content: z.string().optional(),
    compare: compareReportBodySchema.optional(),
  }),
  z.object({
    op: z.literal("resolve_comments"),
    designId: z.string().min(1).max(260),
    resolutions: z.array(z.object({
      comment: z.union([z.number().int().min(1), z.string().min(1)]),
      note: z.string().min(1).max(2000),
    })).min(1),
  }),
  z.object({
    op: z.literal("set_tweaks"),
    designId: z.string().min(1).max(260),
    tweaks: tweaksListSchema,
  }),
  z.object({
    op: z.literal("add_reference"),
    designId: z.string().min(1).max(260),
    title: z.string().min(1).max(120),
    source: z.string().min(1),
    pairWith: slugSchema.optional(),
    note: z.string().max(4000).optional(),
  }),
  z.object({
    op: z.literal("rename"),
    designId: z.string().min(1).max(260),
    title: z.string().trim().min(1).max(200),
  }),
  z.object({
    op: z.literal("converge_decision"),
    designId: z.string().min(1).max(260),
    decisionId: z.string().min(1).max(64),
    status: z.enum(["resolved", "converged", "dropped"]).default("resolved"),
    chosenOptionId: slugSchema.nullable().optional(),
    resolutionNote: z.string().min(1).max(2000),
    evidence: stateEvidenceSchema.optional(),
  }),
  z.object({
    op: z.literal("save_version"),
    designId: z.string().min(1).max(260).describe("Design ref '<key>/<slug>' or unique slug"),
    label: z.string().trim().min(1).max(80).optional(),
    note: z.string().max(1000).optional(),
    branch: z.string().trim().min(1).max(64).optional(),
  }),
  z.object({
    op: z.literal("fork_version"),
    designId: z.string().min(1).max(260).describe("Design ref '<key>/<slug>' or unique slug"),
    fromVersionId: designVersionIdSchema.optional(),
    branch: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(80).optional(),
    note: z.string().max(1000).optional(),
  }),
  z.object({
    op: z.literal("switch_version"),
    designId: z.string().min(1).max(260).describe("Design ref '<key>/<slug>' or unique slug"),
    versionId: designVersionIdSchema,
  }),
  z.object({
    op: z.literal("set_primary_version"),
    designId: z.string().min(1).max(260).describe("Design ref '<key>/<slug>' or unique slug"),
    versionId: designVersionIdSchema,
  }),
]);
export type AdminDesignMutateInput = z.input<typeof adminDesignMutateInputSchema>;

// ---- 10. design_check ----------------------------------------------------------------

export const adminDesignCheckCategorySchema = z.enum(["html", "css", "color", "svg", "a11y"]);

export const adminDesignCheckInputSchema = z.object({
  designId: z.string().min(1).max(260).optional().describe("Design ref '<key>/<slug>' or unique slug"),
  slug: slugSchema.optional().describe("Legacy alias for designId"),
  categories: z.array(adminDesignCheckCategorySchema).max(5).optional().describe("Optional finding categories to filter (html, css, color, svg, a11y)"),
  artboardId: slugSchema.optional().describe("Optional single artboard id to focus findings on"),
});
export type AdminDesignCheckInput = z.input<typeof adminDesignCheckInputSchema>;

// ---- 11. design_transition -----------------------------------------------------------

export const adminDesignTransitionInputSchema = z.object({
  designId: z.string().min(1).max(260).describe("Design ref '<key>/<slug>' or unique slug"),
  action: z.enum(["submit_review", "start_revision", "start_implementing", "mark_delivered", "archive", "unarchive"])
    .describe("Allowed agent lifecycle transitions; approving/locking baselines remains human-confirmed or evidence-backed reconciliation"),
  reason: z.string().max(400).optional(),
  commit: z.string().max(64).optional().describe("Implementation commit hash when marking delivered/implementing"),
  branch: z.string().max(200).optional().describe("Implementation branch name"),
  taskId: z.string().max(160).optional().describe("Linked task id associated with delivery"),
  summary: z.string().max(800).optional().describe("Concise delivery proof summary"),
  convergeOpenDecisions: z.boolean().optional().describe("When marking delivered, also settle remaining open decisions as converged with delivery evidence"),
  force: z.boolean().optional().describe("Explicitly override a user-locked design state when instructed by the user"),
});
export type AdminDesignTransitionInput = z.input<typeof adminDesignTransitionInputSchema>;

// ---- 12. design_share ----------------------------------------------------------------

export const adminDesignShareInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("publish"),
    designId: z.string().min(1).max(260),
    title: z.string().trim().min(1).max(200).optional(),
    local: z.boolean().optional(),
    host: z.string().max(128).optional(),
    port: z.number().int().min(1).max(65535).optional(),
  }),
  z.object({
    action: z.literal("stop"),
    exportId: z.string().min(1).max(128),
  }),
  z.object({
    action: z.literal("list"),
  }),
]);
export type AdminDesignShareInput = z.input<typeof adminDesignShareInputSchema>;

// ---- Self-describing Schema Manifest (for automated Skill maintenance) ---------------

export interface AdminToolDescriptor {
  name: string;
  domain: "overview" | "project" | "task" | "idea_prompt" | "link" | "design";
  kind: "read" | "write";
  summary: string;
  cliEquivalent: string;
  guards: string[];
  inputJsonSchema: Record<string, unknown>;
}

export interface AdminCliDescriptor {
  command: string;
  summary: string;
  examples: string[];
}

export interface AdminSchemaManifest {
  pluginId: string;
  pluginVersion: string;
  schemaVersion: number;
  schemaHash: string;
  entities: Record<string, { summary: string; primaryKey: string; storage: string }>;
  enums: Record<string, readonly string[]>;
  invariants: string[];
  agentTools: AdminToolDescriptor[];
  cliCommands: AdminCliDescriptor[];
}

export const CORE_TOOL_SPECS: ReadonlyArray<{
  name: string;
  domain: AdminToolDescriptor["domain"];
  kind: AdminToolDescriptor["kind"];
  summary: string;
  cliEquivalent: string;
  guards: string[];
  schema: z.ZodType;
}> = [
  {
    name: "pm_overview",
    domain: "overview",
    kind: "read",
    summary: "Read a compact real-time snapshot of the current Space (linked tasks & designs), projects, board counts, and pending-review designs.",
    cliEquivalent: "notes overview [--scope context|all] [--workspace <id>] --json",
    guards: ["Read-only", "Auto-detects current Space in Paseo sessions"],
    schema: pmOverviewInputSchema,
  },
  {
    name: "pm_query",
    domain: "overview",
    kind: "read",
    summary: "Query and filter projects, repos, tasks, ideas, prompts, designs, spaces, links, reports, or active shares.",
    cliEquivalent: "notes <project|task|idea|prompt|design|space|link> ls [filters] --json",
    guards: ["Read-only", "Masks physical board bucket files behind logical projectId"],
    schema: pmQueryInputSchema,
  },
  {
    name: "pm_get",
    domain: "overview",
    kind: "read",
    summary: "Read full details, Space context, tailored design authoring guide (include: ['guide']), and bidirectional links for a single project, task, idea, prompt, design, or Space.",
    cliEquivalent: "notes <task|design|space> show <id> --json",
    guards: ["Read-only", "Resolves tasks by UUID or 8+ hex char prefix; resolves designs by '<key>/<slug>' or unique slug"],
    schema: pmGetInputSchema,
  },
  {
    name: "pm_project",
    domain: "project",
    kind: "write",
    summary: "Create, update, bind repositories to, delete logical projects (pools), or ensure/switch a Space's bound project with 1-click undo/confirmation cards.",
    cliEquivalent: "notes project <create|update|delete|ensure-space> ...",
    guards: ["Refuses deleting a project with active tasks or linked designs (PROJECT_IN_USE)", "Allows 0-repo planning projects", "ensure_space honors confidence (high=auto-apply+undo, low=confirm card)"],
    schema: pmProjectInputSchema,
  },
  {
    name: "pm_task",
    domain: "task",
    kind: "write",
    summary: "Create (with optional nested children[] tree), update, transition status (inbox/todo/doing/done), reparent (set_parent/promote/demote), delete, or restore infinite-depth WorkNode tasks.",
    cliEquivalent: "notes task <create|update|status|done|reparent|delete|restore> ...",
    guards: ["Idempotent via requestId", "Optimistic concurrency via expectedRevision", "Cycle-checked parentId; user-locked fields protected unless force=true"],
    schema: pmTaskInputSchema,
  },
  {
    name: "pm_idea_prompt",
    domain: "idea_prompt",
    kind: "write",
    summary: "Capture/archive inbox work items (ideas), promote them into tasks or standalone designs, or manage and render global prompt templates stored in SQLite v2 WAL (boards/boards.sqlite).",
    cliEquivalent: "notes idea <add|archive|to-task|to-design> | notes prompt <create|update|render|delete>",
    guards: ["Prompts live in decoupled global PromptStore (SQLite v2 WAL) and are never hidden by project filters", "Promotions record idea_origin link"],
    schema: pmIdeaPromptInputSchema,
  },
  {
    name: "pm_link",
    domain: "link",
    kind: "write",
    summary: "Create, remove, or inspect first-class M:N links in the plugin SQLite graph (space_project, design_task, design_project, design_space, space_task, idea_origin), or sync all designs on a Space to a task.",
    cliEquivalent: "notes link <ls|add|rm> | notes space sync-designs <workspaceId> <taskId>",
    guards: ["Idempotent edge upserts", "Never moves physical design folders on disk"],
    schema: pmLinkInputSchema,
  },
  {
    name: "design_create",
    domain: "design",
    kind: "write",
    summary: "Create a standalone or linked design (archetype: diagram | spec | ui) using an independent dsn-<id> folder; returns an archetype-tailored authoringGuide and writes README.md + valid starter artboards; supports 6 verified UI token presets (--theme) and optional spatial connectors/storyOrder.",
    cliEquivalent: "notes design create --slug <slug> --title <title> [--archetype diagram|spec|ui] [--theme minimal-tool|tactile-playful|obsidian-dark|editorial-paper|glass-ios|high-contrast-pro] [--project <id>] [--task <id>]",
    guards: ["Zero mandatory task or repo binding", "Automatically registers design_space link when bindCurrentSpace=true"],
    schema: adminDesignCreateInputSchema,
  },
  {
    name: "design_mutate",
    domain: "design",
    kind: "write",
    summary: "Collaborate inside a design: add/converge decisions, record revision changes, attach reports, resolve comments, set CSS tweaks, add reference screenshots, or rename.",
    cliEquivalent: "notes design rename <designId> --title <title> (rich design ops via Agent tool / MCP)",
    guards: ["Cannot overwrite a decision already resolved by the human (FORBIDDEN_AGENT_ACTION)"],
    schema: adminDesignMutateInputSchema,
  },
  {
    name: "design_check",
    domain: "design",
    kind: "read",
    summary: "Run deterministic HTML5/CSS/SVG/a11y quality floor checks and return actionable fixSummary and nextStep guidance.",
    cliEquivalent: "notes design check <designId> --json",
    guards: ["Read-only", "Must reach 0 errors before submitting for review"],
    schema: adminDesignCheckInputSchema,
  },
  {
    name: "design_transition",
    domain: "design",
    kind: "write",
    summary: "Transition a design's lifecycle (submit_review -> in_review, start_revision -> drafting with activeBaseline preserved; legacy start_implementing/mark_delivered record delivery proof on approved) or archive flag.",
    cliEquivalent: "notes design <submit-review|start-revision|implementing|delivered|archive|unarchive> <designId>",
    guards: ["Human-confirmed baselines and user-locked decisions are never overwritten; delivery transitions record auditable evidence"],
    schema: adminDesignTransitionInputSchema,
  },
  {
    name: "design_share",
    domain: "design",
    kind: "write",
    summary: "Publish a sanitized read-only LAN/local share URL for a design, list active shares, or stop a running share.",
    cliEquivalent: "notes design share <designId> [--local] | notes report <list|stop>",
    guards: ["Sanitizes local paths and agent configs", "Read-only GET/HEAD with 128-bit shareId"],
    schema: adminDesignShareInputSchema,
  },
];

export const CORE_CLI_SPECS: readonly AdminCliDescriptor[] = [
  { command: "notes overview [--scope context|all] [--workspace <id>] [--json]", summary: "Real-time workspace/global overview snapshot", examples: ["notes overview --json", "notes overview --scope all --json"] },
  { command: "notes project <ls|create|update|delete|ensure-space> [options]", summary: "Manage logical projects (pools), bound repositories, and Space project bindings", examples: ["notes project ls --json", "notes project create --name \"Design Platform\" --color green --json", "notes project ensure-space --name \"Design Platform\" --json"] },
  { command: "notes task <ls|show|create|update|status|done|reparent|delete|restore> [options]", summary: "Manage unified infinite-depth WorkNode tasks across projects and Spaces", examples: ["notes task ls --project <poolId> --json", "notes task create --title \"...\" --project <poolId> --parent <parentId> --work-type requirement --link-design <ref> --json", "notes task status <id> doing --json"] },
  { command: "notes idea <ls|add|archive|to-task|to-design> [options]", summary: "Capture inbox work items (ideas) and promote them directly to tasks or designs", examples: ["notes idea ls --json", "notes idea to-design <id> --archetype diagram --json"] },
  { command: "notes prompt <ls|show|create|update|render|delete> [options]", summary: "Manage and render global reusable prompt templates", examples: ["notes prompt ls --json", "notes prompt render <id> --var target=auth --json"] },
  { command: "notes design <ls|show|create|check|submit-review|start-revision|implementing|delivered|archive|unarchive|rename|share> [options]", summary: "Full design library lifecycle, validation, and sharing", examples: ["notes design ls --json", "notes design create --slug arch-v1 --title \"Architecture\" --archetype diagram --json", "notes design check dsn-xxxx/arch-v1 --json"] },
  { command: "notes space <ls|show|sync-designs> [options]", summary: "Inspect Spaces and sync Space-attached designs to a task", examples: ["notes space ls --json", "notes space sync-designs <workspaceId> <taskId> --json"] },
  { command: "notes link <ls|add|rm> [options]", summary: "Inspect and modify the first-class SQLite relation graph (boards/boards.sqlite)", examples: ["notes link ls --from dsn-xxxx/arch-v1 --json", "notes link add --relation design_task --from dsn-xxxx/arch-v1 --to <taskId> --json"] },
  { command: "notes migrate [--dry-run|--apply] [--json]", summary: "Wash historical note-*/ws-* designs, links, and workspaces into the SQLite relation graph (boards/boards.sqlite) cleanly", examples: ["notes migrate --dry-run --json", "notes migrate --apply --json"] },
  { command: "notes reconcile [--all|--workspace <id>] [--dry-run|--apply] [--json]", summary: "Reconcile stale design/decision/task states against real code delivery and link graph", examples: ["notes reconcile --all --dry-run --json", "notes reconcile --all --apply --json"] },
  { command: "notes meta schema [--json]", summary: "Output deterministic machine-readable contract manifest with schemaHash for automated Skill sync", examples: ["notes meta schema --json"] },
  { command: "notes mcp", summary: "Run a Stdio JSON-RPC 2.0 MCP server exposing all 12 management tools", examples: ["node bin/notes.mjs mcp"] },
];

export const ADMIN_INVARIANTS: readonly string[] = [
  "agent_cannot_approve_design",
  "agent_cannot_overwrite_resolved_decision",
  "agent_cannot_clean_design_permanently",
  "design_identity_decoupled_from_task_and_repo",
  "links_graph_is_source_of_truth_for_relations",
  "prompts_are_global_and_decoupled_from_project_filter",
  "all_writes_are_cross_process_locked_and_atomic",
  "long_bodies_accept_stdin_and_redact_secrets_on_share",
];

const NESTED_CHILDREN_FALLBACK_DESC =
  "Optional deeper nested subtasks (same fields, max depth 5, max 30 total nodes)";

function parseDefRef(ref: unknown): string | null {
  if (typeof ref !== "string") return null;
  if (ref.startsWith("#/$defs/")) return ref.slice("#/$defs/".length);
  if (ref.startsWith("#/definitions/")) return ref.slice("#/definitions/".length);
  return null;
}

/**
 * Eliminates recursive `$ref` cycles (direct or mutual) and `maxItems` on recursive array nodes
 * so emitted JSON Schemas stay 100% acyclic across Anthropic Claude, Gemini FunctionDeclaration,
 * OpenAI, and all MCP schema expanders while preserving shared non-cyclic `$defs` (such as
 * `TaskSnapshot` and `TaskIdRef`) and runtime Zod recursive validation.
 */
function breakCyclicSchemaRefs(root: Record<string, unknown>): Record<string, unknown> {
  const defsKey =
    root.$defs && typeof root.$defs === "object" && !Array.isArray(root.$defs)
      ? "$defs"
      : root.definitions && typeof root.definitions === "object" && !Array.isArray(root.definitions)
        ? "definitions"
        : null;
  const defs = defsKey ? (root[defsKey] as Record<string, unknown>) : null;
  const brokenDefNames = new Set<string>();

  const visit = (
    node: unknown,
    activeDefs: ReadonlySet<string>,
    activePointers: ReadonlySet<string>,
    pointer: string,
  ): unknown => {
    if (Array.isArray(node)) {
      return node.map((item, idx) => visit(item, activeDefs, activePointers, `${pointer}/${idx}`));
    }
    if (!node || typeof node !== "object") return node;

    const obj = node as Record<string, unknown>;
    if (obj.type === "array" && obj.items && typeof obj.items === "object" && !Array.isArray(obj.items)) {
      const itemObj = obj.items as Record<string, unknown>;
      const itemRef = typeof itemObj.$ref === "string" ? itemObj.$ref : null;
      const itemDefName = parseDefRef(itemRef);
      const isCyclicRef =
        (itemDefName !== null && activeDefs.has(itemDefName))
        || (itemRef !== null && (itemRef === "#" || activePointers.has(itemRef)));
      if (isCyclicRef) {
        if (itemDefName !== null) brokenDefNames.add(itemDefName);
        const { maxItems: _dropMax, items: _dropItems, ...rest } = obj;
        return {
          ...rest,
          description:
            typeof rest.description === "string" && rest.description.trim()
              ? rest.description
              : NESTED_CHILDREN_FALLBACK_DESC,
          items: { type: "object" },
        };
      }
    }

    if (typeof obj.$ref === "string") {
      const ref = obj.$ref;
      const defName = parseDefRef(ref);
      if ((defName !== null && activeDefs.has(defName)) || ref === "#" || activePointers.has(ref)) {
        if (defName !== null) brokenDefNames.add(defName);
        const { $ref: _dropRef, ...rest } = obj;
        return { type: "object", ...rest };
      }
      return { ...obj };
    }

    const nextPointers = new Set(activePointers);
    nextPointers.add(pointer);

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (pointer === "#" && (k === "$defs" || k === "definitions")) continue;
      out[k] = visit(v, activeDefs, nextPointers, `${pointer}/${k}`);
    }
    return out;
  };

  let cleanedDefs: Record<string, unknown> | null = null;
  if (defs) {
    cleanedDefs = {};
    const finished = new Set<string>();

    const cleanDef = (name: string, stack: ReadonlySet<string>): unknown => {
      if (finished.has(name)) return cleanedDefs![name];
      const nextStack = new Set(stack);
      nextStack.add(name);
      const defPointer = `#/${defsKey}/${name}`;
      const cleaned = visit(defs[name], nextStack, new Set([defPointer]), defPointer);

      const resolveMutual = (sub: unknown): unknown => {
        if (Array.isArray(sub)) return sub.map(resolveMutual);
        if (!sub || typeof sub !== "object") return sub;
        const rec = sub as Record<string, unknown>;
        if (rec.type === "array" && rec.items && typeof rec.items === "object" && !Array.isArray(rec.items)) {
          const target = parseDefRef((rec.items as Record<string, unknown>).$ref);
          if (target && target in defs) {
            if (nextStack.has(target)) {
              brokenDefNames.add(target);
              const { maxItems: _dropMax, items: _dropItems, ...rest } = rec;
              return {
                ...rest,
                description:
                  typeof rest.description === "string" && rest.description.trim()
                    ? rest.description
                    : NESTED_CHILDREN_FALLBACK_DESC,
                items: { type: "object" },
              };
            }
            cleanDef(target, nextStack);
          }
        }
        if (typeof rec.$ref === "string") {
          const target = parseDefRef(rec.$ref);
          if (target && target in defs) {
            if (nextStack.has(target)) {
              brokenDefNames.add(target);
              const { $ref: _dropRef, ...rest } = rec;
              return { type: "object", ...rest };
            }
            cleanDef(target, nextStack);
          }
        }
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec)) copy[k] = resolveMutual(v);
        return copy;
      };

      const finalDef = resolveMutual(cleaned);
      cleanedDefs![name] = finalDef;
      finished.add(name);
      return finalDef;
    };

    for (const name of Object.keys(defs)) {
      cleanDef(name, new Set());
    }
  }

  const result = visit(root, new Set(), new Set(["#"]), "#") as Record<string, unknown>;

  if (cleanedDefs && defsKey) {
    const refCounts = new Map<string, number>();
    const countRefs = (node: unknown) => {
      if (Array.isArray(node)) {
        for (const item of node) countRefs(item);
        return;
      }
      if (!node || typeof node !== "object") return;
      const rec = node as Record<string, unknown>;
      const target = parseDefRef(rec.$ref);
      if (target) refCounts.set(target, (refCounts.get(target) ?? 0) + 1);
      for (const v of Object.values(rec)) countRefs(v);
    };
    countRefs(result);
    for (const defVal of Object.values(cleanedDefs)) countRefs(defVal);

    const toInline = new Set<string>();
    for (const name of brokenDefNames) {
      if ((refCounts.get(name) ?? 0) <= 1) toInline.add(name);
    }

    const inlineRefs = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(inlineRefs);
      if (!node || typeof node !== "object") return node;
      const rec = node as Record<string, unknown>;
      const target = parseDefRef(rec.$ref);
      if (target && toInline.has(target) && cleanedDefs![target] && typeof cleanedDefs![target] === "object") {
        const { $ref: _dropRef, ...rest } = rec;
        return { ...(cleanedDefs![target] as Record<string, unknown>), ...rest };
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) out[k] = inlineRefs(v);
      return out;
    };

    const inlinedResult = inlineRefs(result) as Record<string, unknown>;
    const remainingDefs: Record<string, unknown> = {};
    for (const [name, val] of Object.entries(cleanedDefs)) {
      if (!toInline.has(name)) remainingDefs[name] = inlineRefs(val);
    }
    if (Object.keys(remainingDefs).length > 0) {
      inlinedResult[defsKey] = remainingDefs;
    }
    return inlinedResult;
  }

  return result;
}

function safeJsonSchema(schema: z.ZodType): Record<string, unknown> {
  try {
    const toJson = (z as unknown as { toJSONSchema?: (s: z.ZodType, opts?: Record<string, unknown>) => Record<string, unknown> }).toJSONSchema;
    if (typeof toJson === "function") {
      const raw = toJson(schema, { unrepresentable: "any", io: "input" });
      const json = raw && typeof raw === "object" ? breakCyclicSchemaRefs(raw) : raw;
      if (json && typeof json === "object" && !("type" in json) && ("oneOf" in json || "anyOf" in json)) {
        return { type: "object", ...json };
      }
      return json;
    }
  } catch { /* fallback below */ }
  return { type: "object" };
}

/** Deterministic schema payload (without hash); caller hashes canonical JSON with SHA-256. */
export function buildAdminSchemaPayload(pluginId: string, pluginVersion: string): Omit<AdminSchemaManifest, "schemaHash"> {
  return {
    pluginId,
    pluginVersion,
    schemaVersion: ADMIN_SCHEMA_VERSION,
    entities: {
      project: { summary: "Logical business domain container (formerly Pool), binds 0..N Paseo repositories.", primaryKey: "poolId", storage: "boards/boards.sqlite" },
      repo: { summary: "Physical Git/directory repository registered in Paseo Daemon (read-only reference).", primaryKey: "prj_xxx", storage: "paseo daemon" },
      task: { summary: "Unified infinite-depth WorkNode item tracked across inbox/todo/doing/done with parentId hierarchy.", primaryKey: "uuid", storage: "boards/boards.sqlite" },
      idea: { summary: "Legacy alias for an inbox WorkNode (status='inbox'), promoted to todo task or standalone design.", primaryKey: "uuid", storage: "boards/boards.sqlite" },
      prompt: { summary: "Global reusable prompt template with {{variables}} and one-tap quick send.", primaryKey: "uuid", storage: "boards/boards.sqlite" },
      design: { summary: "First-class interactive visual blueprint (diagram/spec/ui) independent of tasks/repos.", primaryKey: "<key>/<slug>", storage: "designs/<key>/<slug>/" },
      space: { summary: "Runtime Paseo workspace carrying agents and dual Task+Design anchors.", primaryKey: "workspaceId", storage: "boards/boards.sqlite + paseo daemon" },
      link: { summary: "Explicit M:N relation edge connecting Design, Task, Project, Space, and Idea.", primaryKey: "<relation>:<fromId>-><toId>", storage: "boards/boards.sqlite" },
    },
    enums: {
      noteKind: kindSchema.options,
      taskStatus: statusSchema.options,
      workType: workTypeSchema.options,
      designArchetype: designArchetypeSchema.options,
      designKind: designKindSchema.options,
      designLifecycle: [...CORE_DESIGN_STATES],
      linkRelation: linkRelationSchema.options,
      linkRole: linkRoleSchema.options,
      errorCode: adminErrorCodeSchema.options,
    },
    invariants: [...ADMIN_INVARIANTS],
    agentTools: CORE_TOOL_SPECS.map(spec => ({
      name: spec.name,
      domain: spec.domain,
      kind: spec.kind,
      summary: spec.summary,
      cliEquivalent: spec.cliEquivalent,
      guards: spec.guards,
      inputJsonSchema: safeJsonSchema(spec.schema),
    })),
    cliCommands: [...CORE_CLI_SPECS],
  };
}
