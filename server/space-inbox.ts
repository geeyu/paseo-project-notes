import pLimit from "p-limit";
import type { LaunchRecord } from "../shared/launch";
import { designRef, parseDesignRef } from "../shared/links";
import type { BoardItem } from "../shared/schema";
import type { SpaceInboxEntry, SpaceInboxSnapshot, SpaceTotals } from "../shared/space-checklist-schema";
import type { SpaceEntry } from "../shared/spaces";
import { keyFromDirectory } from "./canvas/paths";
import { fetchDaemonWorkspacesByIds, type DaemonWorkspaceSnapshot } from "./daemon-rpc";
import {
  designLibraryRoot,
  listDesigns,
  listDesignsForKeys,
  readDesignMeta,
  REPORT_LIBRARY_KEY,
  type DesignLibraryEntry,
  type DesignMeta,
} from "./design-library";
import { listCachedDesignRootKeysForRoot } from "./design-library/paths";
import type { LinkIndex } from "./links";
import { paseoHostGateway } from "./paseo-host-gateway";
import { SpaceStore } from "./space-store";
import { collectNeedsYouItems, isInteractiveAgent, isTopLevelAgent } from "./space-inbox/blockers";
import {
  aggregateDesignsSinglePass,
  finalizeSpaceInboxSnapshot,
  projectSpacesAndNeedsYou,
} from "./space-inbox/builders";
import {
  createWorkspaceAgentRegistry,
  fetchActiveTasksByIds,
  fetchPaseoAgentById,
  fetchPaseoWorkspaceById,
  fromDaemonSnapshot,
  listPaseoAgents,
  listPaseoAgentsWithStatus,
  resolveWorkspacePoolId,
} from "./space-inbox/hydration";
import {
  isRecord,
  nonEmptyString,
  type RawAgent,
  type RawWorkspace,
  type SpaceInboxServiceDeps,
} from "./space-inbox/types";
import { pluginDataRoot } from "./store";
import { withTimeout } from "./timeout";
import { getDefaultWorkspaceTitleCache, type WorkspaceTitleCache } from "./workspace-titles";

export type { SpaceInboxServiceDeps };

function normalizeRawWorkspaceEntry(raw: Record<string, unknown>, fallbackId: string): RawWorkspace | "internal" {
  if (raw.internal === true) return "internal";
  const id = nonEmptyString(raw.id) ?? fallbackId;
  const dir = nonEmptyString(raw.workspaceDirectory) ?? nonEmptyString(raw.directory);
  return {
    ...(raw as unknown as RawWorkspace),
    id,
    ...(dir ? { workspaceDirectory: dir } : {}),
  };
}

/**
 * Single-workspace fast lookup: tries `workspaces.ref(id).refresh()`, `workspaces.get(id)`, and
 * cached `workspaces.ref(id).current()` before falling back to cached `listWorkspaces(paseo)`
 * (for minimal test mocks that only expose `workspaces.list`).
 */
async function fetchSingleWorkspaceFast(
  paseo: unknown,
  wsFilter: string,
): Promise<RawWorkspace | "internal" | null> {
  const fromRef = await fetchPaseoWorkspaceById(paseo, wsFilter);
  if (fromRef === "internal" || fromRef) return fromRef;

  if (isRecord(paseo) && isRecord(paseo.workspaces)) {
    const workspaces = paseo.workspaces;
    if (typeof workspaces.get === "function") {
      try {
        const got = await withTimeout(
          Promise.resolve((workspaces.get as (id: string) => unknown)(wsFilter)),
          1_500,
        );
        if (isRecord(got)) return normalizeRawWorkspaceEntry(got, wsFilter);
      } catch {
        /* fall through */
      }
    }
    if (typeof workspaces.ref === "function") {
      try {
        const ref = (workspaces.ref as (id: string) => unknown)(wsFilter);
        if (isRecord(ref)) {
          const cur = typeof ref.current === "function" ? (ref.current as () => unknown)() : null;
          if (isRecord(cur)) return normalizeRawWorkspaceEntry(cur, wsFilter);
        }
      } catch {
        /* fall through */
      }
    }
  }

  const listed = await paseoHostGateway.listWorkspaces(paseo, { includeInternal: true }).catch(() => ({ workspaces: [], ok: false }));
  const found = listed.workspaces.find(entry => nonEmptyString(entry.id) === wsFilter);
  if (found) return normalizeRawWorkspaceEntry(found, wsFilter);
  return null;
}

