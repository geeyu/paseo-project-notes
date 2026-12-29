/**
 * 项目命令行入口：让 Agent / 脚本不经过界面就能读写项目。
 *
 * 通过 esbuild 打包为 bin/notes.mjs（npm run build）。与插件子进程共用同一套 BoardStore
 * 与数据文件，写入受跨进程锁保护；前台打开的界面约每 5 秒（空闲一分钟后每 15 秒）按内容版本号检查，
 * 只取回变化的看板，会自动看到新记录。
 *
 * 读取的输入都有上限：--body-file 只读普通文件，先按 stat 的大小拒绝过大的文件再读；stdin 读到上限即停。
 * 不限制路径：命令行由 Agent 在自己的 shell 里运行，它本来就能读这些文件，路径白名单挡不住任何东西。
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { realpathSync } from "node:fs";
import { open, realpath, stat, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Command, CommanderError } from "commander";
import { z } from "zod";
import {
  BOARD_FILE_LIMIT_BYTES, BODY_MAX_LENGTH, dueSchema, getInboxDescription, INBOX_PROJECT_ID, OVERVIEW_LIMIT_BYTES, fieldsSchema, kindSchema, statusSchema,
  type BoardItem, type BoardProject, type LockableTaskField, type NoteFields, type WriteBoardInput,
} from "../shared/schema";
import { addDays, localDay, normalizeTags } from "../shared/organize";
import { BoardStore, defaultStorageRoot, paseoHome, pluginDataRoot } from "./store";
import { closeUnifiedDb } from "./unified-db";
import { LinkStore } from "./links";
import { StateReconciler } from "./reconciler";
import { listExportRecords, publishReport, reportRoot, stopExport } from "./report";
import {
  clearReportServerState, createReportHubServer, createReportServer, selectReportHost,
  writeReportServerState, type ReportHubServerHandle, type ReportServerState,
} from "./report-server";
import { TaskService } from "./services/task-service";
import { TaxonomyStore } from "./taxonomy";
import { t } from "../shared/text";
import { joinList } from "../shared/i18n";
import { loadLocaleFromDisk } from "./i18n-server";
import {
  ADMIN_COMMANDS, adminSubcommandUsage, adminUsage, registerAdminCommands, runAdminCli,
  type CliSubcommandSpec,
} from "./cli-admin";
import {
  CliError,
  type BoardWorkspace,
  type CliDeps,
  type ParsedArgs,
  type ReportCliDeps,
} from "./cli-admin/formatters";

export { CliError };
export type { BoardWorkspace, CliDeps, ParsedArgs, ReportCliDeps };
class CwdProjectUnmatchedError extends CliError { constructor(message: string) { super(message); } }

const inbox = (): BoardProject => ({ id: INBOX_PROJECT_ID, name: t("serverStore.inbox"), path: "" });
/** UTF-8 takes at most 3 bytes per UTF-16 unit, so a larger body file or stdin can never pass the body limit. */
const MAX_BODY_BYTES = BODY_MAX_LENGTH * 3;
/** The same bound as the `paseo project ls` output that projects.json stands in for. */
const MAX_PROJECTS_BYTES = 8 * 1024 * 1024;
const GLOBAL_FLAG_OPTIONS = ["json", "help"] as const;

const LEGACY_COMMAND_SPECS: readonly CliSubcommandSpec[] = [
  { name: "help" },
  { name: "projects" },
  {
    name: "list",
    values: ["project", "kind", "status", "limit"],
    flags: ["all", "trash"],
  },
  {
    name: "add",
    values: ["project", "kind", "status", "title", "body", "body-file", "priority", "request-id", "due", "tags"],
    flags: ["high", "pinned"],
  },
  {
    name: "show",
    values: ["project"],
    flags: ["history"],
  },
  {
    name: "update",
    values: ["project", "kind", "status", "title", "body", "body-file", "priority", "request-id", "due", "tags"],
    flags: ["high", "normal", "pinned", "no-pinned", "no-due", "force"],
  },
  {
    name: "done",
    values: ["project", "kind", "status", "title", "body", "body-file", "priority", "request-id", "due", "tags"],
    flags: ["high", "normal", "pinned", "no-pinned", "no-due", "force"],
  },
  {
    name: "delete",
    values: ["project", "request-id"],
  },
  {
    name: "restore",
    values: ["project", "request-id"],
  },
  {
    name: "report",
    subcommands: [
      { name: "help" },
      {
        name: "publish",
        values: ["dir", "slug", "key", "title", "host", "port", "root"],
        flags: ["local"],
      },
      {
        name: "list",
        values: ["root"],
      },
      {
        name: "stop",
        values: ["id", "root"],
      },
      {
        name: "serve",
        values: ["dir", "host", "port", "share-id", "root", "ready-file"],
        flags: ["local", "all-interfaces"],
      },
    ],
  },
];

interface CommandMeta {
  valueOptions: Set<string>;
  multiOptions: Set<string>;
  flagOptions: Set<string>;
}

const commandMetaMap = new WeakMap<Command, CommandMeta>();

function registerScopedOptions(cmd: Command, spec: Pick<CliSubcommandSpec, "values" | "multiValues" | "flags">): CommandMeta {
  const valueOptions = new Set<string>();
  const multiOptions = new Set<string>();
  const flagOptions = new Set<string>();

  const registered = new Set<string>();
  for (const name of GLOBAL_FLAG_OPTIONS) {
    if (registered.has(name)) continue;
    registered.add(name);
    flagOptions.add(name);
    cmd.option(`--${name}`);
  }
  for (const name of spec.values ?? []) {
    if (registered.has(name)) continue;
    registered.add(name);
    valueOptions.add(name);
    cmd.option(`--${name} <value>`);
  }
  for (const name of spec.multiValues ?? []) {
    if (registered.has(name)) continue;
    registered.add(name);
    valueOptions.add(name);
    multiOptions.add(name);
    cmd.option(`--${name} <value>`, "", (val: string, prev: string[]) => [...prev, val], [] as string[]);
  }
  for (const name of spec.flags ?? []) {
    if (registered.has(name)) continue;
    registered.add(name);
    flagOptions.add(name);
    cmd.option(`--${name}`);
  }

  const meta: CommandMeta = { valueOptions, multiOptions, flagOptions };
  commandMetaMap.set(cmd, meta);
  return meta;
}

