import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { open, realpath, stat, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Command, CommanderError } from "commander";
import { z } from "zod";
import { joinList } from "../shared/i18n";
import { addDays, localDay, normalizeTags } from "../shared/organize";
import {
  BOARD_FILE_LIMIT_BYTES, BODY_MAX_LENGTH, dueSchema, fieldsSchema, getInboxDescription,
  INBOX_PROJECT_ID, kindSchema, OVERVIEW_LIMIT_BYTES, statusSchema,
  type BoardItem, type BoardProject, type LockableTaskField, type NoteFields, type WriteBoardInput,
} from "../shared/schema";
import { t } from "../shared/text";
import { ADMIN_COMMANDS, adminSubcommandUsage, adminUsage, registerAdminCommands, runAdminCli, type CliSubcommandSpec } from "./cli-admin";
import { CliError, type BoardWorkspace, type CliDeps, type ParsedArgs, type ReportCliDeps } from "./cli-admin/formatters";
import { loadLocaleFromDisk } from "./i18n-server";
import { LinkStore } from "./links";
import { StateReconciler } from "./reconciler";
import { listExportRecords, publishReport, reportRoot, stopExport } from "./report";
import {
  clearReportServerState, createReportHubServer, createReportServer, selectReportHost,
  writeReportServerState, type ReportHubServerHandle, type ReportServerState,
} from "./report-server";
import { resolveHubBuildHash } from "./report-server/hub-process";
import { TaskService } from "./services/task-service";
import { BoardStore, defaultStorageRoot, paseoHome, pluginDataRoot } from "./store";
import { TaxonomyStore } from "./taxonomy";
import { closeUnifiedDb } from "./unified-db";

export { CliError };
export type { BoardWorkspace, CliDeps, ParsedArgs, ReportCliDeps };
class CwdProjectUnmatchedError extends CliError { constructor(message: string) { super(message); } }

const inbox = (): BoardProject => ({ id: INBOX_PROJECT_ID, name: t("serverStore.inbox"), path: "" });
const MAX_BODY_BYTES = BODY_MAX_LENGTH * 3;
const MAX_PROJECTS_BYTES = 8 * 1024 * 1024;
const ITEM_VALUE_OPTIONS = ["project", "kind", "status", "title", "body", "body-file", "priority", "request-id", "due", "tags"] as const;
const UPDATE_FLAG_OPTIONS = ["high", "normal", "pinned", "no-pinned", "no-due", "force"] as const;

const LEGACY_COMMAND_SPECS: readonly CliSubcommandSpec[] = [
  { name: "help" }, { name: "projects" },
  { name: "list", values: ["project", "kind", "status", "limit"], flags: ["all", "trash"] },
  { name: "add", values: ITEM_VALUE_OPTIONS, flags: ["high", "pinned"] },
  { name: "show", values: ["project"], flags: ["history"] },
  { name: "update", values: ITEM_VALUE_OPTIONS, flags: UPDATE_FLAG_OPTIONS },
  { name: "done", values: ITEM_VALUE_OPTIONS, flags: UPDATE_FLAG_OPTIONS },
  { name: "delete", values: ["project", "request-id"] },
  { name: "restore", values: ["project", "request-id"] },
  {
    name: "report",
    subcommands: [
      { name: "help" },
      { name: "publish", values: ["dir", "slug", "key", "title", "host", "port", "root"], flags: ["local"] },
      { name: "list", values: ["root"] },
      { name: "stop", values: ["id", "root"] },
      { name: "serve", values: ["dir", "host", "port", "share-id", "root", "ready-file"], flags: ["local", "all-interfaces"] },
    ],
  },
];

type CommandGroup = "legacy" | "report" | "admin";
interface CommandMeta { valueOptions: Set<string>; flagOptions: Set<string> }
const commandMetaMap = new WeakMap<Command, CommandMeta>();

function registerScopedOptions(cmd: Command, spec: Pick<CliSubcommandSpec, "values" | "multiValues" | "flags">): void {
  const valueOptions = new Set<string>(), flagOptions = new Set<string>(), seen = new Set<string>();
  const add = (name: string, kind: "flag" | "value" | "multi") => {
    if (seen.has(name)) return;
    seen.add(name);
    if (kind === "flag") { flagOptions.add(name); cmd.option(`--${name}`); }
    else if (kind === "value") { valueOptions.add(name); cmd.option(`--${name} <value>`); }
    else { valueOptions.add(name); cmd.option(`--${name} <value>`, "", (val: string, prev: string[]) => [...prev, val], [] as string[]); }
  };
  for (const n of ["json", "help"]) add(n, "flag");
  for (const n of spec.values ?? []) add(n, "value");
  for (const n of spec.multiValues ?? []) add(n, "multi");
  for (const n of spec.flags ?? []) add(n, "flag");
  commandMetaMap.set(cmd, { valueOptions, flagOptions });
}

