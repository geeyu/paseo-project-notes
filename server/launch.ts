import { t } from "../shared/text";
import { t as i18nT } from "../shared/i18n";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import pLimit from "p-limit";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import { atomicWriteFile, statKey } from "./atomic-io";
import { invalidateDaemonWorkspaceCache, restoreWorkspace, unarchiveAgent } from "./daemon-rpc";
import { launchInputSchema, launchReceiptSchema, NO_REPO_ID, type BindableWorkspace, type ChatNote, type LaunchAgent, type LaunchInput, type LaunchOptions, type LaunchReceipt, type LaunchRecord } from "../shared/launch";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import type { AnalyzeInput, AnalyzeResult } from "../shared/analyze";
import { fileReferences } from "../shared/files";
import { fileMeta } from "./files";
import { ProjectDirectory, withTimeout } from "./dashboard";
import { BoardStore, defaultStorageRoot, pluginDataRoot } from "./store";
import { acquireFileLock, isFileLockHeld, withFileLock } from "./file-lock";
import { SpacesService, spaceKeyForNote, spaceTitle } from "./spaces";
import type { SpaceEntry } from "../shared/spaces";
import type { WorkflowConfig } from "../shared/workflows";
import { resolveNoteRepoId } from "./orchestrate";
import { keyFromDirectory } from "./canvas/paths";
import { updateDesignKeyMeta } from "./design-library";
import { LinkStore } from "./links";
import type { DesignArchetype } from "../shared/canvas/design";
import { buildDesignLaunchPrompt, inferDesignIntent, type DesignIntentFocus } from "../shared/canvas/intent";
import type { UiTokenTheme } from "../shared/canvas/themes";
import { ENABLED_LABEL } from "../shared/canvas/prompts";
import { formatSkillGuidance, resolveDesignStageSkills, type WorkflowStore } from "./workflows";
import {
  agentPresets,
  budget,
  clearProviderCatalogs,
  clip,
  defaultProvider,
  loadLaunchOptions,
  managedCatalogDirectory,
  MAX_ERROR_CHARS,
  providerCatalog,
  type AgentPreset,
} from "./launch-presets";
import {
  bindableWorkspaces as listBindableWorkspaces,
  bindNewWorkspace,
  bindWorkspace,
  draftFromAgent as buildDraftFromAgent,
  syntheticLinkLaunchId,
  unbindWorkspace,
  type LaunchBindRuntime,
} from "./launch-bind";

export { agentPresets, clearProviderCatalogs, loadLaunchOptions, syntheticLinkLaunchId, type AgentPreset };

const execFileAsync = promisify(execFile);

/** Best-effort short HEAD probe used to seed `WORKSPACE_META_KEYS.LAST_HEAD` on fresh Space creation. */
async function probeGitHeadShort(cwd: string | null | undefined): Promise<string | null> {
  if (!cwd || cwd.startsWith("pn:")) return null;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd,
      timeout: 2_000,
      maxBuffer: 64 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      encoding: "utf8",
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export interface WorkspaceOwnershipInfo {
  workspaceId: string;
  records: LaunchRecord[];
  hasBoundRecord: boolean;
  hasManagedJournal: boolean;
  isPluginManaged: boolean;
  spaceEntry: SpaceEntry | null;
  linkedTaskIds: string[];
}

type Paseo = PluginHandlerContext["paseo"];
const journalSchema = launchReceiptSchema.omit({ replayed: true }).extend({
  inputHash: z.string(), projectId: launchInputSchema.shape.projectId.optional(), isolation: launchInputSchema.shape.isolation.optional(),
  // Since 0.12: the note it started from and when, for the status on task cards. Older records lack them.
  itemId: launchInputSchema.shape.itemId.optional(), sourceProjectId: launchInputSchema.shape.sourceProjectId.optional(), createdAt: z.string().max(40).optional(),
  /** When finishing its task archived this launch, so undoing completion knows what to bring back. */
  archivedAt: z.string().max(40).nullable().optional(),
  labels: launchInputSchema.shape.labels, poolId: launchInputSchema.shape.poolId, poolName: launchInputSchema.shape.poolName,

  /** A workspace the person linked to the note; it was not created by this plugin and is never archived by it. */
  bound: z.boolean().optional(),
});
type Journal = z.infer<typeof journalSchema>;
type Attachment = { type: "text"; mimeType: "text/plain"; contextKind?: string; title?: string; text: string } | { type: "uploaded_file"; id: string; fileName: string; mimeType: string; size: number; path: string };
type Prepared = { project: LaunchOptions["projects"][number] | null; note: BoardItem; attachments: Attachment[]; options?: Record<string, unknown> };
const message = (e: unknown) => e instanceof Error ? e.message : t("serverLaunch.operationFailed");

/**
 * Creates a projectless Paseo managed workspace (`source: { kind: "managed_directory" }`).
 * On older daemons that do not yet advertise `features.projectlessWorkspaces`, gracefully falls back to
 * a dedicated directory under `<pluginDataRoot>/<scratchFolder>/<scratchPrefix>-<suffix>`.
 */
export async function createManagedWorkspace(
  paseo: Paseo,
  options: {
    idempotencyKey: string;
    title: string;
    metadata?: Record<string, string | number | boolean | null>;
    scratchFolder: string;
    scratchPrefix: string;
    suffix: string;
  },
): Promise<{ workspace: PaseoWorkspaceHandle; fallbackDir: string | null }> {
  try {
    const workspace = await paseo.workspaces.create({
      idempotencyKey: options.idempotencyKey,
      title: options.title,
      ...(options.metadata ? { metadata: options.metadata } : {}),
      source: { kind: "managed_directory" },
    });
    return { workspace, fallbackDir: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error ?? "");
    const unsupported = /projectless|managed_directory|Update the host|invalid_union|Invalid discriminator/i.test(detail);
    if (!unsupported) throw error;
    const scratchDir = path.join(pluginDataRoot(), options.scratchFolder, `${options.scratchPrefix}-${options.suffix}`);
    await mkdir(scratchDir, { recursive: true });
    const workspace = await paseo.workspaces.create({
      idempotencyKey: `${options.idempotencyKey}:dir`,
      title: options.title,
      ...(options.metadata ? { metadata: options.metadata } : {}),
      source: { kind: "directory", path: scratchDir },
    });
    return { workspace, fallbackDir: scratchDir };
  }
}

/** The text a first prompt carries for a non-text attachment; the daemon renders uploaded_file the same way. */
function attachmentText(attachment: Attachment): string {
  return attachment.type === "text" ? attachment.text
    : [`Uploaded file: ${attachment.fileName}`, `Path: ${attachment.path}`, `MIME: ${attachment.mimeType}`, `Size: ${attachment.size} bytes`].join("\n");
}

function sourceAttachment(note: BoardItem, projectName: string) {
  // The task is the user's edited prompt. Source metadata must not reintroduce deleted note content.
  const statusLabel = {
    inbox: i18nT("serverLaunch.statusInbox") || "Inbox",
    todo: t("serverLaunch.todo"),
    doing: t("serverLaunch.doing"),
    done: t("serverLaunch.done"),
  }[note.status];
  const lines = [t("serverLaunch.sourceText", { id: note.id, project: projectName, title: note.title, status: statusLabel, priority: note.priority === "high" ? t("serverLaunch.yes") : t("serverLaunch.no") })];
  return { type: "text" as const, mimeType: "text/plain" as const, contextKind: "project-notes", title: t("serverLaunch.sourceTitle", { id: note.id.slice(0, 8), title: note.title }), text: lines.join("\n") };
}

const launchSuffix = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);
/** Launch records are a few hundred bytes; anything far larger is not one of ours and is skipped. */
const MAX_JOURNAL_BYTES = 64 * 1024;
/** The board-wide list carries at most this many records, newest first. */
const MAX_LISTED_RECORDS = 500;
const JOURNAL_FILE = /^[a-zA-Z0-9_-]{8,100}\.json$/;
const PENDING_STAGES = new Set<LaunchReceipt["stage"]>(["prepared", "creating_workspace", "workspace_ready", "creating_agent", "agent_ready", "sending"]);

/** The labels `start()` puts on the agent it creates. */
export const LAUNCH_LABEL = "project-notes.launch-id", ITEM_LABEL = "project-notes.item-id";
const terminal = (stage: LaunchReceipt["stage"]) => stage === "started" || stage === "rejected" || stage === "uncertain";

export interface LaunchServiceOptions {
  /** When present, launches follow the configured Space mode; absent keeps the legacy per-task behaviour. */
  workflows?: WorkflowStore;
  config?: WorkflowConfig;
  spaces?: SpacesService;
  /** First-class relation graph store for Space <-> Design <-> Task synchronization. */
  links?: LinkStore;
  /** The pool library, read when an independent design picks its default repository and records pool ownership. */
  taxonomy?: { read(): Promise<{ pools: Array<{ id: string; repoIds?: readonly string[] }> }> };
  /** Optional callback invoked when a launch links a task to a workspace (`space_task`). */
  onSpaceTaskLinked?: (info: { workspaceId: string; itemId: string; title?: string | null }) => void;
}