function collectOptionSets(cmd: Command): { valueOptions: Set<string>; flagOptions: Set<string> } {
  const valueOptions = new Set<string>();
  const flagOptions = new Set<string>();
  let cur: Command | null = cmd;
  while (cur) {
    const meta = commandMetaMap.get(cur);
    if (meta) {
      for (const v of meta.valueOptions) valueOptions.add(v);
      for (const f of meta.flagOptions) flagOptions.add(f);
    }
    cur = cur.parent;
  }
  return { valueOptions, flagOptions };
}

function extractParsedArgs(matchedCmd: Command, topCommand: string, subPrefix: readonly string[]): ParsedArgs {
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  const flags = new Set<string>();

  const chain: Command[] = [];
  let cur: Command | null = matchedCmd;
  while (cur) {
    chain.unshift(cur);
    cur = cur.parent;
  }

  for (const node of chain) {
    const seenAttrs = new Set<string>();
    for (const opt of node.options) {
      const attr = opt.attributeName();
      if (seenAttrs.has(attr)) continue;
      if (node.getOptionValueSource(attr) !== "cli") continue;
      seenAttrs.add(attr);

      const rawLong = (opt.long ?? "").replace(/^--/, "");
      const positiveName = opt.negate ? rawLong.replace(/^no-/, "") : rawLong;
      const val = node.getOptionValue(attr);
      if (Array.isArray(val)) {
        const list = val.map(v => String(v));
        multiValues.set(positiveName, list);
        if (list.length > 0) values.set(positiveName, list[list.length - 1]!);
      } else if (typeof val === "string") {
        values.set(positiveName, val);
        multiValues.set(positiveName, [val]);
      } else if (val === true) {
        flags.add(positiveName);
      } else if (val === false) {
        flags.add(`no-${positiveName}`);
      }
    }
  }

  const rawArgs = [...subPrefix, ...matchedCmd.args];
  if (topCommand === "") {
    const [command = "help", ...rest] = rawArgs;
    return { command, positionals: rest, values, multiValues, flags };
  }
  return { command: topCommand, positionals: rawArgs, values, multiValues, flags };
}

function attachCommandTree(
  parent: Command,
  spec: CliSubcommandSpec,
  handler: (args: ParsedArgs) => Promise<void> | void,
  topCommandName?: string,
  subPrefix: readonly string[] = [],
): void {
  const cmd = parent
    .command(spec.name)
    .aliases([...(spec.aliases ?? [])])
    .helpOption(false)
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .allowExcessArguments(true);

  const effectiveTop = topCommandName ?? spec.name;
  const defaultSub = spec.defaultSubcommand
    ? spec.subcommands?.find(sub => sub.name === spec.defaultSubcommand)
    : undefined;

  registerScopedOptions(cmd, {
    values: [...(spec.values ?? []), ...(defaultSub?.values ?? [])],
    multiValues: [...(spec.multiValues ?? []), ...(defaultSub?.multiValues ?? [])],
    flags: [...(spec.flags ?? []), ...(defaultSub?.flags ?? [])],
  });

  cmd.action(async () => {
    const parsed = extractParsedArgs(cmd, effectiveTop, subPrefix);
    await handler(parsed);
  });

  if (spec.subcommands) {
    for (const sub of spec.subcommands) {
      attachCommandTree(cmd, sub, handler, effectiveTop, [...subPrefix, sub.name]);
    }
  }
}

function buildCliProgram(
  onLegacyOrUnknown: (args: ParsedArgs) => Promise<void> | void,
  onReport: (args: ParsedArgs) => Promise<void> | void,
  onAdmin: (args: ParsedArgs) => Promise<void> | void,
): Command {
  const program = new Command("notes")
    .helpOption(false)
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .allowExcessArguments(true);

  registerScopedOptions(program, {});

  program.action(async () => {
    const parsed = extractParsedArgs(program, "", []);
    await onLegacyOrUnknown(parsed);
  });

  for (const spec of LEGACY_COMMAND_SPECS) {
    attachCommandTree(program, spec, spec.name === "report" ? onReport : onLegacyOrUnknown);
  }
  registerAdminCommands(program, (parent, spec, handler) => attachCommandTree(parent, spec, handler), onAdmin);
  return program;
}

function findSubcommand(parent: Command, token: string): Command | undefined {
  return parent.commands.find(sub => sub.name() === token || sub.aliases().includes(token));
}

/** Resolves the deepest Commander subcommand that `argv` will dispatch to (skipping options & their values). */
function resolveTargetCommand(program: Command, argv: readonly string[]): Command {
  let current = program;
  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (token.startsWith("--") && !token.includes("=")) {
        const key = token.slice(2);
        const { valueOptions } = collectOptionSets(current);
        if (valueOptions.has(key)) i += 1;
      }
      i += 1;
      continue;
    }
    const nextCmd = findSubcommand(current, token);
    if (!nextCmd) break;
    current = nextCmd;
    i += 1;
    if (current.commands.length === 0) break;
  }
  return current;
}

