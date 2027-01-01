import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  INBOX_PROJECT_ID,
  projectsRpc,
  readDashboardRpc,
  readHistoryRpc,
  readMediaRpc,
  readTaskContextRpc,
  searchItemsRpc,
  uploadMediaPathRpc,
  uploadMediaRpc,
  writeBoardRpc,
} from "../../shared/board";
import { composerAttachmentsRpc, composerCapabilitiesRpc, composerSearchRpc, notesDeferred } from "../../shared/composer";
import { effectiveItemPoolId } from "../../shared/display-labels";
import { promptEnvironmentRpc } from "../../shared/enhance";
import {
  NO_REPO_ID,
  bindNewNoteRpc,
  bindWorkspaceRpc,
  bindableWorkspacesRpc,
  cancelQueuedRpc,
  launchOptionsRpc,
  launchRpc,
  launchStatusRpc,
  launchesRpc,
  orchestrateRpc,
  restoreLaunchRpc,
  spaceDraftRpc,
  unbindWorkspaceRpc,
  workspaceNoteRpc,
} from "../../shared/launch";
import { promptsReadRpc, promptsWriteRpc } from "../../shared/prompts";
import { quickSendRpc } from "../../shared/quick-send";
import { quickNoteRpc } from "../../shared/quick-settings";
import type { BoardItem } from "../../shared/schema";
import { readTaxonomyRpc, writeTaxonomyRpc } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import { workflowsReadRpc } from "../../shared/workflows";
import { AnalyzeService } from "../analyze";
import { keyFromDirectory } from "../canvas/paths";
import { workspaceRoot } from "../canvas/workspace";
import { boardProjects } from "../dashboard";
import { probeProject } from "../enhance";
import { loadLaunchOptions } from "../launch";
import { readMediaList, saveMedia, saveMediaFromPath } from "../media";
import { readSendCapabilitiesFromPaseo } from "../steerable-providers";
import { defaultStorageRoot } from "../store";
import type { PluginContainer } from "./container";

/**
 * Registers board, task, media, files, taxonomy, prompts, quick-send, composer,
 * deferred-send, launch, workspace-binding, workflows, and enhance RPCs.
 */
