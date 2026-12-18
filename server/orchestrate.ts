import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem } from "../shared/board";
import type { LaunchInput, LaunchOptions, OrchestrateInput } from "../shared/launch";
import { designDocTemplate, renderStageDesignDoc, renderTemplate, resolveStage, resolveStageProfileId, templatePlaceholderCount, templatePlaceholders, WorkflowError, type WorkflowConfig } from "../shared/workflows";
import { t } from "../shared/text";
import { DEFAULT_WORKFLOW_CONFIG, resolveSkills } from "./workflows";

type Paseo = PluginHandlerContext["paseo"];

const PROMPT_LIMIT = 32_000;

/** Truncate with an ellipsis so the result never exceeds `limit` characters. */
function clip(text: string, limit: number): string {
  return text.length <= limit ? text : limit > 0 ? `${text.slice(0, limit - 1)}…` : "";
}

/** Where the note CLI sits for the agent that updates the note; null when the daemon does not report the plugin path. */
export async function notesCliPath(paseo: Paseo): Promise<string | null> {
  try {
    const { config } = await paseo.config.get();
    const plugin = config.plugins?.["project-notes"];
    return plugin?.source === "directory" ? path.join(plugin.path, "bin", "notes.mjs") : null;
  } catch { return null; }
}

/** First candidate that is a real Paseo project: explicit choice, note, pool order, board id, then first project. */
export function chooseRepoId(candidates: readonly (string | null | undefined)[], valid: ReadonlySet<string>): string | null {
  for (const candidate of candidates) if (candidate && valid.has(candidate)) return candidate;
  return null;
}

/** The documented default repository order: explicit → note → pool order → fallback → first project. */
export function resolveNoteRepoId(args: {
  explicit?: string | null;
  noteRepoId?: string | null;
  poolRepoIds?: readonly string[];
  boardProjectId?: string | null;
  firstProjectId?: string | null;
}, valid: ReadonlySet<string>): string | null {
  return chooseRepoId([args.explicit, args.noteRepoId, ...(args.poolRepoIds ?? []), args.boardProjectId, args.firstProjectId], valid);
}

export interface OrchestrationNames { pool?: string | null; poolId?: string | null }

/**
 * One session runs the configured workflow stage: the role maps to a Paseo Agent 配置, the stage's skills are resolved
 * and injected, and the task template is rendered with the note, parent and sync-note variables. A hand-picked
 * `profileId` always wins over the role mapping.
 */
