import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path, { join } from "node:path";
import { createLocaleService } from "./server/i18n-server";
import { BUILTIN_CATALOGS } from "./server/locales";
import { registerClientChunks } from "./server/ui-chunk";
import type { PluginHandlerContext, PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import type { PaseoAgentListResult } from "@getpaseo/client";
import { z } from "zod";
import { BoardStore } from "./server/store";
import { defaultStorageRoot } from "./server/store";
import { readMediaList, saveMedia, saveMediaFromPath } from "./server/media";
import { readFilePreview } from "./server/files";
import { fileReferences, readFileRpc } from "./shared/files";
import { readTaxonomyRpc, writeTaxonomyRpc } from "./shared/taxonomy";
import { TaxonomyStore, applyTaxonomyOperation } from "./server/taxonomy";
import { t } from "./shared/text";
import { DashboardService, ProjectDirectory, boardProjects } from "./server/dashboard";
import { INBOX_PROJECT_ID, projectsRpc, readBoardRpc, readDashboardRpc, readHistoryRpc, readMediaRpc, uploadMediaPathRpc, uploadMediaRpc, writeBoardRpc } from "./shared/board";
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
import { daemonHome, readSendCapabilities } from "./server/steerable-providers";
import { QuickPrompts } from "./server/quick";
import { quickSendRpc } from "./shared/quick-send";
import { quickNoteRpc, quickSettings } from "./shared/quick-settings";
import { designLibraryArtboardRpc, designLibraryCleanRpc, designLibraryCreateRpc, designLibraryFolderRpc, designLibraryListRpc, designLibraryRenameRpc, designLibraryStartDesignRpc, designLibraryUpdateMetaRpc, reportExportRpc, reportListRpc, reportShareConfigRpc, reportStopRpc } from "./shared/report-rpc";
import { cleanDesign, createLibraryDesign, readArtboardDocument, renameLibraryDesign, resolveDesignFolder, updateDesignFolder, updateDesignKeyMeta, updateDesignMeta } from "./server/design-library";
import { launchSuffix } from "./server/spaces";
import { listExportRecords, reportRoot, stopExport } from "./server/report";
import { listShareHostCandidates, readReportServerState, readShareConfig, rebindHubForConfig, stopHubProcess, writeShareConfig } from "./server/report-server";
import { registerHandlers as registerCanvasHandlers } from "./server/canvas/handlers";
import { designKeyFor, isInitializedForWorkspace, keyFromDirectory } from "./server/canvas/paths";
import { designKeyFromLabels } from "./server/canvas/repo";
import { createDesignTools } from "./server/canvas/tools";
import { ENABLED_LABEL } from "./shared/canvas/prompts";
import { buildDesignLibraryView } from "./server/design-library-view";
import { createTaxonomyHelpers } from "./server/taxonomy-helpers";
import { runReportExport } from "./server/report-export-service";
import { createAgentWatcher } from "./server/agent-wake";

/** Stops the recorded share hub after verifying its identity; exported for unload/cleanup tests. */
export function disposeReportHub(): Promise<void> {
  return stopHubProcess(reportRoot()).catch(() => undefined);
}

let beforeExitHooked = false;

function ensureBeforeExitHook(): void {
  if (beforeExitHooked) return;
  beforeExitHooked = true;
  process.once("beforeExit", () => { void disposeReportHub(); });
}

export default function contribute(server: PluginServerContext) {
  // The design canvas lives in this plugin: its RPCs serve both the design page here and agents' tools.
  const canvasTools = createDesignTools();
  const stopCanvasHook = typeof server.addHook === "function" ? server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive") return;
    const designKey = designKeyFromLabels(request.labels) ?? designKeyFor(request.cwd) ?? undefined;
    if (request.labels[ENABLED_LABEL] !== "true" && !(await isInitializedForWorkspace(request.cwd, designKey))) return;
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
  const designs = new DesignStatusService({ noteLaunchRecords: async () => (await launches.records()).records });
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
  registerCanvasHandlers(server, undefined, {
    launchRecords: async () => (await launches.records()).records,
    listActiveAgentIds: paseo => listActiveAgentIds(paseo as PluginHandlerContext["paseo"]),
    deferredSend: deferred,
  });
  const organizer = new AutoOrganizer(store);
  const wake = createAgentWatcher(launches);
  const stopHooks = wake.attach(server);
  const { watchAgents } = wake;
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
  const { legacyPools, removeUnusedSpaces } = createTaxonomyHelpers({ store, projects, workflows, launches, spaces });
  handle(readTaxonomyRpc, async (_input, { paseo }) => taxonomy.read(await legacyPools(paseo)));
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
  // 自动整理: local inference answers at once; a background agent may refine it and is archived after one turn.
  const analysisAgent = (paseo: PluginHandlerContext["paseo"], projectId: string) => resolveAnalysisAgent(paseo, () => projects.list(paseo), projectId);
  const listActiveAgentIds = async (paseo: PluginHandlerContext["paseo"]): Promise<Set<string> | null> => {
    try {
      const ids = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < 50; page += 1) {
        const result: PaseoAgentListResult = await paseo.agents.list({
          filter: { includeArchived: false },
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const entry of result.entries) if (!entry.agent.archivedAt) ids.add(entry.agent.id);
        const next = result.pageInfo?.nextCursor ?? null;
        if (!next || result.pageInfo?.hasMore === false) break;
        cursor = next;
      }
      return ids;
    } catch { return null; }
  };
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
  handle(designStatusRpc, async ({ itemIds }, { paseo }) => designs.status(itemIds, { activeAgentIds: await listActiveAgentIds(paseo) }));
  handle(designLibraryListRpc, async ({ filter }, { paseo }) => buildDesignLibraryView({
    readBoards: () => store.readAll(),
    readLaunchRecords: () => launches.records(),
    listActiveAgentIds: () => listActiveAgentIds(paseo),
    readPools: async () => (await taxonomy.read()).pools.map(pool => ({ id: pool.id, name: pool.name })),
  }, filter));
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
  handle(designLibraryUpdateMetaRpc, async ({ key, slug, poolId, noteId, title }) => {
    const renamed = title !== undefined ? await renameLibraryDesign(key, slug, title) : null;
    const meta = await updateDesignMeta(key, slug, {
      ...(poolId !== undefined ? { poolId } : {}),
      ...(noteId !== undefined ? { noteId } : {}),
    });
    return { key, slug, ...(renamed ? { title: renamed.title } : {}), ...meta };
  });
  handle(designLibraryStartDesignRpc, async ({ brief, poolId, noteId, profileId }, { paseo }) => {
    const launchId = `design-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    if (noteId) {
      const boards = await store.readAll();
      const note = boards.flatMap(board => board.items).find(item => item.id === noteId && !item.deletedAt);
      if (!note) throw new Error(t("serverLaunch.noteMissing"));
      const accepted = await orchestrateNote({
        launchId, sourceProjectId: note.projectId, itemId: note.id, projectId: note.projectId,
        ...(profileId ? { profileId } : {}), workflow: "design-first", brief,
      }, paseo);
      const settled = await waitForLaunch(launchId, paseo);
      if (settled.stage === "rejected" || settled.stage === "uncertain") throw new Error(settled.error ?? `设计启动失败：${settled.stage}`); // i18n-ignore
      return { agentId: settled.agentId ?? accepted.agentId ?? null, workspaceId: settled.workspaceId ?? accepted.workspaceId ?? null, noteId: note.id };
    }
    const listed = await projects.list(paseo).catch(() => []);
    const valid = new Set(listed.map(project => project.projectId));
    const library = await taxonomy.read().catch(() => null);
    const pool = poolId ? library?.pools.find(value => value.id === poolId) : undefined;
    const repoId = resolveNoteRepoId({
      poolRepoIds: pool?.repoIds ?? [], firstProjectId: listed[0]?.projectId,
    }, valid);
    if (!repoId) throw new Error("没有可用的代码仓库，无法开始新设计"); // i18n-ignore
    const options = await loadLaunchOptions(paseo, repoId, async () => listed);
    const project = options.project;
    if (!project) throw new Error("没有可用的代码仓库，无法开始新设计"); // i18n-ignore
    const explicit = profileId ? options.agents.find(agent => agent.id === profileId) : undefined;
    const providerReady = (agent: { provider: string }) => options.providers.some(provider => provider.id === agent.provider && provider.status === "ready" && provider.models.length > 0);
    if (profileId && (!explicit || !providerReady(explicit))) throw new Error(`Agent 配置不可用或未就绪：${profileId}`); // i18n-ignore
    const preset = explicit ?? options.agents.find(providerReady) ?? null;
    if (!preset) throw new Error("没有就绪的 Agent 配置，无法开始新设计"); // i18n-ignore
    const provider = options.providers.find(value => value.id === preset.provider && value.status === "ready" && value.models.length > 0);
    if (!provider) throw new Error("没有就绪的 Agent 配置，无法开始新设计"); // i18n-ignore
    const model = provider.models.find(value => value.id === preset.model) ?? provider.models.find(value => value.isDefault) ?? provider.models[0]!;
    const modeId = preset.modeId ?? provider.defaultModeId;
    const thinkingOptionId = model.thinkingOptions.some(value => value.id === preset.thinkingOptionId) ? preset.thinkingOptionId : model.defaultThinkingOptionId;
    const presetMeta = await agentPresets(paseo).then(list => list.find(agent => agent.id === preset.id)).catch(() => undefined);
    const suffix = launchSuffix(launchId);
    const title = `设计：${brief.trim().slice(0, 40)}`; // i18n-ignore
    const workspace = await paseo.workspaces.create({
      idempotencyKey: `project-notes:${launchId}:workspace`,
      title,
      source: project.kind === "git"
        ? { kind: "worktree", projectId: project.id, cwd: project.path, action: "branch-off", branchName: `design/${suffix}`, worktreeSlug: `design-${suffix}` }
        : { kind: "directory", projectId: project.id, path: project.path },
    });
    if (poolId) {
      // The design folder for this workspace is keyed by its directory; record the pool there before the agent creates any slug.
      const directory = workspace.directory ?? workspace.current()?.workspaceDirectory ?? null;
      if (directory) await updateDesignKeyMeta(keyFromDirectory(directory), { poolId });
      await workspace.setMetadata({ "project-notes.poolId": poolId }).catch(() => undefined);
    }
    const agent = await paseo.workspaces.ref(workspace.id).agents.create({
      idempotencyKey: `project-notes:${launchId}:agent`,
      config: {
        provider: `${provider.id}/${model.id}`,
        ...(modeId ? { modeId } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(presetMeta?.featureValues ? { featureValues: presetMeta.featureValues } : {}),
      },
      title,
      autoArchive: false,
      labels: { [ENABLED_LABEL]: "true" },
      prompt: `请使用设计画布工具（design_create 等）完成以下新设计，并调用 design_check 检查：\n\n${brief.trim()}`, // i18n-ignore
    });
    return { agentId: agent.id, workspaceId: workspace.id };
  });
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
  handle(reportExportRpc, (input, { paseo }) => runReportExport(input, { paseo, cliPath: notesCliPath }));
  handle(reportListRpc, async () => {
    const root = reportRoot();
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
  handle(bindWorkspaceRpc, (input, { paseo }) => launches.bind(input, paseo));
  handle(bindNewNoteRpc, (input, { paseo }) => launches.bindNew(input, paseo));
  handle(spaceDraftRpc, async ({ agentId }, { paseo }) => {
    const library = await taxonomy.read(await legacyPools(paseo)).catch(() => null);
    const pools = library?.pools.map(({ id, name }) => ({ id, name })) ?? [];
    return launches.draftFromAgent(agentId, paseo, {
      pools,
      analyze: input => new AnalyzeService(paseo, undefined, () => analysisAgent(paseo, INBOX_PROJECT_ID), analysisPrompt).analyze(input, 6_000),
    });
  });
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
    const result = await store.write(input);
    const previous = before.items.find(item => item.id === result.itemId), current = result.board.items.find(item => item.id === result.itemId);
    if (current && previous && current.kind === "task") {
      if (!previous.deletedAt && current.deletedAt) lifecycle.scheduleDelete(current.id, paseo);
      else if (previous.deletedAt && !current.deletedAt) lifecycle.scheduleRestore(current.id, paseo);
      else if (!current.deletedAt && previous.status !== current.status) lifecycle.schedule(current.id, current.status, paseo);
    }
    // A new card was already saved from local inference; the agent refines it afterwards, off this request.
    if (current && input.operation.type === "create" && input.operation.organize) {
      const scope: OrganizeScope = { title: false, workType: false, priority: false, pool: false, ...input.operation.organize };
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
  ensureBeforeExitHook();
  const stopReportHub = () => disposeReportHub();
  return async () => {
    stopCanvasHook();
    for (const off of stopHooks.splice(0)) { try { off(); } catch { /* already released */ } }
    wake.stop();
    await locales.ready.catch(() => undefined);
    locales.dispose(); await lifecycle.stop(); deferred.stop(); organizer.stop(); await launches.stop(); projects.stop();
    await stopReportHub();
  };
}