function collectOptionSets(cmd: Command): CommandMeta {
  const valueOptions = new Set<string>(), flagOptions = new Set<string>();
  for (let cur: Command | null = cmd; cur; cur = cur.parent) {
    const meta = commandMetaMap.get(cur);
    if (!meta) continue;
    meta.valueOptions.forEach(v => valueOptions.add(v));
    meta.flagOptions.forEach(f => flagOptions.add(f));
  }
  return { valueOptions, flagOptions };
}

function extractParsedArgs(matchedCmd: Command, topCommand: string, subPrefix: readonly string[]): ParsedArgs {
  const values = new Map<string, string>(), multiValues = new Map<string, string[]>(), flags = new Set<string>();
  const chain: Command[] = [];
  for (let cur: Command | null = matchedCmd; cur; cur = cur.parent) chain.unshift(cur);
  for (const node of chain) {
    const seen = new Set<string>();
    for (const opt of node.options) {
      const attr = opt.attributeName();
      if (seen.has(attr) || node.getOptionValueSource(attr) !== "cli") continue;
      seen.add(attr);
      const rawLong = (opt.long ?? "").replace(/^--/, "");
      const key = opt.negate ? rawLong.replace(/^no-/, "") : rawLong;
      const val = node.getOptionValue(attr);
      if (Array.isArray(val)) {
        const list = val.map(String);
        multiValues.set(key, list);
        if (list.length > 0) values.set(key, list[list.length - 1]!);
      } else if (typeof val === "string") { values.set(key, val); multiValues.set(key, [val]); }
      else if (typeof val === "boolean") flags.add(val ? key : `no-${key}`);
    }
  }
  const rawArgs = [...subPrefix, ...matchedCmd.args];
  if (topCommand === "") { const [command = "help", ...positionals] = rawArgs; return { command, positionals, values, multiValues, flags }; }
  return { command: topCommand, positionals: rawArgs, values, multiValues, flags };
}

const configureCmd = (cmd: Command) =>
  cmd.helpOption(false).exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} }).allowExcessArguments(true);

function attachCommandTree(parent: Command, spec: CliSubcommandSpec, handler: (args: ParsedArgs) => Promise<void> | void, topName?: string, subPrefix: readonly string[] = []): void {
  const cmd = configureCmd(parent.command(spec.name).aliases([...(spec.aliases ?? [])]));
  const top = topName ?? spec.name;
  const def = spec.defaultSubcommand ? spec.subcommands?.find(sub => sub.name === spec.defaultSubcommand) : undefined;
  registerScopedOptions(cmd, {
    values: [...(spec.values ?? []), ...(def?.values ?? [])],
    multiValues: [...(spec.multiValues ?? []), ...(def?.multiValues ?? [])],
    flags: [...(spec.flags ?? []), ...(def?.flags ?? [])],
  });
  cmd.action(async () => { await handler(extractParsedArgs(cmd, top, subPrefix)); });
  for (const sub of spec.subcommands ?? []) attachCommandTree(cmd, sub, handler, top, [...subPrefix, sub.name]);
}

function buildCliProgram(onDispatch: (group: CommandGroup, args: ParsedArgs) => Promise<void> | void): Command {
  const program = configureCmd(new Command("notes"));
  registerScopedOptions(program, {});
  program.action(async () => { await onDispatch("legacy", extractParsedArgs(program, "", [])); });
  for (const spec of LEGACY_COMMAND_SPECS) attachCommandTree(program, spec, args => onDispatch(spec.name === "report" ? "report" : "legacy", args));
  registerAdminCommands(program, (p, s, h) => attachCommandTree(p, s, h), args => onDispatch("admin", args));
  return program;
}

function prepareScopedParse(program: Command, argv: readonly string[]): Command {
  let target = program;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (token.startsWith("--") && !token.includes("=") && collectOptionSets(target).valueOptions.has(token.slice(2))) i += 1;
      continue;
    }
    const nextCmd = target.commands.find(sub => sub.name() === token || sub.aliases().includes(token));
    if (!nextCmd) break;
    target = nextCmd;
    if (target.commands.length === 0) break;
  }
  const { valueOptions, flagOptions } = collectOptionSets(target);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") break;
    if (!token.startsWith("--")) continue;
    const eq = token.indexOf("=");
    if (eq !== -1) { const key = token.slice(2, eq); if (flagOptions.has(key)) throw new CliError(t("cli.flagNoValue", { key })); continue; }
    const key = token.slice(2);
    if (valueOptions.has(key)) {
      const next = argv[i + 1], nextKey = next?.startsWith("--") ? (next.slice(2).split("=")[0] ?? "") : "";
      if (next === undefined || (nextKey && (valueOptions.has(nextKey) || flagOptions.has(nextKey)))) throw new CliError(t("cli.optionNeedsValue", { key }));
      i += 1;
    }
  }
  return target;
}