export function orchestrationInput(
  input: OrchestrateInput,
  note: BoardItem,
  options: LaunchOptions,
  cli: string | null,
  parent: BoardItem | null = null,
  config: WorkflowConfig = DEFAULT_WORKFLOW_CONFIG,
  names: OrchestrationNames = {},
): LaunchInput {
  const project = options.project;
  if (!project) throw new Error(t("serverLaunch.projectMissing"));
  const workflowId = input.workflow ?? config.workflows.default;
  const { stage } = resolveStage(config, workflowId, input.stage);
  let preset = input.profileId ? options.agents.find(value => value.id === input.profileId) : undefined;
  if (input.profileId && !preset) throw new WorkflowError("profile.missing", t("workflows.profileMissing", { profile: input.profileId }));
  preset ??= options.agents.find(value => value.id === resolveStageProfileId(stage, config.roles, options.agents.map(agent => agent.id)));
  if (!preset) throw new WorkflowError("profile.missing", t("workflows.profileMissing", { profile: stageRoleLabel(stage, config) }));
  const provider = options.providers.find(value => value.id === preset!.provider && value.status === "ready" && value.models.length > 0);
  if (!provider) throw new Error(`${t("serverLaunch.providerUnavailable")} (${preset.provider})`);
  const model = provider.models.find(value => value.id === preset!.model) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
  const modeId = preset.modeId ?? provider.defaultModeId;
  const thinkingOptionId = model.thinkingOptions.some(value => value.id === preset!.thinkingOptionId) ? preset!.thinkingOptionId : model.defaultThinkingOptionId;

  const skillNames = stage.skills ?? config.skills.default;
  const skillText = resolveSkills(skillNames, config).map(skill => `\n\n[skill: ${skill.name}]\n${skill.content}`).join("");
  const syncNote = stage.syncNote && cli ? renderTemplate(config.templates.syncNote, { cli, itemId: note.id, title: note.title }) : "";
  const taskTemplate = stage.template ?? config.templates.task;
  const taskVars = {
    id: note.id.slice(0, 8), itemId: note.id, title: note.title, pool: names.pool ?? "",
    cli: cli ?? "", "parent.title": parent?.title ?? "", "parent.body": parent?.body ?? "", syncNote,
  };
  const taskScaffold = renderTemplate(taskTemplate, { ...taskVars, body: "" }, { lenient: true });
  const parentTemplate = config.templates.parent;
  const parentScaffold = parent ? renderTemplate(parentTemplate, { title: parent.title, body: "" }, { lenient: true }) : "";
  const designTemplate = designDocTemplate(config, stage);
  const designVars = { id: note.id.slice(0, 8), itemId: note.id, title: note.title, pool: names.pool ?? "", cli: cli ?? "" };
  const designScaffold = designTemplate ? renderStageDesignDoc(config, stage, { ...designVars, body: "" }) : "";
  const fixed = parentScaffold.length + taskScaffold.length + skillText.length + designScaffold.length + 20;
  const available = Math.max(0, PROMPT_LIMIT - fixed);
  // The same note body may appear in the task and the design brief (and the parent body in both parent and task):
  // budget every substituted copy so the final prompt stays within the limit and the design brief is never cut off.
  const parentSlots = parent ? templatePlaceholderCount(parentTemplate, "body") + templatePlaceholderCount(taskTemplate, "parent.body") : 0;
  const bodySlots = templatePlaceholderCount(taskTemplate, "body") + (designTemplate ? templatePlaceholderCount(designTemplate, "body") : 0);
  let remaining = available;
  let parentBody = "";
  if (parent && parentSlots > 0) {
    const parentRoom = Math.floor(available / 3 / parentSlots);
    parentBody = clip(parent.body, parentRoom);
    remaining -= parentBody.length * parentSlots;
  }
  const body = bodySlots > 0 ? clip(note.body, Math.floor(remaining / bodySlots)) : "";
  const parentContext = parent ? renderTemplate(parentTemplate, { title: parent.title, body: parentBody }) : "";
  let taskPrompt = renderTemplate(taskTemplate, { ...taskVars, body, "parent.body": parentBody });
  if (syncNote && !templatePlaceholders(taskTemplate).includes("syncNote")) taskPrompt = `${syncNote}${taskPrompt}`;
  const designDocText = designTemplate ? renderStageDesignDoc(config, stage, { ...designVars, body }) : "";
  const designDoc = designDocText ? `\n\n${designDocText}` : "";
  const prompt = `${parentContext}${taskPrompt}${skillText}${designDoc}`;
  return {
    launchId: input.launchId,
    sourceProjectId: input.sourceProjectId,
    itemId: input.itemId,
    projectId: project.id,
    title: note.title,
    prompt: prompt.slice(0, PROMPT_LIMIT),
    isolation: config.space.mode === "per-task" ? (project.kind === "git" ? "worktree" : "local") : config.space.isolation,
    profileId: preset.id,
    provider: provider.id,
    model: model.id,
    modeId: modeId || null,
    thinkingOptionId: thinkingOptionId || null,
    ...(stage.labels ? { labels: stage.labels } : {}),
    defId: workflowId,
    workflowStage: stage.id,
    workflowVersion: config.version,
    ...(names.poolId !== undefined ? { poolId: names.poolId } : {}),
    ...(names.pool !== undefined ? { poolName: names.pool } : {}),
  };
}

function stageRoleLabel(stage: { role?: string; agent?: string; id: string }, config: WorkflowConfig): string {
  if (stage.role) return config.roles[stage.role] ?? `role:${stage.role}`;
  if (stage.agent?.startsWith("role:")) return config.roles[stage.agent.slice(5)] ?? stage.agent;
  return stage.agent ?? stage.id;
}

/**
 * A prompt or idea starts as a normal session, not a workflow stage: its own text is the task. The first ready
 * configured Agent is used; the note's repository already decided the workspace.
 */
export function noteLaunchInput(input: OrchestrateInput, note: BoardItem, options: LaunchOptions): LaunchInput {
  const project = options.project;
  if (!project) throw new Error(t("serverLaunch.projectMissing"));
  const agents = options.agents;
  const explicit = input.profileId ? agents.find(agent => agent.id === input.profileId) : undefined;
  const preset = (explicit && options.providers.some(provider => provider.id === explicit.provider && provider.status === "ready" && provider.models.length > 0) ? explicit
    : agents.find(agent => options.providers.some(provider => provider.id === agent.provider && provider.status === "ready" && provider.models.length > 0))) ?? null;
  const provider = preset
    ? options.providers.find(value => value.id === preset.provider && value.status === "ready" && value.models.length > 0)
    : options.providers.find(value => value.status === "ready" && value.models.length > 0);
  if (!provider) throw new Error(t("serverLaunch.ompUnavailable"));
  const model = provider.models.find(value => value.id === preset?.model) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
  const modeId = preset?.modeId ?? provider.defaultModeId;
  const thinkingOptionId = model.thinkingOptions.some(value => value.id === preset?.thinkingOptionId) ? preset!.thinkingOptionId : model.defaultThinkingOptionId;
  return {
    launchId: input.launchId,
    sourceProjectId: input.sourceProjectId,
    itemId: input.itemId,
    projectId: project.id,
    title: note.title,
    prompt: (note.body.trim() || note.title).slice(0, PROMPT_LIMIT),
    isolation: project.kind === "git" ? "worktree" : "local",
    profileId: preset?.id ?? null,
    provider: provider.id,
    model: model.id,
    modeId: modeId || null,
    thinkingOptionId: thinkingOptionId || null,
  };
}
