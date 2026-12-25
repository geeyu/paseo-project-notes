import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path, { join } from "node:path";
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
import { INBOX_PROJECT_ID, projectsRpc, readDashboardRpc, readHistoryRpc, readMediaRpc, uploadMediaPathRpc, uploadMediaRpc, writeBoardRpc } from "./shared/board";
import { LaunchService, agentPresets, loadLaunchOptions } from "./server/launch";
import { AnalyzeService, resolveAnalysisAgent } from "./server/analyze";
import { AutoOrganizer, type OrganizeScope } from "./server/auto-organize";
import { analyzeRpc } from "./shared/analyze";
import { noteLaunchInput, notesCliPath, orchestrationInput, resolveNoteRepoId } from "./server/orchestrate";
import { TaskLifecycle } from "./server/lifecycle";
import { lifecycleSettings } from "./shared/lifecycle";
import { bindableWorkspacesRpc, bindNewNoteRpc, bindWorkspaceRpc, cancelQueuedRpc, designStatusRpc, launchesRpc, restoreLaunchRpc, spaceDraftRpc, launchOptionsRpc, launchRpc, launchStatusRpc, orchestrateRpc, unbindWorkspaceRpc, workspaceNoteRpc, type OrchestrateInput } from "./shared/launch";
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
import { cleanDesign, renameLibraryDesign, setLibraryDesignState, updateDesignMeta } from "./server/design-library";
import { listExportRecords, reportRoot, reviveServingHub, stopExport } from "./server/report";
import { listShareHostCandidates, readReportServerState, readShareConfig, rebindHubForConfig, stopHubProcess, writeShareConfig } from "./server/report-server";
import { registerHandlers as registerCanvasHandlers } from "./server/canvas/handlers";
import { closeAllWatchers } from "./server/canvas/watcher";
import { designKeyFor, isInitializedForWorkspace, keyFromDirectory } from "./server/canvas/paths";
import { workspaceRoot } from "./server/canvas/workspace";
import { designKeyFromLabels } from "./server/canvas/repo";
import { createDesignTools } from "./server/canvas/tools";
import { createAdminTools } from "./server/admin-tools";
import { AdminService, type AdminServiceDeps } from "./server/admin-service";
import type { PmTaskInput } from "./shared/admin-contract";
import { LinkStore } from "./server/links";
import { designRef, parseDesignRef } from "./shared/links";
import { ENABLED_LABEL } from "./shared/canvas/prompts";
import { buildDesignLibraryView } from "./server/design-library-view";
import { createTaxonomyHelpers } from "./server/taxonomy-helpers";
import { runReportExport } from "./server/report-export-service";
import { createAgentWatcher } from "./server/agent-wake";
import { WorkspaceStateBus } from "./server/state-bus";
import { StateReconciler } from "./server/reconciler";
import { SpaceChecklistStore } from "./server/space-checklist";
import { SpaceInboxService } from "./server/space-inbox";
import { withTimeout } from "./server/timeout";
import { reconcileNowRpc, undoTaskTransitionRpc, watchWorkspaceStateSub } from "./shared/reconcile";
import {
  AGENT_META_KEYS,
  WORKSPACE_META_KEYS,
  spaceChecklistMutateRpc,
  spaceChecklistReadRpc,
  spaceDismissNeedsYouRpc,
  spaceInboxRpc,
  spaceSetProjectRpc,
} from "./shared/space-checklist";
import type { LockableTaskField } from "./shared/schema";

const ARCHIVE_CHECK_TIMEOUT_MS = 800;

type MetadataValue = string | number | boolean | null | MetadataValue[] | { [key: string]: MetadataValue };

