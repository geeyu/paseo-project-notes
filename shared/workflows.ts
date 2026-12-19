import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { t } from "./text";

/**
 * How the plugin starts work: which Space a task lives in, which Paseo Agent 配置 each logical role uses, where
 * skills come from, the workflows (named stages) and the prompt templates. The code ships generic defaults; the user's
 * own file overlays them key by key.
 */
export const spaceModeSchema = z.enum(["per-pool", "per-repo", "per-task"]);
export const spaceIsolationSchema = z.enum(["local", "worktree"]);
export const spaceConfigSchema = z.object({
  mode: spaceModeSchema,
  isolation: spaceIsolationSchema,
  concurrent: z.number().int().min(1).max(8),
  title: z.string().max(200),
});
export type SpaceConfig = z.infer<typeof spaceConfigSchema>;

export const stageSchema = z.object({
  id: z.string().min(1).max(100),
  /** Logical role resolved through `roles`: the Paseo Agent 配置 id. */
  role: z.string().min(1).max(100).optional(),
  /** Either `role:<name>` or a literal Paseo Agent 配置 id. */
  agent: z.string().min(1).max(200).optional(),
  /** Skill names; absent falls back to `skills.default`, an explicit empty list means no skills. */
  skills: z.array(z.string().min(1).max(200)).optional(),
  syncNote: z.boolean().optional(),
  /** Overrides `templates.task` for this stage. */
  template: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  /** `user`, or the id of the stage that must finish first. */
  after: z.string().min(1).max(100).optional(),
});
export type WorkflowStage = z.infer<typeof stageSchema>;

export const workflowSchema = z.object({
  name: z.string().min(1).max(100),
  stages: z.array(stageSchema).max(20),
});
export type Workflow = z.infer<typeof workflowSchema>;

export const templatesSchema = z.object({
  task: z.string(),
  parent: z.string(),
  syncNote: z.string(),
  analyze: z.string(),
  /** Appended to a design stage's prompt so the agent writes a staged design document. */
  designDoc: z.string(),
});
export type WorkflowTemplates = z.infer<typeof templatesSchema>;
export type WorkflowTemplateKey = keyof WorkflowTemplates;

export const workflowsConfigSchema = z.object({
  version: z.literal(1),
  space: spaceConfigSchema,
  /** role name → Paseo Agent 配置 id. */
  roles: z.record(z.string(), z.string()),
  skills: z.object({ roots: z.array(z.string()), default: z.array(z.string()) }),
  workflows: z.object({ default: z.string(), items: z.record(z.string(), workflowSchema) }),
  templates: templatesSchema,
});
export type WorkflowConfig = z.infer<typeof workflowsConfigSchema>;

/** The user's own file may carry only the keys it overrides; `null` removes a key inherited from the defaults. */
export const workflowConfigPatchSchema = z.object({
  version: z.literal(1).optional(),
  space: spaceConfigSchema.partial().optional(),
  roles: z.record(z.string(), z.string().nullable()).optional(),
  skills: z.object({ roots: z.array(z.string()).optional(), default: z.array(z.string()).optional() }).optional(),
  workflows: z.object({
    default: z.string().optional(),
    items: z.record(z.string(), workflowSchema.nullable()).optional(),
  }).optional(),
  templates: templatesSchema.partial().optional(),
});
export type WorkflowConfigPatch = z.infer<typeof workflowConfigPatchSchema>;

export const workflowIssueSchema = z.object({
  code: z.string(),
  path: z.string(),
  message: z.string(),
});
export type WorkflowIssue = z.infer<typeof workflowIssueSchema>;

export const workflowsReadRpc = defineRpc({
  name: "project-notes.workflows.read",
  input: z.object({}),
  output: z.object({
    revision: z.number().int().nonnegative(),
    config: workflowsConfigSchema,
    defaults: workflowsConfigSchema,
    issues: z.array(workflowIssueSchema),
  }),
});
export const workflowsWriteRpc = defineRpc({
  name: "project-notes.workflows.write",
  input: z.object({ expectedRevision: z.number().int().nonnegative(), config: workflowConfigPatchSchema }),
  output: z.object({
    revision: z.number().int().nonnegative(),
    config: workflowsConfigSchema,
    defaults: workflowsConfigSchema,
    issues: z.array(workflowIssueSchema),
  }),
});

export interface WorkflowRead { revision: number; config: WorkflowConfig; defaults: WorkflowConfig }