function translateCommanderError(error: unknown, targetCmd: Command): never {
  if (error instanceof CliError) throw error;
  if (error instanceof CommanderError) {
    const msg = error.message ?? "", { flagOptions } = collectOptionSets(targetCmd);
    if (error.code === "commander.optionMissingArgument") throw new CliError(t("cli.optionNeedsValue", { key: /'--?([^'\s=]+)/.exec(msg)?.[1] ?? "" }));
    if (error.code === "commander.unknownOption") {
      const raw = /'--?([^'\s]+)/.exec(msg)?.[1] ?? "", [baseKey = ""] = raw.split("=");
      if (raw.includes("=") && flagOptions.has(baseKey)) throw new CliError(t("cli.flagNoValue", { key: baseKey }));
      throw new CliError(t("cli.unknownOption", { key: baseKey }));
    }
    throw new CliError(msg);
  }
  throw error;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let captured: ParsedArgs | null = null;
  const program = buildCliProgram((_g, args) => { captured = args; });
  const targetCmd = prepareScopedParse(program, argv);
  try { program.parse([...argv], { from: "user" }); } catch (error) { translateCommanderError(error, targetCmd); }
  return captured ?? { command: "help", positionals: [], values: new Map(), multiValues: new Map(), flags: new Set() };
}