function syncAgentMetadata(paseo: unknown, agentId: string, patch: Record<string, MetadataValue>): void {
  const api = paseo as {
    agents?: {
      ref?: (id: string) => { setMetadata?: (p: Record<string, MetadataValue>) => Promise<void> } | null | undefined;
    };
  } | undefined;
  const handle = api?.agents?.ref?.(agentId);
  if (!handle || typeof handle.setMetadata !== "function") return;
  void handle.setMetadata(patch).catch(() => undefined);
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
  const dashboard = new DashboardService(store, projects);
  const taxonomy = new TaxonomyStore();
  const workflows = new WorkflowStore();
  const spaces = new SpacesService();
  const links = new LinkStore();
  const stateBus = new WorkspaceStateBus();
  const checklists = new SpaceChecklistStore({ boards: store, links, stateBus });
  const analysisAgent = (paseo: PluginHandlerContext["paseo"], projectId: string) => resolveAnalysisAgent(paseo, () => projects.list(paseo), projectId);
  const launches = new LaunchService(store, projects, undefined, { workflows, spaces, taxonomy, links });
  const designs = new DesignStatusService({ noteLaunchRecords: async () => (await launches.records()).records, links });
  const spaceInbox = new SpaceInboxService({ checklists, boards: store, taxonomy, links, launches, designs });
  const reconciler = new StateReconciler({
    boards: store,
    taxonomy,
    links,
    stateBus,
    checklists,
    resolveAgent: paseo => analysisAgent(paseo, INBOX_PROJECT_ID),
    launchTaskIdsForWorkspace: workspaceId => launches.taskIdsForWorkspace(workspaceId),
  });
  const resolveUniquePoolForRepo = async (repoId: string | null | undefined) => {
    if (!repoId) return null;
    const library = await taxonomy.read().catch(() => null);
    if (!library) return null;
    const matched = library.pools.filter(pool => pool.repoIds.includes(repoId));
    return matched.length === 1 ? matched[0]! : null;
  };
  const resolveWorkspaceRepoId = async (paseo: unknown, workspaceId: string): Promise<string | null> => {
    const api = paseo as {
      workspaces?: {
        ref?: (id: string) => {
          current?: () => { projectId?: string | null } | null;
          refresh?: () => Promise<{ projectId?: string | null } | null>;
        } | null;
        list?: (opts?: unknown) => Promise<{ entries?: Array<{ id: string; projectId?: string | null }> }>;
      };
    } | undefined;
    const ref = api?.workspaces?.ref?.(workspaceId);
    const current = ref?.current?.();
    if (current?.projectId) return current.projectId;
    if (typeof ref?.refresh === "function") {
      const refreshed = await withTimeout(ref.refresh(), 1_500).catch(() => null);
      if (refreshed?.projectId) return refreshed.projectId;
    }
    const spacesFile = await spaces.read().catch(() => null);
    const stored = spacesFile ? Object.values(spacesFile.entries).find(entry => entry.workspaceId === workspaceId) : undefined;
    if (stored?.projectId) return stored.projectId;
    if (typeof api?.workspaces?.list === "function") {
      const listed = await withTimeout(api.workspaces.list({ page: { limit: 200 } }), 1_500).catch(() => null);
      const found = listed?.entries?.find(entry => entry.id === workspaceId);
      if (found?.projectId) return found.projectId;
    }
    return null;
  };
  const resolveChecklistProjectId = async (
    paseo: unknown,
    workspaceId: string,
    explicitPoolId?: string | null,
  ): Promise<{ projectId: string; poolId: string | null; repoId?: string | null }> => {
    const library = await taxonomy.read().catch(() => null);
    const pools = library?.pools ?? [];
    const wsRepoId = await resolveWorkspaceRepoId(paseo, workspaceId).catch(() => null);

    let resolvedPoolId: string | null = null;
    if (explicitPoolId && explicitPoolId !== "unassigned") {
      resolvedPoolId = explicitPoolId;
    } else if (explicitPoolId !== "unassigned") {
      const linkedPoolId = await links.spaceProjectOf(workspaceId).catch(() => null);
      if (linkedPoolId) {
        resolvedPoolId = linkedPoolId;
      } else if (wsRepoId) {
        const matched = pools.filter(pool => pool.repoIds.includes(wsRepoId));
        if (matched.length === 1) resolvedPoolId = matched[0]!.id;
      }
    }

    const pool = resolvedPoolId ? pools.find(p => p.id === resolvedPoolId) ?? null : null;
    const repoId = wsRepoId ?? pool?.repoIds[0] ?? null;
    return { projectId: INBOX_PROJECT_ID, poolId: resolvedPoolId, repoId };
  };
  const onTaskDone = async (itemId: string) => { await reconciler.onTaskCompleted(itemId); };
  const lifecycleState = typeof server.registerSettings === "function" ? server.registerSettings(lifecycleSettings) : null;
  const lifecycle = new TaskLifecycle(launches, async () => {
    const state = lifecycleState ? await lifecycleState.read() : null;
    return state?.status === "ready" ? state.values : { archiveOnDone: true, restoreOnReopen: true };
  }, { spaces, boards: store, links, onTaskDone, workflows: async () => (await workflows.read()).config });
  const onTaskTransition: NonNullable<AdminServiceDeps["onTaskTransition"]> = event => {
    const paseo = event.paseo;
    if (!paseo) return;
    if (event.deleted) lifecycle.scheduleDelete(event.itemId, paseo);
    else if (event.restored) lifecycle.scheduleRestore(event.itemId, paseo);
    else if (event.previousStatus !== event.nextStatus && (event.nextStatus === "todo" || event.nextStatus === "doing" || event.nextStatus === "done")) {
      lifecycle.schedule(event.itemId, event.nextStatus, paseo);
    }
  };
  // Top-level interactive agents receive all 12 management + design tools; background/subagent helpers receive
  // strictly read-only tools (pm_overview, pm_query, pm_get) so they can inspect context without mutating the board.
  const baseAdminTools = createAdminTools({ boards: store, taxonomy, links, checklists, stateBus, onTaskDone, resolveCliPath: paseo => notesCliPath(paseo as never) });
  // Route pm_task through AdminService with onTaskTransition wired to TaskLifecycle so agent-driven
  // status transitions / deletes / restores trigger Space archival & restoration identically to UI writes.
  const adminTools = baseAdminTools.map(tool => (
    tool.name !== "pm_task"
      ? tool
      : {
        ...tool,
        async execute(input: unknown, context: Parameters<typeof tool.execute>[1]) {
          const { agent, paseo } = context;
          try {
            const service = new AdminService({
              boards: store,
              taxonomy,
              links,
              checklists,
              stateBus,
              onTaskDone,
              onTaskTransition,
              resolveCliPath: () => notesCliPath(paseo as never),
            });
            const data = await service.mutateTask(input as PmTaskInput, {
              workspaceId: agent.workspaceId,
              agentId: agent.id,
              cwd: agent.cwd,
              parentAgentId: agent.parentAgentId ?? null,
              background: Boolean(agent.background),
              paseo,
            });
            return { text: JSON.stringify(data, null, 2), structuredContent: data };
          } catch (error) {
            return { text: error instanceof Error ? error.message : String(error), isError: true };
          }
        },
      }
  ));
  const readOnlyToolNames = new Set(["pm_overview", "pm_query", "pm_get"]);
  const readOnlyAdminTools = adminTools.filter(tool => readOnlyToolNames.has(tool.name));
  const adminToolNames = new Set(adminTools.map(tool => tool.name));
  const legacyDesignAliases = createDesignTools().filter(tool => !adminToolNames.has(tool.name));
  const composer = new ComposerLibrary(store, projects);
  // One ledger for every prompt sent to an existing agent, sent now or queued for 「等这一轮结束再发」, in one file beside
  // the boards, kept across reloads. It plans a send now again from the daemon's provider config. After a reload it has
  // no daemon API until a call brings one, so every handler hands it over and delivery resumes with the next board or
  // picker read.
  const deferred = new DeferredSend({ file: join(pluginDataRoot(), "deferred-send.json"), capabilities: paseo => readSendCapabilitiesFromPaseo(paseo) });
  const organizer = new AutoOrganizer(store);
  const wake = createAgentWatcher(launches, deferred);
  const stopHooks = wake.attach(server);
  const { watchAgents } = wake;
  // Track pending permission prompts per agent/workspace so NEEDS_YOU metadata stays accurate across multi-agent Spaces.
  const pendingPermissionRequestsByAgent = new Map<string, Set<string>>();
  const pendingPermissionAgentsByWorkspace = new Map<string, Set<string>>();
  const countWorkspacePendingPermissions = (workspaceId: string): number => {
    const agents = pendingPermissionAgentsByWorkspace.get(workspaceId);
    if (!agents || agents.size === 0) return 0;
    let total = 0;
    for (const id of agents) total += Math.max(1, pendingPermissionRequestsByAgent.get(id)?.size ?? 0);
    return total;
  };
  if (typeof server.addHook === "function") {
    try {
      stopHooks.push(server.addHook("agent.open.before", async ({ request }) => {
        if (request.purpose !== "interactive") return;
        const isSubagent = request.background || Boolean(request.labels["paseo.parent-agent-id"]);
        const designKey = designKeyFromLabels(request.labels) ?? designKeyFor(request.cwd) ?? undefined;
        const wantLegacyAliases = !isSubagent && (request.labels[ENABLED_LABEL] === "true" || await isInitializedForWorkspace(request.cwd, designKey));
        const existingNames = new Set(request.tools.map(tool => tool.name));
        const injected = [
          ...(isSubagent ? readOnlyAdminTools : adminTools),
          ...(wantLegacyAliases ? legacyDesignAliases : []),
        ].filter(tool => !existingNames.has(tool.name));

        // Only inject a compact live state block into top-level agents whose Space has open checklist items,
        // active bound tasks, or pending designs (zero overhead on fresh chats; never await setMetadata here).
        let appendSystemPrompt = request.appendSystemPrompt;
        if (!isSubagent && request.capabilities?.appendSystemPrompt && request.workspaceId) {
          try {
            const [wsNotes, cwdKey, checklistFile] = await Promise.all([
              launches.notesForWorkspace(request.workspaceId).catch(() => []),
              Promise.resolve(request.cwd && !request.cwd.startsWith("pn:") ? keyFromDirectory(request.cwd) : null),
              checklists.read(request.workspaceId).catch(() => null),
            ]);
            const activeNotes = wsNotes.filter(n => n.status !== "done");
            const openChecklistItems = checklistFile
              ? checklistFile.items.filter(item => !item.done && item.kind !== "suggested")
              : [];
            const spaceDesign = await designs.statusForWorkspace(request.workspaceId, cwdKey).catch(() => ({ design: null, count: 0 }));
            const hasPendingDesign = Boolean(
              spaceDesign.design && (spaceDesign.design.lifecycleState !== "delivered" || (spaceDesign.design.openDecisions ?? 0) > 0),
            );
            if (activeNotes.length > 0 || hasPendingDesign || openChecklistItems.length > 0) {
              const allBoards = activeNotes.some(n => n.hasSnapshot) ? await store.readAll().catch(() => []) : [];
              const snapById = new Map(allBoards.flatMap(b => b.items).map(i => [i.id, i.snapshot]));
              const lines: string[] = ["[Project Notes · Active Space State]"];
              if (openChecklistItems.length > 0) {
                const preview = openChecklistItems.slice(0, 5).map(item => item.text).join("; ");
                lines.push(`- Checklist (open=${openChecklistItems.length}): ${preview}`);
              }
              for (const note of activeNotes.slice(0, 3)) {
                lines.push(`- Task [${note.status}] ${note.title} (id=${note.itemId.slice(0, 8)})`);
                const snap = snapById.get(note.itemId);
                if (snap?.branch || snap?.headCommit) lines.push(`  Git: ${snap.repo ?? ""}@${snap.branch ?? "-"} HEAD=${snap.headCommit ?? "-"}`);
                if (snap?.authorityRefs?.length) lines.push(`  Authority: ${snap.authorityRefs.slice(0, 4).join(", ")}`);
                if (snap?.nextSteps?.length) lines.push(`  Next: ${snap.nextSteps.slice(0, 3).join("; ")}`);
              }
              if (spaceDesign.design && hasPendingDesign) {
                const d = spaceDesign.design;
                lines.push(`- Design: ${d.key}/${d.slug} "${d.title}" state=${d.lifecycleState ?? "drafting"}${(d.openDecisions ?? 0) > 0 ? ` openDecisions=${d.openDecisions}` : ""}`);
              }
              appendSystemPrompt = [...(request.appendSystemPrompt ?? []), lines.join("\n")];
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
          const explicitPoolId = readMetaPoolId(workspace.metadata);
          const resolvedPoolId = explicitPoolId ?? (await resolveUniquePoolForRepo(workspace.projectId))?.id ?? null;
          if (!resolvedPoolId) return;
          await links.setSpaceProject(workspace.id, resolvedPoolId);
          if (!explicitPoolId) {
            await checklists.syncWorkspaceMetadata(paseo, workspace.id, {
              [WORKSPACE_META_KEYS.POOL_ID]: resolvedPoolId,
            }).catch(() => undefined);
          }
          stateBus.emit([workspace.id, "*"], "link");
        } catch { /* never block workspace creation */ }
      }));
    } catch { /* older host without workspace.create.after */ }
    try {
      stopHooks.push(server.addHook("workspace.archive.before", async ({ workspace }) => {
        try {
          const cwdKey = workspace.cwd && !workspace.cwd.startsWith("pn:") ? keyFromDirectory(workspace.cwd) : null;
          const warnings = await withTimeout(
            (async (): Promise<PluginArchiveWarning[]> => {
              const [checklistFile, spaceDesign] = await Promise.all([
                checklists.read(workspace.id).catch(() => null),
                designs.statusForWorkspace(workspace.id, cwdKey).catch(() => ({ design: null, count: 0, totalOpenDecisions: 0 })),
              ]);
              const out: PluginArchiveWarning[] = [];
              const lockedOpenCount = checklistFile
                ? checklistFile.items.filter(item => item.locked && !item.done && item.kind !== "suggested").length
                : 0;
              if (lockedOpenCount > 0) {
                out.push({
                  code: "project-notes.open-checklist",
                  message: t("boot.archiveWarnChecklist", { count: lockedOpenCount }),
                });
              }
              const openDecisions = spaceDesign.totalOpenDecisions ?? spaceDesign.design?.openDecisions ?? 0;
              if (openDecisions > 0) {
                out.push({
                  code: "project-notes.open-decisions",
                  message: t("boot.archiveWarnDecisions", { count: openDecisions }),
                });
              }
              return out;
            })(),
            ARCHIVE_CHECK_TIMEOUT_MS,
          );
          return warnings.length > 0 ? { warnings } : undefined;
        } catch {
          return undefined;
        }
      }));
    } catch { /* older host without workspace.archive.before */ }
    const clearAgentAttention = (
      agent: { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string> },
      paseo: PluginHandlerContext["paseo"],
    ) => {
      if (agent.background || agent.parentAgentId || agent.labels?.["paseo.parent-agent-id"]) return;
      const hadPending = pendingPermissionRequestsByAgent.delete(agent.id);
      if (agent.workspaceId) {
        const wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
        wsAgents?.delete(agent.id);
        if (wsAgents && wsAgents.size === 0) pendingPermissionAgentsByWorkspace.delete(agent.workspaceId);
      }
      syncAgentMetadata(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: null });
      if (agent.workspaceId) {
        const remainingWsCount = countWorkspacePendingPermissions(agent.workspaceId);
        void checklists.syncWorkspaceMetadata(paseo, agent.workspaceId, {
          [WORKSPACE_META_KEYS.NEEDS_YOU]: remainingWsCount > 0
            ? { count: remainingWsCount, reason: "permission", at: new Date().toISOString() }
            : null,
        }).catch(() => undefined);
      }
      if (hadPending || agent.workspaceId) {
        stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
      }
    };
    try {
      stopHooks.push(server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
        clearAgentAttention(agent as { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string> }, paseo);
      }));
    } catch { /* older host without agent.turn.before */ }
    try {
      stopHooks.push(server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
        clearAgentAttention(agent as { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string> }, paseo);
      }));
    } catch { /* older host */ }
    try {
      stopHooks.push(server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
        clearAgentAttention(agent as { id: string; workspaceId?: string | null; background?: boolean; parentAgentId?: string | null; labels?: Record<string, string> }, paseo);
      }));
    } catch { /* older host */ }
    try {
      stopHooks.push(server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
        const labels = (agent as { labels?: Record<string, string> }).labels;
        if (agent.background || agent.parentAgentId || labels?.["paseo.parent-agent-id"]) return;
        let reqSet = pendingPermissionRequestsByAgent.get(agent.id);
        if (!reqSet) {
          reqSet = new Set();
          pendingPermissionRequestsByAgent.set(agent.id, reqSet);
        }
        const reqId = typeof (request as { id?: unknown } | undefined)?.id === "string" && (request as { id: string }).id
          ? (request as { id: string }).id
          : `perm-${Date.now()}`;
        reqSet.add(reqId);
        if (agent.workspaceId) {
          let wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
          if (!wsAgents) {
            wsAgents = new Set();
            pendingPermissionAgentsByWorkspace.set(agent.workspaceId, wsAgents);
          }
          wsAgents.add(agent.id);
        }
        const at = new Date().toISOString();
        syncAgentMetadata(paseo, agent.id, {
          [AGENT_META_KEYS.NEEDS_YOU]: { count: reqSet.size, reason: "permission", at },
        });
        if (agent.workspaceId) {
          const wsCount = countWorkspacePendingPermissions(agent.workspaceId);
          void checklists.syncWorkspaceMetadata(paseo, agent.workspaceId, {
            [WORKSPACE_META_KEYS.NEEDS_YOU]: { count: Math.max(1, wsCount), reason: "permission", at },
          }).catch(() => undefined);
        }
        stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
      }));
    } catch { /* older host without agent.permission.before */ }
    try {
      stopHooks.push(server.addHook("agent.permission.after", async ({ agent, requestId }, { paseo }) => {
        const labels = (agent as { labels?: Record<string, string> }).labels;
        if (agent.background || agent.parentAgentId || labels?.["paseo.parent-agent-id"]) return;
        const reqSet = pendingPermissionRequestsByAgent.get(agent.id);
        if (reqSet) {
          reqSet.delete(requestId);
          if (reqSet.size === 0) pendingPermissionRequestsByAgent.delete(agent.id);
        }
        const remainingAgentCount = pendingPermissionRequestsByAgent.get(agent.id)?.size ?? 0;
        const at = new Date().toISOString();
        if (remainingAgentCount === 0) {
          if (agent.workspaceId) {
            const wsAgents = pendingPermissionAgentsByWorkspace.get(agent.workspaceId);
            wsAgents?.delete(agent.id);
            if (wsAgents && wsAgents.size === 0) pendingPermissionAgentsByWorkspace.delete(agent.workspaceId);
          }
          syncAgentMetadata(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: null });
        } else {
          syncAgentMetadata(paseo, agent.id, {
            [AGENT_META_KEYS.NEEDS_YOU]: { count: remainingAgentCount, reason: "permission", at },
          });
        }
        if (agent.workspaceId) {
          const remainingWsCount = countWorkspacePendingPermissions(agent.workspaceId);
          void checklists.syncWorkspaceMetadata(paseo, agent.workspaceId, {
            [WORKSPACE_META_KEYS.NEEDS_YOU]: remainingWsCount > 0
              ? { count: remainingWsCount, reason: "permission", at }
              : null,
          }).catch(() => undefined);
        }
        stateBus.emit(agent.workspaceId ? [agent.workspaceId, "*"] : "*", "attention");
      }));
    } catch { /* older host without agent.permission.after */ }
    // Event-driven background reconciliation: only top-level interactive sessions trigger it (never background/subagents).
    try {
      stopHooks.push(server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
        const labels = (agent as { labels?: Record<string, string> }).labels;
        if (agent.background || agent.parentAgentId || labels?.["paseo.parent-agent-id"] || !agent.workspaceId) return;
        if (outcome.kind === "failed") {
          const at = new Date().toISOString();
          syncAgentMetadata(paseo, agent.id, { [AGENT_META_KEYS.NEEDS_YOU]: { count: 1, reason: "error", at } });
          void checklists.syncWorkspaceMetadata(paseo, agent.workspaceId, {
            [WORKSPACE_META_KEYS.NEEDS_YOU]: { count: 1, reason: "error", at },
          }).catch(() => undefined);
          stateBus.emit([agent.workspaceId, "*"], "attention");
          return;
        }
        if (outcome.kind !== "completed") return;
        reconciler.scheduleWorkspace({ workspaceId: agent.workspaceId, agentId: agent.id, turnId, trigger: "agent.turn.after", paseo });
      }));
    } catch { /* older host without agent.turn.after */ }
    try {
      stopHooks.push(server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
        reconciler.scheduleWorkspace({ workspaceId: workspace.id, trigger: "workspace.archive.after", paseo });
      }));
    } catch { /* older host */ }
  }
  let hubRevived = false;
  const reviveHubOnce = (paseo: PluginHandlerContext["paseo"] | undefined) => {
    if (hubRevived || !paseo) return;
    hubRevived = true;
    void notesCliPath(paseo).catch(() => null)
      .then(cliPath => reviveServingHub({ root: reportRoot(), ...(cliPath ? { cliPath } : {}) }))
      .catch(() => { hubRevived = false; });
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
    listActiveAgentIds: paseo => listActiveAgentIds(paseo as PluginHandlerContext["paseo"]),
    stateBus,
    links,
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
      return reconciler.reconcileWorkspace({
        workspaceId: input.workspaceId,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        trigger: "manual",
        paseo,
        dryRun: input.dryRun,
      });
    }
    return reconciler.reconcileAll({ dryRun: input.dryRun });
  });
  handle(spaceChecklistReadRpc, ({ workspaceId }) => checklists.read(workspaceId));
  handle(spaceChecklistMutateRpc, async (input, { paseo }) => {
    const result = await checklists.mutate({
      ...input,
      resolveProjectId: (wsId, explicitPoolId) => resolveChecklistProjectId(paseo, wsId, explicitPoolId),
    });
    void checklists.syncWorkspaceMetadata(paseo, input.workspaceId, {
      [WORKSPACE_META_KEYS.CHECKLIST_STATS]: result.stats,
    }).catch(() => undefined);
    return result;
  });
  handle(spaceSetProjectRpc, async ({ workspaceId, poolId }, { paseo }) => {
    await links.setSpaceProject(workspaceId, poolId);
    await checklists.syncWorkspaceMetadata(paseo, workspaceId, {
      [WORKSPACE_META_KEYS.POOL_ID]: poolId,
    }).catch(() => undefined);
    stateBus.emit([workspaceId, "*"], "link");
    return { ok: true as const, workspaceId, poolId };
  });
  handle(spaceInboxRpc, (input, { paseo }) => spaceInbox.read(input, paseo));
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
  handle(undoTaskTransitionRpc, input => reconciler.undoTaskTransition(input));
  // 一键发送: the list is a host setting (every app follows a change at once); the server only reads the note to send it.
  if (typeof server.registerSettings === "function") server.registerSettings(quickSettings);
  const quick = new QuickPrompts(store, deferred, projects);
  registerClientChunks({ handle });
  const { legacyPools, removeUnusedSpaces } = createTaxonomyHelpers({ store, projects, workflows, launches, spaces });
  handle(readTaxonomyRpc, async (_input, { paseo }) => taxonomy.read(() => legacyPools(paseo)));
  handle(writeTaxonomyRpc, async (input, { paseo }) => {
    const current = await taxonomy.read(() => legacyPools(paseo));
    const operation = input.operation;
    if (operation.type === "pool.delete") {
      const boards = await store.readAll();
      const used = boards.some(board => board.items.some(item => item.deletedAt === null && (item.poolId ?? item.projectId) === operation.id));
      if (used) throw new Error(t("tree.poolInUse"));
    }
    if (operation.type === "pool.update" && operation.repoIds) {
      const listed = await projects.list(paseo).catch(() => []);
      const valid = new Set(listed.map(project => project.projectId));
      if (listed.length && operation.repoIds.some(repoId => !valid.has(repoId))) throw new Error(t("tree.repoMissing"));
    }
    const written = await taxonomy.write(current.revision, value => applyTaxonomyOperation(value, operation));
    if (operation.type === "pool.delete") {
      await removeUnusedSpaces(paseo, entry => entry.poolId === operation.id || entry.key === `pool:${operation.id}` ? "pool-deleted" : null);
    } else if (operation.type === "pool.update" && operation.repoIds) {
      const bound = new Set(operation.repoIds);
      await removeUnusedSpaces(paseo, entry => entry.key.startsWith("repo:") && entry.poolId === operation.id && !bound.has(entry.projectId) ? "repo-unbound" : null);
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
  const listActiveAgentIds = (paseo: PluginHandlerContext["paseo"]): Promise<Set<string> | null> => activeAgents.list(paseo);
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
  const orchestrateNote = async (input: OrchestrateInput, paseo: PluginHandlerContext["paseo"]) => {
    const board = await store.read(input.sourceProjectId);
    const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
    if (!note) throw new Error(t("serverLaunch.noteMissing"));
    const listed = await projects.list(paseo);
    const valid = new Set(listed.map(project => project.projectId));
    // The taxonomy file already exists once the board is open; reading it directly avoids scanning every board on a start.
    const library = await taxonomy.read();
    const pool = library.pools.find(value => value.id === (note.poolId ?? note.projectId));
    // Explicit choice, then the note's own repository, then the pool's bound order, then the old board id, then the
    // first Paseo project: starting a note never opens a picker for a missing setting.
    const repoId = resolveNoteRepoId({
      explicit: input.repoId, noteRepoId: note.repoId, poolRepoIds: pool?.repoIds ?? [],
      boardProjectId: input.projectId, firstProjectId: listed[0]?.projectId,
    }, valid);
    if (!repoId) throw new Error(t("serverLaunch.projectMissing"));
    const options = await loadLaunchOptions(paseo, repoId, async () => listed);
    const config = (await workflows.read()).config;
    return launches.start(note.kind === "task"
      ? orchestrationInput(input, note, options, await notesCliPath(paseo), null, config, { pool: pool?.name, poolId: pool?.id })
      : noteLaunchInput(input, note, options), paseo);
  };
  handle(orchestrateRpc, (input, { paseo }) => orchestrateNote(input, paseo));
  const waitForLaunch = async (launchId: string, paseo: PluginHandlerContext["paseo"]) => {
    const deadline = Date.now() + 25_000;
    let receipt = await launches.status(launchId, paseo);
    while (receipt && !["started", "queued", "rejected", "uncertain"].includes(receipt.stage) && Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 25));
      receipt = await launches.status(launchId, paseo);
    }
    if (!receipt) throw new Error(`设计启动失败：${launchId}`); // i18n-ignore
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
    if (restored.restored) return { mode: "restored" as const, agentId: restored.agentId, workspaceId: restored.workspaceId };
    // The old session cannot be unarchived here: clear its stale archive flag and continue with a fresh session.
    if (input.launchId) await launches.markArchived(input.launchId, false).catch(() => undefined);
    const launchId = `restart-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    await orchestrateNote({
      launchId, sourceProjectId: input.sourceProjectId, itemId: input.itemId, projectId: input.projectId,
      ...(input.repoId ? { repoId: input.repoId } : {}),
    }, paseo);
    const settled = await waitForLaunch(launchId, paseo);
    if (settled.stage === "rejected" || settled.stage === "uncertain") throw new Error(settled.error ?? t("serverLaunch.operationFailed"));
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
    return { ok: true as const, entry };
  });
  handle(designStatusRpc, async ({ itemIds }, { paseo }) => designs.status(itemIds, { activeAgentIds: () => listActiveAgentIds(paseo) }));
  handle(designLibraryListRpc, async ({ filter, workspaceId }, { paseo }) => {
    const workspaceDesignKey = workspaceId
      ? await workspaceRoot(paseo, workspaceId).then(dir => (dir.startsWith("pn:") ? null : keyFromDirectory(dir)), () => null)
      : undefined;
    return buildDesignLibraryView({
      readBoards: () => store.readAll(),
      readLaunchRecords: () => launches.records(),
      listActiveAgentIds: () => listActiveAgentIds(paseo),
      readPools: async () => (await taxonomy.read()).pools.map(pool => ({ id: pool.id, name: pool.name })),
      links,
    }, filter, workspaceDesignKey);
  });
  handle(designLibraryUpdateMetaRpc, async ({ key, slug, poolId, noteId, taskIds, title, lifecycleState, archived }) => {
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
    stateBus.emit([...(linkIdx?.spacesByDesign.get(ref) ?? []), "*"], "design");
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
  handle(bindableWorkspacesRpc, async (_input, { paseo }) => ({ workspaces: await launches.bindableWorkspaces(paseo) }));
  handle(bindWorkspaceRpc, async (input, { paseo }) => {
    const res = await launches.bind(input, paseo);
    stateBus.emit([input.workspaceId, "*"], "launch");
    return res;
  });
  handle(bindNewNoteRpc, async (input, { paseo }) => {
    const res = await launches.bindNew(input, paseo);
    stateBus.emit([input.workspaceId, "*"], "launch");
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
  handle(unbindWorkspaceRpc, async ({ launchId }) => {
    const { workspaceId } = await launches.unbind(launchId);
    stateBus.emit(workspaceId ? [workspaceId, "*"] : "*", "launch");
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
  handle(readHistoryRpc, input => store.readHistory(input.projectId, input.itemId));
  handle(writeBoardRpc, async (input, { paseo }) => {
    const before = await store.read(input.projectId);
    // Record user-locked metadata fields when the human explicitly edits a task in the UI,
    // so background reconciliation never fights manual pool/title/status choices.
    let writeInput = input;
    if (input.operation.type === "update") {
      const updateOp = input.operation;
      const prev = before.items.find(item => item.id === updateOp.id);
      if (prev && prev.kind === "task") {
        const nextLocked = new Set<LockableTaskField>(prev.lockedFields ?? []);
        const f = updateOp.fields;
        if (f.title !== undefined && f.title !== prev.title) nextLocked.add("title");
        if (f.poolId !== undefined && f.poolId !== (prev.poolId ?? null)) nextLocked.add("poolId");
        if (f.repoId !== undefined && f.repoId !== (prev.repoId ?? null)) nextLocked.add("repoId");
        if (f.workType !== undefined && f.workType !== prev.workType) nextLocked.add("workType");
        if (f.priority !== undefined && f.priority !== prev.priority) nextLocked.add("priority");
        if (f.status !== undefined && f.status !== prev.status) nextLocked.add("status");
        if (nextLocked.size > new Set(prev.lockedFields ?? []).size && f.lockedFields === undefined) {
          writeInput = { ...input, operation: { ...updateOp, fields: { ...f, lockedFields: [...nextLocked] } } };
        }
      }
    }
    const result = await store.write(writeInput);
    const previous = before.items.find(item => item.id === result.itemId), current = result.board.items.find(item => item.id === result.itemId);
    if (current && previous && current.kind === "task") {
      if (!previous.deletedAt && current.deletedAt) lifecycle.scheduleDelete(current.id, paseo);
      else if (previous.deletedAt && !current.deletedAt) lifecycle.scheduleRestore(current.id, paseo);
      else if (!current.deletedAt && previous.status !== current.status) lifecycle.schedule(current.id, current.status, paseo);
    }
    const [linkIdx, launchRes] = await Promise.all([
      links.snapshotIndex().catch(() => null),
      launches.records({ itemId: result.itemId }).catch(() => ({ records: [] as Array<{ workspaceId: string | null }> })),
    ]);
    const affected = new Set<string>(["*"]);
    for (const wsId of linkIdx?.spacesByTask.get(result.itemId) ?? []) affected.add(wsId);
    for (const r of launchRes.records) if (r.workspaceId) affected.add(r.workspaceId);
    stateBus.emit([...affected], "board");
    // A new card was already saved from local inference; the agent refines it afterwards, off this request.
    if (current && input.operation.type === "create" && input.operation.organize) {
      const scope: OrganizeScope = { title: false, workType: false, priority: false, pool: false, ...input.operation.organize };
      organizer.schedule({ projectId: input.projectId, itemId: current.id, scope, analyze: async () => {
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
    for (const off of stopHooks.splice(0)) { try { off(); } catch { /* already released */ } }
    pendingPermissionRequestsByAgent.clear();
    pendingPermissionAgentsByWorkspace.clear();
    wake.stop();
    await reconciler.stop();
    stateBus.clear();
    await closeAllWatchers();
    await locales.ready.catch(() => undefined);
    locales.dispose(); activeAgents.stop(); await lifecycle.stop(); deferred.stop(); await organizer.stop(); await launches.stop(); projects.stop(); store.close();
    await stopReportHubIfIdle();
  };
}