export class WorkflowError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "WorkflowError";
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Objects merge recursively; arrays and primitives from the overlay replace what came before; `null` drops a key. */
export function deepMerge<T>(base: T, overlay: unknown): T {
  if (overlay === undefined) return base;
  if (!isPlainObject(base) || !isPlainObject(overlay)) return overlay as T;
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    if (value === undefined) continue;
    if (value === null) { delete result[key]; continue; }
    result[key] = key in result ? deepMerge(result[key], value) : deepMerge(undefined, value);
  }
  return result as T;
}

export function mergeWorkflowConfig(defaults: WorkflowConfig, patch: WorkflowConfigPatch | undefined): WorkflowConfig {
  const parsed = workflowConfigPatchSchema.parse(patch ?? {});
  return workflowsConfigSchema.parse(deepMerge(defaults, parsed));
}

/**
 * The smallest patch that turns `defaults` into `next` under `mergeWorkflowConfig`. Unchanged keys are omitted and
 * keys dropped from defaults become `null`, so the user's file only stores what actually differs.
 */
export function diffWorkflowConfig(defaults: WorkflowConfig, next: WorkflowConfig): WorkflowConfigPatch {
  const diff = (base: unknown, value: unknown): unknown => {
    if (value === undefined) return undefined;
    if (isPlainObject(base) && isPlainObject(value)) {
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(base)) if (!(key in value)) result[key] = null;
      for (const [key, entry] of Object.entries(value)) {
        const change = key in base ? diff(base[key], entry) : entry;
        if (change !== undefined) result[key] = change;
      }
      return Object.keys(result).length ? result : undefined;
    }
    return JSON.stringify(base) === JSON.stringify(value) ? undefined : value;
  };
  return workflowConfigPatchSchema.parse(diff(defaults, next) ?? {});
}

const TOKEN = /\{\{\s*([a-zA-Z][\w.]*)\s*\}\}|\{([a-zA-Z][\w.]*)\}/g;

