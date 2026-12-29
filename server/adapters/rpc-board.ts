import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import pLimit from "p-limit";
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
import { resolvePoolDisplayName, resolveSpaceDisplayTitle } from "../../shared/display-labels";
import { promptEnvironmentRpc } from "../../shared/enhance";
import { fileReferences, readFileRpc } from "../../shared/files";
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
import { designRef, parseDesignRef } from "../../shared/links";
import { promptsReadRpc, promptsWriteRpc } from "../../shared/prompts";
import { quickSendRpc } from "../../shared/quick-send";
import { quickNoteRpc } from "../../shared/quick-settings";
import type { BoardItem } from "../../shared/schema";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist";
import { readTaxonomyRpc, writeTaxonomyRpc } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import { ancestorChain, buildWorkTree, flattenWorkTree } from "../../shared/tree";
import { workflowsReadRpc } from "../../shared/workflows";
import { checkPoolDeletable, cleanupDeletedPoolData, syncSingleTaskDesignsToPool } from "../admin/board-ops";
import { AnalyzeService } from "../analyze";
import type { OrganizeScope } from "../auto-organize";
import { keyFromDirectory } from "../canvas/paths";
import { workspaceRoot } from "../canvas/workspace";
import { invalidateDaemonWorkspaceCache } from "../daemon-rpc";
import { boardProjects } from "../dashboard";
import { designLibraryRoot, listDesignsForKeys, needsDevSyncFor, readDesignMeta, readDesignState } from "../design-library";
import { resolveTaskDevAgentIds } from "../dev-agents";
import { probeProject } from "../enhance";
import { isSameOrInside, readFilePreview } from "../files";
import { loadLaunchOptions } from "../launch";
import { readMediaList, saveMedia, saveMediaFromPath } from "../media";
import { isSubagentLike, isWorkspaceArchived } from "../paseo-host-gateway";
import { readSendCapabilitiesFromPaseo } from "../steerable-providers";
import { defaultStorageRoot, pluginDataRoot } from "../store";
import { applyTaxonomyOperation } from "../taxonomy";
import { syncWorkspaceMetadataSafe } from "../workspace-sync";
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
    lifecycle,
    composer,
    deferred,
    quick,
    organizer,
    trackedWorkspaces,
    trackBackground,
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
    removeUnusedSpaces,
  } = container;

  const emitBoardState = (
    targets: string | readonly string[],
    kind: "board" | "launch" | "link",
    meta?: { originRequestId?: string; totals?: Record<string, number> },
  ): void => {
    const workspaceIds = Array.isArray(targets) ? [...targets] : [targets];
    stateBus.emit(workspaceIds, kind, meta);
  };

  handle(promptsReadRpc, input => promptStore.read({ includeDeleted: input.includeDeleted }));
  handle(promptsWriteRpc, async input => {
    const result = await promptStore.write(input);
    emitBoardState("*", "board");
    return result;
  });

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
      emitBoardState(
        cleaned.affectedSpaces.length > 0 ? [...cleaned.affectedSpaces, "*"] : "*",
        "link",
      );
    } else if (operation.type === "pool.update" && operation.repoIds) {
      const bound = new Set(operation.repoIds);
      await removeUnusedSpaces(paseo, entry => {
        if (entry.key.startsWith("repo:") && entry.poolId === operation.id && (!entry.projectId || !bound.has(entry.projectId))) return "repo-unbound";
        if (entry.key === `pool:${operation.id}` && entry.projectId && !bound.has(entry.projectId)) return "repo-unbound";
        return null;
      });
      emitBoardState("*", "board");
    } else {
      emitBoardState("*", "board");
    }
    return written;
  });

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
    const pool = note && library ? library.pools.find(value => value.id === (note.poolId ?? note.projectId)) : undefined;
    return launches.start({
      ...input,
      ...(input.poolId !== undefined ? {} : { poolId: note ? note.poolId ?? note.projectId : undefined }),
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
  handle(readFileRpc, async ({ path: file, projectId }, { paseo }) => {
    const listed = await projects.list(paseo).catch(() => []);
    const trimmed = file.trim();
    const isRelative =
      trimmed !== "~"
      && !trimmed.startsWith("~/")
      && !path.isAbsolute(trimmed)
      && !/^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
    const baseDir = isRelative && projectId
      ? listed.find(project => project.projectId === projectId)?.projectRootPath
      : undefined;
    const allowedRoots = listed.map(project => project.projectRootPath);

    // Fast path: when target path (and its realpath) already resides inside a bound project root or plugin data dir,
    // skip scanning all boards for explicit note file references.
    const candidatePath = isRelative && baseDir
      ? path.resolve(baseDir, trimmed)
      : trimmed.startsWith("~/")
        ? path.join(homedir(), trimmed.slice(2))
        : path.resolve(trimmed);
    const realCandidate = await realpath(candidatePath).catch(() => candidatePath);
    const rootCandidates = [pluginDataRoot(), ...(baseDir ? [baseDir] : []), ...allowedRoots];
    const resolvedRoots = await Promise.all(
      rootCandidates.map(root => realpath(root).catch(() => path.resolve(root))),
    );
    const insideAllowedRoot = resolvedRoots.some(root => isSameOrInside(realCandidate, root));

    let explicit: Set<string> | undefined;
    if (!insideAllowedRoot) {
      explicit = new Set<string>();
      const baseName = path.basename(candidatePath);
      let matchedViaSearch = false;
      if (baseName.length >= 3) {
        const scope = await store.prepareSearchScope(INBOX_PROJECT_ID, false).catch(() => null);
        if (scope && scope.eligibleProjectIds.length > 0) {
          const searchRes = await store
            .searchItems({
              query: baseName,
              eligibleProjectIds: scope.eligibleProjectIds,
              promptsOnly: false,
              projectNames: new Map(),
              fallbackProjectName: "",
            })
            .catch(() => null);
          if (searchRes) {
            for (const entry of searchRes.matches) {
              if (entry.item.deletedAt !== null) continue;
              for (const reference of fileReferences(entry.item.body)) {
                explicit.add(reference.path);
                const refAbs = reference.path.startsWith("~/")
                  ? path.join(homedir(), reference.path.slice(2))
                  : path.resolve(reference.path);
                if (refAbs === candidatePath || refAbs === realCandidate) matchedViaSearch = true;
              }
            }
          }
        }
      }
      if (!matchedViaSearch) {
        const boards = await store.readAll().catch(() => []);
        for (const board of boards) {
          for (const item of board.items) {
            if (item.deletedAt !== null) continue;
            for (const reference of fileReferences(item.body)) explicit.add(reference.path);
          }
        }
      }
    }

    return readFilePreview(file, {
      allowedRoots,
      ...(explicit ? { explicitPaths: explicit } : {}),
      ...(baseDir ? { baseDir } : {}),
    });
  });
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

    const [linkIdx, launchRes, tax, spacesFile, listedAgents, designMeta] = await Promise.all([
      links.snapshotIndex().catch(() => null),
      launches.records({ itemId: task.id }).catch(() => ({ records: [] })),
      taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      hostGateway.listAgents(paseo, { includeArchived: false, pageLimit: 200, timeoutMs: 2_500 }),
      readDesignMeta().catch(() => ({} as Record<string, { noteId?: string | null; archived?: boolean }>)),
    ]);

    const poolNames = new Map(tax.pools.map(p => [p.id, p.name]));
    const storedSpaceById = new Map(Object.values(spacesFile.entries).map(entry => [entry.workspaceId, entry]));
    const latestAgentByWs = new Map<string, { id: string; status: string | null; title: string | null; stamp: string }>();
    const archivedAgentTitleByWs = new Map<string, { title: string; stamp: string }>();
    for (const ag of listedAgents.agents) {
      if (!ag.workspaceId || isSubagentLike(ag)) continue;
      const stamp = ag.updatedAt ?? ag.createdAt ?? "";
      if (ag.archivedAt) {
        const prevArch = archivedAgentTitleByWs.get(ag.workspaceId);
        if (ag.title && (!prevArch || stamp > prevArch.stamp)) {
          archivedAgentTitleByWs.set(ag.workspaceId, { title: ag.title, stamp });
        }
        continue;
      }
      const prev = latestAgentByWs.get(ag.workspaceId);
      if (!prev || stamp > prev.stamp) {
        latestAgentByWs.set(ag.workspaceId, {
          id: ag.id,
          status: ag.status,
          title: ag.title,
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

    // Multi-tier workspace hydration via PaseoHostGateway (list -> ref.refresh -> loopback daemon fallback).
    const wsById = await hostGateway.hydrateWorkspacesBatch(paseo, spaceIdSet, {
      listTimeoutMs: 2_500,
      refTimeoutMs: 1_500,
      maxHydrate: 12,
      concurrency: 6,
    });

    const hydratedAgentsByWs = new Map<string, { id: string; status: string | null; title: string | null }>();
    const missingAgentEntries: Array<{ wsId: string; agentId: string }> = [];
    for (const workspaceId of spaceIdSet) {
      if (latestAgentByWs.has(workspaceId)) continue;
      const candidateId = launchAgentByWs.get(workspaceId) ?? latestAgentOf(workspaceId) ?? launchFallbackAgentByWs.get(workspaceId) ?? null;
      if (candidateId) missingAgentEntries.push({ wsId: workspaceId, agentId: candidateId });
    }
    if (missingAgentEntries.length > 0) {
      const agLimit = pLimit(6);
      await Promise.all(
        missingAgentEntries.slice(0, 12).map(({ wsId, agentId }) =>
          agLimit(async () => {
            const ag = await hostGateway.inspectAgent(paseo, agentId, { timeoutMs: 1_500, fallbackToList: false });
            if (!ag) return;
            if (!ag.archivedAt) {
              hydratedAgentsByWs.set(wsId, { id: ag.id, status: ag.status, title: ag.title });
            } else if (ag.title && !archivedAgentTitleByWs.has(wsId)) {
              archivedAgentTitleByWs.set(wsId, { title: ag.title, stamp: "" });
            }
          }),
        ),
      );
    }

    const cachedTitles = await workspaceTitles.snapshot().catch(() => new Map<string, string>());
    const linkedSpaces = [...spaceIdSet].map(workspaceId => {
      const liveWs = wsById.get(workspaceId);
      const storedWs = storedSpaceById.get(workspaceId);
      const poolId = linkIdx?.projectBySpace.get(workspaceId) ?? storedWs?.poolId ?? null;
      const agent = latestAgentByWs.get(workspaceId) ?? hydratedAgentsByWs.get(workspaceId);
      const agentTitle = agent?.title ?? archivedAgentTitleByWs.get(workspaceId)?.title ?? null;
      const archived = isWorkspaceArchived(liveWs) || storedWs?.state === "archived";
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
        agentId: agent?.id ?? launchAgentByWs.get(workspaceId) ?? latestAgentOf(workspaceId) ?? null,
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
    const linkedDesigns = await Promise.all(matchedDesigns.map(async entry => {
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
    }));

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
    const targetId = "id" in input.operation ? input.operation.id : null;
    const needsBeforeDiff =
      targetId !== null
      && input.operation.type !== "purge"
      && input.operation.type !== "repairHistory";
    const previous = needsBeforeDiff
      ? (await store.getItem(targetId).catch(() => null))?.item ?? null
      : null;
    // Derive user-locked fields, default lastActor="user", and clear stale lastAutoTransition inside BoardStore
    // AFTER receipt replay checks so idempotent retries never fail with requestReused.
    const compactRequested = input.compactResponse === true;
    const result = await store.write(input, {
      deriveUserLocks: true,
      clearAutoTransitionOnStatus: true,
      compact: compactRequested,
    });
    const current = result.item ?? result.board.items.find(item => item.id === result.itemId) ?? null;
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
    emitBoardState([...affected], "board", { originRequestId: input.requestId });
    for (const wsId of affected) syncSpaceTaskStats(paseo, wsId);
    // A new card was already saved from local inference; the agent refines it afterwards, off this request.
    if (!result.replayed && current && input.operation.type === "create" && input.operation.organize) {
      const scope: OrganizeScope = { title: false, workType: false, priority: false, pool: false, ...input.operation.organize };
      organizer.schedule({
        projectId: input.projectId,
        itemId: current.id,
        scope,
        paseo,
        analyze: async () => {
          const [library, boardSnapshot] = await Promise.all([
            taxonomy.read(() => legacyPools(paseo)),
            store.read(input.projectId).catch(() => ({ items: [] as BoardItem[] })),
          ]);
          return new AnalyzeService(paseo, undefined, () => analysisAgent(paseo, input.projectId), analysisPrompt).analyze({
            projectId: input.projectId,
            itemId: current.id,
            body: current.body,
            title: current.title,
            kind: current.kind,
            pools: library.pools.map(({ id, name }) => ({ id, name })),
            knownTags: [...new Set(boardSnapshot.items.flatMap(item => item.tags ?? []))],
          });
        },
      });
    }
    if (compactRequested) {
      const dashboardRevision = await dashboard.currentRevision(paseo).catch(() => undefined);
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