const pathContains = (root: string, target: string) => target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** Resolves project reference (`inbox`, id, path, or name) or infers from cwd/workspace ownership. */
export function resolveProject(ref: string | undefined, projects: readonly BoardProject[], cwd: string, workspaces: readonly BoardWorkspace[] = []): BoardProject {
  const byPath = (target: string): BoardProject | null => {
    const resolved = path.resolve(target);
    const matches = workspaces.filter(ws => pathContains(path.resolve(ws.cwd), resolved)).sort((a, b) => path.resolve(b.cwd).length - path.resolve(a.cwd).length);
    const closest = matches[0];
    if (closest) {
      const equallyClose = matches.filter(ws => path.resolve(ws.cwd).length === path.resolve(closest.cwd).length);
      if (new Set(equallyClose.map(ws => ws.projectId)).size > 1) throw new CliError(t("cli.ambiguousWorkspace", { target }));
      if (closest.projectId === null) return null;
      const project = projects.find(p => p.id === closest.projectId);
      if (!project) throw new CliError(t("cli.workspaceProjectMissing", { target }));
      return project;
    }
    let best: BoardProject | null = null;
    for (const project of projects) {
      if (!project.path) continue;
      const root = path.resolve(project.path);
      if (pathContains(root, resolved) && (!best || root.length > path.resolve(best.path).length)) best = project;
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
  const byId = projects.find(p => p.id === wanted);
  if (byId) return byId;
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
  const canonical = (value: string) => paths.get(value) ?? (paths.set(value, realpath(value).catch(() => path.resolve(value))), paths.get(value)!);
  const [target, canonicalProjects, canonicalWorkspaces] = await Promise.all([
    canonical(ref?.trim() || cwd),
    Promise.all(projects.map(async p => ({ ...p, path: p.path ? await canonical(p.path) : "" }))),
    Promise.all(workspaces.map(async ws => ({ ...ws, cwd: await canonical(ws.cwd) }))),
  ]);
  const project = resolveProject(undefined, canonicalProjects, target, canonicalWorkspaces);
  return projects.find(c => c.id === project.id)!;
}

export const usage = () => `${t("cli.usage").trimEnd()}\n\n${adminUsage()}\n`;

export function terminalSafe(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

const formatTime = (value: string) => { const time = Date.parse(value); return Number.isFinite(time) ? t("cli.utcTime", { time: new Date(time).toISOString().slice(0, 16).replace("T", " ") }) : value; };
const kindLabel = (kind: NoteFields["kind"]) => ({ task: t("cli.kindTask"), prompt: t("cli.kindPrompt"), idea: t("cli.kindIdea") })[kind];
const statusLabel = (status: NoteFields["status"]) => ({ inbox: t("serverStore.inbox"), todo: t("cli.statusTodo"), doing: t("cli.statusDoing"), done: t("cli.statusDone") })[status];

function parseDue(raw: string | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value === "today") return localDay();
  if (value === "tomorrow") return addDays(localDay(), 1);
  const offset = /^\+(\d{1,3})$/.exec(value);
  return offset ? addDays(localDay(), Number(offset[1])) : dueSchema.parse(raw.trim());
}

function formatItem(item: BoardItem, projectName: string): string {
  const marks = `${item.pinned ? "📌" : " "}${item.priority === "high" ? "!" : " "}`;
  const status = item.kind === "task" ? statusLabel(item.status).padEnd(5) : "     ";
  return t("cli.item", { kind: kindLabel(item.kind).padEnd(6), status, marks, id: item.id, title: item.title, project: projectName, trash: item.deletedAt ? t("cli.trash") : "", revision: item.revision, time: formatTime(item.updatedAt) });
}

const sortItems = (items: BoardItem[]) => [...items].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

export async function readLimited(chunks: AsyncIterable<Buffer | string>, maxBytes: number, label: string): Promise<string> {
  const buffers: Buffer[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if ((total += buffer.length) > maxBytes) throw new CliError(t("cli.streamTooLarge", { label, maxBytes }));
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
  return file === "-" || file === "/dev/stdin"
    ? deps.readStdin(MAX_BODY_BYTES)
    : readFileLimited(path.resolve(deps.cwd, file), MAX_BODY_BYTES, t("cli.bodyFile"), t("cli.stdinHint"));
}

const megabytes = (bytes: number) => t("cli.megabytes", { count: Math.round(bytes / (1024 * 1024)) });

async function readEveryBoard(deps: CliDeps, projects: readonly BoardProject[]) {
  const { entries, unavailable } = await deps.store.readEntries();
  const byFile = new Map(projects.map(p => [deps.store.boardFile(p.id), p.id]));
  return {
    boards: entries.map(e => e.snapshot),
    unavailable: unavailable.map(b => ({ projectId: b.projectId ?? byFile.get(b.file) ?? null, bytes: b.bytes, reason: b.reason })),
  };
}
type Unavailable = Awaited<ReturnType<typeof readEveryBoard>>["unavailable"];

function describeUnavailable(unavailable: Unavailable, nameOf: (projectId: string) => string): string {
  const each = unavailable.map(b => {
    const project = b.projectId ? t("cli.projectQuoted", { name: nameOf(b.projectId) }) : t("cli.removedProject");
    const limit = megabytes(b.reason === "file" ? BOARD_FILE_LIMIT_BYTES : OVERVIEW_LIMIT_BYTES);
    return t(b.reason === "file" ? "cli.unavailableFile" : "cli.unavailableTotal", { project, size: megabytes(b.bytes), limit });
  });
  return t("cli.unavailableBoards", { count: unavailable.length, projects: joinList(each) });
}

const projectsWithInbox = async (deps: CliDeps): Promise<BoardProject[]> => [inbox(), ...(await deps.loadProjects())];
const PREFIX_ID_RE = /^[0-9a-f]{8}[0-9a-f-]{0,28}$/i;

async function locateItem(id: string, args: ParsedArgs, deps: CliDeps, projects: BoardProject[]): Promise<{ item: BoardItem; project: BoardProject }> {
  const isUuid = z.string().uuid().safeParse(id).success;
  if (!isUuid && !PREFIX_ID_RE.test(id)) throw new CliError(t("cli.invalidNoteId", { id }));
  const projectOf = (pid: string) => projects.find(p => p.id === pid) ?? { id: pid, name: t("serverStore.historicalProject", { id: pid.slice(-8) }), path: "" };
  if (args.values.has("project")) {
    const project = await resolveCliProject(args.values.get("project"), projects.filter(p => p.id !== INBOX_PROJECT_ID), deps);
    const matches = (await deps.store.read(project.id)).items.filter(x => (isUuid ? x.id === id : x.id.toLowerCase().startsWith(id.toLowerCase())));
    if (matches.length === 0) throw new CliError(t("cli.noteMissingInProject", { project: project.name, id }));
    if (matches.length > 1) throw new CliError(`Ambiguous task id prefix "${id}": ${matches.map(m => m.id).join(", ")}`);
    return { item: matches[0]!, project };
  }
  if (!isUuid) {
    const matches = await deps.store.findItemsByPrefix(id, { includeDeleted: true, limit: 5 }).catch(() => []);
    if (matches.length === 1) return { item: matches[0]!.item, project: projectOf(matches[0]!.projectId) };
    if (matches.length > 1) throw new CliError(`Ambiguous task id prefix "${id}": ${matches.map(m => m.item.id).join(", ")}`);
    throw new CliError(t("cli.noteNotFound", { id, hint: "" }));
  }
  if (typeof deps.store.getItem === "function") {
    const hit = await deps.store.getItem(id).catch(() => null);
    if (hit) return { item: hit.item, project: projectOf(hit.projectId) };
  }
  const { boards, unavailable } = await readEveryBoard(deps, projects);
  for (const board of boards) { const item = board.items.find(x => x.id === id); if (item) return { item, project: projectOf(board.projectId) }; }
  const hint = unavailable.length ? t("cli.noteInUnavailable", { details: describeUnavailable(unavailable, pid => projectOf(pid).name) }) : "";
  throw new CliError(t("cli.noteNotFound", { id, hint }));
}

const describeZodError = (error: z.ZodError) =>
  error.issues.map(i => t("cli.validationIssue", { field: i.path.join(".") || t("cli.input"), message: i.message })).join(t("cli.errorSeparator"));

export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  let exitCode = 0;
  const program = buildCliProgram(async (group, args) => {
    if (args.command === "help" || args.flags.has("help")) {
      const topic = args.command === "help" ? args.positionals[0] : args.command;
      deps.stdout(topic === "report" ? `${t("cli.reportUsage")}\n` : topic && ADMIN_COMMANDS.has(topic) ? `${adminSubcommandUsage(topic)}\n` : usage());
      exitCode = 0;
      return;
    }
    const json = args.flags.has("json");
    const emit = (human: string, data: unknown) =>
      deps.stdout(json ? JSON.stringify(data, null, 2) + "\n" : terminalSafe(human.endsWith("\n") ? human : human + "\n"));
    exitCode = group === "report" ? await runReportCli(args, deps, emit)
      : group === "admin" ? await runAdminCli(args, deps, { emit, readBody })
        : await runLegacyCommand(args, deps, emit);
  });
  const targetCmd = prepareScopedParse(program, argv);
  try { await program.parseAsync([...argv], { from: "user" }); } catch (error) { translateCommanderError(error, targetCmd); }
  return exitCode;
}

function createCliTaskService(deps: CliDeps): TaskService {
  const links = new LinkStore({ env: deps.env });
  let cliReconciler: StateReconciler | null = null;
  return new TaskService({
    boards: deps.store, links, env: deps.env,
    onTaskDone: async itemId => {
      cliReconciler ??= new StateReconciler({ boards: deps.store, taxonomy: new TaxonomyStore(pluginDataRoot(deps.env)), links, env: deps.env });
      await cliReconciler.onTaskCompleted(itemId).catch(() => undefined);
    },
  });
}

async function runLegacyCommand(args: ParsedArgs, deps: CliDeps, emit: (human: string, data: unknown) => void): Promise<number> {
  if (args.command === "projects") {
    const projects = await projectsWithInbox(deps);
    emit(projects.map(p => `${p.id}\t${p.name}\t${p.path || t("cli.inboxPath", { description: getInboxDescription() })}`).join("\n"), { projects });
    return 0;
  }

  if (args.command === "list") {
    const projects = await projectsWithInbox(deps);
    const nameOf = (pid: string) => projects.find(p => p.id === pid)?.name ?? t("serverStore.historicalProject", { id: pid.slice(-8) });
    const { boards, unavailable } = args.values.has("project")
      ? { boards: [await deps.store.read((await resolveCliProject(args.values.get("project"), projects.filter(p => p.id !== INBOX_PROJECT_ID), deps)).id)], unavailable: [] as Unavailable }
      : await readEveryBoard(deps, projects);
    const kind = args.values.has("kind") ? kindSchema.parse(args.values.get("kind")) : undefined;
    const status = args.values.has("status") ? statusSchema.parse(args.values.get("status")) : undefined;
    const trash = args.flags.has("trash"), all = args.flags.has("all");
    let items = sortItems(boards.flatMap(b => b.items)).filter(
      item => (trash ? item.deletedAt !== null : item.deletedAt === null)
        && (!kind || item.kind === kind) && (!status || item.status === status)
        && (all || trash || status || item.kind !== "task" || item.status !== "done"),
    );
    const limit = args.values.has("limit") ? z.coerce.number().int().positive().parse(args.values.get("limit")) : undefined;
    const total = items.length;
    if (limit) items = items.slice(0, limit);
    const lines = items.map(item => formatItem(item, nameOf(item.projectId)));
    if (limit && total > items.length) lines.push(t("cli.limited", { total, count: items.length }));
    if (!lines.length) lines.push(t("cli.empty"));
    if (unavailable.length) lines.push(describeUnavailable(unavailable, nameOf));
    emit(lines.join("\n"), {
      total, items: items.map(item => ({ ...item, projectName: nameOf(item.projectId) })),
      ...(unavailable.length ? { unavailable: unavailable.map(b => ({ ...b, projectName: b.projectId ? nameOf(b.projectId) : null })) } : {}),
    });
    return 0;
  }

  if (args.command === "add") {
    const projects = await deps.loadProjects(), effectiveCwd = deps.env.PASEO_AGENT_CWD ?? deps.cwd;
    const explicitRef = args.values.get("project");
    let project: BoardProject, inheritedPoolId: string | null = null;
    if (explicitRef?.trim()) {
      project = await resolveCliProject(explicitRef, projects, deps, effectiveCwd);
    } else {
      try { project = await resolveCliProject(undefined, projects, deps, effectiveCwd); }
      catch (error) {
        if (!(error instanceof CwdProjectUnmatchedError)) throw error;
        project = inbox();
        let wsId = deps.env.PASEO_WORKSPACE_ID?.trim() || null;
        if (!wsId && deps.loadWorkspaces) {
          const [workspaces, resolvedCwd] = await Promise.all([deps.loadWorkspaces().catch(() => []), realpath(effectiveCwd).catch(() => path.resolve(effectiveCwd))]);
          wsId = workspaces.filter(ws => ws.workspaceId && pathContains(path.resolve(ws.cwd), resolvedCwd))
            .sort((a, b) => path.resolve(b.cwd).length - path.resolve(a.cwd).length)[0]?.workspaceId ?? null;
        }
        if (wsId) inheritedPoolId = await new LinkStore({ env: deps.env }).spaceProjectOf(wsId).catch(() => null);
      }
    }
    if (!args.values.has("title")) throw new CliError(t("cli.titleRequired"));
    const fields: NoteFields = fieldsSchema.parse({
      kind: args.values.get("kind") ?? "task", title: args.values.get("title"), body: (await readBody(args, deps)) ?? "",
      status: args.values.get("status") ?? "todo", priority: args.flags.has("high") ? "high" : args.values.get("priority") ?? "normal",
      pinned: args.flags.has("pinned"), due: parseDue(args.values.get("due")) ?? null,
      tags: normalizeTags((args.values.get("tags") ?? "").split(",")),
      ...(inheritedPoolId ? { poolId: inheritedPoolId } : {}),
      lastActor: deps.env.PASEO_AGENT_ID ? "agent" : "user",
    });
    const requestId = args.values.get("request-id") ?? `cli-${randomUUID()}`;
    const result = await createCliTaskService(deps).writeBoard(
      { projectId: project.id, requestId, operation: { type: "create", fields } },
      { ...(deps.env.PASEO_AGENT_ID ? {} : { deriveUserLocks: true }) },
    );
    emit(
      t(result.replayed ? "cli.createdReplay" : "cli.created", { kind: kindLabel(fields.kind), title: fields.title, project: project.name, id: result.itemId }),
      { itemId: result.itemId, replayed: result.replayed, projectId: project.id, projectName: project.name, ...(inheritedPoolId ? { poolId: inheritedPoolId } : {}), requestId },
    );
    return 0;
  }

  if (["show", "update", "done", "delete", "restore"].includes(args.command)) {
    const id = args.positionals[0];
    if (!id) throw new CliError(t("cli.idRequired", { command: args.command }));
    const { item, project } = await locateItem(id, args, deps, await projectsWithInbox(deps));
    if (args.command === "show") {
      const loaded = args.flags.has("history") ? await deps.store.readHistory(item.projectId, item.id) : undefined;
      const historyText = loaded?.versions ? t("cli.snapshots", { snapshots: loaded.versions.map(v => t("cli.snapshot", { revision: v.revision, title: v.title, body: v.body })).join("\n\n") }) : "";
      const warning = loaded?.missing ? t("cli.missingSnapshots", { count: loaded.missingCount }) : "";
      emit(
        `${formatItem(item, project.name)}\n${item.body ? "\n" + item.body : t("cli.noBody")}${historyText}${warning}`,
        { ...item, projectName: project.name, ...(loaded ? { history: loaded.versions, historyMissing: loaded.missing, historyMissingCount: loaded.missingCount } : {}) },
      );
      return 0;
    }

    const requestId = args.values.get("request-id") ?? `cli-${randomUUID()}`;
    let operation: WriteBoardInput["operation"];
    if (args.command === "delete" || args.command === "restore") {
      operation = { type: args.command, id: item.id, expectedRevision: item.revision };
    } else {
      const partial: Partial<NoteFields> = {};
      if (args.command === "done") partial.status = "done";
      if (args.values.has("title")) partial.title = args.values.get("title");
      const body = await readBody(args, deps); if (body !== undefined) partial.body = body;
      if (args.values.has("kind")) partial.kind = kindSchema.parse(args.values.get("kind"));
      if (args.values.has("status")) partial.status = statusSchema.parse(args.values.get("status"));
      if (args.flags.has("high")) partial.priority = "high";
      else if (args.flags.has("normal")) partial.priority = "normal";
      else if (args.values.has("priority")) partial.priority = z.enum(["normal", "high"]).parse(args.values.get("priority"));
      if (args.flags.has("pinned")) partial.pinned = true; else if (args.flags.has("no-pinned")) partial.pinned = false;
      if (args.flags.has("no-due")) partial.due = null;
      const due = parseDue(args.values.get("due")); if (due !== undefined) partial.due = due;
      if (args.values.has("tags")) partial.tags = normalizeTags(args.values.get("tags")!.split(","));
      if (Object.keys(partial).length === 0) throw new CliError(t("cli.updateFieldRequired"));
      if (deps.env.PASEO_AGENT_ID && !args.flags.has("force") && item.kind === "task" && item.lockedFields?.length) {
        const locked = new Set<LockableTaskField>(item.lockedFields);
        for (const field of ["title", "body", "status", "priority"] as const) {
          if (partial[field] !== undefined && partial[field] !== item[field] && locked.has(field)) {
            throw new CliError(`FORBIDDEN_AGENT_ACTION: Task field '${field}' was explicitly locked by the user; pass --force only on explicit user instruction`);
          }
        }
      }
      partial.lastActor = deps.env.PASEO_AGENT_ID ? "agent" : "user";
      operation = { type: "update", id: item.id, expectedRevision: item.revision, fields: fieldsSchema.partial().parse(partial) };
    }
    const result = await createCliTaskService(deps).writeBoard(
      { projectId: item.projectId, requestId, operation },
      {
        clearAutoTransitionOnStatus: args.command === "done" || args.command === "update",
        force: args.flags.has("force"),
        ...(deps.env.PASEO_AGENT_ID ? {} : { deriveUserLocks: true }),
        previousItem: item,
      },
    );
    const updated = result.item ?? result.board.items.find(x => x.id === item.id)!;
    emit(t(result.replayed ? "cli.updatedReplay" : "cli.updated", { item: formatItem(updated, project.name) }), { ...updated, projectName: project.name, replayed: result.replayed, requestId });
    return 0;
  }

  throw new CliError(t("cli.unknownCommand", { command: args.command, usage: usage() }));
}

async function runReportCli(args: ParsedArgs, deps: CliDeps, emit: (human: string, data: unknown) => void): Promise<number> {
  const injected = deps.report, rootArg = args.values.get("root");
  const root = injected?.root ?? (rootArg ? path.resolve(deps.cwd, rootArg) : reportRoot(deps.env));
  const action = args.positionals[0];
  if (!action || action === "help") { deps.stdout(t("cli.reportUsage") + "\n"); return 0; }
  if (action === "publish") {
    const dir = args.values.get("dir");
    if (!dir) throw new CliError(t("cli.reportPublishDirRequired"));
    const designDir = path.resolve(deps.cwd, dir), port = parseReportPort(args.values.get("port"));
    const published = await publishReport({
      root, env: deps.env,
      request: { scope: "design", designDir, slug: args.values.get("slug") ?? path.basename(designDir), ...(args.values.get("key") ? { key: args.values.get("key")! } : {}), ...(args.values.get("title") ? { title: args.values.get("title")! } : {}) },
      ...(args.values.has("host") ? { host: args.values.get("host")! } : {}), ...(args.flags.has("local") ? { local: true } : {}),
      ...(port !== undefined ? { port } : {}), ...(injected?.ensureHub ? { ensureHub: injected.ensureHub } : {}),
    });
    emit(`${published.title}\n${published.url}`, published);
    return 0;
  }
  if (action === "list") {
    const records = await listExportRecords({ root });
    emit((records.length ? records.map(r => `${r.id}\t${r.status}\t${r.scope}\t${r.snapshotAt}\t${r.title}\t${r.url ?? ""}`) : [t("cli.reportListEmpty")]).join("\n"), { exports: records });
    return 0;
  }
  if (action === "stop") {
    const id = args.positionals[1] ?? args.values.get("id");
    if (!id) throw new CliError(t("cli.reportStopIdRequired"));
    emit(t("cli.reportStopped", { id }), await stopExport(id, { root, ...(injected?.stopHub ? { stopHub: injected.stopHub } : {}) }));
    return 0;
  }
  if (action === "serve") {
    const host = selectReportHost({ host: args.values.get("host"), local: args.flags.has("local") }), port = parseReportPort(args.values.get("port"));
    const readyFile = args.values.get("ready-file"), singleDir = args.values.get("dir") ? path.resolve(deps.cwd, args.values.get("dir")!) : null;
    const allowAllInterfaces = args.flags.has("all-interfaces") && !args.flags.has("local");
    const buildHash = resolveHubBuildHash(undefined, deps.env);
    let hub: ReportHubServerHandle, url: string;
    if (singleDir) {
      const h = await createReportServer({ dir: singleDir, host, ...(port !== undefined ? { port } : {}), ...(args.values.get("share-id") ? { shareId: args.values.get("share-id")! } : {}), buildHash });
      hub = { baseUrl: `http://${h.host}:${h.port}`, host: h.host, bindHost: h.bindHost, port: h.port, root, buildHash: h.buildHash, close: h.close };
      url = h.url;
    } else {
      hub = await createReportHubServer({ root, host, ...(port !== undefined ? { port } : {}), ...(allowAllInterfaces ? { allowAllInterfaces: true } : {}), buildHash });
      url = hub.baseUrl;
    }
    const state: ReportServerState = { pid: process.pid, host: hub.host, bindHost: hub.bindHost, port: hub.port, startedAt: new Date().toISOString() };
    await writeReportServerState(root, state);
    if (readyFile) await writeFile(readyFile, JSON.stringify({ host: hub.host, port: hub.port, url, buildHash: hub.buildHash }), "utf8");
    emit(t("cli.reportServerStarted", { url }), { url, host: hub.host, port: hub.port, root, single: Boolean(singleDir), pid: process.pid, buildHash: hub.buildHash });
    await new Promise<void>(resolve => {
      const done = () => void hub.close().finally(() => void clearReportServerState(root, process.pid).finally(() => { resolve(); process.exit(0); }));
      process.once("SIGINT", done);
      process.once("SIGTERM", done);
    });
    return 0;
  }
  throw new CliError(t("cli.reportUnknownAction", { action }));
}

function parseReportPort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value > 65535) throw new CliError(t("serverReport.invalidPort", { port: raw }));
  return value;
}