/** Placeholder names used by a template, in order of first appearance. */
export function templatePlaceholders(template: string): string[] {
  const names: string[] = [];
  for (const match of template.matchAll(TOKEN)) {
    const name = match[1] ?? match[2];
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/** How many times a template substitutes one variable; each occurrence becomes its own copy of the value. */
export function templatePlaceholderCount(template: string, name: string): number {
  let count = 0;
  for (const match of template.matchAll(TOKEN)) if ((match[1] ?? match[2]) === name) count += 1;
  return count;
}

export type TemplateVars = Record<string, string | number | null | undefined>;

/**
 * Single-pass template rendering: a value substituted for one placeholder is never expanded again, so a note body
 * containing braces stays literal. Unknown placeholders are an error unless `lenient` keeps them.
 */
export function renderTemplate(template: string, vars: TemplateVars, options: { lenient?: boolean } = {}): string {
  return template.replace(TOKEN, (whole, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare!;
    if (Object.prototype.hasOwnProperty.call(vars, name)) {
      const value = vars[name];
      return value === null || value === undefined ? "" : String(value);
    }
    if (options.lenient) return whole;
    throw new WorkflowError("template.invalid_variable", t("workflows.templateInvalid", { name }));
  });
}

/** Variables each built-in template may use. */
export const TEMPLATE_VARIABLES: Record<WorkflowTemplateKey | "spaceTitle", readonly string[]> = {
  task: ["id", "itemId", "title", "body", "pool", "cli", "parent.title", "parent.body", "syncNote"],
  parent: ["title", "body"],
  syncNote: ["cli", "itemId", "title"],
  analyze: ["pools", "current", "heading", "body", "title"],
  designDoc: ["id", "itemId", "title", "body", "pool", "cli"],
  spaceTitle: ["pool", "pool.name", "poolId", "repo", "repo.name", "repoId", "title", "projectId"],
};

export function templateVariables(key: WorkflowTemplateKey, _config?: WorkflowConfig): readonly string[] {
  return TEMPLATE_VARIABLES[key];
}

/** The designDoc template applied to a stage; empty unless the stage opts into design-canvas. */
export function designDocTemplate(config: WorkflowConfig, stage: WorkflowStage): string {
  return stage.labels?.["design-canvas/enabled"] === "true" && config.templates.designDoc.trim() ? config.templates.designDoc : "";
}

export interface DesignStageVars {
  id: string;
  itemId: string;
  title: string;
  body: string;
  pool?: string | null;
  cli?: string | null;
}

/** Render the design-stage brief appended to a design stage's prompt; empty for other stages or a blank template. */
export function renderStageDesignDoc(config: WorkflowConfig, stage: WorkflowStage, vars: DesignStageVars): string {
  const template = designDocTemplate(config, stage);
  if (!template) return "";
  return renderTemplate(template, {
    id: vars.id, itemId: vars.itemId, title: vars.title, body: vars.body,
    pool: vars.pool ?? "", cli: vars.cli ?? "",
  });
}

/** The logical role a stage names (`role` or `agent: "role:x"`), if any. */
export function stageRole(stage: WorkflowStage): string | undefined {
  if (stage.role) return stage.role;
  if (stage.agent?.startsWith("role:")) return stage.agent.slice("role:".length);
  return undefined;
}

/**
 * The Paseo Agent 配置 id a stage points at. A literal `stage.agent` must exist; a role resolves through `roles`.
 * `"auto"`/empty values, and role presets no longer offered by Paseo (such as a legacy `implementation`), fall back
 * to the first available profile in preference order. Returns `null` when no profile is available so the caller can
 * fall back to the provider default; throws only when the stage names no role/agent or an explicit literal is missing.
 */
export function resolveStageProfileId(stage: WorkflowStage, roles: Record<string, string>, available?: readonly string[]): string | null {
  const role = stageRole(stage);
  let profileId: string | undefined;
  if (role) {
    profileId = roles[role];
    if (profileId === undefined) throw new WorkflowError("role.unmapped", t("workflows.roleUnmapped", { role }));
  } else if (stage.agent) {
    profileId = stage.agent;
  } else {
    throw new WorkflowError("stage.agent_missing", t("workflows.stageAgentMissing", { stage: stage.id }));
  }
  const literal = !role;
  const trimmed = profileId?.trim() ?? "";
  if (trimmed !== "" && trimmed !== "auto") {
    if (!available || available.includes(profileId!)) return profileId!;
    if (literal) throw new WorkflowError("profile.missing", t("workflows.profileMissing", { profile: profileId }));
  }
  return available && available.length > 0 ? available[0]! : null;
}

/** The stage a launch starts at: an explicit stage id, or the workflow's first stage. */
export function resolveStage(config: WorkflowConfig, workflowId: string, stageId?: string): { workflowId: string; workflow: Workflow; stage: WorkflowStage } {
  const workflow = config.workflows.items[workflowId];
  if (!workflow) throw new WorkflowError("workflow.missing", t("workflows.workflowMissing", { workflow: workflowId }));
  if (!workflow.stages.length) throw new WorkflowError("workflow.empty", t("workflows.workflowEmpty", { workflow: workflowId }));
  const stage = stageId ? workflow.stages.find(entry => entry.id === stageId) : workflow.stages[0];
  if (!stage) throw new WorkflowError("stage.missing", t("workflows.stageMissing", { workflow: workflowId, stage: stageId ?? "" }));
  return { workflowId, workflow, stage };
}

/** Issues that belong to one workflow or to the shared settings; problems in other workflows are left out. */
export function issuesForWorkflow(issues: readonly WorkflowIssue[], workflowId: string): WorkflowIssue[] {
  const prefix = `workflows.items.${workflowId}`;
  return issues.filter(issue => {
    if (!issue.path.startsWith("workflows.items.")) return true;
    return issue.path === prefix || issue.path.startsWith(`${prefix}.`);
  });
}

/**
 * Static checks of the merged configuration. Profile and skill existence are checked by the server store, which can
 * read the daemon's agent profiles and the skill roots. Passing `workflowId` keeps only issues for that workflow
 * plus global settings; every issue keeps its full `path` either way.
 */
export function validateWorkflowConfig(config: WorkflowConfig, availableProfiles?: readonly string[], filterWorkflowId?: string): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  const push = (code: string, path: string, message: string) => issues.push({ code, path, message });
  if (!config.workflows.items[config.workflows.default]) {
    push("workflow.default_missing", "workflows/default", t("workflows.defaultMissing", { workflow: config.workflows.default }));
  }
  const entries = Object.entries(config.workflows.items);
  if (!entries.length) push("workflow.empty", "workflows/items", t("workflows.noWorkflows"));
  for (const [workflowId, workflow] of entries) {
    const workflowPath = `workflows.items.${workflowId}`;
    if (!workflow.stages.length) {
      push("workflow.empty", `${workflowPath}.stages`, t("workflows.workflowEmpty", { workflow: workflowId }));
      continue;
    }
    const stageIds = new Set<string>();
    for (const [index, stage] of workflow.stages.entries()) {
      const stagePath = `${workflowPath}.stages.${index}`;
      if (stageIds.has(stage.id)) push("stage.duplicate", `${stagePath}.id`, t("workflows.stageDuplicate", { stage: stage.id }));
      stageIds.add(stage.id);
      const role = stageRole(stage);
      if (role) {
        const rolePath = `${stagePath}.${stage.role ? "role" : "agent"}`;
        const profileId = config.roles[role];
        // An absent key is an unmapped role; "auto"/empty and legacy presets missing from Paseo are fine:
        // launching falls back to the first ready Agent 配置 instead of blocking the whole workflow.
        if (profileId === undefined) push("role.unmapped", rolePath, t("workflows.roleUnmapped", { role }));
      } else if (stage.agent) {
        if (availableProfiles && !availableProfiles.includes(stage.agent)) push("profile.missing", `${stagePath}.agent`, t("workflows.profileMissing", { profile: stage.agent }));
      } else {
        push("stage.agent_missing", `${stagePath}`, t("workflows.stageAgentMissing", { stage: stage.id }));
      }
      if (stage.after && stage.after !== "user" && !workflow.stages.some(entry => entry.id === stage.after)) {
        push("stage.after_missing", `${stagePath}.after`, t("workflows.stageAfterMissing", { stage: stage.id, after: stage.after }));
      }
      if (stage.template !== undefined) checkTemplate(stage.template, `${stagePath}.template`, "task", push);
    }
  }
  for (const key of Object.keys(config.templates) as WorkflowTemplateKey[]) {
    checkTemplate(config.templates[key], `templates.${key}`, key, push, key === "designDoc");
  }
  checkTemplate(config.space.title, "space.title", "spaceTitle", push);
  for (const [index, skill] of config.skills.default.entries()) {
    if (!skill.trim()) push("skill.invalid", `skills.default.${index}`, t("workflows.skillInvalid", { skill }));
  }
  return filterWorkflowId ? issuesForWorkflow(issues, filterWorkflowId) : issues;
}

function checkTemplate(template: string, path: string, key: WorkflowTemplateKey | "spaceTitle", push: (code: string, path: string, message: string) => void, allowEmpty = false) {
  if (!template.trim()) { if (!allowEmpty) push("template.empty", path, t("workflows.templateEmpty", { path })); return; }
  const allowed = TEMPLATE_VARIABLES[key];
  for (const name of templatePlaceholders(template)) {
    if (!allowed.includes(name)) push("template.invalid_variable", path, t("workflows.templateInvalid", { name }));
  }
}

/** Expand a leading `~` and `$PASEO_HOME` in a configured skill root. */
export function expandSkillRoot(root: string, home: string, env: Record<string, string | undefined> = process.env): string {
  let value = root.trim();
  if (value === "~") value = home;
  else if (value.startsWith("~/")) value = `${home}${value.slice(1)}`;
  value = value.replace(/\$\{?PASEO_HOME\}?/g, env.PASEO_HOME?.trim() || `${home}/.paseo`);
  return value;
}

/** Render a Space title (`{{pool.name}}` or `{pool}` both accepted). */
export function renderSpaceTitle(template: string, vars: TemplateVars): string {
  return renderTemplate(template, vars, { lenient: true }).trim();
}
/** Maximum prompt length the plugin hands to Paseo; shared by the server budget and the launch dialog. */
export const PROMPT_LIMIT = 32_000;

/** Truncate with an ellipsis so the result never exceeds `limit` characters. */
export function clipPrompt(text: string, limit: number): string {
  return text.length <= limit ? text : limit > 0 ? `${text.slice(0, limit - 1)}…` : "";
}

/**
 * Append a rendered design brief to the task text while keeping the whole prompt within the limit. The brief is
 * kept whole and only the task text is clipped first; a brief larger than the limit is clipped on its own.
 */
export function promptWithDesignDoc(taskText: string, designDoc: string, limit: number = PROMPT_LIMIT): string {
  if (!designDoc) return clipPrompt(taskText, limit);
  if (taskText.includes(designDoc)) {
    if (taskText.length <= limit) return taskText;
    if (designDoc.length >= limit) return clipPrompt(designDoc, limit);
    const index = taskText.indexOf(designDoc);
    const prefix = taskText.slice(0, index), suffix = taskText.slice(index + designDoc.length);
    const room = limit - designDoc.length - suffix.length;
    if (room > 0) return `${clipPrompt(prefix, room)}${designDoc}${suffix}`;
    return `${designDoc}${clipPrompt(suffix, limit - designDoc.length)}`;
  }
  const separator = "\n\n";
  const room = limit - designDoc.length - separator.length;
  if (room <= 0) return clipPrompt(designDoc, limit);
  return `${clipPrompt(taskText, room)}${separator}${designDoc}`;
}