export function registerBoardRpcs(container: PluginContainer): void {
  const {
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
    stateBus,
    launches,
    designs,
    workspaceTitles,
    spaceContextProjection,
    taskService,
    poolService,
    composer,
    deferred,
    quick,
    trackedWorkspaces,
    latestAgentOf,
    trackWorkspace,
    syncSpaceTaskStats,
    listActiveAgentIds,
    analysisAgent,
    analysisPrompt,
    availableProfiles,
    orchestrateNote,
    waitForLaunch,
    legacyPools,
  } = container;

  const emitBoardState = (
    targets: string | readonly string[],
    kind: "board" | "launch" | "link" | "prompt" | "taxonomy",
    meta?: { originRequestId?: string; totals?: Record<string, number> },
  ): void => {
    const workspaceIds = Array.isArray(targets) ? [...targets] : [targets];
    stateBus.emit(workspaceIds, kind, meta);
  };

  handle(promptsReadRpc, input => promptStore.read({ includeDeleted: input.includeDeleted }));
  handle(promptsWriteRpc, async input => {
    const result = await promptStore.write(input);
    emitBoardState("*", "prompt");
    return result;
  });

  handle(readTaxonomyRpc, async (_input, { paseo }) => taxonomy.read(() => legacyPools(paseo)));
  handle(writeTaxonomyRpc, async (input, { paseo }) =>
    poolService.applyTaxonomyWrite({
      expectedRevision: input.expectedRevision,
      operation: input.operation,
      legacyPools: () => legacyPools(paseo),
      loadRepos: async () => (await projects.list(paseo).catch(() => [])).map(project => ({ id: project.projectId })),
      paseo,
    }),
  );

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
  handle(launchRpc, async (input, { paseo }) => {
    const board = await store.read(input.sourceProjectId);
    const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
    const library = await taxonomy.read().catch(() => null);
    const notePoolId = note ? effectiveItemPoolId(note) : null;
    const pool = notePoolId && library ? library.pools.find(value => value.id === notePoolId) : undefined;
    return launches.start({
      ...input,
      ...(input.poolId !== undefined ? {} : { poolId: notePoolId ?? undefined }),
      ...(input.poolName !== undefined ? {} : { poolName: pool?.name }),
    }, paseo);
  });
  handle(orchestrateRpc, (input, { paseo }) => orchestrateNote(input, paseo));
  handle(launchStatusRpc, async (input, { paseo }) => {
    await launches.reclaimQueued(paseo).catch(() => undefined);
    return launches.status(input.launchId, paseo);
  });
  handle(restoreLaunchRpc, async (input, { paseo }) => {
    const restored = await launches.restoreArchived(input);
    if (restored.restored) {
      if (restored.workspaceId) {
        trackWorkspace(restored.workspaceId, restored.agentId);
        emitBoardState([restored.workspaceId, "*"], "launch");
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
      emitBoardState([settled.workspaceId, "*"], "launch");
      syncSpaceTaskStats(paseo, settled.workspaceId);
    }
    return { mode: "restarted" as const, agentId: settled.agentId ?? null, workspaceId: settled.workspaceId ?? null };
  });
  handle(cancelQueuedRpc, async ({ launchId }) => {
    const existing = await launches.getRecordByLaunchId(launchId).catch(() => null);
    await launches.cancelQueued(launchId);
    emitBoardState(existing?.workspaceId ? [existing.workspaceId, "*"] : "*", "launch");
    return { ok: true as const };
  });

  handle(bindableWorkspacesRpc, async (_input, { paseo }) => {
    const [spacesFile, linkIdx, launchRes] = await Promise.all([
      spaces.read().catch(() => ({ entries: {} as Record<string, { workspaceId: string; state: string }> })),
      links.snapshotIndex().catch(() => null),
      launches.records().catch(() => ({ records: [] as Array<{ workspaceId: string | null; agentId: string | null; archivedAt: string | null }> })),
    ]);
    const candidateWs = new Set<string>(trackedWorkspaces.keys());
    const agentHints = new Map<string, string>();
    for (const [wsId, entry] of trackedWorkspaces.entries()) {
      if (entry.latestAgentId) agentHints.set(wsId, entry.latestAgentId);
    }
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
    const resolvedAgentId = input.agentId ?? latestAgentOf(input.workspaceId) ?? undefined;
    const res = await launches.bind(
      resolvedAgentId ? { ...input, agentId: resolvedAgentId } : input,
      paseo,
    );
    emitBoardState([input.workspaceId, "*"], "launch");
    syncSpaceTaskStats(paseo, input.workspaceId);
    return res;
  });
  handle(bindNewNoteRpc, async (input, { paseo }) => {
    trackWorkspace(input.workspaceId, input.agentId);
    const resolvedAgentId = input.agentId ?? latestAgentOf(input.workspaceId) ?? undefined;
    const res = await launches.bindNew(
      resolvedAgentId ? { ...input, agentId: resolvedAgentId } : input,
      paseo,
    );
    emitBoardState([input.workspaceId, "*"], "launch");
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
    emitBoardState(workspaceId ? [workspaceId, "*"] : "*", "launch");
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
  handle(readDashboardRpc, (input, { paseo }) =>
    dashboard.read(paseo, input.revision, input.refreshProjectIds, {
      projection: input.projection,
      includeTrash: input.includeTrash,
    }),
  );
  handle(searchItemsRpc, async (input, { paseo }) => {
    const scope = await store.prepareSearchScope(INBOX_PROJECT_ID, false);
    const eligibleProjectIds = input.projectId
      ? scope.eligibleProjectIds.filter(id => id === input.projectId)
      : scope.eligibleProjectIds;
    if (eligibleProjectIds.length === 0) return { ids: [] };
    const listed = await projects.listStaleWhileRevalidate(paseo).catch(() => []);
    const projectNames = new Map<string, string>(listed.map(p => [p.projectId, p.projectDisplayName]));
    projectNames.set(INBOX_PROJECT_ID, t("serverStore.inbox"));
    const { matches } = await store.searchItems({
      query: input.query,
      eligibleProjectIds,
      promptsOnly: false,
      projectNames,
      fallbackProjectName: t("serverStore.removedProject"),
    });
    const limit = input.limit ?? 100;
    const sorted = matches
      .filter(entry => entry.item.kind !== "prompt")
      .sort((a, b) => a.rank - b.rank || b.item.updatedAt.localeCompare(a.item.updatedAt));
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of sorted) {
      if (seen.has(entry.item.id)) continue;
      seen.add(entry.item.id);
      ids.push(entry.item.id);
      if (ids.length >= limit) break;
    }
    return { ids };
  });

  handle(readTaskContextRpc, async ({ itemId }, { paseo }) => {
    const context = await spaceContextProjection.loadTaskContext({
      itemId,
      paseo,
      boards: store,
      links,
      launches,
      taxonomy,
      spaces,
      hostGateway,
      workspaceTitles,
      listActiveAgentIds: (host, candidateIds) => listActiveAgentIds(host as typeof paseo, candidateIds),
      latestAgentOf,
    });
    const summaries = context.summaries ?? (
      context.task
        ? await store.listSummaries(context.task.id, {
            fallbackAutoSummary: context.task.autoSummary ?? null,
            fallbackUpdatedAt: context.task.updatedAt,
            fallbackSnapshot: context.task.snapshot ?? null,
          })
        : []
    );
    return { ...context, summaries };
  });

  handle(readHistoryRpc, input => store.readHistory(input.projectId, input.itemId));
  handle(writeBoardRpc, async (input, { paseo }) => {
    const compactRequested = input.compactResponse === true;
    const result = await taskService.writeBoard(input, {
      deriveUserLocks: true,
      clearAutoTransitionOnStatus: true,
      compact: compactRequested,
      paseo,
      originRequestId: input.requestId,
    });
    const current = result.item;
    if (compactRequested) {
      // Align VIEW_KEY with the client's default summary dashboard subscription (`summary:0`) so local writes
      // advance `revision` directly instead of triggering a forced full reload on the next delta read.
      const dashboardRevision = await dashboard
        .currentRevision(paseo, { projection: "summary", includeTrash: false })
        .catch(() => undefined);
      return {
        compact: true,
        board: {
          projectId: input.projectId,
          revision: result.board.revision,
          items: current ? [current] : [],
        },
        item: current,
        ...(input.operation.type === "purge" ? { deletedItemId: result.itemId } : {}),
        itemId: result.itemId,
        replayed: result.replayed,
        boardRevision: result.board.revision,
        ...(dashboardRevision ? { dashboardRevision } : {}),
      };
    }
    return { board: result.board, itemId: result.itemId, replayed: result.replayed };
  });
}
