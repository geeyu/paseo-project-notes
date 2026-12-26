import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem } from "../shared/board";
import { NO_REPO_ID, type LaunchInput, type LaunchOptions, type OrchestrateInput } from "../shared/launch";
import { designBriefBlock } from "../shared/canvas/prompts";
import { clipPrompt, designDocTemplate, PROMPT_LIMIT, promptWithDesignDoc, renderStageDesignDoc, renderTemplate, resolveStage, resolveStageProfileId, templatePlaceholderCount, templatePlaceholders, WorkflowError, type WorkflowConfig } from "../shared/workflows";
import { t } from "../shared/text";
import { DEFAULT_WORKFLOW_CONFIG, formatSkillGuidance, resolveSkills } from "./workflows";
import { PLUGIN_ID } from "./store";

type Paseo = PluginHandlerContext["paseo"];

/** Where the note CLI sits for the agent that updates the note; null when the daemon does not report the plugin path. */
export async function notesCliPath(paseo: Paseo): Promise<string | null> {
  try {
    const { config } = await paseo.config.get();
    const plugin = config.plugins?.[PLUGIN_ID];
    return plugin?.source === "directory" ? path.join(plugin.path, "bin", "notes.mjs") : null;
  } catch { return null; }
}

/** First candidate that is a real Paseo project: explicit choice, note, pool order, board id, then first project. */
export function chooseRepoId(candidates: readonly (string | null | undefined)[], valid: ReadonlySet<string>): string | null {
  for (const candidate of candidates) if (candidate && valid.has(candidate)) return candidate;
  return null;
}

/** The documented default repository order: explicit → note → pool order → fallback → first project.
 *  An explicit `NO_REPO_ID` (`"__none__"`) wins immediately so projectless launches are never hijacked by a fallback repo. */
export function resolveNoteRepoId(args: {
  explicit?: string | null;
  noteRepoId?: string | null;
  poolRepoIds?: readonly string[];
  boardProjectId?: string | null;
  firstProjectId?: string | null;
}, valid: ReadonlySet<string>): string | null {
  if (args.explicit === NO_REPO_ID) return NO_REPO_ID;
  if (!args.explicit && args.noteRepoId === NO_REPO_ID) return NO_REPO_ID;
  return chooseRepoId([args.explicit, args.noteRepoId, ...(args.poolRepoIds ?? []), args.boardProjectId, args.firstProjectId], valid);
}

export interface OrchestrationNames {
  pool?: string | null;
  poolId?: string | null;
  /** Authoritative server-synthesized labels merged over `stage.labels` (cannot be overridden by stage labels). */
  extraLabels?: Readonly<Record<string, string>>;
  /** Preferred ready provider id when caller did not pass an explicit `profileId` (e.g. `"antigravity"`). */
  preferredProvider?: string;
}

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
  const projectless = !project && (input.repoId === NO_REPO_ID || options.projects.length === 0);
  if (!project && !projectless) throw new Error(t("serverLaunch.projectMissing"));
  const workflowId = input.workflow ?? config.workflows.default;
  const { stage } = resolveStage(config, workflowId, input.stage);
  const isReadyProvider = (providerId: string) =>
    options.providers.some(provider => provider.id === providerId && provider.status === "ready" && provider.models.length > 0);
  let preset = input.profileId ? options.agents.find(value => value.id === input.profileId) : undefined;
  const preferredReadyProvider = !preset && names.preferredProvider
    ? options.providers.find(value => value.id === names.preferredProvider && value.status === "ready" && value.models.length > 0)
    : undefined;
  if (!preset && preferredReadyProvider) {
    preset = options.agents.find(agent => agent.provider === preferredReadyProvider.id);
  }
  if (!preset && !preferredReadyProvider) {
    // Preference order puts ready Agents first, so an auto/empty/legacy role falls back to the first ready profile.
    const readyIds = new Set(options.agents
      .filter(agent => isReadyProvider(agent.provider))
      .map(agent => agent.id));
    const ordered = [...readyIds, ...options.agents.filter(agent => !readyIds.has(agent.id)).map(agent => agent.id)];
    const resolved = resolveStageProfileId(stage, config.roles, ordered);
    preset = resolved ? options.agents.find(value => value.id === resolved) : undefined;
  }
  const provider = preset
    ? options.providers.find(value => value.id === preset!.provider && value.status === "ready" && value.models.length > 0)
    : preferredReadyProvider
      ?? options.providers.find(value => value.status === "ready" && value.models.length > 0);
  if (!provider) throw new Error(preset ? `${t("serverLaunch.providerUnavailable")} (${preset.provider})` : t("serverLaunch.providerUnavailable"));
  const model = provider.models.find(value => value.id === preset?.model) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
  const modeId = preset?.modeId ?? provider.defaultModeId;
  const thinkingOptionId = model.thinkingOptions.some(value => value.id === preset?.thinkingOptionId) ? preset!.thinkingOptionId : model.defaultThinkingOptionId;

  const skillNames = stage.skills ?? config.skills.default;
  const skillText = formatSkillGuidance(resolveSkills(skillNames, config), config.skills.mode);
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
  const prependsSyncNote = Boolean(syncNote) && !templatePlaceholders(taskTemplate).includes("syncNote");
  const fixed = parentScaffold.length + taskScaffold.length + skillText.length + designScaffold.length + (prependsSyncNote ? syncNote.length : 0) + 20;
  const available = Math.max(0, PROMPT_LIMIT - fixed);
  // The same note body may appear in the task and the design brief (and the parent body in both parent and task):
  // budget every substituted copy so the final prompt stays within the limit and the design brief is never cut off.
  const parentSlots = parent ? templatePlaceholderCount(parentTemplate, "body") + templatePlaceholderCount(taskTemplate, "parent.body") : 0;
  const bodySlots = templatePlaceholderCount(taskTemplate, "body") + (designTemplate ? templatePlaceholderCount(designTemplate, "body") : 0);
  let remaining = available;
  let parentBody = "";
  if (parent && parentSlots > 0) {
    const parentRoom = Math.floor(available / 3 / parentSlots);
    parentBody = clipPrompt(parent.body, parentRoom);
    remaining -= parentBody.length * parentSlots;
  }
  const body = bodySlots > 0 ? clipPrompt(note.body, Math.floor(remaining / bodySlots)) : "";
  const parentContext = parent ? renderTemplate(parentTemplate, { title: parent.title, body: parentBody }) : "";
  let taskPrompt = renderTemplate(taskTemplate, { ...taskVars, body, "parent.body": parentBody });
  if (prependsSyncNote) taskPrompt = `${syncNote}${taskPrompt}`;
  const designDocText = designTemplate ? renderStageDesignDoc(config, stage, { ...designVars, body }) : "";
  const designDoc = designDocText ? `\n\n${designDocText}` : "";
  const fullPrompt = `${parentContext}${taskPrompt}${skillText}${designDoc}`;
  const basePrompt = designDoc ? promptWithDesignDoc(fullPrompt, designDoc, PROMPT_LIMIT) : clipPrompt(fullPrompt, PROMPT_LIMIT);
  const briefBlock = designBriefBlock(input.brief ?? "");
  const prompt = briefBlock ? `${clipPrompt(basePrompt, Math.max(0, PROMPT_LIMIT - briefBlock.length))}${briefBlock}` : basePrompt;
  const mergedLabels = (stage.labels || (names.extraLabels && Object.keys(names.extraLabels).length > 0))
    ? { ...(stage.labels ?? {}), ...(names.extraLabels ?? {}) }
    : undefined;
  return {
    launchId: input.launchId,
    sourceProjectId: input.sourceProjectId,
    itemId: input.itemId,
    projectId: project ? project.id : null,
    title: note.title,
    prompt,
    isolation: project
      ? (config.space.mode === "per-task" ? (project.kind === "git" ? "worktree" : "local") : config.space.isolation)
      : "managed",
    profileId: preset?.id ?? null,
    provider: provider.id,
    model: model.id,
    modeId: modeId || null,
    thinkingOptionId: thinkingOptionId || null,
    ...(mergedLabels ? { labels: mergedLabels } : {}),
    defId: workflowId,
    workflowStage: stage.id,
    workflowVersion: config.version,
    ...(names.poolId !== undefined ? { poolId: names.poolId } : {}),
    ...(names.pool !== undefined ? { poolName: names.pool } : {}),
  };
}

