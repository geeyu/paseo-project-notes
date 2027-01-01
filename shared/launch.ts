import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { designDeliverySchema, designLifecycleStateSchema, stateActorSchema } from "./canvas/design";
import { statusSchema, taskOriginSchema, workTypeSchema } from "./schema";
import { NO_REPO_ID } from "./taxonomy-schema";

export { NO_REPO_ID };

const optionSchema = /* @__PURE__ */ (() => z.object({ id: z.string(), label: z.string() }))();
const modelSchema = /* @__PURE__ */ (() => optionSchema.extend({
  isDefault: z.boolean(), thinkingOptions: z.array(optionSchema), defaultThinkingOptionId: z.string().nullable(),
}))();
/** A Paseo Agent 配置 (`daemon.agentProfiles`): the preset the dialog offers instead of custom provider knobs. */
const agentSchema = /* @__PURE__ */ (() => z.object({
  id: z.string(), name: z.string(), provider: z.string(), model: z.string().nullable(),
  modeId: z.string().nullable(), thinkingOptionId: z.string().nullable(), notes: z.string().nullable().optional(),
}))();
const providerSchema = /* @__PURE__ */ (() => z.object({
  id: z.string(), label: z.string(), status: z.string(), error: z.string().nullable(),
  models: z.array(modelSchema), modes: z.array(optionSchema), defaultModeId: z.string().nullable(),
}))();
const launchProjectSchema = /* @__PURE__ */ (() => z.object({ id: z.string(), name: z.string(), path: z.string(), kind: z.string() }))();
/** Ready providers and their default model, mode and thinking level: the presets the dialog offers as whole agents. */
export const launchOptionsRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.launch-options",
  input: z.object({ projectId: z.string().max(512).optional() }),
  output: z.object({ projects: z.array(launchProjectSchema), project: launchProjectSchema.nullable(), providers: z.array(providerSchema), agents: z.array(agentSchema) }),
}))();

