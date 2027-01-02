import type { Command } from "commander";
import { uiTokenThemeSchema } from "../../shared/admin-contract";
import { designArchetypeSchema, designLifecycleStateSchema } from "../../shared/canvas/design";
import { parseDesignRef } from "../../shared/links";
import { designTemplateCategorySchema } from "../../shared/report-schema";
import { t } from "../../shared/text";
import { deleteDesignTemplate, listDesignTemplates, saveDesignAsTemplate } from "../canvas/template-registry";
import {
  CliError,
  formatDesignRows,
  formatJson,
  formatShareRows,
  nullableOption,
  splitCsv,
  THEME_LIST,
  type AdminCommandContext,
  type CliSubcommandSpec,
  type CommandAttachFn,
  type ParsedArgs,
} from "./formatters";

export const DESIGN_COMMAND_SPECS: readonly CliSubcommandSpec[] = [
  {
    name: "design",
    defaultSubcommand: "ls",
    subcommands: [
      {
        name: "ls",
        aliases: ["list"],
        values: ["pool", "project", "lifecycle", "archetype", "task", "workspace", "query", "limit"],
        flags: ["unlinked", "all", "include-archived"],
      },
      { name: "show", values: ["design", "slug", "workspace"] },
      {
        name: "create",
        values: ["slug", "title", "template", "archetype", "theme", "body", "body-file", "pool", "project", "task", "workspace"],
        flags: ["no-bind-space"],
      },
      {
        name: "templates",
        values: ["id", "template", "design", "name", "title", "slug", "description", "category", "tags", "pool", "project", "task", "workspace"],
        flags: ["no-bind-space"],
      },
      { name: "check", values: ["design", "slug", "workspace"] },
      { name: "submit-review", values: ["design", "slug", "reason", "commit", "branch", "task", "summary", "workspace"], flags: ["force"] },
      { name: "start-revision", values: ["design", "slug", "reason", "commit", "branch", "task", "summary", "workspace"], flags: ["force"] },
      { name: "implementing", values: ["design", "slug", "reason", "commit", "branch", "task", "summary", "workspace"], flags: ["force"] },
      { name: "delivered", values: ["design", "slug", "reason", "commit", "branch", "task", "summary", "workspace"], flags: ["force"] },
      { name: "archive", values: ["design", "slug", "reason", "commit", "branch", "task", "summary", "workspace"], flags: ["force"] },
      { name: "unarchive", values: ["design", "slug", "reason", "commit", "branch", "task", "summary", "workspace"], flags: ["force"] },
      { name: "rename", values: ["design", "title", "workspace"] },
      { name: "share", values: ["design", "slug", "id", "title", "host", "port", "workspace"], flags: ["local"] },
      { name: "help" },
    ],
  },
];

export const DESIGN_SUBCOMMAND_HELP: Record<string, string> = {
  design: `Usage: notes design <ls|show|create|check|templates|submit-review|start-revision|implementing|delivered|archive|unarchive|rename|share> [options]
  ls [--project <poolId>] [--lifecycle drafting|in_review|approved] [--archetype diagram|spec|ui] [--task <id>] [--workspace <id>] [--unlinked] [--all|--include-archived] [--query <text>] [--json]
  show <designId|slug> [--json]
  create --slug <slug> --title <title> [--archetype diagram|spec|ui] [--template <id>] [--theme ${THEME_LIST}] [--project <poolId>] [--task id1,id2] [--no-bind-space] [--json]
  templates <list|save|delete|scaffold> [options] [--json]
  check <designId|slug> [--json]
  submit-review|start-revision|implementing|delivered|archive|unarchive <designId|slug> [--reason <text>] [--commit <sha>] [--branch <name>] [--task <id>] [--summary <text>] [--force] [--json]
  rename <designId|slug> --title <title> [--json]
  share <designId|slug> [--title <t>] [--local] [--host <ip>] [--port <p>] [--json]
  share list [--json]
  share stop <exportId> [--json]`,
};

/** Registers all design CLI subcommands onto a root Commander `Command`. */
export function registerDesignCommands(
  program: Command,
  attach: CommandAttachFn,
  onAction: (args: ParsedArgs) => Promise<void> | void,
): void {
  for (const spec of DESIGN_COMMAND_SPECS) {
    attach(program, spec, onAction);
  }
}