/**
 * A prompt or idea starts as a normal session, not a workflow stage: its own text is the task. The first ready
 * configured Agent is used; the note's repository already decided the workspace.
 */
export function noteLaunchInput(
  input: OrchestrateInput,
  note: BoardItem,
  options: LaunchOptions,
  extra: Pick<OrchestrationNames, "extraLabels" | "preferredProvider"> = {},
): LaunchInput {
  const project = options.project;
  const projectless = !project && (input.repoId === NO_REPO_ID || options.projects.length === 0);
  if (!project && !projectless) throw new Error(t("serverLaunch.projectMissing"));
  const agents = options.agents;
  const isReadyProvider = (providerId: string) =>
    options.providers.some(provider => provider.id === providerId && provider.status === "ready" && provider.models.length > 0);
  const explicit = input.profileId ? agents.find(agent => agent.id === input.profileId) : undefined;
  const preferredReadyProvider = !explicit && extra.preferredProvider
    ? options.providers.find(value => value.id === extra.preferredProvider && value.status === "ready" && value.models.length > 0)
    : undefined;
  const preferred = preferredReadyProvider
    ? agents.find(agent => agent.provider === preferredReadyProvider.id)
    : undefined;
  const preset = (explicit && isReadyProvider(explicit.provider)
    ? explicit
    : preferredReadyProvider
      ? preferred
      : agents.find(agent => isReadyProvider(agent.provider))) ?? null;
  const provider = preset
    ? options.providers.find(value => value.id === preset.provider && value.status === "ready" && value.models.length > 0)
    : preferredReadyProvider
      ?? options.providers.find(value => value.status === "ready" && value.models.length > 0);
  if (!provider) throw new Error(t("serverLaunch.ompUnavailable"));
  const model = provider.models.find(value => value.id === preset?.model) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
  const modeId = preset?.modeId ?? provider.defaultModeId;
  const thinkingOptionId = model.thinkingOptions.some(value => value.id === preset?.thinkingOptionId) ? preset!.thinkingOptionId : model.defaultThinkingOptionId;
  const extraLabels = extra.extraLabels && Object.keys(extra.extraLabels).length > 0 ? { ...extra.extraLabels } : undefined;
  return {
    launchId: input.launchId,
    sourceProjectId: input.sourceProjectId,
    itemId: input.itemId,
    projectId: project ? project.id : null,
    title: note.title,
    prompt: (note.body.trim() || note.title).slice(0, PROMPT_LIMIT),
    isolation: project ? (project.kind === "git" ? "worktree" : "local") : "managed",
    profileId: preset?.id ?? null,
    provider: provider.id,
    model: model.id,
    modeId: modeId || null,
    thinkingOptionId: thinkingOptionId || null,
    ...(extraLabels ? { labels: extraLabels } : {}),
  };
}
