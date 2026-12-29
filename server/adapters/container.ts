import { join } from "node:path";
import { LRUCache } from "lru-cache";
import type { PluginCleanup, PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import type { AgentToolDefinition, PluginHandlerContext, PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { z } from "zod";
import { INBOX_PROJECT_ID } from "../../shared/board";
import { NO_REPO_ID, type OrchestrateInput } from "../../shared/launch";
import { lifecycleSettings } from "../../shared/lifecycle";
import { quickSettings } from "../../shared/quick-settings";
import type { TaskStatus } from "../../shared/schema";
import { t } from "../../shared/text";
import { ActiveAgentDirectory } from "../active-agents";
import type { AdminServiceDeps } from "../admin-service";
import { createAdminTools } from "../admin-tools";
import { createAgentWatcher } from "../agent-wake";
import { resolveAnalysisAgent } from "../analyze";
import { AutoOrganizer } from "../auto-organize";
import { createDesignTools } from "../canvas/tools";
import { closeAllWatchers } from "../canvas/watcher";
import { ComposerLibrary } from "../composer";
import { DashboardService, ProjectDirectory } from "../dashboard";
import { DeferredSend } from "../deferred-send";
import { DesignStatusService } from "../design-status";
import { createLocaleService } from "../i18n-server";
import { LaunchService, agentPresets, loadLaunchOptions } from "../launch";
import { TaskLifecycle } from "../lifecycle";
import { LinkStore } from "../links";
import { BUILTIN_CATALOGS } from "../locales";
import { noteLaunchInput, notesCliPath, orchestrationInput, resolveNoteRepoId } from "../orchestrate";
import type { OrchestrateNoteServerOptions } from "../orchestration-tools";
import { OutboxDeferError, TransactionalOutbox, type TransactionalOutboxOptions } from "../outbox";
import {
  PaseoHostGateway,
  captureAgentIdentityFromLabels,
  classifyAgentIdentity,
  type CachedAgentIdentity,
  type ResolvedAgentIdentity,
} from "../paseo-host-gateway";
import { PromptStore } from "../prompt-store";
import { QuickPrompts } from "../quick";
import { StateReconciler } from "../reconciler";
import { listExportRecords, reportRoot, reviveServingHub } from "../report";
import { stopHubProcess } from "../report-server";
import { SpaceInboxService } from "../space-inbox";
import { SpacesService } from "../spaces";
import { WorkspaceStateBus } from "../state-bus";
import { readSendCapabilitiesFromPaseo } from "../steerable-providers";
import { BoardStore, PLUGIN_ID, pluginDataRoot } from "../store";
import { TaxonomyStore } from "../taxonomy";
import { createTaxonomyHelpers } from "../taxonomy-helpers";
import { closeUnifiedDb } from "../unified-db";
import { WorkflowStore } from "../workflows";
import {
  clearPendingActionFlushCache,
  syncWorkspaceTaskStatsMetadata,
  waitAllWorkspaceOpsIdle,
  type PaseoWorkspaceSyncHost,
} from "../workspace-sync";
import { getDefaultWorkspaceTitleCache, type WorkspaceTitleCache } from "../workspace-titles";

export type Paseo = PluginHandlerContext["paseo"];

export interface PluginHandleFn {
  <I extends z.ZodType, O extends z.ZodType>(
    contract: PluginRpcContract<I, O>,
    handler: (input: z.output<I>, context: PluginHandlerContext) => z.input<O> | Promise<z.input<O>>,
  ): void;
  <I extends z.ZodType, E extends z.ZodType>(
    contract: PluginSubscriptionContract<I, E>,
    handler: (input: z.output<I>, context: PluginSubscriptionContext<z.input<E>>) => void | PluginCleanup | Promise<void | PluginCleanup>,
  ): void;
}

export interface TrackedWorkspaceEntry {
  latestAgentId: string | null;
  recentAgents: LRUCache<string, true>;
}

export interface HookAgentIdentityInput {
  id?: string | null;
  background?: boolean;
  parentAgentId?: string | null;
  labels?: Record<string, string>;
  metadata?: Record<string, unknown> | null;
}

const MAX_SEEN_WORKSPACES = 128;
const MAX_RECENT_AGENTS_PER_WS = 8;
const MAX_PENDING_PERMISSION_AGENTS = 256;
const MAX_AGENT_IDENTITY_CACHE = 512;
const SYNC_STATS_DEFER_MS = 15_000;

export interface CreatePluginContainerOptions {
  /** Optional overrides for the SQLite Transactional Outbox (e.g. deterministic clock/backoff in tests). */
  outbox?: Pick<TransactionalOutboxOptions, "maxAttempts" | "baseBackoffMs" | "maxBackoffMs" | "pruneMaxAgeMs" | "pruneMaxKeep" | "now" | "onError">;
}

/**
 * Wraps a Paseo host so `syncWorkspaceTaskStatsMetadata` retains its exact computation & serialization
 * while surfacing transient `workspaces.ref` / `setMetadata` rejections back to `TransactionalOutbox` for automatic backoff retry.
 */
function createThrowingMetadataHost(paseo: PaseoWorkspaceSyncHost): {
  host: PaseoWorkspaceSyncHost;
  getMetadataError: () => unknown;
} {
  let metadataError: unknown = null;
  const workspaces = paseo?.workspaces;
  if (!workspaces || typeof workspaces !== "object") {
    return { host: paseo, getMetadataError: () => metadataError };
  }
  const wrappedWorkspaces: PaseoWorkspaceSyncHost["workspaces"] = {
    ...workspaces,
    ...(typeof workspaces.ref === "function"
      ? {
          ref: (id: string) => {
            let handle: ReturnType<NonNullable<NonNullable<PaseoWorkspaceSyncHost["workspaces"]>["ref"]>>;
            try {
              handle = workspaces.ref!.call(workspaces, id);
            } catch (error) {
              metadataError = error;
              throw error;
            }
            if (!handle || typeof handle !== "object" || typeof handle.setMetadata !== "function") {
              return handle;
            }
            return Object.assign(
              Object.create(Object.getPrototypeOf(handle) ?? Object.prototype),
              handle,
              {
                setMetadata: async (patch: Record<string, unknown>) => {
                  try {
                    return await handle.setMetadata!.call(handle, patch);
                  } catch (error) {
                    metadataError = error;
                    throw error;
                  }
                },
              },
            );
          },
        }
      : {}),
    ...(typeof workspaces.setMetadata === "function"
      ? {
          setMetadata: async (id: string, patch: Record<string, unknown>) => {
            try {
              return await workspaces.setMetadata!.call(workspaces, id, patch);
            } catch (error) {
              metadataError = error;
              throw error;
            }
          },
        }
      : {}),
  };
  const host = Object.assign(
    Object.create(Object.getPrototypeOf(paseo) ?? Object.prototype),
    paseo,
    { workspaces: wrappedWorkspaces },
  ) as PaseoWorkspaceSyncHost;
  return { host, getMetadataError: () => metadataError };
}

/** Stops the recorded share hub after verifying its identity; exported for unload/cleanup tests. */
export function disposeReportHub(): Promise<void> {
  return stopHubProcess(reportRoot()).catch(() => undefined);
}

export async function stopReportHubIfIdle(): Promise<void> {
  const root = reportRoot();
  const serving = (await listExportRecords({ root }).catch(() => [])).some(record => record.status === "serving");
  if (!serving) await disposeReportHub();
}

let beforeExitHooked = false;

export function ensureBeforeExitHook(): void {
  if (beforeExitHooked) return;
  beforeExitHooked = true;
  process.once("beforeExit", () => { void stopReportHubIfIdle(); });
}

export interface PluginContainer {
  readonly server: PluginServerContext;
  readonly wrappedServer: PluginServerContext;
  readonly handle: PluginHandleFn;
  readonly hostGateway: PaseoHostGateway;
  readonly store: BoardStore;
  readonly projects: ProjectDirectory;
  readonly dashboard: DashboardService;
  readonly taxonomy: TaxonomyStore;
  readonly workflows: WorkflowStore;
  readonly spaces: SpacesService;
  readonly links: LinkStore;
  readonly promptStore: PromptStore;
  readonly outbox: TransactionalOutbox;
  readonly stateBus: WorkspaceStateBus;
  readonly launches: LaunchService;
  readonly designs: DesignStatusService;
  readonly workspaceTitles: WorkspaceTitleCache;
  readonly spaceInbox: SpaceInboxService;
  readonly reconciler: StateReconciler;
  readonly lifecycle: TaskLifecycle;
  readonly composer: ComposerLibrary;
  readonly deferred: DeferredSend;
  readonly quick: QuickPrompts;
  readonly organizer: AutoOrganizer;
  readonly activeAgents: ActiveAgentDirectory;
  readonly wake: ReturnType<typeof createAgentWatcher>;
  readonly stopHooks: Array<() => void>;
  readonly trackedWorkspaces: LRUCache<string, TrackedWorkspaceEntry>;
  readonly pendingPermissionRequestsByAgent: LRUCache<string, Set<string>>;
  readonly pendingPermissionAgentsByWorkspace: Map<string, Set<string>>;
  readonly adminTools: AgentToolDefinition[];
  readonly readOnlyAdminTools: AgentToolDefinition[];
  readonly legacyDesignAliases: AgentToolDefinition[];
  isUnloading(): boolean;
  trackBackground(op: Promise<unknown>): void;
  latestAgentOf(wsId: string): string | null;
  trackWorkspace(wsId: string | null | undefined, agentId?: string | null): void;
  untrackAgent(wsId: string | null | undefined, agentId: string | null | undefined): void;
  untrackWorkspace(wsId: string | null | undefined): void;
  knownAgentsForWorkspace(workspaceId: string): string[];
  rememberAgentIdentity(agentId: string | null | undefined, labels: Readonly<Record<string, string>> | null | undefined): void;
  resolveAgentIdentity(agent: HookAgentIdentityInput): ResolvedAgentIdentity;
  clearAgentIdentity(agentId: string): void;
  countWorkspacePendingPermissions(workspaceId: string): number;
  clearWorkspacePendingPermissions(workspaceId: string): void;
  rememberPaseoHost(paseo: unknown, workspaceId?: string | null): void;
  syncSpaceTaskStats(paseo: unknown, workspaceId: string | null | undefined, cwd?: string | null): void;
  resolveUniquePoolForRepo(repoId: string | null | undefined): Promise<{ id: string; name: string; repoIds: string[] } | null>;
  listActiveAgentIds(paseo: Paseo, candidateIds?: readonly string[]): Promise<Set<string> | null>;
  analysisAgent(paseo: Paseo, projectId: string): ReturnType<typeof resolveAnalysisAgent>;
  analysisPrompt(): Promise<string>;
  availableProfiles(paseo: Parameters<typeof agentPresets>[0]): Promise<string[] | undefined>;
  orchestrateNote(input: OrchestrateInput, paseo: Paseo, serverOpts?: OrchestrateNoteServerOptions): ReturnType<LaunchService["start"]>;
  waitForLaunch(launchId: string, paseo: Paseo): Promise<NonNullable<Awaited<ReturnType<LaunchService["status"]>>>>;
  onTaskDone(itemId: string): Promise<void>;
  onTaskTransition: NonNullable<AdminServiceDeps["onTaskTransition"]>;
  legacyPools: ReturnType<typeof createTaxonomyHelpers>["legacyPools"];
  removeUnusedSpaces: ReturnType<typeof createTaxonomyHelpers>["removeUnusedSpaces"];
  dispose(): Promise<void>;
}

/**
 * Dependency-injection container for `paseo-project-notes`: constructs and owns every Store,
 * LRU cache, Gateway, Service, and background task tracker, and exposes a deterministic `dispose()`.
 */
export function createPluginContainer(
  server: PluginServerContext,
  options: CreatePluginContainerOptions = {},
): PluginContainer {
  const locales = createLocaleService(server, { pluginId: PLUGIN_ID, builtins: BUILTIN_CATALOGS });
  const hostGateway = new PaseoHostGateway();
  const store = new BoardStore();
  const projects = new ProjectDirectory();
  const dashboard = new DashboardService(store, projects, { excludePrompts: true });
  const taxonomy = new TaxonomyStore();
  const workflows = new WorkflowStore();
  const spaces = new SpacesService();
  const links = new LinkStore();
  const promptStore = new PromptStore(undefined, store);
  const dataRoot = pluginDataRoot();
  const outbox = new TransactionalOutbox({ rootDir: dataRoot, ...(options.outbox ?? {}) });
  const stateBus = new WorkspaceStateBus();

  const analysisAgent = (paseo: Paseo, projectId: string) =>
    resolveAnalysisAgent(paseo, () => projects.list(paseo), projectId);
  const analysisPrompt = async () => (await workflows.read()).config.templates.analyze;

  // Bounded LRU tracker of active workspace IDs observed via hooks/RPCs so projectless/managed Spaces
  // (omitted from Paseo 0.22.x plugin `workspaces.list()`) remain discoverable in Space Inbox and workspace pickers.
  const trackedWorkspaces = new LRUCache<string, TrackedWorkspaceEntry>({ max: MAX_SEEN_WORKSPACES });
  const latestAgentOf = (wsId: string): string | null => trackedWorkspaces.peek(wsId)?.latestAgentId ?? null;
  const trackWorkspace = (wsId: string | null | undefined, agentId?: string | null): void => {
    const clean = typeof wsId === "string" ? wsId.trim() : "";
    if (!clean || clean === "*" || clean.startsWith("pn:")) return;
    let entry = trackedWorkspaces.get(clean);
    if (!entry) {
      entry = { latestAgentId: null, recentAgents: new LRUCache<string, true>({ max: MAX_RECENT_AGENTS_PER_WS }) };
      trackedWorkspaces.set(clean, entry);
    }
    const cleanAgent = typeof agentId === "string" ? agentId.trim() : "";
    if (cleanAgent) {
      entry.latestAgentId = cleanAgent;
      entry.recentAgents.set(cleanAgent, true);
    }
  };
  const untrackAgent = (wsId: string | null | undefined, agentId: string | null | undefined): void => {
    const cleanWs = typeof wsId === "string" ? wsId.trim() : "";
    const cleanAg = typeof agentId === "string" ? agentId.trim() : "";
    if (!cleanWs || !cleanAg) return;
    const entry = trackedWorkspaces.peek(cleanWs);
    if (!entry) return;
    entry.recentAgents.delete(cleanAg);
    if (entry.latestAgentId === cleanAg) {
      entry.latestAgentId = entry.recentAgents.keys().next().value ?? null;
    }
  };
  const paseoByWorkspace = new LRUCache<string, PaseoWorkspaceSyncHost>({ max: MAX_SEEN_WORKSPACES });
  let latestPaseo: PaseoWorkspaceSyncHost | null = null;
  let hasDeferredSyncStats = false;

  const untrackWorkspace = (wsId: string | null | undefined): void => {
    const clean = typeof wsId === "string" ? wsId.trim() : "";
    if (!clean) return;
    trackedWorkspaces.delete(clean);
    paseoByWorkspace.delete(clean);
  };

  let unloading = false;
  const workspaceTitles = getDefaultWorkspaceTitleCache();
  const launches = new LaunchService(store, projects, undefined, {
    workflows,
    spaces,
    taxonomy,
    links,
    onSpaceTaskLinked: ({ workspaceId, title }) => {
      trackWorkspace(workspaceId);
      if (title) workspaceTitles.remember(workspaceId, title);
      stateBus.emit([workspaceId, "*"], "launch");
    },
  });
  const designs = new DesignStatusService({ noteLaunchRecords: async () => (await launches.records()).records, links });
  const spaceInbox = new SpaceInboxService({
    boards: store,
    taxonomy,
    links,
    launches,
    designs,
    workspaceTitles,
    extraWorkspaceIds: () => trackedWorkspaces.keys(),
    extraAgentIdForWorkspace: latestAgentOf,
  });

  let onTaskTransitionRef: NonNullable<AdminServiceDeps["onTaskTransition"]> | null = null;
  const reconciler = new StateReconciler({
    boards: store,
    taxonomy,
    links,
    stateBus,
    designs,
    hostGateway,
    resolveAgent: paseo => analysisAgent(paseo as Paseo, INBOX_PROJECT_ID),
    launchTaskIdsForWorkspace: workspaceId => launches.taskIdsForWorkspace(workspaceId),
    onTaskTransition: event => { onTaskTransitionRef?.(event); },
  });

  const pendingBackgroundOps = new Set<Promise<unknown>>();
  const trackBackground = (op: Promise<unknown>): void => {
    const wrapped = op.catch(() => undefined).finally(() => {
      pendingBackgroundOps.delete(wrapped);
    });
    pendingBackgroundOps.add(wrapped);
  };
  const rememberPaseoHost = (paseo: unknown, workspaceId?: string | null): void => {
    if (!paseo || typeof paseo !== "object") return;
    const host = paseo as PaseoWorkspaceSyncHost;
    const hadPaseo = latestPaseo !== null;
    const hostChanged = latestPaseo !== host;
    latestPaseo = host;
    const cleanWs = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (cleanWs && cleanWs !== "*") {
      paseoByWorkspace.set(cleanWs, host);
    } else if (hostChanged && paseoByWorkspace.size > 0) {
      for (const key of [...paseoByWorkspace.keys()]) {
        paseoByWorkspace.set(key, host);
      }
    }
    if (!unloading && (!hadPaseo || hasDeferredSyncStats)) {
      hasDeferredSyncStats = false;
      try {
        outbox.wakeNow("workspace.sync_stats");
      } catch {
        /* ignore outbox wake errors during teardown */
      }
    }
  };
  const syncSpaceTaskStats = (
    paseo: unknown,
    workspaceId: string | null | undefined,
    cwd?: string | null,
  ): void => {
    if (unloading || !paseo || !workspaceId) return;
    const cleanWsId = workspaceId.trim();
    if (!cleanWsId || cleanWsId === "*") return;
    rememberPaseoHost(paseo, cleanWsId);
    try {
      outbox.enqueue(
        "workspace.sync_stats",
        { workspaceId: cleanWsId, ...(cwd ? { cwd } : {}) },
        { dedupeKey: `workspace.sync_stats:${cleanWsId}` },
      );
    } catch {
      /* never block RPC/hook writes if outbox persistence fails during shutdown */
    }
  };
  outbox.registerHandler<{
    workspaceIds?: string[];
    kind?: "board" | "launch" | "design" | "link" | "checklist" | "attention" | "reconciled";
    alreadyEmitted?: boolean;
  }>(
    "state_bus.emit",
    payload => {
      if (unloading || payload?.alreadyEmitted) return;
      const targets = Array.isArray(payload?.workspaceIds) && payload.workspaceIds.length > 0 ? payload.workspaceIds : ["*"];
      stateBus.emit(targets, payload?.kind ?? "board");
    },
  );
  outbox.registerHandler<{ workspaceId: string; cwd?: string | null }>(
    "workspace.sync_stats",
    async payload => {
      if (unloading) {
        throw new OutboxDeferError(SYNC_STATS_DEFER_MS, "container unloading");
      }
      const workspaceId = typeof payload?.workspaceId === "string" ? payload.workspaceId.trim() : "";
      if (!workspaceId || workspaceId === "*") return;
      const paseo = latestPaseo ?? paseoByWorkspace.get(workspaceId);
      if (!paseo) {
        hasDeferredSyncStats = true;
        throw new OutboxDeferError(SYNC_STATS_DEFER_MS, "paseo host not ready");
      }
      const { host, getMetadataError } = createThrowingMetadataHost(paseo);
      await syncWorkspaceTaskStatsMetadata({
        paseo: host,
        workspaceId,
        ...(payload?.cwd !== undefined ? { cwd: payload.cwd } : {}),
        boards: store,
        links,
        launches,
        designs,
      });
      const metadataError = getMetadataError();
      if (metadataError) throw metadataError;
    },
  );
  outbox.start();
  const resolveUniquePoolForRepo = async (repoId: string | null | undefined) => {
    if (!repoId) return null;
    const library = await taxonomy.read().catch(() => null);
    if (!library) return null;
    const matched = library.pools.filter(pool => pool.repoIds.includes(repoId));
    return matched.length === 1 ? matched[0]! : null;
  };

  const onTaskDone = async (itemId: string) => { await reconciler.onTaskCompleted(itemId); };
  const lifecycleState = typeof server.registerSettings === "function" ? server.registerSettings(lifecycleSettings) : null;
  const lifecycle = new TaskLifecycle(launches, async () => {
    const state = lifecycleState ? await lifecycleState.read() : null;
    return state?.status === "ready" ? state.values : { archiveOnDone: true, restoreOnReopen: true };
  }, {
    spaces,
    boards: store,
    links,
    onTaskDone,
    outbox,
    onWorkspaceStatsChanged: (paseo, wsId) => syncSpaceTaskStats(paseo, wsId),
    workflows: async () => (await workflows.read()).config,
  });
  const onTaskTransition: NonNullable<AdminServiceDeps["onTaskTransition"]> = event => {
    const paseo = event.paseo as Paseo | undefined;
    if (!paseo) return;
    if (event.deleted) lifecycle.scheduleDelete(event.itemId, paseo);
    else if (event.restored) lifecycle.scheduleRestore(event.itemId, paseo);
    else if (
      event.previousStatus !== event.nextStatus
      && (event.nextStatus === "done" || event.previousStatus === "done")
    ) {
      lifecycle.schedule(event.itemId, event.nextStatus as TaskStatus, paseo);
    }
  };
  onTaskTransitionRef = onTaskTransition;

  const { legacyPools, removeUnusedSpaces } = createTaxonomyHelpers({ store, projects, workflows, launches, spaces });

  // Top-level interactive agents receive all 12 management + design tools; background/subagent helpers receive
  // strictly read-only tools (pm_overview, pm_query, pm_get) so they can inspect context without mutating the board.
  const adminTools = createAdminTools({
    boards: store,
    taxonomy,
    links,
    prompts: promptStore,
    stateBus,
    launches,
    designs,
    extraWorkspaceIds: () => trackedWorkspaces.keys(),
    onTaskDone,
    onTaskTransition,
    onPoolDeleted: async (poolId, paseo) => {
      if (!paseo) return;
      const p = paseo as Paseo;
      await removeUnusedSpaces(p, entry => entry.poolId === poolId || entry.key === `pool:${poolId}` ? "pool-deleted" : null);
    },
    onPoolUpdated: async (poolId, repoIds, paseo) => {
      if (!paseo) return;
      const p = paseo as Paseo;
      const bound = new Set(repoIds);
      await removeUnusedSpaces(p, entry => {
        if (entry.key.startsWith("repo:") && entry.poolId === poolId && (!entry.projectId || !bound.has(entry.projectId))) return "repo-unbound";
        if (entry.key === `pool:${poolId}` && entry.projectId && !bound.has(entry.projectId)) return "repo-unbound";
        return null;
      });
    },
    resolveCliPath: paseo => notesCliPath(paseo as never),
  });
  const readOnlyToolNames = new Set(["pm_overview", "pm_query", "pm_get"]);
  const readOnlyAdminTools = adminTools.filter(tool => readOnlyToolNames.has(tool.name));
  const adminToolNames = new Set(adminTools.map(tool => tool.name));
  const legacyDesignAliases = createDesignTools().filter(tool => !adminToolNames.has(tool.name));

  const composer = new ComposerLibrary(store, projects, promptStore);
  const deferred = new DeferredSend({
    file: join(pluginDataRoot(), "deferred-send.json"),
    capabilities: paseo => readSendCapabilitiesFromPaseo(paseo),
  });
  if (typeof server.registerSettings === "function") server.registerSettings(quickSettings);
  const quick = new QuickPrompts(store, deferred, projects, promptStore);

  const orchestrateNote = async (
    input: OrchestrateInput,
    paseo: Paseo,
    serverOpts?: OrchestrateNoteServerOptions,
  ) => {
    const board = await store.read(input.sourceProjectId);
    const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
    if (!note) throw new Error(t("serverLaunch.noteMissing"));
    const listed = await projects.list(paseo);
    const valid = new Set(listed.map(project => project.projectId));
    const library = await taxonomy.read();
    const pool = library.pools.find(value => value.id === (note.poolId ?? note.projectId));
    const wantsProjectlessByPool =
      !input.repoId
      && !note.repoId
      && ((Boolean(pool) && (pool?.repoIds.length ?? 0) === 0) || (!pool && (input.projectId === INBOX_PROJECT_ID || input.projectId === null)));
    const resolvedRepoId = wantsProjectlessByPool
      ? NO_REPO_ID
      : resolveNoteRepoId({
          explicit: input.repoId, noteRepoId: note.repoId, poolRepoIds: pool?.repoIds ?? [],
          boardProjectId: input.projectId, firstProjectId: listed[0]?.projectId,
        }, valid);
    const isProjectless = !resolvedRepoId || resolvedRepoId === NO_REPO_ID;
    const options = await loadLaunchOptions(
      paseo,
      isProjectless ? NO_REPO_ID : resolvedRepoId,
      async () => listed,
      { allowProjectless: isProjectless },
    );
    const config = (await workflows.read()).config;
    const effectiveInput: OrchestrateInput = isProjectless ? { ...input, repoId: NO_REPO_ID } : input;
    return launches.start(note.kind === "task"
      ? orchestrationInput(effectiveInput, note, options, await notesCliPath(paseo), null, config, {
          pool: pool?.name,
          poolId: pool?.id,
          ...(serverOpts?.extraLabels ? { extraLabels: serverOpts.extraLabels } : {}),
          ...(serverOpts?.preferredProvider ? { preferredProvider: serverOpts.preferredProvider } : {}),
        })
      : noteLaunchInput(effectiveInput, note, options, serverOpts), paseo);
  };

  const waitForLaunch = async (launchId: string, paseo: Paseo) => {
    const deadline = Date.now() + 25_000;
    let receipt = await launches.status(launchId, paseo);
    while (receipt && !["started", "queued", "rejected", "uncertain"].includes(receipt.stage) && Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 25));
      receipt = await launches.status(launchId, paseo);
    }
    if (!receipt) throw new Error(t("boot.designStartFailed"));
    if (!["started", "queued", "rejected", "uncertain"].includes(receipt.stage)) {
      throw new Error("启动设计超时，请稍后在任务中查看"); // i18n-ignore
    }
    return receipt;
  };

  const availableProfiles = async (paseo: Parameters<typeof agentPresets>[0]) => {
    const profiles = await agentPresets(paseo).catch(() => []);
    return profiles.length ? profiles.map(agent => agent.id) : undefined;
  };

  const organizer = new AutoOrganizer(store, { stateBus, links, launches, designs });
  const wake = createAgentWatcher(launches, deferred);
  const stopHooks = wake.attach(server);
  const { watchAgents } = wake;

  const activeAgents = new ActiveAgentDirectory({ gateway: hostGateway });
  const listActiveAgentIds = (paseo: Paseo, candidateIds?: readonly string[]): Promise<Set<string> | null> =>
    activeAgents.list(paseo, candidateIds);

  // Local optimistic fallback cache when host `agents.list` omits live entries; authoritative truth is recomputeWorkspaceNeedsYou.
  const pendingPermissionAgentsByWorkspace = new Map<string, Set<string>>();
  const pendingPermissionRequestsByAgent = new LRUCache<string, Set<string>>({
    max: MAX_PENDING_PERMISSION_AGENTS,
    dispose: (_reqs, agentId) => {
      for (const [wsId, wsAgents] of pendingPermissionAgentsByWorkspace.entries()) {
        if (wsAgents.delete(agentId) && wsAgents.size === 0) {
          pendingPermissionAgentsByWorkspace.delete(wsId);
        }
      }
    },
  });

  // Bounded LRU cache populated in `agent.open.before` (where `request.labels` is always present) because
  // Paseo's `PluginHookAgent` payloads in `agent.{create,turn,permission,close,archive}` omit `labels` and carry `metadata`.
  const agentIdentityByAgentId = new LRUCache<string, CachedAgentIdentity>({ max: MAX_AGENT_IDENTITY_CACHE });
  const rememberAgentIdentity = (
    agentId: string | null | undefined,
    labels: Readonly<Record<string, string>> | null | undefined,
  ): void => {
    const cleanId = typeof agentId === "string" ? agentId.trim() : "";
    if (!cleanId || !labels) return;
    agentIdentityByAgentId.set(cleanId, captureAgentIdentityFromLabels(labels));
  };
  const resolveAgentIdentity = (agent: HookAgentIdentityInput): ResolvedAgentIdentity => {
    const cached = typeof agent.id === "string" ? agentIdentityByAgentId.get(agent.id) : undefined;
    return classifyAgentIdentity(agent, cached);
  };
  const clearAgentIdentity = (agentId: string): void => {
    agentIdentityByAgentId.delete(agentId);
  };

  const knownAgentsForWorkspace = (workspaceId: string): string[] => {
    const ids = new Set<string>();
    const tracked = trackedWorkspaces.peek(workspaceId);
    if (tracked?.latestAgentId) ids.add(tracked.latestAgentId);
    if (tracked) for (const id of tracked.recentAgents.keys()) ids.add(id);
    const pending = pendingPermissionAgentsByWorkspace.get(workspaceId);
    if (pending) for (const id of pending) ids.add(id);
    return [...ids];
  };

  const countWorkspacePendingPermissions = (workspaceId: string): number => {
    const agents = pendingPermissionAgentsByWorkspace.get(workspaceId);
    if (!agents || agents.size === 0) return 0;
    let total = 0;
    for (const id of [...agents]) {
      const reqs = pendingPermissionRequestsByAgent.get(id);
      if (!reqs || reqs.size === 0) {
        agents.delete(id);
        continue;
      }
      total += reqs.size;
    }
    if (agents.size === 0) pendingPermissionAgentsByWorkspace.delete(workspaceId);
    return total;
  };

  const clearWorkspacePendingPermissions = (workspaceId: string): void => {
    const wsAgents = pendingPermissionAgentsByWorkspace.get(workspaceId);
    if (!wsAgents) return;
    for (const agId of wsAgents) pendingPermissionRequestsByAgent.delete(agId);
    pendingPermissionAgentsByWorkspace.delete(workspaceId);
  };

  let hubRevived = false;
  const reviveHubOnce = (paseo: Paseo | undefined) => {
    if (hubRevived || unloading || !paseo) return;
    hubRevived = true;
    trackBackground(
      notesCliPath(paseo).catch(() => null)
        .then(cliPath => unloading ? undefined : reviveServingHub({ root: reportRoot(), ...(cliPath ? { cliPath } : {}) }))
        .catch(() => { hubRevived = false; }),
    );
  };

  // A heterogeneous passthrough: every handler observes the deferred-send ledger before running and forwards
  // subscription cleanup functions so Paseo 0.22+ async subscriptions stay open until signal abort.
  function handle<I extends z.ZodType, O extends z.ZodType>(
    contract: PluginRpcContract<I, O>,
    handler: (input: z.output<I>, context: PluginHandlerContext) => z.input<O> | Promise<z.input<O>>,
  ): void;
  function handle<I extends z.ZodType, E extends z.ZodType>(
    contract: PluginSubscriptionContract<I, E>,
    handler: (input: z.output<I>, context: PluginSubscriptionContext<z.input<E>>) => void | PluginCleanup | Promise<void | PluginCleanup>,
  ): void;
  function handle(
    contract: PluginRpcContract<z.ZodType, z.ZodType> | PluginSubscriptionContract<z.ZodType, z.ZodType>,
    handler: (input: never, context: never) => unknown,
  ): void {
    if ("event" in contract) {
      server.handle(contract, (input, context) => {
        rememberPaseoHost(context?.paseo);
        deferred.use(context?.paseo);
        watchAgents(context?.paseo);
        reviveHubOnce(context?.paseo);
        return handler(input as never, context as never) as void | PluginCleanup | Promise<void | PluginCleanup>;
      });
    } else {
      server.handle(contract, (input, context) => {
        rememberPaseoHost(context?.paseo);
        deferred.use(context?.paseo);
        watchAgents(context?.paseo);
        reviveHubOnce(context?.paseo);
        return handler(input as never, context as never) as never;
      });
    }
  }
  const wrappedServer = Object.assign(
    Object.create(Object.getPrototypeOf(server) ?? Object.prototype),
    server,
    { handle },
  ) as PluginServerContext;

  const dispose = async (): Promise<void> => {
    unloading = true;
    // 1. Stop hooks, event subscriptions, and filesystem watchers first so no new work enters the pipeline.
    for (const off of stopHooks.splice(0)) {
      try { off(); } catch { /* already released */ }
    }
    wake.stop();
    activeAgents.stop();
    projects.stop();
    await closeAllWatchers();

    // 2. Drain background services and tracked async jobs before flushing caches or closing SQLite.
    await reconciler.stop();
    await lifecycle.stop();
    await organizer.stop();
    await launches.stop();
    await deferred.stop();
    await outbox.stop();
    await Promise.allSettled([...pendingBackgroundOps]);

    // 3. Wait for all per-workspace serialized operations to finish before closing stores.
    await waitAllWorkspaceOpsIdle();

    // 4. Flush and dispose workspace title & locale caches while SQLite is still open.
    await workspaceTitles.flush().catch(() => undefined);
    workspaceTitles.dispose();
    await locales.ready.catch(() => undefined);
    locales.dispose();

    // 5. Clear in-memory caches and subscriber registries.
    pendingPermissionRequestsByAgent.clear();
    pendingPermissionAgentsByWorkspace.clear();
    agentIdentityByAgentId.clear();
    trackedWorkspaces.clear();
    paseoByWorkspace.clear();
    latestPaseo = null;
    clearPendingActionFlushCache();
    stateBus.clear();

    // 6. Release BoardStore & unpin unified SQLite handle last.
    store.close();
    closeUnifiedDb(dataRoot);
    await stopReportHubIfIdle();
  };

  return {
    server,
    wrappedServer,
    handle,
    hostGateway,
    store,
    projects,
    dashboard,
    taxonomy,
    workflows,
    spaces,
    links,
    promptStore,
    outbox,
    stateBus,
    launches,
    designs,
    workspaceTitles,
    spaceInbox,
    reconciler,
    lifecycle,
    composer,
    deferred,
    quick,
    organizer,
    activeAgents,
    wake,
    stopHooks,
    trackedWorkspaces,
    pendingPermissionRequestsByAgent,
    pendingPermissionAgentsByWorkspace,
    adminTools,
    readOnlyAdminTools,
    legacyDesignAliases,
    isUnloading: () => unloading,
    trackBackground,
    latestAgentOf,
    trackWorkspace,
    untrackAgent,
    untrackWorkspace,
    knownAgentsForWorkspace,
    rememberAgentIdentity,
    resolveAgentIdentity,
    clearAgentIdentity,
    countWorkspacePendingPermissions,
    clearWorkspacePendingPermissions,
    rememberPaseoHost,
    syncSpaceTaskStats,
    resolveUniquePoolForRepo,
    listActiveAgentIds,
    analysisAgent,
    analysisPrompt,
    availableProfiles,
    orchestrateNote,
    waitForLaunch,
    onTaskDone,
    onTaskTransition,
    legacyPools,
    removeUnusedSpaces,
    dispose,
  };
}
