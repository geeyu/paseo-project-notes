import { t } from "../shared/text";
import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import { z } from "zod";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import { atomicWriteFile, statKey } from "./atomic-io";
import { restoreWorkspace, unarchiveAgent } from "./daemon-rpc";
import { launchInputSchema, launchReceiptSchema, type BindableWorkspace, type ChatNote, type LaunchAgent, type LaunchInput, type LaunchOptions, type LaunchReceipt, type LaunchRecord } from "../shared/launch";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import type { AnalyzeInput, AnalyzeResult } from "../shared/analyze";
import { fileReferences } from "../shared/files";
import { inferFields } from "../shared/infer";
import { fileMeta } from "./files";
import { ProjectDirectory, withTimeout, type PaseoProject } from "./dashboard";
import { BoardStore, defaultStorageRoot, paseoHome, pluginDataRoot } from "./store";
import { acquireFileLock, isFileLockHeld, withFileLock } from "./file-lock";
import { SpacesService, spaceKeyForNote, spaceTitle } from "./spaces";
import type { WorkflowConfig } from "../shared/workflows";
import { resolveNoteRepoId } from "./orchestrate";
import { keyFromDirectory } from "./canvas/paths";
import { listDesignsForKeys, updateDesignKeyMeta, updateDesignMeta } from "./design-library";
import { LinkStore } from "./links";
import { designRef, parseDesignRef } from "../shared/links";
import type { DesignArchetype } from "../shared/canvas/design";
import { buildDesignLaunchPrompt, inferDesignIntent, type DesignIntentFocus } from "../shared/canvas/intent";
import type { UiTokenTheme } from "../shared/canvas/themes";
import { ENABLED_LABEL } from "../shared/canvas/prompts";
import { formatSkillGuidance, resolveDesignStageSkills, type WorkflowStore } from "./workflows";

type Paseo = PluginHandlerContext["paseo"];
type ListProjects = () => Promise<PaseoProject[]>;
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
type Prepared = { project: LaunchOptions["projects"][number]; note: BoardItem; attachments: Attachment[]; options?: Record<string, unknown> };
const message = (e: unknown) => e instanceof Error ? e.message : t("serverLaunch.operationFailed");
/**
 * Provider and launch errors come from the daemon and the providers as they are. The dialog shows them in full and every
 * connected app can read them, so a stack trace or a dumped request stays bounded; 500 characters still fit any diagnosis.
 */
const MAX_ERROR_CHARS = 500;
function clip(text: string, max = MAX_ERROR_CHARS): string {
  const chars = Array.from(text); // code points: never split a surrogate pair
  return chars.length <= max ? text : chars.slice(0, max - 1).join("") + "…";
}
/** Per-call timeouts that together stay inside the host's 30 s plugin RPC limit. */
function budget(totalMs: number) { const end = Date.now() + totalMs; return (maxMs: number) => Math.max(1, Math.min(maxMs, end - Date.now())); }

function absoluteDirectory(value: string) {
  if (!path.isAbsolute(value)) throw new Error(t("serverLaunch.absolutePathRequired"));
  return value;
}

/** The text a first prompt carries for a non-text attachment; the daemon renders uploaded_file the same way. */
function attachmentText(attachment: Attachment): string {
  return attachment.type === "text" ? attachment.text
    : [`Uploaded file: ${attachment.fileName}`, `Path: ${attachment.path}`, `MIME: ${attachment.mimeType}`, `Size: ${attachment.size} bytes`].join("\n");
}

function sourceAttachment(note: BoardItem, projectName: string) {
  // The task is the user's edited prompt. Source metadata must not reintroduce deleted note content.
  const lines = [t("serverLaunch.sourceText", { id: note.id, project: projectName, title: note.title, status: { todo: t("serverLaunch.todo"), doing: t("serverLaunch.doing"), done: t("serverLaunch.done") }[note.status], priority: note.priority === "high" ? t("serverLaunch.yes") : t("serverLaunch.no") })];
  return { type: "text" as const, mimeType: "text/plain" as const, contextKind: "project-notes", title: t("serverLaunch.sourceTitle", { id: note.id.slice(0, 8), title: note.title }), text: lines.join("\n") };
}

const launchSuffix = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);
/** Launch records are a few hundred bytes; anything far larger is not one of ours and is skipped. */
const MAX_JOURNAL_BYTES = 64 * 1024;
/** The board-wide list carries at most this many records, newest first. */
const MAX_LISTED_RECORDS = 500;
const JOURNAL_FILE = /^[a-zA-Z0-9_-]{8,100}\.json$/;

const PENDING_STAGES = new Set<LaunchReceipt["stage"]>(["prepared", "creating_workspace", "workspace_ready", "creating_agent", "agent_ready", "sending"]);
const SPACE_DRAFT_TITLE_MAX = 20;
const PLACEHOLDER_TITLES = /^(?:新对话|new chat|未命名(?:对话)?|untitled)(?:\s*\d+)?$/i;

/** A real conversation title, never a placeholder the app assigns to an empty chat. */
function usableAgentTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const title = raw.trim();
  return title && !PLACEHOLDER_TITLES.test(title) ? title : null;
}