/** Rejects `--title --json` (missing value before another known option) and `--json=1` (inline value on a flag). */
function validateScopedArgv(targetCmd: Command, argv: readonly string[]): void {
  const { valueOptions, flagOptions } = collectOptionSets(targetCmd);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") break;
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    if (eq !== -1) {
      const key = token.slice(2, eq);
      if (flagOptions.has(key)) {
        throw new CliError(t("cli.flagNoValue", { key }));
      }
      continue;
    }
    const key = token.slice(2);
    if (valueOptions.has(key)) {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new CliError(t("cli.optionNeedsValue", { key }));
      }
      if (next.startsWith("--")) {
        const candidate = next.slice(2).split("=")[0] ?? "";
        if (candidate && (valueOptions.has(candidate) || flagOptions.has(candidate))) {
          throw new CliError(t("cli.optionNeedsValue", { key }));
        }
      }
      i += 1;
    }
  }
}

function translateCommanderError(error: unknown, targetCmd: Command): never {
  if (error instanceof CliError) throw error;
  if (error instanceof CommanderError) {
    const msg = error.message ?? "";
    const { flagOptions } = collectOptionSets(targetCmd);
    if (error.code === "commander.optionMissingArgument") {
      const m = /'--([^'\s=]+)/.exec(msg) ?? /'-([^'\s=]+)/.exec(msg);
      throw new CliError(t("cli.optionNeedsValue", { key: m?.[1] ?? "" }));
    }
    if (error.code === "commander.unknownOption") {
      const m = /'--([^'\s]+)/.exec(msg) ?? /'-([^'\s]+)/.exec(msg);
      const raw = m?.[1] ?? "";
      const eq = raw.indexOf("=");
      if (eq !== -1) {
        const baseKey = raw.slice(0, eq);
        if (flagOptions.has(baseKey)) throw new CliError(t("cli.flagNoValue", { key: baseKey }));
        throw new CliError(t("cli.unknownOption", { key: baseKey }));
      }
      throw new CliError(t("cli.unknownOption", { key: raw }));
    }
    throw new CliError(msg);
  }
  throw error;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let captured: ParsedArgs | null = null;
  const capture = (args: ParsedArgs) => {
    captured = args;
  };
  const program = buildCliProgram(capture, capture, capture);
  const targetCmd = resolveTargetCommand(program, argv);
  validateScopedArgv(targetCmd, argv);
  try {
    program.parse([...argv], { from: "user" });
  } catch (error) {
    translateCommanderError(error, targetCmd);
  }
  return captured ?? { command: "help", positionals: [], values: new Map(), multiValues: new Map(), flags: new Set() };
}

/** 项目引用：inbox / prj_… / 绝对路径 / 名称（精确或唯一子串）。省略时按当前目录归属。 */
export function resolveProject(ref: string | undefined, projects: readonly BoardProject[], cwd: string, workspaces: readonly BoardWorkspace[] = []): BoardProject {
  const byPath = (target: string): BoardProject | null => {
    const resolved = path.resolve(target);
    const contains = (root: string) => resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
    // Workspace ownership wins even when an external worktree sits below a different project's root.
    const matches = workspaces.filter(workspace => contains(path.resolve(workspace.cwd)))
      .sort((a, b) => path.resolve(b.cwd).length - path.resolve(a.cwd).length);
    const closest = matches[0];
    if (closest) {
      const equallyClose = matches.filter(workspace => path.resolve(workspace.cwd).length === path.resolve(closest.cwd).length);
      if (new Set(equallyClose.map(workspace => workspace.projectId)).size > 1) throw new CliError(t("cli.ambiguousWorkspace", { target }));
      if (closest.projectId === null) return null;
      const project = projects.find(project => project.id === closest.projectId);
      if (!project) throw new CliError(t("cli.workspaceProjectMissing", { target }));
      return project;
    }
    let best: BoardProject | null = null;
    for (const project of projects) {
      if (!project.path) continue;
      const root = path.resolve(project.path);
      if (contains(root)) if (!best || root.length > path.resolve(best.path).length) best = project;
    }
    return best;
  };
  if (ref === undefined || ref.trim() === "") {
    const found = byPath(cwd);
    if (found) return found;
    throw new CwdProjectUnmatchedError(t("cli.cwdNoProject", { cwd }));
  }
  const wanted = ref.trim();
  // i18n-ignore: the original Chinese CLI alias remains accepted as input for existing scripts.
  if (wanted === "inbox" || wanted === "未分类" || wanted === "随手记" || wanted === INBOX_PROJECT_ID) return inbox();
  const byId = projects.find(p => p.id === wanted); if (byId) return byId;
  if (path.isAbsolute(wanted)) { const found = byPath(wanted); if (found) return found; throw new CliError(t("cli.pathNoProject", { wanted })); }
  const lower = wanted.toLowerCase();
  const exact = projects.filter(p => p.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw new CliError(t("cli.duplicateProjectName", { wanted, projects: joinList(exact.map(p => t("cli.projectReference", { id: p.id, path: p.path }))) }));
  const partial = projects.filter(p => p.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) throw new CliError(t("cli.ambiguousProjectName", { wanted, projects: joinList(partial.map(p => p.name)) }));
  throw new CliError(t("cli.projectNotFound", { wanted, projects: joinList(["inbox", joinList(projects.map(p => p.name)) || t("cli.none")]) }));
}

async function resolveCliProject(ref: string | undefined, projects: readonly BoardProject[], deps: CliDeps, cwd = deps.cwd): Promise<BoardProject> {
  if (ref?.trim() && !path.isAbsolute(ref.trim())) return resolveProject(ref, projects, cwd);
  const workspaces = await deps.loadWorkspaces?.() ?? [];
  const paths = new Map<string, Promise<string>>();
  const canonical = (value: string) => {
    if (!paths.has(value)) paths.set(value, realpath(value).catch(() => path.resolve(value)));
    return paths.get(value)!;
  };
  const [target, canonicalProjects, canonicalWorkspaces] = await Promise.all([
    canonical(ref?.trim() || cwd),
    Promise.all(projects.map(async project => ({ ...project, path: project.path ? await canonical(project.path) : "" }))),
    Promise.all(workspaces.map(async workspace => ({ ...workspace, cwd: await canonical(workspace.cwd) }))),
  ]);
  const project = resolveProject(undefined, canonicalProjects, target, canonicalWorkspaces);
  return projects.find(candidate => candidate.id === project.id)!;
}

export const usage = () => `${t("cli.usage").trimEnd()}\n\n${adminUsage()}\n`;

/**
 * Human-readable output escapes control characters that come from notes, project names or paths: ESC sequences could
 * clear the screen, rewrite earlier lines or set the clipboard (OSC 52), CR and backspace overwrite what was printed.
 * Newlines and tabs stay, and CRLF line ends read as newlines. `--json` output is unchanged.
 */
export function terminalSafe(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, char => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** Times print in UTC and say so: the CLI runs in agent shells whose time zone says nothing about the reader's. */
function formatTime(value: string): string {
  const time = Date.parse(value);
  return Number.isFinite(time) ? t("cli.utcTime", { time: new Date(time).toISOString().slice(0, 16).replace("T", " ") }) : value;
}

const kindLabel = (kind: NoteFields["kind"]) => ({ task: t("cli.kindTask"), prompt: t("cli.kindPrompt"), idea: t("cli.kindIdea") })[kind];
const statusLabel = (status: NoteFields["status"]) => ({ inbox: t("serverStore.inbox"), todo: t("cli.statusTodo"), doing: t("cli.statusDoing"), done: t("cli.statusDone") })[status];

/** `--due today|tomorrow|+N|YYYY-MM-DD`; an empty value clears the deadline, omitting the flag leaves it alone. */
function parseDue(raw: string | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value === "today") return localDay();
  if (value === "tomorrow") return addDays(localDay(), 1);
  const offset = /^\+(\d{1,3})$/.exec(value);
  if (offset) return addDays(localDay(), Number(offset[1]));
  return dueSchema.parse(raw.trim());
}

function formatItem(item: BoardItem, projectName: string): string {
  const marks = `${item.pinned ? "📌" : " "}${item.priority === "high" ? "!" : " "}`;
  const status = item.kind === "task" ? statusLabel(item.status).padEnd(5) : "     ";
  const trash = item.deletedAt ? t("cli.trash") : "";
  return t("cli.item", { kind: kindLabel(item.kind).padEnd(6), status, marks, id: item.id, title: item.title, project: projectName, trash, revision: item.revision, time: formatTime(item.updatedAt) });
}

function sortItems(items: BoardItem[]): BoardItem[] {
  return [...items].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
}

/** Reads a stream as UTF-8 text and stops as soon as it passes `maxBytes`. */
export async function readLimited(chunks: AsyncIterable<Buffer | string>, maxBytes: number, label: string): Promise<string> {
  const buffers: Buffer[] = []; let total = 0;
  for await (const chunk of chunks) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buffer.length;
    if (total > maxBytes) throw new CliError(t("cli.streamTooLarge", { label, maxBytes }));
    buffers.push(buffer);
  }
  return Buffer.concat(buffers).toString("utf8");
}
async function* fileChunks(handle: FileHandle): AsyncGenerator<Buffer> {
  for (;;) {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return;
    yield buffer.subarray(0, bytesRead);
  }
}
/**
 * Reads a regular file of at most `maxBytes`. Directories, devices and FIFOs are refused from `stat`, before anything
 * opens them (opening a FIFO would block, /dev/zero never ends), and a file that grows meanwhile stops at the limit.
 */
