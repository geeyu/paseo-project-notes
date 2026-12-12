import { createLocaleService } from "./server/i18n-server";
import { BUILTIN_CATALOGS } from "./server/locales";
import { registerClientChunks } from "./server/ui-chunk";
import { join } from "node:path";
import type { PluginHandlerContext, PluginServerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import { z } from "zod";
import { BoardStore } from "./server/store";
import { defaultStorageRoot } from "./server/store";
import { readMediaList, saveMedia, saveMediaFromPath } from "./server/media";
import { readFilePreview } from "./server/files";
import { readFileRpc } from "./shared/files";
import { readTaxonomyRpc, writeTaxonomyRpc } from "./shared/taxonomy";
import { TaxonomyStore, applyTaxonomyOperation } from "./server/taxonomy";
import { t } from "./shared/text";
import { fieldsFor, listWorkitems, mappedItem, readConfig, statusOf, syncedFields } from "./server/projex";
import { projexPreviewRpc, projexStatusRpc, projexSyncRpc } from "./shared/projex";
import type { ProjexWorkItem } from "./shared/projex";
import { DashboardService, ProjectDirectory, boardProjects } from "./server/dashboard";
import { INBOX_PROJECT_ID, projectsRpc, readBoardRpc, readDashboardRpc, readHistoryRpc, readMediaRpc, uploadMediaPathRpc, uploadMediaRpc, writeBoardRpc } from "./shared/board";
import { LaunchService, loadLaunchOptions } from "./server/launch";
import { AnalyzeService } from "./server/analyze";
import { AutoOrganizer, type OrganizeScope } from "./server/auto-organize";
import { analyzeRpc } from "./shared/analyze";
import { chooseRepoId, noteLaunchInput, notesCliPath, orchestrationInput } from "./server/orchestrate";
import { TaskLifecycle } from "./server/lifecycle";
import { lifecycleSettings } from "./shared/lifecycle";
import { bindableWorkspacesRpc, bindNewNoteRpc, bindWorkspaceRpc, designStatusRpc, launchesRpc, spaceDraftRpc, launchOptionsRpc, launchRpc, launchStatusRpc, orchestrateRpc, unbindWorkspaceRpc, workspaceNoteRpc } from "./shared/launch";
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

export default function contribute(server: PluginServerContext) {
  const locales = createLocaleService(server, { pluginId: "project-notes", builtins: BUILTIN_CATALOGS });
  const store = new BoardStore();
  const projects = new ProjectDirectory();
  const dashboard = new DashboardService(store, projects);
  const taxonomy = new TaxonomyStore();
  const launches = new LaunchService(store, projects);
  const designs = new DesignStatusService();
  const lifecycleState = typeof server.registerSettings === "function" ? server.registerSettings(lifecycleSettings) : null;
  const lifecycle = new TaskLifecycle(launches, async () => {
    const state = lifecycleState ? await lifecycleState.read() : null;
    return state?.status === "ready" ? state.values : { archiveOnDone: true, restoreOnReopen: true };
  });
  const composer = new ComposerLibrary(store, projects);
  // One ledger for every prompt sent to an existing agent, sent now or queued for 「等这一轮结束再发」, in one file beside
  // the boards, kept across reloads. It plans a send now again from the daemon's provider config. After a reload it has
  // no daemon API until a call brings one, so every handler hands it over and delivery resumes with the next board or
  // picker read.
  const deferred = new DeferredSend({ file: join(daemonHome(), "plugin-data", "project-notes", "deferred-send.json"), capabilities: readSendCapabilities });
  const organizer = new AutoOrganizer(store);
  // A heterogeneous passthrough: every handler observes the deferred-send ledger before running.
  function handle<I extends z.ZodType, O extends z.ZodType>(contract: PluginRpcContract<I, O>, handler: (input: z.output<I>, context: PluginHandlerContext) => z.input<O> | Promise<z.input<O>>): void;
  function handle<I extends z.ZodType, E extends z.ZodType>(contract: PluginSubscriptionContract<I, E>, handler: (input: z.output<I>, context: PluginSubscriptionContext<z.input<E>>) => void | Promise<void>): void;
  function handle(contract: PluginRpcContract<z.ZodType, z.ZodType> | PluginSubscriptionContract<z.ZodType, z.ZodType>, handler: (input: never, context: never) => unknown): void {
    if ("event" in contract) server.handle(contract, (input, context) => { deferred.use(context?.paseo); return handler(input as never, context as never) as void | Promise<void>; });
    else server.handle(contract, (input, context) => { deferred.use(context?.paseo); return handler(input as never, context as never) as never; });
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
  handle(writeTaxonomyRpc, async (input, { paseo }) => {
    const current = await taxonomy.read(await legacyPools(paseo));
    const operation = input.operation;
    if (operation.type === "pool.delete") {
      const boards = await store.readAll();
      const used = boards.some(board => board.items.some(item => item.deletedAt === null && (item.poolId ?? item.projectId) === operation.id));
      if (used) throw new Error(t("tree.poolInUse"));
    }
    return taxonomy.write(current.revision, value => applyTaxonomyOperation(value, operation));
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
  handle(analyzeRpc, (input, { paseo }) => new AnalyzeService(paseo, undefined, () => analysisAgent(paseo, input.projectId)).analyze(input));
  handle(launchRpc, (input, { paseo }) => launches.start(input, paseo));
  handle(orchestrateRpc, async (input, { paseo }) => {
    const board = await store.read(input.sourceProjectId);
    const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
    if (!note) throw new Error(t("serverLaunch.noteMissing"));
    // A subtask tells its new session what the parent asks for; a parent already in the trash contributes nothing.
    const parent = note.parentId ? board.items.find(item => item.id === note.parentId && !item.deletedAt) ?? null : null;
    const listed = await projects.list(paseo);
    const valid = new Set(listed.map(project => project.projectId));
    // The taxonomy file already exists once the board is open; reading it directly avoids scanning every board on a start.
    const pool = (await taxonomy.read()).pools.find(value => value.id === (note.poolId ?? note.projectId));
    // Explicit choice, then the note's own repository, then the pool's bound order, then the old board id, then the
    // first Paseo project: starting a note never opens a picker to satisfy a missing setting.
    const repoId = chooseRepoId([input.repoId, note.repoId, ...(pool?.repoIds ?? []), input.projectId, listed[0]?.projectId], valid);
    if (!repoId) throw new Error(t("serverLaunch.projectMissing"));
    const options = await loadLaunchOptions(paseo, repoId, async () => listed);
    return launches.start(note.kind === "task"
      ? orchestrationInput(input, note, options, await notesCliPath(paseo), parent)
      : noteLaunchInput(input, note, options), paseo);
  });
  handle(launchStatusRpc, (input, { paseo }) => launches.status(input.launchId, paseo));
  handle(designStatusRpc, ({ itemIds }) => designs.status(itemIds));
  handle(bindableWorkspacesRpc, async (_input, { paseo }) => ({ workspaces: await launches.bindableWorkspaces(paseo) }));
  handle(bindWorkspaceRpc, (input, { paseo }) => launches.bind(input, paseo));
  handle(bindNewNoteRpc, (input, { paseo }) => launches.bindNew(input, paseo));
  handle(spaceDraftRpc, ({ agentId }, { paseo }) => launches.draftFromAgent(agentId, paseo));
  handle(unbindWorkspaceRpc, async ({ launchId }) => { await launches.unbind(launchId); return { ok: true as const }; });
  handle(launchesRpc, async ({ revision, itemId }, { paseo }) => {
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
  // 云效 Projex: read-only against the source system. Credentials come from the daemon environment, never from disk.
  handle(projexStatusRpc, async () => statusOf());
  handle(projexPreviewRpc, async () => {
    const config = readConfig();
    if (!config) return { configured: false, items: [], message: statusOf().message };
    try {
      return { configured: true, items: await listWorkitems(config) };
    } catch (error) {
      return { configured: true, items: [], message: error instanceof Error ? error.message : String(error) };
    }
  });
  handle(projexSyncRpc, async ({ projectId, workitemIds }) => {
    const config = readConfig();
    const empty = { created: 0, updated: 0, kept: 0, skipped: 0 };
    if (!config) return { configured: false, ...empty, message: statusOf().message };
    let items: ProjexWorkItem[];
    try {
      items = await listWorkitems(config, 200);
    } catch (error) {
      return { configured: true, ...empty, message: error instanceof Error ? error.message : String(error) };
    }
    const wanted = workitemIds ? new Set(workitemIds) : null;
    const counts = { ...empty };
    let board = await store.read(projectId);
    for (const item of items) {
      if (wanted && !wanted.has(item.workitemId)) continue;
      const existing = mappedItem(board.items, item.workitemId);
      const requestId = `projex-${item.workitemId}-${item.source.syncedAt ?? ""}`.slice(0, 160);
      if (!existing) {
        const result = await store.write({ projectId, requestId, operation: { type: "create", fields: fieldsFor(item) } });
        board = result.board; counts.created++;
        continue;
      }
      if (existing.deletedAt) { counts.skipped++; continue; }
      const fields = syncedFields(existing, item);
      if (!fields) { counts.kept++; continue; }
      if (Object.keys(fields).length === 1) { counts.updated++; continue; }
      const result = await store.write({ projectId, requestId, operation: { type: "update", id: existing.id, expectedRevision: existing.revision, fields } });
      board = result.board; counts.updated++;
    }
    return { configured: true, ...counts };
  });
  handle(writeBoardRpc, async (input, { paseo }) => {
    const before = await store.read(input.projectId);
    const result = await store.write(input);
    const previous = before.items.find(item => item.id === result.itemId), current = result.board.items.find(item => item.id === result.itemId);
    if (current && previous && previous.status !== current.status && current.kind === "task") lifecycle.schedule(current.id, current.status, paseo);
    // A new card was already saved from local inference; the agent refines it afterwards, off this request.
    if (current && input.operation.type === "create" && input.operation.organize) {
      const scope: OrganizeScope = { title: false, workType: false, priority: false, tags: false, pool: false, module: false, ...input.operation.organize };
      organizer.schedule({ projectId: input.projectId, itemId: current.id, scope, analyze: async () => {
        const library = await taxonomy.read(await legacyPools(paseo));
        return new AnalyzeService(paseo, undefined, () => analysisAgent(paseo, input.projectId)).analyze({
          projectId: input.projectId, itemId: current.id, body: current.body, title: current.title, kind: current.kind,
          pools: library.pools.map(({ id, name }) => ({ id, name })), modules: library.modules.map(({ id, poolId, name }) => ({ id, poolId, name })),
          knownTags: [...new Set(before.items.flatMap(item => item.tags ?? []))],
        });
      } });
    }
    return result;
  });
  return async () => { locales.dispose(); await lifecycle.stop(); deferred.stop(); organizer.stop(); await launches.stop(); projects.stop(); };
}
