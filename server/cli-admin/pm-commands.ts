import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Command } from "commander";
import { z } from "zod";
import { UI_TOKEN_THEMES } from "../../shared/admin-contract";
import { designArchetypeSchema } from "../../shared/canvas/design";
import { entityNodeKindSchema, savedViewLayoutSchema } from "../../shared/entity-graph-schema";
import { LINK_RELATION_ENDPOINTS, linkEntityTypeSchema, linkRelationSchema, linkRoleSchema, type LinkEdge } from "../../shared/links";
import { statusSchema, workTypeSchema } from "../../shared/schema";
import { poolColorSchema } from "../../shared/taxonomy-schema";
import { t } from "../../shared/text";
import { getAdminSchemaManifest } from "../admin-service";
import { formatDoctorReport, runDataDoctor } from "../doctor";
import { EntityNodeProjection } from "../projections/entity-node-projection";
import { PortfolioViewsService } from "../projections/portfolio-views";
import { StateReconciler } from "../reconciler";
import { forkDesignBranchForTask } from "../services/task-design-synergy";
import { runLegacyTaskCleanup } from "../store/legacy-cleanup";
import {
  CliError, formatIdeaRows, formatJson, formatLinkRows, formatProjectRows, formatPromptRows,
  formatReconcileReport, formatSetupReport, formatSpaceRows, formatTaskRows, nullableOption,
  parseVars, splitCsv,
  type AdminCliHelpers, type AdminCommandContext, type CliDeps, type CliSubcommandSpec,
  type CommandAttachFn, type ParsedArgs,
} from "./formatters";

const LINK_FILTER_VALUES = ["relation", "from-type", "from", "to-type", "to", "workspace"] as const;
const TASK_MUTATE_VALUES = [
  "title", "body", "body-file", "parent", "pool", "project", "repo",
  "status", "work-type", "auto-summary", "due", "tags", "request-id", "workspace",
] as const;