/** Reads the agent's own Paseo title and project ID; a missing reader or failed lookup leaves each field null. */
async function readAgentContext(paseo: Paseo, agentId: string): Promise<{ title: string | null; projectId: string | null }> {
  const pick = (value: unknown): { title: string | null; projectId: string | null } | null => {
    if (!value || typeof value !== "object") return null;
    const record = ("agent" in value && value.agent && typeof value.agent === "object" ? value.agent : value) as Record<string, unknown>;
    const title = usableAgentTitle(record.title);
    const projectId = typeof record.projectId === "string" && record.projectId.trim() ? record.projectId.trim() : null;
    return title || projectId ? { title, projectId } : null;
  };
  try {
    const ref: unknown = paseo.agents.ref(agentId);
    if (ref && typeof ref === "object") {
      const read = "get" in ref && typeof ref.get === "function" ? ref.get
        : "refresh" in ref && typeof ref.refresh === "function" ? ref.refresh
        : null;
      if (read) {
        const found = pick(await withTimeout(Promise.resolve(read.call(ref)), 1_500, t("serverLaunch.timelineTimeout")));
        if (found) return found;
      }
    }
  } catch { /* try the directory next */ }
  try {
    const listed = await withTimeout(paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }), 1_500, t("serverLaunch.timelineTimeout"));
    const entry = listed.entries?.find(candidate => candidate?.agent?.id === agentId);
    return (entry ? pick(entry.agent) : null) ?? { title: null, projectId: null };
  } catch { return { title: null, projectId: null }; }
}

/** One concise line from what the user said: filler lead-ins stripped, first clause, capped so it never reads as a transcript. */
function conciseDraftTitle(said: readonly string[]): string {
  const first = said[0] ?? "";
  let text = first.replace(/\s+/g, " ").trim();
  const lead = /^(?:请你|请|你|帮我|麻烦你|麻烦|能不能|可以|现在|先|查一查|看一下|看看|分析一下|整理一下|总结一下|处理一下|一下)[，,、:：\s]*/u;
  for (let i = 0; i < 4; i += 1) {
    const next = text.replace(lead, "").trim();
    if (next === text) break;
    text = next;
  }
  const clause = text.split(/[，,。；;！!？?\n]/).map(part => part.trim()).find(part => part.length > 0) ?? text;
  return Array.from(clause).slice(0, SPACE_DRAFT_TITLE_MAX).join("").trim();
}
/** The labels `start()` puts on the agent it creates. */
export const LAUNCH_LABEL = "project-notes.launch-id", ITEM_LABEL = "project-notes.item-id";
const terminal = (stage: LaunchReceipt["stage"]) => stage === "started" || stage === "rejected" || stage === "uncertain";

/**
 * Provider catalogues change when a provider starts, stops, or is reconfigured. One catalogue per project directory is
 * reused across dialog opens and launch validation; a provider snapshot update or a short TTL brings it back.
 */
const CATALOG_TTL_MS = 5 * 60_000;
/** A provider that is still starting makes the catalogue partial: keep it only long enough for the next read. */
const UNREADY_CATALOG_TTL_MS = 5_000;
type Catalog = LaunchOptions["providers"];
/** The Paseo Agent 配置 a launch can pick; provider options stay server-side. */
export type AgentPreset = { id: string; name: string; provider: string; model: string | null; modeId: string | null; thinkingOptionId: string | null; notes: string | null; options?: Record<string, unknown> };
const agentsCache = new WeakMap<Paseo, { at: number; value: Promise<AgentPreset[]> }>();

/** Paseo's configured agents, one cache for the dialog and launch validation. */
export function agentPresets(paseo: Paseo): Promise<AgentPreset[]> {
  const cached = agentsCache.get(paseo);
  if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.value;
  const readProfiles = (raw: unknown) => ((raw as { daemon?: { agentProfiles?: unknown }; agentProfiles?: unknown } | null)?.daemon?.agentProfiles
    ?? (raw as { agentProfiles?: unknown } | null)?.agentProfiles ?? []) as {
    id: string; name: string; provider: string; model?: string; modeId?: string; thinkingOptionId?: string; notes?: string; description?: string;
    options?: Record<string, unknown>; featureValues?: Record<string, unknown>;
  }[];
  const value = paseo.config.get().then(async ({ config }) => {
    let profiles = readProfiles(config);
    if (!profiles.length) {
      // Some daemon builds answer config.get without daemon.agentProfiles; the on-disk config is the same authority.
      try {
        const disk: unknown = JSON.parse(await readFile(path.join(paseoHome(), "config.json"), "utf8"));
        profiles = readProfiles(disk);
      } catch { /* no disk config */ }
    }
    return profiles.map(profile => {
      // Paseo 0.22 stores profile provider settings under `options`, falling back to legacy `featureValues`.
      const mergedOptions = profile.options || profile.featureValues
        ? { ...(profile.featureValues ?? {}), ...(profile.options ?? {}) }
        : undefined;
      return {
        id: profile.id, name: profile.name, provider: profile.provider, model: profile.model ?? null,
        modeId: profile.modeId ?? null, thinkingOptionId: profile.thinkingOptionId ?? null,
        notes: typeof profile.notes === "string" && profile.notes.trim() ? profile.notes.trim()
          : typeof profile.description === "string" && profile.description.trim() ? profile.description.trim() : null,
        ...(mergedOptions ? { options: mergedOptions } : {}),
      };
    });
  });
  agentsCache.set(paseo, { at: Date.now(), value });
  value.catch(() => { if (agentsCache.get(paseo)?.value === value) agentsCache.delete(paseo); });
  return value;
}
type CatalogEntry = Map<string, { at: number; value: Promise<Catalog>; ttl: number }>;
const catalogCache = new LRUCache<object, { state: CatalogEntry; off: (() => void) | null }>({
  max: 4,
  dispose(entry) {
    entry.state.clear();
    if (entry.off) {
      try { entry.off(); } catch { /* already released */ }
    }
  },
});