/** Lists Paseo workspaces via the 2s TTL + singleflight gateway cache. */
async function listCachedPaseoWorkspaces(paseo: unknown): Promise<RawWorkspace[]> {
  const listed = await paseoHostGateway.listWorkspaces(paseo).catch(() => ({ workspaces: [], ok: false }));
  return listed.workspaces as unknown as RawWorkspace[];
}

function indexLaunchRecordsByWorkspaceAndTask(
  launchRecords: readonly LaunchRecord[],
): {
  launchWsByTask: Map<string, Set<string>>;
  launchRecordsByWs: Map<string, LaunchRecord[]>;
} {
  const launchWsByTask = new Map<string, Set<string>>();
  const launchRecordsByWs = new Map<string, LaunchRecord[]>();
  for (const record of launchRecords) {
    if (!record.workspaceId) continue;
    let list = launchRecordsByWs.get(record.workspaceId);
    if (!list) {
      list = [];
      launchRecordsByWs.set(record.workspaceId, list);
    }
    list.push(record);
    if (record.itemId) {
      let wsSet = launchWsByTask.get(record.itemId);
      if (!wsSet) {
        wsSet = new Set();
        launchWsByTask.set(record.itemId, wsSet);
      }
      wsSet.add(record.workspaceId);
    }
  }
  return { launchWsByTask, launchRecordsByWs };
}

/**
 * Single-pass Space Inbox aggregator: combines linked flat tasks, active designs,
 * and strictly blocking `needsYou` signals with zero redundant design scans and early `workspaceId` pushdown.
 */
export class SpaceInboxService {
  private lazySpacesStore: SpaceStore | null = null;