/** A launch is asynchronous, journaled before mutations, and never blindly retried. */
export class LaunchService {
  private accepting = new Map<string, Promise<LaunchReceipt>>();
  private active = new Map<string, { record: Journal; done: Promise<void> }>();
  private stopping = false;
  private reclaiming: Promise<void> | null = null;
  private reclaimPending = false;
  private resuming = new Set<string>();
  /** Per-Space queue: the concurrent check and the page creation of one Space never interleave. */
  private spaceGates = new Map<string, Promise<void>>();
  private readonly spaces: SpacesService;
  private readonly links: LinkStore;
  private readonly bindRuntime: LaunchBindRuntime;
  constructor(
    private readonly boards: BoardStore,
    private readonly projects = new ProjectDirectory(),
    private readonly root = path.join(defaultStorageRoot(), "..", "launches"),
    private readonly options: LaunchServiceOptions = {},
  ) {
    this.spaces = options.spaces ?? new SpacesService();
    const defaultLinksFile = path.basename(this.root) === "launches"
      ? path.join(path.dirname(this.root), "links.json")
      : path.join(this.root, "links.json");
    this.links = options.links ?? new LinkStore({ file: defaultLinksFile });
    this.bindRuntime = {
      boards: this.boards,
      links: this.links,
      scanRecords: () => this.scanRecords(),
      save: record => this.save(record),
      invalidateRecord: name => this.invalidateRecord(name),
      file: id => this.file(id),
      journalLock: id => this.journalLock(id),
      read: id => this.read(id),
    };
  }

  private async workflowConfig(): Promise<WorkflowConfig | null> {
    if (this.options.config) return this.options.config;
    if (this.options.workflows) return (await this.options.workflows.read()).config;
    return null;
  }

  private file(id: string) {
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new Error(t("serverLaunch.invalidId"));
    return path.join(this.root, id + ".json");
  }
  private async read(id: string): Promise<Journal | null> {
    try { return journalSchema.parse(JSON.parse(await readFile(this.file(id), "utf8"))); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error(t("serverLaunch.journalReadFailed")); }
  }
  private journalLock(id: string) { return path.join(this.root, `${id}.journal.lock`); }
  private async writeRecord(record: Journal, owned?: () => Promise<void>) {
    const target = this.file(record.launchId);
    await atomicWriteFile(target, JSON.stringify(record, null, 2) + "\n", {
      fsync: true, fsyncDir: true, mode: 0o600, dirMode: 0o700, beforeRename: owned,
    });
    this.invalidateRecord(`${record.launchId}.json`);
  }
  private invalidateRecord(name: string) {
    this.scanned.delete(name);
  }
  /** Every journal write (plain save and read-modify-write) holds the same per-record lock. */
  private async save(record: Journal) {
    this.file(record.launchId);
    await withFileLock(this.journalLock(record.launchId), async owned => {
      // Fields advanced through updateJournal (archive state, a rebuilt Space) win over a stale in-memory snapshot,
      // so an async save callback cannot overwrite markArchived or migrateWorkspace. However, when a run explicitly
      // transitions to `workspace_ready` with a newly allocated workspaceId (e.g. a resumed queued launch after Space
      // rebuild), the new workspaceId/spaceId is authoritative and must never be reverted to a stale disk value.
      const current = await this.read(record.launchId).catch(() => null);
      const assigningWorkspace = record.stage === "workspace_ready" && Boolean(record.workspaceId);
      const preserveSpaceId = !assigningWorkspace && Boolean(current?.spaceId) && current!.spaceId !== record.spaceId;
      const preserveWorkspaceId = !assigningWorkspace && Boolean(current?.workspaceId) && current!.workspaceId !== record.workspaceId;
      const next: Journal = current ? {
        ...record,
        ...(current.archivedAt !== record.archivedAt ? { archivedAt: current.archivedAt } : {}),
        ...(preserveSpaceId ? { spaceId: current.spaceId } : {}),
        ...(preserveWorkspaceId ? { workspaceId: current.workspaceId } : {}),
      } : record;
      await this.writeRecord(next, owned);
    });
  }
  /** Read-modify-write of one journal under a per-record lock, so concurrent edits (move Space, archive) never drop each other. */
  private async updateJournal(id: string, change: (record: Journal) => Journal | null): Promise<Journal | null> {
    this.file(id);
    return withFileLock(this.journalLock(id), async owned => {
      const current = await this.read(id);
      if (!current) return null;
      const next = change(current);
      if (!next) return current;
      await this.writeRecord(next, owned);
      return next;
    });
  }
  private receipt(record: Journal, replayed = false): LaunchReceipt {
    const { inputHash: _hash, projectId: _project, isolation: _isolation, itemId: _item, sourceProjectId: _source, createdAt: _created, archivedAt: _archived, labels: _labels, poolId: _poolId, poolName: _poolName, ...receipt } = record;
    // Room for the capped cause plus the guidance after it; also caps records written before the cap existed.
    return { ...receipt, error: receipt.error === null ? null : clip(receipt.error, MAX_ERROR_CHARS + 100), replayed };
  }
  private checkAlive() { if (this.stopping) throw new Error(t("serverLaunch.reloading")); }

  async status(id: string, paseo?: Paseo): Promise<LaunchReceipt | null> {
    let record = await this.read(id);
    const running = this.active.get(id);
    // rename exposes the terminal journal before directory fsync and run cleanup finish. Wait for our own terminal
    // save before returning it or recovering IDs; another process's terminal record must not await our ongoing RPCs.
    if (record && terminal(record.stage) && running && terminal(running.record.stage)) {
      await running.done;
      record = await this.read(id);
    }
    if (!record) return null;
    if (record.stage !== "started" && record.stage !== "rejected" && record.stage !== "queued" && !this.active.has(id) && !this.accepting.has(id)) {
      // Another plugin process is still running this launch: its journal is pending, not interrupted.
      if (await isFileLockHeld(path.join(this.root, `${id}.run.lock`))) return this.receipt(record, true);
      // Interrupted or an uncertain reply: look up, never create or send, what the daemon already made.
      let lookupComplete = false, agentLookupComplete = Boolean(record.agentId), found: { agentId: string; workspaceId: string | null } | null = null;
      let workspaceId = record.workspaceId, projectId = record.projectId, isolation = record.isolation;
      if (paseo && !record.agentId) {
        try {
          found = await this.findAgent(paseo, id);
          workspaceId ??= found?.workspaceId ?? null;
          agentLookupComplete = true;
        } catch { /* A failed lookup is not proof that no resource exists. */ }
      }
      if (paseo && !workspaceId && !found && !record.agentId && isolation !== "local" && isolation !== "managed") {
        try {
          const result = await this.findWorkspace(paseo, id, projectId ?? undefined);
          workspaceId = result.workspace?.id ?? null;
          if (result.workspace) { projectId = result.workspace.projectId ?? projectId; isolation = "worktree"; }
          lookupComplete = agentLookupComplete && result.complete;
        } catch { /* Keep uncertain when a complete read-only scan is unavailable. */ }
      }
      const latest = await this.read(id);
      if (latest && (latest.stage !== record.stage || latest.workspaceId !== record.workspaceId || latest.agentId !== record.agentId)) return this.receipt(latest, true);
      if (record.stage === "prepared" && record.projectId && isolation === "worktree" && lookupComplete && !workspaceId && !found && !record.agentId) {
        const rejected: Journal = { ...record, stage: "rejected", error: t("serverLaunch.interruptedBeforeCreate") };
        await this.save(rejected);
        return this.receipt(rejected, true);
      }
      const recovered: Journal = { ...record, projectId, isolation, workspaceId, agentId: record.agentId ?? found?.agentId ?? null, stage: "uncertain", error: record.stage === "uncertain" ? record.error : t("serverLaunch.interruptedUncertain") };
      // Persist recovered identifiers at every interrupted stage, including a lost workspace.create reply.
      if (found || workspaceId !== record.workspaceId) await this.save(recovered);
      return this.receipt(recovered, true);
    }
    return this.receipt(record, true);
  }

  private async findAgent(paseo: Paseo, id: string): Promise<{ agentId: string; workspaceId: string | null } | null> {
    const result = await withTimeout(paseo.agents.list({ filter: { labels: { [LAUNCH_LABEL]: id }, includeArchived: true }, page: { limit: 5 } }), 5_000, t("serverLaunch.agentLookupTimeout"));
    const agent = result.entries.find(entry => entry.agent.labels?.[LAUNCH_LABEL] === id)?.agent;
    return agent ? { agentId: agent.id, workspaceId: agent.workspaceId ?? null } : null;
  }

  private async findWorkspace(paseo: Paseo, id: string, projectId?: string) {
    const end = Date.now() + 12_000, slug = `notes-${launchSuffix(id)}`;
    let cursor: string | undefined;
    const visited = new Set<string>();
    // query searches name/projectId/id, not worktreeSlug. Old journals lack projectId: scan all pages safely.
    for (let page = 0; page < 100 && Date.now() < end; page++) {
      const result = await withTimeout(paseo.workspaces.list({
        ...(projectId ? { filter: { projectId } } : {}), page: { limit: 100, ...(cursor ? { cursor } : {}) },
      }), Math.min(5_000, end - Date.now()), t("serverLaunch.workspaceLookupTimeout"));
      const workspace = result.entries.find(entry => entry.worktreeSlug === slug && (!projectId || entry.projectId === projectId));
      if (workspace) return { workspace, complete: true };
      if (!result.pageInfo.hasMore) return { workspace: null, complete: true };
      const next = result.pageInfo.nextCursor;
      if (!next || visited.has(next)) break;
      visited.add(next); cursor = next;
    }
    return { workspace: null, complete: false };
  }

