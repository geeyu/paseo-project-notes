import { appendFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createLocaleService } from "./server/i18n-server";
import { BUILTIN_CATALOGS } from "./server/locales";
import { registerClientChunks } from "./server/ui-chunk";
import { join } from "node:path";
import type { PluginHandlerContext, PluginHookContext, PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import type { PaseoAgentUpdate } from "@getpaseo/client";
import { z } from "zod";
import { BoardStore } from "./server/store";
import { defaultStorageRoot } from "./server/store";
import { readMediaList, saveMedia, saveMediaFromPath } from "./server/media";
import { readFilePreview } from "./server/files";
import { readFileRpc } from "./shared/files";
import { readTaxonomyRpc, writeTaxonomyRpc } from "./shared/taxonomy";
import { TaxonomyStore, applyTaxonomyOperation } from "./server/taxonomy";
import { t } from "./shared/text";
import { DashboardService, ProjectDirectory, boardProjects } from "./server/dashboard";
import { INBOX_PROJECT_ID, projectsRpc, readBoardRpc, readDashboardRpc, readHistoryRpc, readMediaRpc, uploadMediaPathRpc, uploadMediaRpc, writeBoardRpc } from "./shared/board";
import { LaunchService, agentPresets, loadLaunchOptions } from "./server/launch";
import { AnalyzeService } from "./server/analyze";
import { AutoOrganizer, type OrganizeScope } from "./server/auto-organize";
import { analyzeRpc } from "./shared/analyze";
import { noteLaunchInput, notesCliPath, orchestrationInput, resolveNoteRepoId } from "./server/orchestrate";
import { TaskLifecycle, countActiveTasksForSpace } from "./server/lifecycle";
import { lifecycleSettings } from "./shared/lifecycle";
import { bindableWorkspacesRpc, bindNewNoteRpc, bindWorkspaceRpc, cancelQueuedRpc, designStatusRpc, launchesRpc, spaceDraftRpc, launchOptionsRpc, launchRpc, launchStatusRpc, orchestrateRpc, unbindWorkspaceRpc, workspaceNoteRpc } from "./shared/launch";
import { WorkflowStore } from "./server/workflows";
import { SpacesService } from "./server/spaces";
import { workflowsReadRpc, workflowsWriteRpc } from "./shared/workflows";
import { closeSpaceRpc, spacePanelRpc, type SpaceEntry } from "./shared/spaces";
import { DesignStatusService } from "./server/design-status";
import { ComposerLibrary } from "./server/composer";
import { probeProject } from "./server/enhance";
import { promptEnvironmentRpc } from "./shared/enhance";
import { composerAttachmentsRpc, composerCapabilitiesRpc, composerSearchRpc, notesDeferred } from "./shared/composer";
import { DeferredSend } from "./server/deferred-send";
import { daemonHome, readSendCapabilities } from "./server/steerable-providers";
import { QuickPrompts } from "./server/quick";
import { quickSendRpc } from "./shared/quick-send";
import { quickNoteRpc, quickSettings } from "./shared/quick-settings";
import { precheckReportExport, type AttachedReportSummary, type DesignLibraryEntryView } from "./shared/report";
import { designLibraryArtboardRpc, designLibraryCleanRpc, designLibraryCreateRpc, designLibraryFolderRpc, designLibraryListRpc, designLibraryRenameRpc, reportExportRpc, reportListRpc, reportStopRpc } from "./shared/report-rpc";
import { assertSafeSegment, cleanDesign, createLibraryDesign, designLibraryRoot, isImplementationStage, listActiveDesigns, listDesigns, listReportDesigns, needsDevSyncFor, readArtboardDocument, readDesignFolders, readDesignState, renameLibraryDesign, REPORT_LIBRARY_KEY, resolveDesignFolder, updateDesignFolder, type DesignStateSnapshot } from "./server/design-library";
import { buildExport, getExportRecord, listExportRecords, publishReport, readDesignComments, readDesignManifest, reportRoot, stopExport } from "./server/report";
import type { BoardItem } from "./shared/schema";
import { registerHandlers as registerCanvasHandlers } from "./server/canvas/handlers";
import { flushRegistry, isInitializedForWorkspace } from "./server/canvas/registry";
import { designKeyFromLabels } from "./server/canvas/repo";
import { flushAll as flushCanvasDesigns } from "./server/canvas/sync";
import { createDesignTools } from "./server/canvas/tools";
import { ENABLED_LABEL } from "./shared/canvas/prompts";

export default function contribute(server: PluginServerContext) {
  // The design canvas lives in this plugin: its RPCs serve both the design page here and agents' tools.
  registerCanvasHandlers(server);
  const canvasTools = createDesignTools();
  const stopCanvasHook = typeof server.addHook === "function" ? server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive") return;
    const designKey = designKeyFromLabels(request.labels) ?? undefined;
    if (request.labels[ENABLED_LABEL] !== "true" && !isInitializedForWorkspace(request.cwd, designKey)) return;
    return { ...request, tools: [...request.tools, ...canvasTools] };
  }) : () => undefined;
  const locales = createLocaleService(server, { pluginId: "project-notes", builtins: BUILTIN_CATALOGS });
  const store = new BoardStore();
  const projects = new ProjectDirectory();
  const dashboard = new DashboardService(store, projects);
  const taxonomy = new TaxonomyStore();
  const workflows = new WorkflowStore();
  const spaces = new SpacesService();
  const launches = new LaunchService(store, projects, undefined, { workflows, spaces });
  const designs = new DesignStatusService();
  const lifecycleState = typeof server.registerSettings === "function" ? server.registerSettings(lifecycleSettings) : null;
  const lifecycle = new TaskLifecycle(launches, async () => {
    const state = lifecycleState ? await lifecycleState.read() : null;
    return state?.status === "ready" ? state.values : { archiveOnDone: true, restoreOnReopen: true };
  }, { spaces, boards: store, workflows: async () => (await workflows.read()).config });
  const composer = new ComposerLibrary(store, projects);
  // One ledger for every prompt sent to an existing agent, sent now or queued for 「等这一轮结束再发」, in one file beside
  // the boards, kept across reloads. It plans a send now again from the daemon's provider config. After a reload it has
  // no daemon API until a call brings one, so every handler hands it over and delivery resumes with the next board or
  // picker read.
  const deferred = new DeferredSend({ file: join(daemonHome(), "plugin-data", "project-notes", "deferred-send.json"), capabilities: readSendCapabilities });
  const organizer = new AutoOrganizer(store);
  // A page turning idle or ending frees its Space slot: advance the queued ledger from the daemon's event stream.
  const agentWatchers = new Map<object, () => void>();
  const watchAgents = (paseo: unknown) => {
    if (!paseo || typeof paseo !== "object" || agentWatchers.has(paseo)) return;
    if (!("agents" in paseo) || !paseo.agents || typeof paseo.agents !== "object" || !("subscribe" in paseo.agents)) return;
    const subscribe = paseo.agents.subscribe;
    if (typeof subscribe !== "function") return;
    // The host context is a validated PaseoApi; the agent stream is optional on older hosts.
    const current = paseo as PluginHandlerContext["paseo"];
    const onUpdate = (update: PaseoAgentUpdate) => {
      if (update.kind === "upsert" && (update.agent.status === "running" || update.agent.status === "initializing") && !update.agent.archivedAt) return;
      void launches.reclaimQueued(current).catch(error => console.warn(`[project-notes] woken queue failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    try {
      const off = (subscribe as (handler: (update: PaseoAgentUpdate) => void) => () => void)(onUpdate);
      if (typeof off === "function") agentWatchers.set(paseo, off);
    } catch { /* Without the event stream the read paths still advance the queue. */ }
  };
  // Lifecycle hooks run even when no RPC arrives after a reload: an agent finishing wakes the queue and attaches the
  // event stream; the RPC handlers keep watchAgents as a fallback for hosts without lifecycle hooks.
  const stopHooks: (() => void)[] = [];
  if (typeof server.addHook === "function") {
    const wakeQueue = async (_payload: unknown, context: PluginHookContext) => {
      try {
        watchAgents(context?.paseo);
        if (context?.paseo) await launches.reclaimQueued(context.paseo);
      } catch (error) {
        console.warn(`[project-notes] hook wake failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    for (const name of ["agent.turn.after", "agent.close.after", "agent.archive.after"] as const) {
      try { stopHooks.push(server.addHook(name, wakeQueue)); } catch { /* Older hosts may not know this hook. */ }
    }
  }
  // A heterogeneous passthrough: every handler observes the deferred-send ledger before running.
  function handle<I extends z.ZodType, O extends z.ZodType>(contract: PluginRpcContract<I, O>, handler: (input: z.output<I>, context: PluginHandlerContext) => z.input<O> | Promise<z.input<O>>): void;
  function handle<I extends z.ZodType, E extends z.ZodType>(contract: PluginSubscriptionContract<I, E>, handler: (input: z.output<I>, context: PluginSubscriptionContext<z.input<E>>) => void | Promise<void>): void;
  function handle(contract: PluginRpcContract<z.ZodType, z.ZodType> | PluginSubscriptionContract<z.ZodType, z.ZodType>, handler: (input: never, context: never) => unknown): void {
    if ("event" in contract) server.handle(contract, (input, context) => { deferred.use(context?.paseo); watchAgents(context?.paseo); return handler(input as never, context as never) as void | Promise<void>; });
    else server.handle(contract, (input, context) => { deferred.use(context?.paseo); watchAgents(context?.paseo); return handler(input as never, context as never) as never; });
  }
  // 一键发送: the list is a host setting (every app follows a change at once); the server only reads the note to send it.
  if (typeof server.registerSettings === "function") server.registerSettings(quickSettings);
  const quick = new QuickPrompts(store, deferred, projects);
  registerClientChunks({ handle });
  // A board older than the library becomes a pool with its Paseo project's name, so no note is orphaned.
  const legacyPools = async (paseo: Parameters<typeof projects.list>[0]) => {
    const [snapshots, listed] = await Promise.all([store.readAll().catch(() => []), projects.list(paseo).catch(() => [])]);
    const names = new Map(boardProjects(listed).map(project => [project.id, project.name]));
    // The inbox always exists, even before the first board file, so the first task has a home.
    return [{ id: INBOX_PROJECT_ID, name: t("serverStore.inbox") }, ...snapshots.map(snapshot => ({ id: snapshot.projectId, name: names.get(snapshot.projectId) ?? t("serverStore.historicalProject", { id: snapshot.projectId.slice(0, 12) }) }))];
  };
  handle(readTaxonomyRpc, async (_input, { paseo }) => taxonomy.read(await legacyPools(paseo)));
  const removeUnusedSpaces = async (paseo: PluginHandlerContext["paseo"], reasonFor: (entry: SpaceEntry) => string | null) => {
    const [boards, config, { records }, file] = await Promise.all([
      store.readAll(), workflows.read().then(read => read.config), launches.records(), spaces.read(),
    ]);
    for (const entry of Object.values(file.entries)) {
      const reason = reasonFor(entry);
      if (!reason) continue;
      const linked = new Set(records.filter(record => record.workspaceId === entry.workspaceId && record.itemId).map(record => record.itemId!));
      if (countActiveTasksForSpace(entry, boards, config.space.mode, linked) > 0) continue;
      const pages = records.filter(record => record.workspaceId === entry.workspaceId && record.agentId && !record.bound).length;
      try { await spaces.purgeSpace(paseo, entry, reason, pages); }
      catch (error) { console.warn(`[project-notes] clearing Space ${entry.key} failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
  };
  handle(writeTaxonomyRpc, async (input, { paseo }) => {
    const current = await taxonomy.read(await legacyPools(paseo));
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
  handle(workflowsWriteRpc, async ({ expectedRevision, config }, { paseo }) => {
    const written = await workflows.write(expectedRevision, config);
    return { ...written, issues: await workflows.validate(written.config, { availableProfiles: await availableProfiles(paseo) }) };
  });
  handle(promptEnvironmentRpc, ({ projectId }, { paseo }) => probeProject(projectId, paseo, projects));
  handle(composerSearchRpc, (input, { paseo }) => composer.search(paseo, input.query, input.promptsOnly));
  handle(composerAttachmentsRpc, (input, { paseo }) => composer.attachments(paseo, input.query));
  handle(composerCapabilitiesRpc, async () => {
    const { steerable, slashSteerable, bases } = await readSendCapabilities();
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
  handle(workspaceNoteRpc, async ({ workspaceId }) => ({ note: await launches.noteForWorkspace(workspaceId) }));
  // The first ready Agent profile of the note's project; a launch dialog's own pick never reaches the background job.
  const analysisAgent = async (paseo: Parameters<typeof loadLaunchOptions>[0], projectId: string) => {
    let options = await loadLaunchOptions(paseo, projectId, () => projects.list(paseo));
    // 随手记 has no folder of its own; its analysis still runs in the plugin's own directory, so any project's
    // provider catalogue can choose the agent.
    if (!options.project) {
      const fallback = (await projects.list(paseo)).find(project => project.projectRootPath.trim());
      if (!fallback) return undefined;
      options = await loadLaunchOptions(paseo, fallback.projectId, () => projects.list(paseo));
    }
    const preset = options.agents.find(agent => options.providers.some(provider => provider.id === agent.provider && provider.status === "ready" && provider.models.length > 0));
    if (!preset) return undefined;
    const provider = options.providers.find(value => value.id === preset.provider)!;
    const model = preset.model ?? provider.models.find(value => value.isDefault)?.id ?? provider.models[0]?.id;
    if (!model) return undefined;
    return { provider: preset.provider, model, ...(preset.modeId ?? provider.defaultModeId ? { modeId: preset.modeId ?? provider.defaultModeId ?? undefined } : {}), ...(preset.thinkingOptionId ? { thinkingOptionId: preset.thinkingOptionId } : {}) };
  };
  // 自动整理: local inference answers at once; a background agent may refine it and is archived after one turn.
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
  handle(orchestrateRpc, async (input, { paseo }) => {
    const board = await store.read(input.sourceProjectId);
    const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
    if (!note) throw new Error(t("serverLaunch.noteMissing"));
    // A subtask tells its new session what the parent asks for; a parent already in the trash contributes nothing.
    const parent = note.parentId ? board.items.find(item => item.id === note.parentId && !item.deletedAt) ?? null : null;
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
      ? orchestrationInput(input, note, options, await notesCliPath(paseo), parent, config, { pool: pool?.name, poolId: pool?.id })
      : noteLaunchInput(input, note, options), paseo);
  });
  handle(launchStatusRpc, async (input, { paseo }) => {
    await launches.reclaimQueued(paseo).catch(() => undefined);
    return launches.status(input.launchId, paseo);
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
  handle(designStatusRpc, ({ itemIds }) => designs.status(itemIds));
  const designLibraryView = async (paseo: { workspaces: { list(input: { sort?: unknown; page?: unknown }): Promise<{ entries: Array<{ id: string; name?: string | null; projectDisplayName?: string | null }>; pageInfo: { nextCursor?: string | null; hasMore: boolean } }> } }, filter?: "all" | "designs" | "reports"): Promise<{ designs: DesignLibraryEntryView[]; folders: Array<{ key: string; title?: string; note?: string; updatedAt?: string }>; attachedReports: AttachedReportSummary[] }> => {
    const [entries, boards, activeDesigns, reportDesigns, folderMeta] = await Promise.all([listDesigns(), store.readAll().catch(() => []), listActiveDesigns().catch(() => []), listReportDesigns().catch(() => []), readDesignFolders().catch(() => ({} as Record<string, { title?: string; note?: string; updatedAt?: string }>))]);
    const active = [...activeDesigns, ...reportDesigns];
    const metaFor = (folderKey: string): { folderTitle?: string; folderNote?: string } => {
      const meta = folderMeta[folderKey];
      return meta ? { ...(meta.title ? { folderTitle: meta.title } : {}), ...(meta.note ? { folderNote: meta.note } : {}) } : {};
    };
    const workspaceTitles = new Map<string, string>();
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const result = await paseo.workspaces.list({ sort: [{ key: "activity_at", direction: "desc" }], page: { limit: 200, ...(cursor ? { cursor } : {}) } });
        for (const workspace of result.entries) {
          const title = workspace.name?.trim() || workspace.projectDisplayName?.trim();
          if (title) workspaceTitles.set(workspace.id, title);
        }
        cursor = result.pageInfo.nextCursor ?? undefined;
        if (!result.pageInfo.hasMore || !cursor) break;
      }
    } catch { /* workspace titles are a nicety; folders fall back to the design title */ }
    const folderTitleFor = (key: string, workspaceIds: string[] | undefined, fallback: string, noteTitle?: string | null): string => {
      if (workspaceIds?.length) {
        for (const id of workspaceIds) { const title = workspaceTitles.get(id); if (title) return title; }
      }
      if (key.startsWith("ws-") && workspaceIds?.[0]) return workspaceIds[0];
      return noteTitle?.trim() || fallback;
    };
    const activeBySlug = new Map<string, (typeof active)[number]>();
    for (const entry of active) {
      if (active.filter(candidate => candidate.slug === entry.slug).length !== 1) continue;
      activeBySlug.set(entry.slug, entry);
    }
    const launchRecords = await launches.records().then(result => result.records).catch(() => []);
    const agentByNote = new Map<string, string>();
    const workspaceByNote = new Map<string, string>();
    const noteByAgent = new Map<string, string>();
    const noteByWorkspace = new Map<string, string>();
    const implAgentsByNote = new Map<string, Set<string>>();
    for (const record of [...launchRecords].sort((a, b) => a.at.localeCompare(b.at))) {
      if (record.itemId && record.agentId && !record.archivedAt) {
        agentByNote.set(record.itemId, record.agentId);
        noteByAgent.set(record.agentId, record.itemId);
        if (isImplementationStage(record.workflowStage)) {
          const set = implAgentsByNote.get(record.itemId) ?? new Set<string>();
          set.add(record.agentId);
          implAgentsByNote.set(record.itemId, set);
        }
      }
      if (record.itemId && record.workspaceId && !record.archivedAt) { workspaceByNote.set(record.itemId, record.workspaceId); noteByWorkspace.set(record.workspaceId, record.itemId); }
    }
    const notes = new Map<string, BoardItem>();
    for (const board of boards) {
      for (const item of board.items) {
        const previous = notes.get(item.id);
        if (!previous || (previous.deletedAt !== null && item.deletedAt === null)) notes.set(item.id, item);
      }
    }
    const root = designLibraryRoot();
    const snapshotted = new Set(entries.map(entry => `${entry.key}/${entry.slug}`));
    const viewForNote = (noteId: string | undefined, note: BoardItem | undefined) => ({
      archived: note ? note.deletedAt !== null || (note.kind === "task" && note.status === "done") : false,
      ...(noteId ? { noteId, agentId: agentByNote.get(noteId) ?? null, workspaceId: workspaceByNote.get(noteId) ?? null } : {}),
      ...(note ? { noteTitle: note.title } : {}),
      ...(note && note.poolId ? { poolId: note.poolId } : {}),
      ...(note && note.kind === "task" ? { taskStatus: note.status } : {}),
    });
    const refsOf = (artboards: Array<{ id: string; title: string; file: string; width?: number; height?: number; group?: string }>) =>
      artboards.map(artboard => ({ id: artboard.id, title: artboard.title, file: artboard.file,
        ...(artboard.width ? { width: artboard.width } : {}), ...(artboard.height ? { height: artboard.height } : {}),
        ...(artboard.group ? { group: artboard.group } : {}) }));
    const commentsOf = async (dir: string) => {
      const comments = await readDesignComments(dir).catch(() => []);
      return { ...(comments.length ? { comments } : {}), commentCount: comments.length };
    };
    const stateOf = async (dir: string) => readDesignState(dir).catch(() => null);
    const stateFields = (state: DesignStateSnapshot | null, noteId: string | undefined) => {
      if (!state) return {};
      return {
        lifecycleState: state.workflow.state,
        activeBaseline: state.workflow.activeBaseline,
        workingVersion: state.workflow.workingVersion,
        openDecisions: state.workflow.decisions.filter(decision => decision.status === "open").length,
        reportCount: state.reports.length,
        needsDevSync: needsDevSyncFor(state.workflow, [...(noteId ? implAgentsByNote.get(noteId) ?? [] : [])]),
      };
    };
    const attachedReports: AttachedReportSummary[] = [];
    const collectReports = (state: DesignStateSnapshot | null, base: { key: string; slug: string; title: string; noteId?: string; poolId?: string | null }) => {
      if (!state) return;
      for (const report of state.reports) {
        attachedReports.push({
          ...report,
          designKey: base.key,
          designSlug: base.slug,
          designTitle: base.title,
          ...(base.noteId ? { noteId: base.noteId } : {}),
          ...(base.poolId !== undefined ? { poolId: base.poolId } : {}),
        });
      }
    };
    const fromSnapshots = await Promise.all(entries.map(async entry => {
      let description: string | undefined;
      let artboards: string[] = [];
      let artboardRefs: DesignLibraryEntryView["artboardRefs"] = [];
      const designDir = path.join(root, entry.key, entry.slug);
      try {
        const manifest = await readDesignManifest(designDir);
        if (manifest.description) description = manifest.description;
        artboards = manifest.artboards.map(artboard => artboard.title);
        artboardRefs = refsOf(manifest.artboards);
      } catch { /* a folder without a readable manifest still lists by its slug and git metadata */ }
      const noteId = /^note-(.+)$/.exec(entry.key)?.[1];
      const state = await stateOf(designDir);
      const note = noteId ? notes.get(noteId) : undefined;
      collectReports(state, { key: entry.key, slug: entry.slug, title: entry.title, ...(noteId ? { noteId } : {}), ...(note?.poolId ? { poolId: note.poolId } : {}) });
      return {
        key: entry.key,
        slug: entry.slug,
        title: entry.title,
        ...(description ? { description } : {}),
        commit: entry.lastCommit ?? "",
        createdAt: entry.lastCommitAt ?? entry.updatedAt ?? "",
        ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
        ...(entry.key === REPORT_LIBRARY_KEY ? { kind: "report" as const } : {}),
        ...viewForNote(noteId, note),
        folderKey: activeBySlug.get(entry.slug)?.key ?? entry.key,
        folderTitle: activeBySlug.get(entry.slug)
          ? folderTitleFor(activeBySlug.get(entry.slug)!.key, activeBySlug.get(entry.slug)!.workspaceIds, entry.title, notes.get(noteId ?? "")?.title)
          : folderTitleFor(entry.key, undefined, entry.title, noteId ? notes.get(noteId)?.title : undefined),
        ...metaFor(activeBySlug.get(entry.slug)?.key ?? entry.key),
        artboards,
        artboardRefs,
        ...stateFields(state, noteId),
        ...(await commentsOf(designDir)),
      };
    }));
    // Live designs not yet published to the snapshot library are listed too, so the slideshow works before the first publish.
    // A workspace-keyed design belongs to the task whose launch ran in one of that folder's Spaces (or agents).
    const activeNote = (entry: (typeof active)[number]): string | undefined => {
      if (entry.noteId) return entry.noteId;
      for (const workspaceId of entry.workspaceIds ?? []) {
        const noteId = noteByWorkspace.get(workspaceId);
        if (noteId) return noteId;
      }
      for (const agentId of entry.agentIds ?? []) {
        const noteId = noteByAgent.get(agentId);
        if (noteId) return noteId;
      }
      return undefined;
    };
    const fromActive = await Promise.all(active.filter(entry => !snapshotted.has(`${entry.key}/${entry.slug}`)).map(async entry => {
      const noteId = activeNote(entry);
      const note = notes.get(noteId ?? "");
      const state = await stateOf(entry.dir);
      collectReports(state, { key: entry.key, slug: entry.slug, title: entry.title, ...(noteId ? { noteId } : {}), ...(note?.poolId ? { poolId: note.poolId } : {}) });
      return {
        key: entry.key,
        slug: entry.slug,
        title: entry.title,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.kind === "report" ? { kind: "report" as const } : {}),
        commit: "",
        createdAt: entry.updatedAt ?? "",
        ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
        ...viewForNote(noteId, note),
        folderKey: entry.kind === "report" ? REPORT_LIBRARY_KEY : entry.key,
        folderTitle: entry.kind === "report" ? t("designLibrary.reportsFolder") : folderTitleFor(entry.key, entry.workspaceIds, entry.title, note?.title),
        ...metaFor(entry.key),
        artboards: entry.artboards.map(artboard => artboard.title),
        artboardRefs: refsOf(entry.artboards),
        live: true,
        ...stateFields(state, noteId),
        ...(await commentsOf(entry.dir)),
      };
    }));
    const allDesigns = [...fromSnapshots, ...fromActive].sort((a, b) => (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt));
    const designs = filter === "designs"
      ? allDesigns.filter(design => design.kind !== "report" && design.key !== REPORT_LIBRARY_KEY)
      : filter === "reports"
        ? allDesigns.filter(design => design.kind === "report" || design.key === REPORT_LIBRARY_KEY)
        : allDesigns;
    attachedReports.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    const folders = Object.entries(folderMeta).map(([key, meta]) => ({ key, ...(meta.title ? { title: meta.title } : {}), ...(meta.note ? { note: meta.note } : {}), ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}) }));
    return { designs, folders, attachedReports };
  };
  const resolveDesignDir = async (key: string | undefined, slug: string): Promise<string> => {
    const root = designLibraryRoot();
    const inside = async (safeKey: string, safeSlug: string) => {
      const dir = path.join(root, safeKey, safeSlug);
      const info = await stat(dir).catch(() => null);
      if (!info?.isDirectory()) throw new Error(t("reportExport.errorDesignNotFound", { design: `${safeKey}/${safeSlug}` }));
      return dir;
    };
    if (key) return inside(assertSafeSegment(key, "key"), assertSafeSegment(slug, "slug"));
    const matches = (await listDesigns()).filter(entry => entry.slug === slug);
    if (!matches.length) throw new Error(t("reportExport.errorDesignNotFound", { design: slug }));
    if (matches.length > 1) throw new Error(t("reportExport.errorDesignAmbiguous", { design: slug }));
    return inside(matches[0]!.key, matches[0]!.slug);
  };
  handle(designLibraryListRpc, async ({ filter }, { paseo }) => designLibraryView(paseo as never, filter));
  handle(designLibraryArtboardRpc, async ({ key, slug, file }) => {
    const folder = await resolveDesignFolder(key, slug);
    if (!folder) throw new Error(t("reportExport.errorDesignNotFound", { design: `${key}/${slug}` }));
    const { html, artboard } = await readArtboardDocument(folder.dir, file);
    return { html, artboardId: artboard.id, title: artboard.title,
      ...(artboard.width ? { width: artboard.width } : {}), ...(artboard.height ? { height: artboard.height } : {}) };
  });
  handle(designLibraryFolderRpc, async ({ folderKey, title, note }) => updateDesignFolder(folderKey, {
    ...(title !== undefined ? { title } : {}), ...(note !== undefined ? { note } : {}),
  }));
  handle(designLibraryRenameRpc, async ({ key, slug, title }) => renameLibraryDesign(key, slug, title));
  handle(designLibraryCreateRpc, async ({ folderKey, title }) => createLibraryDesign(folderKey, title));
  handle(designLibraryCleanRpc, async ({ key, slug }) => {
    const result = await cleanDesign(key, slug);
    if (result.removed.length) {
      const root = reportRoot();
      const line = JSON.stringify({ at: new Date().toISOString(), key, ...(slug ? { slug } : {}), removed: result.removed, commit: result.commit });
      await mkdir(root, { recursive: true })
        .then(() => appendFile(path.join(root, "design-library-clean.log"), `${line}\n`, "utf8"))
        .catch(() => undefined);
    }
    return result;
  });
  handle(reportExportRpc, async (input, { paseo }) => {
    const precheck = precheckReportExport({
      scope: input.scope,
      ...(input.title ? { title: input.title } : {}),
      ...(input.include ? { include: input.include } : {}),
      confirmed: true,
    });
    if (!precheck.ok) throw new Error(t(precheck.code === "no-content" ? "reportExport.errorNoContent" : "reportExport.errorMissingDesign"));
    let request = precheck.request;
    if (request.scope === "design") {
      const designDir = await resolveDesignDir(request.key, request.slug ?? "");
      request = { ...request, designDir };
    }
    const root = reportRoot();
    const mode = input.mode ?? "lan";
    if (mode === "static") {
      const built = await buildExport(request, { root });
      const record = built.record;
      return {
        id: record.id,
        url: pathToFileURL(path.join(record.dir, "index.html")).href,
        title: record.title,
        dir: record.dir,
        createdAt: record.createdAt,
        snapshotAt: record.snapshotAt,
        shareId: record.shareId,
        host: record.host,
        port: record.port,
        status: record.status,
      };
    }
    if (mode === "remote") throw new Error(t("reportExport.errorRemoteUnavailable"));
    const cliPath = (await notesCliPath(paseo)) ?? undefined;
    const published = await publishReport({ root, request, ...(cliPath ? { cliPath } : {}), ...(input.local ? { local: true } : {}) });
    const record = await getExportRecord(published.id, { root });
    if (!record?.url) throw new Error(t("reportExport.errorRecordMissing"));
    return {
      id: record.id,
      url: record.url,
      title: record.title,
      dir: record.dir,
      createdAt: record.createdAt,
      snapshotAt: record.snapshotAt,
      shareId: record.shareId,
      host: record.host,
      port: record.port,
      status: record.status,
    };
  });
  handle(reportListRpc, async () => {
    const records = await listExportRecords({ root: reportRoot() });
    return { exports: records.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
  });
  handle(reportStopRpc, async ({ id }) => stopExport(id, { root: reportRoot() }));
  handle(bindableWorkspacesRpc, async (_input, { paseo }) => ({ workspaces: await launches.bindableWorkspaces(paseo) }));
  handle(bindWorkspaceRpc, (input, { paseo }) => launches.bind(input, paseo));
  handle(bindNewNoteRpc, (input, { paseo }) => launches.bindNew(input, paseo));
  handle(spaceDraftRpc, ({ agentId }, { paseo }) => launches.draftFromAgent(agentId, paseo));
  handle(unbindWorkspaceRpc, async ({ launchId }) => { await launches.unbind(launchId); return { ok: true as const }; });
  handle(launchesRpc, async ({ revision, itemId }, { paseo }) => {
    await launches.reclaimQueued(paseo).catch(() => undefined);
    const result = await launches.records(itemId ? { itemId, paseo } : {});
    return !itemId && revision === result.revision ? { unchanged: true as const, revision } : result;
  });
  handle(projectsRpc, async (_input, { paseo }) => ({ projects: boardProjects(await projects.list(paseo)) }));
  handle(readBoardRpc, async ({ projectId }) => store.read(projectId));
  handle(uploadMediaRpc, async ({ mime, data }) => ({ ref: await saveMedia(defaultStorageRoot(), mime, data) }));
  handle(uploadMediaPathRpc, async ({ path: file }) => ({ ref: await saveMediaFromPath(defaultStorageRoot(), file) }));
  handle(readMediaRpc, async ({ refs }) => ({ images: await readMediaList(defaultStorageRoot(), refs) }));
  handle(readFileRpc, ({ path }) => readFilePreview(path));
  handle(readDashboardRpc, (input, { paseo }) => dashboard.read(paseo, input.revision, input.refreshProjectIds));
  handle(readHistoryRpc, input => store.readHistory(input.projectId, input.itemId));
  handle(writeBoardRpc, async (input, { paseo }) => {
    const before = await store.read(input.projectId);
    const result = await store.write(input);
    const previous = before.items.find(item => item.id === result.itemId), current = result.board.items.find(item => item.id === result.itemId);
    if (current && previous && current.kind === "task") {
      if (!previous.deletedAt && current.deletedAt) lifecycle.scheduleDelete(current.id, paseo);
      else if (previous.deletedAt && !current.deletedAt) lifecycle.scheduleRestore(current.id, paseo);
      else if (!current.deletedAt && previous.status !== current.status) lifecycle.schedule(current.id, current.status, paseo);
    }
    // A new card was already saved from local inference; the agent refines it afterwards, off this request.
    if (current && input.operation.type === "create" && input.operation.organize) {
      const scope: OrganizeScope = { title: false, workType: false, priority: false, tags: false, pool: false, ...input.operation.organize };
      organizer.schedule({ projectId: input.projectId, itemId: current.id, scope, analyze: async () => {
        const library = await taxonomy.read(await legacyPools(paseo));
        return new AnalyzeService(paseo, undefined, () => analysisAgent(paseo, input.projectId), analysisPrompt).analyze({
          projectId: input.projectId, itemId: current.id, body: current.body, title: current.title, kind: current.kind,
          pools: library.pools.map(({ id, name }) => ({ id, name })),
          knownTags: [...new Set(before.items.flatMap(item => item.tags ?? []))],
        });
      } });
    }
    return result;
  });
  return async () => {
    stopCanvasHook();
    for (const off of stopHooks.splice(0)) { try { off(); } catch { /* already released */ } }
    for (const off of agentWatchers.values()) { try { off(); } catch { /* already released */ } }
    agentWatchers.clear();
    locales.dispose(); await lifecycle.stop(); deferred.stop(); organizer.stop(); await launches.stop(); projects.stop();
    // Commits still waiting out their debounce would otherwise be lost when the plugin unloads.
    await flushCanvasDesigns().catch(() => undefined);
    await flushRegistry().catch(() => undefined);
  };
}