export const launchInputSchema = /* @__PURE__ */ (() => z.object({
  launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/),
  sourceProjectId: z.string().min(1).max(512),
  itemId: z.string().uuid(),
  projectId: z.string().min(1).max(512).nullable(),
  title: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(32500),
  isolation: z.enum(["local", "worktree", "managed"]),
  baseBranch: z.string().trim().max(200).optional(),
  /** The Paseo Agent 配置 it was launched as; null for provider-default launches. */
  profileId: z.string().max(512).nullable().optional(),
  provider: z.string().min(1).max(512),
  model: z.string().min(1).max(512),
  modeId: z.string().max(256).nullable().optional(),
  thinkingOptionId: z.string().max(256).nullable().optional(),
  /** Extra labels a workflow stage puts on the page, e.g. design-canvas/enabled. */
  labels: z.record(z.string(), z.string()).optional(),
  /** Workflow metadata kept in the launch record for the record/detail views. */
  defId: z.string().max(100).optional(),
  workflowStage: z.string().max(100).optional(),
  workflowVersion: z.number().int().optional(),
  poolId: z.string().max(512).nullable().optional(),
  poolName: z.string().max(120).nullable().optional(),
}))();
export const launchReceiptSchema = /* @__PURE__ */ (() => z.object({
  launchId: z.string(),
  stage: z.enum(["prepared", "creating_workspace", "workspace_ready", "creating_agent", "agent_ready", "sending", "queued", "started", "rejected", "uncertain"]),
  workspaceId: z.string().nullable(), agentId: z.string().nullable(),
  error: z.string().nullable(), replayed: z.boolean(),
  spaceId: z.string().nullable().optional(),
  pageId: z.string().nullable().optional(),
  defId: z.string().nullable().optional(),
  workflowStage: z.string().nullable().optional(),
  workflowVersion: z.number().int().nullable().optional(),
}))();
export const launchRpc = /* @__PURE__ */ (() => defineRpc({ name: "project-notes.launch", input: launchInputSchema, output: launchReceiptSchema }))();
/** One-click orchestration: launches a task session using the configured workflow and project preset. */
export const orchestrateRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.orchestrate",
  input: z.object({
    launchId: launchInputSchema.shape.launchId,
    sourceProjectId: launchInputSchema.shape.sourceProjectId,
    itemId: launchInputSchema.shape.itemId,
    projectId: launchInputSchema.shape.projectId,
    /** The repository chosen on the note or in the create form; absent means the pool default. */
    repoId: z.string().max(512).optional(),
    /** The Agent 配置 picked by hand in 启动设置; absent means the configured role preset. */
    profileId: z.string().max(512).optional(),
    /** Workflow id and stage id; absent means `workflows.default` and its first stage. */
    workflow: z.string().max(100).optional(),
    stage: z.string().max(100).optional(),
    /** Extra design requirement typed in the detail's 新建设计 dialog; appended whole to the first prompt. */
    brief: z.string().max(4000).optional(),
  }),
  output: launchReceiptSchema,
}))();
export const launchStatusRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.launch-status", input: z.object({ launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/) }),
  output: launchReceiptSchema.nullable(),
}))();
/** Restores an archived session/workspace, or restarts a new session for the task when the host cannot restore it. */
export const restoreLaunchRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.launch-restore",
  input: z.object({
    launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/).optional(),
    agentId: z.string().min(1).max(512).optional(),
    workspaceId: z.string().min(1).max(512).optional(),
    sourceProjectId: z.string().min(1).max(512),
    itemId: z.string().uuid(),
    projectId: z.string().min(1).max(512).nullable(),
    repoId: z.string().max(512).nullable().optional(),
  }),
  output: z.object({ mode: z.enum(["restored", "restarted"]), agentId: z.string().nullable(), workspaceId: z.string().nullable() }),
}))();
/** Cancel a launch still waiting for a free concurrent slot in its Space. */
export const cancelQueuedRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.launch-cancel-queued",
  input: z.object({ launchId: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/) }),
  output: z.object({ ok: z.literal(true) }),
}))();
/**
 * What a launch record says, for task cards and the note's detail: the stage reached, what it created, when. Live agent
 * status is not here; the app reads it from Paseo's agent directory.
 */
export const launchRecordSchema = /* @__PURE__ */ (() => z.object({
  launchId: z.string(),
  /** The note it started from; null for records written before 0.12, which did not keep it. */
  itemId: z.string().nullable(),
  stage: launchReceiptSchema.shape.stage,
  workspaceId: z.string().nullable(), agentId: z.string().nullable(),
  error: z.string().nullable(),
  /** When it started (the record's file time for records written before 0.12). */
  at: z.string(),

  /** Set when finishing the task archived this launch's workspace; null while it is still around. */
  archivedAt: z.string().nullable().optional(),
  /** True when the person linked a workspace that already existed instead of starting one from this note. */
  bound: z.boolean().optional(),
  /** The shared Space this page belongs to (same as workspaceId for reusable Spaces). */
  spaceId: z.string().nullable().optional(),
  /** The page is an agent conversation; equals agentId. */
  pageId: z.string().nullable().optional(),
  defId: z.string().nullable().optional(),
  workflowStage: z.string().nullable().optional(),
  workflowVersion: z.number().int().nullable().optional(),
}))();
/** An agent a note started, as the agent directory lists it (archived ones included): found by its note label. */
export const launchAgentSchema = /* @__PURE__ */ (() => z.object({
  agentId: z.string(), launchId: z.string().nullable(), workspaceId: z.string().nullable(),
  title: z.string().nullable(), provider: z.string(), status: z.string(),
  archivedAt: z.string().nullable(), createdAt: z.string(), updatedAt: z.string(),
}))();
export const chatNoteSchema = /* @__PURE__ */ (() => z.object({
  projectId: z.string(),
  itemId: z.string(),
  title: z.string(),
  status: statusSchema,
  workType: workTypeSchema.nullable(),
  origin: taskOriginSchema.optional(),
  hasSnapshot: z.boolean().optional(),
}))();
/**
 * The note(s) a workspace is linked to, for the chat footer Paseo 0.21+ renders under every conversation.
 * Merges `links.json` (`space_task`) and legacy launch journals so Agent-created and reconciler-registered
 * tasks appear immediately alongside multi-task switching.
 */