  async start(raw: LaunchInput, paseo: Paseo): Promise<LaunchReceipt> {
    const input = launchInputSchema.parse(raw);
    const ongoing = this.accepting.get(input.launchId);
    if (ongoing) {
      await ongoing;
      const stored = await this.read(input.launchId);
      if (!stored || stored.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReused"));
      return this.receipt(stored, true);
    }
    const operation = this.accept(input, paseo);
    this.accepting.set(input.launchId, operation);
    try { return await operation; }
    finally { if (this.accepting.get(input.launchId) === operation) this.accepting.delete(input.launchId); }
  }
  private hash(input: LaunchInput) { return createHash("sha256").update(JSON.stringify(input)).digest("hex"); }

  /**
   * Starts an independent design (no note): supports both repo-backed worktrees and repo-less pure drawing mode
   * (`repoMode: "none"` or when no Paseo repository exists).
   */
  async startStandaloneDesign(
    input: { launchId: string; brief: string; poolId?: string; profileId?: string; archetype?: DesignArchetype; focus?: DesignIntentFocus; theme?: UiTokenTheme; repoMode?: "auto" | "none" },
    paseo: Paseo,
  ): Promise<{ agentId: string; workspaceId: string }> {
    const { launchId, brief, profileId, archetype, focus, theme } = input;
    const poolId = input.poolId && input.poolId !== INBOX_PROJECT_ID ? input.poolId : undefined;
    const intent = inferDesignIntent(brief, { ...(archetype ? { archetype } : {}), ...(focus ? { focus } : {}) });
    const repoMode = input.repoMode ?? (!poolId && intent.suggestedRepoMode === "none" ? "none" : "auto");
    const listed = await this.projects.list(paseo).catch(() => []);
    const valid = new Set(listed.map(project => project.projectId));
    const library = await this.options.taxonomy?.read().catch(() => null) ?? null;
    const pool = poolId ? library?.pools.find(value => value.id === poolId) : undefined;
    const poolIsProjectless = Boolean(pool && (pool.repoIds?.length ?? 0) === 0);
    const useRepo = repoMode !== "none" && !poolIsProjectless;
    const repoId = useRepo
      ? resolveNoteRepoId({ poolRepoIds: pool?.repoIds ?? [], firstProjectId: listed[0]?.projectId }, valid)
      : null;

    const suffix = launchSuffix(launchId);
    let providers: LaunchOptions["providers"];
    let agents: LaunchOptions["agents"];
    let project: LaunchOptions["project"] = null;
    if (repoId) {
      const options = await loadLaunchOptions(paseo, repoId, async () => listed);
      project = options.project;
      providers = options.providers;
      agents = options.agents;
    } else {
      const catalogDir = await managedCatalogDirectory();
      const [catalog, presetList] = await Promise.all([
        providerCatalog(paseo, catalogDir, budget(24_000)),
        agentPresets(paseo).catch(() => []),
      ]);
      providers = catalog.some(provider => provider.status === "loading")
        ? await providerCatalog(paseo, catalogDir, budget(24_000), true)
        : catalog;
      agents = presetList.map(({ id, name, provider, model, modeId, thinkingOptionId, notes }) => ({
        id, name, provider, model, modeId, thinkingOptionId, notes,
      }));
    }

    const picked = await defaultProvider(paseo, providers, agents, profileId);
    const title = `设计：${brief.trim().slice(0, 40)}`; // i18n-ignore
    let workspace: PaseoWorkspaceHandle;
    let fallbackDir: string | null = null;
    if (project) {
      workspace = await paseo.workspaces.create({
        idempotencyKey: `project-notes:${launchId}:workspace`,
        title,
        ...(poolId ? { metadata: { [WORKSPACE_META_KEYS.POOL_ID]: poolId } } : {}),
        source: project.kind === "git"
          ? { kind: "worktree", projectId: project.id, cwd: project.path, action: "branch-off", branchName: `design/${suffix}`, worktreeSlug: `design-${suffix}` }
          : { kind: "directory", projectId: project.id, path: project.path },
      });
    } else {
      const created = await createManagedWorkspace(paseo, {
        idempotencyKey: `project-notes:${launchId}:workspace`,
        title,
        ...(poolId ? { metadata: { [WORKSPACE_META_KEYS.POOL_ID]: poolId } } : {}),
        scratchFolder: "design-workspaces",
        scratchPrefix: "design",
        suffix,
      });
      workspace = created.workspace;
      fallbackDir = created.fallbackDir;
    }
    if (poolId) {
      const directory = workspace.directory ?? workspace.current()?.workspaceDirectory ?? fallbackDir;
      if (directory) await updateDesignKeyMeta(keyFromDirectory(directory), { poolId });
      await this.links.setSpaceProject(workspace.id, poolId).catch(() => undefined);
      await workspace.setMetadata({ [WORKSPACE_META_KEYS.POOL_ID]: poolId }).catch(() => undefined);
    }
    const workflowConfig = await this.workflowConfig().catch(() => null);
    const skillGuidance = workflowConfig ? formatSkillGuidance(resolveDesignStageSkills(workflowConfig), workflowConfig.skills.mode) : "";
    const promptBody = buildDesignLaunchPrompt(brief, intent, theme);
    const agent = await workspace.agents.create({
      idempotencyKey: `project-notes:${launchId}:agent`,
      config: {
        provider: `${picked.providerId}/${picked.modelId}`,
        ...(picked.modeId ? { modeId: picked.modeId } : {}),
        ...(picked.thinkingOptionId ? { thinkingOptionId: picked.thinkingOptionId } : {}),
        ...(picked.options ? { options: picked.options } : {}),
      },
      title,
      autoArchive: false,
      labels: { [ENABLED_LABEL]: "true" },
      prompt: `${promptBody}${skillGuidance}`,
    });
    return { agentId: agent.id, workspaceId: workspace.id };
  }

  private async accept(input: LaunchInput, paseo: Paseo): Promise<LaunchReceipt> {
    this.checkAlive();
    const existing = await this.read(input.launchId);
    if (existing) {
      if (existing.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReusedCheck"));
      return (await this.status(input.launchId, paseo))!;
    }
    // One plugin process runs a launch at a time; the lock also tells the others that its journal is live, not lost.
    let lock: Awaited<ReturnType<typeof acquireFileLock>>;
    try { lock = await acquireFileLock(path.join(this.root, `${input.launchId}.run.lock`)); }
    catch (error) {
      // A duplicate start from another process while the first is still running: report that live launch.
      const running = await this.read(input.launchId);
      if (!running) throw error;
      if (running.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReusedCheck"));
      return (await this.status(input.launchId, paseo))!;
    }
    try {
      const raced = await this.read(input.launchId);
      if (raced) {
        await lock.release();
        if (raced.inputHash !== this.hash(input)) throw new Error(t("serverLaunch.idReusedCheck"));
        return (await this.status(input.launchId, paseo))!;
      }
      const record: Journal = {
        launchId: input.launchId, inputHash: this.hash(input), projectId: input.projectId, isolation: input.isolation, itemId: input.itemId,
        sourceProjectId: input.sourceProjectId, createdAt: new Date().toISOString(), stage: "prepared", workspaceId: null, agentId: null, error: null,
        ...(input.labels ? { labels: input.labels } : {}), ...(input.poolId !== undefined ? { poolId: input.poolId } : {}),
        ...(input.poolName !== undefined ? { poolName: input.poolName } : {}),
        ...(input.defId ? { defId: input.defId } : {}), ...(input.workflowStage ? { workflowStage: input.workflowStage } : {}),
        ...(input.workflowVersion !== undefined ? { workflowVersion: input.workflowVersion } : {}),
      };
      await this.save(record);
      const run = Promise.resolve().then(() => this.run(record, input, paseo));
      const done = run.finally(async () => {
        await lock.release().catch(() => undefined);
        if (this.active.get(input.launchId)?.done === done) this.active.delete(input.launchId);
      });
      this.active.set(input.launchId, { record, done });
      void done.catch(() => undefined);
      return this.receipt(record);
    } catch (error) {
      await lock.release().catch(() => undefined);
      throw error;
    }
  }

  private async validate(input: LaunchInput, paseo: Paseo): Promise<Prepared> {
    const board = await this.boards.read(input.sourceProjectId);
    const note = board.items.find(x => x.id === input.itemId && !x.deletedAt);
    if (!note) throw new Error(t("serverLaunch.noteMissing"));
    const isManaged = input.isolation === "managed" || input.projectId === null;
    const options = await loadLaunchOptions(
      paseo,
      isManaged ? NO_REPO_ID : input.projectId!,
      () => this.projects.list(paseo),
      { allowProjectless: isManaged },
    );
    if (!isManaged && !options.project) throw new Error(t("serverLaunch.projectMissing"));
    if (input.isolation === "worktree" && options.project?.kind !== "git") throw new Error(t("serverLaunch.worktreeUnsupported"));
    if (input.baseBranch && (input.baseBranch.startsWith("-") || /[\r\n\0]/.test(input.baseBranch))) throw new Error(t("serverLaunch.invalidBranch"));
    const provider = options.providers.find(p => p.id === input.provider && p.status === "ready");
    if (!provider) throw new Error(t("serverLaunch.providerUnavailable"));
    const model = provider.models.find(m => m.id === input.model);
    if (!model) throw new Error(t("serverLaunch.modelUnavailable"));
    if (input.modeId && !provider.modes.some(m => m.id === input.modeId)) throw new Error(t("serverLaunch.modeUnavailable"));
    if (input.thinkingOptionId && !model.thinkingOptions.some(m => m.id === input.thinkingOptionId)) throw new Error(t("serverLaunch.thinkingUnavailable"));
    const sourceProject = input.sourceProjectId === INBOX_PROJECT_ID ? t("serverLaunch.inbox") : options.projects.find(project => project.id === input.sourceProjectId)?.name ?? input.sourceProjectId;
    let providerOptions: Record<string, unknown> | undefined;
    if (input.profileId) {
      const presets = await agentPresets(paseo);
      const preset = presets.find(value => value.id === input.profileId);
      if (!preset || preset.provider !== input.provider || (preset.model && preset.model !== input.model)
        || (preset.modeId ?? null) !== (input.modeId ?? null) || (preset.thinkingOptionId ?? null) !== (input.thinkingOptionId ?? null)) {
        throw new Error(t("serverLaunch.profileChanged"));
      }
      providerOptions = preset.options;
    }
    const attachments: Attachment[] = [sourceAttachment(note, sourceProject)];
    const missing: string[] = [];
    const references = [...new Map(fileReferences(note.body).map(reference => [reference.path, reference])).values()];
    const metas = await Promise.all(references.map(reference => fileMeta(reference.path)));
    for (const [index, reference] of references.entries()) {
      const meta = metas[index];
      if (!meta) { missing.push(reference.path); continue; }
      attachments.push({ type: "uploaded_file", id: createHash("sha256").update(meta.path).digest("hex").slice(0, 16), fileName: meta.name, mimeType: meta.mime, size: meta.size, path: meta.path });
    }
    if (missing.length) attachments.push({ type: "text", mimeType: "text/plain", text: t("serverLaunch.filesMissing", { files: missing.join("\n") }) });
    return { project: options.project, note, attachments, ...(providerOptions ? { options: providerOptions } : {}) };
  }

  /** Serialize launches targeting one Space, keyed by its Space key, so concurrent starts cannot both pass the gate. */
  private async withSpaceGate<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.spaceGates.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.spaceGates.set(key, tail);
    try { return await run; }
    finally { if (this.spaceGates.get(key) === tail) this.spaceGates.delete(key); }
  }

  private async run(record: Journal, input: LaunchInput, paseo: Paseo): Promise<void> {
    try {
      const prepared = await this.validate(input, paseo);
      const config = await this.workflowConfig();
      this.checkAlive(); record.stage = "creating_workspace"; await this.save(record); this.checkAlive();
      const project = prepared.project;
      const poolId = prepared.note.poolId ?? (prepared.note.projectId !== INBOX_PROJECT_ID ? prepared.note.projectId : null);
      const realPoolId = poolId && poolId !== INBOX_PROJECT_ID ? poolId : null;
      const spaceKey = config ? spaceKeyForNote(config.space.mode, prepared.note, project?.id ?? null) : null;
      const canUseSharedSpace = Boolean(
        config
        && spaceKey
        && (config.space.mode === "per-pool" || project !== null),
      );
      if (canUseSharedSpace && config && spaceKey) {
        const key = spaceKey;
        await this.withSpaceGate(key, async () => {
          // Across plugin processes, one Space's slot check and page creation must not interleave either.
          const spaceLock = await acquireFileLock(path.join(this.root, `space-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`));
          try {
            const spacePoolId = prepared.note.poolId ?? prepared.note.projectId;
            const title = spaceTitle(config, { poolName: input.poolName ?? null, repoName: project?.name ?? null, title: input.title, projectId: project?.id ?? null, poolId: spacePoolId, repoId: project?.id ?? null });
            let createdHandle: PaseoWorkspaceHandle | null = null;
            const spaceIsolation = project ? config.space.isolation : "managed";
            const baselineHead = project?.path ? await probeGitHeadShort(project.path) : null;
            const sharedMeta: Record<string, string> = {
              ...(realPoolId ? { [WORKSPACE_META_KEYS.POOL_ID]: realPoolId } : {}),
              ...(baselineHead ? { [WORKSPACE_META_KEYS.LAST_HEAD]: baselineHead } : {}),
            };
            const hasSharedMeta = Object.keys(sharedMeta).length > 0;
            const ensured = await this.spaces.ensureSpace(paseo, config, {
              key, projectId: project?.id ?? null, projectPath: project?.path ?? null, projectKind: project?.kind ?? null, poolId: spacePoolId, poolName: input.poolName ?? null,
              repoName: project?.name ?? null, title, isolation: spaceIsolation,
            }, async (idempotencyKey, workspaceTitle, isolation) => {
              const suffix = launchSuffix(idempotencyKey);
              if (!project || isolation === "managed") {
                const created = await createManagedWorkspace(paseo, {
                  idempotencyKey,
                  title: workspaceTitle,
                  ...(hasSharedMeta ? { metadata: sharedMeta } : {}),
                  scratchFolder: "managed-workspaces",
                  scratchPrefix: "space",
                  suffix,
                });
                createdHandle = created.workspace;
                return createdHandle;
              }
              createdHandle = await paseo.workspaces.create({
                idempotencyKey, title: workspaceTitle,
                ...(hasSharedMeta ? { metadata: sharedMeta } : {}),
                source: isolation === "worktree" ? {
                  kind: "worktree", projectId: project.id, cwd: project.path,
                  action: "branch-off", branchName: `notes/${suffix}`, worktreeSlug: `notes-${suffix}`,
                  ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
                } : { kind: "directory", projectId: project.id, path: project.path },
              });
              return createdHandle;
            });
            const workspaceId = ensured.entry.workspaceId;
            if (ensured.replacedWorkspaceId && ensured.replacedWorkspaceId !== workspaceId && ensured.migrateOldSpace) {
              await this.migrateWorkspace(ensured.replacedWorkspaceId, workspaceId).catch(() => undefined);
              await this.links.migrateWorkspaceLinks(ensured.replacedWorkspaceId, workspaceId).catch(() => undefined);
            }
            if (realPoolId) await this.links.setSpaceProject(workspaceId, realPoolId).catch(() => undefined);
            record.workspaceId = workspaceId; record.spaceId = workspaceId; record.stage = "workspace_ready"; await this.save(record);
            this.checkAlive();
            // A reused Space admits at most `concurrent` running pages; the rest wait in the ledger and resume later.
            const running = ensured.created ? 0 : await this.runningInSpace(paseo, workspaceId, record.launchId);
            if (running >= config.space.concurrent) {
              record.stage = "queued"; record.error = null;
              await this.saveQueuedInput(input);
              await this.save(record);
              return;
            }
            // P1-8: When a brand-new shared worktree Space is created, probe git HEAD from the actual
            // worktree directory rather than only the main repo root so a custom `baseBranch` never
            // false-triggers `commitChanged=true` on the first turn.
            if (ensured.created && project && spaceIsolation === "worktree") {
              const refHandle = paseo.workspaces.ref(workspaceId) as unknown as {
                directory?: string | null;
                current?: () => { workspaceDirectory?: string | null; directory?: string | null } | null;
                refresh?: () => Promise<{ workspaceDirectory?: string | null; directory?: string | null } | null | undefined>;
              } | null | undefined;
              const created = createdHandle as unknown as typeof refHandle;
              let wsDir =
                created?.directory
                ?? created?.current?.()?.workspaceDirectory
                ?? created?.current?.()?.directory
                ?? refHandle?.directory
                ?? refHandle?.current?.()?.workspaceDirectory
                ?? refHandle?.current?.()?.directory
                ?? null;
              if (!wsDir && typeof refHandle?.refresh === "function") {
                const refreshed = await withTimeout(Promise.resolve(refHandle.refresh()), 1_500, "workspace refresh").catch(() => null);
                wsDir = refreshed?.workspaceDirectory ?? refreshed?.directory ?? null;
              }
              const worktreeHead = wsDir && wsDir !== project.path ? await probeGitHeadShort(wsDir) : null;
              if (worktreeHead && worktreeHead !== baselineHead) {
                try {
                  await paseo.workspaces.ref(workspaceId).setMetadata({ [WORKSPACE_META_KEYS.LAST_HEAD]: worktreeHead });
                } catch (error) {
                  console.warn(`[project-notes] shared worktree LAST_HEAD metadata write failed: ${message(error)}`);
                }
              }
            }
            // Project-backed shared Spaces require `design.keys` metadata before starting a page; managed/projectless
            // Spaces degrade gracefully when an older host rejects `setMetadata` on managed workspaces.
            if (!project || spaceIsolation === "managed") {
              try {
                await this.spaces.bindDesign(paseo, workspaceId, input.itemId);
              } catch (error) {
                console.warn(`[project-notes] managed space design metadata write failed: ${message(error)}`);
              }
            } else {
              await this.spaces.bindDesign(paseo, workspaceId, input.itemId);
            }
            await this.createPage(record, input, prepared, createdHandle ?? paseo.workspaces.ref(workspaceId));
          } finally { await spaceLock.release().catch(() => undefined); }
        });
      } else {
        const suffix = launchSuffix(input.launchId);
        // P1-1: Atomically attach `paseo.notify.owner` (only for per-task workspaces, never polluting shared Spaces)
        // and seed `WORKSPACE_META_KEYS.LAST_HEAD` at creation time so first-turn commit detection has a baseline.
        const notifyOwner = input.labels?.["paseo.notify.owner"]?.trim() || null;
        const baselineHead = project?.path ? await probeGitHeadShort(project.path) : null;
        const perTaskMeta: Record<string, string> = {
          ...(realPoolId ? { [WORKSPACE_META_KEYS.POOL_ID]: realPoolId } : {}),
          ...(notifyOwner ? { "paseo.notify.owner": notifyOwner } : {}),
          ...(baselineHead ? { [WORKSPACE_META_KEYS.LAST_HEAD]: baselineHead } : {}),
        };
        const hasPerTaskMeta = Object.keys(perTaskMeta).length > 0;
        // Daemon-side idempotency (0.9): replaying this launch can never create a second workspace or agent.
        let agentWorkspace: PaseoWorkspaceHandle;
        if (!project || input.isolation === "managed") {
          const created = await createManagedWorkspace(paseo, {
            idempotencyKey: `project-notes:${input.launchId}:workspace`,
            title: input.title,
            ...(hasPerTaskMeta ? { metadata: perTaskMeta } : {}),
            scratchFolder: "managed-workspaces",
            scratchPrefix: "task",
            suffix,
          });
          agentWorkspace = created.workspace;
        } else {
          agentWorkspace = await paseo.workspaces.create({
            idempotencyKey: `project-notes:${input.launchId}:workspace`,
            title: input.title,
            ...(hasPerTaskMeta ? { metadata: perTaskMeta } : {}),
            source: input.isolation === "worktree" ? {
              kind: "worktree", projectId: project.id, cwd: project.path,
              action: "branch-off", branchName: `notes/${suffix}`, worktreeSlug: `notes-${suffix}`,
              ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
            } : { kind: "directory", projectId: project.id, path: project.path },
          });
        }
        record.workspaceId = agentWorkspace.id; record.stage = "workspace_ready"; await this.save(record);
        if (realPoolId) await this.links.setSpaceProject(agentWorkspace.id, realPoolId).catch(() => undefined);
        const wsDir = agentWorkspace.directory ?? agentWorkspace.current?.()?.workspaceDirectory ?? null;
        const actualHead = (wsDir && wsDir !== project?.path ? await probeGitHeadShort(wsDir) : null) ?? baselineHead;
        // The canvas keys off the Space, not the agent: recreating the agent keeps this id, so a relaunch cannot orphan it.
        try {
          await paseo.workspaces.ref(record.workspaceId ?? "").setMetadata({
            "design.key": `note-${input.itemId}`,
            ...(realPoolId ? { [WORKSPACE_META_KEYS.POOL_ID]: realPoolId } : {}),
            ...(notifyOwner ? { "paseo.notify.owner": notifyOwner } : {}),
            ...(actualHead ? { [WORKSPACE_META_KEYS.LAST_HEAD]: actualHead } : {}),
          });
        } catch (error) { console.warn(`[project-notes] workspace metadata write failed: ${message(error)}`); }
        await this.createPage(record, input, prepared, agentWorkspace);
      }
    } catch (e) {
      const noMutation = record.stage === "prepared" || record.stage === "queued";
      record.stage = noMutation ? "rejected" : "uncertain";
      const failure = noMutation ? "serverLaunch.failedBeforeCreate" : "serverLaunch.failedUncertain";
      // The receipt keeps its 600-character bound. Longer translations get room by trimming the cause first.
      const guidanceLength = Array.from(t(failure, { cause: "" })).length;
      const cause = clip(message(e), Math.max(1, Math.min(MAX_ERROR_CHARS, MAX_ERROR_CHARS + 100 - guidanceLength)));
      record.error = t(failure, { cause });
      try { await this.save(record); } catch { /* A prior durable stage still prevents automatic replay after restart. */ }
      await this.clearQueuedInput(input.launchId);
    }
  }

  private async createPage(record: Journal, input: LaunchInput, prepared: Prepared, agentWorkspace: PaseoWorkspaceHandle): Promise<void> {
    this.checkAlive(); record.stage = "creating_agent"; await this.save(record); this.checkAlive();
    // Serialize intermediate `onEvent` saves so they never race with each other or overwrite the terminal save,
    // and swallow intermediate persistence failures (the final save below is authoritative).
    let eventSave: Promise<void> = Promise.resolve();
    let settled = false;
    // The creation lifecycle names the agent before the provider is ready. Persist that id at once so the board can
    // open an initializing agent instead of waiting out the provider startup.
    let agent: Awaited<ReturnType<PaseoWorkspaceHandle["agents"]["create"]>>;
    try {
      agent = await agentWorkspace.agents.create({
        idempotencyKey: `project-notes:${input.launchId}:agent`,
        onEvent: snapshot => {
          if (settled || !snapshot.agentId || snapshot.agentId === record.agentId) return;
          record.agentId = snapshot.agentId;
          if (record.stage !== "started") {
            record.stage = "agent_ready";
            const copy: Journal = { ...record };
            eventSave = eventSave
              .then(() => (settled ? undefined : this.save(copy)))
              .catch(() => undefined);
          }
        },
        config: {
          provider: `${input.provider}/${input.model}`,
          ...(input.modeId ? { modeId: input.modeId } : {}),
          ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          ...(prepared.options ? { options: prepared.options } : {}),
        },
        title: input.title, autoArchive: false,
        labels: { ...(input.labels ?? {}), [LAUNCH_LABEL]: input.launchId, [ITEM_LABEL]: input.itemId },
        // One request creates the agent and starts its first turn: one wait instead of create-then-send, and the
        // daemon's idempotency key keeps a retried launch from starting the same task twice. The source note and the
        // files go into the prompt text: a creation request reaches every provider with its text, while structured
        // attachments are dropped by the daemon's creation lifecycle.
        prompt: [input.prompt, ...prepared.attachments.map(attachmentText)].join("\n\n"),
        clientMessageId: `project-notes-${input.launchId}`,
      });
    } finally {
      settled = true;
      await eventSave;
    }
    record.agentId = agent.id; record.pageId = agent.id; record.stage = "started"; record.error = null; await this.save(record);
    if (record.workspaceId && record.itemId) {
      const linked = await this.links.link({
        relation: "space_task",
        fromType: "space",
        fromId: record.workspaceId,
        toType: "task",
        toId: record.itemId,
      }).then(() => true, () => false);
      if (linked && this.options.onSpaceTaskLinked) {
        try {
          const maybePromise: unknown = this.options.onSpaceTaskLinked({
            workspaceId: record.workspaceId,
            itemId: record.itemId,
            title: prepared.note.title ?? input.title ?? null,
          });
          if (maybePromise && typeof (maybePromise as { catch?: unknown }).catch === "function") {
            void (maybePromise as Promise<unknown>).catch(() => undefined);
          }
        } catch { /* Never break launch on notification hook error */ }
      }
    }
    await this.clearQueuedInput(input.launchId);
  }

  private queuedFile(id: string) {
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(id)) throw new Error(t("serverLaunch.invalidId"));
    return path.join(this.root, `${id}.queued.json`);
  }
  private async saveQueuedInput(input: LaunchInput) {
    await atomicWriteFile(this.queuedFile(input.launchId), JSON.stringify(input), { dirMode: 0o700 });
  }
  private async readQueuedInput(id: string): Promise<LaunchInput | null> {
    try { return launchInputSchema.parse(JSON.parse(await readFile(this.queuedFile(id), "utf8"))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
  private async clearQueuedInput(id: string) { await unlink(this.queuedFile(id)).catch(() => undefined); }

  /** Running pages of one Space; the agent directory is authoritative, launch records are the offline fallback. */
  private async runningInSpace(paseo: Paseo, workspaceId: string, excludeLaunchId?: string): Promise<number> {
    const seenAgents = new Set<string>(), seenLaunches = new Set<string>();
    let count = 0, listed = false;
    try {
      // Read every non-archived agent, not only running ones: a just-created agent's absence from the directory can
      // then be told apart from one that is already idle.
      let cursor: string | undefined, complete = false;
      const visited = new Set<string>();
      for (let page = 0; page < 50; page++) {
        const result = await withTimeout(paseo.agents.list({
          filter: { includeArchived: false }, page: { limit: 200, ...(cursor ? { cursor } : {}) },
        }), 5_000, t("serverLaunch.agentLookupTimeout"));
        for (const { agent } of result.entries) {
          if (agent.workspaceId !== workspaceId) continue;
          seenAgents.add(agent.id);
          const launchId = (agent.labels ?? {})[LAUNCH_LABEL];
          if (launchId) seenLaunches.add(launchId);
          const status: string = agent.status;
          if (agent.archivedAt || (status !== "running" && status !== "initializing" && status !== "waiting")) continue;
          count++;
        }
        if (!result.pageInfo?.hasMore) { complete = true; break; }
        const next = result.pageInfo.nextCursor;
        if (!next || visited.has(next)) break;
        visited.add(next); cursor = next;
      }
      listed = complete;
    } catch { listed = false; /* Fall back to launch records below. */ }
    if (!listed) {
      // A partial or failed directory read is never authoritative: reset and count from launch records instead.
      count = 0; seenAgents.clear(); seenLaunches.clear();
      for (const record of await this.scanRecords()) {
        if (record.workspaceId !== workspaceId || record.stage !== "started" || !record.agentId || record.archivedAt) continue;
        count++;
        seenAgents.add(record.agentId);
        seenLaunches.add(record.launchId);
      }
    } else {
      // Projectless/managed Spaces may be omitted from plugin `agents.list()`; check known non-archived launch agents directly.
      const refFn = (paseo.agents as unknown as {
        ref?: (id: string) => { refresh?: () => Promise<unknown>; get?: () => Promise<unknown> } | null | undefined;
      })?.ref;
      if (typeof refFn === "function") {
        const missingRecords = (await this.scanRecords()).filter(
          record =>
            record.workspaceId === workspaceId
            && record.stage === "started"
            && record.agentId
            && !record.archivedAt
            && record.launchId !== excludeLaunchId
            && !seenAgents.has(record.agentId),
        );
        if (missingRecords.length > 0) {
          const limit = pLimit(6);
          await Promise.all(missingRecords.slice(0, 40).map(record => limit(async () => {
            const agentId = record.agentId!;
            try {
              const ref = refFn.call(paseo.agents, agentId);
              const reader = ref && typeof ref.refresh === "function"
                ? ref.refresh
                : ref && typeof ref.get === "function"
                  ? ref.get
                  : null;
              if (!reader) return;
              const raw = await withTimeout(Promise.resolve(reader.call(ref)), 2_000, t("serverLaunch.agentLookupTimeout"));
              if (!raw || typeof raw !== "object") return;
              const candidate = ("agent" in raw && raw.agent && typeof raw.agent === "object" ? raw.agent : raw) as Record<string, unknown>;
              seenAgents.add(agentId);
              seenLaunches.add(record.launchId);
              const status = typeof candidate.status === "string" ? candidate.status : "";
              if (candidate.archivedAt || (status !== "running" && status !== "initializing" && status !== "waiting")) return;
              count++;
            } catch { /* ignore individual refresh failures */ }
          })));
        }
      }
    }
    // Pages this process is still creating or started before the daemon directory sees them; an agent the directory
    // already knows (running or idle) is never counted twice.
    for (const { record } of this.active.values()) {
      if (record.workspaceId !== workspaceId || record.launchId === excludeLaunchId) continue;
      if (record.stage === "queued" || record.stage === "rejected" || record.stage === "uncertain" || record.stage === "prepared" || record.stage === "creating_workspace") continue;
      if (record.agentId && seenAgents.has(record.agentId)) continue;
      if (seenLaunches.has(record.launchId)) continue;
      count++;
    }
    return count;
  }

  /** Resume queued launches in FIFO order when their Space has a free concurrent slot; called from reads and agent events. */
  async reclaimQueued(paseo: Paseo): Promise<void> {
    // A wake that arrives while a pass is running must not be merged into it: the pass may have already skipped the
    // launch that just became eligible, so run one more pass before settling.
    if (this.reclaiming) { this.reclaimPending = true; return this.reclaiming; }
    let run!: Promise<void>;
    run = (async () => {
      try {
        for (;;) {
          this.reclaimPending = false;
          await this.doReclaim(paseo);
          if (this.reclaimPending) continue;
          // The pending check and clearing `reclaiming` share one synchronous turn, so a wake that lands after this
          // pass starts a fresh run instead of being dropped at the tail.
          if (this.reclaiming === run) this.reclaiming = null;
          return;
        }
      } finally {
        if (this.reclaiming === run) this.reclaiming = null;
        if (this.reclaimPending) {
          this.reclaimPending = false;
          void this.reclaimQueued(paseo).catch(error => console.warn(`[project-notes] woken queue failed: ${message(error)}`));
        }
      }
    })();
    this.reclaiming = run;
    return run;
  }

  private async doReclaim(paseo: Paseo): Promise<void> {
    const config = await this.workflowConfig();
    if (!config || config.space.mode === "per-task") return;
    const records = (await this.scanRecords()).filter(record => record.stage === "queued").sort((a, b) => a.at.localeCompare(b.at) || a.launchId.localeCompare(b.launchId));
    if (!records.length) return;
    const file = await this.spaces.read();
    const base = new Map<string, number>();
    const reserved = new Map<string, number>();
    for (const record of records) {
      const active = this.active.get(record.launchId);
      if (active) {
        // Its run is still finishing the queued journal write; check the slot again once it settles.
        if (active.record.stage === "queued") void active.done.then(() => this.reclaimQueued(paseo)).catch(() => undefined);
        continue;
      }
      const accepting = this.accepting.get(record.launchId);
      if (accepting) { void accepting.then(() => this.reclaimQueued(paseo)).catch(() => undefined); continue; }
      const workspaceId = record.workspaceId;
      if (!workspaceId) continue;
      const entry = Object.values(file.entries).find(value => value.workspaceId === workspaceId);
      if (!entry || entry.state === "archived") { await this.rejectQueued(record.launchId, t("spaces.spaceClosed")); continue; }
      if (!base.has(workspaceId)) base.set(workspaceId, await this.runningInSpace(paseo, workspaceId));
      const used = base.get(workspaceId)! + (reserved.get(workspaceId) ?? 0);
      if (used >= config.space.concurrent) continue;
      const input = await this.readQueuedInput(record.launchId).catch(() => null);
      if (!input) { await this.rejectQueued(record.launchId, t("serverLaunch.queueInputMissing")); continue; }
      const current = await this.read(record.launchId);
      if (!current || current.stage !== "queued") continue;
      reserved.set(workspaceId, (reserved.get(workspaceId) ?? 0) + 1);
      this.resuming.add(record.launchId);
      const op = (async () => {
        const lock = await acquireFileLock(path.join(this.root, `${record.launchId}.run.lock`));
        try {
          const latest = await this.read(record.launchId);
          if (!latest || latest.stage !== "queued") return;
          const entry = this.active.get(record.launchId);
          if (entry) entry.record = latest;
          await this.run(latest, input, paseo);
        } finally { await lock.release().catch(() => undefined); }
      })().finally(() => this.resuming.delete(record.launchId));
      this.active.set(record.launchId, { record: current, done: op });
      void op
        .finally(() => { if (this.active.get(record.launchId)?.done === op) this.active.delete(record.launchId); })
        .catch(() => undefined);
    }
  }

  private async rejectQueued(launchId: string, error: string) {
    if (this.resuming.has(launchId)) return;
    const record = await this.read(launchId);
    if (!record || record.stage !== "queued") return;
    await this.save({ ...record, stage: "rejected", error });
    await this.clearQueuedInput(launchId);
  }
  /** Cancel one queued launch; a launch already started or finished is refused. */
  async cancelQueued(launchId: string): Promise<void> {
    const record = await this.read(launchId);
    if (!record) throw new Error(t("serverLaunch.invalidId"));
    if (record.stage === "rejected") return;
    if (record.stage !== "queued" || this.resuming.has(launchId)) throw new Error(t("serverLaunch.notQueued"));
    await this.save({ ...record, stage: "rejected", error: t("spaces.queuedCancelled") });
    await this.clearQueuedInput(launchId);
  }
  /** Cancel every queued page of a Space, e.g. when the person closes it by hand. */
  async cancelQueuedInWorkspace(workspaceId: string): Promise<void> {
    for (const record of await this.scanRecords()) {
      if (record.stage === "queued" && record.workspaceId === workspaceId && !this.resuming.has(record.launchId)) {
        await this.rejectQueued(record.launchId, t("spaces.spaceClosed"));
      }
    }
  }

  // ---- Workspace binding & agent draft delegation ------------------------------------

  bindableWorkspaces(
    paseo: Paseo,
    extraWorkspaceIds?: Iterable<string>,
    agentIdByWorkspace?: ReadonlyMap<string, string>,
  ): Promise<BindableWorkspace[]> {
    return listBindableWorkspaces(paseo, extraWorkspaceIds, agentIdByWorkspace);
  }

  bind(input: { itemId: string; sourceProjectId: string; workspaceId: string; agentId?: string; syncDesigns?: boolean }, paseo: Paseo): Promise<LaunchRecord> {
    return bindWorkspace(this.bindRuntime, input, paseo);
  }

  draftFromAgent(
    agentId: string,
    paseo: Paseo,
    options: { pools?: ReadonlyArray<{ id: string; name: string; repoIds?: readonly string[] }>; analyze?: (input: AnalyzeInput) => Promise<AnalyzeResult> } = {},
  ): Promise<{ title: string; body: string; workType: "requirement" | "bug" | "chore"; poolId: string | null }> {
    return buildDraftFromAgent(agentId, paseo, options);
  }

  bindNew(
    input: { workspaceId: string; agentId?: string; title: string; body: string; workType?: "requirement" | "bug" | "chore"; poolId?: string | null; syncDesigns?: boolean },
    paseo: Paseo,
  ): Promise<LaunchRecord> {
    return bindNewWorkspace(this.bindRuntime, input, paseo);
  }

  unbind(launchId: string): Promise<{ workspaceId: string | null }> {
    return unbindWorkspace(this.bindRuntime, launchId);
  }

  /** Tries to unarchive the session/workspace; false means the caller should restart a new session for the note. */
  async restoreArchived(input: { launchId?: string; agentId?: string | null; workspaceId?: string | null }): Promise<{ restored: boolean; agentId: string | null; workspaceId: string | null; wasProjectless: boolean }> {
    const record = input.launchId ? await this.read(input.launchId).catch(() => null) : null;
    const workspaceId = record?.workspaceId ?? input.workspaceId ?? null;
    const agentId = record?.agentId ?? input.agentId ?? null;
    const wasProjectless = Boolean(record && (record.projectId === null || record.isolation === "managed"));
    let workspaceBack = false, agentBack = false;
    if (workspaceId) {
      try { await restoreWorkspace(workspaceId); workspaceBack = true; } catch { /* shared Spaces restore their page agent instead */ }
    }
    if (agentId) {
      try { await unarchiveAgent(agentId); agentBack = true; } catch { /* reported below */ }
    }
    if (workspaceBack && workspaceId) {
      invalidateDaemonWorkspaceCache(workspaceId);
      await this.spaces.markActiveByWorkspaceId(workspaceId).catch(() => undefined);
      await this.markArchivedByWorkspaceId(workspaceId, false).catch(() => undefined);
    }
    if (agentId ? agentBack : workspaceBack) {
      if (record) await this.markArchived(record.launchId, false).catch(() => undefined);
      return { restored: true, agentId, workspaceId, wasProjectless };
    }
    return { restored: false, agentId, workspaceId, wasProjectless };
  }

  /**
   * Launch records for task cards (every note, newest first) or one note's detail (`itemId`). Unifies launch journals
   * (`launches/*.json`) with `links.json` (`space_task` edges) into one ledger so Agent-created tasks bound in a Space
   * surface automatically across cards, task details, SpacePanel, and DesignStatusService.
   */
  async records(options: { itemId?: string; paseo?: Paseo } = {}): Promise<{ revision: string; records: LaunchRecord[]; agents?: LaunchAgent[] }> {
    // A launch this process no longer runs (a reload or crash cut it short) is uncertain, as status() would report it.
    const [scanned, spaceTaskEdges] = await Promise.all([
      this.scanRecords(),
      this.links.list({ relation: "space_task" }).catch(() => []),
    ]);
    const journalRecords = scanned.map(record =>
      PENDING_STAGES.has(record.stage) && !this.active.has(record.launchId) && !this.accepting.has(record.launchId)
        ? { ...record, stage: "uncertain" as const }
        : record,
    );
    const coveredPairs = new Set<string>();
    for (const record of journalRecords) {
      if (record.workspaceId && record.itemId) {
        coveredPairs.add(`${record.workspaceId}\0${record.itemId}`);
      }
    }
    const synthetic: LaunchRecord[] = [];
    for (const edge of spaceTaskEdges) {
      const workspaceId = edge.fromId;
      const taskId = edge.toId;
      if (!workspaceId || !taskId) continue;
      const pairKey = `${workspaceId}\0${taskId}`;
      if (coveredPairs.has(pairKey)) continue;
      coveredPairs.add(pairKey);
      synthetic.push({
        launchId: syntheticLinkLaunchId(workspaceId, taskId),
        itemId: taskId,
        stage: "started",
        workspaceId,
        agentId: null,
        error: null,
        at: edge.createdAt,
        archivedAt: null,
        bound: true,
      });
    }
    const records = synthetic.length > 0
      ? [...journalRecords, ...synthetic].sort((a, b) => b.at.localeCompare(a.at) || a.launchId.localeCompare(b.launchId))
      : journalRecords;
    const revision = createHash("sha256").update(JSON.stringify(records)).digest("hex").slice(0, 16);
    if (!options.itemId) return { revision, records: records.filter(record => record.itemId !== null).slice(0, MAX_LISTED_RECORDS) };
    const agents = options.paseo ? await this.itemAgents(options.paseo, options.itemId, records) : [];
    const launched = new Set(agents.flatMap(agent => agent.launchId ? [agent.launchId] : []));
    return { revision, records: records.filter(record => record.itemId === options.itemId || (record.itemId === null && launched.has(record.launchId))), agents };
  }

  private scanned = new Map<string, { key: string; record: LaunchRecord | null; sourceProjectId: string | null }>();
  private scanInFlight: Promise<LaunchRecord[]> | null = null;
  private scanRecords(): Promise<LaunchRecord[]> {
    if (this.scanInFlight) return this.scanInFlight;
    const run = (async (): Promise<LaunchRecord[]> => {
      let names: string[];
      try { names = (await readdir(this.root)).filter(name => JOURNAL_FILE.test(name)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") { this.scanned.clear(); return []; } throw e; }
      const seen = new Set(names);
      for (const name of [...this.scanned.keys()]) if (!seen.has(name)) this.scanned.delete(name);
      const limit = pLimit(12);
      const scanned = await Promise.all(names.map(name => limit(() => this.scanOne(name))));
      const records = scanned.filter((record): record is LaunchRecord => record !== null);
      return records.sort((a, b) => b.at.localeCompare(a.at) || a.launchId.localeCompare(b.launchId));
    })();
    this.scanInFlight = run;
    return run.finally(() => {
      if (this.scanInFlight === run) this.scanInFlight = null;
    });
  }

  private async scanOne(name: string): Promise<LaunchRecord | null> {
    const full = path.join(this.root, name);
    let info: BigIntStats;
    try {
      info = await stat(full, { bigint: true });
    } catch {
      this.scanned.delete(name);
      return null;
    }
    if (!info.isFile() || info.size > BigInt(MAX_JOURNAL_BYTES)) { this.scanned.delete(name); return null; }
    const key = statKey(info), cached = this.scanned.get(name);
    if (cached?.key === key) return cached.record;
    let handle;
    try { handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch { this.scanned.delete(name); return null; }
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || statKey(opened) !== key) {
        // Changed between the cache check and open: let the next scan read the new identity.
        this.scanned.delete(name);
        return null;
      }
      let record: LaunchRecord | null = null, sourceProjectId: string | null = null;
      try {
        const journal = journalSchema.parse(JSON.parse(await handle.readFile("utf8")));
        if (`${journal.launchId}.json` === name) {
          record = { launchId: journal.launchId, itemId: journal.itemId ?? null, stage: journal.stage, workspaceId: journal.workspaceId, agentId: journal.agentId,
            error: journal.error === null ? null : clip(journal.error, MAX_ERROR_CHARS + 100), at: journal.createdAt ?? info.mtime.toISOString(), archivedAt: journal.archivedAt ?? null,
            bound: journal.bound,
            ...(journal.spaceId !== undefined ? { spaceId: journal.spaceId } : {}),
            ...(journal.pageId !== undefined ? { pageId: journal.pageId } : {}),
            ...(journal.defId !== undefined ? { defId: journal.defId } : {}),
            ...(journal.workflowStage !== undefined ? { workflowStage: journal.workflowStage } : {}),
            ...(journal.workflowVersion !== undefined ? { workflowVersion: journal.workflowVersion } : {}) };
          sourceProjectId = journal.sourceProjectId ?? null;
        }
      } catch { /* Not a launch record (or half written by an older version): leave it out. */ }
      this.scanned.set(name, { key, record, sourceProjectId });
      return record;
    } finally { await handle.close(); }
  }

  private async itemAgents(paseo: Paseo, itemId: string, knownRecords?: readonly LaunchRecord[]): Promise<LaunchAgent[]> {
    const result = await withTimeout(paseo.agents.list({ filter: { labels: { [ITEM_LABEL]: itemId }, includeArchived: true }, page: { limit: 50 } }), 5_000, t("serverLaunch.agentLookupTimeout"));
    const listed: LaunchAgent[] = result.entries.filter(entry => entry.agent.labels?.[ITEM_LABEL] === itemId).map(({ agent }) => ({
      agentId: agent.id, launchId: agent.labels?.[LAUNCH_LABEL] ?? null, workspaceId: agent.workspaceId ?? null, title: agent.title ?? null,
      provider: agent.provider, status: agent.status, archivedAt: agent.archivedAt ?? null, createdAt: agent.createdAt, updatedAt: agent.updatedAt,
    }));
    const seen = new Set(listed.map(agent => agent.agentId));
    const refFn = (paseo.agents as unknown as {
      ref?: (id: string) => { refresh?: () => Promise<unknown>; get?: () => Promise<unknown> } | null | undefined;
    })?.ref;
    if (typeof refFn === "function") {
      const missingRecords = (knownRecords ?? await this.scanRecords()).filter(
        record => record.itemId === itemId && record.agentId && !record.archivedAt && !seen.has(record.agentId),
      );
      if (missingRecords.length > 0) {
        const limit = pLimit(6);
        const hydrated = await Promise.all(missingRecords.slice(0, 20).map(record => limit(async (): Promise<LaunchAgent | null> => {
          const agentId = record.agentId!;
          try {
            const ref = refFn.call(paseo.agents, agentId);
            const reader = ref && typeof ref.refresh === "function"
              ? ref.refresh
              : ref && typeof ref.get === "function"
                ? ref.get
                : null;
            if (!reader) return null;
            const raw = await withTimeout(Promise.resolve(reader.call(ref)), 2_000, t("serverLaunch.agentLookupTimeout"));
            if (!raw || typeof raw !== "object") return null;
            const agent = ("agent" in raw && raw.agent && typeof raw.agent === "object" ? raw.agent : raw) as Record<string, unknown>;
            const id = typeof agent.id === "string" && agent.id ? agent.id : agentId;
            if (seen.has(id)) return null;
            const labels = agent.labels && typeof agent.labels === "object" ? agent.labels as Record<string, string> : undefined;
            const createdAt = typeof agent.createdAt === "string" ? agent.createdAt : record.at;
            const updatedAt = typeof agent.updatedAt === "string" ? agent.updatedAt : createdAt;
            return {
              agentId: id,
              launchId: labels?.[LAUNCH_LABEL] ?? record.launchId ?? null,
              workspaceId: typeof agent.workspaceId === "string" ? agent.workspaceId : record.workspaceId ?? null,
              title: typeof agent.title === "string" ? agent.title : null,
              provider: typeof agent.provider === "string" ? agent.provider : "",
              status: typeof agent.status === "string" ? agent.status : "idle",
              archivedAt: typeof agent.archivedAt === "string" ? agent.archivedAt : null,
              createdAt,
              updatedAt,
            };
          } catch {
            return null;
          }
        })));
        for (const agent of hydrated) {
          if (agent && !seen.has(agent.agentId)) {
            seen.add(agent.agentId);
            listed.push(agent);
          }
        }
      }
    }
    return listed;
  }

  /** Exact single-record lookup by launchId (never affected by the 500-record list cap). */
  async getRecordByLaunchId(launchId: string): Promise<LaunchRecord | null> {
    const journal = await this.read(launchId).catch(() => null);
    if (!journal) return null;
    const effectiveStage = PENDING_STAGES.has(journal.stage) && !this.active.has(journal.launchId) && !this.accepting.has(journal.launchId)
      ? ("uncertain" as const)
      : journal.stage;
    return {
      launchId: journal.launchId,
      itemId: journal.itemId ?? null,
      stage: effectiveStage,
      workspaceId: journal.workspaceId,
      agentId: journal.agentId,
      error: journal.error === null ? null : clip(journal.error, MAX_ERROR_CHARS + 100),
      at: journal.createdAt ?? new Date().toISOString(),
      archivedAt: journal.archivedAt ?? null,
      bound: journal.bound,
      ...(journal.spaceId !== undefined ? { spaceId: journal.spaceId } : {}),
      ...(journal.pageId !== undefined ? { pageId: journal.pageId } : {}),
      ...(journal.defId !== undefined ? { defId: journal.defId } : {}),
      ...(journal.workflowStage !== undefined ? { workflowStage: journal.workflowStage } : {}),
      ...(journal.workflowVersion !== undefined ? { workflowVersion: journal.workflowVersion } : {}),
    };
  }

  /**
   * Unbounded ownership & binding inspection for one `workspaceId` across ALL launch journals (`launches/*.json`),
   * `spaces.json`, and `links.json` (`space_task` edges). Never truncates at 500 records.
   */
  async inspectWorkspaceOwnership(workspaceId: string): Promise<WorkspaceOwnershipInfo> {
    const wsId = workspaceId.trim();
    const [scanned, spaceTaskEdges, spacesFile] = await Promise.all([
      this.scanRecords(),
      this.links.list({ relation: "space_task", fromType: "space", fromId: wsId }).catch(() => []),
      this.spaces.read().catch(() => ({ version: 1 as const, entries: {} as Record<string, SpaceEntry>, log: [] })),
    ]);
    const matchingJournals = scanned
      .filter(record => record.workspaceId === wsId)
      .map(record =>
        PENDING_STAGES.has(record.stage) && !this.active.has(record.launchId) && !this.accepting.has(record.launchId)
          ? { ...record, stage: "uncertain" as const }
          : record,
      );
    const spaceEntry = Object.values(spacesFile.entries).find(entry => entry.workspaceId === wsId) ?? null;
    const hasManagedJournal = matchingJournals.some(r => r.bound !== true);
    const isPluginManaged = hasManagedJournal || Boolean(spaceEntry);
    const coveredTaskIds = new Set(matchingJournals.map(r => r.itemId).filter((id): id is string => Boolean(id)));
    const synthetic: LaunchRecord[] = [];
    for (const edge of spaceTaskEdges) {
      if (!edge.toId || coveredTaskIds.has(edge.toId)) continue;
      coveredTaskIds.add(edge.toId);
      // Only treat orphan `space_task` links as manually bound (`bound: true`) on non-plugin-managed workspaces;
      // subtasks created inside a plugin-managed Space via `pm_task(create, bindCurrentSpace=true)` remain managed.
      synthetic.push({
        launchId: syntheticLinkLaunchId(wsId, edge.toId),
        itemId: edge.toId,
        stage: "started",
        workspaceId: wsId,
        agentId: null,
        error: null,
        at: edge.createdAt,
        archivedAt: null,
        bound: !isPluginManaged,
      });
    }
    const records = [...matchingJournals, ...synthetic];
    const hasBoundRecord = records.some(r => r.bound === true);
    const linkedTaskIds = [...new Set([
      ...records.map(r => r.itemId).filter((id): id is string => Boolean(id)),
      ...spaceTaskEdges.map(e => e.toId).filter((id): id is string => Boolean(id)),
    ])];
    return {
      workspaceId: wsId,
      records,
      hasBoundRecord,
      hasManagedJournal,
      isPluginManaged,
      spaceEntry,
      linkedTaskIds,
    };
  }

  /** All task ids linked to a workspace via launch journals (used by reconciler to merge with links.json). */
  async taskIdsForWorkspace(workspaceId: string): Promise<string[]> {
    const records = (await this.scanRecords()).filter(entry => entry.workspaceId === workspaceId && entry.itemId);
    return [...new Set(records.map(r => r.itemId!))];
  }

  /** All active (non-deleted) notes linked to a workspace, unifying `links.json` (`space_task`) and launch journals. */
  async notesForWorkspace(workspaceId: string): Promise<ChatNote[]> {
    const [records, linkIndex] = await Promise.all([
      this.scanRecords().catch(() => []),
      this.links.snapshotIndex().catch(() => null),
    ]);
    const order = new Map<string, string>();
    for (const record of records) {
      if (record.workspaceId !== workspaceId || !record.itemId) continue;
      const prev = order.get(record.itemId);
      if (!prev || record.at > prev) order.set(record.itemId, record.at);
    }
    for (const taskId of linkIndex?.tasksBySpace.get(workspaceId) ?? []) {
      if (!order.has(taskId)) order.set(taskId, "");
    }
    if (order.size === 0) return [];

    const taskIds = [...order.keys()];
    let itemById: Map<string, { projectId: string; item: BoardItem }>;
    if (typeof this.boards.getItemsByIds === "function") {
      itemById = await this.boards.getItemsByIds(taskIds, { includeDeleted: false }).catch(() => new Map());
    } else if (typeof this.boards.getItem === "function") {
      const foundList = await Promise.all(taskIds.map(id => this.boards.getItem(id).catch(() => null)));
      itemById = new Map();
      for (const found of foundList) {
        if (found && found.item.deletedAt === null) {
          itemById.set(found.item.id, found);
        }
      }
    } else if (typeof this.boards.readAll === "function") {
      const snapshots = await this.boards.readAll().catch(() => []);
      itemById = new Map();
      for (const snapshot of snapshots) {
        for (const item of snapshot.items) {
          if (order.has(item.id) && item.deletedAt === null) {
            itemById.set(item.id, { projectId: snapshot.projectId, item });
          }
        }
      }
    } else {
      itemById = new Map();
    }

    const results: Array<{ sortKey: string; note: ChatNote }> = [];
    for (const [taskId, fallbackAt] of order.entries()) {
      const found = itemById.get(taskId);
      if (!found || found.item.deletedAt !== null) continue;
      const { projectId, item } = found;
      const sortKey = `${item.status === "done" ? "0" : "1"}:${item.updatedAt || fallbackAt}`;
      results.push({
        sortKey,
        note: {
          projectId,
          itemId: item.id,
          title: item.title,
          status: item.status,
          workType: item.workType ?? null,
          ...(item.origin ? { origin: item.origin } : {}),
          ...(item.snapshot ? { hasSnapshot: true } : {}),
        },
      });
    }
    return results.sort((a, b) => b.sortKey.localeCompare(a.sortKey)).map(r => r.note);
  }

  /** The primary note a workspace is linked to (launched, bound, or linked via `links.json`); null when none. */
  async noteForWorkspace(workspaceId: string): Promise<ChatNote | null> {
    const notes = await this.notesForWorkspace(workspaceId);
    return notes[0] ?? null;
  }

  /** Point a Space's launch records at its rebuilt workspace after an archived Space could not be restored. */
  async migrateWorkspace(fromWorkspaceId: string, toWorkspaceId: string): Promise<number> {
    if (fromWorkspaceId === toWorkspaceId) return 0;
    let moved = 0;
    for (const record of await this.scanRecords()) {
      if (record.workspaceId !== fromWorkspaceId || record.bound) continue;
      const updated = await this.updateJournal(record.launchId, journal => {
        if (journal.workspaceId !== fromWorkspaceId || journal.bound) return null;
        return { ...journal, workspaceId: toWorkspaceId, spaceId: toWorkspaceId };
      }).catch(() => null);
      if (updated && updated.workspaceId === toWorkspaceId) moved++;
    }
    return moved;
  }

  /** Records the archive/restore a finished task caused, so undoing completion acts once per launch. */
  async markArchived(launchId: string, archived: boolean): Promise<void> {
    await this.updateJournal(launchId, record => ({ ...record, archivedAt: archived ? new Date().toISOString() : null }));
  }

  /** Updates `archivedAt` on all non-bound launch records matching `workspaceId`; returns the count updated. */
  async markArchivedByWorkspaceId(workspaceId: string, archived: boolean): Promise<number> {
    const wsId = workspaceId.trim();
    if (!wsId) return 0;
    const at = archived ? new Date().toISOString() : null;
    let updatedCount = 0;
    for (const record of await this.scanRecords()) {
      if (record.workspaceId !== wsId || record.bound) continue;
      const alreadyMatches = archived ? Boolean(record.archivedAt) : !record.archivedAt;
      if (alreadyMatches) continue;
      let changed = false;
      await this.updateJournal(record.launchId, journal => {
        if (journal.workspaceId !== wsId || journal.bound) return null;
        const currentMatches = archived ? Boolean(journal.archivedAt) : !journal.archivedAt;
        if (currentMatches) return null;
        changed = true;
        return { ...journal, archivedAt: at };
      }).catch(() => null);
      if (changed) updatedCount++;
    }
    return updatedCount;
  }

  async stop() {
    this.stopping = true;
    clearProviderCatalogs();
    // Acceptance may still be writing prepared; wait for it to register its run before draining runs.
    await Promise.allSettled([...this.accepting.values()]);
    await Promise.allSettled([...this.active.values()].map(run => run.done));
  }
}
