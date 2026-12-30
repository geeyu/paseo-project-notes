import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Command } from "commander";
import { z } from "zod";
import { UI_TOKEN_THEMES } from "../../shared/admin-contract";
import { designArchetypeSchema } from "../../shared/canvas/design";
import { LINK_RELATION_ENDPOINTS, linkEntityTypeSchema, linkRelationSchema, linkRoleSchema, type LinkEdge } from "../../shared/links";
import { statusSchema, workTypeSchema } from "../../shared/schema";
import { poolColorSchema } from "../../shared/taxonomy-schema";
import { t } from "../../shared/text";
import { getAdminSchemaManifest } from "../admin-service";
import { StateReconciler } from "../reconciler";
import { runLegacyTaskCleanup } from "../store/legacy-cleanup";
import {
  CliError,
  formatIdeaRows,
  formatJson,
  formatLinkRows,
  formatProjectRows,
  formatPromptRows,
  formatReconcileReport,
  formatSetupReport,
  formatSpaceRows,
  formatTaskRows,
  nullableOption,
  parseVars,
  splitCsv,
  type AdminCliHelpers,
  type AdminCommandContext,
  type CliDeps,
  type CliSubcommandSpec,
  type CommandAttachFn,
  type ParsedArgs,
} from "./formatters";

export const PM_COMMAND_SPECS: readonly CliSubcommandSpec[] = [
  {
    name: "setup",
    flags: ["install-skill"],
  },
  {
    name: "overview",
    values: ["scope", "workspace"],
  },
  {
    name: "migrate",
    flags: ["dry-run", "apply"],
  },
  {
    name: "cleanup",
    flags: ["dry-run", "apply", "no-backup"],
  },
  {
    name: "reconcile",
    values: ["workspace"],
    flags: ["all", "dry-run", "apply"],
  },
  {
    name: "meta",
    subcommands: [
      { name: "schema" },
      { name: "help" },
    ],
  },
  {
    name: "mcp",
    values: ["workspace"],
  },
  {
    name: "project",
    defaultSubcommand: "ls",
    subcommands: [
      { name: "ls", aliases: ["list"], values: ["query", "workspace"] },
      { name: "show", values: ["id", "project", "pool", "workspace"] },
      { name: "create", values: ["name", "title", "color", "repos", "workspace"] },
      { name: "update", values: ["id", "name", "title", "color", "repos", "workspace"] },
      { name: "delete", values: ["id", "workspace"] },
      { name: "ensure-space", values: ["workspace", "pool", "project", "name", "title", "color", "repos", "confidence", "reason"] },
      { name: "help" },
    ],
  },
  {
    name: "task",
    defaultSubcommand: "ls",
    subcommands: [
      {
        name: "ls",
        aliases: ["list"],
        values: ["pool", "project", "status", "work-type", "workspace", "query", "limit"],
        flags: ["all", "include-done", "trash"],
      },
      { name: "show", values: ["id", "workspace"], flags: ["history"] },
      {
        name: "create",
        aliases: ["add"],
        values: [
          "title", "body", "body-file", "parent", "pool", "project", "repo",
          "status", "work-type", "priority", "due", "tags", "auto-summary",
          "link-design", "request-id", "workspace",
        ],
        flags: ["high", "pinned", "no-bind-space"],
      },
      {
        name: "update",
        values: [
          "id", "title", "body", "body-file", "parent", "pool", "project", "repo",
          "status", "work-type", "auto-summary", "due", "tags", "request-id", "workspace",
        ],
        flags: ["no-parent", "high", "normal", "pinned", "no-pinned", "no-due", "force"],
      },
      { name: "status", values: ["id", "status", "auto-summary", "request-id", "workspace"], flags: ["force"] },
      { name: "done", values: ["id", "auto-summary", "request-id", "workspace"], flags: ["force"] },
      {
        name: "reparent",
        values: ["id", "parent", "target-sibling", "request-id", "workspace"],
        flags: ["no-parent", "promote", "demote"],
      },
      { name: "delete", values: ["id", "request-id", "workspace"] },
      { name: "restore", values: ["id", "request-id", "workspace"] },
      { name: "help" },
    ],
  },
  {
    name: "idea",
    defaultSubcommand: "ls",
    subcommands: [
      { name: "ls", aliases: ["list"], values: ["pool", "project", "query", "limit", "workspace"], flags: ["trash"] },
      { name: "show", values: ["id", "workspace"] },
      {
        name: "add",
        aliases: ["create"],
        values: ["title", "body", "body-file", "pool", "project", "tags", "request-id", "workspace"],
        flags: ["high", "pinned"],
      },
      { name: "archive", values: ["id", "workspace"] },
      { name: "to-task", values: ["id", "pool", "project", "work-type", "workspace"], flags: ["keep-idea"] },
      {
        name: "to-design",
        values: ["id", "archetype", "slug", "pool", "project", "workspace"],
        flags: ["no-bind-space", "keep-idea"],
      },
      { name: "help" },
    ],
  },
  {
    name: "prompt",
    defaultSubcommand: "ls",
    subcommands: [
      { name: "ls", aliases: ["list"], values: ["query", "workspace"] },
      { name: "show", values: ["id", "workspace"] },
      {
        name: "create",
        aliases: ["add"],
        values: ["title", "body", "body-file", "tags", "request-id", "workspace"],
        flags: ["pinned"],
      },
      {
        name: "update",
        values: ["id", "title", "body", "body-file", "tags", "workspace"],
        flags: ["pinned", "no-pinned"],
      },
      { name: "render", values: ["id", "workspace"], multiValues: ["var"] },
      { name: "delete", values: ["id", "workspace"] },
      { name: "help" },
    ],
  },
  {
    name: "space",
    defaultSubcommand: "ls",
    subcommands: [
      { name: "ls", aliases: ["list"], values: ["workspace"], flags: ["all", "include-archived"] },
      { name: "show", values: ["workspace"] },
      { name: "sync-designs", values: ["workspace", "task", "role"] },
      { name: "help" },
    ],
  },
  {
    name: "link",
    defaultSubcommand: "ls",
    subcommands: [
      { name: "ls", aliases: ["list"], values: ["relation", "from-type", "from", "to-type", "to", "workspace"] },
      { name: "add", values: ["relation", "from-type", "from", "to-type", "to", "role", "workspace"] },
      { name: "rm", aliases: ["remove", "unlink"], values: ["relation", "from-type", "from", "to-type", "to", "workspace"] },
      { name: "help" },
    ],
  },
];