  constructor(private readonly deps: SpaceInboxServiceDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  private spacesStore(): SpaceStore {
    if (this.deps.spaces) return this.deps.spaces;
    if (!this.lazySpacesStore) {
      this.lazySpacesStore = new SpaceStore(pluginDataRoot(this.env()));
    }
    return this.lazySpacesStore;
  }

  private titleCache(): WorkspaceTitleCache {
    return this.deps.workspaceTitles ?? getDefaultWorkspaceTitleCache(this.env());
  }

  private fetchDaemonWorkspaces(ids: readonly string[]): Promise<Map<string, DaemonWorkspaceSnapshot>> {
    const fn = this.deps.fetchDaemonWorkspace ?? fetchDaemonWorkspacesByIds;
    return fn(ids);
  }

  async read(
    input: { poolId?: string | null; workspaceId?: string; includeBody?: boolean },
    paseo: unknown,
  ): Promise<SpaceInboxSnapshot> {
    const generatedAt = new Date().toISOString();
    const env = this.env();
    const root = designLibraryRoot(env);
    const wsFilter = nonEmptyString(input.workspaceId);
    const poolFilter = wsFilter ? null : nonEmptyString(input.poolId);

    if (wsFilter) {
      return this.readSingleWorkspace(wsFilter, paseo, env, root, generatedAt, input.includeBody);
    }

    const state = await this.collectGlobalInboxState(paseo, env, root, generatedAt, { includeTitleCache: true });

    const { allSpaceEntries, allNeedsYou } = projectSpacesAndNeedsYou({
      candidateWsIds: state.candidateWsIds,
      workspaceById: state.workspaceById,
      storedByWs: state.storedByWs,
      cachedTitleByWs: state.cachedTitleByWs,
      primaryAgentByWs: state.agentReg.primaryAgentByWs,
      archivedAgentByWs: state.agentReg.archivedAgentByWs,
      interactiveAgents: state.visibleInteractiveAgents,
      taskIdsByWs: state.taskIdsByWs,
      taskById: state.taskById,
      poolIdByWs: state.poolIdByWs,
      poolById: state.poolById,
      linkIdx: state.linkIdx,
      designsByRef: state.designsByRef,
      designMetas: state.designMetas,
      launchRecordsByWs: state.launchRecordsByWs,
      generatedAt,
      titleCache: this.titleCache(),
      includeBody: input.includeBody,
    });

    let scopedSpaces = allSpaceEntries;
    let scopedNeedsYou = allNeedsYou;
    let scopedTasks = state.activeTasks;
    if (poolFilter) {
      scopedSpaces = scopedSpaces.filter(space => space.poolId === poolFilter);
      const scopedWsIds = new Set(scopedSpaces.map(space => space.workspaceId));
      scopedNeedsYou = scopedNeedsYou.filter(
        item => item.poolId === poolFilter || (Boolean(item.workspaceId) && scopedWsIds.has(item.workspaceId!)),
      );
      scopedTasks = state.activeTasks.filter(task => task.poolId === poolFilter);
    }

    return finalizeSpaceInboxSnapshot(generatedAt, scopedSpaces, scopedNeedsYou, scopedTasks);
  }

  /**
   * Lightweight global counts for the workspace header hub button (`spaceTotalsRpc`):
   * skips task body/snapshot/tree projection, title resolution, sorting, and full Zod payload validation.
   */
  async readTotals(paseo: unknown): Promise<SpaceTotals> {
    const generatedAt = new Date().toISOString();
    const env = this.env();
    const root = designLibraryRoot(env);
    const state = await this.collectGlobalInboxState(paseo, env, root, generatedAt, { includeTitleCache: false });

    let activeSpaces = 0;
    const liteSpaceById = new Map<string, SpaceInboxEntry>();
    for (const wsId of state.candidateWsIds) {
      const ws = state.workspaceById.get(wsId) ?? null;
      const agent = state.agentReg.primaryAgentByWs.get(wsId) ?? null;
      const stored = state.storedByWs.get(wsId) ?? null;
      const archivedAgent = state.agentReg.archivedAgentByWs.get(wsId) ?? null;
      const wsLaunches = state.launchRecordsByWs.get(wsId) ?? [];
      const archived = Boolean(
        ws?.archivedAt
        || ws?.archivingAt
        || ws?.status === "archived"
        || (!ws
          && !agent
          && (stored?.state === "archived"
            || Boolean(archivedAgent)
            || (wsLaunches.length > 0 && wsLaunches.every(r => Boolean(r.archivedAt))))),
      );
      if (!archived) activeSpaces += 1;
      liteSpaceById.set(wsId, {
        workspaceId: wsId,
        title: "",
        poolId: state.poolIdByWs.get(wsId) ?? null,
        archived,
        linkedTasks: [],
        linkedDesigns: [],
        updatedAt: generatedAt,
      });
    }

    const needsYou = collectNeedsYouItems({
      interactiveAgents: state.visibleInteractiveAgents,
      spaceById: liteSpaceById,
      designsByRef: state.designsByRef,
      designMetas: state.designMetas,
      taskById: state.taskById,
      generatedAt,
    });

    let activeTasks = 0;
    for (const task of state.activeTasks) {
      if (task.status !== "done") activeTasks += 1;
    }

    return {
      needsYouCount: needsYou.length,
      onlyDecisions: needsYou.length > 0 && needsYou.every(item => item.kind === "decision" || item.kind === "design_review"),
      activeSpaces,
      activeTasks,
    };
  }

  private async collectGlobalInboxState(
    paseo: unknown,
    env: Record<string, string | undefined>,
    root: string,
    generatedAt: string,
    opts: { includeTitleCache: boolean },
  ) {
    const [
      boards,
      taxonomy,
      linkIdx,
      launchResult,
      paseoWorkspaces,
      paseoAgents,
      libraryEntries,
      designMetas,
      spacesFile,
      cachedTitleByWs,
    ] = await Promise.all([
      this.deps.boards.readAll().catch(() => []),
      this.deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      this.deps.links.snapshotIndex().catch(() => null as LinkIndex | null),
      this.deps.launches.records().catch(() => ({ revision: "", records: [] as LaunchRecord[] })),
      listCachedPaseoWorkspaces(paseo),
      listPaseoAgents(paseo),
      listDesigns({ root }).catch(() => []),
      readDesignMeta(env).catch(() => ({} as Record<string, DesignMeta>)),
      this.spacesStore().read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      opts.includeTitleCache
        ? this.titleCache().snapshot().catch(() => new Map<string, string>())
        : Promise.resolve(new Map<string, string>()),
    ]);

    const launchRecords = launchResult.records ?? [];
    const { launchWsByTask, launchRecordsByWs } = indexLaunchRecordsByWorkspaceAndTask(launchRecords);
    const poolById = new Map(taxonomy.pools.map(pool => [pool.id, pool]));
    const storedByWs = new Map<string, SpaceEntry>();
    for (const entry of Object.values(spacesFile.entries)) {
      if (entry.workspaceId) storedByWs.set(entry.workspaceId, entry);
    }

    const activeTasks: BoardItem[] = [];
    const taskById = new Map<string, BoardItem>();
    for (const board of boards) {
      for (const item of board.items) {
        if (item.deletedAt !== null || item.kind !== "task") continue;
        activeTasks.push(item);
        taskById.set(item.id, item);
      }
    }

    const workspaceById = new Map<string, RawWorkspace>(paseoWorkspaces.map(ws => [ws.id, ws]));
    const interactiveAgents = paseoAgents.filter(isInteractiveAgent);
    const seenInteractiveIds = new Set(interactiveAgents.map(a => a.id));
    const agentReg = createWorkspaceAgentRegistry();

    for (const agent of paseoAgents) {
      const wsId = nonEmptyString(agent.workspaceId);
      if (!wsId) continue;
      if (agent.archivedAt && isTopLevelAgent(agent)) agentReg.registerArchived(wsId, agent);
    }
    for (const agent of interactiveAgents) {
      const wsId = nonEmptyString(agent.workspaceId);
      if (wsId) agentReg.registerPrimary(wsId, agent);
    }

    const taskIdsByWs = new Map<string, Set<string>>();
    const addWsTask = (wsId: string, taskId: string) => {
      if (!taskById.has(taskId)) return;
      let set = taskIdsByWs.get(wsId);
      if (!set) {
        set = new Set();
        taskIdsByWs.set(wsId, set);
      }
      set.add(taskId);
    };
    if (linkIdx) {
      for (const [wsId, taskIds] of linkIdx.tasksBySpace.entries()) {
        for (const taskId of taskIds) addWsTask(wsId, taskId);
      }
    }
    for (const record of launchRecords) {
      if (record.workspaceId && record.itemId) addWsTask(record.workspaceId, record.itemId);
    }

    const candidateWsIds = new Set<string>(paseoWorkspaces.map(ws => ws.id));
    if (this.deps.extraWorkspaceIds) {
      for (const wsId of this.deps.extraWorkspaceIds()) {
        const clean = nonEmptyString(wsId);
        if (clean) candidateWsIds.add(clean);
      }
    }
    for (const wsId of agentReg.primaryAgentByWs.keys()) candidateWsIds.add(wsId);
    for (const wsId of taskIdsByWs.keys()) candidateWsIds.add(wsId);
    if (linkIdx) {
      for (const wsId of linkIdx.designsBySpace.keys()) candidateWsIds.add(wsId);
      for (const wsId of linkIdx.projectBySpace.keys()) candidateWsIds.add(wsId);
    }
    for (const record of launchRecords) {
      if (record.workspaceId && !record.archivedAt) candidateWsIds.add(record.workspaceId);
    }

    // Hydrate candidate workspaces absent from `workspaces.list()` (e.g. projectless/managed Spaces).
    const internalWsIds = new Set<string>();
    const missingWsIds = [...candidateWsIds].filter(id => !workspaceById.has(id)).slice(0, 30);
    if (missingWsIds.length > 0) {
      const wsLimit = pLimit(6);
      await Promise.all(
        missingWsIds.map(id =>
          wsLimit(async () => {
            const fetched = await fetchPaseoWorkspaceById(paseo, id);
            if (fetched === "internal") internalWsIds.add(id);
            else if (fetched) workspaceById.set(fetched.id, fetched);
          }),
        ),
      );
      const stillMissingWsIds = missingWsIds.filter(id => !workspaceById.has(id) && !internalWsIds.has(id));
      if (stillMissingWsIds.length > 0) {
        const daemonMap = await this.fetchDaemonWorkspaces(stillMissingWsIds).catch(
          () => new Map<string, DaemonWorkspaceSnapshot>(),
        );
        for (const [id, snap] of daemonMap.entries()) {
          const normalized = fromDaemonSnapshot(snap);
          if (normalized) workspaceById.set(normalized.id, normalized);
          else if (snap.internal === true) internalWsIds.add(id);
        }
      }
      for (const id of internalWsIds) candidateWsIds.delete(id);
    }

    // Hydrate agents absent from `agents.list()` (projectless Spaces) using pre-indexed `launchRecordsByWs` (O(R) total).
    const missingAgents: Array<{ wsId: string | null; agentId: string }> = [];
    const queuedAgentIds = new Set<string>(seenInteractiveIds);
    const queueCandidateAgent = (wsId: string | null, rawAgentId: string | null | undefined): void => {
      const agentId = nonEmptyString(rawAgentId);
      if (!agentId || queuedAgentIds.has(agentId)) return;
      queuedAgentIds.add(agentId);
      missingAgents.push({ wsId, agentId });
    };
    for (const wsId of candidateWsIds) {
      if (agentReg.primaryAgentByWs.has(wsId)) continue;
      queueCandidateAgent(wsId, this.deps.extraAgentIdForWorkspace?.(wsId));
      const wsRecords = launchRecordsByWs.get(wsId);
      if (wsRecords && wsRecords.length > 0) {
        const wsActiveLaunches = wsRecords
          .filter(r => r.agentId && !r.archivedAt)
          .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
        for (const rec of wsActiveLaunches) queueCandidateAgent(wsId, rec.agentId);
        if (wsActiveLaunches.length === 0) {
          const latestArchived = wsRecords
            .filter(r => r.agentId && r.archivedAt)
            .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))[0];
          if (latestArchived?.agentId) queueCandidateAgent(wsId, latestArchived.agentId);
        }
      }
    }
    for (const rec of launchRecords) {
      if (!rec.archivedAt && rec.agentId) queueCandidateAgent(rec.workspaceId ?? null, rec.agentId);
    }
    if (missingAgents.length > 0) {
      const agLimit = pLimit(6);
      await Promise.all(
        missingAgents.slice(0, 20).map(({ wsId, agentId }) =>
          agLimit(async () => {
            const agent = await fetchPaseoAgentById(paseo, agentId);
            if (!agent) return;
            const resolvedWsId = nonEmptyString(agent.workspaceId) ?? wsId;
            if (isInteractiveAgent(agent)) {
              const normalized: RawAgent = { ...agent, workspaceId: resolvedWsId };
              if (!seenInteractiveIds.has(normalized.id)) {
                seenInteractiveIds.add(normalized.id);
                interactiveAgents.push(normalized);
              }
              if (resolvedWsId) agentReg.registerPrimary(resolvedWsId, normalized);
            } else if (isTopLevelAgent(agent) && agent.archivedAt && resolvedWsId) {
              agentReg.registerArchived(resolvedWsId, { ...agent, workspaceId: resolvedWsId });
            }
          }),
        ),
      );
    }