function catalogState(paseo: Paseo): CatalogEntry {
  const key = (paseo.providers && typeof paseo.providers === "object" ? paseo.providers : paseo) as object;
  let cached = catalogCache.get(key);
  if (!cached) {
    const state: CatalogEntry = new Map();
    let off: (() => void) | null = null;
    try {
      const unsub = paseo.providers.subscribe(() => state.clear());
      if (typeof unsub === "function") off = unsub;
    } catch { /* Without updates the TTL still expires it. */ }
    cached = { state, off };
    catalogCache.set(key, cached);
  }
  return cached.state;
}

/** Releases all cached provider catalog subscriptions (called on LaunchService.stop / plugin unload). */
export function clearProviderCatalogs(): void {
  catalogCache.clear();
}

async function readCatalog(paseo: Paseo, cwd: string, left: (maxMs: number) => number): Promise<Catalog> {
  const timedOut = t("serverLaunch.optionsTimeout");
  let catalog = await withTimeout(paseo.providers.snapshot({ cwd }), left(9_000), timedOut);
  if (!catalog.entries.some(p => p.enabled !== false && p.status === "ready")) {
    const waitMs = Math.max(1, left(8_000) - 500);
    catalog = await withTimeout(paseo.providers.waitForReady({ cwd, timeoutMs: waitMs }), waitMs + 500, timedOut)
      .catch(() => withTimeout(paseo.providers.snapshot({ cwd }), left(5_000), timedOut));
  }
  return catalog.entries.filter(p => p.enabled !== false).map(p => {
    const models = (p.models ?? []).filter(m => m.isSelectable !== false).map(m => ({
      id: m.id, label: m.label || m.id, isDefault: Boolean(m.isDefault),
      thinkingOptions: (m.thinkingOptions ?? []).map(o => ({ id: o.id, label: o.label })),
      defaultThinkingOptionId: m.defaultThinkingOptionId ?? m.thinkingOptions?.find(o => o.isDefault)?.id ?? null,
    }));
    // The SDK requires provider/model; the daemon normalizes "default" to the provider's configured model.
    if (p.status === "ready" && !models.length) models.push({ id: "default", label: t("serverLaunch.defaultModel"), isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null });
    return {
      id: p.provider, label: p.label || p.provider, status: p.status, error: p.error ? clip(p.error) : null, models,
      modes: (p.modes ?? []).map(m => ({ id: m.id, label: m.label })), defaultModeId: p.defaultModeId ?? null,
    };
  });
}

async function providerCatalog(paseo: Paseo, cwd: string, left: (maxMs: number) => number, fresh = false): Promise<Catalog> {
  const state = catalogState(paseo), cached = state.get(cwd);
  if (!fresh && cached && Date.now() - cached.at < cached.ttl) return cached.value;
  const value = readCatalog(paseo, cwd, left).then(catalog => {
    // Only a settled catalogue earns the full TTL; a provider mid-start would otherwise stay missing for minutes.
    if (state.get(cwd)?.value === value) {
      state.set(cwd, { at: Date.now(), value, ttl: catalog.every(provider => provider.status !== "loading") ? CATALOG_TTL_MS : UNREADY_CATALOG_TTL_MS });
    }
    return catalog;
  });
  state.set(cwd, { at: Date.now(), value, ttl: CATALOG_TTL_MS });
  value.catch(() => { if (state.get(cwd)?.value === value) state.delete(cwd); });
  return value;
}

export async function loadLaunchOptions(paseo: Paseo, projectId?: string, listProjects: ListProjects = async () => (await paseo.projects.list()).projects): Promise<LaunchOptions> {
  const projects = (await listProjects()).map(p => ({ id: p.projectId, name: p.projectDisplayName, path: p.projectRootPath, kind: p.projectKind }));
  const project = projects.find(p => p.id === projectId) ?? null;
  if (!project) {
    const agents = await agentPresets(paseo).catch(() => []);
    return {
      projects, project: null, providers: [],
      agents: agents.map(({ id, name, provider, model, modeId, thinkingOptionId, notes }) => ({ id, name, provider, model, modeId, thinkingOptionId, notes })),
    };
  }
  absoluteDirectory(project.path);
  const [catalog, agents] = await Promise.all([providerCatalog(paseo, project.path, budget(24_000)), agentPresets(paseo)]);
  // Paseo starts providers lazily. A catalogue read while one was starting hides it for the whole TTL, and every
  // launch below needs a ready provider: read once more rather than fail on a half-filled list.
  const providers = catalog.some(provider => provider.status === "loading") ? await providerCatalog(paseo, project.path, budget(24_000), true) : catalog;
  return {
    projects, project, providers,
    agents: agents.map(({ id, name, provider, model, modeId, thinkingOptionId, notes }) => ({ id, name, provider, model, modeId, thinkingOptionId, notes })),
  };
}

