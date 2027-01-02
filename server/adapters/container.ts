import { existsSync } from "node:fs";
import { join } from "node:path";
import type { LRUCache } from "lru-cache";
import type { PluginCleanup, PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import type { AgentToolDefinition, PluginHandlerContext, PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { z } from "zod";
import { INBOX_PROJECT_ID } from "../../shared/board";
import { effectiveItemPoolId } from "../../shared/display-labels";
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
import { closeAllWatchers } from "../canvas/watcher";
import { loadColdExport } from "../cold-loader";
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
  wrapPaseoHost,
  type ResolvedAgentIdentity,
} from "../paseo-host-gateway";
import { DesignCatalogProjection } from "../projections/design-catalog-projection";
import { EntityNodeProjection } from "../projections/entity-node-projection";
import { PortfolioViewsService } from "../projections/portfolio-views";
import { SpaceContextProjection } from "../projections/space-context-projection";
import { PromptStore } from "../prompt-store";
import { QuickPrompts } from "../quick";
import { StateReconciler } from "../reconciler";
import { listExportRecords } from "../report/export-store";
import { reportRoot } from "../report/types";
import { DesignWorkflowService } from "../services/design-workflow-service";
import { PoolService } from "../services/pool-service";
import { SpaceBindingService } from "../services/space-binding-service";
import { TaskService } from "../services/task-service";
import { SpaceInboxService } from "../space-inbox";
import { SpacesService } from "../spaces";
import { createSqliteWalWatcher, WorkspaceStateBus } from "../state-bus";
import { readSendCapabilitiesFromPaseo } from "../steerable-providers";
import { BoardStore, PLUGIN_ID, pluginDataRoot } from "../store";
import { TaxonomyStore } from "../taxonomy";
import { createTaxonomyHelpers } from "../taxonomy-helpers";
import { closeUnifiedDb, openUnifiedDb, unifiedDbPath, withUnifiedTx } from "../unified-db";
import { WorkflowStore } from "../workflows";
import {
  OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
  OUTBOX_KIND_WORKSPACE_SYNC_STATS,
  syncWorkspaceTaskStatsMetadata,
  waitAllWorkspaceOpsIdle,
} from "../workspace-sync";
import { getDefaultWorkspaceTitleCache, type WorkspaceTitleCache } from "../workspace-titles";
import {
  RuntimeSessionTracker,
  type HookAgentIdentityInput,
  type TrackedWorkspaceEntry,
} from "./runtime-session-tracker";

export type { HookAgentIdentityInput, TrackedWorkspaceEntry };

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

const SYNC_STATS_DEFER_MS = 15_000;

export interface CreatePluginContainerOptions {
  /** Optional overrides for the SQLite Transactional Outbox (e.g. deterministic clock/backoff in tests). */
  outbox?: Pick<TransactionalOutboxOptions, "maxAttempts" | "baseBackoffMs" | "maxBackoffMs" | "pruneMaxAgeMs" | "pruneMaxKeep" | "now" | "onError">;
}

/** Stops the recorded share hub after verifying its identity; exported for unload/cleanup tests. */
export async function disposeReportHub(): Promise<void> {
  const root = reportRoot();
  if (!existsSync(unifiedDbPath(root))) return;
  try {
    const { stopHubProcess } = await loadColdExport();
    await stopHubProcess(root);
  } catch {
    /* ignore shutdown cleanup errors */
  }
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
  readonly sessionTracker: RuntimeSessionTracker;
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
  readonly designCatalogProjection: DesignCatalogProjection;
  readonly entityNodeProjection: EntityNodeProjection;
  readonly portfolioViews: PortfolioViewsService;
  readonly spaceContextProjection: SpaceContextProjection;
  readonly taskService: TaskService;
  readonly poolService: PoolService;
  readonly spaceBindingService: SpaceBindingService;
  readonly designWorkflowService: DesignWorkflowService;
  readonly spaceInbox: SpaceInboxService;
  readonly reconciler: StateReconciler;
  readonly lifecycle: TaskLifecycle;
  readonly composer: ComposerLibrary;
  readonly deferred: DeferredSend;
  readonly quick: QuickPrompts;
  readonly activeAgents: ActiveAgentDirectory;
  readonly wake: ReturnType<typeof createAgentWatcher>;
  readonly stopHooks: Array<() => void>;
  readonly trackedWorkspaces: LRUCache<string, TrackedWorkspaceEntry>;
  readonly pendingPermissionRequestsByAgent: LRUCache<string, Set<string>>;
  readonly pendingPermissionAgentsByWorkspace: Map<string, Set<string>>;
  readonly adminTools: AgentToolDefinition[];
  readonly readOnlyAdminTools: AgentToolDefinition[];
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
  syncSpaceMetadata(paseo: unknown, workspaceId: string | null | undefined, patch: Record<string, unknown>, dedupeKey?: string): void;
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
 * Projection, Application Service, Gateway, Session Tracker, and Transactional Outbox worker,
 * exposing a deterministic `dispose()`.
 */
export function createPluginContainer(
  server: PluginServerContext,
  options: CreatePluginContainerOptions = {},
): PluginContainer {
  const locales = createLocaleService(server, { pluginId: PLUGIN_ID, builtins: BUILTIN_CATALOGS });
  const hostGateway = new PaseoHostGateway();
  const sessionTracker = new RuntimeSessionTracker();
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

  let unloading = false;
  const workspaceTitles = getDefaultWorkspaceTitleCache();
  const designCatalogProjection = new DesignCatalogProjection();
  const entityNodeProjection = new EntityNodeProjection({ dataRoot, stateBus });
  const portfolioViews = new PortfolioViewsService({ entityNodeProjection, dataRoot, stateBus });
  const spaceContextProjection = new SpaceContextProjection(designCatalogProjection);
  const stopEntityDirtySub = stateBus.subscribe("*", () => {
    entityNodeProjection.markDirty();
  });

  const launches = new LaunchService(store, projects, undefined, {
    workflows,
    spaces,
    taxonomy,
    links,
    onSpaceTaskLinked: ({ workspaceId, title }) => {
      sessionTracker.trackWorkspace(workspaceId);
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
    stateBus,
    workspaceTitles,
    extraWorkspaceIds: () => sessionTracker.trackedWorkspaces.keys(),
    extraAgentIdForWorkspace: wsId => sessionTracker.latestAgentOf(wsId),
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

  let outboxStarted = false;
  const ensureOutboxStarted = (): void => {
    if (outboxStarted || unloading) return;
    outboxStarted = true;
    outbox.start();
  };

  const rememberPaseoHost = (paseo: unknown, workspaceId?: string | null): void => {
    const shouldWake = sessionTracker.rememberPaseoHost(paseo, workspaceId);
    if (!unloading && paseo) {
      ensureOutboxStarted();
    }
    if (!unloading && shouldWake) {
      try {
        outbox.wakeNow(OUTBOX_KIND_WORKSPACE_SYNC_STATS);
        outbox.wakeNow(OUTBOX_KIND_WORKSPACE_SYNC_METADATA);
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
      const db = openUnifiedDb(dataRoot);
      withUnifiedTx(db, () => {
        outbox.enqueue(
          OUTBOX_KIND_WORKSPACE_SYNC_STATS,
          { workspaceId: cleanWsId, ...(cwd ? { cwd } : {}) },
          { dedupeKey: `${OUTBOX_KIND_WORKSPACE_SYNC_STATS}:${cleanWsId}`, db },
        );
      });
    } catch {
      /* never block RPC/hook writes if outbox persistence fails during shutdown */
    }
  };

  const syncSpaceMetadata = (
    paseo: unknown,
    workspaceId: string | null | undefined,
    patch: Record<string, unknown>,
    dedupeKey?: string,
  ): void => {
    if (unloading || !paseo || !workspaceId) return;
    const cleanWsId = workspaceId.trim();
    if (!cleanWsId || cleanWsId === "*") return;
    rememberPaseoHost(paseo, cleanWsId);
    try {
      const db = openUnifiedDb(dataRoot);
      withUnifiedTx(db, () => {
        outbox.enqueue(
          OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
          { workspaceId: cleanWsId, patch },
          { ...(dedupeKey ? { dedupeKey } : {}), db },
        );
      });
    } catch {
      /* never block RPC/hook writes if outbox persistence fails during shutdown */
    }
  };

  // True Transactional Outbox handlers: ONLY external Paseo host mutations are persisted in `outbox_events`
  // (never in-memory `state_bus.emit` events). Errors propagate via `PaseoHostGateway.setWorkspaceMetadataOrThrow`
  // so `TransactionalOutbox` performs automatic exponential-backoff retries.
  outbox.registerHandler<{ workspaceId: string; cwd?: string | null }>(
    OUTBOX_KIND_WORKSPACE_SYNC_STATS,
    async payload => {
      if (unloading) {
        throw new OutboxDeferError(SYNC_STATS_DEFER_MS, "container unloading");
      }
      const workspaceId = typeof payload?.workspaceId === "string" ? payload.workspaceId.trim() : "";
      if (!workspaceId || workspaceId === "*") return;
      const paseo = sessionTracker.getPaseoForWorkspace(workspaceId);
      if (!paseo) {
        sessionTracker.markDeferredHostSync();
        throw new OutboxDeferError(SYNC_STATS_DEFER_MS, "paseo host not ready");
      }
      await syncWorkspaceTaskStatsMetadata({
        paseo,
        workspaceId,
        ...(payload?.cwd !== undefined ? { cwd: payload.cwd } : {}),
        boards: store,
        links,
        launches,
        designs,
        throwOnMetadataError: true,
      });
    },
  );
  outbox.registerHandler<{ workspaceId: string; patch: Record<string, unknown> }>(
    OUTBOX_KIND_WORKSPACE_SYNC_METADATA,
    async payload => {
      if (unloading) {
        throw new OutboxDeferError(SYNC_STATS_DEFER_MS, "container unloading");
      }
      const workspaceId = typeof payload?.workspaceId === "string" ? payload.workspaceId.trim() : "";
      if (!workspaceId || workspaceId === "*" || !payload?.patch) return;
      const paseo = sessionTracker.getPaseoForWorkspace(workspaceId);
      if (!paseo) {
        sessionTracker.markDeferredHostSync();
        throw new OutboxDeferError(SYNC_STATS_DEFER_MS, "paseo host not ready");
      }
      await wrapPaseoHost(paseo).setWorkspaceMetadataOrThrow(workspaceId, payload.patch);
    },
  );
  // Defer `outbox.start()` until the first `rememberPaseoHost(paseo)` delivers a live host handle,
  // avoiding a pointless startup poll & `OutboxDeferError` transaction while `paseo` is unavailable.

  const unifiedDbFile = unifiedDbPath(dataRoot);
  const walWatcher = createSqliteWalWatcher(
    unifiedDbFile,
    () => {
      if (unloading || !existsSync(unifiedDbFile)) return null;
      const db = openUnifiedDb(dataRoot);
      const row = db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
      return typeof row?.data_version === "number" ? row.data_version : null;
    },
    () => {
      if (unloading) return;
      stateBus.emitAll("board");
      stateBus.emitAll("design");
    },
  );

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
    stateBus,
    rootDir: dataRoot,
    onHostObserved: (paseo, wsId) => rememberPaseoHost(paseo, wsId),
    workflows: async () => (await workflows.read()).config,
  });

  const onTaskTransition: NonNullable<AdminServiceDeps["onTaskTransition"]> = event => {
    const paseo = event.paseo as Paseo | undefined;
    const transitionedToDone =
      !event.deleted
      && !event.restored
      && event.previousStatus !== event.nextStatus
      && event.nextStatus === "done";
    // Host-independent Design `delivered` convergence MUST run even when `paseo` is absent (CLI / MCP mode).
    if (transitionedToDone && !paseo) {
      const donePromise = onTaskDone(event.itemId);
      trackBackground(donePromise);
      return donePromise;
    }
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

  const onPoolDeleted = async (poolId: string, paseo?: unknown) => {
    if (!paseo) return;
    const p = paseo as Paseo;
    await removeUnusedSpaces(p, entry => entry.poolId === poolId || entry.key === `pool:${poolId}` ? "pool-deleted" : null);
  };
  const onPoolUpdated = async (poolId: string, repoIds: readonly string[], paseo?: unknown) => {
    if (!paseo) return;
    const p = paseo as Paseo;
    const bound = new Set(repoIds);
    await removeUnusedSpaces(p, entry => {
      if (entry.key.startsWith("repo:") && entry.poolId === poolId && (!entry.projectId || !bound.has(entry.projectId))) return "repo-unbound";
      if (entry.key === `pool:${poolId}` && entry.projectId && !bound.has(entry.projectId)) return "repo-unbound";
      return null;
    });
  };

  // Unified Application Services backing UI RPC, MCP/Agent Tools, and CLI.
  const taskService = new TaskService({
    boards: store,
    links,
    taxonomy,
    launches,
    designs,
    stateBus,
    outbox,
    rootDir: dataRoot,
    onHostObserved: (paseo, wsId) => rememberPaseoHost(paseo, wsId),
    syncSpaceTaskStats,
    onTaskDone,
    onTaskTransition,
  });
  const poolService = new PoolService({
    boards: store,
    taxonomy,
    links,
    stateBus,
    outbox,
    rootDir: dataRoot,
    onHostObserved: (paseo, wsId) => rememberPaseoHost(paseo, wsId),
    onPoolDeleted,
    onPoolUpdated,
  });
  const spaceBindingService = new SpaceBindingService({
    boards: store,
    taxonomy,
    links,
    launches,
    stateBus,
    outbox,
    rootDir: dataRoot,
    onHostObserved: (paseo, wsId) => rememberPaseoHost(paseo, wsId),
    syncSpaceTaskStats,
  });
  const designWorkflowService = new DesignWorkflowService({
    links,
    stateBus,
    outbox,
    rootDir: dataRoot,
    onHostObserved: (paseo, wsId) => rememberPaseoHost(paseo, wsId),
    syncSpaceTaskStats,
  });

  // Top-level interactive agents receive all 12 management + design tools; background/subagent helpers receive
  // strictly read-only tools (pm_overview, pm_query, pm_get) so they can inspect context without mutating the board.
  const adminTools = createAdminTools({
    boards: store,
    taxonomy,
    links,
    prompts: promptStore,
    stateBus,
    outbox,
    launches,
    designs,
    extraWorkspaceIds: () => sessionTracker.trackedWorkspaces.keys(),
    onTaskDone,
    onTaskTransition,
    onPoolDeleted,
    onPoolUpdated,
    onHostObserved: (paseo, wsId) => rememberPaseoHost(paseo, wsId),
    resolveCliPath: paseo => notesCliPath(paseo as never),
  });
  const readOnlyToolNames = new Set(["pm_overview", "pm_query", "pm_get"]);
  const readOnlyAdminTools = adminTools.filter(tool => readOnlyToolNames.has(tool.name));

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
    const notePoolId = effectiveItemPoolId(note);
    const pool = notePoolId ? library.pools.find(value => value.id === notePoolId) : undefined;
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

  const wake = createAgentWatcher(launches, deferred);
  const stopHooks = wake.attach(server);
  const { watchAgents } = wake;

  const activeAgents = new ActiveAgentDirectory({ gateway: hostGateway });
  const listActiveAgentIds = (paseo: Paseo, candidateIds?: readonly string[]): Promise<Set<string> | null> =>
    activeAgents.list(paseo, candidateIds);

  let hubRevived = false;
  const reviveHubOnce = (paseo: Paseo | undefined) => {
    if (hubRevived || unloading || !paseo) return;
    hubRevived = true;
    trackBackground(
      listExportRecords({ root: reportRoot() })
        .then(records => {
          if (unloading || !records.some(record => record.status === "serving")) return undefined;
          return Promise.all([
            notesCliPath(paseo).catch(() => null),
            loadColdExport({ paseo }),
          ]).then(([cliPath, { reviveServingHub }]) =>
            unloading ? undefined : reviveServingHub({ root: reportRoot(), ...(cliPath ? { cliPath } : {}) }),
          );
        })
        .catch(() => { hubRevived = false; }),
    );
  };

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
    stopEntityDirtySub();
    walWatcher.stop();
    for (const off of stopHooks.splice(0)) {
      try { off(); } catch { /* already released */ }
    }
    wake.stop();
    activeAgents.stop();
    projects.stop();
    await closeAllWatchers();

    await reconciler.stop();
    await lifecycle.stop();
    await launches.stop();
    await deferred.stop();
    await outbox.stop();
    await Promise.allSettled([...pendingBackgroundOps]);

    await waitAllWorkspaceOpsIdle();

    await workspaceTitles.flush().catch(() => undefined);
    workspaceTitles.dispose();
    await locales.ready.catch(() => undefined);
    locales.dispose();

    sessionTracker.clear();
    stateBus.clear();

    try {
      if (existsSync(unifiedDbFile)) {
        openUnifiedDb(dataRoot).exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }
    } catch {
      /* best-effort shutdown WAL checkpoint; never block unload if busy or closed */
    }

    store.close();
    closeUnifiedDb(dataRoot);
    await stopReportHubIfIdle();
  };

  return {
    server,
    wrappedServer,
    handle,
    hostGateway,
    sessionTracker,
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
    designCatalogProjection,
    entityNodeProjection,
    portfolioViews,
    spaceContextProjection,
    taskService,
    poolService,
    spaceBindingService,
    designWorkflowService,
    spaceInbox,
    reconciler,
    lifecycle,
    composer,
    deferred,
    quick,
    activeAgents,
    wake,
    stopHooks,
    trackedWorkspaces: sessionTracker.trackedWorkspaces,
    pendingPermissionRequestsByAgent: sessionTracker.pendingPermissionRequestsByAgent,
    pendingPermissionAgentsByWorkspace: sessionTracker.pendingPermissionAgentsByWorkspace,
    adminTools,
    readOnlyAdminTools,
    isUnloading: () => unloading,
    trackBackground,
    latestAgentOf: wsId => sessionTracker.latestAgentOf(wsId),
    trackWorkspace: (wsId, agentId) => sessionTracker.trackWorkspace(wsId, agentId),
    untrackAgent: (wsId, agentId) => sessionTracker.untrackAgent(wsId, agentId),
    untrackWorkspace: wsId => sessionTracker.untrackWorkspace(wsId),
    knownAgentsForWorkspace: wsId => sessionTracker.knownAgentsForWorkspace(wsId),
    rememberAgentIdentity: (agentId, labels) => sessionTracker.rememberAgentIdentity(agentId, labels),
    resolveAgentIdentity: agent => sessionTracker.resolveAgentIdentity(agent),
    clearAgentIdentity: agentId => sessionTracker.clearAgentIdentity(agentId),
    countWorkspacePendingPermissions: wsId => sessionTracker.countWorkspacePendingPermissions(wsId),
    clearWorkspacePendingPermissions: wsId => sessionTracker.clearWorkspacePendingPermissions(wsId),
    rememberPaseoHost,
    syncSpaceTaskStats,
    syncSpaceMetadata,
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