async function readFileLimited(file: string, maxBytes: number, label: string, hint = ""): Promise<string> {
  const info = await stat(file);
  if (!info.isFile()) throw new CliError(t("cli.notRegularFile", { label, file, hint }));
  if (info.size > maxBytes) throw new CliError(t("cli.fileTooLarge", { label, file, bytes: info.size, maxBytes }));
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new CliError(t("cli.notRegularFile", { label, file, hint }));
    return await readLimited(fileChunks(handle), maxBytes, `${label.trim()} ${file} `);
  } finally { await handle.close(); }
}

async function readBody(args: ParsedArgs, deps: CliDeps): Promise<string | undefined> {
  if (args.values.has("body") && args.values.has("body-file")) throw new CliError(t("cli.bodyOptionsExclusive"));
  if (args.values.has("body")) return args.values.get("body")!;
  const file = args.values.get("body-file");
  if (file === undefined) return undefined;
  if (file === "-" || file === "/dev/stdin") return deps.readStdin(MAX_BODY_BYTES);
  return readFileLimited(path.resolve(deps.cwd, file), MAX_BODY_BYTES, t("cli.bodyFile"), t("cli.stdinHint"));
}

const megabytes = (bytes: number) => t("cli.megabytes", { count: Math.round(bytes / (1024 * 1024)) });
/** Readable boards plus, by project, the ones left out of the overview for their size (a single board still reads with --project). */
async function readEveryBoard(deps: CliDeps, projects: readonly BoardProject[]) {
  const { entries, unavailable } = await deps.store.readEntries();
  const byFile = new Map(projects.map(project => [deps.store.boardFile(project.id), project.id]));
  return {
    boards: entries.map(entry => entry.snapshot),
    unavailable: unavailable.map(board => ({ projectId: board.projectId ?? byFile.get(board.file) ?? null, bytes: board.bytes, reason: board.reason })),
  };
}
type Unavailable = Awaited<ReturnType<typeof readEveryBoard>>["unavailable"];
function describeUnavailable(unavailable: Unavailable, nameOf: (projectId: string) => string): string {
  const each = unavailable.map(board => {
    const who = board.projectId ? t("cli.projectQuoted", { name: nameOf(board.projectId) }) : t("cli.removedProject");
    return board.reason === "file" ? t("cli.unavailableFile", { project: who, size: megabytes(board.bytes), limit: megabytes(BOARD_FILE_LIMIT_BYTES) })
      : t("cli.unavailableTotal", { project: who, size: megabytes(board.bytes), limit: megabytes(OVERVIEW_LIMIT_BYTES) });
  });
  return t("cli.unavailableBoards", { count: unavailable.length, projects: joinList(each) });
}

