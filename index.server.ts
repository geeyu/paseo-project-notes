import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path, { join } from "node:path";
import pLimit from "p-limit";
import { createLocaleService } from "./server/i18n-server";
import { BUILTIN_CATALOGS } from "./server/locales";
import { registerClientChunks } from "./server/ui-chunk";
import type { PluginArchiveWarning, PluginHandlerContext, PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PluginCleanup, PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import { z } from "zod";
import { ActiveAgentDirectory } from "./server/active-agents";
import { BoardStore, defaultStorageRoot, PLUGIN_ID, pluginDataRoot } from "./server/store";
import { readMediaList, saveMedia, saveMediaFromPath } from "./server/media";
import { readFilePreview } from "./server/files";
import { fileReferences, readFileRpc } from "./shared/files";
import { readTaxonomyRpc, writeTaxonomyRpc } from "./shared/taxonomy";
import { TaxonomyStore, applyTaxonomyOperation } from "./server/taxonomy";
import { t } from "./shared/text";
import { DashboardService, ProjectDirectory, boardProjects } from "./server/dashboard";
import { INBOX_PROJECT_ID, projectsRpc, readDashboardRpc, readHistoryRpc, readMediaRpc, readTaskContextRpc, uploadMediaPathRpc, uploadMediaRpc, writeBoardRpc } from "./shared/board";
import { LaunchService, agentPresets, loadLaunchOptions } from "./server/launch";
import { AnalyzeService, resolveAnalysisAgent } from "./server/analyze";
import { AutoOrganizer, type OrganizeScope } from "./server/auto-organize";
import { analyzeRpc } from "./shared/analyze";
import { noteLaunchInput, notesCliPath, orchestrationInput, resolveNoteRepoId } from "./server/orchestrate";
import { TaskLifecycle } from "./server/lifecycle";
import { lifecycleSettings } from "./shared/lifecycle";
import { bindableWorkspacesRpc, bindNewNoteRpc, bindWorkspaceRpc, cancelQueuedRpc, designStatusRpc, launchesRpc, NO_REPO_ID, restoreLaunchRpc, spaceDraftRpc, launchOptionsRpc, launchRpc, launchStatusRpc, orchestrateRpc, unbindWorkspaceRpc, workspaceNoteRpc, type OrchestrateInput } from "./shared/launch";
import { WorkflowStore } from "./server/workflows";
import { SpacesService } from "./server/spaces";
import { workflowsReadRpc } from "./shared/workflows";
import { closeSpaceRpc, spacePanelRpc } from "./shared/spaces";
import { DesignStatusService } from "./server/design-status";
import { ComposerLibrary } from "./server/composer";
import { probeProject } from "./server/enhance";
import { promptEnvironmentRpc } from "./shared/enhance";
import { composerAttachmentsRpc, composerCapabilitiesRpc, composerSearchRpc, notesDeferred } from "./shared/composer";
import { DeferredSend } from "./server/deferred-send";
import { readSendCapabilitiesFromPaseo } from "./server/steerable-providers";
import { QuickPrompts } from "./server/quick";
import { quickSendRpc } from "./shared/quick-send";
import { quickNoteRpc, quickSettings } from "./shared/quick-settings";
import { buildDesignLaunchPrompt, inferDesignIntent } from "./shared/canvas/intent";
import { designLibraryCleanRpc, designLibraryListRpc, designLibraryStartDesignRpc, designLibraryUpdateMetaRpc, reportExportRpc, reportListRpc, reportShareConfigRpc, reportStopRpc } from "./shared/report-rpc";
import { cleanDesign, designLibraryRoot, listDesignsForKeys, needsDevSyncFor, readDesignMeta, readDesignState, renameLibraryDesign, setLibraryDesignState, updateDesignMeta } from "./server/design-library";
import { resolveTaskDevAgentIds } from "./server/dev-agents";
import { listExportRecords, reportRoot, reviveServingHub, stopExport } from "./server/report";
import { listShareHostCandidates, readReportServerState, readShareConfig, rebindHubForConfig, stopHubProcess, writeShareConfig } from "./server/report-server";
import { registerHandlers as registerCanvasHandlers } from "./server/canvas/handlers";
import { closeAllWatchers } from "./server/canvas/watcher";
import { designKeyFor, isInitializedForWorkspace, keyFromDirectory } from "./server/canvas/paths";
import { workspaceRoot } from "./server/canvas/workspace";
import { designKeyFromLabels } from "./server/canvas/repo";
import { createDesignTools } from "./server/canvas/tools";
import { createAdminTools } from "./server/admin-tools";
import {
  createOrchestrationTools,
  isAuthorizedOrchestrator,
  isBotControlSession,
  isBotManagedWorker,
  isImSubagent,
  isRestrictedImSession,
  type OrchestrateNoteServerOptions,
} from "./server/orchestration-tools";
import { checkGitWorkspaceClean } from "./server/git-gate";
import type { AdminServiceDeps } from "./server/admin-service";
import { checkPoolDeletable, cleanupDeletedPoolData, syncSingleTaskDesignsToPool } from "./server/admin/board-ops";
import { LinkStore } from "./server/links";
import { PromptStore } from "./server/prompt-store";
import {
  ensureSpaceProject,
  isBotInternalWorkspaceMetadata,
  isInternalOrManagedPath,
  isPluginInternalPath,
  isUserManagedWorkspacePath,
  resolveSpaceProjectAction,
} from "./server/auto-project";
import {
  clearPendingActionFlushCache,
  enqueueWorkspaceOp,
  flushPendingProjectAction,
  isPendingActionFlushed,
  recomputeWorkspaceNeedsYou,
  syncWorkspaceMetadataSafe,
  syncWorkspaceTaskStatsMetadata,
  type PaseoWorkspaceSyncHost,
} from "./server/workspace-sync";
import { designRef, parseDesignRef } from "./shared/links";
import { promptsReadRpc, promptsWriteRpc } from "./shared/prompts";
import { ancestorChain, buildWorkTree, flattenWorkTree } from "./shared/tree";
import { ENABLED_LABEL } from "./shared/canvas/prompts";
import { buildDesignLibraryView } from "./server/design-library-view";
import { createTaxonomyHelpers } from "./server/taxonomy-helpers";
import { runReportExport } from "./server/report-export-service";
import { createAgentWatcher } from "./server/agent-wake";
import { WorkspaceStateBus } from "./server/state-bus";
import { StateReconciler } from "./server/reconciler";
import { SpaceInboxService } from "./server/space-inbox";
import { fetchDaemonWorkspacesByIds, invalidateDaemonWorkspaceCache } from "./server/daemon-rpc";
import { getDefaultWorkspaceTitleCache } from "./server/workspace-titles";
import { withTimeout } from "./server/timeout";
import { resolvePoolDisplayName, resolveSpaceDisplayTitle } from "./shared/display-labels";
import { reconcileNowRpc, undoTaskTransitionRpc, watchWorkspaceStateSub } from "./shared/reconcile";
import {
  AGENT_META_KEYS,
  WORKSPACE_META_KEYS,
  spaceDismissNeedsYouRpc,
  spaceInboxRpc,
  spaceResolveProjectActionRpc,
  spaceSetProjectRpc,
} from "./shared/space-checklist";
import type { BoardItem, TaskStatus } from "./shared/schema";

const ARCHIVE_CHECK_TIMEOUT_MS = 800;
const ARCHIVE_GIT_TIMEOUT_MS = 2_500;

type MetadataValue = string | number | boolean | null | MetadataValue[] | { [key: string]: MetadataValue };

async function syncAgentMetadataAsync(paseo: unknown, agentId: string, patch: Record<string, MetadataValue>): Promise<void> {
  const api = paseo as {
    agents?: {
      ref?: (id: string) => { setMetadata?: (p: Record<string, MetadataValue>) => Promise<void> } | null | undefined;
    };
  } | undefined;
  const handle = api?.agents?.ref?.(agentId);
  if (!handle || typeof handle.setMetadata !== "function") return;
  await handle.setMetadata(patch).catch(() => undefined);
}

function readMetaPoolId(metadata: Record<string, unknown> | null | undefined): string | null {
  const raw = metadata?.[WORKSPACE_META_KEYS.POOL_ID];
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function projectIdFromCreateRequest(request: unknown): string | null {
  if (!request || typeof request !== "object") return null;
  const req = request as { projectId?: unknown; source?: { projectId?: unknown } };
  if (typeof req.source?.projectId === "string" && req.source.projectId.trim()) return req.source.projectId.trim();
  if (typeof req.projectId === "string" && req.projectId.trim()) return req.projectId.trim();
  return null;
}

/** Stops the recorded share hub after verifying its identity; exported for unload/cleanup tests. */
export function disposeReportHub(): Promise<void> {
  return stopHubProcess(reportRoot()).catch(() => undefined);
}

async function stopReportHubIfIdle(): Promise<void> {
  const root = reportRoot();
  const serving = (await listExportRecords({ root }).catch(() => [])).some(record => record.status === "serving");
  if (!serving) await disposeReportHub();
}

let beforeExitHooked = false;

function ensureBeforeExitHook(): void {
  if (beforeExitHooked) return;
  beforeExitHooked = true;
  process.once("beforeExit", () => { void stopReportHubIfIdle(); });
}

export default function contribute(server: PluginServerContext) {
  const locales = createLocaleService(server, { pluginId: PLUGIN_ID, builtins: BUILTIN_CATALOGS });
  const store = new BoardStore();
  const projects = new ProjectDirectory();
  const dashboard = new DashboardService(store, projects, { excludePrompts: true });
  const taxonomy = new TaxonomyStore();
  const workflows = new WorkflowStore();
  const spaces = new SpacesService();
  const links = new LinkStore();
  const promptStore = new PromptStore(undefined, store);
  const stateBus = new WorkspaceStateBus();
  const analysisAgent = (paseo: PluginHandlerContext["paseo"], projectId: string) => resolveAnalysisAgent(paseo, () => projects.list(paseo), projectId);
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
  // Bounded tracker of active workspace IDs observed via hooks/RPCs so projectless/managed Spaces
  // (omitted from Paseo 0.22.x plugin `workspaces.list()`) remain discoverable in Space Inbox and workspace pickers.
  const MAX_SEEN_WORKSPACES = 128;
  const MAX_RECENT_AGENTS_PER_WS = 8;
  const seenWorkspaceIds = new Set<string>();
  const latestAgentByWorkspace = new Map<string, string>();
  const recentAgentsByWorkspace = new Map<string, Set<string>>();
  const trackWorkspace = (wsId: string | null | undefined, agentId?: string | null): void => {
    const clean = typeof wsId === "string" ? wsId.trim() : "";
    if (!clean || clean === "*" || clean.startsWith("pn:")) return;
    seenWorkspaceIds.delete(clean);
    seenWorkspaceIds.add(clean);
    const cleanAgent = typeof agentId === "string" ? agentId.trim() : "";
    if (cleanAgent) {
      latestAgentByWorkspace.set(clean, cleanAgent);
      let recent = recentAgentsByWorkspace.get(clean);
      if (!recent) {
        recent = new Set();
        recentAgentsByWorkspace.set(clean, recent);
      }
      recent.delete(cleanAgent);
      recent.add(cleanAgent);
      if (recent.size > MAX_RECENT_AGENTS_PER_WS) {
        const oldestAg = recent.values().next().value;
        if (oldestAg !== undefined) recent.delete(oldestAg);
      }
    }
    if (seenWorkspaceIds.size > MAX_SEEN_WORKSPACES) {
      const oldest = seenWorkspaceIds.values().next().value;
      if (oldest !== undefined) {
        seenWorkspaceIds.delete(oldest);
        latestAgentByWorkspace.delete(oldest);
        recentAgentsByWorkspace.delete(oldest);
      }
    }
  };
  const untrackAgent = (wsId: string | null | undefined, agentId: string | null | undefined): void => {
    const cleanWs = typeof wsId === "string" ? wsId.trim() : "";
    const cleanAg = typeof agentId === "string" ? agentId.trim() : "";
    if (!cleanWs || !cleanAg) return;
    const recent = recentAgentsByWorkspace.get(cleanWs);
    recent?.delete(cleanAg);
    if (recent && recent.size === 0) recentAgentsByWorkspace.delete(cleanWs);
    if (latestAgentByWorkspace.get(cleanWs) === cleanAg) {
      const remaining = recent ? [...recent] : [];
      if (remaining.length > 0) latestAgentByWorkspace.set(cleanWs, remaining[remaining.length - 1]!);
      else latestAgentByWorkspace.delete(cleanWs);
    }
  };
  const untrackWorkspace = (wsId: string | null | undefined): void => {
    const clean = typeof wsId === "string" ? wsId.trim() : "";
    if (clean) {
      seenWorkspaceIds.delete(clean);
      latestAgentByWorkspace.delete(clean);
      recentAgentsByWorkspace.delete(clean);
    }
  };
  const workspaceTitles = getDefaultWorkspaceTitleCache();
  const spaceInbox = new SpaceInboxService({
    boards: store,
    taxonomy,
    links,
    launches,
    designs,
    workspaceTitles,
    extraWorkspaceIds: () => seenWorkspaceIds,
    extraAgentIdForWorkspace: wsId => latestAgentByWorkspace.get(wsId) ?? null,
  });
  let onTaskTransitionRef: NonNullable<AdminServiceDeps["onTaskTransition"]> | null = null;
  const reconciler = new StateReconciler({
    boards: store,
    taxonomy,
    links,
    stateBus,
    designs,
    resolveAgent: paseo => analysisAgent(paseo as PluginHandlerContext["paseo"], INBOX_PROJECT_ID),
    launchTaskIdsForWorkspace: workspaceId => launches.taskIdsForWorkspace(workspaceId),
    onTaskTransition: event => { onTaskTransitionRef?.(event); },
  });
  let unloading = false;
  const pendingBackgroundOps = new Set<Promise<unknown>>();
  const trackBackground = (op: Promise<unknown>): void => {
    const wrapped = op.catch(() => undefined).finally(() => {
      pendingBackgroundOps.delete(wrapped);
    });
    pendingBackgroundOps.add(wrapped);
  };
  const syncSpaceTaskStats = (paseo: unknown, workspaceId: string | null | undefined): void => {
    if (unloading || !paseo || !workspaceId || workspaceId === "*") return;
    trackBackground(
      syncWorkspaceTaskStatsMetadata({
        paseo: paseo as PaseoWorkspaceSyncHost,
        workspaceId,
        boards: store,
        links,
        launches,
        designs,
      }),
    );
  };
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
  }, { spaces, boards: store, links, onTaskDone, workflows: async () => (await workflows.read()).config });
  const onTaskTransition: NonNullable<AdminServiceDeps["onTaskTransition"]> = event => {
    const paseo = event.paseo as PluginHandlerContext["paseo"] | undefined;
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
    extraWorkspaceIds: () => seenWorkspaceIds,
    onTaskDone,
    onTaskTransition,
    onPoolDeleted: async (poolId, paseo) => {
      if (!paseo) return;
      const p = paseo as PluginHandlerContext["paseo"];
      await removeUnusedSpaces(p, entry => entry.poolId === poolId || entry.key === `pool:${poolId}` ? "pool-deleted" : null);
    },
    onPoolUpdated: async (poolId, repoIds, paseo) => {
      if (!paseo) return;
      const p = paseo as PluginHandlerContext["paseo"];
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
  // One ledger for every prompt sent to an existing agent, sent now or queued for 「等这一轮结束再发」, in one file beside
  // the boards, kept across reloads. It plans a send now again from the daemon's provider config. After a reload it has
  // no daemon API until a call brings one, so every handler hands it over and delivery resumes with the next board or
  // picker read.
  const deferred = new DeferredSend({ file: join(pluginDataRoot(), "deferred-send.json"), capabilities: paseo => readSendCapabilitiesFromPaseo(paseo) });
  const orchestrateNote = async (
    input: OrchestrateInput,
    paseo: PluginHandlerContext["paseo"],
    serverOpts?: OrchestrateNoteServerOptions,
  ) => {
    const board = await store.read(input.sourceProjectId);
    const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
    if (!note) throw new Error(t("serverLaunch.noteMissing"));
    const listed = await projects.list(paseo);
    const valid = new Set(listed.map(project => project.projectId));
    // The taxonomy file already exists once the board is open; reading it directly avoids scanning every board on a start.
    const library = await taxonomy.read();
    const pool = library.pools.find(value => value.id === (note.poolId ?? note.projectId));
    // Explicit choice (including NO_REPO_ID for projectless launch), then the note's own repository, then the
    // pool's bound repos, then a legacy repo board id. When no repo applies (explicit NO_REPO_ID, 0-repo pool /
    // inbox note with no bound repo, or 0 Paseo projects), launch cleanly in a projectless managed workspace.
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
  const organizer = new AutoOrganizer(store, { stateBus, links, launches, designs });
  const wake = createAgentWatcher(launches, deferred);
  const stopHooks = wake.attach(server);
  const { watchAgents } = wake;
  // Local optimistic fallback cache when host `agents.list` omits live entries; authoritative truth is recomputeWorkspaceNeedsYou.
  const pendingPermissionRequestsByAgent = new Map<string, Set<string>>();
  const pendingPermissionAgentsByWorkspace = new Map<string, Set<string>>();
  // Bounded LRU cache populated in `agent.open.before` (where `request.labels` is always present) because
  // Paseo's `PluginHookAgent` payloads in `agent.{create,turn,permission,close,archive}` omit `labels` and carry `metadata`.
  const MAX_AGENT_IDENTITY_CACHE = 512;
  const agentIdentityByAgentId = new Map<string, {
    isBotControl: boolean;
    isImSubagent: boolean;
    hasParentAgentId: boolean;
    isBotWorker: boolean;
  }>();
  const rememberAgentIdentity = (
    agentId: string | null | undefined,
    labels: Readonly<Record<string, string>> | null | undefined,
  ): void => {
    const cleanId = typeof agentId === "string" ? agentId.trim() : "";
    if (!cleanId || !labels) return;
    agentIdentityByAgentId.delete(cleanId);
    agentIdentityByAgentId.set(cleanId, {
      isBotControl: isBotControlSession(labels),
      isImSubagent: isImSubagent(labels),
      hasParentAgentId: Boolean(labels["paseo.parent-agent-id"]?.trim()),
      isBotWorker: isBotManagedWorker(labels),
    });
    if (agentIdentityByAgentId.size > MAX_AGENT_IDENTITY_CACHE) {
      const oldest = agentIdentityByAgentId.keys().next().value;
      if (oldest !== undefined) agentIdentityByAgentId.delete(oldest);
    }
  };
  const readMetaStr = (meta: Record<string, unknown> | null | undefined, key: string): string | null => {
    const val = meta?.[key];
    return typeof val === "string" && val.trim() ? val.trim() : null;
  };
  const resolveAgentIdentity = (agent: {
    id?: string | null;
    background?: boolean;
    parentAgentId?: string | null;
    labels?: Record<string, string>;
    metadata?: Record<string, unknown> | null;
  }) => {
    const cached = typeof agent.id === "string" ? agentIdentityByAgentId.get(agent.id) : undefined;
    const meta = agent.metadata && typeof agent.metadata === "object" ? agent.metadata : null;
    const hasParent = Boolean(
      agent.parentAgentId
      || agent.labels?.["paseo.parent-agent-id"]?.trim()
      || readMetaStr(meta, "paseo.parent-agent-id")
      || cached?.hasParentAgentId,
    );
    const imSub = Boolean(
      isImSubagent(agent.labels)
      || readMetaStr(meta, "im/subagent")
      || cached?.isImSubagent,
    );
    const botControl = Boolean(
      isBotControlSession(agent.labels)
      || readMetaStr(meta, "im/connection")
      || readMetaStr(meta, "paseo.role") === "orchestrator"
      || cached?.isBotControl,
    );
    return {
      isSubagentLike: Boolean(agent.background || hasParent || imSub),
      isImSubagent: imSub,
      isBotControl: botControl,
    };
  };
  const countWorkspacePendingPermissions = (workspaceId: string): number => {
    const agents = pendingPermissionAgentsByWorkspace.get(workspaceId);
    if (!agents || agents.size === 0) return 0;
    let total = 0;
    for (const id of agents) total += Math.max(1, pendingPermissionRequestsByAgent.get(id)?.size ?? 0);
    return total;
  };
  if (typeof server.addHook === "function") {
    try {
      stopHooks.push(server.addHook("agent.open.before", async ({ request }, { paseo }) => {
        if (request.purpose !== "interactive") return;
        rememberAgentIdentity(request.agentId, request.labels);
        // IM bot subagents (e.g. Gemini image-generator) must never receive project-notes tools, tracking, or prompts.
        if (isImSubagent(request.labels)) return;
        const isSubagent = request.background || Boolean(request.labels["paseo.parent-agent-id"]);
        const restrictedIm = isRestrictedImSession(request.labels);
        const allowWriteTools = !isSubagent && !restrictedIm;
        const designKey = designKeyFromLabels(request.labels) ?? designKeyFor(request.cwd) ?? undefined;
        const wantLegacyAliases = allowWriteTools && (request.labels[ENABLED_LABEL] === "true" || await isInitializedForWorkspace(request.cwd, designKey));
        const allowOrchestration = allowWriteTools && isAuthorizedOrchestrator(request.labels);
        const orchestrationTools = allowOrchestration
          ? createOrchestrationTools({
              callerLabels: { ...request.labels },
              boards: store,
              taxonomy,
              links,
              prompts: promptStore,
              stateBus,
              launches,
              spaces,
              readWorkflowConfig: () => workflows.read().then(read => read.config),
              designs,
              deferred,
              onTaskDone,
              onTaskTransition,
              resolveCliPath: p => notesCliPath(p as never),
              orchestrateNote,
              extraAgentIdForWorkspace: wsId => latestAgentByWorkspace.get(wsId) ?? null,
              onDispatched: ({ workspaceId, agentId, title }) => {
                if (!workspaceId) return;
                trackWorkspace(workspaceId, agentId);
                if (title) workspaceTitles.remember(workspaceId, title);
                syncSpaceTaskStats(paseo, workspaceId);
                stateBus.emit([workspaceId, "*"], "launch");
              },
              onWorkspaceArchived: wsId => {
                const wsAgents = pendingPermissionAgentsByWorkspace.get(wsId);
                if (wsAgents) {
                  for (const agId of wsAgents) pendingPermissionRequestsByAgent.delete(agId);
                  pendingPermissionAgentsByWorkspace.delete(wsId);
                }
                untrackWorkspace(wsId);
              },
              onWorkspaceRestored: ({ workspaceId, agentId }) => {
                if (!workspaceId) return;
                trackWorkspace(workspaceId, agentId);
                syncSpaceTaskStats(paseo, workspaceId);
              },
            })
          : [];
        const existingNames = new Set(request.tools.map(tool => tool.name));
        const injected = [
          ...(allowWriteTools ? adminTools : readOnlyAdminTools),
          ...orchestrationTools,
          ...(wantLegacyAliases ? legacyDesignAliases : []),
        ].filter(tool => !existingNames.has(tool.name));

        // Inject either the Orchestrator Dispatch Protocol (for IM bot / orchestrator control sessions,
        // without polluting seenWorkspaceIds or auto-creating project pools for bot directories) or the
        // Live Space Context & Self-Tracking Protocol for interactive developer / dispatched worker sessions.
        let appendSystemPrompt = request.appendSystemPrompt;
        if (allowWriteTools && request.capabilities?.appendSystemPrompt) {
          try {
            if (allowOrchestration || isBotControlSession(request.labels)) {
              const orchestratorProtocol = [
                "[Project Notes · Orchestrator Dispatch Protocol]",
                "You are an authorized orchestrator control session. Manage tasks and Spaces via the orchestration and query tools:",
                '1. Inspect state with pm_overview / pm_query / pm_get; delegate execution via pm_dispatch (never call pm_task(bindCurrentSpace=true) or pm_project(action="ensure_space") on this control Space).',
                "2. Monitor dispatched workers via pm_launch_status; use pm_space_action for follow-ups, safe archiving, restoring, or canceling queued launches.",
                "3. Never force-archive a Space with dirty Git state, active turns, open design decisions, or unfinished tasks; escalate pending permission approvals to the human user.",
              ];
              appendSystemPrompt = [...(request.appendSystemPrompt ?? []), orchestratorProtocol.join("\n")];
            } else {
              const wsId = request.workspaceId ?? null;
              const cwd = request.cwd && !request.cwd.startsWith("pn:") ? request.cwd : null;
              const cwdKey = cwd ? keyFromDirectory(cwd) : null;
              let projectLabel = "(auto-binding)";
              const taskLines: string[] = [];
              const designLines: string[] = [];

              if (wsId) {
                trackWorkspace(wsId, request.agentId ?? null);
                if (request.title) workspaceTitles.remember(wsId, request.title);
                const [linkIdx, launchTaskIds, tax] = await Promise.all([
                  links.snapshotIndex().catch(() => null),
                  launches.taskIdsForWorkspace(wsId).catch(() => []),
                  taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
                ]);

                const poolId = linkIdx?.projectBySpace.get(wsId) ?? null;
                if (poolId) {
                  const poolName = resolvePoolDisplayName(poolId, {
                    lookup: new Map(tax.pools.map(p => [p.id, p.name])),
                  }) ?? "(unnamed project)";
                  projectLabel = `${poolName} (${poolId})`;
                } else if (cwd && isInternalOrManagedPath(cwd)) {
                  projectLabel = "(unassigned / projectless)";
                } else if (!unloading) {
                  // Fire-and-forget project binding/creation; never await setMetadata inside agent.open.before.
                  trackBackground(
                    ensureSpaceProject(
                      { taxonomy, links, boards: store, launches, stateBus },
                      {
                        workspaceId: wsId,
                        cwd,
                        workspaceName: request.title ?? null,
                        confidence: "high",
                        migrateSpaceTasks: false,
                        agentId: request.agentId ?? null,
                        emitCard: true,
                        paseo,
                      },
                    ),
                  );
                }

                const spaceTaskIds = new Set<string>([
                  ...(linkIdx?.tasksBySpace.get(wsId) ?? []),
                  ...launchTaskIds,
                ]);
                if (spaceTaskIds.size > 0) {
                  const fetched = await store.getItemsByIds(spaceTaskIds, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>());
                  const byId = new Map<string, BoardItem>();
                  for (const { item } of fetched.values()) {
                    if (item.deletedAt === null && item.kind === "task") byId.set(item.id, item);
                  }
                  // Walk missing ancestor chains in bounded O(depth) batches without scanning unrelated boards.
                  let frontier = [...byId.values()]
                    .map(item => item.parentId)
                    .filter((pid): pid is string => Boolean(pid && !byId.has(pid)));
                  let depthGuard = 0;
                  while (frontier.length > 0 && depthGuard < 8) {
                    depthGuard += 1;
                    const parents = await store.getItemsByIds(frontier, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>());
                    const nextFrontier: string[] = [];
                    for (const { item } of parents.values()) {
                      if (item.deletedAt !== null || item.kind !== "task" || byId.has(item.id)) continue;
                      byId.set(item.id, item);
                      if (item.parentId && !byId.has(item.parentId)) nextFrontier.push(item.parentId);
                    }
                    frontier = nextFrontier;
                  }

                  const spaceTasks = [...byId.values()];
                  const fullFlat = flattenWorkTree(buildWorkTree(spaceTasks));
                  const activeFlat = fullFlat.filter(node => node.item.status !== "done");
                  const selectedIds = new Set<string>();

                  if (activeFlat.length > 0) {
                    // 1. Always preserve ALL `doing` tasks AND their complete ancestor paths first.
                    for (const node of fullFlat) {
                      if (node.item.status === "doing") {
                        for (const ancId of node.ancestorIds) selectedIds.add(ancId);
                        selectedIds.add(node.item.id);
                      }
                    }
                    // 2. Fill remaining slots (up to 8) with `todo` / `inbox` tasks (preserving ancestors).
                    const MAX_SHOWN_TASKS = 8;
                    for (const node of activeFlat) {
                      if (selectedIds.size >= MAX_SHOWN_TASKS) break;
                      if (selectedIds.has(node.item.id)) continue;
                      for (const ancId of node.ancestorIds) {
                        if (!selectedIds.has(ancId)) selectedIds.add(ancId);
                      }
                      selectedIds.add(node.item.id);
                    }
                  } else {
                    for (const node of fullFlat.slice(0, 3)) {
                      selectedIds.add(node.item.id);
                    }
                  }

                  const shownNodes = fullFlat.filter(node => selectedIds.has(node.item.id));
                  for (const node of shownNodes) {
                    const indent = "  ".repeat(Math.min(node.depth, 4));
                    const summaryHint = node.item.autoSummary ? ` — ${node.item.autoSummary.slice(0, 80)}` : "";
                    const rollupHint = node.rollup.totalDescendants > 0
                      ? ` [${node.rollup.doneDescendants}/${node.rollup.totalDescendants}]`
                      : "";
                    taskLines.push(`${indent}- [${node.item.status}] ${node.item.title} (id=${node.item.id})${summaryHint}${rollupHint}`);
                  }
                  const remainingActive = activeFlat.filter(node => !selectedIds.has(node.item.id)).length;
                  if (remainingActive > 0) {
                    taskLines.push(`- (+${remainingActive} more tasks; use pm_get(entity="space", id="${wsId}"))`);
                  }
                }

                // Collect up to 4 active or open-decision designs attached to this Space or its tasks.
                const spaceDesignRefs = new Set<string>(linkIdx?.designsBySpace.get(wsId) ?? []);
                for (const tid of spaceTaskIds) {
                  for (const dl of linkIdx?.designsByTask.get(tid) ?? []) spaceDesignRefs.add(dl.designId);
                }
                const designKeys = new Set<string>();
                for (const ref of spaceDesignRefs) {
                  const parsed = parseDesignRef(ref);
                  if (parsed) designKeys.add(parsed.key);
                }
                if (cwdKey) designKeys.add(cwdKey);
                if (designKeys.size > 0) {
                  const rootDir = designLibraryRoot();
                  const [entries, designMeta] = await Promise.all([
                    listDesignsForKeys([...designKeys], { root: rootDir }).catch(() => []),
                    readDesignMeta().catch(() => ({} as Record<string, { archived?: boolean; noteId?: string | null }>)),
                  ]);
                  const matched = entries.filter(entry => {
                    if (entry.key === "reports") return false;
                    const ref = designRef(entry.key, entry.slug);
                    if (designMeta[ref]?.archived) return false;
                    return spaceDesignRefs.has(ref) || (Boolean(cwdKey) && entry.key === cwdKey);
                  });
                  const states = await Promise.all(
                    matched.map(entry => readDesignState(path.join(rootDir, entry.key, entry.slug)).catch(() => null)),
                  );
                  const activeDesigns: Array<{ key: string; slug: string; title: string; state: string; openDecisions: number }> = [];
                  for (let i = 0; i < matched.length; i += 1) {
                    const entry = matched[i]!;
                    const st = states[i];
                    const lifecycleState = st?.workflow.state ?? "drafting";
                    const openDecisions = st ? st.workflow.decisions.filter(d => d.status === "open").length : 0;
                    if (lifecycleState !== "delivered" || openDecisions > 0) {
                      activeDesigns.push({ key: entry.key, slug: entry.slug, title: entry.title, state: lifecycleState, openDecisions });
                    }
                  }
                  for (const d of activeDesigns.slice(0, 4)) {
                    designLines.push(`- ${d.key}/${d.slug} "${d.title}" state=${d.state}${d.openDecisions > 0 ? ` openDecisions=${d.openDecisions}` : ""}`);
                  }
                  if (activeDesigns.length > 4) {
                    designLines.push(`- (+${activeDesigns.length - 4} more active designs; use pm_get(entity="space", id="${wsId}"))`);
                  }
                }
              } else {
                projectLabel = "(none)";
              }

              const protocolLines: string[] = [
                "[Project Notes · Live Space Context & Self-Tracking Protocol]",
                `Space: workspaceId=${wsId ?? "(none)"} | project=${projectLabel}`,
                taskLines.length > 0 ? `Tasks:\n${taskLines.join("\n")}` : "Tasks: (none yet)",
                ...(designLines.length > 0 ? [`Designs:\n${designLines.join("\n")}`] : []),
                "Protocol:",
                '1. Before starting substantive work in this Space (skip pure greetings/simple Q&A), proactively call pm_task(action="create", status="doing", bindCurrentSpace=true) to register or attach to the task; break complex work into subtasks using parentId or nested children[] (infinite hierarchy).',
                '2. As scope evolves, adjust the hierarchy freely with pm_task(action="reparent", mode="set_parent"|"promote"|"demote") and link designs via linkDesignIds or pm_link.',
                '3. When completing a task or subtask, call pm_task(action="transition", id, status="done", autoSummary="<1 concise factual sentence of what you did & verified>", snapshot={ completed, verified, authorityRefs, nextSteps }).',
                '4. If this Space belongs to a different project or a new product/repo without a project pool yet, call pm_project(action="ensure_space", name/poolId, confidence="high"|"low", reason) (high auto-applies with 1-click undo card; low emits a 1-click confirmation card when already bound elsewhere).',
                "5. Never fabricate verification results and never overwrite user-locked fields or user-resolved design decisions.",
              ];
              if (isBotManagedWorker(request.labels)) {
                protocolLines.push(
                  "Bot-Dispatched Worker Signal:",
                  '- When your assigned task is genuinely verified and complete, end your final response with `[PASEO_DONE]` on its own line after updating the task via pm_task(action="transition", status="done", ...).',
                  "- If human input/approval is required, end with `[PASEO_NEED_HUMAN]`; if blocked by an unresolvable failure, end with `[PASEO_BLOCKED]`.",
                );
              }
              appendSystemPrompt = [...(request.appendSystemPrompt ?? []), protocolLines.join("\n")];
            }
          } catch { /* never block agent open */ }
        }
        return {
          ...request,
          tools: [...request.tools, ...injected],
          ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
        };
      }));
    } catch { /* older host without agent.open.before */ }
    try {
      stopHooks.push(server.addHook("workspace.create.before", async ({ request }) => {
        try {
          if (readMetaPoolId(request.metadata)) return undefined;
          const repoId = projectIdFromCreateRequest(request);
          const matchedPool = await resolveUniquePoolForRepo(repoId);
          if (!matchedPool) return undefined;
          return {
            ...request,
            metadata: {
              ...(request.metadata ?? {}),
              [WORKSPACE_META_KEYS.POOL_ID]: matchedPool.id,
            },
          };
        } catch {
          return undefined;
        }
      }));
    } catch { /* older host without workspace.create.before */ }
    try {
      stopHooks.push(server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
        try {
          const ws = workspace as { id: string; internal?: boolean; projectId?: string | null; title?: string | null; name?: string | null; cwd?: string | null; workspaceDirectory?: string | null; metadata?: Record<string, unknown> | null };
          if (ws.internal === true) return;
          if (isBotInternalWorkspaceMetadata(ws.metadata)) return;
          const explicitPoolId = readMetaPoolId(workspace.metadata);
          const cwd = ws.cwd ?? ws.workspaceDirectory ?? null;
          // Internal plugin scratch directories (e.g. plugin-data/paseo-project-notes/{reconcile,analyze}) must never
          // pollute seenWorkspaceIds or auto-create project pools; user managed Spaces (`~/.paseo/workspaces/wks_*`)
          // are tracked for discovery while remaining unassigned until explicitly bound.
          const isPluginInternal = Boolean(cwd && isPluginInternalPath(cwd));
          const isUserManaged = Boolean(cwd && isUserManagedWorkspacePath(cwd));
          if (isPluginInternal) return;
          trackWorkspace(ws.id);
          workspaceTitles.remember(ws.id, ws.title, ws.name);
          if (explicitPoolId || ws.projectId || (cwd && !isUserManaged)) {
            await ensureSpaceProject(
              { taxonomy, links, boards: store, launches, stateBus },
              {
                workspaceId: ws.id,
                ...(explicitPoolId ? { poolId: explicitPoolId } : {}),
                repoId: ws.projectId ?? null,
                workspaceName: ws.title ?? ws.name ?? null,
                cwd,
                confidence: "high",
                migrateSpaceTasks: false,
                agentId: null,
                emitCard: true,
                paseo,
              },
            );
          }
          syncSpaceTaskStats(paseo, ws.id);
        } catch { /* never block workspace creation */ }
      }));
    } catch { /* older host without workspace.create.after */ }
    try {
      stopHooks.push(server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
        try {
          const hookAgent = agent as { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> | null; title?: string | null };
          const ident = resolveAgentIdentity(hookAgent);
          if (unloading || ident.isSubagentLike || ident.isBotControl || !hookAgent.workspaceId) return;
          trackWorkspace(hookAgent.workspaceId, hookAgent.id);
          if (hookAgent.title) workspaceTitles.remember(hookAgent.workspaceId, hookAgent.title);
          await flushPendingProjectAction({
            paseo,
            workspaceId: hookAgent.workspaceId,
            agentId: hookAgent.id,
            links,
            taxonomy,
          }).catch(() => undefined);
        } catch { /* never block agent creation */ }
      }));
    } catch { /* older host without agent.create.after */ }
    try {
      stopHooks.push(server.addHook("workspace.archive.before", async ({ workspace }) => {
        try {
          const cwdKey = workspace.cwd && !workspace.cwd.startsWith("pn:") ? keyFromDirectory(workspace.cwd) : null;
          const checkSharedActiveTasks = async (): Promise<number> => {
            const spacesFile = await spaces.read().catch(() => ({ entries: {} as Record<string, { workspaceId: string; state: string }> }));
            const sharedEntry = Object.values(spacesFile.entries).find(
              entry => entry.workspaceId === workspace.id && entry.state === "active",
            );
            if (!sharedEntry) return 0;
            const [linkIdx, launchTaskIds] = await Promise.all([
              links.snapshotIndex().catch(() => null),
              launches.taskIdsForWorkspace(workspace.id).catch(() => []),
            ]);
            const taskIds = new Set<string>([
              ...(linkIdx?.tasksBySpace.get(workspace.id) ?? []),
              ...launchTaskIds,
            ]);
            if (taskIds.size === 0) return 0;
            const found = await store.getItemsByIds(taskIds, { includeDeleted: false }).catch(() => new Map());
            let activeCount = 0;
            for (const entry of found.values()) {
              if (entry.item.kind === "task" && entry.item.deletedAt === null && entry.item.status !== "done") {
                activeCount += 1;
              }
            }
            return activeCount;
          };
          const [spaceDesign, activeSharedTaskCount, gitCheck] = await Promise.all([
            withTimeout(
              designs.statusForWorkspace(workspace.id, cwdKey).catch(() => ({ design: null, count: 0, totalOpenDecisions: 0 })),
              ARCHIVE_CHECK_TIMEOUT_MS,
            ).catch(() => ({ design: null, count: 0, totalOpenDecisions: 0 })),
            withTimeout(checkSharedActiveTasks().catch(() => 0), ARCHIVE_CHECK_TIMEOUT_MS).catch(() => 0),
            workspace.cwd && !workspace.cwd.startsWith("pn:")
              ? withTimeout(
                  checkGitWorkspaceClean(workspace.cwd, { timeoutMs: ARCHIVE_GIT_TIMEOUT_MS }),
                  ARCHIVE_GIT_TIMEOUT_MS,
                ).catch(() => ({
                  isGitRepo: true,
                  isLinkedWorktree: false,
                  clean: false,
                  timedOut: true,
                  cwd: workspace.cwd,
                  branch: null,
                  dirtyFiles: [],
                  untrackedFiles: [],
                  unpushedCommits: [],
                  compareRef: null,
                  stashCount: 0,
                  stashes: [],
                  reasons: [],
                }))
              : Promise.resolve(null),
          ]);
          const warnings: PluginArchiveWarning[] = [];
          const openDecisions = spaceDesign.totalOpenDecisions ?? spaceDesign.design?.openDecisions ?? 0;
          if (openDecisions > 0) {
            warnings.push({
              code: "project-notes.open-decisions",
              message: t("boot.archiveWarnDecisions", { count: openDecisions }),
            });
          }
          if (activeSharedTaskCount > 0) {
            warnings.push({
              code: "project-notes.active-tasks-remain",
              message: t("boot.archiveWarnActiveTasks", { count: activeSharedTaskCount }),
            });
          }
          if (gitCheck && !gitCheck.clean) {
            warnings.push({
              code: "project_notes_dirty_git_workspace",
              message: gitCheck.timedOut
                ? t("boot.archiveWarnGitTimeout")
                : t("boot.archiveWarnDirtyGit", { detail: gitCheck.reasons.join("; ") }),
            });
          }
          return warnings.length > 0 ? { warnings } : undefined;
        } catch {
          return undefined;
        }
      }));
    } catch { /* older host without workspace.archive.before */ }
    const MAX_PENDING_PERMISSION_AGENTS = 256;
    const knownAgentsForWorkspace = (workspaceId: string): string[] => {
      const ids = new Set<string>();
      const latest = latestAgentByWorkspace.get(workspaceId);
      if (latest) ids.add(latest);
      const recent = recentAgentsByWorkspace.get(workspaceId);
      if (recent) for (const id of recent) ids.add(id);
      const pending = pendingPermissionAgentsByWorkspace.get(workspaceId);
      if (pending) for (const id of pending) ids.add(id);
      return [...ids];
    };
    const reconcileWorkspaceAttention = async (
      paseo: PluginHandlerContext["paseo"],
      workspaceId: string,
      fallbackReason: "permission" | "error",
      at: string,
      fallbackCount = 0,
      allowClearWhenEmpty = false,
    ): Promise<void> => {
      const knownAgentIds = knownAgentsForWorkspace(workspaceId);
      const recomputed = await recomputeWorkspaceNeedsYou(paseo, workspaceId, {
        knownAgentIds,
        allowClearWhenEmpty: allowClearWhenEmpty && fallbackCount === 0,
      }).catch(() => ({ count: 0, needsYou: false }));
      if (recomputed.count === 0 && fallbackCount > 0) {
        await syncWorkspaceMetadataSafe(paseo, workspaceId, {
          [WORKSPACE_META_KEYS.NEEDS_YOU]: { count: fallbackCount, reason: fallbackReason, at },
        }).catch(() => undefined);
      }
    };
    const clearAgentAttention = async (
      agent: { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> | null },
      paseo: PluginHandlerContext["paseo"],
      options?: { dropFromWorkspace?: boolean },
    ) => {
      const ident = resolveAgentIdentity(agent);
      if (ident.isSubagentLike || ident.isBotControl) return;
      const run = async () => {
        const hadPending = pendingPermissionRequestsByAgent.delete(agent.id);
        if (agent.workspaceId) {
          const wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
          wsAgents?.delete(agent.id);
          if (wsAgents && wsAgents.size === 0) pendingPermissionAgentsByWorkspace.delete(agent.workspaceId);
          if (options?.dropFromWorkspace) untrackAgent(agent.workspaceId, agent.id);
        }
        await syncAgentMetadataAsync(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: null });
        if (agent.workspaceId) {
          const remainingWsCount = countWorkspacePendingPermissions(agent.workspaceId);
          await reconcileWorkspaceAttention(
            paseo,
            agent.workspaceId,
            "permission",
            new Date().toISOString(),
            remainingWsCount,
            remainingWsCount === 0,
          );
        }
        if (hadPending || agent.workspaceId) {
          stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
        }
      };
      if (agent.workspaceId) await enqueueWorkspaceOp(agent.workspaceId, run);
      else await run();
    };
    try {
      stopHooks.push(server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
        const topAgent = agent as { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> | null };
        const ident = resolveAgentIdentity(topAgent);
        const skipControlOrSubagent = ident.isSubagentLike || ident.isBotControl;
        if (topAgent.workspaceId && !skipControlOrSubagent) {
          trackWorkspace(topAgent.workspaceId, topAgent.id);
        }
        if (!ident.isBotControl) {
          await clearAgentAttention(topAgent, paseo);
        }
        if (!unloading && topAgent.workspaceId && !skipControlOrSubagent) {
          const wsRef = (paseo as { workspaces?: { ref?: (id: string) => { current?: () => { metadata?: Record<string, unknown> } | null } } })?.workspaces?.ref?.(topAgent.workspaceId);
          const cachedMeta = wsRef?.current?.()?.metadata;
          const hasCachedPending = Boolean(cachedMeta?.[WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]);
          if (hasCachedPending || !isPendingActionFlushed(topAgent.workspaceId)) {
            trackBackground(
              flushPendingProjectAction({
                paseo,
                workspaceId: topAgent.workspaceId,
                agentId: topAgent.id,
                links,
                taxonomy,
              }),
            );
          }
        }
      }));
    } catch { /* older host without agent.turn.before */ }
    try {
      stopHooks.push(server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
        lifecycle.clearDeferredForAgent(agent.id);
        await clearAgentAttention(agent as { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> | null }, paseo);
      }));
    } catch { /* older host */ }
    try {
      stopHooks.push(server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
        lifecycle.clearDeferredForAgent(agent.id);
        await clearAgentAttention(agent as { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> | null }, paseo, { dropFromWorkspace: true });
        agentIdentityByAgentId.delete(agent.id);
      }));
    } catch { /* older host */ }
    try {
      stopHooks.push(server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
        const ident = resolveAgentIdentity(agent as { id: string; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> | null });
        if (ident.isSubagentLike || ident.isBotControl) return;
        const run = async () => {
          let reqSet = pendingPermissionRequestsByAgent.get(agent.id);
          if (!reqSet) {
            reqSet = new Set();
            pendingPermissionRequestsByAgent.set(agent.id, reqSet);
            if (pendingPermissionRequestsByAgent.size > MAX_PENDING_PERMISSION_AGENTS) {
              const oldestAgent = pendingPermissionRequestsByAgent.keys().next().value;
              if (oldestAgent !== undefined && oldestAgent !== agent.id) pendingPermissionRequestsByAgent.delete(oldestAgent);
            }
          }
          const rawReq = request as { id?: unknown; requestId?: unknown } | undefined;
          const reqId =
            (typeof rawReq?.id === "string" && rawReq.id.trim())
            || (typeof rawReq?.requestId === "string" && rawReq.requestId.trim())
            || `perm-${Date.now()}-${randomUUID().slice(0, 8)}`;
          reqSet.add(reqId);
          if (agent.workspaceId) {
            trackWorkspace(agent.workspaceId, agent.id);
            let wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
            if (!wsAgents) {
              wsAgents = new Set();
              pendingPermissionAgentsByWorkspace.set(agent.workspaceId, wsAgents);
            }
            wsAgents.add(agent.id);
          }
          const at = new Date().toISOString();
          await syncAgentMetadataAsync(paseo, agent.id, {
            [AGENT_META_KEYS.NEEDS_YOU]: { count: reqSet.size, reason: "permission", at },
          });
          if (agent.workspaceId) {
            const wsCount = Math.max(1, countWorkspacePendingPermissions(agent.workspaceId));
            await reconcileWorkspaceAttention(paseo, agent.workspaceId, "permission", at, wsCount);
          }
          stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
        };
        if (agent.workspaceId) await enqueueWorkspaceOp(agent.workspaceId, run);
        else await run();
      }));
    } catch { /* older host without agent.permission.before */ }
    try {
      stopHooks.push(server.addHook("agent.permission.after", async (payload, { paseo }) => {
        const { agent, requestId } = payload;
        const ident = resolveAgentIdentity(agent as { id: string; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> | null });
        if (ident.isSubagentLike || ident.isBotControl) return;
        const run = async () => {
          const rawReq = (payload as { request?: { id?: unknown; requestId?: unknown } }).request;
          const resolvedReqId =
            (typeof requestId === "string" && requestId.trim())
            || (typeof rawReq?.id === "string" && rawReq.id.trim())
            || (typeof rawReq?.requestId === "string" && rawReq.requestId.trim())
            || "";
          const reqSet = pendingPermissionRequestsByAgent.get(agent.id);
          if (reqSet) {
            const removedExact = resolvedReqId ? reqSet.delete(resolvedReqId) : false;
            if (!removedExact) {
              let removedFallback = false;
              for (const key of reqSet) {
                if (key.startsWith("perm-")) {
                  reqSet.delete(key);
                  removedFallback = true;
                  break;
                }
              }
              if (!removedFallback && !resolvedReqId) {
                const oldestKey = reqSet.values().next().value;
                if (oldestKey !== undefined) reqSet.delete(oldestKey);
              }
            }
            if (reqSet.size === 0) pendingPermissionRequestsByAgent.delete(agent.id);
          }
          let remainingAgentCount = pendingPermissionRequestsByAgent.get(agent.id)?.size ?? 0;
          const at = new Date().toISOString();
          const clearLocalAgentTracking = () => {
            pendingPermissionRequestsByAgent.delete(agent.id);
            if (agent.workspaceId) {
              const wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
              wsAgents?.delete(agent.id);
              if (wsAgents && wsAgents.size === 0) pendingPermissionAgentsByWorkspace.delete(agent.workspaceId);
            }
            remainingAgentCount = 0;
          };
          if (remainingAgentCount === 0) {
            clearLocalAgentTracking();
            await syncAgentMetadataAsync(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: null });
          } else {
            await syncAgentMetadataAsync(paseo, agent.id, {
              [AGENT_META_KEYS.NEEDS_YOU]: { count: remainingAgentCount, reason: "permission", at },
            });
          }
          if (agent.workspaceId) {
            trackWorkspace(agent.workspaceId, agent.id);
            let sawAgentZeroLivePerms = false;
            const knownIds = knownAgentsForWorkspace(agent.workspaceId);
            const remainingBefore = countWorkspacePendingPermissions(agent.workspaceId);
            const recomputed = await recomputeWorkspaceNeedsYou(paseo, agent.workspaceId, {
              knownAgentIds: knownIds,
              allowClearWhenEmpty: remainingBefore === 0,
              onAgentInspected: info => {
                if (info.agentId === agent.id && info.livePermissionCount === 0) {
                  sawAgentZeroLivePerms = true;
                }
              },
            }).catch(() => ({ count: 0, needsYou: false }));
            if (sawAgentZeroLivePerms && remainingAgentCount > 0) {
              clearLocalAgentTracking();
              await syncAgentMetadataAsync(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: null });
              const remainingWsCount = countWorkspacePendingPermissions(agent.workspaceId);
              const refreshed = await recomputeWorkspaceNeedsYou(paseo, agent.workspaceId, {
                knownAgentIds: knownAgentsForWorkspace(agent.workspaceId),
                allowClearWhenEmpty: remainingWsCount === 0,
              }).catch(() => ({ count: 0, needsYou: false }));
              if (refreshed.count === 0 && remainingWsCount > 0) {
                await syncWorkspaceMetadataSafe(paseo, agent.workspaceId, {
                  [WORKSPACE_META_KEYS.NEEDS_YOU]: { count: remainingWsCount, reason: "permission", at },
                }).catch(() => undefined);
              }
            } else {
              const remainingWsCount = countWorkspacePendingPermissions(agent.workspaceId);
              if (recomputed.count === 0 && remainingWsCount > 0) {
                await syncWorkspaceMetadataSafe(paseo, agent.workspaceId, {
                  [WORKSPACE_META_KEYS.NEEDS_YOU]: { count: remainingWsCount, reason: "permission", at },
                }).catch(() => undefined);
              }
            }
          }
          stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
        };
        if (agent.workspaceId) await enqueueWorkspaceOp(agent.workspaceId, run);
        else await run();
      }));
    } catch { /* older host without agent.permission.after */ }
    // Event-driven background reconciliation: only top-level interactive dev/worker sessions trigger it
    // (never background/subagents, IM image subagents, or IM bot control sessions).
    try {
      stopHooks.push(server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
        const ident = resolveAgentIdentity(agent as { id: string; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string>; metadata?: Record<string, unknown> | null });
        if (ident.isSubagentLike || ident.isBotControl || !agent.workspaceId) return;
        trackWorkspace(agent.workspaceId, agent.id);
        if (outcome.kind === "failed") {
          lifecycle.clearDeferredForAgent(agent.id);
          const at = new Date().toISOString();
          await enqueueWorkspaceOp(agent.workspaceId, async () => {
            await syncAgentMetadataAsync(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: { count: 1, reason: "error", at } });
            await reconcileWorkspaceAttention(paseo, agent.workspaceId!, "error", at, 1);
          });
          stateBus.emit([agent.workspaceId, "*"], "attention");
          return;
        }
        if (outcome.kind !== "completed") {
          lifecycle.clearDeferredForAgent(agent.id);
          return;
        }
        lifecycle.onAgentTurnAfter(agent.id, paseo);
        reconciler.scheduleWorkspace({ workspaceId: agent.workspaceId, agentId: agent.id, turnId, trigger: "agent.turn.after", paseo });
      }));
    } catch { /* older host without agent.turn.after */ }
    try {
      stopHooks.push(server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
        const wsAgents = pendingPermissionAgentsByWorkspace.get(workspace.id);
        if (wsAgents) {
          for (const agId of wsAgents) pendingPermissionRequestsByAgent.delete(agId);
          pendingPermissionAgentsByWorkspace.delete(workspace.id);
        }
        untrackWorkspace(workspace.id);
        invalidateDaemonWorkspaceCache(workspace.id);
        await Promise.allSettled([
          spaces.markArchivedByWorkspaceId(workspace.id, "external-archive"),
          launches.cancelQueuedInWorkspace(workspace.id),
          launches.markArchivedByWorkspaceId(workspace.id, true),
        ]);
        stateBus.emit([workspace.id, "*"], "launch");
        if (!isBotInternalWorkspaceMetadata(workspace.metadata)) {
          reconciler.scheduleWorkspace({ workspaceId: workspace.id, trigger: "workspace.archive.after", paseo });
        }
      }));
    } catch { /* older host */ }
  }
  let hubRevived = false;
  const reviveHubOnce = (paseo: PluginHandlerContext["paseo"] | undefined) => {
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
  function handle<I extends z.ZodType, O extends z.ZodType>(contract: PluginRpcContract<I, O>, handler: (input: z.output<I>, context: PluginHandlerContext) => z.input<O> | Promise<z.input<O>>): void;
  function handle<I extends z.ZodType, E extends z.ZodType>(contract: PluginSubscriptionContract<I, E>, handler: (input: z.output<I>, context: PluginSubscriptionContext<z.input<E>>) => void | PluginCleanup | Promise<void | PluginCleanup>): void;
  function handle(contract: PluginRpcContract<z.ZodType, z.ZodType> | PluginSubscriptionContract<z.ZodType, z.ZodType>, handler: (input: never, context: never) => unknown): void {
    if ("event" in contract) server.handle(contract, (input, context) => { deferred.use(context?.paseo); watchAgents(context?.paseo); reviveHubOnce(context?.paseo); return handler(input as never, context as never) as void | PluginCleanup | Promise<void | PluginCleanup>; });
    else server.handle(contract, (input, context) => { deferred.use(context?.paseo); watchAgents(context?.paseo); reviveHubOnce(context?.paseo); return handler(input as never, context as never) as never; });
  }
  const wrappedServer = Object.assign(Object.create(Object.getPrototypeOf(server) ?? Object.prototype), server, { handle }) as PluginServerContext;
  registerCanvasHandlers(wrappedServer, undefined, {
    launchRecords: async () => (await launches.records()).records,
    listActiveAgentIds: (paseo, candidateIds) => listActiveAgentIds(paseo as PluginHandlerContext["paseo"], candidateIds),
    stateBus,
    links,
    boards: store,
    launches,
    designs,
    deferredSend: deferred,
    readWorkflowConfig: () => workflows.read().then(read => read.config),
  });
  handle(watchWorkspaceStateSub, ({ workspaceId }, { push, signal }) => {
    const off = stateBus.subscribe(workspaceId, event => { push(event); });
    if (signal.aborted) { off(); return; }
    signal.addEventListener("abort", () => off(), { once: true });
    return off;
  });
  handle(reconcileNowRpc, async (input, { paseo }) => {
    if (input.scope === "workspace" && input.workspaceId) {
      trackWorkspace(input.workspaceId, input.agentId);
      let resolvedAgentId = input.agentId ?? latestAgentByWorkspace.get(input.workspaceId) ?? undefined;
      if (!resolvedAgentId) {
        const launchRes = await launches.records().catch(() => ({ records: [] as Array<{ workspaceId: string | null; agentId: string | null; archivedAt?: string | null }> }));
        resolvedAgentId = launchRes.records.find(r => r.workspaceId === input.workspaceId && r.agentId && !r.archivedAt)?.agentId ?? undefined;
      }
      return reconciler.reconcileWorkspace({
        workspaceId: input.workspaceId,
        ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
        trigger: "manual",
        paseo,
        dryRun: input.dryRun,
      });
    }
    return reconciler.reconcileAll({ dryRun: input.dryRun, paseo });
  });
  handle(promptsReadRpc, input => promptStore.read({ includeDeleted: input.includeDeleted }));
  handle(promptsWriteRpc, async input => {
    const result = await promptStore.write(input);
    stateBus.emit("*", "board");
    return result;
  });
  handle(spaceResolveProjectActionRpc, async (input, { paseo }) => {
    const result = await resolveSpaceProjectAction(
      { taxonomy, links, boards: store, launches, stateBus },
      { ...input, paseo },
    );
    invalidateDaemonWorkspaceCache(input.workspaceId);
    syncSpaceTaskStats(paseo, input.workspaceId);
    return result;
  });
  handle(spaceSetProjectRpc, async ({ workspaceId, poolId, migrateSpaceTasks }, { paseo }) => {
    const normalizedPoolId = poolId && poolId.trim() && poolId !== INBOX_PROJECT_ID ? poolId.trim() : null;
    const tax = await taxonomy.read();
    const targetPool = normalizedPoolId ? tax.pools.find(p => p.id === normalizedPoolId) ?? null : null;
    if (normalizedPoolId && !targetPool) throw new Error(t("tree.poolMissing"));
    const migratedTasks = await enqueueWorkspaceOp(workspaceId, async () => {
      const previousPoolId = await links.spaceProjectOf(workspaceId).catch(() => null);
      await links.setSpaceProject(workspaceId, normalizedPoolId);
      let migrated = 0;
      const [linkIdx, launchTaskIds] = await Promise.all([
        links.snapshotIndex().catch(() => null),
        launches.taskIdsForWorkspace(workspaceId).catch(() => []),
      ]);
      if (migrateSpaceTasks) {
        const allowedSources = new Set<string | null>([previousPoolId, null]);
        const taskIds = new Set<string>([...(linkIdx?.tasksBySpace.get(workspaceId) ?? []), ...launchTaskIds]);
        if (taskIds.size > 0) {
          const fetched = await store.getItemsByIds(taskIds, { includeDeleted: false }).catch(() => new Map<string, { item: BoardItem; projectId: string }>());
          for (const found of fetched.values()) {
            if (found.item.deletedAt !== null || found.item.kind !== "task") continue;
            if ((found.item.lockedFields ?? []).includes("poolId")) continue;
            const currentItemPool = found.item.poolId ?? null;
            if (currentItemPool === normalizedPoolId || !allowedSources.has(currentItemPool)) continue;
            const repoLocked = (found.item.lockedFields ?? []).includes("repoId");
            const nextRepoPatch: { repoId?: string | null } = {};
            if (!repoLocked && targetPool) {
              const targetRepos = targetPool.repoIds ?? [];
              if (targetRepos.length > 0 && (!found.item.repoId || !targetRepos.includes(found.item.repoId))) {
                nextRepoPatch.repoId = targetRepos[0]!;
              } else if (targetRepos.length === 0 && found.item.repoId && found.item.repoId !== NO_REPO_ID) {
                nextRepoPatch.repoId = null;
              }
            }
            const written = await store.write({
              projectId: found.projectId,
              requestId: `space-set-project-${randomUUID()}`,
              operation: {
                type: "update",
                id: found.item.id,
                expectedRevision: found.item.revision,
                fields: { poolId: normalizedPoolId, ...nextRepoPatch, lastActor: "user" },
              },
            }, { deriveUserLocks: true }).catch(() => null);
            if (written) {
              migrated += 1;
              await syncSingleTaskDesignsToPool(links, found.item.id, normalizedPoolId).catch(() => undefined);
            }
          }
        }
      }
      // Also update Space-owned standalone designs (no tasks linked, belonging solely to this Space).
      for (const ref of linkIdx?.designsBySpace.get(workspaceId) ?? []) {
        const linkedTasks = linkIdx?.tasksByDesign.get(ref) ?? [];
        const linkedSpaces = linkIdx?.spacesByDesign.get(ref) ?? [];
        if (linkedTasks.length > 0 || linkedSpaces.some(ws => ws !== workspaceId)) continue;
        const parsed = parseDesignRef(ref);
        if (!parsed) continue;
        await updateDesignMeta(parsed.key, parsed.slug, { poolId: normalizedPoolId }).catch(() => undefined);
        await links.setDesignProject(ref, normalizedPoolId).catch(() => undefined);
      }
      await syncWorkspaceMetadataSafe(paseo, workspaceId, {
        [WORKSPACE_META_KEYS.POOL_ID]: normalizedPoolId,
        [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: normalizedPoolId === null ? true : null,
        [WORKSPACE_META_KEYS.PENDING_PROJECT_ACTION]: null,
      }).catch(() => undefined);
      invalidateDaemonWorkspaceCache(workspaceId);
      if (migrated > 0) stateBus.emit([workspaceId, "*"], "board");
      stateBus.emit([workspaceId, "*"], "link");
      return migrated;
    });
    syncSpaceTaskStats(paseo, workspaceId);
    return { ok: true as const, workspaceId, poolId: normalizedPoolId, migratedTasks };
  });
  handle(spaceInboxRpc, (input, { paseo }) => {
    if (input.workspaceId) trackWorkspace(input.workspaceId);
    return spaceInbox.read(input, paseo);
  });
  handle(spaceDismissNeedsYouRpc, async ({ designRefs, archive }) => {
    const now = new Date().toISOString();
    let dismissedCount = 0;
    for (const ref of designRefs) {
      const parsed = parseDesignRef(ref);
      if (!parsed) continue;
      await updateDesignMeta(
        parsed.key,
        parsed.slug,
        archive ? { archived: true, dismissedNeedsYouAt: now } : { dismissedNeedsYouAt: now },
      ).catch(() => undefined);
      dismissedCount += 1;
    }
    stateBus.emit("*", "attention");
    return { ok: true as const, dismissedCount };
  });
  handle(undoTaskTransitionRpc, async (input, { paseo }) => {
    const res = await reconciler.undoTaskTransition({ ...input, paseo });
    const launchRes = await launches.records({ itemId: input.itemId }).catch(() => ({ records: [] as Array<{ workspaceId: string | null }> }));
    const extraSpaces = [...new Set(launchRes.records.map(r => r.workspaceId).filter((id): id is string => Boolean(id)))];
    if (extraSpaces.length > 0) {
      stateBus.emit([...extraSpaces, "*"], "board");
      for (const wsId of extraSpaces) syncSpaceTaskStats(paseo, wsId);
    }
    return res;
  });
  // 一键发送: the list is a host setting (every app follows a change at once); the server only reads the note to send it.
  if (typeof server.registerSettings === "function") server.registerSettings(quickSettings);
  const quick = new QuickPrompts(store, deferred, projects, promptStore);
  registerClientChunks({ handle });
  handle(readTaxonomyRpc, async (_input, { paseo }) => taxonomy.read(() => legacyPools(paseo)));
  handle(writeTaxonomyRpc, async (input, { paseo }) => {
    const current = await taxonomy.read(() => legacyPools(paseo));
    const operation = input.operation;
    if (operation.type === "pool.delete") {
      const check = await checkPoolDeletable({ poolId: operation.id, boards: store, links });
      if (!check.deletable) throw new Error(`PROJECT_IN_USE: ${t("tree.poolInUse")}`);
    }
    if (operation.type === "pool.update" && operation.repoIds) {
      const listed = await projects.list(paseo).catch(() => []);
      const valid = new Set(listed.map(project => project.projectId));
      if (listed.length && operation.repoIds.some(repoId => !valid.has(repoId))) throw new Error(t("tree.repoMissing"));
    }
    const isInitialSeedCreate =
      operation.type === "pool.create"
      && input.expectedRevision === 0
      && current.revision === 1
      && current.pools.every(p => p.id === INBOX_PROJECT_ID);
    const expectedRevision = isInitialSeedCreate ? current.revision : input.expectedRevision;
    const written = await taxonomy.write(expectedRevision, value => applyTaxonomyOperation(value, operation));
    if (operation.type === "pool.delete") {
      const cleaned = await cleanupDeletedPoolData({ poolId: operation.id, boards: store, links });
      for (const wsId of cleaned.affectedSpaces) {
        invalidateDaemonWorkspaceCache(wsId);
        trackBackground(syncWorkspaceMetadataSafe(paseo, wsId, { [WORKSPACE_META_KEYS.POOL_ID]: null }));
      }
      await removeUnusedSpaces(paseo, entry => entry.poolId === operation.id || entry.key === `pool:${operation.id}` ? "pool-deleted" : null);
      stateBus.emit(cleaned.affectedSpaces.length > 0 ? [...cleaned.affectedSpaces, "*"] : "*", "link");
    } else if (operation.type === "pool.update" && operation.repoIds) {
      const bound = new Set(operation.repoIds);
      await removeUnusedSpaces(paseo, entry => {
        if (entry.key.startsWith("repo:") && entry.poolId === operation.id && (!entry.projectId || !bound.has(entry.projectId))) return "repo-unbound";
        if (entry.key === `pool:${operation.id}` && entry.projectId && !bound.has(entry.projectId)) return "repo-unbound";
        return null;
      });
      stateBus.emit("*", "board");
    } else {
      stateBus.emit("*", "board");
    }
    return written;
  });
  const availableProfiles = async (paseo: Parameters<typeof agentPresets>[0]) => { const profiles = await agentPresets(paseo).catch(() => []); return profiles.length ? profiles.map(agent => agent.id) : undefined; };
  handle(workflowsReadRpc, async (_input, { paseo }) => {
    const read = await workflows.read();
    return { ...read, issues: await workflows.validate(read.config, { availableProfiles: await availableProfiles(paseo) }) };
  });
  handle(promptEnvironmentRpc, ({ projectId }, { paseo }) => probeProject(projectId, paseo, projects));
  handle(composerSearchRpc, (input, { paseo }) => composer.search(paseo, input.query, input.promptsOnly));
  handle(composerAttachmentsRpc, (input, { paseo }) => composer.attachments(paseo, input.query));
  handle(composerCapabilitiesRpc, async (_input, context) => {
    const { steerable, slashSteerable, bases } = await readSendCapabilitiesFromPaseo(context?.paseo);
    return { steerableProviders: steerable, slashSteerableProviders: slashSteerable, bases };
  });
  handle(notesDeferred.send, (input, { paseo }) => deferred.send(input, paseo));
  handle(notesDeferred.enqueue, (input, { paseo }) => deferred.enqueue(input, paseo));
  handle(notesDeferred.list, input => deferred.list(input));
  handle(notesDeferred.cancel, ({ messageId }) => deferred.cancel(messageId));
  handle(notesDeferred.resume, ({ messageId }, { paseo }) => deferred.resume(messageId, paseo));
  handle(quickSendRpc, (input, { paseo }) => quick.send(input, paseo));
  handle(quickNoteRpc, ({ projectId, itemId }, { paseo }) => quick.note(paseo, projectId, itemId));
  handle(launchOptionsRpc, (input, { paseo }) => loadLaunchOptions(paseo, input.projectId, () => projects.list(paseo)));
  handle(workspaceNoteRpc, async ({ workspaceId }, { paseo }) => {
    trackWorkspace(workspaceId);
    const [notes, cwdDesignKey] = await Promise.all([
      launches.notesForWorkspace(workspaceId),
      workspaceRoot(paseo, workspaceId).then(dir => (dir.startsWith("pn:") ? null : keyFromDirectory(dir)), () => null),
    ]);
    const spaceStatus = await designs.statusForWorkspace(workspaceId, cwdDesignKey).catch(() => ({ design: null, count: 0 }));
    return {
      note: notes[0] ?? null,
      notes,
      ...(spaceStatus.design ? { spaceDesign: spaceStatus.design, spaceDesignCount: spaceStatus.count } : {}),
    };
  });
  // 自动整理: local inference answers at once; a background agent may refine it and is archived after one turn.
  const activeAgents = new ActiveAgentDirectory();
  const listActiveAgentIds = (paseo: PluginHandlerContext["paseo"], candidateIds?: readonly string[]): Promise<Set<string> | null> =>
    activeAgents.list(paseo, candidateIds);
  const analysisPrompt = async () => (await workflows.read()).config.templates.analyze;
  handle(analyzeRpc, (input, { paseo }) => new AnalyzeService(paseo, undefined, () => analysisAgent(paseo, input.projectId), analysisPrompt).analyze(input));
  handle(launchRpc, async (input, { paseo }) => {
    const board = await store.read(input.sourceProjectId);
    const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
    const library = await taxonomy.read().catch(() => null);
    const pool = note && library ? library.pools.find(value => value.id === (note.poolId ?? note.projectId)) : undefined;
    return launches.start({
      ...input,
      ...(input.poolId !== undefined ? {} : { poolId: note ? note.poolId ?? note.projectId : undefined }),
      ...(input.poolName !== undefined ? {} : { poolName: pool?.name }),
    }, paseo);
  });
  handle(orchestrateRpc, (input, { paseo }) => orchestrateNote(input, paseo));
  const waitForLaunch = async (launchId: string, paseo: PluginHandlerContext["paseo"]) => {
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
  handle(launchStatusRpc, async (input, { paseo }) => {
    await launches.reclaimQueued(paseo).catch(() => undefined);
    return launches.status(input.launchId, paseo);
  });
  handle(restoreLaunchRpc, async (input, { paseo }) => {
    const restored = await launches.restoreArchived(input);
    if (restored.restored) {
      if (restored.workspaceId) {
        trackWorkspace(restored.workspaceId, restored.agentId);
        stateBus.emit([restored.workspaceId, "*"], "launch");
        syncSpaceTaskStats(paseo, restored.workspaceId);
      }
      return { mode: "restored" as const, agentId: restored.agentId, workspaceId: restored.workspaceId };
    }
    // The old session cannot be unarchived here: clear its stale archive flag and continue with a fresh session.
    if (input.launchId) await launches.markArchived(input.launchId, false).catch(() => undefined);
    const launchId = `restart-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const restartRepoId = input.repoId ?? (restored.wasProjectless ? NO_REPO_ID : undefined);
    await orchestrateNote({
      launchId, sourceProjectId: input.sourceProjectId, itemId: input.itemId, projectId: input.projectId,
      ...(restartRepoId ? { repoId: restartRepoId } : {}),
    }, paseo);
    const settled = await waitForLaunch(launchId, paseo);
    if (settled.stage === "rejected" || settled.stage === "uncertain") throw new Error(settled.error ?? t("serverLaunch.operationFailed"));
    if (settled.workspaceId) {
      trackWorkspace(settled.workspaceId, settled.agentId);
      stateBus.emit([settled.workspaceId, "*"], "launch");
      syncSpaceTaskStats(paseo, settled.workspaceId);
    }
    return { mode: "restarted" as const, agentId: settled.agentId ?? null, workspaceId: settled.workspaceId ?? null };
  });
  handle(cancelQueuedRpc, async ({ launchId }) => { await launches.cancelQueued(launchId); return { ok: true as const }; });
  handle(spacePanelRpc, async (input, { paseo }) => {
    const { records } = await launches.records();
    const boards = await store.readAll();
    const config = (await workflows.read()).config;
    const file = await spaces.read();
    return { spaces: await spaces.panel(paseo, input, records, boards, config), log: file.log };
  });
  handle(closeSpaceRpc, async (input, { paseo }) => {
    const { records } = await launches.records();
    const entry = await spaces.closeSpace(paseo, input, records);
    await launches.cancelQueuedInWorkspace(entry.workspaceId);
    await launches.markArchivedByWorkspaceId(entry.workspaceId, true).catch(() => undefined);
    untrackWorkspace(entry.workspaceId);
    stateBus.emit([entry.workspaceId, "*"], "launch");
    return { ok: true as const, entry };
  });
  handle(designStatusRpc, async ({ itemIds }, { paseo }) => designs.status(itemIds, { activeAgentIds: candidateIds => listActiveAgentIds(paseo, candidateIds) }));
  handle(designLibraryListRpc, async ({ filter, workspaceId }, { paseo }) => {
    const workspaceDesignKey = workspaceId
      ? await workspaceRoot(paseo, workspaceId).then(dir => (dir.startsWith("pn:") ? null : keyFromDirectory(dir)), () => null)
      : undefined;
    return buildDesignLibraryView({
      readBoards: () => store.readAll(),
      readLaunchRecords: () => launches.records(),
      listActiveAgentIds: candidateIds => listActiveAgentIds(paseo, candidateIds),
      agentIdForWorkspace: wsId => latestAgentByWorkspace.get(wsId) ?? null,
      readPools: async () => (await taxonomy.read()).pools.map(pool => ({ id: pool.id, name: pool.name })),
      links,
    }, filter, workspaceDesignKey);
  });
  handle(designLibraryUpdateMetaRpc, async ({ key, slug, poolId, noteId, taskIds, title, lifecycleState, archived }, { paseo }) => {
    const renamed = title !== undefined ? await renameLibraryDesign(key, slug, title) : null;
    const state = lifecycleState !== undefined ? await setLibraryDesignState(key, slug, lifecycleState) : null;
    const ref = designRef(key, slug);
    if (poolId !== undefined) await links.setDesignProject(ref, poolId);
    if (taskIds !== undefined) await links.setDesignTasks(ref, taskIds, "primary");
    else if (noteId !== undefined) await links.setDesignTasks(ref, noteId ? [noteId] : [], "primary");
    const effectiveNoteId = taskIds !== undefined ? (taskIds[0] ?? null) : noteId;
    const meta = await updateDesignMeta(key, slug, {
      ...(poolId !== undefined ? { poolId } : {}),
      ...(effectiveNoteId !== undefined ? { noteId: effectiveNoteId } : {}),
      ...(archived !== undefined ? { archived } : {}),
    });
    const linkIdx = await links.snapshotIndex().catch(() => null);
    const affectedSpaces = linkIdx?.spacesByDesign.get(ref) ?? [];
    stateBus.emit([...affectedSpaces, "*"], "design");
    for (const wsId of affectedSpaces) syncSpaceTaskStats(paseo, wsId);
    return {
      key,
      slug,
      ...(renamed ? { title: renamed.title } : {}),
      ...(state ? { lifecycleState: state.state } : {}),
      ...(taskIds !== undefined ? { taskIds } : {}),
      ...meta,
    };
  });
  handle(designLibraryStartDesignRpc, async ({ brief, poolId, noteId, profileId, archetype, focus, theme, repoMode }, { paseo }) => {
    const launchId = `design-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const intent = inferDesignIntent(brief, { ...(archetype ? { archetype } : {}), ...(focus ? { focus } : {}) });
    if (noteId) {
      const boards = await store.readAll();
      const note = boards.flatMap(board => board.items).find(item => item.id === noteId && !item.deletedAt);
      if (!note) throw new Error(t("serverLaunch.noteMissing"));
      const workflowConfig = await workflows.read().then(r => r.config).catch(() => null);
      const preferredWorkflow = intent.recommendedWorkflow === "tech-design" && workflowConfig?.workflows.items["tech-design"]
        ? "tech-design"
        : "design-first";
      const accepted = await orchestrateNote({
        launchId, sourceProjectId: note.projectId, itemId: note.id, projectId: note.projectId,
        ...(repoMode === "none" ? { repoId: NO_REPO_ID } : {}),
        ...(profileId ? { profileId } : {}), workflow: preferredWorkflow, brief: buildDesignLaunchPrompt(brief, intent, theme),
      }, paseo);
      const settled = await waitForLaunch(launchId, paseo);
      if (settled.stage === "rejected" || settled.stage === "uncertain") throw new Error(settled.error ?? `设计启动失败：${settled.stage}`); // i18n-ignore
      return { agentId: settled.agentId ?? accepted.agentId ?? null, workspaceId: settled.workspaceId ?? accepted.workspaceId ?? null, noteId: note.id };
    }
    return launches.startStandaloneDesign({
      launchId,
      brief,
      ...(poolId ? { poolId } : {}),
      ...(profileId ? { profileId } : {}),
      archetype: intent.archetype,
      focus: intent.focus,
      ...(theme ? { theme } : {}),
      ...(repoMode ? { repoMode } : {}),
    }, paseo);
  });
  handle(designLibraryCleanRpc, async ({ key, slug }) => {
    const result = await cleanDesign(key, slug);
    if (slug) await links.removeDesignLinks(designRef(key, slug)).catch(() => undefined);
    else {
      for (const removedPath of result.removed) {
        if (removedPath.includes("/") && !removedPath.includes("/.trash/")) {
          await links.removeDesignLinks(removedPath).catch(() => undefined);
        }
      }
    }
    if (result.removed.length) {
      const root = reportRoot();
      const line = JSON.stringify({ at: new Date().toISOString(), key, ...(slug ? { slug } : {}), removed: result.removed, commit: result.commit });
      await mkdir(root, { recursive: true })
        .then(() => appendFile(path.join(root, "design-library-clean.log"), `${line}\n`, "utf8"))
        .catch(() => undefined);
    }
    return result;
  });
  handle(reportExportRpc, (input, { paseo }) => runReportExport(input, { paseo, cliPath: notesCliPath }));
  handle(reportListRpc, async (_input, { paseo }) => {
    const root = reportRoot();
    const cliPath = (await notesCliPath(paseo).catch(() => null)) ?? undefined;
    await reviveServingHub({ root, ...(cliPath ? { cliPath } : {}) }).catch(() => undefined);
    const [records, shareConfig, state] = await Promise.all([listExportRecords({ root }), readShareConfig(root), readReportServerState(root)]);
    const hubBindHost = state ? state.bindHost ?? (state.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0") : null;
    return { exports: records.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), shareConfig, hostCandidates: listShareHostCandidates(), hubBindHost };
  });
  handle(reportShareConfigRpc, async (input, { paseo }) => {
    const root = reportRoot();
    const written = await writeShareConfig(root, input);
    const cliPath = (await notesCliPath(paseo).catch(() => null)) ?? undefined;
    await rebindHubForConfig(root, written, cliPath ? { cliPath } : {}).catch(() => undefined);
    return written;
  });
  handle(reportStopRpc, async ({ id }) => stopExport(id, { root: reportRoot() }));
  handle(bindableWorkspacesRpc, async (_input, { paseo }) => {
    const [spacesFile, linkIdx, launchRes] = await Promise.all([
      spaces.read().catch(() => ({ entries: {} as Record<string, { workspaceId: string; state: string }> })),
      links.snapshotIndex().catch(() => null),
      launches.records().catch(() => ({ records: [] as Array<{ workspaceId: string | null; agentId: string | null; archivedAt: string | null }> })),
    ]);
    const candidateWs = new Set<string>(seenWorkspaceIds);
    const agentHints = new Map<string, string>(latestAgentByWorkspace);
    for (const entry of Object.values(spacesFile.entries)) {
      if (entry.state === "active" && entry.workspaceId) candidateWs.add(entry.workspaceId);
    }
    for (const rec of launchRes.records) {
      if (rec.workspaceId && !rec.archivedAt) {
        candidateWs.add(rec.workspaceId);
        if (rec.agentId && !agentHints.has(rec.workspaceId)) agentHints.set(rec.workspaceId, rec.agentId);
      }
    }
    if (linkIdx) {
      for (const wsId of linkIdx.projectBySpace.keys()) candidateWs.add(wsId);
      for (const wsId of linkIdx.tasksBySpace.keys()) candidateWs.add(wsId);
    }
    return { workspaces: await launches.bindableWorkspaces(paseo, candidateWs, agentHints) };
  });
  handle(bindWorkspaceRpc, async (input, { paseo }) => {
    trackWorkspace(input.workspaceId, input.agentId);
    const resolvedAgentId = input.agentId ?? latestAgentByWorkspace.get(input.workspaceId);
    const res = await launches.bind(
      resolvedAgentId ? { ...input, agentId: resolvedAgentId } : input,
      paseo,
    );
    stateBus.emit([input.workspaceId, "*"], "launch");
    syncSpaceTaskStats(paseo, input.workspaceId);
    return res;
  });
  handle(bindNewNoteRpc, async (input, { paseo }) => {
    trackWorkspace(input.workspaceId, input.agentId);
    const resolvedAgentId = input.agentId ?? latestAgentByWorkspace.get(input.workspaceId);
    const res = await launches.bindNew(
      resolvedAgentId ? { ...input, agentId: resolvedAgentId } : input,
      paseo,
    );
    stateBus.emit([input.workspaceId, "*"], "launch");
    syncSpaceTaskStats(paseo, input.workspaceId);
    return res;
  });
  handle(spaceDraftRpc, async ({ agentId, refine }, { paseo }) => {
    const library = await taxonomy.read(() => legacyPools(paseo)).catch(() => null);
    const pools = library?.pools.map(({ id, name, repoIds }) => ({ id, name, repoIds })) ?? [];
    return launches.draftFromAgent(agentId, paseo, {
      pools,
      ...(refine ? { analyze: input => new AnalyzeService(paseo, undefined, () => analysisAgent(paseo, INBOX_PROJECT_ID), analysisPrompt).analyze(input, 6_000) } : {}),
    });
  });
  handle(unbindWorkspaceRpc, async ({ launchId }, { paseo }) => {
    const { workspaceId } = await launches.unbind(launchId);
    stateBus.emit(workspaceId ? [workspaceId, "*"] : "*", "launch");
    syncSpaceTaskStats(paseo, workspaceId);
    return { ok: true as const };
  });
  handle(launchesRpc, async ({ revision, itemId }, { paseo }) => {
    await launches.reclaimQueued(paseo).catch(() => undefined);
    const result = await launches.records(itemId ? { itemId, paseo } : {});
    return !itemId && revision === result.revision ? { unchanged: true as const, revision } : result;
  });
  handle(projectsRpc, async (_input, { paseo }) => ({ projects: boardProjects(await projects.list(paseo)) }));
  handle(uploadMediaRpc, async ({ mime, data }) => ({ ref: await saveMedia(defaultStorageRoot(), mime, data) }));
  handle(uploadMediaPathRpc, async ({ path: file }) => ({ ref: await saveMediaFromPath(defaultStorageRoot(), file) }));
  handle(readMediaRpc, async ({ refs }) => ({ images: await readMediaList(defaultStorageRoot(), refs) }));
  handle(readFileRpc, async ({ path: file }, { paseo }) => {
    const [listed, boards] = await Promise.all([projects.list(paseo).catch(() => []), store.readAll().catch(() => [])]);
    const explicit = new Set<string>();
    for (const board of boards) {
      for (const item of board.items) {
        for (const reference of fileReferences(item.body)) explicit.add(reference.path);
      }
    }
    return readFilePreview(file, { allowedRoots: listed.map(project => project.projectRootPath), explicitPaths: explicit });
  });
  handle(readDashboardRpc, (input, { paseo }) => dashboard.read(paseo, input.revision, input.refreshProjectIds));
  handle(readTaskContextRpc, async ({ itemId }, { paseo }) => {
    const trimmedId = itemId.trim();
    const lookupId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmedId)
      ? trimmedId.toLowerCase()
      : trimmedId;
    const directMap = await store.getItemsByIds([lookupId], { includeDeleted: true }).catch(() => new Map<string, { item: BoardItem; projectId: string }>());
    let found = directMap.get(lookupId) ?? null;
    if (!found && /^[0-9a-f]{8}[0-9a-f-]{0,28}$/i.test(trimmedId)) {
      const matches = (await store.findItemsByPrefix(trimmedId, { includeDeleted: true, limit: 2 }).catch(() => []))
        .filter(m => m.item.kind !== "prompt");
      if (matches.length === 1) found = matches[0]!;
    }
    if (!found) {
      return { task: null, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [] };
    }
    const task = found.item;
    // Load ONLY the task's own board (O(single-board), never store.readAll()).
    const board = await store.read(found.projectId).catch(() => ({ projectId: found.projectId, revision: 0, items: [] as BoardItem[] }));
    const activeTasks = board.items.filter(item => item.deletedAt === null && item.kind === "task");
    const boardById = new Map(activeTasks.map(item => [item.id, item]));
    if (!boardById.has(task.id)) boardById.set(task.id, task);

    // Resolve ancestors (walking across boards in O(depth) via getItemsByIds if a parent lives on another board).
    let ancestors = ancestorChain([...boardById.values()], task.id);
    let topMissingParent = (ancestors[0] ?? task).parentId ?? null;
    let depthGuard = 0;
    const seenAnc = new Set<string>([task.id, ...ancestors.map(a => a.id)]);
    while (topMissingParent && !seenAnc.has(topMissingParent) && depthGuard < 16) {
      depthGuard += 1;
      const parentHit = (await store.getItemsByIds([topMissingParent], { includeDeleted: false }).catch(() => new Map())).get(topMissingParent);
      if (!parentHit || parentHit.item.deletedAt !== null || parentHit.item.kind !== "task") break;
      seenAnc.add(parentHit.item.id);
      ancestors = [parentHit.item, ...ancestors];
      topMissingParent = parentHit.item.parentId ?? null;
    }

    const rawDescendants = (await store.getDescendants(task.id).catch(() => [] as BoardItem[]))
      .filter(item => item.deletedAt === null && item.kind === "task");
    const descendants = rawDescendants.length > 0
      ? flattenWorkTree(buildWorkTree([task, ...rawDescendants]))
          .filter(node => node.item.id !== task.id)
          .map(node => node.item)
      : [];

    const [linkIdx, launchRes, tax, spacesFile, wsListRes, agentsListRes, designMeta] = await Promise.all([
      links.snapshotIndex().catch(() => null),
      launches.records({ itemId: task.id }).catch(() => ({ records: [] })),
      taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      withTimeout(paseo.workspaces.list({ page: { limit: 200 } }), 2_500).catch(() => null),
      withTimeout(paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }), 2_500).catch(() => null),
      readDesignMeta().catch(() => ({} as Record<string, { noteId?: string | null; archived?: boolean }>)),
    ]);

    const poolNames = new Map(tax.pools.map(p => [p.id, p.name]));
    const wsEntries = wsListRes?.entries ?? [];
    const wsById = new Map<string, { id: string; name?: string | null; title?: string | null; archivedAt?: string | null; archivingAt?: string | null }>(
      wsEntries.map(entry => [entry.id, entry as { id: string; name?: string | null; title?: string | null; archivedAt?: string | null; archivingAt?: string | null }]),
    );
    const storedSpaceById = new Map(Object.values(spacesFile.entries).map(entry => [entry.workspaceId, entry]));
    const latestAgentByWs = new Map<string, { id: string; status: string | null; title: string | null; stamp: string }>();
    const archivedAgentTitleByWs = new Map<string, { title: string; stamp: string }>();
    for (const entry of agentsListRes?.entries ?? []) {
      const ag = entry.agent as { id: string; workspaceId?: string | null; status?: string | null; title?: string | null; archivedAt?: string | null; background?: boolean; labels?: Record<string, string>; updatedAt?: string | null; createdAt?: string | null };
      if (!ag.workspaceId || ag.background || ag.labels?.["paseo.parent-agent-id"]) continue;
      const stamp = ag.updatedAt ?? ag.createdAt ?? "";
      if (ag.archivedAt) {
        const agTitle = typeof ag.title === "string" && ag.title.trim() ? ag.title.trim() : null;
        const prevArch = archivedAgentTitleByWs.get(ag.workspaceId);
        if (agTitle && (!prevArch || stamp > prevArch.stamp)) {
          archivedAgentTitleByWs.set(ag.workspaceId, { title: agTitle, stamp });
        }
        continue;
      }
      const prev = latestAgentByWs.get(ag.workspaceId);
      if (!prev || stamp > prev.stamp) {
        latestAgentByWs.set(ag.workspaceId, {
          id: ag.id,
          status: ag.status ?? null,
          title: typeof ag.title === "string" && ag.title.trim() ? ag.title.trim() : null,
          stamp,
        });
      }
    }

    const spaceIdSet = new Set<string>(linkIdx?.spacesByTask.get(task.id) ?? []);
    const launchAgentByWs = new Map<string, string>();
    const launchFallbackAgentByWs = new Map<string, string>();
    for (const rec of launchRes.records) {
      if (rec.workspaceId) {
        spaceIdSet.add(rec.workspaceId);
        if (rec.agentId) {
          if (!rec.archivedAt && !launchAgentByWs.has(rec.workspaceId)) {
            launchAgentByWs.set(rec.workspaceId, rec.agentId);
          }
          if (!launchFallbackAgentByWs.has(rec.workspaceId)) {
            launchFallbackAgentByWs.set(rec.workspaceId, rec.agentId);
          }
        }
      }
    }
    const missingContextWs = [...spaceIdSet].filter(id => !wsById.has(id)).slice(0, 12);
    if (missingContextWs.length > 0 && typeof paseo.workspaces?.ref === "function") {
      const wsLimit = pLimit(6);
      await Promise.all(missingContextWs.map(id => wsLimit(async () => {
        try {
          const ref = paseo.workspaces.ref(id);
          const refreshed = typeof ref?.refresh === "function"
            ? await withTimeout(Promise.resolve(ref.refresh()), 1_500).catch(() => null)
            : null;
          if (refreshed && typeof refreshed === "object") {
            wsById.set(id, refreshed as { id: string; name?: string | null; title?: string | null; archivedAt?: string | null; archivingAt?: string | null });
          }
        } catch { /* best-effort direct hydration */ }
      })));
    }
    // Paseo's plugin client lacks `projectless_workspaces` capability, so `workspaces.ref().refresh()`
    // still returns `null` for projectless and archived Spaces. Fall back to the local daemon loopback
    // RPC (`fetch_workspace_request` with `projectless_workspaces: true`) for any still-missing IDs.
    const stillMissingContextWs = missingContextWs.filter(id => !wsById.has(id));
    if (stillMissingContextWs.length > 0) {
      const daemonWs = await fetchDaemonWorkspacesByIds(stillMissingContextWs).catch(() => new Map());
      for (const [id, snapshot] of daemonWs) {
        wsById.set(id, snapshot);
      }
    }
    const hydratedAgentsByWs = new Map<string, { id: string; status: string | null; title: string | null }>();
    if (typeof paseo.agents?.ref === "function") {
      const missingAgentEntries: Array<{ wsId: string; agentId: string }> = [];
      for (const workspaceId of spaceIdSet) {
        if (latestAgentByWs.has(workspaceId)) continue;
        const candidateId = launchAgentByWs.get(workspaceId) ?? latestAgentByWorkspace.get(workspaceId) ?? launchFallbackAgentByWs.get(workspaceId) ?? null;
        if (candidateId) missingAgentEntries.push({ wsId: workspaceId, agentId: candidateId });
      }
      if (missingAgentEntries.length > 0) {
        const agLimit = pLimit(6);
        await Promise.all(missingAgentEntries.slice(0, 12).map(({ wsId, agentId }) => agLimit(async () => {
          try {
            const ref = paseo.agents.ref(agentId) as { refresh?: () => Promise<unknown> } | undefined;
            const raw = typeof ref?.refresh === "function"
              ? await withTimeout(Promise.resolve(ref.refresh()), 1_500).catch(() => null)
              : null;
            if (raw && typeof raw === "object") {
              const ag = ("agent" in raw && raw.agent && typeof raw.agent === "object" ? raw.agent : raw) as { id?: string; status?: string | null; title?: string | null; archivedAt?: string | null };
              const agTitle = typeof ag.title === "string" && ag.title.trim() ? ag.title.trim() : null;
              if (!ag.archivedAt) {
                hydratedAgentsByWs.set(wsId, { id: ag.id ?? agentId, status: ag.status ?? null, title: agTitle });
              } else if (agTitle && !archivedAgentTitleByWs.has(wsId)) {
                archivedAgentTitleByWs.set(wsId, { title: agTitle, stamp: "" });
              }
            }
          } catch { /* best-effort direct agent hydration */ }
        })));
      }
    }
    const cachedTitles = await workspaceTitles.snapshot().catch(() => new Map<string, string>());
    const linkedSpaces = [...spaceIdSet].map(workspaceId => {
      const liveWs = wsById.get(workspaceId);
      const storedWs = storedSpaceById.get(workspaceId);
      const poolId = linkIdx?.projectBySpace.get(workspaceId) ?? storedWs?.poolId ?? null;
      const agent = latestAgentByWs.get(workspaceId) ?? hydratedAgentsByWs.get(workspaceId);
      const agentTitle = agent?.title ?? archivedAgentTitleByWs.get(workspaceId)?.title ?? null;
      const archived = Boolean(liveWs?.archivedAt || liveWs?.archivingAt || (liveWs as { status?: string | null } | undefined)?.status === "archived") || storedWs?.state === "archived";
      workspaceTitles.remember(workspaceId, liveWs?.title, liveWs?.name, agentTitle);
      return {
        workspaceId,
        title: resolveSpaceDisplayTitle({
          wsTitle: liveWs?.title,
          wsName: liveWs?.name,
          storedTitle: storedWs?.title,
          cachedTitle: cachedTitles.get(workspaceId) ?? null,
          agentTitle,
          taskTitles: [task.title],
          archived,
          untitledFallback: t("boot.spaceUntitled"),
          archivedFallback: t("boot.spaceArchivedUntitled"),
        }),
        poolId,
        poolName: resolvePoolDisplayName(poolId, { lookup: poolNames, fallback: null }),
        agentId: agent?.id ?? launchAgentByWs.get(workspaceId) ?? latestAgentByWorkspace.get(workspaceId) ?? null,
        agentStatus: agent?.status ?? null,
        archived,
      };
    });

    const linkedDesignRefSet = new Set<string>((linkIdx?.designsByTask.get(task.id) ?? []).map(d => d.designId));
    const designKeys = new Set<string>([`note-${task.id}`]);
    for (const ref of linkedDesignRefSet) {
      const parsed = parseDesignRef(ref);
      if (parsed) designKeys.add(parsed.key);
    }
    for (const [metaKey, entry] of Object.entries(designMeta)) {
      if (entry.noteId === task.id) {
        const key = metaKey.split("/")[0];
        if (key) designKeys.add(key);
      }
    }
    const rootDir = designLibraryRoot();
    const designEntries = await listDesignsForKeys([...designKeys], { root: rootDir }).catch(() => []);
    const matchedDesigns = designEntries.filter(entry => {
      if (entry.key === "reports") return false;
      const ref = designRef(entry.key, entry.slug);
      if (designMeta[ref]?.archived) return false;
      if (linkedDesignRefSet.has(ref)) return true;
      const explicitNote = designMeta[ref]?.noteId;
      if (explicitNote !== undefined) return explicitNote === task.id;
      return entry.key === `note-${task.id}`;
    });
    const candidateAgentIds = launchRes.records
      .filter(r => !r.archivedAt && Boolean(r.agentId))
      .map(r => r.agentId!);
    const activeIds = matchedDesigns.length > 0 ? await listActiveAgentIds(paseo, candidateAgentIds).catch(() => null) : null;
    const activeDevIds = matchedDesigns.length > 0 ? resolveTaskDevAgentIds(launchRes.records, task.id, activeIds) : [];
    const linkedDesigns = (await Promise.all(matchedDesigns.map(async entry => {
      const state = await readDesignState(path.join(rootDir, entry.key, entry.slug)).catch(() => null);
      return {
        key: entry.key,
        slug: entry.slug,
        title: entry.title,
        lifecycleState: state?.workflow.state ?? "drafting",
        openDecisions: state ? state.workflow.decisions.filter(d => d.status === "open").length : 0,
        needsDevSync: state?.workflow.activeBaseline ? needsDevSyncFor(state.workflow, activeDevIds) : false,
        activeBaseline: state?.workflow.activeBaseline ?? null,
        workingVersion: state?.workflow.workingVersion ?? null,
      };
    })));

    return {
      task,
      ancestors,
      descendants,
      linkedSpaces,
      linkedDesigns,
    };
  });
  handle(readHistoryRpc, input => store.readHistory(input.projectId, input.itemId));
  handle(writeBoardRpc, async (input, { paseo }) => {
    const before = await store.read(input.projectId);
    // Derive user-locked fields, default lastActor="user", and clear stale lastAutoTransition inside BoardStore
    // AFTER receipt replay checks so idempotent retries never fail with requestReused.
    const result = await store.write(input, {
      deriveUserLocks: true,
      clearAutoTransitionOnStatus: true,
    });
    const previous = before.items.find(item => item.id === result.itemId), current = result.board.items.find(item => item.id === result.itemId);
    if (!result.replayed && current && previous && current.kind === "task") {
      if ((previous.poolId ?? null) !== (current.poolId ?? null)) {
        await syncSingleTaskDesignsToPool(links, current.id, current.poolId ?? null).catch(() => undefined);
      }
      if (!previous.deletedAt && current.deletedAt) lifecycle.scheduleDelete(current.id, paseo);
      else if (previous.deletedAt && !current.deletedAt) lifecycle.scheduleRestore(current.id, paseo);
      else if (
        !current.deletedAt
        && previous.status !== current.status
        && (current.status === "done" || previous.status === "done")
      ) {
        lifecycle.schedule(current.id, current.status, paseo);
      }
    }
    const [linkIdx, launchRes] = await Promise.all([
      links.snapshotIndex().catch(() => null),
      launches.records({ itemId: result.itemId }).catch(() => ({ records: [] as Array<{ workspaceId: string | null }> })),
    ]);
    const affected = new Set<string>(["*"]);
    for (const wsId of linkIdx?.spacesByTask.get(result.itemId) ?? []) affected.add(wsId);
    for (const r of launchRes.records) if (r.workspaceId) affected.add(r.workspaceId);
    stateBus.emit([...affected], "board");
    for (const wsId of affected) syncSpaceTaskStats(paseo, wsId);
    // A new card was already saved from local inference; the agent refines it afterwards, off this request.
    if (!result.replayed && current && input.operation.type === "create" && input.operation.organize) {
      const scope: OrganizeScope = { title: false, workType: false, priority: false, pool: false, ...input.operation.organize };
      organizer.schedule({ projectId: input.projectId, itemId: current.id, scope, paseo, analyze: async () => {
        const library = await taxonomy.read(() => legacyPools(paseo));
        return new AnalyzeService(paseo, undefined, () => analysisAgent(paseo, input.projectId), analysisPrompt).analyze({
          projectId: input.projectId, itemId: current.id, body: current.body, title: current.title, kind: current.kind,
          pools: library.pools.map(({ id, name }) => ({ id, name })),
          knownTags: [...new Set(before.items.flatMap(item => item.tags ?? []))],
        });
      } });
    }
    return result;
  });
  ensureBeforeExitHook();
  return async () => {
    unloading = true;
    for (const off of stopHooks.splice(0)) { try { off(); } catch { /* already released */ } }
    pendingPermissionRequestsByAgent.clear();
    pendingPermissionAgentsByWorkspace.clear();
    agentIdentityByAgentId.clear();
    seenWorkspaceIds.clear();
    latestAgentByWorkspace.clear();
    recentAgentsByWorkspace.clear();
    clearPendingActionFlushCache();
    wake.stop();
    await reconciler.stop();
    await Promise.allSettled([...pendingBackgroundOps]);
    stateBus.clear();
    await closeAllWatchers();
    await workspaceTitles.flush().catch(() => undefined);
    workspaceTitles.dispose();
    await locales.ready.catch(() => undefined);
    locales.dispose(); activeAgents.stop(); await lifecycle.stop(); deferred.stop(); await organizer.stop(); await launches.stop(); projects.stop(); store.close();
    await stopReportHubIfIdle();
  };
}