export const PM_SUBCOMMAND_HELP: Record<string, string> = {
  setup: `Usage: notes setup [--install-skill] [--json]
  Inspect Node.js / Paseo environment, verify bin/notes.mjs, show MCP config and preset themes.
  --install-skill   Copy the bundled SKILL.md into ~/.agents/skills/project-notes/SKILL.md`,
  overview: `Usage: notes overview [--scope context|all] [--workspace <id>] [--json]
  Print a compact real-time snapshot of the current Space, projects, kanban counts, and designs.`,
  project: `Usage: notes project <ls|show|create|update|delete|ensure-space> [options]
  ls [--query <text>] [--json]
  show <projectId> [--json]
  create --name <name> [--color <c>] [--repos id1,id2] [--json]
  update <projectId> [--name <name>] [--color <c>] [--repos id1,id2] [--json]
  delete <projectId> [--json]
  ensure-space [--workspace <id>] [--pool <id>] [--name <name>] [--color <c>] [--repos id1,id2] [--confidence high|low] [--reason <text>] [--json]`,
  task: `Usage: notes task <ls|show|create|update|status|done|reparent|delete|restore> [options]
  ls [--project <poolId>] [--status inbox|todo|doing|done] [--work-type requirement|bug|chore] [--workspace <id>] [--query <text>] [--all|--include-done] [--trash] [--limit N] [--json]
  show <taskId> [--history] [--json]
  create --title <title> [--parent <parentId>] [--body <text>|--body-file <path|->] [--project <poolId>] [--repo <id>] [--work-type requirement|bug|chore] [--status inbox|todo|doing|done] [--auto-summary <text>] [--high] [--pinned] [--due <date>] [--tags a,b] [--link-design ref1,ref2] [--no-bind-space] [--json]
  update <taskId> [--title ...] [--parent <id>|--no-parent] [--body ...] [--project ...] [--repo ...] [--status ...] [--work-type ...] [--auto-summary <text>] [--high|--normal] [--pinned|--no-pinned] [--due ...|--no-due] [--tags ...] [--force] [--json]
  status <taskId> <inbox|todo|doing|done> [--auto-summary <text>] [--force] [--json]
  reparent <taskId> [--parent <parentId>|--no-parent|--promote|--demote [--target-sibling <id>]] [--json]
  done <taskId> [--auto-summary <text>] [--force] [--json]
  delete|restore <taskId> [--json]`,
  idea: `Usage: notes idea <ls|show|add|archive|to-task|to-design> [options]
  ls [--project <poolId>] [--query <text>] [--trash] [--limit N] [--json]
  show <ideaId> [--json]
  add --title <title> [--body <text>|--body-file <path|->] [--project <poolId>] [--high] [--pinned] [--tags a,b] [--json]
  archive <ideaId> [--json]
  to-task <ideaId> [--project <poolId>] [--work-type requirement|bug|chore] [--keep-idea] [--json]
  to-design <ideaId> [--archetype diagram|spec|ui] [--slug <slug>] [--project <poolId>] [--no-bind-space] [--keep-idea] [--json]`,
  prompt: `Usage: notes prompt <ls|show|create|update|render|delete> [options]
  ls [--query <text>] [--json]
  show <promptId> [--json]
  create --title <title> [--body <text>|--body-file <path|->] [--tags a,b] [--pinned] [--json]
  update <promptId> [--title ...] [--body ...] [--tags ...] [--pinned|--no-pinned] [--json]
  render <promptId> [--var k=v ...] [--json]   (repeat --var for multiple variables)
  delete <promptId> [--json]`,
  space: `Usage: notes space <ls|show|sync-designs> [options]
  ls [--all|--include-archived] [--json]
  show [<workspaceId>] [--json]   (defaults to current Paseo Space)
  sync-designs <workspaceId> <taskId> [--role primary|reference] [--json]`,
  link: `Usage: notes link <ls|add|rm> [options]
  ls [--relation <rel>] [--from-type <t>] [--from <id>] [--to-type <t>] [--to <id>] [--json]
  add --relation <rel> --from <id> --to <id> [--from-type <t>] [--to-type <t>] [--role primary|reference] [--json]
  rm [--relation <rel>] [--from-type <t>] [--from <id>] [--to-type <t>] [--to <id>] [--json]`,
  migrate: `Usage: notes migrate [--dry-run|--apply] [--json]
  Wash historical note-*/ws-* designs, launches, and tasks into links.json cleanly (defaults to --dry-run).`,
  cleanup: `Usage: notes cleanup [--dry-run|--apply] [--no-backup] [--json]
  Clean legacy task snapshot authorityRefs (source code paths, bare commits, scratch paths, duplicate linked designs) and backfill missing project pool ownership (defaults to --dry-run).
  --dry-run     Preview planned changes without writing to SQLite (default)
  --apply       Apply cleanup atomically inside a SQLite transaction
  --no-backup   Skip creating boards.sqlite.bak-<timestamp> before applying`,
  reconcile: `Usage: notes reconcile [--all|--workspace <id>] [--dry-run|--apply] [--json]
  Reconcile stale design, decision, and task states against workspace delivery and links.json (defaults to --dry-run).
  --all              Reconcile every known Space and task across the library
  --workspace <id>   Reconcile a single Space by workspaceId
  --dry-run          Preview proposed state transitions without mutating files (default)
  --apply            Apply reconciled state transitions to boards and designs`,
  meta: `Usage: notes meta schema [--json]
  Print the machine-readable schema manifest and deterministic schemaHash.`,
  mcp: `Usage: notes mcp
  Start the newline-delimited JSON-RPC 2.0 Stdio MCP server exposing all 12 management tools.`,
};

