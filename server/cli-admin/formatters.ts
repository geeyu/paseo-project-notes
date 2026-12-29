import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Command } from "commander";
import { UI_TOKEN_THEMES } from "../../shared/admin-contract";
import type { LinkEdge } from "../../shared/links";
import type { BoardProject } from "../../shared/schema";
import { t } from "../../shared/text";
import type { AdminService } from "../admin-service";
import { pluginDataRoot, type BoardStore } from "../store";

export class CliError extends Error {
  constructor(message: string, readonly exitCode = 2) {
    super(message);
  }
}

export interface ReportCliDeps {
  /** 数据根，默认 `$PASEO_HOME/plugin-data/paseo-project-notes`。 */
  root?: string;
  /** 测试用：替代真实的子进程启动，返回实际监听的 host/port。 */
  ensureHub?: (options: { root: string; host: string; port?: number }) => Promise<{ host: string; port: number; reused?: boolean }>;
  stopHub?: (root: string) => Promise<void>;
}

export interface BoardWorkspace { workspaceId?: string; projectId: string | null; cwd: string }

export interface CliDeps {
  store: BoardStore;
  /** Paseo 项目列表（不含随手记）。 */
  loadProjects: () => Promise<BoardProject[]>;
  /** Paseo 的持久工作区归属；命令行无需连接 daemon。 */
  loadWorkspaces?: () => Promise<BoardWorkspace[]>;
  stdout: (text: string) => void;
  /** Standard input as text, refused once it passes `maxBytes`. */
  readStdin: (maxBytes: number) => Promise<string>;
  cwd: string;
  env: Record<string, string | undefined>;
  /** report 子命令的测试注入点；生产不传。 */
  report?: ReportCliDeps;
}

export interface ParsedArgs {
  command: string;
  positionals: string[];
  values: Map<string, string>;
  multiValues: Map<string, string[]>;
  flags: Set<string>;
}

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

export type CommandAttachFn = (
  parent: Command,
  spec: CliSubcommandSpec,
  handler: (args: ParsedArgs) => Promise<void> | void,
) => void;

export interface AdminCliHelpers {
  emit: (human: string, data: unknown) => void;
  readBody: (args: ParsedArgs, deps: CliDeps) => Promise<string | undefined>;
}

export interface AdminRequestContext {
  workspaceId: string | null;
  agentId: string | null;
  cwd: string;
}

export interface AdminCommandContext {
  service: AdminService;
  ctx: AdminRequestContext;
  deps: CliDeps;
  emit: AdminCliHelpers["emit"];
  readBody: AdminCliHelpers["readBody"];
  launchTaskIdsForWorkspace: (workspaceId: string) => Promise<string[]>;
}

export const THEME_LIST = UI_TOKEN_THEMES.join("|");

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

const LAUNCH_JOURNAL_FILE = /^[a-zA-Z0-9_-]{8,100}\.json$/;
const MAX_LAUNCH_JOURNAL_BYTES = 64 * 1024;

// ---- Argument parsing helpers ------------------------------------------------------------