export const PM_COMMAND_SPECS: readonly CliSubcommandSpec[] = [
  { name: "setup", flags: ["install-skill"] },
  { name: "overview", values: ["scope", "workspace"] },
  { name: "doctor" },
  { name: "migrate", flags: ["dry-run", "apply"] },
  { name: "cleanup", flags: ["dry-run", "apply", "no-backup"] },
  { name: "reconcile", values: ["workspace"], flags: ["all", "dry-run", "apply"] },
  { name: "meta", subcommands: [{ name: "schema" }, { name: "help" }] },
  { name: "mcp", values: ["workspace"] },
  {
    name: "project", defaultSubcommand: "ls", subcommands: [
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
    name: "task", defaultSubcommand: "ls", subcommands: [
      { name: "ls", aliases: ["list"], values: ["pool", "project", "status", "work-type", "workspace", "query", "limit"], flags: ["all", "include-done", "trash"] },
      { name: "show", values: ["id", "workspace"], flags: ["history"] },
      { name: "create", aliases: ["add"], values: [...TASK_MUTATE_VALUES, "priority", "link-design"], flags: ["high", "pinned", "no-bind-space"] },
      { name: "update", values: ["id", ...TASK_MUTATE_VALUES], flags: ["no-parent", "high", "normal", "pinned", "no-pinned", "no-due", "force"] },
      { name: "status", values: ["id", "status", "auto-summary", "request-id", "workspace"], flags: ["force"] },
      { name: "done", values: ["id", "auto-summary", "request-id", "workspace"], flags: ["force"] },
      { name: "reparent", values: ["id", "parent", "target-sibling", "request-id", "workspace"], flags: ["no-parent", "promote", "demote"] },
      { name: "fork-design", values: ["id", "design", "branch", "from-version", "label", "note", "workspace"] },
      { name: "delete", values: ["id", "request-id", "workspace"] },
      { name: "restore", values: ["id", "request-id", "workspace"] },
      { name: "help" },
    ],
  },
  {
    name: "idea", defaultSubcommand: "ls", subcommands: [
      { name: "ls", aliases: ["list"], values: ["pool", "project", "query", "limit", "workspace"], flags: ["trash"] },
      { name: "show", values: ["id", "workspace"] },
      { name: "add", aliases: ["create"], values: ["title", "body", "body-file", "pool", "project", "tags", "request-id", "workspace"], flags: ["high", "pinned"] },
      { name: "archive", values: ["id", "workspace"] },
      { name: "to-task", values: ["id", "pool", "project", "work-type", "workspace"], flags: ["keep-idea"] },
      { name: "to-design", values: ["id", "archetype", "slug", "pool", "project", "workspace"], flags: ["no-bind-space", "keep-idea"] },
      { name: "help" },
    ],
  },
  {
    name: "prompt", defaultSubcommand: "ls", subcommands: [
      { name: "ls", aliases: ["list"], values: ["query", "workspace"] },
      { name: "show", values: ["id", "workspace"] },
      { name: "create", aliases: ["add"], values: ["title", "body", "body-file", "tags", "request-id", "workspace"], flags: ["pinned"] },
      { name: "update", values: ["id", "title", "body", "body-file", "tags", "workspace"], flags: ["pinned", "no-pinned"] },
      { name: "render", values: ["id", "workspace"], multiValues: ["var"] },
      { name: "delete", values: ["id", "workspace"] },
      { name: "help" },
    ],
  },
  {
    name: "space", defaultSubcommand: "ls", subcommands: [
      { name: "ls", aliases: ["list"], values: ["workspace"], flags: ["all", "include-archived"] },
      { name: "show", values: ["workspace"] },
      { name: "sync-designs", values: ["workspace", "task", "role"] },
      { name: "help" },
    ],
  },
  {
    name: "link", defaultSubcommand: "ls", subcommands: [
      { name: "ls", aliases: ["list"], values: LINK_FILTER_VALUES },
      { name: "add", values: [...LINK_FILTER_VALUES, "role"] },
      { name: "rm", aliases: ["remove", "unlink"], values: LINK_FILTER_VALUES },
      { name: "help" },
    ],
  },
  {
    name: "entity", defaultSubcommand: "search", subcommands: [
      { name: "search", values: ["query", "kinds", "pool", "project", "limit"] },
      { name: "backlinks", values: ["uid"] },
      { name: "graph", values: ["focus", "pool", "project", "limit"], flags: ["all", "include-archived"] },
      { name: "timeline", values: ["uid", "pool", "project", "limit"] },
      { name: "reconcile" },
      { name: "portfolio", flags: ["no-unassigned"] },
      { name: "views", values: ["id", "name", "layout", "kinds", "statuses", "tags", "pool", "project", "query", "limit"], flags: ["pinned"] },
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
  task: `Usage: notes task <ls|show|create|update|status|done|reparent|fork-design|delete|restore> [options]
  ls [--project <poolId>] [--status inbox|todo|doing|done] [--work-type requirement|bug|chore] [--workspace <id>] [--query <text>] [--all|--include-done] [--trash] [--limit N] [--json]
  show <taskId> [--history] [--json]
  create --title <title> [--parent <parentId>] [--body <text>|--body-file <path|->] [--project <poolId>] [--repo <id>] [--work-type requirement|bug|chore] [--status inbox|todo|doing|done] [--auto-summary <text>] [--high] [--pinned] [--due <date>] [--tags a,b] [--link-design ref1,ref2] [--no-bind-space] [--json]
  update <taskId> [--title ...] [--parent <id>|--no-parent] [--body ...] [--project ...] [--repo ...] [--status ...] [--work-type ...] [--auto-summary <text>] [--high|--normal] [--pinned|--no-pinned] [--due ...|--no-due] [--tags ...] [--force] [--json]
  status <taskId> <inbox|todo|doing|done> [--auto-summary <text>] [--force] [--json]
  reparent <taskId> [--parent <parentId>|--no-parent|--promote|--demote [--target-sibling <id>]] [--json]
  fork-design <taskId> [--design <designId|slug>] [--branch <name>] [--from-version <versionId>] [--label <text>] [--note <text>] [--json]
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
  entity: `Usage: notes entity <search|backlinks|graph|timeline|portfolio|views|reconcile> [options]
  search [query] [--kinds task,design,space,decision,prompt] [--pool <id>] [--limit N] [--json]
  backlinks <uid> [--json]
  graph [focusUid] [--pool <id>] [--all] [--limit N] [--json]
  portfolio [--no-unassigned] [--json]
  views <list|save|delete|query> [options] [--json]
  timeline [uid] [--pool <id>] [--limit N] [--json]
  reconcile [--json]`,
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

export function registerPmCommands(program: Command, attach: CommandAttachFn, onAction: (args: ParsedArgs) => Promise<void> | void): void {
  for (const spec of PM_COMMAND_SPECS) attach(program, spec, onAction);
}

const reqArg = (value: string | undefined, command: string, arg: string): string => {
  if (!value) throw new CliError(t("cli.adminRequires", { command, arg }));
  return value;
};
const optId = (args: ParsedArgs, command: string, argLabel: string) => reqArg(args.positionals[1] ?? args.values.get("id"), command, argLabel);
const optPoolPatch = (args: ParsedArgs) => (args.values.has("pool") || args.values.has("project") ? { projectId: nullableOption(args.values.get("pool") ?? args.values.get("project")) } : {});
const optPinnedPatch = (args: ParsedArgs) => (args.flags.has("pinned") ? { pinned: true } : args.flags.has("no-pinned") ? { pinned: false } : {});
const optParsed = <T>(args: ParsedArgs, key: string, schema: z.ZodType<T>): T | undefined => (args.values.has(key) ? schema.parse(args.values.get(key)) : undefined);
const optProjectAttrs = (args: ParsedArgs) => ({
  name: args.values.get("name") ?? args.values.get("title"),
  color: optParsed(args, "color", poolColorSchema),
  repoIds: args.values.has("repos") ? splitCsv(args.values.get("repos")) : undefined,
});
const parseLinkFilter = (args: ParsedArgs) => ({
  ...(args.values.has("relation") ? { relation: linkRelationSchema.parse(args.values.get("relation")) } : {}),
  ...(args.values.has("from-type") ? { fromType: linkEntityTypeSchema.parse(args.values.get("from-type")) } : {}),
  ...(args.values.has("from") ? { fromId: args.values.get("from") } : {}),
  ...(args.values.has("to-type") ? { toType: linkEntityTypeSchema.parse(args.values.get("to-type")) } : {}),
  ...(args.values.has("to") ? { toId: args.values.get("to") } : {}),
});

/** Handles early stateless commands (`setup`, `cleanup`, `meta`) without initializing `AdminService`. */
export async function runEarlyPmCommand(
  args: ParsedArgs,
  deps: CliDeps,
  emit: AdminCliHelpers["emit"],
  pluginRoot: string,
  adminUsageFn: () => string,
): Promise<number | null> {
  if (args.command === "setup") {
    const cliPath = path.join(pluginRoot, "bin", "notes.mjs");
    const bundledSkill = path.join(pluginRoot, "skills", "project-notes", "SKILL.md");
    const [cliExists, hasBundledSkill, paseoVersion, pkgMeta] = await Promise.all([
      stat(cliPath).then(s => s.isFile()).catch(() => false),
      stat(bundledSkill).then(s => s.isFile()).catch(() => false),
      promisify(execFile)("paseo", ["--version"], { env: deps.env as NodeJS.ProcessEnv, timeout: 4000 }).then(r => r.stdout.trim() || null).catch(() => null),
      readFile(path.join(pluginRoot, "paseo-plugin.json"), "utf8")
        .then(s => JSON.parse(s) as { requirements?: { paseo?: string; app?: string } })
        .catch((): { requirements?: { paseo?: string; app?: string } } => ({})),
    ]);
    const nodeVersion = process.versions.node, nodeOk = Number(nodeVersion.split(".")[0] ?? 0) >= 22;
    const installTarget = path.join(deps.env.HOME || homedir(), ".agents", "skills", "project-notes", "SKILL.md");
    let skillInstalled = false;
    if (args.flags.has("install-skill")) {
      if (!hasBundledSkill) throw new CliError(t("cli.adminBundledSkillMissing", { path: bundledSkill }));
      await mkdir(path.dirname(installTarget), { recursive: true });
      await copyFile(bundledSkill, installTarget);
      skillInstalled = true;
    }
    const manifest = getAdminSchemaManifest(), builtinThemes = [...UI_TOKEN_THEMES];
    const reqPaseo = pkgMeta.requirements?.paseo ?? ">=0.22.0", reqApp = pkgMeta.requirements?.app ?? ">=0.22.0";
    emit(
      formatSetupReport({
        pluginId: manifest.pluginId, pluginVersion: manifest.pluginVersion, nodeVersion, nodeOk,
        paseoVersion, reqPaseo, reqApp, cliPath, cliExists, hasBundledSkill, bundledSkill, skillInstalled, installTarget, builtinThemes,
      }),
      {
        pluginId: manifest.pluginId, pluginVersion: manifest.pluginVersion, pluginRoot, cliPath, cliExists,
        requirements: { node: ">=22", paseo: reqPaseo, app: reqApp },
        detected: { node: nodeVersion, nodeOk, paseo: paseoVersion },
        bundledSkill: hasBundledSkill ? bundledSkill : null,
        skillInstalledTo: skillInstalled ? installTarget : null,
        mcpConfig: { command: "node", args: [cliPath, "mcp"] },
        builtinThemes,
      },
    );
    return 0;
  }

  if (args.command === "cleanup") {
    const apply = args.flags.has("apply") && !args.flags.has("dry-run");
    const report = await runLegacyTaskCleanup(path.dirname(deps.store.dbPath), { dryRun: !apply, backup: !args.flags.has("no-backup") });
    emit([
      `cleanup (${report.dryRun ? "dry-run" : "applied"}): scanned=${report.scannedTasks} changed=${report.changedTasksCount} snapshots=${report.snapshotCleanedCount} strippedRefs=${report.strippedRefsCount} poolBackfilled=${report.poolBackfilledCount} repoBackfilled=${report.repoBackfilledCount} boards=${report.affectedBoards.length}`,
      ...(report.backupPath ? [`  backup: ${report.backupPath}`] : []),
    ].join("\n"), report);
    return 0;
  }

  if (args.command === "meta") {
    if (args.positionals[0] === "schema") {
      const m = getAdminSchemaManifest();
      emit(`plugin=${m.pluginId} version=${m.pluginVersion} schemaVersion=${m.schemaVersion} schemaHash=${m.schemaHash} tools=${m.agentTools.length} cli=${m.cliCommands.length}`, m);
    } else {
      deps.stdout(`${adminUsageFn()}\n`);
    }
    return 0;
  }
  return null;
}

async function runProjectCommand(args: ParsedArgs, { service, ctx, emit }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.query({ entity: "projects", query: args.values.get("query"), limit: 200 });
    emit(formatProjectRows(data.items as Array<{ id: string; name: string; color: string; repoIds: string[] }>), data);
  } else if (action === "show") {
    const id = reqArg(args.positionals[1] ?? args.values.get("id") ?? args.values.get("project") ?? args.values.get("pool"), "project show", "<projectId>");
    const data = await service.get({ entity: "project", id }, ctx);
    emit(formatJson(data), data);
  } else if (action === "create") {
    const { name: optName, color, repoIds } = optProjectAttrs(args);
    const name = reqArg(optName ?? args.positionals[1], "project create", "--name <name>");
    const data = await service.mutateProject({ action: "create", name, ...(color ? { color } : {}), ...(repoIds ? { repoIds } : {}) }, ctx) as { project?: { id: string; name: string } };
    emit(`Created project ${data.project?.id ?? ""} (${data.project?.name ?? name})`, data);
  } else if (action === "update") {
    const id = optId(args, "project update", "<projectId>");
    const { name, color, repoIds } = optProjectAttrs(args);
    emit(`Updated project ${id}`, await service.mutateProject({ action: "update", id, ...(name ? { name } : {}), ...(color ? { color } : {}), ...(repoIds !== undefined ? { repoIds } : {}) }, ctx));
  } else if (action === "delete") {
    const id = optId(args, "project delete", "<projectId>");
    emit(`Deleted project ${id}`, await service.mutateProject({ action: "delete", id }, ctx));
  } else if (action === "ensure-space") {
    const workspaceId = args.values.get("workspace") ?? args.positionals[1] ?? ctx.workspaceId ?? undefined;
    const poolId = args.values.has("pool") || args.values.has("project") ? nullableOption(args.values.get("pool") ?? args.values.get("project")) : undefined;
    const { name, color, repoIds } = optProjectAttrs(args);
    const reason = args.values.get("reason");
    const data = await service.mutateProject({
      action: "ensure_space", confidence: optParsed(args, "confidence", z.enum(["high", "low"])) ?? "high",
      ...(workspaceId ? { workspaceId } : {}), ...(poolId !== undefined ? { poolId } : {}),
      ...(name !== undefined ? { name } : {}), ...(color ? { color } : {}), ...(repoIds ? { repoIds } : {}), ...(reason !== undefined ? { reason } : {}),
    }, ctx) as { status?: string; poolId?: string | null; poolName?: string | null };
    emit(`Space project ${data.status ?? "updated"}: ${data.poolName ?? data.poolId ?? "(none)"}`, data);
  } else throw new CliError(t("cli.adminUnknownAction", { command: "project", action }));
  return 0;
}

async function runTaskCommand(args: ParsedArgs, { service, ctx, deps, emit, readBody }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls", v = (k: string) => args.values.get(k), has = (k: string) => args.values.has(k), f = (k: string) => args.flags.has(k);
  if (action === "ls" || action === "list") {
    const data = await service.query({
      entity: "tasks", projectId: v("pool") ?? v("project"), status: optParsed(args, "status", statusSchema),
      workType: optParsed(args, "work-type", workTypeSchema), workspaceId: v("workspace"), query: v("query"),
      includeDone: f("all") || f("include-done"), includeTrash: f("trash"), limit: has("limit") ? Number(v("limit")) : 50,
    });
    emit(formatTaskRows(data.items as Array<{ id: string; status: string; workType: string; title: string }>), data);
  } else if (action === "show") {
    const data = await service.get({ entity: "task", id: optId(args, "task show", "<taskId>"), include: ["links", ...(f("history") ? (["history"] as const) : [])] }, ctx);
    emit(formatJson(data), data);
  } else if (action === "create" || action === "add") {
    const title = reqArg(v("title") ?? args.positionals[1], "task create", "--title <title>");
    const data = await service.mutateTask({
      action: "create", title, body: (await readBody(args, deps)) ?? "", ...optPoolPatch(args),
      ...(has("parent") ? { parentId: v("parent")?.trim() || null } : {}),
      repoId: nullableOption(v("repo")), status: optParsed(args, "status", statusSchema) ?? "todo",
      workType: optParsed(args, "work-type", workTypeSchema) ?? "requirement",
      priority: f("high") ? "high" : (v("priority") as "normal" | "high" | undefined) ?? "normal",
      pinned: f("pinned"), due: v("due") ?? null, tags: splitCsv(v("tags")),
      ...(has("auto-summary") ? { autoSummary: v("auto-summary") } : {}),
      linkDesignIds: splitCsv(v("link-design")), ...(f("no-bind-space") ? { bindCurrentSpace: false } : {}),
      requestId: v("request-id"),
    }, ctx);
    emit(`Created task ${data.task?.id ?? ""}: ${data.task?.title ?? title}`, data);
  } else if (action === "status" || action === "done") {
    const id = optId(args, `task ${action}`, "<taskId>");
    const status = action === "done" ? "done" : statusSchema.parse(args.positionals[2] ?? v("status"));
    emit(`Task ${id} -> ${status}`, await service.mutateTask({
      action: "transition", id, status,
      ...(has("auto-summary") ? { autoSummary: v("auto-summary") } : {}), ...(f("force") ? { force: true } : {}), requestId: v("request-id"),
    }, ctx));
  } else if (action === "reparent") {
    const id = optId(args, "task reparent", "<taskId>");
    const mode = f("promote") ? "promote" : f("demote") ? "demote" : "set_parent";
    const parentId = f("no-parent") ? null : has("parent") ? (v("parent")?.trim() || null) : (mode === "set_parent" && args.positionals[2] !== undefined ? (args.positionals[2]!.trim() || null) : undefined);
    const targetSiblingId = v("target-sibling") ?? (mode === "demote" ? args.positionals[2] : undefined);
    const data = await service.mutateTask({
      action: "reparent", id, mode, ...(parentId !== undefined ? { parentId } : {}),
      ...(targetSiblingId !== undefined ? { targetSiblingId } : {}), requestId: v("request-id"),
    }, ctx) as { parentId?: string | null };
    emit(`Reparented task ${id} -> ${data.parentId ?? "(root)"}`, data);
  } else if (action === "fork-design") {
    const taskId = optId(args, "task fork-design", "<taskId>");
    const res = await forkDesignBranchForTask(
      { links: service.links, env: deps.env },
      {
        taskId,
        ...(has("design") ? { designId: v("design") } : {}),
        ...(has("branch") ? { branch: v("branch") } : {}),
        ...(has("from-version") ? { fromVersionId: v("from-version") } : {}),
        ...(has("label") ? { label: v("label") } : {}),
        ...(has("note") ? { note: v("note") } : {}),
      },
      "user",
    );
    emit(`Forked design ${res.designId} branch "${res.branch}" (${res.versionId}) for task ${res.taskId}`, res);
  } else if (action === "delete" || action === "restore") {
    const id = optId(args, `task ${action}`, "<taskId>");
    emit(`Task ${id} ${action}d`, await service.mutateTask({ action, id, requestId: v("request-id") }, ctx));
  } else if (action === "update") {
    const id = optId(args, "task update", "<taskId>"), body = await readBody(args, deps);
    emit(`Updated task ${id}`, await service.mutateTask({
      action: "update", id, ...optPoolPatch(args), ...optPinnedPatch(args),
      ...(has("title") ? { title: v("title") } : {}), ...(body !== undefined ? { body } : {}),
      ...(f("no-parent") ? { parentId: null } : has("parent") ? { parentId: v("parent")?.trim() || null } : {}),
      ...(has("repo") ? { repoId: nullableOption(v("repo")) } : {}),
      ...(has("status") ? { status: statusSchema.parse(v("status")) } : {}),
      ...(has("work-type") ? { workType: workTypeSchema.parse(v("work-type")) } : {}),
      ...(has("auto-summary") ? { autoSummary: v("auto-summary") } : {}),
      ...(f("high") ? { priority: "high" } : f("normal") ? { priority: "normal" } : {}),
      ...(has("due") ? { due: v("due") || null } : f("no-due") ? { due: null } : {}),
      ...(has("tags") ? { tags: splitCsv(v("tags")) } : {}), ...(f("force") ? { force: true } : {}), requestId: v("request-id"),
    }, ctx));
  } else throw new CliError(t("cli.adminUnknownAction", { command: "task", action }));
  return 0;
}

async function runIdeaCommand(args: ParsedArgs, { service, ctx, deps, emit, readBody }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls", v = (k: string) => args.values.get(k);
  if (action === "ls" || action === "list") {
    const data = await service.query({ entity: "ideas", projectId: v("pool") ?? v("project"), query: v("query"), includeTrash: args.flags.has("trash"), limit: args.values.has("limit") ? Number(v("limit")) : 50 });
    emit(formatIdeaRows(data.items as Array<{ id: string; title: string }>), data);
  } else if (action === "show") {
    const data = await service.get({ entity: "idea", id: optId(args, "idea show", "<ideaId>") }, ctx);
    emit(formatJson(data), data);
  } else if (action === "add" || action === "create") {
    const title = reqArg(v("title") ?? args.positionals[1], "idea add", "--title <title>");
    const data = await service.mutateIdeaPrompt({
      action: "idea_create", title, body: (await readBody(args, deps)) ?? "",
      projectId: nullableOption(v("pool") ?? v("project")), priority: args.flags.has("high") ? "high" : "normal",
      pinned: args.flags.has("pinned"), tags: splitCsv(v("tags")), requestId: v("request-id"),
    }, ctx);
    emit(`Created idea ${data.idea!.id}: ${data.idea!.title}`, data);
  } else if (action === "archive") {
    const id = optId(args, "idea archive", "<ideaId>");
    emit(`Archived idea ${id}`, await service.mutateIdeaPrompt({ action: "idea_archive", id }, ctx));
  } else if (action === "to-task") {
    const id = optId(args, "idea to-task", "<ideaId>");
    const data = await service.mutateIdeaPrompt({
      action: "idea_to_task", id, ...optPoolPatch(args), workType: optParsed(args, "work-type", workTypeSchema) ?? "requirement", keepIdea: args.flags.has("keep-idea"),
    }, ctx);
    emit(`Promoted idea ${id} -> task ${data.task?.id ?? ""}`, data);
  } else if (action === "to-design") {
    const id = optId(args, "idea to-design", "<ideaId>");
    const data = await service.mutateIdeaPrompt({
      action: "idea_to_design", id, archetype: optParsed(args, "archetype", designArchetypeSchema) ?? "diagram",
      slug: v("slug"), ...optPoolPatch(args), bindCurrentSpace: !args.flags.has("no-bind-space"), keepIdea: args.flags.has("keep-idea"),
    }, ctx);
    emit(`Promoted idea ${id} -> design ${data.design?.designId ?? ""}`, data);
  } else throw new CliError(t("cli.adminUnknownAction", { command: "idea", action }));
  return 0;
}

async function runPromptCommand(args: ParsedArgs, { service, ctx, deps, emit, readBody }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls", v = (k: string) => args.values.get(k);
  if (action === "ls" || action === "list") {
    const data = await service.query({ entity: "prompts", query: v("query"), limit: 100 });
    emit(formatPromptRows(data.items as Array<{ id: string; title: string }>), data);
  } else if (action === "show") {
    const data = await service.get({ entity: "prompt", id: optId(args, "prompt show", "<promptId>") }, ctx);
    emit(formatJson(data), data);
  } else if (action === "create" || action === "add") {
    const title = reqArg(v("title") ?? args.positionals[1], "prompt create", "--title <title>");
    const data = await service.mutateIdeaPrompt({
      action: "prompt_create", title, body: (await readBody(args, deps)) ?? "", tags: splitCsv(v("tags")),
      pinned: args.flags.has("pinned"), requestId: v("request-id"),
    }, ctx);
    emit(`Created prompt ${data.prompt!.id}: ${data.prompt!.title}`, data);
  } else if (action === "update") {
    const id = optId(args, "prompt update", "<promptId>"), body = await readBody(args, deps);
    emit(`Updated prompt ${id}`, await service.mutateIdeaPrompt({
      action: "prompt_update", id, ...optPinnedPatch(args),
      ...(args.values.has("title") ? { title: v("title") } : {}), ...(body !== undefined ? { body } : {}),
      ...(args.values.has("tags") ? { tags: splitCsv(v("tags")) } : {}),
    }, ctx));
  } else if (action === "render") {
    const data = await service.mutateIdeaPrompt({ action: "prompt_render", id: optId(args, "prompt render", "<promptId>"), vars: parseVars(args.multiValues.get("var")) }, ctx);
    emit(data.rendered ?? "", data);
  } else if (action === "delete") {
    const id = optId(args, "prompt delete", "<promptId>");
    emit(`Deleted prompt ${id}`, await service.mutateIdeaPrompt({ action: "prompt_delete", id }, ctx));
  } else throw new CliError(t("cli.adminUnknownAction", { command: "prompt", action }));
  return 0;
}

async function runSpaceCommand(args: ParsedArgs, { service, ctx, emit }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.query({ entity: "spaces", includeArchived: args.flags.has("all") || args.flags.has("include-archived"), limit: 100 }, ctx);
    emit(formatSpaceRows(data.items as Array<{ workspaceId: string; title: string; taskIds: string[]; designIds: string[] }>), data);
  } else if (action === "show") {
    const id = reqArg(args.positionals[1] ?? args.values.get("workspace") ?? ctx.workspaceId ?? undefined, "space show", "<workspaceId>");
    const data = await service.get({ entity: "space", id, include: ["links"] }, ctx);
    emit(formatJson(data), data);
  } else if (action === "sync-designs") {
    const workspaceId = args.positionals[1] ?? args.values.get("workspace"), taskId = args.positionals[2] ?? args.values.get("task");
    if (!workspaceId || !taskId) throw new CliError(t("cli.adminRequires", { command: "space sync-designs", arg: "<workspaceId> <taskId>" }));
    const data = await service.mutateLink({ action: "sync_space_to_task", workspaceId, taskId, role: optParsed(args, "role", linkRoleSchema) ?? "primary" }, ctx) as { syncedDesignIds: string[] };
    emit(`Synced ${data.syncedDesignIds.length} design(s) from ${workspaceId} to ${taskId}`, data);
  } else throw new CliError(t("cli.adminUnknownAction", { command: "space", action }));
  return 0;
}

async function runLinkCommand(args: ParsedArgs, { service, ctx, emit }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "ls";
  if (action === "ls" || action === "list") {
    const data = await service.mutateLink({ action: "list", ...parseLinkFilter(args) }, ctx) as { total: number; edges: LinkEdge[] };
    emit(formatLinkRows(data.edges), data);
  } else if (action === "add") {
    const relation = linkRelationSchema.parse(args.values.get("relation")), fromId = args.values.get("from"), toId = args.values.get("to");
    if (!fromId || !toId) throw new CliError(t("cli.adminRequires", { command: "link add", arg: "--relation <rel> --from <id> --to <id>" }));
    const defaults = LINK_RELATION_ENDPOINTS[relation], role = optParsed(args, "role", linkRoleSchema);
    emit(`Linked ${relation}: ${fromId} -> ${toId}`, await service.mutateLink({
      action: "link", relation, fromId, toId, ...(role ? { role } : {}),
      fromType: optParsed(args, "from-type", linkEntityTypeSchema) ?? defaults.from,
      toType: optParsed(args, "to-type", linkEntityTypeSchema) ?? defaults.to,
    }, ctx));
  } else if (action === "rm" || action === "remove" || action === "unlink") {
    const data = await service.mutateLink({ action: "unlink", ...parseLinkFilter(args) }, ctx) as { removed: number };
    emit(`Removed ${data.removed} link(s)`, data);
  } else throw new CliError(t("cli.adminUnknownAction", { command: "link", action }));
  return 0;
}

async function runEntityCommand(args: ParsedArgs, { deps, emit }: AdminCommandContext): Promise<number> {
  const action = args.positionals[0] ?? "search";
  const projection = new EntityNodeProjection({ env: deps.env });
  const poolId = args.values.get("pool") ?? args.values.get("project") ?? null;
  if (action === "search") {
    const query = args.values.get("query") ?? args.positionals[1] ?? "";
    const rawKinds = args.values.get("kinds") ? splitCsv(args.values.get("kinds")) : undefined;
    const kinds = rawKinds?.length ? rawKinds.map(k => entityNodeKindSchema.parse(k)) : undefined;
    const limit = args.values.has("limit") ? z.coerce.number().int().min(1).max(100).parse(args.values.get("limit")) : 40;
    const res = await projection.search({ query, ...(kinds ? { kinds } : {}), ...(poolId ? { poolId } : {}), limit });
    const lines = res.items.length
      ? res.items.map(n => `[${n.kind}] ${n.uid}\t${n.status}\t${n.title}`)
      : [`No entities matching "${query}" (${res.tookMs}ms)`];
    emit(lines.join("\n"), res);
    return 0;
  }
  if (action === "backlinks") {
    const uid = reqArg(args.positionals[1] ?? args.values.get("uid"), "entity backlinks", "<uid>");
    const res = await projection.getBacklinks(uid);
    const lines = [
      `${res.node ? `[${res.node.kind}] ${res.node.title}` : uid} (in=${res.incoming.length}, out=${res.outgoing.length})`,
      ...res.incoming.map(e => `  <- [${e.edge.relation}] ${e.node.uid} ${e.node.title}`),
      ...res.outgoing.map(e => `  -> [${e.edge.relation}] ${e.node.uid} ${e.node.title}`),
    ];
    emit(lines.join("\n"), res);
    return 0;
  }
  if (action === "graph") {
    const focusUid = args.values.get("focus") ?? args.positionals[1] ?? null;
    const maxNodes = args.values.has("limit") ? z.coerce.number().int().min(10).max(400).parse(args.values.get("limit")) : 240;
    const res = await projection.getGraph({
      ...(focusUid ? { focusUid } : {}),
      ...(poolId ? { poolId } : {}),
      includeArchived: args.flags.has("all") || args.flags.has("include-archived"),
      maxNodes,
    });
    emit(
      `Entity graph: nodes=${res.nodes.length}, edges=${res.edges.length} (tasks=${res.trees.tasks.length}, spaces=${res.trees.spaces.length}, designs=${res.trees.designs.length})`,
      res,
    );
    return 0;
  }
  if (action === "timeline") {
    const uid = args.values.get("uid") ?? args.positionals[1] ?? null;
    const limit = args.values.has("limit") ? z.coerce.number().int().min(1).max(120).parse(args.values.get("limit")) : 40;
    const res = await projection.getTimeline({ ...(uid ? { uid } : {}), ...(poolId ? { poolId } : {}), limit });
    const lines = res.items.length
      ? res.items.map(ev => `${ev.timestamp.slice(0, 19).replace("T", " ")}\t[${ev.actor}${ev.locked ? ":locked" : ""}]\t${ev.eventType}\t${ev.title}`)
      : ["No activity events"];
    emit(lines.join("\n"), res);
    return 0;
  }
  if (action === "reconcile") {
    const res = await projection.reconcileConsistency();
    emit(
      `Entity reconcile (${res.ok ? "PASS" : "FAIL"}): fts=${res.ftsCount} meta=${res.metaCount} edges=${res.edgeCount} issues=${res.issues.length}`,
      res,
    );
    return res.ok ? 0 : 1;
  }
  if (action === "portfolio") {
    const pv = new PortfolioViewsService({ entityNodeProjection: projection, env: deps.env });
    const res = await pv.buildPortfolioRollup({ includeUnassigned: !args.flags.has("no-unassigned") });
    const lines = [
      `Portfolio (${res.summary.totalProjects} projects: blocked=${res.summary.blockedProjects}, at_risk=${res.summary.atRiskProjects}, healthy=${res.summary.healthyProjects}, blockingDecisions=${res.summary.totalBlockingDecisions}, evidence=${res.summary.totalEvidence})`,
      ...res.projects.map(p => `  [${p.health}] ${p.poolName}: tasks=${p.taskCounts.done}/${p.taskCounts.total} (${p.taskCounts.completionRate}%), designs=${p.designCounts.total}, blocking=${p.blockingDecisions.length}, evidence=${p.evidenceCount}`),
    ];
    emit(lines.join("\n"), res);
    return 0;
  }
  if (action === "views") {
    const pv = new PortfolioViewsService({ entityNodeProjection: projection, env: deps.env });
    const sub = args.positionals[1] ?? "list";
    if (sub === "list" || sub === "ls") {
      const views = pv.listViews();
      emit(views.map(item => `[${item.layout}] ${item.id}\t${item.name}${item.builtin ? " (builtin)" : ""}`).join("\n"), { views });
      return 0;
    }
    if (sub === "save") {
      const name = reqArg(args.values.get("name") ?? args.positionals[2], "entity views save", "--name <name>");
      const layout = savedViewLayoutSchema.parse(args.values.get("layout") ?? "list");
      const rawKinds = args.values.get("kinds") ? splitCsv(args.values.get("kinds")) : undefined;
      const kinds = rawKinds?.length ? rawKinds.map(k => entityNodeKindSchema.parse(k)) : undefined;
      const statuses = args.values.get("statuses") ? splitCsv(args.values.get("statuses")) : undefined;
      const tags = args.values.get("tags") ? splitCsv(args.values.get("tags")) : undefined;
      const poolIds = poolId ? [poolId] : undefined;
      const query = args.values.get("query");
      const view = await pv.saveView({
        ...(args.values.has("id") ? { id: args.values.get("id") } : {}),
        name,
        layout,
        pinned: args.flags.has("pinned"),
        filters: {
          ...(kinds ? { kinds } : {}),
          ...(statuses ? { statuses } : {}),
          ...(tags ? { tags } : {}),
          ...(poolIds ? { poolIds } : {}),
          ...(query ? { query } : {}),
        },
      });
      emit(`Saved view ${view.id} (${view.name}, layout=${view.layout})`, { view });
      return 0;
    }
    if (sub === "delete" || sub === "rm") {
      const id = reqArg(args.positionals[2] ?? args.values.get("id"), "entity views delete", "<viewId>");
      const deleted = await pv.deleteView(id);
      emit(deleted ? `Deleted view ${id}` : `View ${id} not found`, { ok: true, deleted });
      return 0;
    }
    if (sub === "query") {
      const viewId = args.values.get("id") ?? args.positionals[2];
      const layout = args.values.has("layout") ? savedViewLayoutSchema.parse(args.values.get("layout")) : undefined;
      const rawKinds = args.values.get("kinds") ? splitCsv(args.values.get("kinds")) : undefined;
      const kinds = rawKinds?.length ? rawKinds.map(k => entityNodeKindSchema.parse(k)) : undefined;
      const statuses = args.values.get("statuses") ? splitCsv(args.values.get("statuses")) : undefined;
      const tags = args.values.get("tags") ? splitCsv(args.values.get("tags")) : undefined;
      const poolIds = poolId ? [poolId] : undefined;
      const query = args.values.get("query");
      const limit = args.values.has("limit") ? z.coerce.number().int().min(1).max(200).parse(args.values.get("limit")) : 120;
      const res = await pv.queryView({
        ...(viewId ? { viewId } : {}),
        ...(layout ? { layout } : {}),
        filters: {
          ...(kinds ? { kinds } : {}),
          ...(statuses ? { statuses } : {}),
          ...(tags ? { tags } : {}),
          ...(poolIds ? { poolIds } : {}),
          ...(query ? { query } : {}),
        },
        limit,
      });
      emit(`View (${res.layout}): ${res.total} item(s), ${res.lanes.length} lane(s), ${res.edges.length} edge(s)`, res);
      return 0;
    }
    throw new CliError(t("cli.adminUnknownAction", { command: "entity views", action: sub }));
  }
  throw new CliError(t("cli.adminUnknownAction", { command: "entity", action }));
}

const PM_DISPATCH: Record<string, (args: ParsedArgs, ctx: AdminCommandContext) => Promise<number>> = {
  project: runProjectCommand, task: runTaskCommand, idea: runIdeaCommand,
  prompt: runPromptCommand, space: runSpaceCommand, link: runLinkCommand,
  entity: runEntityCommand,
};

export async function runPmCommand(args: ParsedArgs, commandCtx: AdminCommandContext): Promise<number | null> {
  const { service, ctx, deps, emit, launchTaskIdsForWorkspace } = commandCtx;
  if (args.command === "overview") {
    const data = await service.overview({ scope: (args.values.get("scope") as "context" | "all" | undefined) ?? "context", ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}) }, ctx);
    emit(formatJson(data), data);
    return 0;
  }
  if (args.command === "doctor") {
    const report = runDataDoctor(deps.env);
    emit(formatDoctorReport(report), report);
    return report.passed ? 0 : 1;
  }
  if (args.command === "migrate") {
    const data = await service.migrateHistoricalData({ dryRun: !(args.flags.has("apply") && !args.flags.has("dry-run")) });
    emit(`migrate (${data.dryRun ? "dry-run" : "applied"}): scanned=${data.scannedDesigns} linksAdded=${data.linksAdded} tasksPoolBackfilled=${data.tasksPoolBackfilled} duplicates=${data.duplicatesArchived.length} orphaned=${data.orphanedDesigns.length}`, data);
    return 0;
  }
  const handler = PM_DISPATCH[args.command];
  if (handler) return handler(args, commandCtx);
  if (args.command === "reconcile") {
    const dryRun = args.flags.has("dry-run") || !args.flags.has("apply"), workspaceId = args.values.get("workspace");
    const reconciler = new StateReconciler({ boards: service.boards, taxonomy: service.taxonomy, links: service.links, launchTaskIdsForWorkspace, env: deps.env });
    const report = workspaceId ? await reconciler.reconcileWorkspace({ workspaceId, trigger: "manual", dryRun }) : await reconciler.reconcileAll({ dryRun });
    emit(formatReconcileReport(dryRun, report), report);
    return 0;
  }
  return null;
}