/** Registers all PM / administrative CLI subcommands onto a root Commander `Command`. */
export function registerPmCommands(
  program: Command,
  attach: CommandAttachFn,
  onAction: (args: ParsedArgs) => Promise<void> | void,
): void {
  for (const spec of PM_COMMAND_SPECS) {
    attach(program, spec, onAction);
  }
}

/** Handles early stateless commands (`setup`, `meta`) that do not need `AdminService` initialized. */
export async function runEarlyPmCommand(
  args: ParsedArgs,
  deps: CliDeps,
  emit: AdminCliHelpers["emit"],
  pluginRoot: string,
  adminUsageFn: () => string,
): Promise<number | null> {
  if (args.command === "setup") {
    const cliPath = path.join(pluginRoot, "bin", "notes.mjs");
    const cliExists = await stat(cliPath).then(s => s.isFile()).catch(() => false);
    const bundledSkill = path.join(pluginRoot, "skills", "project-notes", "SKILL.md");
    const hasBundledSkill = await stat(bundledSkill).then(s => s.isFile()).catch(() => false);
    const nodeMajor = Number(process.versions.node.split(".")[0] ?? 0);
    const nodeOk = nodeMajor >= 22;
    let paseoVersion: string | null = null;
    try {
      const { stdout } = await promisify(execFile)("paseo", ["--version"], { env: deps.env as NodeJS.ProcessEnv, timeout: 4000 });
      paseoVersion = stdout.trim() || null;
    } catch {
      paseoVersion = null;
    }
    const installTarget = path.join(deps.env.HOME || homedir(), ".agents", "skills", "project-notes", "SKILL.md");
    let skillInstalled = false;
    if (args.flags.has("install-skill")) {
      if (!hasBundledSkill) throw new CliError(t("cli.adminBundledSkillMissing", { path: bundledSkill }));
      await mkdir(path.dirname(installTarget), { recursive: true });
      await copyFile(bundledSkill, installTarget);
      skillInstalled = true;
    }
    const manifest = getAdminSchemaManifest();
    const pkgMeta: { requirements?: { paseo?: string; app?: string } } = await readFile(path.join(pluginRoot, "paseo-plugin.json"), "utf8")
      .then(s => JSON.parse(s) as { requirements?: { paseo?: string; app?: string } })
      .catch(() => ({}));
    const reqPaseo = pkgMeta.requirements?.paseo ?? ">=0.22.0";
    const reqApp = pkgMeta.requirements?.app ?? ">=0.22.0";
    const data = {
      pluginId: manifest.pluginId,
      pluginVersion: manifest.pluginVersion,
      pluginRoot,
      cliPath,
      cliExists,
      requirements: { node: ">=22", paseo: reqPaseo, app: reqApp },
      detected: { node: process.versions.node, nodeOk, paseo: paseoVersion },
      bundledSkill: hasBundledSkill ? bundledSkill : null,
      skillInstalledTo: skillInstalled ? installTarget : null,
      mcpConfig: { command: "node", args: [cliPath, "mcp"] },
      builtinThemes: [...UI_TOKEN_THEMES],
    };
    const report = formatSetupReport({
      pluginId: manifest.pluginId,
      pluginVersion: manifest.pluginVersion,
      nodeVersion: process.versions.node,
      nodeOk,
      paseoVersion,
      reqPaseo,
      reqApp,
      cliPath,
      cliExists,
      hasBundledSkill,
      bundledSkill,
      skillInstalled,
      installTarget,
      builtinThemes: data.builtinThemes,
    });
    emit(report, data);
    return 0;
  }

  if (args.command === "cleanup") {
    const apply = args.flags.has("apply") && !args.flags.has("dry-run");
    const backup = !args.flags.has("no-backup");
    const storageRoot = path.dirname(deps.store.dbPath);
    const report = await runLegacyTaskCleanup(storageRoot, {
      dryRun: !apply,
      backup,
    });
    const lines = [
      `cleanup (${report.dryRun ? "dry-run" : "applied"}): scanned=${report.scannedTasks} changed=${report.changedTasksCount} snapshots=${report.snapshotCleanedCount} strippedRefs=${report.strippedRefsCount} poolBackfilled=${report.poolBackfilledCount} repoBackfilled=${report.repoBackfilledCount} boards=${report.affectedBoards.length}`,
      ...(report.backupPath ? [`  backup: ${report.backupPath}`] : []),
    ];
    emit(lines.join("\n"), report);
    return 0;
  }

  if (args.command === "meta") {
    const sub = args.positionals[0];
    if (sub === "schema") {
      const manifest = getAdminSchemaManifest();
      emit(
        `plugin=${manifest.pluginId} version=${manifest.pluginVersion} schemaVersion=${manifest.schemaVersion} schemaHash=${manifest.schemaHash} tools=${manifest.agentTools.length} cli=${manifest.cliCommands.length}`,
        manifest,
      );
      return 0;
    }
    deps.stdout(`${adminUsageFn()}\n`);
    return 0;
  }

  return null;
}