export async function loadPaseoProjects(env: Record<string, string | undefined>): Promise<BoardProject[]> {
  const errors: string[] = [];
  try {
    const { stdout } = await promisify(execFile)("paseo", ["project", "ls", "--json"], { env: env as NodeJS.ProcessEnv, timeout: 15_000, maxBuffer: MAX_PROJECTS_BYTES });
    return z.array(z.object({ projectId: z.string(), name: z.string(), path: z.string() })).parse(JSON.parse(stdout))
      .map(r => ({ id: r.projectId, name: r.name, path: r.path }));
  } catch (e) { errors.push(`paseo project ls: ${(e as Error).message}`); }
  try {
    const raw = await readFileLimited(path.join(paseoHome(env), "projects", "projects.json"), MAX_PROJECTS_BYTES, "projects.json ");
    const rows = z.array(z.object({ projectId: z.string(), rootPath: z.string(), displayName: z.string(), customName: z.string().nullable().optional(), archivedAt: z.string().nullable().optional() })).parse(JSON.parse(raw));
    return rows.filter(r => !r.archivedAt).map(r => ({ id: r.projectId, name: r.customName ?? r.displayName, path: r.rootPath }));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    errors.push(`projects.json: ${(e as Error).message}`);
  }
  throw new CliError(t("cli.projectsReadFailed", { errors: errors.join(t("cli.errorSeparator")) }));
}