export const workspaceNoteRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.workspace-note",
  input: z.object({ workspaceId: z.string().min(1).max(512) }),
  output: z.object({
    note: chatNoteSchema.nullable(),
    /** All active (non-deleted) tasks linked to this Space, newest updated first; `note` equals `notes[0] ?? null`. */
    notes: z.array(chatNoteSchema).optional(),
    /** Newest design attached to this Space (via links.json or legacy ws-hash), even when no task is bound. */
    spaceDesign: z.object({
      key: z.string(),
      slug: z.string(),
      title: z.string(),
      lifecycleState: designLifecycleStateSchema.optional(),
      activeBaseline: z.string().nullable().optional(),
      workingVersion: z.string().optional(),
      openDecisions: z.number().int().nonnegative().optional(),
      openComments: z.number().int().nonnegative().optional(),
      needsDevSync: z.boolean().optional(),
      lastActor: stateActorSchema.optional(),
    }).nullable().optional(),
    /** Total designs currently attached to this Space. */
    spaceDesignCount: z.number().int().nonnegative().optional(),
  }),
}))();
export type ChatNote = z.infer<typeof chatNoteSchema>;
export type SpaceDesignSummary = NonNullable<z.infer<typeof workspaceNoteRpc.output>["spaceDesign"]>;
/** A Paseo workspace that can be linked to a note: what the picker shows. */
export const bindableWorkspaceSchema = /* @__PURE__ */ (() => z.object({
  id: z.string(), name: z.string(), title: z.string().nullable(), projectId: z.string().nullable(), projectName: z.string().nullable(),
  directory: z.string().nullable(), status: z.string(), activityAt: z.string().nullable(),
  agentId: z.string().nullable(), agentTitle: z.string().nullable(), provider: z.string().nullable(),
}))();
export const bindableWorkspacesRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({ name: "project-notes.bindable-workspaces", input: z.object({}), output: z.object({ workspaces: z.array(bindableWorkspaceSchema) }) }))();
export const bindWorkspaceRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.bind-workspace",
  input: z.object({
    itemId: z.string().uuid(),
    sourceProjectId: z.string().min(1).max(512),
    workspaceId: z.string().min(1).max(512),
    /** Optional active agent id from the caller (needed when server-side agents.list omits projectless Spaces). */
    agentId: z.string().min(1).max(512).optional(),
    /** When true (default), propagates all designs currently on this Space to the bound task via links.json. */
    syncDesigns: z.boolean().optional(),
  }),
  output: launchRecordSchema,
}))();
export const unbindWorkspaceRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({ name: "project-notes.unbind-workspace", input: z.object({ launchId: z.string().min(8).max(100) }), output: z.object({ ok: z.literal(true) }) }))();
/** A note typed in a Space's footer: it lands in 随手记 with the Space's repository as its start target, already linked. */
export const bindNewNoteRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.bind-new-note",
  input: z.object({
    workspaceId: z.string().min(1).max(512),
    /** Optional active agent id from the caller (needed when server-side agents.list omits projectless Spaces). */
    agentId: z.string().min(1).max(512).optional(),
    title: z.string().trim().min(1).max(160),
    body: z.string().max(32000).default(""),
    workType: workTypeSchema.optional(),
    poolId: z.string().max(512).nullable().optional(),
    /** When true (default), propagates all designs currently on this Space to the new task via links.json. */
    syncDesigns: z.boolean().optional(),
  }),
  output: launchRecordSchema,
}))();
/** What the conversation so far says, prefilled into the new-note form for the person to edit and file themselves. */
export const spaceDraftRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.space-draft",
  input: z.object({ agentId: z.string().min(1).max(512), refine: z.boolean().default(true) }),
  output: z.object({ title: z.string(), body: z.string(), workType: workTypeSchema, poolId: z.string().nullable() }),
}))();
export type BindableWorkspace = z.infer<typeof bindableWorkspaceSchema>;