async function runProjectCommand(args: ParsedArgs, { service, ctx, emit }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.query({ entity: "projects", query: args.values.get("query"), limit: 200 });
    emit(formatProjectRows(data.items as Array<{ id: string; name: string; color: string; repoIds: string[] }>), data);
    return 0;
  }
  if (action === "show") {
    const id = args.positionals[1] ?? args.values.get("id") ?? args.values.get("project") ?? args.values.get("pool");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "project show", arg: "<projectId>" }));
    const data = await service.get({ entity: "project", id }, ctx);
    emit(formatJson(data), data);
    return 0;
  }
  if (action === "create") {
    const name = args.values.get("name") ?? args.values.get("title") ?? args.positionals[1];
    if (!name) throw new CliError(t("cli.adminRequires", { command: "project create", arg: "--name <name>" }));
    const color = args.values.has("color") ? poolColorSchema.parse(args.values.get("color")) : undefined;
    const repoIds = args.values.has("repos") ? splitCsv(args.values.get("repos")) : undefined;
    const data = await service.mutateProject({ action: "create", name, ...(color ? { color } : {}), ...(repoIds ? { repoIds } : {}) }, ctx) as {
      project?: { id: string; name: string };
    };
    emit(`Created project ${data.project?.id ?? ""} (${data.project?.name ?? name})`, data);
    return 0;
  }
  if (action === "update") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "project update", arg: "<projectId>" }));
    const name = args.values.get("name") ?? args.values.get("title");
    const color = args.values.has("color") ? poolColorSchema.parse(args.values.get("color")) : undefined;
    const repoIds = args.values.has("repos") ? splitCsv(args.values.get("repos")) : undefined;
    const data = await service.mutateProject({ action: "update", id, ...(name ? { name } : {}), ...(color ? { color } : {}), ...(repoIds !== undefined ? { repoIds } : {}) }, ctx);
    emit(`Updated project ${id}`, data);
    return 0;
  }
  if (action === "delete") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "project delete", arg: "<projectId>" }));
    const data = await service.mutateProject({ action: "delete", id }, ctx);
    emit(`Deleted project ${id}`, data);
    return 0;
  }
  if (action === "ensure-space") {
    const workspaceId = args.values.get("workspace") ?? args.positionals[1] ?? ctx.workspaceId ?? undefined;
    const hasPool = args.values.has("pool") || args.values.has("project");
    const poolId = hasPool ? nullableOption(args.values.get("pool") ?? args.values.get("project")) : undefined;
    const name = args.values.get("name") ?? args.values.get("title");
    const color = args.values.has("color") ? poolColorSchema.parse(args.values.get("color")) : undefined;
    const repoIds = args.values.has("repos") ? splitCsv(args.values.get("repos")) : undefined;
    const confidence = args.values.has("confidence")
      ? z.enum(["high", "low"]).parse(args.values.get("confidence"))
      : "high";
    const reason = args.values.get("reason");
    const data = await service.mutateProject({
      action: "ensure_space",
      ...(workspaceId ? { workspaceId } : {}),
      ...(poolId !== undefined ? { poolId } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(color ? { color } : {}),
      ...(repoIds ? { repoIds } : {}),
      confidence,
      ...(reason !== undefined ? { reason } : {}),
    }, ctx) as { status?: string; poolId?: string | null; poolName?: string | null };
    emit(`Space project ${data.status ?? "updated"}: ${data.poolName ?? data.poolId ?? "(none)"}`, data);
    return 0;
  }
  throw new CliError(t("cli.adminUnknownAction", { command: "project", action }));
}

