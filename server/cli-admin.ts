import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { t } from "../shared/text";
import { AdminService } from "./admin-service";
import {
  DESIGN_COMMAND_SPECS,
  DESIGN_SUBCOMMAND_HELP,
  registerDesignCommands,
  runDesignCommand,
} from "./cli-admin/design-commands";
import {
  ADMIN_COMMANDS,
  ADMIN_FLAG_OPTIONS,
  ADMIN_VALUE_OPTIONS,
  CliError,
  loadLivePaseoWorkspaces,
  readLaunchTaskIdsForWorkspace,
  THEME_LIST,
  type AdminCliHelpers,
  type CliDeps,
  type CliOptionSpec,
  type CliSubcommandSpec,
  type CommandAttachFn,
  type ParsedArgs,
} from "./cli-admin/formatters";
import {
  PM_COMMAND_SPECS,
  PM_SUBCOMMAND_HELP,
  registerPmCommands,
  runEarlyPmCommand,
  runPmCommand,
} from "./cli-admin/pm-commands";
import { runMcpStdio } from "./mcp-stdio";
import { StateReconciler } from "./reconciler";

export { ADMIN_COMMANDS, ADMIN_FLAG_OPTIONS, ADMIN_VALUE_OPTIONS };
export type { CliOptionSpec, CliSubcommandSpec };

export const ADMIN_COMMAND_SPECS: readonly CliSubcommandSpec[] = [
  ...PM_COMMAND_SPECS,
  ...DESIGN_COMMAND_SPECS,
];

/** Registers every admin command and its scoped subcommand options onto a root Commander `Command`. */
export function registerAdminCommands(
  program: Command,
  attach: CommandAttachFn,
  onAdminAction: (args: ParsedArgs) => Promise<void> | void,
): void {
  registerPmCommands(program, attach, onAdminAction);
  registerDesignCommands(program, attach, onAdminAction);
}

const SUBCOMMAND_HELP: Record<string, string> = {
  ...PM_SUBCOMMAND_HELP,
  ...DESIGN_SUBCOMMAND_HELP,
};

export function adminUsage(): string {
  return t("cli.adminUsage", { themes: THEME_LIST });
}

export function adminSubcommandUsage(command: string): string {
  return SUBCOMMAND_HELP[command] ?? adminUsage();
}

export async function runAdminCli(
  args: ParsedArgs,
  deps: CliDeps,
  helpers: AdminCliHelpers,
): Promise<number> {
  const { emit, readBody } = helpers;

  if (args.flags.has("help") || args.positionals[0] === "help") {
    deps.stdout(`${adminSubcommandUsage(args.command)}\n`);
    return 0;
  }

  // Keep `import.meta.url` resolution at `server/cli-admin.ts` (depth 1, matching bundled `bin/notes.mjs`).
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const earlyExit = await runEarlyPmCommand(args, deps, emit, pluginRoot, adminUsage);
  if (earlyExit !== null) return earlyExit;

  let cliReconciler: StateReconciler | null = null;
  const launchTaskIdsForWorkspace = (wsId: string) => readLaunchTaskIdsForWorkspace(deps.env, wsId);
  const service = new AdminService({
    env: deps.env,
    boards: deps.store,
    launches: { taskIdsForWorkspace: launchTaskIdsForWorkspace },
    onTaskDone: async itemId => {
      cliReconciler ??= new StateReconciler({
        boards: service.boards,
        taxonomy: service.taxonomy,
        links: service.links,
        launchTaskIdsForWorkspace,
        env: deps.env,
      });
      await cliReconciler.onTaskCompleted(itemId).catch(() => undefined);
    },
    loadRepos: () => deps.loadProjects().catch(() => []),
    loadWorkspaces: async () => {
      const repos = await deps.loadProjects().catch(() => []);
      const live = await loadLivePaseoWorkspaces(deps.env, repos);
      if (live.length) return live;
      const legacy = await deps.loadWorkspaces?.().catch(() => []) ?? [];
      return legacy.flatMap(w => {
        const workspaceId = typeof w.workspaceId === "string" ? w.workspaceId.trim() : "";
        if (!workspaceId) return [];
        return [{
          workspaceId,
          projectId: w.projectId ?? null,
          name: null,
          cwd: w.cwd,
          status: "active",
        }];
      });
    },
  });
  const ctx = {
    workspaceId: args.values.get("workspace") ?? deps.env.PASEO_WORKSPACE_ID ?? null,
    agentId: deps.env.PASEO_AGENT_ID ?? null,
    cwd: deps.env.PASEO_AGENT_CWD ?? deps.cwd,
  };

  if (args.command === "mcp") {
    await runMcpStdio(service, { ctx });
    return 0;
  }

  const commandCtx = { service, ctx, deps, emit, readBody, launchTaskIdsForWorkspace };
  if (args.command === "design") {
    return runDesignCommand(args, commandCtx);
  }

  const pmExit = await runPmCommand(args, commandCtx);
  if (pmExit !== null) return pmExit;

  throw new CliError(t("cli.adminUnknownCommand", { command: args.command }));
}