export interface LaunchServiceOptions {
  /** When present, launches follow the configured Space mode; absent keeps the legacy per-task behaviour. */
  workflows?: WorkflowStore;
  config?: WorkflowConfig;
  spaces?: SpacesService;
  /** First-class relation graph store for Space <-> Design <-> Task synchronization. */
  links?: LinkStore;
  /** The pool library, read when an independent design picks its default repository and records pool ownership. */
  taxonomy?: { read(): Promise<{ pools: Array<{ id: string; repoIds?: readonly string[] }> }> };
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
  constructor(
    private readonly boards: BoardStore,
    private readonly projects = new ProjectDirectory(),
    private readonly root = path.join(defaultStorageRoot(), "..", "launches"),
    private readonly options: LaunchServiceOptions = {},
  ) {
    this.spaces = options.spaces ?? new SpacesService();
    this.links = options.links ?? new LinkStore();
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
      // so an async save callback cannot overwrite markArchived or migrateWorkspace. Stage and error stay authoritative
      // from the caller so queued/rejected transitions still land.
      const current = await this.read(record.launchId).catch(() => null);
      const next: Journal = current ? {
        ...record,
        ...(current.archivedAt !== record.archivedAt ? { archivedAt: current.archivedAt } : {}),
        ...(current.spaceId && current.spaceId !== record.spaceId ? { spaceId: current.spaceId } : {}),
        ...(current.workspaceId && current.workspaceId !== record.workspaceId ? { workspaceId: current.workspaceId } : {}),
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
      if (paseo && !workspaceId && !found && !record.agentId && isolation !== "local") {
        try {
          const result = await this.findWorkspace(paseo, id, projectId);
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
    const { launchId, brief, poolId, profileId, archetype, focus, theme } = input;
    const intent = inferDesignIntent(brief, { ...(archetype ? { archetype } : {}), ...(focus ? { focus } : {}) });
    const repoMode = input.repoMode ?? (!poolId && intent.suggestedRepoMode === "none" ? "none" : "auto");
    const listed = await this.projects.list(paseo).catch(() => []);
    const valid = new Set(listed.map(project => project.projectId));
    const library = await this.options.taxonomy?.read().catch(() => null) ?? null;
    const pool = poolId ? library?.pools.find(value => value.id === poolId) : undefined;
    const useRepo = repoMode !== "none";
    const repoId = useRepo
      ? resolveNoteRepoId({ poolRepoIds: pool?.repoIds ?? [], firstProjectId: listed[0]?.projectId }, valid)
      : null;

    const suffix = launchSuffix(launchId);
    const scratchDir = !repoId ? path.join(pluginDataRoot(), "design-workspaces", `design-${suffix}`) : null;
    if (scratchDir) await mkdir(scratchDir, { recursive: true });

    let providers: LaunchOptions["providers"];
    let agents: LaunchOptions["agents"];
    let project: LaunchOptions["project"] = null;
    if (repoId) {
      const options = await loadLaunchOptions(paseo, repoId, async () => listed);
      project = options.project;
      providers = options.providers;
      agents = options.agents;
    } else {
      const [catalog, presetList] = await Promise.all([
        providerCatalog(paseo, scratchDir!, budget(24_000)),
        agentPresets(paseo).catch(() => []),
      ]);
      providers = catalog.some(provider => provider.status === "loading")
        ? await providerCatalog(paseo, scratchDir!, budget(24_000), true)
        : catalog;
      agents = presetList.map(({ id, name, provider, model, modeId, thinkingOptionId, notes }) => ({
        id, name, provider, model, modeId, thinkingOptionId, notes,
      }));
    }

    const explicit = profileId ? agents.find(agent => agent.id === profileId) : undefined;
    const providerReady = (agent: { provider: string }) => providers.some(provider => provider.id === agent.provider && provider.status === "ready" && provider.models.length > 0);
    if (profileId && (!explicit || !providerReady(explicit))) throw new Error(`Agent 配置不可用或未就绪：${profileId}`); // i18n-ignore
    const preset = explicit ?? agents.find(providerReady) ?? null;
    const provider = preset
      ? providers.find(value => value.id === preset.provider && value.status === "ready" && value.models.length > 0)
      : providers.find(value => value.status === "ready" && value.models.length > 0);
    if (!provider) throw new Error("没有就绪的 Agent 配置，无法开始新设计"); // i18n-ignore
    const model = provider.models.find(value => value.id === preset?.model) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
    const modeId = preset?.modeId ?? provider.defaultModeId;
    const thinkingOptionId = model.thinkingOptions.some(value => value.id === preset?.thinkingOptionId) ? preset!.thinkingOptionId : model.defaultThinkingOptionId;
    const presetMeta = preset ? await agentPresets(paseo).then(list => list.find(agent => agent.id === preset.id)).catch(() => undefined) : undefined;
    const title = `设计：${brief.trim().slice(0, 40)}`; // i18n-ignore
    const workspace = await paseo.workspaces.create({
      idempotencyKey: `project-notes:${launchId}:workspace`,
      title,
      source: project
        ? project.kind === "git"
          ? { kind: "worktree", projectId: project.id, cwd: project.path, action: "branch-off", branchName: `design/${suffix}`, worktreeSlug: `design-${suffix}` }
          : { kind: "directory", projectId: project.id, path: project.path }
        : { kind: "directory", path: scratchDir! },
    });
    if (poolId) {
      const directory = workspace.directory ?? workspace.current()?.workspaceDirectory ?? scratchDir;
      if (directory) await updateDesignKeyMeta(keyFromDirectory(directory), { poolId });
      await workspace.setMetadata({ "project-notes.poolId": poolId }).catch(() => undefined);
    }
    const workflowConfig = await this.workflowConfig().catch(() => null);
    const skillGuidance = workflowConfig ? formatSkillGuidance(resolveDesignStageSkills(workflowConfig), workflowConfig.skills.mode) : "";
    const promptBody = buildDesignLaunchPrompt(brief, intent, theme);
    const agent = await paseo.workspaces.ref(workspace.id).agents.create({
      idempotencyKey: `project-notes:${launchId}:agent`,
      config: {
        provider: `${provider.id}/${model.id}`,
        ...(modeId ? { modeId } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(presetMeta?.options ? { options: presetMeta.options } : {}),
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
    const options = await loadLaunchOptions(paseo, input.projectId, () => this.projects.list(paseo));
    if (!options.project) throw new Error(t("serverLaunch.projectMissing"));
    if (input.isolation === "worktree" && options.project.kind !== "git") throw new Error(t("serverLaunch.worktreeUnsupported"));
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
      if (config && config.space.mode !== "per-task") {
        const key = spaceKeyForNote(config.space.mode, prepared.note, project.id);
        if (!key) throw new Error(t("spaces.keyMissing"));
        await this.withSpaceGate(key, async () => {
          // Across plugin processes, one Space's slot check and page creation must not interleave either.
          const spaceLock = await acquireFileLock(path.join(this.root, `space-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`));
          try {
            const poolId = prepared.note.poolId ?? prepared.note.projectId;
            const title = spaceTitle(config, { poolName: input.poolName ?? null, repoName: project.name, title: input.title, projectId: project.id, poolId, repoId: project.id });
            let createdHandle: PaseoWorkspaceHandle | null = null;
            const ensured = await this.spaces.ensureSpace(paseo, config, {
              key, projectId: project.id, projectPath: project.path, projectKind: project.kind, poolId, poolName: input.poolName ?? null,
              repoName: project.name, title, isolation: config.space.isolation,
            }, async (idempotencyKey, workspaceTitle, isolation) => {
              const suffix = launchSuffix(idempotencyKey);
              createdHandle = await paseo.workspaces.create({
                idempotencyKey, title: workspaceTitle,
                source: isolation === "worktree" ? {
                  kind: "worktree", projectId: project.id, cwd: project.path,
                  action: "branch-off", branchName: `notes/${suffix}`, worktreeSlug: `notes-${suffix}`,
                  ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
                } : { kind: "directory", projectId: project.id, path: project.path },
              });
              return createdHandle;
            });
            const workspaceId = ensured.entry.workspaceId;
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
            // Shared Space: the design key is a per-task map entry; a failed metadata write never creates a page.
            await this.spaces.bindDesign(paseo, workspaceId, input.itemId);
            await this.createPage(record, input, prepared, createdHandle ?? paseo.workspaces.ref(workspaceId));
          } finally { await spaceLock.release().catch(() => undefined); }
        });
      } else {
        const suffix = launchSuffix(input.launchId);
        // Daemon-side idempotency (0.9): replaying this launch can never create a second workspace or agent.
        const agentWorkspace = await paseo.workspaces.create({
          idempotencyKey: `project-notes:${input.launchId}:workspace`,
          title: input.title,
          source: input.isolation === "worktree" ? {
            kind: "worktree", projectId: project.id, cwd: project.path,
            action: "branch-off", branchName: `notes/${suffix}`, worktreeSlug: `notes-${suffix}`,
            ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
          } : { kind: "directory", projectId: project.id, path: project.path },
        });
        record.workspaceId = agentWorkspace.id; record.stage = "workspace_ready"; await this.save(record);
        // The canvas keys off the Space, not the agent: recreating the agent keeps this id, so a relaunch cannot orphan it.
        try { await paseo.workspaces.ref(record.workspaceId ?? "").setMetadata({ "design.key": `note-${input.itemId}` }); }
        catch (error) { console.warn(`[project-notes] workspace metadata write failed: ${message(error)}`); }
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
      await this.links.link({
        relation: "space_task",
        fromType: "space",
        fromId: record.workspaceId,
        toType: "task",
        toId: record.itemId,
      }).catch(() => undefined);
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
      if (record.stage === "queued" && record.workspaceId === workspaceId) await this.rejectQueued(record.launchId, t("spaces.spaceClosed"));
    }
  }
  /**
   * Launch records for task cards (every note, newest first) or one note's detail (`itemId`). Reads only this plugin's
   * own small record files: regular files, no symbolic links, at most 64 KiB, parsed again only after they change. The
   * revision covers what the list shows, so polling it answers `unchanged` cheaply. With `itemId` and a daemon, the
   * note's agents come from the agent directory by their note label (archived ones too), which also finds launches
   * whose records predate the note id. Never reads a timeline, so it wakes no unloaded agent.
   */
  /** Paseo's active workspaces and their most recently used agent, for linking one to a note. */
  async bindableWorkspaces(paseo: Paseo): Promise<BindableWorkspace[]> {
    const [workspaces, agents] = await Promise.all([
      paseo.workspaces.list({ page: { limit: 200 } }),
      paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }),
    ]);
    const latest = new Map<string, (typeof agents.entries)[number]["agent"]>();
    for (const { agent } of agents.entries) {
      if (agent.archivedAt || !agent.workspaceId || agent.background || agent.labels?.["paseo.parent-agent-id"]) continue;
      const previous = latest.get(agent.workspaceId);
      const stamp = (value: typeof agent) => value.lastUserMessageAt ?? value.updatedAt ?? value.createdAt ?? "";
      if (!previous || stamp(agent) > stamp(previous)) latest.set(agent.workspaceId, agent);
    }
    return workspaces.entries.filter(workspace => !workspace.internal).map(workspace => {
      const agent = latest.get(workspace.id) ?? null;
      return {
        id: workspace.id, name: workspace.name, title: workspace.title ?? null,
        projectId: workspace.projectId ?? null, projectName: workspace.projectDisplayName ?? null,
        directory: workspace.workspaceDirectory ?? workspace.projectRootPath ?? null, status: workspace.status,
        activityAt: workspace.activityAt ?? workspace.statusEnteredAt ?? null,
        agentId: agent?.id ?? null, agentTitle: agent?.title ?? null, provider: agent?.provider ?? null,
      };
    }).sort((a, b) => (b.activityAt ?? "").localeCompare(a.activityAt ?? ""));
  }

  /**
   * Links a workspace that already exists to a note. The record lives beside the plugin's launches so cards, the detail
   * and the status chip show it like any other session; `bound` keeps the task lifecycle from archiving someone else's
   * workspace when the note is completed.
   */
  async bind(input: { itemId: string; sourceProjectId: string; workspaceId: string; syncDesigns?: boolean }, paseo: Paseo): Promise<LaunchRecord> {
    const board = await this.boards.read(input.sourceProjectId);
    const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
    if (!note) throw new Error(t("serverLaunch.noteMissing"));
    // Idempotent per (workspaceId, itemId) pair; a Space may link multiple tasks cleanly.
    const existingRecords = (await this.scanRecords()).filter(record => record.workspaceId === input.workspaceId);
    const samePair = existingRecords.find(record => record.itemId === input.itemId);
    if (samePair) return samePair;
    const workspace = (await this.bindableWorkspaces(paseo)).find(entry => entry.id === input.workspaceId);
    if (!workspace) throw new Error(t("serverLaunch.workspaceMissing"));
    const launchId = `bind-${createHash("sha256").update(`${input.sourceProjectId}:${input.itemId}:${input.workspaceId}`).digest("hex").slice(0, 16)}`;
    const at = new Date().toISOString();
    const record: Journal = {
      launchId, stage: "started", workspaceId: input.workspaceId, agentId: workspace.agentId, error: null,
      inputHash: createHash("sha256").update(`bind:${input.workspaceId}`).digest("hex"),
      itemId: input.itemId, sourceProjectId: input.sourceProjectId, ...(workspace.projectId ? { projectId: workspace.projectId } : {}), createdAt: at, archivedAt: null, bound: true,
    };
    await this.save(record);
    this.scanned.delete(`${launchId}.json`);
    const linkIndexBefore = await this.links.snapshotIndex().catch(() => null);
    const existingLinkTaskIds = (linkIndexBefore?.tasksBySpace.get(input.workspaceId) ?? []).filter(id => id !== input.itemId);
    // Always mirror the Space↔Task binding into links.json (single source of truth).
    await this.links.link({
      relation: "space_task",
      fromType: "space",
      fromId: input.workspaceId,
      toType: "task",
      toId: input.itemId,
    }).catch(() => undefined);
    const hasOtherBoundTasks = existingRecords.some(r => r.itemId && r.itemId !== input.itemId) || existingLinkTaskIds.length > 0;
    const shouldSyncDesigns = input.syncDesigns !== undefined ? input.syncDesigns : !hasOtherBoundTasks;
    if (shouldSyncDesigns) {
      const legacyRefs: string[] = [];
      if (workspace.directory) {
        const wsKey = keyFromDirectory(workspace.directory);
        const wsEntries = await listDesignsForKeys([wsKey]).catch(() => []);
        for (const entry of wsEntries) legacyRefs.push(designRef(entry.key, entry.slug));
      }
      const synced = await this.links.syncSpaceToTask(input.workspaceId, input.itemId, { extraDesignRefs: legacyRefs }).catch(() => ({ syncedDesignIds: [] as string[], totalLinks: 0 }));
      for (const ref of synced.syncedDesignIds) {
        const parsed = parseDesignRef(ref);
        if (!parsed) continue;
        await updateDesignMeta(parsed.key, parsed.slug, {
          noteId: input.itemId,
          ...(note.poolId ? { poolId: note.poolId } : {}),
        }).catch(() => undefined);
      }
    }
    return { launchId, itemId: input.itemId, stage: "started", workspaceId: input.workspaceId, agentId: workspace.agentId, error: null, at, archivedAt: null, bound: true };
  }

  /**
   * The conversation so far as a starting draft: deduplicated user messages, an AI-refined title/type/pool with the
   * agent's own title as the fast fallback. The person still edits and files the note before anything is written.
   */
  async draftFromAgent(
    agentId: string,
    paseo: Paseo,
    options: { pools?: ReadonlyArray<{ id: string; name: string; repoIds?: readonly string[] }>; analyze?: (input: AnalyzeInput) => Promise<AnalyzeResult> } = {},
  ): Promise<{ title: string; body: string; workType: "requirement" | "bug" | "chore"; poolId: string | null }> {
    const [page, agentContext] = await Promise.all([
      withTimeout(paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 60, projection: "projected" }), 8_000, t("serverLaunch.timelineTimeout")) as
        Promise<{ entries?: unknown[]; rows?: unknown[] } | null>,
      readAgentContext(paseo, agentId),
    ]);
    const said: string[] = [];
    const seen = new Set<string>();
    for (const row of page?.entries ?? page?.rows ?? []) {
      const item = (row as { item?: { type?: unknown; text?: unknown } } | null)?.item;
      if (item?.type !== "user_message" || typeof item.text !== "string") continue;
      const text = item.text.trim();
      // Repeated user messages (same text twice) add nothing to the draft.
      if (!text || seen.has(text)) continue;
      seen.add(text);
      said.push(text);
    }
    const body = said.join("\n\n").slice(0, 32000);
    const pools = options.pools ?? [];
    const agentTitle = agentContext.title;
    const localTitle = conciseDraftTitle(said);
    const fallbackTitle = agentTitle || localTitle || t("serverLaunch.newNoteTitle");
    const local = inferFields({ title: fallbackTitle, body, kind: "task", pools, knownTags: [] });
    const repoPoolId = agentContext.projectId
      ? pools.find(pool => pool.repoIds?.includes(agentContext.projectId!))?.id ?? null
      : null;
    let title = fallbackTitle;
    let workType = local.workType;
    let poolId = local.poolId ?? repoPoolId;
    if (options.analyze && body.trim()) {
      try {
        const result = await options.analyze({
          projectId: INBOX_PROJECT_ID,
          title: agentTitle ?? localTitle,
          body,
          kind: "task",
          pools: pools.map(({ id, name }) => ({ id, name })),
          knownTags: [],
        });
        if (result.source === "ai" && result.suggestion) {
          const refined = Array.from(result.suggestion.title.trim()).slice(0, SPACE_DRAFT_TITLE_MAX).join("").trim();
          if (refined) title = refined;
          workType = local.workType === "bug" ? "bug" : result.suggestion.workType;
          if (result.suggestion.poolId) poolId = result.suggestion.poolId;
        }
      } catch { /* fall back to the agent title or cleaned summary */ }
    }
    return { title, body, workType, poolId };
  }

  /** Types a note in the Space itself: it is created in 收集箱 and linked in one step, so the Space is never left half bound. */
  async bindNew(input: { workspaceId: string; title: string; body: string; workType?: "requirement" | "bug" | "chore"; poolId?: string | null; syncDesigns?: boolean }, paseo: Paseo): Promise<LaunchRecord> {
    const workspace = (await this.bindableWorkspaces(paseo)).find(entry => entry.id === input.workspaceId);
    if (!workspace) throw new Error(t("serverLaunch.workspaceMissing"));
    const created = await this.boards.write({
      projectId: INBOX_PROJECT_ID, requestId: `bindnew-${randomUUID()}`,
      operation: { type: "create", fields: {
        kind: "task", title: input.title, body: input.body, status: "doing", priority: "normal", pinned: false,
        ...(input.workType ? { workType: input.workType } : {}), poolId: input.poolId ?? null, ...(workspace.projectId ? { repoId: workspace.projectId } : {}),
      } },
    });
    return this.bind({
      itemId: created.itemId,
      sourceProjectId: INBOX_PROJECT_ID,
      workspaceId: input.workspaceId,
      ...(input.syncDesigns !== undefined ? { syncDesigns: input.syncDesigns } : {}),
    }, paseo);
  }

  async unbind(launchId: string): Promise<{ workspaceId: string | null }> {
    this.file(launchId);
    const removed = await withFileLock(this.journalLock(launchId), async () => {
      const record = await this.read(launchId);
      if (!record || record.bound !== true) throw new Error(t("serverLaunch.notBound"));
      await unlink(this.file(launchId)).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
      this.invalidateRecord(`${launchId}.json`);
      return record;
    });
    if (this.links && removed.workspaceId && removed.itemId) {
      await this.links.unlink({
        relation: "space_task",
        fromType: "space",
        fromId: removed.workspaceId,
        toType: "task",
        toId: removed.itemId,
      }).catch(() => undefined);
    }
    return { workspaceId: removed.workspaceId ?? null };
  }

  /** Tries to unarchive the session/workspace; false means the caller should restart a new session for the note. */
  async restoreArchived(input: { launchId?: string; agentId?: string | null; workspaceId?: string | null }): Promise<{ restored: boolean; agentId: string | null; workspaceId: string | null }> {
    const record = input.launchId ? await this.read(input.launchId).catch(() => null) : null;
    const workspaceId = record?.workspaceId ?? input.workspaceId ?? null;
    const agentId = record?.agentId ?? input.agentId ?? null;
    let workspaceBack = false, agentBack = false;
    if (workspaceId) {
      try { await restoreWorkspace(workspaceId); workspaceBack = true; } catch { /* shared Spaces restore their page agent instead */ }
    }
    if (agentId) {
      try { await unarchiveAgent(agentId); agentBack = true; } catch { /* reported below */ }
    }
    if (agentId ? agentBack : workspaceBack) {
      if (record) await this.markArchived(record.launchId, false).catch(() => undefined);
      return { restored: true, agentId, workspaceId };
    }
    return { restored: false, agentId, workspaceId };
  }

  async records(options: { itemId?: string; paseo?: Paseo } = {}): Promise<{ revision: string; records: LaunchRecord[]; agents?: LaunchAgent[] }> {
    // A launch this process no longer runs (a reload or crash cut it short) is uncertain, as status() would report it.
    const records = (await this.scanRecords()).map(record => PENDING_STAGES.has(record.stage) && !this.active.has(record.launchId) && !this.accepting.has(record.launchId) ? { ...record, stage: "uncertain" as const } : record);
    const revision = createHash("sha256").update(JSON.stringify(records)).digest("hex").slice(0, 16);
    if (!options.itemId) return { revision, records: records.filter(record => record.itemId !== null).slice(0, MAX_LISTED_RECORDS) };
    const agents = options.paseo ? await this.itemAgents(options.paseo, options.itemId) : [];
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
  private async itemAgents(paseo: Paseo, itemId: string): Promise<LaunchAgent[]> {
    const result = await withTimeout(paseo.agents.list({ filter: { labels: { [ITEM_LABEL]: itemId }, includeArchived: true }, page: { limit: 50 } }), 5_000, t("serverLaunch.agentLookupTimeout"));
    return result.entries.filter(entry => entry.agent.labels?.[ITEM_LABEL] === itemId).map(({ agent }) => ({
      agentId: agent.id, launchId: agent.labels?.[LAUNCH_LABEL] ?? null, workspaceId: agent.workspaceId ?? null, title: agent.title ?? null,
      provider: agent.provider, status: agent.status, archivedAt: agent.archivedAt ?? null, createdAt: agent.createdAt, updatedAt: agent.updatedAt,
    }));
  }
  /** All task ids linked to a workspace via launch journals (used by reconciler to merge with links.json). */
  async taskIdsForWorkspace(workspaceId: string): Promise<string[]> {
    const records = (await this.scanRecords()).filter(entry => entry.workspaceId === workspaceId && entry.itemId);
    return [...new Set(records.map(r => r.itemId!))];
  }
  /** All active (non-deleted) notes linked to a workspace, unifying `links.json` (`space_task`) and launch journals. */
  async notesForWorkspace(workspaceId: string): Promise<ChatNote[]> {
    const [records, linkIndex, allBoards] = await Promise.all([
      this.scanRecords().catch(() => []),
      this.links.snapshotIndex().catch(() => null),
      this.boards.readAll().catch(() => []),
    ]);
    const itemById = new Map<string, { projectId: string; item: (typeof allBoards)[number]["items"][number] }>();
    for (const board of allBoards) {
      for (const item of board.items) {
        if (item.deletedAt === null) itemById.set(item.id, { projectId: board.projectId, item });
      }
    }
    const order = new Map<string, string>();
    for (const record of records) {
      if (record.workspaceId !== workspaceId || !record.itemId) continue;
      const prev = order.get(record.itemId);
      if (!prev || record.at > prev) order.set(record.itemId, record.at);
    }
    for (const taskId of linkIndex?.tasksBySpace.get(workspaceId) ?? []) {
      if (!order.has(taskId)) {
        const entry = itemById.get(taskId);
        order.set(taskId, entry?.item.updatedAt ?? "");
      }
    }
    const results: Array<{ sortKey: string; note: ChatNote }> = [];
    for (const [taskId, fallbackAt] of order.entries()) {
      const found = itemById.get(taskId);
      if (!found) continue;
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
  async stop() {
    this.stopping = true;
    clearProviderCatalogs();
    // Acceptance may still be writing prepared; wait for it to register its run before draining runs.
    await Promise.allSettled([...this.accepting.values()]);
    await Promise.allSettled([...this.active.values()].map(run => run.done));
  }
}
