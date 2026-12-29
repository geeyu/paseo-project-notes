import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Command } from "commander";
import { z } from "zod";
import { AdminService, getAdminSchemaManifest } from "./admin-service";
import { runMcpStdio } from "./mcp-stdio";
import { StateReconciler } from "./reconciler";
import { pluginDataRoot } from "./store";
import { CliError, type CliDeps, type ParsedArgs } from "./cli";
import { LINK_RELATION_ENDPOINTS, linkEntityTypeSchema, linkRelationSchema, linkRoleSchema } from "../shared/links";
import { designArchetypeSchema, designLifecycleStateSchema } from "../shared/canvas/design";
import { UI_TOKEN_THEMES, uiTokenThemeSchema } from "../shared/admin-contract";
import { statusSchema, workTypeSchema } from "../shared/schema";
import { poolColorSchema } from "../shared/taxonomy-schema";
import { t } from "../shared/text";

export interface CliOptionSpec {
  readonly values?: readonly string[];
  readonly multiValues?: readonly string[];
  readonly flags?: readonly string[];
}

export interface CliSubcommandSpec extends CliOptionSpec {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly subcommands?: readonly CliSubcommandSpec[];
  readonly defaultSubcommand?: string;
}

export const ADMIN_COMMAND_SPECS: readonly CliSubcommandSpec[] = [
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
        values: ["slug", "title", "archetype", "theme", "body", "body-file", "pool", "project", "task", "workspace"],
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

/** Registers every admin command and its scoped subcommand options onto a root Commander `Command`. */
export function registerAdminCommands(
  program: Command,
  attach: (parent: Command, spec: CliSubcommandSpec, handler: (args: ParsedArgs) => Promise<void> | void) => void,
  onAdminAction: (args: ParsedArgs) => Promise<void> | void,
): void {
  for (const spec of ADMIN_COMMAND_SPECS) {
    attach(program, spec, onAdminAction);
  }
}

export const ADMIN_COMMANDS = new Set([
  "overview",
  "project",
  "task",
  "idea",
  "prompt",
  "design",
  "space",
  "link",
  "migrate",
  "reconcile",
  "meta",
  "setup",
  "mcp",
]);

export const ADMIN_VALUE_OPTIONS = [
  "scope",
  "workspace",
  "name",
  "color",
  "repos",
  "pool",
  "work-type",
  "repo",
  "link-design",
  "archetype",
  "task",
  "relation",
  "from-type",
  "from",
  "to-type",
  "to",
  "role",
  "var",
  "reason",
  "lifecycle",
  "query",
  "design",
  "theme",
  "commit",
  "branch",
  "summary",
  "parent",
  "target-sibling",
  "auto-summary",
  "confidence",
] as const;

export const ADMIN_FLAG_OPTIONS = [
  "dry-run",
  "apply",
  "unlinked",
  "include-done",
  "include-archived",
  "keep-idea",
  "no-bind-space",
  "install-skill",
  "done",
  "promote",
  "demote",
  "no-parent",
  "force",
] as const;

const THEME_LIST = UI_TOKEN_THEMES.join("|");

const SUBCOMMAND_HELP: Record<string, string> = {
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
  design: `Usage: notes design <ls|show|create|check|submit-review|start-revision|implementing|delivered|archive|unarchive|rename|share> [options]
  ls [--project <poolId>] [--lifecycle drafting|in_review|approved|implementing|delivered|revising] [--archetype diagram|spec|ui] [--task <id>] [--workspace <id>] [--unlinked] [--all|--include-archived] [--query <text>] [--json]
  show <designId|slug> [--json]
  create --slug <slug> --title <title> [--archetype diagram|spec|ui] [--theme ${THEME_LIST}] [--project <poolId>] [--task id1,id2] [--no-bind-space] [--json]
  check <designId|slug> [--json]
  submit-review|start-revision|implementing|delivered|archive|unarchive <designId|slug> [--reason <text>] [--commit <sha>] [--branch <name>] [--task <id>] [--summary <text>] [--force] [--json]
  rename <designId|slug> --title <title> [--json]
  share <designId|slug> [--title <t>] [--local] [--host <ip>] [--port <p>] [--json]
  share list [--json]
  share stop <exportId> [--json]`,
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

export function adminUsage(): string {
  return t("cli.adminUsage", { themes: THEME_LIST });
}

export function adminSubcommandUsage(command: string): string {
  return SUBCOMMAND_HELP[command] ?? adminUsage();
}

import type { BoardProject } from "../shared/schema";
import type { LinkEdge } from "../shared/links";

const LAUNCH_JOURNAL_FILE = /^[a-zA-Z0-9_-]{8,100}\.json$/;
const MAX_LAUNCH_JOURNAL_BYTES = 64 * 1024;

/** Read-only scan of `launches/*.json` for CLI AdminService & StateReconciler (keeps zero `@getpaseo/*` deps). */
async function readLaunchTaskIdsForWorkspace(
  env: Record<string, string | undefined>,
  workspaceId: string,
): Promise<string[]> {
  const wsId = workspaceId.trim();
  if (!wsId) return [];
  const launchesDir = path.join(pluginDataRoot(env), "launches");
  let names: string[];
  try {
    names = (await readdir(launchesDir)).filter(name => LAUNCH_JOURNAL_FILE.test(name));
  } catch {
    return [];
  }
  const taskIds = new Set<string>();
  for (const name of names) {
    const full = path.join(launchesDir, name);
    try {
      const info = await stat(full);
      if (!info.isFile() || info.size > MAX_LAUNCH_JOURNAL_BYTES) continue;
      const parsed = JSON.parse(await readFile(full, "utf8")) as { workspaceId?: unknown; itemId?: unknown };
      if (parsed.workspaceId === wsId && typeof parsed.itemId === "string" && parsed.itemId.trim()) {
        taskIds.add(parsed.itemId.trim());
      }
    } catch {
      /* skip unreadable or malformed launch journals */
    }
  }
  return [...taskIds];
}

function nullableOption(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function loadLivePaseoWorkspaces(env: Record<string, string | undefined>, repos: BoardProject[]) {
  try {
    const { stdout } = await promisify(execFile)("paseo", ["workspace", "ls", "--json"], {
      env: env as NodeJS.ProcessEnv,
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    const parsed: unknown = JSON.parse(stdout);
    const rawList: unknown[] = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown }).entries))
        ? (parsed as { entries: unknown[] }).entries
        : (parsed && typeof parsed === "object" && Array.isArray((parsed as { workspaces?: unknown }).workspaces))
          ? (parsed as { workspaces: unknown[] }).workspaces
          : [];
    const repoIdByName = new Map(repos.map(r => [r.name, r.id]));
    const repoByPathPrefix = repos.filter(r => r.path).sort((a, b) => b.path.length - a.path.length);
    const out: Array<{ workspaceId: string; projectId: string | null; name: string | null; cwd: string; status: string | null }> = [];
    for (const rawRow of rawList) {
      if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) continue;
      const row = rawRow as Record<string, unknown>;
      if (row.archivedAt || row.archivingAt || row.internal === true || row.status === "archived") continue;
      const workspaceId =
        (typeof row.workspaceId === "string" && row.workspaceId.trim())
        || (typeof row.id === "string" && row.id.trim())
        || "";
      if (!workspaceId) continue;
      const cwd =
        (typeof row.cwd === "string" && row.cwd.trim())
        || (typeof row.workspaceDirectory === "string" && row.workspaceDirectory.trim())
        || (typeof row.directory === "string" && row.directory.trim())
        || "";
      const explicitProjectId = typeof row.projectId === "string" && row.projectId.trim() ? row.projectId.trim() : null;
      const projectName = typeof row.project === "string" && row.project.trim() ? row.project.trim() : null;
      const normalizedCwd = cwd ? path.resolve(cwd) : "";
      const matchedRepoId = explicitProjectId
        ?? (projectName ? repoIdByName.get(projectName) ?? null : null)
        ?? (normalizedCwd
          ? repoByPathPrefix.find(r => {
              const repoRoot = path.resolve(r.path);
              return normalizedCwd === repoRoot || normalizedCwd.startsWith(repoRoot + path.sep);
            })?.id ?? null
          : null);
      const name =
        (typeof row.title === "string" && row.title.trim())
        || (typeof row.name === "string" && row.name.trim())
        || null;
      const status = typeof row.status === "string" && row.status.trim() ? row.status.trim() : null;
      out.push({
        workspaceId,
        projectId: matchedRepoId,
        name,
        cwd,
        status,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function splitCsv(raw: string | undefined): string[] {
  return raw ? raw.split(",").map(s => s.trim()).filter(Boolean) : [];
}

function parseVars(entries: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!entries?.length) return out;
  for (const raw of entries) {
    // Support both repeated `--var a=1 --var b=2` and legacy `--var a=1,b=2` without breaking commas inside values.
    const parts = raw.split(/,(?=[A-Za-z0-9_.-]+\s*=)/);
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      out[part.slice(0, eq).trim()] = part.slice(eq + 1);
    }
  }
  return out;
}

export async function runAdminCli(
  args: ParsedArgs,
  deps: CliDeps,
  helpers: {
    emit: (human: string, data: unknown) => void;
    readBody: (args: ParsedArgs, deps: CliDeps) => Promise<string | undefined>;
  },
): Promise<number> {
  const { emit, readBody } = helpers;

  if (args.flags.has("help") || args.positionals[0] === "help") {
    deps.stdout(`${adminSubcommandUsage(args.command)}\n`);
    return 0;
  }

  if (args.command === "setup") {
    const cliEntry = fileURLToPath(import.meta.url);
    const pluginRoot = path.resolve(path.dirname(cliEntry), "..");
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
    const lines = [
      `Project Notes (${manifest.pluginId} v${manifest.pluginVersion}) — Environment & Setup`,
      `  Node.js:       ${process.versions.node} (${nodeOk ? "OK, requires >=22" : "UPGRADE REQUIRED: >=22"})`,
      `  Paseo CLI:     ${paseoVersion ?? "not found on PATH"} (requires Daemon ${reqPaseo}, App ${reqApp})`,
      `  CLI Binary:    ${cliPath}${cliExists ? "" : " (missing — run `npm run build`)"}`,
      `  Bundled Skill: ${hasBundledSkill ? bundledSkill : "missing"}`,
      ...(skillInstalled ? [`  Skill Copied:  ${installTarget}`] : hasBundledSkill ? [`  Install Skill: node "${data.cliPath}" setup --install-skill`] : []),
      `  MCP Server:    node "${data.cliPath}" mcp`,
      `  Preset Themes: ${data.builtinThemes.join(", ")}`,
    ];
    emit(lines.join("\n"), data);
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
    deps.stdout(`${adminUsage()}\n`);
    return 0;
  }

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

  if (args.command === "overview") {
    const scope = (args.values.get("scope") as "context" | "all" | undefined) ?? "context";
    const data = await service.overview({ scope, ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}) }, ctx);
    emit(JSON.stringify(data, null, 2), data);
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

  if (args.command === "project") {
    const action = args.positionals[0] ?? "ls";
    if (action === "ls" || action === "list") {
      const data = await service.query({ entity: "projects", query: args.values.get("query"), limit: 200 });
      const lines = (data.items as Array<{ id: string; name: string; color: string; repoIds: string[] }>)
        .map(p => `${p.id}\t${p.name}\t${p.color}\trepos=${p.repoIds.length}`);
      emit(lines.join("\n") || t("cli.adminNoProjects"), data);
      return 0;
    }
    if (action === "show") {
      const id = args.positionals[1] ?? args.values.get("id") ?? args.values.get("project") ?? args.values.get("pool");
      if (!id) throw new CliError(t("cli.adminRequires", { command: "project show", arg: "<projectId>" }));
      const data = await service.get({ entity: "project", id }, ctx);
      emit(JSON.stringify(data, null, 2), data);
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

  if (args.command === "task") {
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
      const lines = (data.items as Array<{ id: string; status: string; workType: string; title: string }>)
        .map(item => `${item.id}\t${item.status}\t${item.workType}\t${item.title}`);
      emit(lines.join("\n") || t("cli.adminNoTasks"), data);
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
      emit(JSON.stringify(data, null, 2), data);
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

  if (args.command === "idea") {
    const action = args.positionals[0] ?? "ls";
    if (action === "ls" || action === "list") {
      const data = await service.query({
        entity: "ideas",
        projectId: args.values.get("pool") ?? args.values.get("project"),
        query: args.values.get("query"),
        includeTrash: args.flags.has("trash"),
        limit: args.values.has("limit") ? Number(args.values.get("limit")) : 50,
      });
      const lines = (data.items as Array<{ id: string; title: string }>).map(i => `${i.id}\t${i.title}`);
      emit(lines.join("\n") || t("cli.adminNoIdeas"), data);
      return 0;
    }
    if (action === "show") {
      const id = args.positionals[1] ?? args.values.get("id");
      if (!id) throw new CliError(t("cli.adminRequires", { command: "idea show", arg: "<ideaId>" }));
      const data = await service.get({ entity: "idea", id }, ctx);
      emit(JSON.stringify(data, null, 2), data);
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

  if (args.command === "prompt") {
    const action = args.positionals[0] ?? "ls";
    if (action === "ls" || action === "list") {
      const data = await service.query({ entity: "prompts", query: args.values.get("query"), limit: 100 });
      const lines = (data.items as Array<{ id: string; title: string }>).map(p => `${p.id}\t${p.title}`);
      emit(lines.join("\n") || t("cli.adminNoPrompts"), data);
      return 0;
    }
    if (action === "show") {
      const id = args.positionals[1] ?? args.values.get("id");
      if (!id) throw new CliError(t("cli.adminRequires", { command: "prompt show", arg: "<promptId>" }));
      const data = await service.get({ entity: "prompt", id }, ctx);
      emit(JSON.stringify(data, null, 2), data);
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

  if (args.command === "design") {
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
      const lines = (data.items as Array<{ designId: string; archetype: string; lifecycleState: string; title: string }>)
        .map(d => `${d.designId}\t${d.archetype}\t${d.lifecycleState}\t${d.title}`);
      emit(lines.join("\n") || t("cli.adminNoDesigns"), data);
      return 0;
    }
    if (action === "show") {
      const id = args.positionals[1] ?? args.values.get("design") ?? args.values.get("slug");
      if (!id) throw new CliError(t("cli.adminRequires", { command: "design show", arg: "<designId|slug>" }));
      const data = await service.get({ entity: "design", id }, ctx);
      emit(JSON.stringify(data, null, 2), data);
      return 0;
    }
    if (action === "create") {
      const slug = args.values.get("slug") ?? args.positionals[1];
      const title = args.values.get("title") ?? slug;
      if (!slug || !title) throw new CliError(t("cli.adminRequires", { command: "design create", arg: "--slug <slug> --title <title>" }));
      const archetype = args.values.has("archetype") ? designArchetypeSchema.parse(args.values.get("archetype")) : "diagram";
      const theme = args.values.has("theme") ? uiTokenThemeSchema.parse(args.values.get("theme")) : undefined;
      const taskIds = splitCsv(args.values.get("task"));
      const data = await service.createDesign({
        slug,
        title,
        archetype,
        ...(theme ? { theme } : {}),
        description: await readBody(args, deps),
        projectId: nullableOption(args.values.get("pool") ?? args.values.get("project")),
        taskIds,
        bindCurrentSpace: !args.flags.has("no-bind-space"),
        artboards: [{ id: "main", title, width: 1440, layout: archetype === "diagram" ? "diagram" : "flow" }],
      }, ctx);
      emit(`Created design ${data.designId} at ${data.directory}`, data);
      return 0;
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
        const lines = data.exports.length
          ? data.exports.map(item => `${item.id}\t${item.status}\t${item.scope}\t${item.title}\t${item.url ?? ""}`)
          : [t("cli.adminNoShares")];
        emit(lines.join("\n"), data);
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

  if (args.command === "space") {
    const action = args.positionals[0] ?? "ls";
    if (action === "ls" || action === "list") {
      const data = await service.query({ entity: "spaces", includeArchived: args.flags.has("all") || args.flags.has("include-archived"), limit: 100 }, ctx);
      const lines = (data.items as Array<{ workspaceId: string; title: string; taskIds: string[]; designIds: string[] }>)
        .map(s => `${s.workspaceId}\t${s.title}\ttasks=${s.taskIds.length}\tdesigns=${s.designIds.length}`);
      emit(lines.join("\n") || t("cli.adminNoSpaces"), data);
      return 0;
    }
    if (action === "show") {
      const id = args.positionals[1] ?? args.values.get("workspace") ?? ctx.workspaceId ?? undefined;
      if (!id) throw new CliError(t("cli.adminRequires", { command: "space show", arg: "<workspaceId>" }));
      const data = await service.get({ entity: "space", id, include: ["links"] }, ctx);
      emit(JSON.stringify(data, null, 2), data);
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

  if (args.command === "link") {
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
      const lines = data.edges.map(e => `${e.relation}\t${e.fromType}:${e.fromId} -> ${e.toType}:${e.toId}${e.role ? ` (${e.role})` : ""}`);
      emit(lines.join("\n") || t("cli.adminNoLinks"), data);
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
    const header = `${dryRun ? "[DRY-RUN] " : ""}Reconcile (${report.scope}): checked ${report.checkedTasks} task(s), ${report.checkedDesigns} design(s) -> ${report.changedCount} change(s)`;
    const lines = [
      header,
      ...report.actions.map(a => `  [${a.entity}:${a.action}] ${a.id} (${a.title})${a.from || a.to ? ` ${a.from ?? ""} -> ${a.to ?? ""}` : ""} — ${a.reason}`),
    ];
    emit(lines.join("\n"), report);
    return 0;
  }

  throw new CliError(t("cli.adminUnknownCommand", { command: args.command }));
}