async function runTaskCommand(args: ParsedArgs, { service, ctx, deps, emit, readBody }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.query({
      entity: "tasks",
      projectId: args.values.get("pool") ?? args.values.get("project"),
      status: args.values.has("status") ? statusSchema.parse(args.values.get("status")) : undefined,
      workType: args.values.has("work-type") ? workTypeSchema.parse(args.values.get("work-type")) : undefined,
      workspaceId: args.values.get("workspace"),
      query: args.values.get("query"),
      includeDone: args.flags.has("all") || args.flags.has("include-done"),
      includeTrash: args.flags.has("trash"),
      limit: args.values.has("limit") ? Number(args.values.get("limit")) : 50,
    });
    emit(formatTaskRows(data.items as Array<{ id: string; status: string; workType: string; title: string }>), data);
    return 0;
  }
  if (action === "show") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "task show", arg: "<taskId>" }));
    const data = await service.get({
      entity: "task",
      id,
      include: ["links", ...(args.flags.has("history") ? (["history"] as const) : [])],
    }, ctx);
    emit(formatJson(data), data);
    return 0;
  }
  if (action === "create" || action === "add") {
    const title = args.values.get("title") ?? args.positionals[1];
    if (!title) throw new CliError(t("cli.adminRequires", { command: "task create", arg: "--title <title>" }));
    const body = (await readBody(args, deps)) ?? "";
    const hasProject = args.values.has("pool") || args.values.has("project");
    const data = await service.mutateTask({
      action: "create",
      title,
      body,
      ...(args.values.has("parent") ? { parentId: args.values.get("parent")?.trim() || null } : {}),
      ...(hasProject ? { projectId: nullableOption(args.values.get("pool") ?? args.values.get("project")) } : {}),
      repoId: nullableOption(args.values.get("repo")),
      status: args.values.has("status") ? statusSchema.parse(args.values.get("status")) : "todo",
      workType: args.values.has("work-type") ? workTypeSchema.parse(args.values.get("work-type")) : "requirement",
      priority: args.flags.has("high") ? "high" : (args.values.get("priority") as "normal" | "high" | undefined) ?? "normal",
      pinned: args.flags.has("pinned"),
      due: args.values.get("due") ?? null,
      tags: splitCsv(args.values.get("tags")),
      ...(args.values.has("auto-summary") ? { autoSummary: args.values.get("auto-summary") } : {}),
      linkDesignIds: splitCsv(args.values.get("link-design")),
      ...(args.flags.has("no-bind-space") ? { bindCurrentSpace: false } : {}),
      requestId: args.values.get("request-id"),
    }, ctx);
    emit(`Created task ${data.task?.id ?? ""}: ${data.task?.title ?? title}`, data);
    return 0;
  }
  if (action === "status" || action === "done") {
    const id = args.positionals[1] ?? args.values.get("id");
    const status = action === "done" ? "done" : statusSchema.parse(args.positionals[2] ?? args.values.get("status"));
    if (!id) throw new CliError(t("cli.adminRequires", { command: `task ${action}`, arg: "<taskId>" }));
    const data = await service.mutateTask({
      action: "transition",
      id,
      status,
      ...(args.values.has("auto-summary") ? { autoSummary: args.values.get("auto-summary") } : {}),
      ...(args.flags.has("force") ? { force: true } : {}),
      requestId: args.values.get("request-id"),
    }, ctx);
    emit(`Task ${id} -> ${status}`, data);
    return 0;
  }
  if (action === "reparent") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "task reparent", arg: "<taskId>" }));
    const mode = args.flags.has("promote")
      ? "promote"
      : args.flags.has("demote")
        ? "demote"
        : "set_parent";
    const parentId = args.flags.has("no-parent")
      ? null
      : args.values.has("parent")
        ? (args.values.get("parent")?.trim() || null)
        : (mode === "set_parent" && args.positionals[2] !== undefined ? (args.positionals[2]!.trim() || null) : undefined);
    const targetSiblingId = args.values.get("target-sibling")
      ?? (mode === "demote" ? args.positionals[2] : undefined);
    const data = await service.mutateTask({
      action: "reparent",
      id,
      mode,
      ...(parentId !== undefined ? { parentId } : {}),
      ...(targetSiblingId !== undefined ? { targetSiblingId } : {}),
      requestId: args.values.get("request-id"),
    }, ctx) as { parentId?: string | null };
    emit(`Reparented task ${id} -> ${data.parentId ?? "(root)"}`, data);
    return 0;
  }
  if (action === "delete" || action === "restore") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: `task ${action}`, arg: "<taskId>" }));
    const data = await service.mutateTask({ action, id, requestId: args.values.get("request-id") }, ctx);
    emit(`Task ${id} ${action}d`, data);
    return 0;
  }
  if (action === "update") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "task update", arg: "<taskId>" }));
    const body = await readBody(args, deps);
    const data = await service.mutateTask({
      action: "update",
      id,
      ...(args.values.has("title") ? { title: args.values.get("title") } : {}),
      ...(args.flags.has("no-parent") ? { parentId: null } : args.values.has("parent") ? { parentId: args.values.get("parent")?.trim() || null } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(args.values.has("pool") || args.values.has("project") ? { projectId: nullableOption(args.values.get("pool") ?? args.values.get("project")) } : {}),
      ...(args.values.has("repo") ? { repoId: nullableOption(args.values.get("repo")) } : {}),
      ...(args.values.has("status") ? { status: statusSchema.parse(args.values.get("status")) } : {}),
      ...(args.values.has("work-type") ? { workType: workTypeSchema.parse(args.values.get("work-type")) } : {}),
      ...(args.values.has("auto-summary") ? { autoSummary: args.values.get("auto-summary") } : {}),
      ...(args.flags.has("high") ? { priority: "high" } : args.flags.has("normal") ? { priority: "normal" } : {}),
      ...(args.flags.has("pinned") ? { pinned: true } : args.flags.has("no-pinned") ? { pinned: false } : {}),
      ...(args.values.has("due") ? { due: args.values.get("due") || null } : args.flags.has("no-due") ? { due: null } : {}),
      ...(args.values.has("tags") ? { tags: splitCsv(args.values.get("tags")) } : {}),
      ...(args.flags.has("force") ? { force: true } : {}),
      requestId: args.values.get("request-id"),
    }, ctx);
    emit(`Updated task ${id}`, data);
    return 0;
  }
  throw new CliError(t("cli.adminUnknownAction", { command: "task", action }));
}