/**
 * Launch records. Without `itemId`: every note's records, newest first, with a revision; sending it back answers
 * `unchanged` while no record changed. With `itemId`: that note's records plus the agents labelled with it, archived
 * ones included (one directory read; never a timeline).
 */
export const launchesRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.launches",
  input: z.object({ revision: z.string().max(128).optional(), itemId: z.string().uuid().optional() }),
  output: z.union([
    z.object({ unchanged: z.literal(true), revision: z.string() }),
    z.object({ unchanged: z.literal(false).optional(), revision: z.string(), records: z.array(launchRecordSchema), agents: z.array(launchAgentSchema).optional() }),
  ]),
}))();
export type LaunchRecord = z.infer<typeof launchRecordSchema>;
export type LaunchAgent = z.infer<typeof launchAgentSchema>;
export type LaunchesUpdate = z.infer<typeof launchesRpc.output>;
export type LaunchOptions = z.infer<typeof launchOptionsRpc.output>;
export type OrchestrateInput = z.infer<typeof orchestrateRpc.input>;
export type LaunchInput = z.infer<typeof launchInputSchema>;
export type LaunchReceipt = z.infer<typeof launchReceiptSchema>;

const designStageArtboardSchema = /* @__PURE__ */ (() => z.object({
  stageId: z.string(),
  stageTitle: z.string(),
  artboards: z.array(z.object({
    id: z.string(),
    title: z.string(),
    changed: z.boolean().optional(),
  })),
}))();
const designReportSchema = /* @__PURE__ */ (() => z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(["research", "review", "verify", "note"]),
}))();
/** One design under a note; the top-level design status keeps the same fields for the newest one. */
const designDetailSchema = /* @__PURE__ */ (() => z.object({
  key: z.string().nullable().optional(),
  slug: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  lifecycleState: designLifecycleStateSchema.optional(),
  activeBaseline: z.string().nullable().optional(),
  workingVersion: z.string().nullable().optional(),
  openDecisions: z.number().int().nonnegative().optional(),
  openComments: z.number().int().nonnegative().optional(),
  reportCount: z.number().int().nonnegative().optional(),
  /** A new baseline is confirmed but an active implementation page of the task has not received it yet. */
  needsDevSync: z.boolean().optional(),
  lastActor: stateActorSchema.optional(),
  delivery: designDeliverySchema.nullable().optional(),
  /** Artboards grouped by their stage for direct deep links from the task detail (capped at 24 artboards). */
  stageArtboards: z.array(designStageArtboardSchema).optional(),
  /** Attached reports for direct deep links from the task detail (capped at 10 reports). */
  reports: z.array(designReportSchema).optional(),
}))();
/** One note's design, as the design canvas's index knows it: unknown parts are null, never an error. */
export const designStatusSchema = /* @__PURE__ */ (() => z.object({
  branch: z.string().nullable(), commit: z.string().nullable(), updatedAt: z.string().nullable(),
  ...designDetailSchema.shape,
  /** Every design under the note, newest updated first; the top-level fields above are the first entry. */
  designs: z.array(designDetailSchema).optional(),
}))();
/**
 * Where each note's design stands, for cards and the detail: which branch the design repository is on and the commit
 * the note's designs were last saved at. A note without a design is null; a missing index makes every note null.
 */
export const designStatusRpc = /* @__PURE__ */ (() => /* @__PURE__ */ defineRpc({
  name: "project-notes.design-status",
  input: z.object({ itemIds: z.array(z.string().min(1).max(100)).max(100) }),
  output: z.record(z.string(), designStatusSchema.nullable()),
}))();
export type DesignStatus = z.infer<typeof designStatusSchema>;