    const visibleInteractiveAgents =
      internalWsIds.size > 0
        ? interactiveAgents.filter(agent => {
            const wsId = nonEmptyString(agent.workspaceId);
            return !wsId || !internalWsIds.has(wsId);
          })
        : interactiveAgents;
    const activeAgentIds =
      visibleInteractiveAgents.length > 0 ? new Set(visibleInteractiveAgents.map(a => a.id)) : null;

    const poolIdByWs = new Map<string, string | null>();
    for (const wsId of candidateWsIds) {
      poolIdByWs.set(
        wsId,
        resolveWorkspacePoolId({
          wsId,
          ws: workspaceById.get(wsId),
          linkIdx,
          poolById,
          taskIds: taskIdsByWs.get(wsId),
          taskById,
        }),
      );
    }

    const cwdKeyToWsIds = new Map<string, string[]>();
    for (const ws of workspaceById.values()) {
      const dir = ws.workspaceDirectory ?? ws.projectRootPath;
      if (!dir || dir.startsWith("pn:")) continue;
      const key = keyFromDirectory(dir);
      const list = cwdKeyToWsIds.get(key) ?? [];
      list.push(ws.id);
      cwdKeyToWsIds.set(key, list);
    }

    // SINGLE PASS over active designs: read each design's state exactly ONCE.
    const designsByRef = await aggregateDesignsSinglePass({
      entries: libraryEntries,
      root,
      designMetas,
      linkIdx,
      taskById,
      launchRecords,
      launchWsByTask,
      cwdKeyToWsIds,
      poolIdByWs,
      activeAgentIds,
      generatedAt,
    });