async function runIdeaCommand(args: ParsedArgs, { service, ctx, deps, emit, readBody }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.query({
      entity: "ideas",
      projectId: args.values.get("pool") ?? args.values.get("project"),
      query: args.values.get("query"),
      includeTrash: args.flags.has("trash"),
      limit: args.values.has("limit") ? Number(args.values.get("limit")) : 50,
    });
    emit(formatIdeaRows(data.items as Array<{ id: string; title: string }>), data);
    return 0;
  }
  if (action === "show") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "idea show", arg: "<ideaId>" }));
    const data = await service.get({ entity: "idea", id }, ctx);
    emit(formatJson(data), data);
    return 0;
  }
  if (action === "add" || action === "create") {
    const title = args.values.get("title") ?? args.positionals[1];
    if (!title) throw new CliError(t("cli.adminRequires", { command: "idea add", arg: "--title <title>" }));
    const body = (await readBody(args, deps)) ?? "";
    const data = await service.mutateIdeaPrompt({
      action: "idea_create",
      title,
      body,
      projectId: nullableOption(args.values.get("pool") ?? args.values.get("project")),
      priority: args.flags.has("high") ? "high" : "normal",
      pinned: args.flags.has("pinned"),
      tags: splitCsv(args.values.get("tags")),
      requestId: args.values.get("request-id"),
    }, ctx);
    emit(`Created idea ${data.idea!.id}: ${data.idea!.title}`, data);
    return 0;
  }
  if (action === "archive") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "idea archive", arg: "<ideaId>" }));
    const data = await service.mutateIdeaPrompt({ action: "idea_archive", id }, ctx);
    emit(`Archived idea ${id}`, data);
    return 0;
  }
  if (action === "to-task") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "idea to-task", arg: "<ideaId>" }));
    const hasProject = args.values.has("pool") || args.values.has("project");
    const data = await service.mutateIdeaPrompt({
      action: "idea_to_task",
      id,
      ...(hasProject ? { projectId: nullableOption(args.values.get("pool") ?? args.values.get("project")) } : {}),
      workType: args.values.has("work-type") ? workTypeSchema.parse(args.values.get("work-type")) : "requirement",
      keepIdea: args.flags.has("keep-idea"),
    }, ctx);
    emit(`Promoted idea ${id} -> task ${data.task?.id ?? ""}`, data);
    return 0;
  }
  if (action === "to-design") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "idea to-design", arg: "<ideaId>" }));
    const hasProject = args.values.has("pool") || args.values.has("project");
    const data = await service.mutateIdeaPrompt({
      action: "idea_to_design",
      id,
      archetype: args.values.has("archetype") ? designArchetypeSchema.parse(args.values.get("archetype")) : "diagram",
      slug: args.values.get("slug"),
      ...(hasProject ? { projectId: nullableOption(args.values.get("pool") ?? args.values.get("project")) } : {}),
      bindCurrentSpace: !args.flags.has("no-bind-space"),
      keepIdea: args.flags.has("keep-idea"),
    }, ctx);
    emit(`Promoted idea ${id} -> design ${data.design?.designId ?? ""}`, data);
    return 0;
  }
  throw new CliError(t("cli.adminUnknownAction", { command: "idea", action }));
}