export async function loadPaseoWorkspaces(env: Record<string, string | undefined>): Promise<BoardWorkspace[]> {
  try {
    const raw = await readFileLimited(path.join(paseoHome(env), "projects", "workspaces.json"), MAX_PROJECTS_BYTES, "workspaces.json ");
    const rows = z.array(z.object({ workspaceId: z.string(), projectId: z.string().nullable(), cwd: z.string().refine(path.isAbsolute), archivedAt: z.string().nullable() })).parse(JSON.parse(raw));
    return rows.flatMap(({ workspaceId, projectId, cwd, archivedAt }) => (!archivedAt ? [{ workspaceId, projectId, cwd }] : []));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new CliError(t("cli.workspacesReadFailed", { error: (error as Error).message }));
  }
}

export const loadCliLanguage = (env: Record<string, string | undefined>): Promise<string> => loadLocaleFromDisk({ env });

export async function main(argv = process.argv.slice(2)): Promise<void> {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => { if (error.code === "EPIPE") process.exit(0); });
  await loadCliLanguage(process.env);
  const deps: CliDeps = {
    store: new BoardStore(defaultStorageRoot()), loadProjects: () => loadPaseoProjects(process.env),
    loadWorkspaces: () => loadPaseoWorkspaces(process.env), stdout: text => process.stdout.write(text),
    readStdin: maxBytes => readLimited(process.stdin, maxBytes, t("cli.stdin")), cwd: process.cwd(), env: process.env,
  };
  const fail = (message: string, code: number) => { process.stderr.write(terminalSafe(message) + "\n"); process.exitCode = code; };
  try { process.exitCode = await runCli(argv, deps); }
  catch (error) {
    if (error instanceof CliError) fail(error.message, error.exitCode);
    else if (error instanceof z.ZodError) fail(t("cli.invalidArguments", { error: describeZodError(error) }), 2);
    else fail((error as Error).message ?? String(error), 1);
  } finally { deps.store.close(); closeUnifiedDb(); }
}

const invokedDirectly = (() => {
  try {
    if (!process.argv[1]) return false;
    const invoked = realpathSync(path.resolve(process.argv[1])), self = fileURLToPath(import.meta.url);
    return invoked === self || realpathSync(self) === invoked;
  } catch { return false; }
})();
if (invokedDirectly) void main();