export async function runDesignCommand(args: ParsedArgs, commandCtx: AdminCommandContext): Promise<number> {
  const { service, ctx, deps, emit, readBody } = commandCtx;
  const action = args.positionals[0] ?? "ls";

  if (action === "ls" || action === "list") {
    const data = await service.query({
      entity: "designs",
      projectId: args.values.get("pool") ?? args.values.get("project"),
      lifecycleState: args.values.has("lifecycle") ? designLifecycleStateSchema.parse(args.values.get("lifecycle")) : undefined,
      archetype: args.values.has("archetype") ? designArchetypeSchema.parse(args.values.get("archetype")) : undefined,
      taskId: args.values.get("task"),
      workspaceId: args.values.get("workspace"),
      unlinkedOnly: args.flags.has("unlinked"),
      includeArchived: args.flags.has("all") || args.flags.has("include-archived"),
      query: args.values.get("query"),
      limit: args.values.has("limit") ? Number(args.values.get("limit")) : 50,
    });
    emit(formatDesignRows(data.items as Array<{ designId: string; archetype: string; lifecycleState: string; title: string }>), data);
    return 0;
  }

  if (action === "show") {
    const id = args.positionals[1] ?? args.values.get("design") ?? args.values.get("slug");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "design show", arg: "<designId|slug>" }));
    const data = await service.get({ entity: "design", id }, ctx);
    emit(formatJson(data), data);
    return 0;
  }

  if (action === "create") {
    const slug = args.values.get("slug") ?? args.positionals[1];
    const title = args.values.get("title") ?? slug;
    if (!slug || !title) throw new CliError(t("cli.adminRequires", { command: "design create", arg: "--slug <slug> --title <title>" }));
    const templateId = args.values.get("template");
    const archetype = args.values.has("archetype") ? designArchetypeSchema.parse(args.values.get("archetype")) : (templateId ? undefined : "diagram");
    const theme = args.values.has("theme") ? uiTokenThemeSchema.parse(args.values.get("theme")) : undefined;
    const hasProjectFlag = args.values.has("pool") || args.values.has("project");
    const projectId = hasProjectFlag
      ? nullableOption(args.values.get("pool") ?? args.values.get("project"))
      : undefined;
    const taskIds = args.values.has("task") ? splitCsv(args.values.get("task")) : undefined;
    const data = await service.createDesign({
      slug,
      title,
      ...(templateId ? { templateId } : {}),
      ...(archetype ? { archetype } : {}),
      ...(theme ? { theme } : {}),
      description: await readBody(args, deps),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(taskIds !== undefined ? { taskIds } : {}),
      bindCurrentSpace: !args.flags.has("no-bind-space"),
      ...(!templateId ? { artboards: [{ id: "main", title, width: 1440, layout: archetype === "diagram" ? "diagram" : "flow" }] } : {}),
    }, ctx);
    emit(`Created design ${data.designId} at ${data.directory}`, data);
    return 0;
  }

  if (action === "templates") {
    const sub = args.positionals[1] ?? "list";
    if (sub === "list" || sub === "ls") {
      const data = await listDesignTemplates({ env: deps.env });
      const lines = data.templates.map(tpl => `[${tpl.source}/${tpl.archetype}] ${tpl.id}\t${tpl.name} — ${tpl.description}`);
      emit(lines.join("\n"), data);
      return 0;
    }
    if (sub === "save") {
      const designRefArg = args.values.get("design") ?? args.positionals[2];
      const templateId = args.values.get("id") ?? args.values.get("template");
      const name = args.values.get("name") ?? args.values.get("title") ?? templateId;
      if (!designRefArg || !templateId || !name) {
        throw new CliError(t("cli.adminRequires", { command: "design templates save", arg: "<designId> --id <templateId> --name <name>" }));
      }
      const parsed = parseDesignRef(designRefArg.trim());
      if (!parsed) throw new CliError(`Invalid designId "${designRefArg}" (expected "<key>/<slug>")`);
      const category = args.values.has("category") ? designTemplateCategorySchema.parse(args.values.get("category")) : "custom";
      const tags = args.values.has("tags") ? splitCsv(args.values.get("tags")) : undefined;
      const template = await saveDesignAsTemplate({
        designKey: parsed.key,
        designSlug: parsed.slug,
        templateId,
        name,
        ...(args.values.has("description") ? { description: args.values.get("description") } : {}),
        category,
        ...(tags ? { tags } : {}),
        env: deps.env,
      });
      emit(`Saved design template "${template.id}" (${template.name})`, { template });
      return 0;
    }
    if (sub === "delete" || sub === "rm") {
      const templateId = args.positionals[2] ?? args.values.get("id") ?? args.values.get("template");
      if (!templateId) throw new CliError(t("cli.adminRequires", { command: "design templates delete", arg: "<templateId>" }));
      const deleted = await deleteDesignTemplate({ templateId, env: deps.env });
      emit(deleted ? `Deleted template ${templateId}` : `Template ${templateId} not found`, { ok: true, deleted });
      return 0;
    }
    if (sub === "scaffold") {
      const templateId = args.values.get("template") ?? args.values.get("id") ?? args.positionals[2];
      const slug = args.values.get("slug");
      const title = args.values.get("title") ?? slug;
      if (!templateId || !slug || !title) {
        throw new CliError(t("cli.adminRequires", { command: "design templates scaffold", arg: "--template <id> --slug <slug> --title <title>" }));
      }
      const hasProjectFlag = args.values.has("pool") || args.values.has("project");
      const projectId = hasProjectFlag ? nullableOption(args.values.get("pool") ?? args.values.get("project")) : undefined;
      const taskIds = args.values.has("task") ? splitCsv(args.values.get("task")) : undefined;
      const data = await service.createDesign({
        slug,
        title,
        templateId,
        ...(args.values.has("description") ? { description: args.values.get("description") } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(taskIds !== undefined ? { taskIds } : {}),
        bindCurrentSpace: !args.flags.has("no-bind-space"),
      }, ctx);
      emit(`Scaffolded design ${data.designId} from template "${templateId}"`, data);
      return 0;
    }
    throw new CliError(t("cli.adminUnknownAction", { command: "design templates", action: sub }));
  }

  if (action === "check") {
    const id = args.positionals[1] ?? args.values.get("design") ?? args.values.get("slug");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "design check", arg: "<designId|slug>" }));
    const data = await service.checkDesign({ designId: id }, ctx);
    emit(`${data.designId}: ${data.errors} error(s), ${data.warnings} warning(s)`, data);
    return data.errors > 0 ? 1 : 0;
  }

  if (["submit-review", "start-revision", "implementing", "delivered", "archive", "unarchive"].includes(action)) {
    const id = args.positionals[1] ?? args.values.get("design") ?? args.values.get("slug");
    if (!id) throw new CliError(t("cli.adminRequires", { command: `design ${action}`, arg: "<designId|slug>" }));
    const mapped = action === "implementing"
      ? "start_implementing"
      : action === "delivered"
        ? "mark_delivered"
        : action.replace("-", "_") as "submit_review" | "start_revision" | "archive" | "unarchive";
    const data = await service.transitionDesign({
      designId: id,
      action: mapped,
      reason: args.values.get("reason"),
      commit: args.values.get("commit"),
      branch: args.values.get("branch"),
      taskId: args.values.get("task"),
      summary: args.values.get("summary"),
      ...(args.flags.has("force") ? { force: true } : {}),
    }, ctx);
    emit(`Design ${id} -> ${action}`, data);
    return 0;
  }

  if (action === "rename") {
    const id = args.positionals[1] ?? args.values.get("design");
    const title = args.values.get("title") ?? args.positionals[2];
    if (!id || !title) throw new CliError(t("cli.adminRequires", { command: "design rename", arg: "<designId> --title <title>" }));
    const data = await service.mutateDesign({ op: "rename", designId: id, title }, ctx);
    emit(`Renamed ${id} -> ${title}`, data);
    return 0;
  }

  if (action === "share") {
    const sub = args.positionals[1];
    if (!args.values.has("design") && (sub === "list" || sub === "ls")) {
      const data = await service.shareDesign({ action: "list" }, ctx) as {
        exports: Array<{ id: string; status: string; scope: string; title: string; url?: string }>;
      };
      emit(formatShareRows(data.exports), data);
      return 0;
    }
    if (!args.values.has("design") && sub === "stop") {
      const exportId = args.positionals[2] ?? args.values.get("id");
      if (!exportId) throw new CliError(t("cli.adminRequires", { command: "design share stop", arg: "<exportId>" }));
      const data = await service.shareDesign({ action: "stop", exportId }, ctx);
      emit(t("cli.adminStoppedShare", { id: exportId }), data);
      return 0;
    }
    const id = sub ?? args.values.get("design") ?? args.values.get("slug");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "design share", arg: "<designId|slug> | list | stop <exportId>" }));
    const rawPort = args.values.get("port");
    const port = rawPort !== undefined ? Number(rawPort) : undefined;
    if (rawPort !== undefined && (!Number.isInteger(port) || port! < 1 || port! > 65535)) {
      throw new CliError(t("serverReport.invalidPort", { port: rawPort }));
    }
    const data = await service.shareDesign({
      action: "publish",
      designId: id,
      ...(args.values.has("title") ? { title: args.values.get("title") } : {}),
      ...(args.flags.has("local") ? { local: true } : {}),
      ...(args.values.has("host") ? { host: args.values.get("host") } : {}),
      ...(port !== undefined ? { port } : {}),
    }, ctx);
    emit(`${(data as { title?: string }).title ?? id}\n${(data as { url?: string }).url ?? ""}`, data);
    return 0;
  }

  throw new CliError(t("cli.adminUnknownAction", { command: "design", action }));
}