async function runPromptCommand(args: ParsedArgs, { service, ctx, deps, emit, readBody }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.query({ entity: "prompts", query: args.values.get("query"), limit: 100 });
    emit(formatPromptRows(data.items as Array<{ id: string; title: string }>), data);
    return 0;
  }
  if (action === "show") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "prompt show", arg: "<promptId>" }));
    const data = await service.get({ entity: "prompt", id }, ctx);
    emit(formatJson(data), data);
    return 0;
  }
  if (action === "create" || action === "add") {
    const title = args.values.get("title") ?? args.positionals[1];
    const body = (await readBody(args, deps)) ?? "";
    if (!title) throw new CliError(t("cli.adminRequires", { command: "prompt create", arg: "--title <title>" }));
    const data = await service.mutateIdeaPrompt({
      action: "prompt_create",
      title,
      body,
      tags: splitCsv(args.values.get("tags")),
      pinned: args.flags.has("pinned"),
      requestId: args.values.get("request-id"),
    }, ctx);
    emit(`Created prompt ${data.prompt!.id}: ${data.prompt!.title}`, data);
    return 0;
  }
  if (action === "update") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "prompt update", arg: "<promptId>" }));
    const body = await readBody(args, deps);
    const data = await service.mutateIdeaPrompt({
      action: "prompt_update",
      id,
      ...(args.values.has("title") ? { title: args.values.get("title") } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(args.values.has("tags") ? { tags: splitCsv(args.values.get("tags")) } : {}),
      ...(args.flags.has("pinned") ? { pinned: true } : args.flags.has("no-pinned") ? { pinned: false } : {}),
    }, ctx);
    emit(`Updated prompt ${id}`, data);
    return 0;
  }
  if (action === "render") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "prompt render", arg: "<promptId>" }));
    const data = await service.mutateIdeaPrompt({ action: "prompt_render", id, vars: parseVars(args.multiValues.get("var")) }, ctx);
    emit(data.rendered ?? "", data);
    return 0;
  }
  if (action === "delete") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.adminRequires", { command: "prompt delete", arg: "<promptId>" }));
    const data = await service.mutateIdeaPrompt({ action: "prompt_delete", id }, ctx);
    emit(`Deleted prompt ${id}`, data);
    return 0;
  }
  throw new CliError(t("cli.adminUnknownAction", { command: "prompt", action }));
}

async function runSpaceCommand(args: ParsedArgs, { service, ctx, emit }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.query({ entity: "spaces", includeArchived: args.flags.has("all") || args.flags.has("include-archived"), limit: 100 }, ctx);
    emit(formatSpaceRows(data.items as Array<{ workspaceId: string; title: string; taskIds: string[]; designIds: string[] }>), data);
    return 0;
  }
  if (action === "show") {
    const id = args.positionals[1] ?? args.values.get("workspace") ?? ctx.workspaceId ?? undefined;
    if (!id) throw new CliError(t("cli.adminRequires", { command: "space show", arg: "<workspaceId>" }));
    const data = await service.get({ entity: "space", id, include: ["links"] }, ctx);
    emit(formatJson(data), data);
    return 0;
  }
  if (action === "sync-designs") {
    const workspaceId = args.positionals[1] ?? args.values.get("workspace");
    const taskId = args.positionals[2] ?? args.values.get("task");
    if (!workspaceId || !taskId) throw new CliError(t("cli.adminRequires", { command: "space sync-designs", arg: "<workspaceId> <taskId>" }));
    const data = await service.mutateLink({
      action: "sync_space_to_task",
      workspaceId,
      taskId,
      role: args.values.has("role") ? linkRoleSchema.parse(args.values.get("role")) : "primary",
    }, ctx) as { syncedDesignIds: string[] };
    emit(`Synced ${data.syncedDesignIds.length} design(s) from ${workspaceId} to ${taskId}`, data);
    return 0;
  }
  throw new CliError(t("cli.adminUnknownAction", { command: "space", action }));
}

