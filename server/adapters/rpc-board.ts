import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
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
import { basename, fileReferences, hasFileHashLineSuffix, readFileRpc, stripFileLineSuffix } from "../../shared/files";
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
import type { OrganizeScope } from "../auto-organize";
import { keyFromDirectory } from "../canvas/paths";
import { workspaceRoot } from "../canvas/workspace";
import { boardProjects } from "../dashboard";
import { probeProject } from "../enhance";
import { isSameOrInside, readFilePreview } from "../files";
import { loadLaunchOptions } from "../launch";
import { readMediaList, saveMedia, saveMediaFromPath } from "../media";
import { readSendCapabilitiesFromPaseo } from "../steerable-providers";
import { defaultStorageRoot, pluginDataRoot } from "../store";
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
    organizer,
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
  handle(readFileRpc, async ({ path: file, projectId, poolId }, { paseo }) => {
    const listed = await projects.list(paseo).catch(() => []);
    const literal = file.trim();
    const trimmed = stripFileLineSuffix(literal);
    const hasLiteralColonCandidate = literal !== trimmed && !hasFileHashLineSuffix(literal);
    const isRelative =
      trimmed !== "~"
      && !trimmed.startsWith("~/")
      && !path.isAbsolute(trimmed)
      && !/^[A-Za-z]:[\\/]|^\\\\/.test(trimmed);
    const allowedRoots = listed.map(project => project.projectRootPath);
    const rootByProjectId = new Map(listed.map(project => [project.projectId, project.projectRootPath]));

    const isOutsideRelative = (rel: string): boolean =>
      rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

    const relativeFileExistsInRoot = async (root: string, rel: string): Promise<boolean> => {
      const resolvedRoot = path.resolve(root);
      const candidate = path.resolve(resolvedRoot, rel);
      const relFromRoot = path.relative(resolvedRoot, candidate);
      if (isOutsideRelative(relFromRoot)) return false;
      const [realRoot, realCandidate] = await Promise.all([
        realpath(resolvedRoot).catch(() => resolvedRoot),
        realpath(candidate).catch(() => null),
      ]);
      if (!realCandidate || realCandidate === realRoot || !isSameOrInside(realRoot, realCandidate)) return false;
      const info = await stat(realCandidate).catch(() => null);
      return Boolean(info?.isFile());
    };

    const probeRoot = async (root: string): Promise<boolean> => {
      if (hasLiteralColonCandidate && await relativeFileExistsInRoot(root, literal)) return true;
      return relativeFileExistsInRoot(root, trimmed);
    };

    if (isRelative) {
      const virtualBase = path.resolve(path.sep, "__paseo_relative_guard__");
      const virtualRel = path.relative(virtualBase, path.resolve(virtualBase, trimmed));
      if (isOutsideRelative(virtualRel)) {
        throw new Error(t("serverFiles.outsideAllowedRoots", { name: basename(trimmed) }));
      }

      const checkedRoots = new Set<string>();
      const tryRoot = async (root: string | undefined): Promise<boolean> => {
        if (!root) return false;
        const normalized = path.resolve(root);
        if (checkedRoots.has(normalized)) return false;
        checkedRoots.add(normalized);
        return probeRoot(root);
      };

      let baseDir: string | undefined;
      const projectRoot = projectId ? rootByProjectId.get(projectId) : undefined;
      let poolRoots: string[] = [];

      // Tier 1: explicit projectId root (commit only when the file actually exists there).
      if (projectRoot && await tryRoot(projectRoot)) {
        baseDir = projectRoot;
      }

      // Tier 2: sibling repositories in the task's pool (skipping already-checked roots).
      if (!baseDir && poolId) {
        const library = await taxonomy.read(() => legacyPools(paseo)).catch(() => null);
        const pool = library?.pools.find(entry => entry.id === poolId);
        if (pool && pool.repoIds.length > 0) {
          poolRoots = pool.repoIds
            .map(repoId => rootByProjectId.get(repoId))
            .filter((root): root is string => Boolean(root));
          for (const root of poolRoots) {
            if (await tryRoot(root)) {
              baseDir = root;
              break;
            }
          }
        }
      }

      // Tier 3: remaining authorized bound project roots (skipping already-checked roots).
      if (!baseDir) {
        for (const root of allowedRoots) {
          if (await tryRoot(root)) {
            baseDir = root;
            break;
          }
        }
      }

      // Never fall back to daemon process.cwd() or board scanning on unresolved relative paths.
      const fallbackBaseDir = baseDir ?? projectRoot ?? poolRoots[0];
      return readFilePreview(file, {
        allowedRoots,
        ...(fallbackBaseDir ? { baseDir: fallbackBaseDir } : {}),
      });
    }

    // Fast path: when target path (and its realpath) already resides inside a bound project root or plugin data dir,
    // skip scanning all boards for explicit note file references.
    const candidatePath = trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/")
        ? path.join(homedir(), trimmed.slice(2))
        : path.resolve(trimmed);
    const realCandidate = await realpath(candidatePath).catch(() => candidatePath);
    const rootCandidates = [pluginDataRoot(), ...allowedRoots];
    const resolvedRoots = await Promise.all(
      rootCandidates.map(root => realpath(root).catch(() => path.resolve(root))),
    );
    const insideAllowedRoot = resolvedRoots.some(root => isSameOrInside(root, realCandidate));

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
                const refAbs = reference.path === "~"
                  ? homedir()
                  : reference.path.startsWith("~/")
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

  handle(readTaskContextRpc, ({ itemId }, { paseo }) =>
    spaceContextProjection.loadTaskContext({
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
    }),
  );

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