async function projectsWithInbox(deps: CliDeps): Promise<BoardProject[]> { return [inbox(), ...(await deps.loadProjects())]; }

const PREFIX_ID_RE = /^[0-9a-f]{8}[0-9a-f-]{0,28}$/i;

async function locateItem(id: string, args: ParsedArgs, deps: CliDeps, projects: BoardProject[]): Promise<{ item: BoardItem; project: BoardProject }> {
  const isUuid = z.string().uuid().safeParse(id).success;
  if (!isUuid && !PREFIX_ID_RE.test(id)) throw new CliError(t("cli.invalidNoteId", { id }));
  const nameOf = (projectId: string) => projects.find(p => p.id === projectId) ?? { id: projectId, name: t("serverStore.historicalProject", { id: projectId.slice(-8) }), path: "" };
  if (args.values.has("project")) {
    const project = await resolveCliProject(args.values.get("project"), projects.filter(p => p.id !== INBOX_PROJECT_ID), deps);
    const matches = (await deps.store.read(project.id)).items.filter(x => (isUuid ? x.id === id : x.id.toLowerCase().startsWith(id.toLowerCase())));
    if (matches.length === 0) throw new CliError(t("cli.noteMissingInProject", { project: project.name, id }));
    if (matches.length > 1) throw new CliError(`Ambiguous task id prefix "${id}": ${matches.map(m => m.id).join(", ")}`);
    return { item: matches[0]!, project };
  }
  if (!isUuid) {
    const matches = await deps.store.findItemsByPrefix(id, { includeDeleted: true, limit: 5 }).catch(() => []);
    if (matches.length === 1) {
      const hit = matches[0]!;
      return { item: hit.item, project: nameOf(hit.projectId) };
    }
    if (matches.length > 1) {
      throw new CliError(`Ambiguous task id prefix "${id}": ${matches.map(m => m.item.id).join(", ")}`);
    }
    throw new CliError(t("cli.noteNotFound", { id, hint: "" }));
  }
  if (typeof deps.store.getItem === "function") {
    const hit = await deps.store.getItem(id).catch(() => null);
    if (hit) return { item: hit.item, project: nameOf(hit.projectId) };
  }
  const { boards, unavailable } = await readEveryBoard(deps, projects);
  for (const board of boards) {
    const item = board.items.find(x => x.id === id);
    if (item) return { item, project: nameOf(board.projectId) };
  }
  throw new CliError(t("cli.noteNotFound", { id, hint: unavailable.length ? t("cli.noteInUnavailable", { details: describeUnavailable(unavailable, projectId => nameOf(projectId).name) }) : "" }));
}

function describeZodError(error: z.ZodError): string {
  return error.issues.map(issue => t("cli.validationIssue", { field: issue.path.join(".") || t("cli.input"), message: issue.message })).join(t("cli.errorSeparator"));
}

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  let exitCode = 0;
  const makeEmit = (args: ParsedArgs) => {
    const json = args.flags.has("json");
    return (human: string, data: unknown) =>
      deps.stdout(json ? JSON.stringify(data, null, 2) + "\n" : terminalSafe(human.endsWith("\n") ? human : human + "\n"));
  };

  const handleHelpIfRequested = (args: ParsedArgs): boolean => {
    if (args.command === "help") {
      const topic = args.positionals[0];
      if (topic === "report") { deps.stdout(reportUsage() + "\n"); return true; }
      if (topic && ADMIN_COMMANDS.has(topic)) { deps.stdout(adminSubcommandUsage(topic) + "\n"); return true; }
      deps.stdout(usage());
      return true;
    }
    if (args.flags.has("help")) {
      if (args.command === "report") { deps.stdout(reportUsage() + "\n"); return true; }
      if (ADMIN_COMMANDS.has(args.command)) { deps.stdout(adminSubcommandUsage(args.command) + "\n"); return true; }
      deps.stdout(usage());
      return true;
    }
    return false;
  };

  const program = buildCliProgram(
    async (args) => {
      if (handleHelpIfRequested(args)) { exitCode = 0; return; }
      exitCode = await runLegacyCommand(args, deps, makeEmit(args));
    },
    async (args) => {
      if (handleHelpIfRequested(args)) { exitCode = 0; return; }
      exitCode = await runReportCli(args, deps, makeEmit(args));
    },
    async (args) => {
      if (handleHelpIfRequested(args)) { exitCode = 0; return; }
      exitCode = await runAdminCli(args, deps, { emit: makeEmit(args), readBody });
    },
  );

  const targetCmd = resolveTargetCommand(program, argv);
  validateScopedArgv(targetCmd, argv);
  try {
    await program.parseAsync([...argv], { from: "user" });
  } catch (error) {
    translateCommanderError(error, targetCmd);
  }
  return exitCode;
}

function createCliTaskService(deps: CliDeps): TaskService {
  const links = new LinkStore({ env: deps.env });
  let cliReconciler: StateReconciler | null = null;
  return new TaskService({
    boards: deps.store,
    links,
    env: deps.env,
    onTaskDone: async itemId => {
      cliReconciler ??= new StateReconciler({
        boards: deps.store,
        taxonomy: new TaxonomyStore(pluginDataRoot(deps.env)),
        links,
        env: deps.env,
      });
      await cliReconciler.onTaskCompleted(itemId).catch(() => undefined);
    },
  });
}

