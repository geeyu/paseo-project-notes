import path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem } from "../shared/board";
import type { LaunchInput, LaunchOptions, OrchestrateInput } from "../shared/launch";
import { t } from "../shared/text";

type Paseo = PluginHandlerContext["paseo"];

/** The model the 中控 skill standardises on; the provider default is the fallback. */
const OMP_MODEL = "xwv5/deepseek-v4.1-flash";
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
export function orchestrationInput(input: OrchestrateInput, note: BoardItem, options: LaunchOptions, cli: string | null): LaunchInput {
  const project = options.project;
  if (!project) throw new Error(t("serverLaunch.projectMissing"));
  const provider = options.providers.find(value => value.id === "omp" && value.status === "ready" && value.models.length > 0);
  if (!provider) throw new Error(t("serverLaunch.ompUnavailable"));
  const model = provider.models.find(value => value.id === OMP_MODEL) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
  const modeId = provider.modes.some(value => value.id === "full") ? "full" : provider.defaultModeId;
  const thinkingOptionId = model.thinkingOptions.some(value => value.id === "max") ? "max" : model.defaultThinkingOptionId;
  const instructions = t("serverLaunch.orchestrationPrompt", { sync: cli ? t("serverLaunch.orchestrationSync", { cli, itemId: note.id }) : "" });
  const room = Math.max(1, PROMPT_LIMIT - instructions.length - note.title.length - 32);
  const body = note.body.length <= room ? note.body : note.body.slice(0, room - 1) + "…";
  return {
    launchId: input.launchId,
    sourceProjectId: input.sourceProjectId,
    itemId: input.itemId,
    projectId: project.id,
    title: note.title,
    prompt: `${instructions}\n\n${t("serverLaunch.orchestrationTask", { id: note.id.slice(0, 8), title: note.title, body })}`,
    isolation: project.kind === "git" ? "worktree" : "local",
    provider: provider.id,
    model: model.id,
    modeId: modeId || null,
    thinkingOptionId: thinkingOptionId || null,
  };
}