async function runLinkCommand(args: ParsedArgs, { service, ctx, emit }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.mutateLink({
      action: "list",
      ...(args.values.has("relation") ? { relation: linkRelationSchema.parse(args.values.get("relation")) } : {}),
      ...(args.values.has("from-type") ? { fromType: linkEntityTypeSchema.parse(args.values.get("from-type")) } : {}),
      ...(args.values.has("from") ? { fromId: args.values.get("from") } : {}),
      ...(args.values.has("to-type") ? { toType: linkEntityTypeSchema.parse(args.values.get("to-type")) } : {}),
      ...(args.values.has("to") ? { toId: args.values.get("to") } : {}),
    }, ctx) as { total: number; edges: LinkEdge[] };
    emit(formatLinkRows(data.edges), data);
    return 0;
  }
  if (action === "add") {
    const relation = linkRelationSchema.parse(args.values.get("relation"));
    const fromId = args.values.get("from");
    const toId = args.values.get("to");
    if (!fromId || !toId) throw new CliError(t("cli.adminRequires", { command: "link add", arg: "--relation <rel> --from <id> --to <id>" }));
    const defaultEndpoints = LINK_RELATION_ENDPOINTS[relation];
    const fromType = args.values.has("from-type") ? linkEntityTypeSchema.parse(args.values.get("from-type")) : defaultEndpoints.from;
    const toType = args.values.has("to-type") ? linkEntityTypeSchema.parse(args.values.get("to-type")) : defaultEndpoints.to;
    const role = args.values.has("role") ? linkRoleSchema.parse(args.values.get("role")) : undefined;
    const data = await service.mutateLink({ action: "link", relation, fromType, fromId, toType, toId, ...(role ? { role } : {}) }, ctx);
    emit(`Linked ${relation}: ${fromId} -> ${toId}`, data);
    return 0;
  }
  if (action === "rm" || action === "remove" || action === "unlink") {
    const data = await service.mutateLink({
      action: "unlink",
      ...(args.values.has("relation") ? { relation: linkRelationSchema.parse(args.values.get("relation")) } : {}),
      ...(args.values.has("from-type") ? { fromType: linkEntityTypeSchema.parse(args.values.get("from-type")) } : {}),
      ...(args.values.has("from") ? { fromId: args.values.get("from") } : {}),
      ...(args.values.has("to-type") ? { toType: linkEntityTypeSchema.parse(args.values.get("to-type")) } : {}),
      ...(args.values.has("to") ? { toId: args.values.get("to") } : {}),
    }, ctx) as { removed: number };
    emit(`Removed ${data.removed} link(s)`, data);
    return 0;
  }
  throw new CliError(t("cli.adminUnknownAction", { command: "link", action }));
}

export async function runPmCommand(args: ParsedArgs, commandCtx: AdminCommandContext): Promise<number | null> {
  const { service, ctx, deps, emit, launchTaskIdsForWorkspace } = commandCtx;

  if (args.command === "overview") {
    const scope = (args.values.get("scope") as "context" | "all" | undefined) ?? "context";
    const data = await service.overview({ scope, ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}) }, ctx);
    emit(formatJson(data), data);
    return 0;
  }

  if (args.command === "migrate") {
    const apply = args.flags.has("apply") && !args.flags.has("dry-run");
    const data = await service.migrateHistoricalData({ dryRun: !apply });
    emit(
      `migrate (${data.dryRun ? "dry-run" : "applied"}): scanned=${data.scannedDesigns} linksAdded=${data.linksAdded} tasksPoolBackfilled=${data.tasksPoolBackfilled} duplicates=${data.duplicatesArchived.length} orphaned=${data.orphanedDesigns.length}`,
      data,
    );
    return 0;
  }

  if (args.command === "project") return runProjectCommand(args, commandCtx);
  if (args.command === "task") return runTaskCommand(args, commandCtx);
  if (args.command === "idea") return runIdeaCommand(args, commandCtx);
  if (args.command === "prompt") return runPromptCommand(args, commandCtx);
  if (args.command === "space") return runSpaceCommand(args, commandCtx);
  if (args.command === "link") return runLinkCommand(args, commandCtx);

  if (args.command === "reconcile") {
    const dryRun = args.flags.has("dry-run") || !args.flags.has("apply");
    const workspaceId = args.values.get("workspace");
    const reconciler = new StateReconciler({
      boards: service.boards,
      taxonomy: service.taxonomy,
      links: service.links,
      launchTaskIdsForWorkspace,
      env: deps.env,
    });
    const report = workspaceId
      ? await reconciler.reconcileWorkspace({ workspaceId, trigger: "manual", dryRun })
      : await reconciler.reconcileAll({ dryRun });
    emit(formatReconcileReport(dryRun, report), report);
    return 0;
  }

  return null;
}
