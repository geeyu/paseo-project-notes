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

/**
 * One omp session is the 中控: it delegates to omp's own subagents and reports on this mainline. The note stays the
 * source of progress; the CLI moves its status so the board follows without reading any session.
 */
export function orchestrationInput(input: OrchestrateInput, note: BoardItem, options: LaunchOptions, cli: string | null, parent: BoardItem | null = null): LaunchInput {
  const project = options.project;
  if (!project) throw new Error(t("serverLaunch.projectMissing"));
  // The Paseo Agent 配置 named 实现, else any omp profile: the user picked these agents in Paseo, not here.
  const preset = options.agents.find(value => value.id === "implementation" && value.provider === "omp") ?? options.agents.find(value => value.provider === "omp");
  if (!preset) throw new Error(t("serverLaunch.ompUnavailable"));
  const provider = options.providers.find(value => value.id === preset.provider && value.status === "ready" && value.models.length > 0);
  if (!provider) throw new Error(t("serverLaunch.ompUnavailable"));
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
