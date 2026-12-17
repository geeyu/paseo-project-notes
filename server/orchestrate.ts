import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem } from "../shared/board";
import type { LaunchInput, LaunchOptions, OrchestrateInput } from "../shared/launch";
import { t } from "../shared/text";

type Paseo = PluginHandlerContext["paseo"];

const PROMPT_LIMIT = 32_000;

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

/**
 * One omp session is the 中控: it delegates to omp's own subagents and reports on this mainline. The note stays the
 * source of progress; the CLI moves its status so the board follows without reading any session.
 */
export function orchestrationInput(input: OrchestrateInput, note: BoardItem, options: LaunchOptions, cli: string | null, parent: BoardItem | null = null): LaunchInput {
  const project = options.project;
  if (!project) throw new Error(t("serverLaunch.projectMissing"));
  // A hand-picked Agent 配置 wins over the built-in default; otherwise the preset named 实现, else any omp profile.
  const explicit = input.profileId ? options.agents.find(value => value.id === input.profileId) : undefined;
  const preset = explicit ?? options.agents.find(value => value.id === "implementation" && value.provider === "omp") ?? options.agents.find(value => value.provider === "omp");
  if (!preset) throw new Error(t("serverLaunch.ompUnavailable"));
  const provider = options.providers.find(value => value.id === preset.provider && value.status === "ready" && value.models.length > 0);
  if (!provider) throw new Error(t(explicit ? "serverLaunch.providerUnavailable" : "serverLaunch.ompUnavailable"));
  const model = provider.models.find(value => value.id === preset.model) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
  const modeId = preset.modeId ?? provider.defaultModeId;
  const thinkingOptionId = model.thinkingOptions.some(value => value.id === preset.thinkingOptionId) ? preset.thinkingOptionId : model.defaultThinkingOptionId;
  const instructions = t("serverLaunch.orchestrationPrompt", { sync: cli ? t("serverLaunch.orchestrationSync", { cli, itemId: note.id }) : "" });
  // A subtask's prompt leads with its parent; the parent body takes at most a third of the body budget so the total stays under the limit.
  const contextRoom = parent ? Math.max(0, Math.floor((PROMPT_LIMIT - instructions.length - note.title.length - 64) / 3)) : 0;
  const parentBody = !parent || contextRoom <= 0 ? "" : parent.body.length <= contextRoom ? parent.body : parent.body.slice(0, contextRoom - 1) + "…";
  const context = parent ? t("serverLaunch.parentContext", { title: parent.title, body: parentBody }) : "";
  const room = Math.max(1, PROMPT_LIMIT - instructions.length - context.length - note.title.length - 32);
  const body = note.body.length <= room ? note.body : note.body.slice(0, room - 1) + "…";
  return {
    launchId: input.launchId,
    sourceProjectId: input.sourceProjectId,
    itemId: input.itemId,
    projectId: project.id,
    title: note.title,
    prompt: `${context}${instructions}\n\n${t("serverLaunch.orchestrationTask", { id: note.id.slice(0, 8), title: note.title, body })}`,
    isolation: project.kind === "git" ? "worktree" : "local",
    profileId: preset.id,
    provider: provider.id,
    model: model.id,
    modeId: modeId || null,
    thinkingOptionId: thinkingOptionId || null,
  };
}
/**
 * A prompt or idea starts as a normal session, not a 中控: its own text is the task. The first ready configured Agent
 * is used; the note's repository already decided the workspace.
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