    return {
      activeTasks,
      taskById,
      poolById,
      linkIdx,
      storedByWs,
      cachedTitleByWs,
      workspaceById,
      candidateWsIds,
      agentReg,
      visibleInteractiveAgents,
      taskIdsByWs,
      poolIdByWs,
      designsByRef,
      designMetas,
      launchRecordsByWs,
    };
  }

  /**
   * Pushed-down single-workspace fast path: avoids `boards.readAll()`, full `listPaseoWorkspaces()`,
   * unfiltered `launches.records()`, and full design library directory walks when `input.workspaceId` is specified.
   */
  private async readSingleWorkspace(
    wsFilter: string,
    paseo: unknown,
    env: Record<string, string | undefined>,
    root: string,
    generatedAt: string,
    includeBody?: boolean,
  ): Promise<SpaceInboxSnapshot> {
    const fetchScopedLaunches = this.deps.launches.records as (
      options?: { workspaceId?: string; itemId?: string },
    ) => Promise<{ revision: string; records: LaunchRecord[] }>;

    const [
      taxonomy,
      linkIdx,
      launchResult,
      fetchedWs,
      paseoAgentsResult,
      designMetas,
      spacesFile,
      cachedTitleByWs,
      existingRootKeys,
    ] = await Promise.all([
      this.deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      this.deps.links.snapshotIndex().catch(() => null as LinkIndex | null),
      fetchScopedLaunches.call(this.deps.launches, { workspaceId: wsFilter }).catch(() => ({ revision: "", records: [] as LaunchRecord[] })),
      fetchSingleWorkspaceFast(paseo, wsFilter),
      listPaseoAgentsWithStatus(paseo, wsFilter),
      readDesignMeta(env).catch(() => ({} as Record<string, DesignMeta>)),
      this.spacesStore().read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      this.titleCache().snapshot().catch(() => new Map<string, string>()),
      listCachedDesignRootKeysForRoot(root).catch(() => null),
    ]);

    if (fetchedWs === "internal") {
      return finalizeSpaceInboxSnapshot(generatedAt, [], [], []);
    }

    const paseoAgents = paseoAgentsResult.agents;
    const launchRecords = launchResult.records ?? [];
    const poolById = new Map(taxonomy.pools.map(pool => [pool.id, pool]));
    const storedByWs = new Map<string, SpaceEntry>();
    for (const entry of Object.values(spacesFile.entries)) {
      if (entry.workspaceId) storedByWs.set(entry.workspaceId, entry);
    }

    let ws = fetchedWs;
    if (!ws) {
      const daemonMap = await this.fetchDaemonWorkspaces([wsFilter]).catch(
        () => new Map<string, DaemonWorkspaceSnapshot>(),
      );
      const snap = daemonMap.get(wsFilter);
      if (snap?.internal === true) return finalizeSpaceInboxSnapshot(generatedAt, [], [], []);
      if (snap) ws = fromDaemonSnapshot(snap);
    }
    const workspaceById = new Map<string, RawWorkspace>(ws ? [[ws.id, ws]] : []);

    const wsAgents = paseoAgents.filter(agent => isInteractiveAgent(agent) && nonEmptyString(agent.workspaceId) === wsFilter);
    const activeAgentIdSet = new Set<string>();
    const inspectedAgentIds = new Set<string>();
    for (const agent of paseoAgents) {
      inspectedAgentIds.add(agent.id);
      if (!agent.archivedAt) activeAgentIdSet.add(agent.id);
    }
    for (const agent of wsAgents) activeAgentIdSet.add(agent.id);

    const agentReg = createWorkspaceAgentRegistry();
    for (const agent of paseoAgents) {
      if (agent.archivedAt && isTopLevelAgent(agent) && nonEmptyString(agent.workspaceId) === wsFilter) {
        agentReg.registerArchived(wsFilter, agent);
      }
    }
    for (const agent of wsAgents) agentReg.registerPrimary(wsFilter, agent);

    let hydratedAnyAgent = false;
    const wsLaunches = launchRecords.filter(r => r.workspaceId === wsFilter);
    if (!agentReg.primaryAgentByWs.has(wsFilter)) {
      const launchAgentId = wsLaunches
        .filter(r => r.agentId && !r.archivedAt)
        .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))[0]?.agentId;
      const archivedLaunchAgentId = wsLaunches
        .filter(r => r.agentId && r.archivedAt)
        .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""))[0]?.agentId;
      const fallbackAgentIds = [
        ...new Set(
          [launchAgentId, this.deps.extraAgentIdForWorkspace?.(wsFilter), archivedLaunchAgentId]
            .map(id => nonEmptyString(id))
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      for (const fallbackAgentId of fallbackAgentIds) {
        if (inspectedAgentIds.has(fallbackAgentId)) continue;
        const fetchedAgent = await fetchPaseoAgentById(paseo, fallbackAgentId);
        if (!fetchedAgent) continue;
        hydratedAnyAgent = true;
        inspectedAgentIds.add(fetchedAgent.id);
        if (!fetchedAgent.archivedAt) activeAgentIdSet.add(fetchedAgent.id);
        if (isInteractiveAgent(fetchedAgent)) {
          const normalized = { ...fetchedAgent, workspaceId: fetchedAgent.workspaceId ?? wsFilter };
          agentReg.registerPrimary(wsFilter, normalized);
          if (!wsAgents.some(a => a.id === normalized.id)) wsAgents.push(normalized);
          break;
        } else if (isTopLevelAgent(fetchedAgent) && fetchedAgent.archivedAt) {
          agentReg.registerArchived(wsFilter, { ...fetchedAgent, workspaceId: fetchedAgent.workspaceId ?? wsFilter });
        }
      }
    }

    const rawWsTaskIds = new Set<string>(linkIdx?.tasksBySpace.get(wsFilter) ?? []);
    for (const record of wsLaunches) if (record.itemId) rawWsTaskIds.add(record.itemId);

    const candidateDesignKeys = new Set<string>();
    const addCandidateKey = (key: string) => {
      if (!existingRootKeys || existingRootKeys.has(key)) candidateDesignKeys.add(key);
    };
    for (const ref of linkIdx?.designsBySpace.get(wsFilter) ?? []) {
      const parsed = parseDesignRef(ref);
      if (parsed) addCandidateKey(parsed.key);
    }
    for (const taskId of rawWsTaskIds) {
      addCandidateKey(`note-${taskId}`);
      for (const linked of linkIdx?.designsByTask.get(taskId) ?? []) {
        const parsed = parseDesignRef(linked.designId);
        if (parsed) addCandidateKey(parsed.key);
      }
    }
    for (const [metaKey, meta] of Object.entries(designMetas)) {
      if (meta.noteId && rawWsTaskIds.has(meta.noteId)) {
        const key = metaKey.split("/")[0];
        if (key) addCandidateKey(key);
      }
    }
    const wsDir = ws?.workspaceDirectory ?? ws?.projectRootPath;
    const cwdKey = wsDir && !wsDir.startsWith("pn:") ? keyFromDirectory(wsDir) : null;
    if (cwdKey) addCandidateKey(cwdKey);

    const [taskMap, scopedLibraryEntries] = await Promise.all([
      fetchActiveTasksByIds(this.deps.boards, rawWsTaskIds),
      candidateDesignKeys.size > 0
        ? listDesignsForKeys([...candidateDesignKeys], { root }).catch(() => [])
        : Promise.resolve([] as DesignLibraryEntry[]),
    ]);

    const taskById = new Map<string, BoardItem>(taskMap);
    const extraTaskIds = new Set<string>();
    for (const entry of scopedLibraryEntries) {
      if (entry.key === REPORT_LIBRARY_KEY) continue;
      const ref = designRef(entry.key, entry.slug);
      if (designMetas[ref]?.archived) continue;
      for (const linked of linkIdx?.tasksByDesign.get(ref) ?? []) {
        if (!taskById.has(linked.taskId)) extraTaskIds.add(linked.taskId);
      }
      const metaNoteId = designMetas[ref]?.noteId ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
      if (metaNoteId && !taskById.has(metaNoteId)) extraTaskIds.add(metaNoteId);
    }
    if (extraTaskIds.size > 0) {
      const extraTasks = await fetchActiveTasksByIds(this.deps.boards, extraTaskIds);
      for (const [id, item] of extraTasks.entries()) taskById.set(id, item);
    }

    const wsTaskIds = new Set<string>([...rawWsTaskIds].filter(id => taskById.has(id)));
    const taskIdsByWs = new Map<string, Set<string>>(wsTaskIds.size > 0 ? [[wsFilter, wsTaskIds]] : []);
    const hasWorkspacePresence = Boolean(
      ws
      || wsAgents.length > 0
      || agentReg.archivedAgentByWs.has(wsFilter)
      || storedByWs.has(wsFilter)
      || wsTaskIds.size > 0
      || (linkIdx?.designsBySpace.get(wsFilter)?.length ?? 0) > 0
      || linkIdx?.projectBySpace.has(wsFilter)
      || wsLaunches.some(record => !record.archivedAt),
    );
    const candidateWsIds = new Set<string>(hasWorkspacePresence ? [wsFilter] : []);
    const poolIdByWs = new Map<string, string | null>([
      [wsFilter, resolveWorkspacePoolId({ wsId: wsFilter, ws: ws ?? undefined, linkIdx, poolById, taskIds: wsTaskIds, taskById })],
    ]);

    // Hydrate unarchived dev-agent launches tied to this Space's tasks absent from `agents.list()`.
    const launchDevAgentIdsToProbe: string[] = [];
    for (const record of launchRecords) {
      if (record.archivedAt || !record.agentId) continue;
      if (record.workspaceId !== wsFilter && (!record.itemId || !wsTaskIds.has(record.itemId))) continue;
      const agId = nonEmptyString(record.agentId);
      if (!agId || inspectedAgentIds.has(agId) || launchDevAgentIdsToProbe.includes(agId)) continue;
      launchDevAgentIdsToProbe.push(agId);
      if (launchDevAgentIdsToProbe.length >= 12) break;
    }
    if (launchDevAgentIdsToProbe.length > 0) {
      const devLimit = pLimit(6);
      await Promise.all(
        launchDevAgentIdsToProbe.map(agentId =>
          devLimit(async () => {
            const fetched = await fetchPaseoAgentById(paseo, agentId);
            if (!fetched) return;
            hydratedAnyAgent = true;
            inspectedAgentIds.add(fetched.id);
            if (!fetched.archivedAt) {
              activeAgentIdSet.add(fetched.id);
              if (nonEmptyString(fetched.workspaceId) === wsFilter && isInteractiveAgent(fetched)) {
                agentReg.registerPrimary(wsFilter, { ...fetched, workspaceId: wsFilter });
                if (!wsAgents.some(a => a.id === fetched.id)) wsAgents.push({ ...fetched, workspaceId: wsFilter });
              }
            } else if (isTopLevelAgent(fetched) && nonEmptyString(fetched.workspaceId) === wsFilter) {
              agentReg.registerArchived(wsFilter, { ...fetched, workspaceId: wsFilter });
            }
          }),
        ),
      );
    }

    const canDetermineActiveAgents =
      activeAgentIdSet.size > 0 || agentReg.archivedAgentByWs.size > 0 || hydratedAnyAgent || paseoAgentsResult.ok;
    const activeAgentIds = canDetermineActiveAgents ? activeAgentIdSet : null;
    const cwdKeyToWsIds = new Map<string, string[]>(cwdKey ? [[cwdKey, [wsFilter]]] : []);
    const { launchWsByTask } = indexLaunchRecordsByWorkspaceAndTask(launchRecords);
    const launchRecordsByWs = new Map<string, Array<{ archivedAt?: string | null }>>([[wsFilter, wsLaunches]]);

    const designsByRef = await aggregateDesignsSinglePass({
      entries: scopedLibraryEntries,
      root,
      designMetas,
      linkIdx,
      taskById,
      launchRecords,
      launchWsByTask,
      cwdKeyToWsIds,
      poolIdByWs,
      activeAgentIds,
      generatedAt,
      restrictToWorkspaceId: wsFilter,
    });

    const { allSpaceEntries, allNeedsYou } = projectSpacesAndNeedsYou({
      candidateWsIds,
      workspaceById,
      storedByWs,
      cachedTitleByWs,
      primaryAgentByWs: agentReg.primaryAgentByWs,
      archivedAgentByWs: agentReg.archivedAgentByWs,
      interactiveAgents: wsAgents,
      taskIdsByWs,
      taskById,
      poolIdByWs,
      poolById,
      linkIdx,
      designsByRef,
      designMetas,
      launchRecordsByWs,
      generatedAt,
      titleCache: this.titleCache(),
      includeBody,
    });

    const wsDesignRefs = new Set<string>(
      [...designsByRef.values()].filter(design => design.workspaceIds.has(wsFilter)).map(design => design.ref),
    );
    const scopedNeedsYou = allNeedsYou.filter(item =>
      item.workspaceId === wsFilter
      || Boolean(item.designKey && item.designSlug && wsDesignRefs.has(designRef(item.designKey, item.designSlug)))
      || Boolean(item.itemId && wsTaskIds.has(item.itemId)),
    );
    const scopedTasks = [...wsTaskIds].map(id => taskById.get(id)).filter((item): item is BoardItem => Boolean(item));

    return finalizeSpaceInboxSnapshot(generatedAt, allSpaceEntries, scopedNeedsYou, scopedTasks);
  }
}