async function runLegacyCommand(
  args: ParsedArgs,
  deps: CliDeps,
  emit: (human: string, data: unknown) => void,
): Promise<number> {
  if (args.command === "projects") {
    const projects = await projectsWithInbox(deps);
    emit(projects.map(p => `${p.id}\t${p.name}\t${p.path || t("cli.inboxPath", { description: getInboxDescription() })}`).join("\n"), { projects });
    return 0;
  }

  if (args.command === "list") {
    const projects = await projectsWithInbox(deps);
    const nameOf = (projectId: string) => projects.find(p => p.id === projectId)?.name ?? t("serverStore.historicalProject", { id: projectId.slice(-8) });
    const { boards, unavailable } = args.values.has("project")
      ? { boards: [await deps.store.read((await resolveCliProject(args.values.get("project"), projects.filter(p => p.id !== INBOX_PROJECT_ID), deps)).id)], unavailable: [] as Unavailable }
      : await readEveryBoard(deps, projects);
    const kind = args.values.has("kind") ? kindSchema.parse(args.values.get("kind")) : undefined;
    const status = args.values.has("status") ? statusSchema.parse(args.values.get("status")) : undefined;
    const trash = args.flags.has("trash"); const all = args.flags.has("all");
    let items = sortItems(boards.flatMap(b => b.items)).filter(item => trash ? item.deletedAt !== null : item.deletedAt === null)
      .filter(item => !kind || item.kind === kind).filter(item => !status || item.status === status)
      .filter(item => all || trash || status || item.kind !== "task" || item.status !== "done");
    const limit = args.values.has("limit") ? z.coerce.number().int().positive().parse(args.values.get("limit")) : undefined;
    const total = items.length; if (limit) items = items.slice(0, limit);
    const lines = items.map(item => formatItem(item, nameOf(item.projectId)));
    if (limit && total > items.length) lines.push(t("cli.limited", { total, count: items.length }));
    if (!lines.length) lines.push(t("cli.empty"));
    if (unavailable.length) lines.push(describeUnavailable(unavailable, nameOf));
    emit(lines.join("\n"), {
      total, items: items.map(item => ({ ...item, projectName: nameOf(item.projectId) })),
      ...(unavailable.length ? { unavailable: unavailable.map(board => ({ ...board, projectName: board.projectId ? nameOf(board.projectId) : null })) } : {}),
    });
    return 0;
  }

  if (args.command === "add") {
    const projects = await deps.loadProjects();
    const effectiveCwd = deps.env.PASEO_AGENT_CWD ?? deps.cwd;
    const explicitProjectRef = args.values.get("project");
    let project: BoardProject;
    let inheritedPoolId: string | null = null;
    if (explicitProjectRef?.trim()) {
      project = await resolveCliProject(explicitProjectRef, projects, deps, effectiveCwd);
    } else {
      try {
        project = await resolveCliProject(undefined, projects, deps, effectiveCwd);
      } catch (error) {
        if (!(error instanceof CwdProjectUnmatchedError)) throw error;
        project = inbox();
        let wsId = deps.env.PASEO_WORKSPACE_ID?.trim() || null;
        if (!wsId && deps.loadWorkspaces) {
          const workspaces = await deps.loadWorkspaces().catch(() => []);
          const resolvedCwd = await realpath(effectiveCwd).catch(() => path.resolve(effectiveCwd));
          const matched = workspaces
            .filter(ws => {
              if (!ws.workspaceId) return false;
              const wsRoot = path.resolve(ws.cwd);
              return resolvedCwd === wsRoot || resolvedCwd.startsWith(wsRoot.endsWith(path.sep) ? wsRoot : wsRoot + path.sep);
            })
            .sort((a, b) => path.resolve(b.cwd).length - path.resolve(a.cwd).length)[0];
          wsId = matched?.workspaceId ?? null;
        }
        if (wsId) {
          inheritedPoolId = await new LinkStore({ env: deps.env }).spaceProjectOf(wsId).catch(() => null);
        }
      }
    }
    if (!args.values.has("title")) throw new CliError(t("cli.titleRequired"));
    const fields: NoteFields = fieldsSchema.parse({
      kind: args.values.get("kind") ?? "task",
      title: args.values.get("title"),
      body: (await readBody(args, deps)) ?? "",
      status: args.values.get("status") ?? "todo",
      priority: args.flags.has("high") ? "high" : args.values.get("priority") ?? "normal",
      pinned: args.flags.has("pinned"),
      due: parseDue(args.values.get("due")) ?? null,
      tags: normalizeTags((args.values.get("tags") ?? "").split(",")),
      ...(inheritedPoolId ? { poolId: inheritedPoolId } : {}),
      lastActor: deps.env.PASEO_AGENT_ID ? "agent" : "user",
    });
    const requestId = args.values.get("request-id") ?? `cli-${randomUUID()}`;
    const taskService = createCliTaskService(deps);
    const result = await taskService.writeBoard({
      projectId: project.id,
      requestId,
      operation: { type: "create", fields },
    });
    emit(t(result.replayed ? "cli.createdReplay" : "cli.created", { kind: kindLabel(fields.kind), title: fields.title, project: project.name, id: result.itemId }),
      { itemId: result.itemId, replayed: result.replayed, projectId: project.id, projectName: project.name, ...(inheritedPoolId ? { poolId: inheritedPoolId } : {}), requestId });
    return 0;
  }

  if (["show", "update", "done", "delete", "restore"].includes(args.command)) {
    const id = args.positionals[0]; if (!id) throw new CliError(t("cli.idRequired", { command: args.command }));
    const projects = await projectsWithInbox(deps);
    const { item, project } = await locateItem(id, args, deps, projects);
    if (args.command === "show") {
      const loaded = args.flags.has("history") ? await deps.store.readHistory(item.projectId, item.id) : undefined;
      const history = loaded?.versions;
      const warning = loaded?.missing ? t("cli.missingSnapshots", { count: loaded.missingCount }) : "";
      emit(`${formatItem(item, project.name)}\n${item.body ? "\n" + item.body : t("cli.noBody")}${history ? t("cli.snapshots", { snapshots: history.map(version => t("cli.snapshot", { revision: version.revision, title: version.title, body: version.body })).join("\n\n") }) : ""}${warning}`, { ...item, projectName: project.name, ...(loaded ? { history: loaded.versions, historyMissing: loaded.missing, historyMissingCount: loaded.missingCount } : {}) });
      return 0;
    }
    const requestId = args.values.get("request-id") ?? `cli-${randomUUID()}`;
    const targetId = item.id;
    let operation: WriteBoardInput["operation"];
    if (args.command === "delete") operation = { type: "delete", id: targetId, expectedRevision: item.revision };
    else if (args.command === "restore") operation = { type: "restore", id: targetId, expectedRevision: item.revision };
    else {
      const partial: Partial<NoteFields> = {};
      if (args.command === "done") partial.status = "done";
      if (args.values.has("title")) partial.title = args.values.get("title");
      const body = await readBody(args, deps); if (body !== undefined) partial.body = body;
      if (args.values.has("kind")) partial.kind = kindSchema.parse(args.values.get("kind"));
      if (args.values.has("status")) partial.status = statusSchema.parse(args.values.get("status"));
      if (args.flags.has("high")) partial.priority = "high"; else if (args.flags.has("normal")) partial.priority = "normal";
      else if (args.values.has("priority")) partial.priority = z.enum(["normal", "high"]).parse(args.values.get("priority"));
      if (args.flags.has("pinned")) partial.pinned = true; else if (args.flags.has("no-pinned")) partial.pinned = false;
      if (args.flags.has("no-due")) partial.due = null;
      const due = parseDue(args.values.get("due")); if (due !== undefined) partial.due = due;
      if (args.values.has("tags")) partial.tags = normalizeTags(args.values.get("tags")!.split(","));
      if (Object.keys(partial).length === 0) throw new CliError(t("cli.updateFieldRequired"));
      if (deps.env.PASEO_AGENT_ID && !args.flags.has("force") && item.kind === "task" && item.lockedFields?.length) {
        const locked = new Set<LockableTaskField>(item.lockedFields);
        if (partial.title !== undefined && partial.title !== item.title && locked.has("title")) {
          throw new CliError("FORBIDDEN_AGENT_ACTION: Task field 'title' was explicitly locked by the user; pass --force only on explicit user instruction");
        }
        if (partial.status !== undefined && partial.status !== item.status && locked.has("status")) {
          throw new CliError("FORBIDDEN_AGENT_ACTION: Task field 'status' was explicitly locked by the user; pass --force only on explicit user instruction");
        }
        if (partial.priority !== undefined && partial.priority !== item.priority && locked.has("priority")) {
          throw new CliError("FORBIDDEN_AGENT_ACTION: Task field 'priority' was explicitly locked by the user; pass --force only on explicit user instruction");
        }
      }
      partial.lastActor = deps.env.PASEO_AGENT_ID ? "agent" : "user";
      operation = { type: "update", id: targetId, expectedRevision: item.revision, fields: fieldsSchema.partial().parse(partial) };
    }
    const taskService = createCliTaskService(deps);
    const result = await taskService.writeBoard(
      { projectId: item.projectId, requestId, operation },
      {
        clearAutoTransitionOnStatus: args.command === "done" || args.command === "update",
        force: args.flags.has("force"),
        previousItem: item,
      },
    );
    const updated = result.item ?? result.board.items.find(x => x.id === targetId)!;
    emit(t(result.replayed ? "cli.updatedReplay" : "cli.updated", { item: formatItem(updated, project.name) }), { ...updated, projectName: project.name, replayed: result.replayed, requestId });
    return 0;
  }

  throw new CliError(t("cli.unknownCommand", { command: args.command, usage: usage() }));
}