export function nullableOption(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function splitCsv(raw: string | undefined): string[] {
  return raw ? raw.split(",").map(s => s.trim()).filter(Boolean) : [];
}

export function parseVars(entries: readonly string[] | undefined): Record<string, string> {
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

// ---- Output / table formatters -----------------------------------------------------------

export function formatJson(data: unknown): string {
  return JSON.stringify(data, null, 2);
}

export function formatProjectRows(items: readonly { id: string; name: string; color: string; repoIds: string[] }[]): string {
  const lines = items.map(p => `${p.id}\t${p.name}\t${p.color}\trepos=${p.repoIds.length}`);
  return lines.join("\n") || t("cli.adminNoProjects");
}

export function formatTaskRows(items: readonly { id: string; status: string; workType: string; title: string }[]): string {
  const lines = items.map(item => `${item.id}\t${item.status}\t${item.workType}\t${item.title}`);
  return lines.join("\n") || t("cli.adminNoTasks");
}

export function formatIdeaRows(items: readonly { id: string; title: string }[]): string {
  const lines = items.map(i => `${i.id}\t${i.title}`);
  return lines.join("\n") || t("cli.adminNoIdeas");
}

export function formatPromptRows(items: readonly { id: string; title: string }[]): string {
  const lines = items.map(p => `${p.id}\t${p.title}`);
  return lines.join("\n") || t("cli.adminNoPrompts");
}

export function formatDesignRows(items: readonly { designId: string; archetype: string; lifecycleState: string; title: string }[]): string {
  const lines = items.map(d => `${d.designId}\t${d.archetype}\t${d.lifecycleState}\t${d.title}`);
  return lines.join("\n") || t("cli.adminNoDesigns");
}

export function formatShareRows(exports: readonly { id: string; status: string; scope: string; title: string; url?: string }[]): string {
  const lines = exports.length
    ? exports.map(item => `${item.id}\t${item.status}\t${item.scope}\t${item.title}\t${item.url ?? ""}`)
    : [t("cli.adminNoShares")];
  return lines.join("\n");
}

export function formatSpaceRows(items: readonly { workspaceId: string; title: string; taskIds: string[]; designIds: string[] }[]): string {
  const lines = items.map(s => `${s.workspaceId}\t${s.title}\ttasks=${s.taskIds.length}\tdesigns=${s.designIds.length}`);
  return lines.join("\n") || t("cli.adminNoSpaces");
}

export function formatLinkRows(edges: readonly LinkEdge[]): string {
  const lines = edges.map(e => `${e.relation}\t${e.fromType}:${e.fromId} -> ${e.toType}:${e.toId}${e.role ? ` (${e.role})` : ""}`);
  return lines.join("\n") || t("cli.adminNoLinks");
}

export function formatReconcileReport(
  dryRun: boolean,
  report: {
    scope: string;
    checkedTasks: number;
    checkedDesigns: number;
    changedCount: number;
    actions: ReadonlyArray<{ entity: string; action: string; id: string; title: string; from?: string | null; to?: string | null; reason: string }>;
  },
): string {
  const header = `${dryRun ? "[DRY-RUN] " : ""}Reconcile (${report.scope}): checked ${report.checkedTasks} task(s), ${report.checkedDesigns} design(s) -> ${report.changedCount} change(s)`;
  const lines = [
    header,
    ...report.actions.map(a => `  [${a.entity}:${a.action}] ${a.id} (${a.title})${a.from || a.to ? ` ${a.from ?? ""} -> ${a.to ?? ""}` : ""} — ${a.reason}`),
  ];
  return lines.join("\n");
}

export function formatSetupReport(info: {
  pluginId: string;
  pluginVersion: string;
  nodeVersion: string;
  nodeOk: boolean;
  paseoVersion: string | null;
  reqPaseo: string;
  reqApp: string;
  cliPath: string;
  cliExists: boolean;
  hasBundledSkill: boolean;
  bundledSkill: string;
  skillInstalled: boolean;
  installTarget: string;
  builtinThemes: readonly string[];
}): string {
  const lines = [
    `Project Notes (${info.pluginId} v${info.pluginVersion}) — Environment & Setup`,
    `  Node.js:       ${info.nodeVersion} (${info.nodeOk ? "OK, requires >=22" : "UPGRADE REQUIRED: >=22"})`,
    `  Paseo CLI:     ${info.paseoVersion ?? "not found on PATH"} (requires Daemon ${info.reqPaseo}, App ${info.reqApp})`,
    `  CLI Binary:    ${info.cliPath}${info.cliExists ? "" : " (missing — run `npm run build`)"}`,
    `  Bundled Skill: ${info.hasBundledSkill ? info.bundledSkill : "missing"}`,
    ...(info.skillInstalled
      ? [`  Skill Copied:  ${info.installTarget}`]
      : info.hasBundledSkill
        ? [`  Install Skill: node "${info.cliPath}" setup --install-skill`]
        : []),
    `  MCP Server:    node "${info.cliPath}" mcp`,
    `  Preset Themes: ${info.builtinThemes.join(", ")}`,
  ];
  return lines.join("\n");
}

// ---- Read-only environment & workspace loaders -------------------------------------------

/** Read-only scan of `launches/*.json` for CLI AdminService & StateReconciler (keeps zero `@getpaseo/*` deps). */
export async function readLaunchTaskIdsForWorkspace(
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

export async function loadLivePaseoWorkspaces(env: Record<string, string | undefined>, repos: BoardProject[]) {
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