const reportUsage = () => t("cli.reportUsage");

async function runReportCli(args: ParsedArgs, deps: CliDeps, emit: (human: string, data: unknown) => void): Promise<number> {
  const injected = deps.report;
  const rootArg = args.values.get("root");
  const root = injected?.root ?? (rootArg ? path.resolve(deps.cwd, rootArg) : reportRoot(deps.env));
  const action = args.positionals[0];
  if (!action || action === "help") { deps.stdout(reportUsage() + "\n"); return 0; }
  if (action === "publish") {
    const dir = args.values.get("dir");
    if (!dir) throw new CliError(t("cli.reportPublishDirRequired"));
    const designDir = path.resolve(deps.cwd, dir);
    const slug = args.values.get("slug") ?? path.basename(designDir);
    const key = args.values.get("key");
    const port = parseReportPort(args.values.get("port"));
    const published = await publishReport({
      root,
      request: {
        scope: "design",
        designDir,
        slug,
        ...(key ? { key } : {}),
        ...(args.values.get("title") ? { title: args.values.get("title")! } : {}),
      },
      env: deps.env,
      ...(args.values.has("host") ? { host: args.values.get("host")! } : {}),
      ...(args.flags.has("local") ? { local: true } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(injected?.ensureHub ? { ensureHub: injected.ensureHub } : {}),
    });
    emit(`${published.title}\n${published.url}`, published);
    return 0;
  }
  if (action === "list") {
    const records = await listExportRecords({ root });
    const lines = records.length
      ? records.map(record => `${record.id}\t${record.status}\t${record.scope}\t${record.snapshotAt}\t${record.title}\t${record.url ?? ""}`)
      : [t("cli.reportListEmpty")];
    emit(lines.join("\n"), { exports: records });
    return 0;
  }
  if (action === "stop") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.reportStopIdRequired"));
    const result = await stopExport(id, { root, ...(injected?.stopHub ? { stopHub: injected.stopHub } : {}) });
    emit(t("cli.reportStopped", { id }), result);
    return 0;
  }
  if (action === "serve") {
    const host = selectReportHost({ host: args.values.get("host"), local: args.flags.has("local") });
    const port = parseReportPort(args.values.get("port"));
    const readyFile = args.values.get("ready-file");
    const dir = args.values.get("dir");
    const singleDir = dir ? path.resolve(deps.cwd, dir) : null;
    const allowAllInterfaces = args.flags.has("all-interfaces") && !args.flags.has("local");
    let hub: ReportHubServerHandle;
    let url: string;
    if (singleDir) {
      const handle = await createReportServer({ dir: singleDir, host, ...(port !== undefined ? { port } : {}), ...(args.values.get("share-id") ? { shareId: args.values.get("share-id")! } : {}) });
      hub = { baseUrl: `http://${handle.host}:${handle.port}`, host: handle.host, bindHost: handle.bindHost, port: handle.port, root, close: handle.close };
      url = handle.url;
    } else {
      hub = await createReportHubServer({ root, host, ...(port !== undefined ? { port } : {}), ...(allowAllInterfaces ? { allowAllInterfaces: true } : {}) });
      url = hub.baseUrl;
    }
    const state: ReportServerState = { pid: process.pid, host: hub.host, bindHost: hub.bindHost, port: hub.port, startedAt: new Date().toISOString() };
    await writeReportServerState(root, state);
    if (readyFile) await writeFile(readyFile, JSON.stringify({ host: hub.host, port: hub.port, url }), "utf8");
    emit(t("cli.reportServerStarted", { url }), { url, host: hub.host, port: hub.port, root, single: Boolean(singleDir), pid: process.pid });
    // 进程随 HTTP 服务保持存活；停止信号先关闭服务再清理状态文件。
    await new Promise<void>(resolve => {
      const done = () => {
        void hub.close().finally(() => {
          void clearReportServerState(root, process.pid).finally(() => { resolve(); process.exit(0); });
        });
      };
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    return 0;
  }
  throw new CliError(t("cli.reportUnknownAction", { action }));
}

function parseReportPort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d{1,5}$/.test(raw)) throw new CliError(t("serverReport.invalidPort", { port: raw }));
  const value = Number(raw);
  if (value > 65535) throw new CliError(t("serverReport.invalidPort", { port: raw }));
  return value;
}

/** 真实项目列表：优先 paseo CLI，失败时读 daemon 的 projects.json。 */
export async function loadPaseoProjects(env: Record<string, string | undefined>): Promise<BoardProject[]> {
  const errors: string[] = [];
  try {
    const { stdout } = await promisify(execFile)("paseo", ["project", "ls", "--json"], { env: env as NodeJS.ProcessEnv, timeout: 15_000, maxBuffer: MAX_PROJECTS_BYTES });
    const rows = z.array(z.object({ projectId: z.string(), name: z.string(), path: z.string() })).parse(JSON.parse(stdout));
    return rows.map(row => ({ id: row.projectId, name: row.name, path: row.path }));
  } catch (e) { errors.push(`paseo project ls: ${(e as Error).message}`); }
  try {
    const raw = await readFileLimited(path.join(paseoHome(env), "projects", "projects.json"), MAX_PROJECTS_BYTES, "projects.json ");
    const rows = z.array(z.object({ projectId: z.string(), rootPath: z.string(), displayName: z.string(), customName: z.string().nullable().optional(), archivedAt: z.string().nullable().optional() })).parse(JSON.parse(raw));
    return rows.filter(row => !row.archivedAt).map(row => ({ id: row.projectId, name: row.customName ?? row.displayName, path: row.rootPath }));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    errors.push(`projects.json: ${(e as Error).message}`);
  }
  throw new CliError(t("cli.projectsReadFailed", { errors: errors.join(t("cli.errorSeparator")) }));
}


/** 0.11 workspace-registry: JSON 数组，cwd → projectId；CLI 的 workspace ls 行只有项目显示名。 */
export async function loadPaseoWorkspaces(env: Record<string, string | undefined>): Promise<BoardWorkspace[]> {
  try {
    const raw = await readFileLimited(path.join(paseoHome(env), "projects", "workspaces.json"), MAX_PROJECTS_BYTES, "workspaces.json ");
    const rows = z.array(z.object({
      workspaceId: z.string(), projectId: z.string().nullable(), cwd: z.string().refine(path.isAbsolute), archivedAt: z.string().nullable(),
    })).parse(JSON.parse(raw));
    return rows.flatMap(({ workspaceId, projectId, cwd, archivedAt }) => (!archivedAt ? [{ workspaceId, projectId, cwd }] : []));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new CliError(t("cli.workspacesReadFailed", { error: (error as Error).message }));
  }
}

/** The standalone CLI follows the plugin's saved setting, then its most recent device or shell language. */
export async function loadCliLanguage(env: Record<string, string | undefined>): Promise<string> {
  return loadLocaleFromDisk({ env });
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(0);
  });
  await loadCliLanguage(process.env);
  const deps: CliDeps = {
    store: new BoardStore(defaultStorageRoot()),
    loadProjects: () => loadPaseoProjects(process.env),
    loadWorkspaces: () => loadPaseoWorkspaces(process.env),
    stdout: text => process.stdout.write(text),
    readStdin: maxBytes => readLimited(process.stdin, maxBytes, t("cli.stdin")),
    cwd: process.cwd(),
    env: process.env,
  };
  // Error messages quote project names, paths and arguments: escaped like the rest of the human-readable output.
  const fail = (message: string, code: number) => { process.stderr.write(terminalSafe(message) + "\n"); process.exitCode = code; };
  try { process.exitCode = await runCli(argv, deps); }
  catch (error) {
    if (error instanceof CliError) fail(error.message, error.exitCode);
    else if (error instanceof z.ZodError) fail(t("cli.invalidArguments", { error: describeZodError(error) }), 2);
    else fail((error as Error).message ?? String(error), 1);
  } finally {
    deps.store.close();
    closeUnifiedDb();
  }
}

// Compare real paths: on macOS the temp folder is reached through /var, while the module URL carries /private/var.
const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    const invoked = realpathSync(path.resolve(process.argv[1])), self = fileURLToPath(import.meta.url);
    return invoked === self || realpathSync(self) === invoked;
  } catch { return false; }
})();
if (invokedDirectly) void main();
