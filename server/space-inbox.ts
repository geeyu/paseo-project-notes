import { existsSync } from "node:fs";
import path from "node:path";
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
  readDesignMeta,
  REPORT_LIBRARY_KEY,
  type DesignMeta,
} from "./design-library";
import {
  listDesignsWithMetaForKeysInRoot,
  type DesignLibraryBundle,
} from "./design-library/meta";
import { listCachedDesignRootKeysForRoot } from "./design-library/paths";
import type { LinkIndex } from "./links";
import { designCatalogProjection } from "./projections/design-catalog-projection";
import {
  indexExecutionRunsByWorkspaceAndTask,
  resolveSpaceArchivedState,
} from "./projections/space-context-projection";
import { SpaceStore } from "./space-store";
import { collectNeedsYouItems, isInteractiveAgent, isTopLevelAgent } from "./space-inbox/blockers";
import {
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
  listPaseoWorkspaces,
  resolveWorkspacePoolId,
} from "./space-inbox/hydration";
import {
  nonEmptyString,
  type AggregatedDesign,
  type RawAgent,
  type RawWorkspace,
  type SpaceInboxServiceDeps,
} from "./space-inbox/types";
import type { WorkspaceStateBus } from "./state-bus";
import { BoardStore, pluginDataRoot } from "./store";
import { openUnifiedDb, unifiedDbPath } from "./unified-db";
import { getDefaultWorkspaceTitleCache, type WorkspaceTitleCache } from "./workspace-titles";

export type { SpaceInboxServiceDeps };

export interface SpaceInboxServiceOptions extends SpaceInboxServiceDeps {
  stateBus?: WorkspaceStateBus;
  /** TTL for coalesced read snapshots (default 1500 ms; invalidated immediately on stateBus/SQLite changes). */
  ttlMs?: number;
  now?: () => number;
}

const DEFAULT_CACHE_TTL_MS = 1_500;
const MAX_SINGLE_WS_CACHE_ENTRIES = 64;
const NULL_PASEO_KEY: object = {};

interface CachedEntry<T> {
  stamp: string;
  expiresAt: number;
  value: T;
}

interface GlobalInboxState {
  activeTasks: BoardItem[];
  taskById: Map<string, BoardItem>;
  poolById: ReadonlyMap<string, { id: string; name: string }>;
  linkIdx: LinkIndex | null;
  storedByWs: Map<string, SpaceEntry>;
  cachedTitleByWs: Map<string, string>;
  workspaceById: Map<string, RawWorkspace>;
  candidateWsIds: Set<string>;
  agentReg: ReturnType<typeof createWorkspaceAgentRegistry>;
  visibleInteractiveAgents: RawAgent[];
  taskIdsByWs: Map<string, Set<string>>;
  poolIdByWs: Map<string, string | null>;
  designsByRef: Map<string, AggregatedDesign>;
  designMetas: Record<string, DesignMeta>;
  launchRecordsByWs: Map<string, LaunchRecord[]>;
}

interface PaseoInboxCache {
  globalState: CachedEntry<GlobalInboxState> | null;
  globalInFlight: Map<string, Promise<GlobalInboxState>>;
  totals: CachedEntry<SpaceTotals> | null;
  totalsInFlight: Map<string, Promise<SpaceTotals>>;
  singleWs: Map<string, CachedEntry<SpaceInboxSnapshot>>;
  singleWsInFlight: Map<string, Promise<SpaceInboxSnapshot>>;
}

async function aggregateDesignsFromProjection(args: {
  root: string;
  bundles?: readonly DesignLibraryBundle[];
  designMetas: Record<string, DesignMeta>;
  linkIdx: LinkIndex | null;
  taskById: ReadonlyMap<string, BoardItem>;
  launchRecords: ReadonlyArray<{
    workspaceId?: string | null;
    itemId?: string | null;
    agentId?: string | null;
    workflowStage?: string | null;
    archivedAt?: string | null;
    stage?: string | null;
    bound?: boolean | null;
  }>;
  launchWsByTask: ReadonlyMap<string, ReadonlySet<string>>;
  cwdKeyToWsIds: ReadonlyMap<string, readonly string[]>;
  poolIdByWs: ReadonlyMap<string, string | null>;
  activeAgentIds: ReadonlySet<string> | null;
  generatedAt: string;
  restrictToWorkspaceId?: string;
}): Promise<Map<string, AggregatedDesign>> {
  const catalog = await designCatalogProjection.query({
    root: args.root,
    ...(args.bundles !== undefined ? { bundles: args.bundles } : {}),
    designMetas: args.designMetas,
    linkIndex: args.linkIdx,
    taskById: args.taskById,
    launchRecords: args.launchRecords,
    launchWsByTask: args.launchWsByTask,
    cwdKeyToWsIds: args.cwdKeyToWsIds,
    poolIdByWs: args.poolIdByWs,
    activeAgentIds: args.activeAgentIds,
    includeReports: false,
    includeComments: false,
    includeManifest: false,
    excludeArchived: false,
    restrictToWorkspaceId: args.restrictToWorkspaceId,
    nowIso: args.generatedAt,
  });

  const designsByRef = new Map<string, AggregatedDesign>();
  for (const item of catalog.items) {
    if (args.designMetas[item.designId]?.archived) continue;
    const activeLinkedTasks = item.taskIds.filter(tid => args.taskById.has(tid));
    designsByRef.set(item.designId, {
      ref: item.designId,
      key: item.key,
      slug: item.slug,
      title: item.title,
      lifecycleState: item.lifecycleState,
      openDecisions: item.openDecisions,
      needsDevSync: item.needsDevSync,
      activeBaseline: item.activeBaseline,
      workingVersion: item.workingVersion,
      poolId: item.poolId,
      workspaceIds: new Set(item.workspaceIds),
      taskIds: new Set(activeLinkedTasks),
      primaryWorkspaceId: item.primaryWorkspaceId,
      primaryTaskId: activeLinkedTasks.includes(item.primaryTaskId ?? "")
        ? item.primaryTaskId
        : (activeLinkedTasks[0] ?? null),
      updatedAt: item.updatedAt ?? args.generatedAt,
    });
  }
  return designsByRef;
}

/** Single-workspace lookup routed cleanly through `PaseoHostGateway` (via `fetchPaseoWorkspaceById`). */
async function fetchSingleWorkspaceFast(
  paseo: unknown,
  wsFilter: string,
): Promise<RawWorkspace | "internal" | null> {
  return fetchPaseoWorkspaceById(paseo, wsFilter);
}

/** Lists Paseo workspaces via the 2s TTL + singleflight gateway cache. */
async function listCachedPaseoWorkspaces(paseo: unknown): Promise<RawWorkspace[]> {
  return listPaseoWorkspaces(paseo);
}

/**
 * Single-pass Space Inbox aggregator: combines linked flat tasks, active designs,
 * and strictly blocking `needsYou` signals with 1.5s TTL + singleflight coalescing,
 * automatic stateBus/SQLite invalidation, zero redundant design scans, and early `workspaceId` pushdown.
 */
export class SpaceInboxService {
  private lazySpacesStore: SpaceStore | null = null;
  private cacheByPaseo = new WeakMap<object, PaseoInboxCache>();
  private manualGeneration = 0;

  constructor(private readonly deps: SpaceInboxServiceOptions) {}

  /** Explicitly clears cached snapshots and totals (e.g. after out-of-band mutations). */
  invalidate(): void {
    this.manualGeneration += 1;
    this.cacheByPaseo = new WeakMap();
  }

  private nowMs(): number {
    return (this.deps.now ?? Date.now)();
  }

  private ttlMs(): number {
    return Math.max(0, this.deps.ttlMs ?? DEFAULT_CACHE_TTL_MS);
  }

  private cacheFor(paseo: unknown): PaseoInboxCache {
    const key = paseo && typeof paseo === "object" ? paseo : NULL_PASEO_KEY;
    let entry = this.cacheByPaseo.get(key);
    if (!entry) {
      entry = {
        globalState: null,
        globalInFlight: new Map(),
        totals: null,
        totalsInFlight: new Map(),
        singleWs: new Map(),
        singleWsInFlight: new Map(),
      };
      this.cacheByPaseo.set(key, entry);
    }
    return entry;
  }

  private computeCacheStamp(env: Record<string, string | undefined>): { stamp: string; cacheable: boolean } {
    const busGen = this.deps.stateBus?.currentVersion() ?? 0;
    const extraWs = this.deps.extraWorkspaceIds ? [...this.deps.extraWorkspaceIds()].sort().join(",") : "";
    const dataRoot = pluginDataRoot(env);
    const dbPath = unifiedDbPath(dataRoot, env);
    let dbStamp = "nodb";
    let hasDb = false;
    if (existsSync(dbPath)) {
      try {
        const db = openUnifiedDb(dataRoot, env);
        hasDb = true;
        const dvRow = db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
        const metaRows = db
          .prepare("SELECT key, value FROM schema_meta WHERE key IN ('links_revision', 'taxonomy_revision', 'spaces_revision')")
          .all() as Array<{ key: string; value: string }>;
        let linksRev = "0";
        let taxRev = "0";
        let spacesRev = "0";
        for (const row of metaRows) {
          if (row.key === "links_revision") linksRev = row.value;
          else if (row.key === "taxonomy_revision") taxRev = row.value;
          else if (row.key === "spaces_revision") spacesRev = row.value;
        }
        const boardRow = db
          .prepare("SELECT COALESCE(SUM(revision), 0) AS sum_rev, COUNT(*) AS cnt FROM boards")
          .get() as { sum_rev?: number; cnt?: number } | undefined;
        const runsRow = db
          .prepare("SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), '') AS max_u FROM execution_runs")
          .get() as { cnt?: number; max_u?: string } | undefined;
        const dsnRow = db
          .prepare("SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), '') AS max_u FROM design_records")
          .get() as { cnt?: number; max_u?: string } | undefined;
        dbStamp = `${dvRow?.data_version ?? 0}:${linksRev}:${taxRev}:${spacesRev}:${boardRow?.sum_rev ?? 0}/${boardRow?.cnt ?? 0}:${runsRow?.cnt ?? 0}/${runsRow?.max_u ?? ""}:${dsnRow?.cnt ?? 0}/${dsnRow?.max_u ?? ""}`;
      } catch {
        hasDb = false;
      }
    }
    const stamp = `${this.manualGeneration}|${busGen}|${dbStamp}|${extraWs}`;
    return { stamp, cacheable: (hasDb || Boolean(this.deps.stateBus)) && this.ttlMs() > 0 };
  }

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

  private computeTotalsFromState(state: GlobalInboxState, generatedAt: string): SpaceTotals {
    let activeSpaces = 0;
    const liteSpaceById = new Map<string, SpaceInboxEntry>();
    for (const wsId of state.candidateWsIds) {
      const ws = state.workspaceById.get(wsId) ?? null;
      const agent = state.agentReg.primaryAgentByWs.get(wsId) ?? null;
      const stored = state.storedByWs.get(wsId) ?? null;
      const archivedAgent = state.agentReg.archivedAgentByWs.get(wsId) ?? null;
      const wsLaunches = state.launchRecordsByWs.get(wsId) ?? [];
      const archived = resolveSpaceArchivedState({
        ws,
        activeAgent: agent,
        archivedAgent,
        stored,
        launches: wsLaunches,
      });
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

  private async loadLiteTasksForTotals(
    env: Record<string, string | undefined>,
  ): Promise<{ activeTasks: BoardItem[]; taskById: Map<string, BoardItem> }> {
    const dataRoot = pluginDataRoot(env);
    const dbPath = unifiedDbPath(dataRoot, env);
    if (
      this.deps.boards instanceof BoardStore
      && path.resolve(this.deps.boards.dbPath) === path.resolve(dbPath)
      && existsSync(dbPath)
    ) {
      try {
        const db = openUnifiedDb(dataRoot, env);
        const rows = db
          .prepare("SELECT id, board_id, status, pool_id FROM tasks WHERE deleted_at IS NULL AND kind = 'task'")
          .all() as Array<{ id: string; board_id: string; status: BoardItem["status"]; pool_id: string | null }>;
        const activeTasks: BoardItem[] = [];
        const taskById = new Map<string, BoardItem>();
        for (const row of rows) {
          const lite: BoardItem = {
            id: row.id,
            projectId: row.board_id,
            kind: "task",
            title: "",
            body: "",
            status: row.status,
            priority: "normal",
            pinned: false,
            poolId: row.pool_id,
            revision: 1,
            createdAt: "",
            updatedAt: "",
            deletedAt: null,
          };
          activeTasks.push(lite);
          taskById.set(row.id, lite);
        }
        return { activeTasks, taskById };
      } catch {
        /* fall back to BoardStore.readAll() */
      }
    }
    const boards = await this.deps.boards.readAll().catch(() => []);
    const activeTasks: BoardItem[] = [];
    const taskById = new Map<string, BoardItem>();
    for (const board of boards) {
      for (const item of board.items) {
        if (item.deletedAt !== null || item.kind !== "task") continue;
        activeTasks.push(item);
        taskById.set(item.id, item);
      }
    }
    return { activeTasks, taskById };
  }

  private async getGlobalInboxStateCached(
    paseo: unknown,
    env: Record<string, string | undefined>,
    root: string,
    generatedAt: string,
    force: boolean,
  ): Promise<GlobalInboxState> {
    const cache = this.cacheFor(paseo);
    const { stamp, cacheable } = this.computeCacheStamp(env);
    const now = this.nowMs();
    if (!force && cacheable && cache.globalState && cache.globalState.stamp === stamp && cache.globalState.expiresAt > now) {
      return cache.globalState.value;
    }
    const existing = !force ? cache.globalInFlight.get(stamp) : undefined;
    if (existing) return existing;

    const promise = this.collectGlobalInboxState(paseo, env, root, generatedAt, { mode: "full" })
      .then(state => {
        if (cacheable) {
          cache.globalState = { stamp, expiresAt: this.nowMs() + this.ttlMs(), value: state };
        }
        return state;
      })
      .finally(() => {
        if (cache.globalInFlight.get(stamp) === promise) {
          cache.globalInFlight.delete(stamp);
        }
      });
    cache.globalInFlight.set(stamp, promise);
    return promise;
  }

  async read(
    input: { poolId?: string | null; workspaceId?: string; includeBody?: boolean; force?: boolean },
    paseo: unknown,
  ): Promise<SpaceInboxSnapshot> {
    const generatedAt = new Date().toISOString();
    const env = this.env();
    const root = designLibraryRoot(env);
    const wsFilter = nonEmptyString(input.workspaceId);
    const poolFilter = wsFilter ? null : nonEmptyString(input.poolId);
    const force = input.force === true;

    if (wsFilter) {
      const cache = this.cacheFor(paseo);
      const { stamp, cacheable } = this.computeCacheStamp(env);
      const scopeKey = `${wsFilter}\0${input.includeBody === false ? "0" : "1"}`;
      const inFlightKey = `${scopeKey}\0${stamp}`;
      const now = this.nowMs();
      const hit = !force && cacheable ? cache.singleWs.get(scopeKey) : undefined;
      if (hit && hit.stamp === stamp && hit.expiresAt > now) {
        return hit.value;
      }
      const inFlight = !force ? cache.singleWsInFlight.get(inFlightKey) : undefined;
      if (inFlight) return inFlight;

      const promise = this.readSingleWorkspace(wsFilter, paseo, env, root, generatedAt, input.includeBody)
        .then(snapshot => {
          if (cacheable) {
            if (cache.singleWs.size >= MAX_SINGLE_WS_CACHE_ENTRIES) {
              const oldestKey = cache.singleWs.keys().next().value;
              if (oldestKey !== undefined) cache.singleWs.delete(oldestKey);
            }
            cache.singleWs.set(scopeKey, { stamp, expiresAt: this.nowMs() + this.ttlMs(), value: snapshot });
          }
          return snapshot;
        })
        .finally(() => {
          if (cache.singleWsInFlight.get(inFlightKey) === promise) {
            cache.singleWsInFlight.delete(inFlightKey);
          }
        });
      cache.singleWsInFlight.set(inFlightKey, promise);
      return promise;
    }

    const state = await this.getGlobalInboxStateCached(paseo, env, root, generatedAt, force);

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
   * Lightweight global counts for the workspace header hub button & non-Spaces toolbar badge (`spaceTotalsRpc`):
   * reuses 1.5s TTL + singleflight cache, projects minimal SQLite task columns (`id, board_id, status, pool_id`),
   * and skips task body/snapshot/tree projection, title resolution, sorting, and full Zod payload validation.
   */
  async readTotals(paseo: unknown, options?: { force?: boolean }): Promise<SpaceTotals> {
    const generatedAt = new Date().toISOString();
    const env = this.env();
    const root = designLibraryRoot(env);
    const force = options?.force === true;
    const cache = this.cacheFor(paseo);
    const { stamp, cacheable } = this.computeCacheStamp(env);
    const now = this.nowMs();

    if (!force && cacheable && cache.totals && cache.totals.stamp === stamp && cache.totals.expiresAt > now) {
      return cache.totals.value;
    }
    if (!force && cacheable && cache.globalState && cache.globalState.stamp === stamp && cache.globalState.expiresAt > now) {
      const totals = this.computeTotalsFromState(cache.globalState.value, generatedAt);
      cache.totals = { stamp, expiresAt: cache.globalState.expiresAt, value: totals };
      return totals;
    }
    const existingTotals = !force ? cache.totalsInFlight.get(stamp) : undefined;
    if (existingTotals) return existingTotals;

    const existingGlobal = !force ? cache.globalInFlight.get(stamp) : undefined;
    const promise = (
      existingGlobal
        ? existingGlobal.then(state => this.computeTotalsFromState(state, generatedAt))
        : this.collectGlobalInboxState(paseo, env, root, generatedAt, { mode: "totals" }).then(state =>
            this.computeTotalsFromState(state, generatedAt),
          )
    )
      .then(totals => {
        if (cacheable) {
          cache.totals = { stamp, expiresAt: this.nowMs() + this.ttlMs(), value: totals };
        }
        return totals;
      })
      .finally(() => {
        if (cache.totalsInFlight.get(stamp) === promise) {
          cache.totalsInFlight.delete(stamp);
        }
      });
    cache.totalsInFlight.set(stamp, promise);
    return promise;
  }

  private async collectGlobalInboxState(
    paseo: unknown,
    env: Record<string, string | undefined>,
    root: string,
    generatedAt: string,
    opts: { mode: "full" | "totals" },
  ): Promise<GlobalInboxState> {
    const loadTasks = opts.mode === "totals"
      ? this.loadLiteTasksForTotals(env)
      : this.deps.boards.readAll().catch(() => []).then(boards => {
          const activeTasks: BoardItem[] = [];
          const taskById = new Map<string, BoardItem>();
          for (const board of boards) {
            for (const item of board.items) {
              if (item.deletedAt !== null || item.kind !== "task") continue;
              activeTasks.push(item);
              taskById.set(item.id, item);
            }
          }
          return { activeTasks, taskById };
        });

    const [
      { activeTasks, taskById },
      taxonomy,
      linkIdx,
      launchResult,
      paseoWorkspaces,
      paseoAgents,
      designMetas,
      spacesFile,
      cachedTitleByWs,
    ] = await Promise.all([
      loadTasks,
      this.deps.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      this.deps.links.snapshotIndex().catch(() => null as LinkIndex | null),
      this.deps.launches.records().catch(() => ({ revision: "", records: [] as LaunchRecord[] })),
      listCachedPaseoWorkspaces(paseo),
      listPaseoAgents(paseo),
      readDesignMeta(env).catch(() => ({} as Record<string, DesignMeta>)),
      this.spacesStore().read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      opts.mode === "full"
        ? this.titleCache().snapshot().catch(() => new Map<string, string>())
        : Promise.resolve(new Map<string, string>()),
    ]);

    const launchRecords = launchResult.records ?? [];
    const { launchWsByTask, launchRecordsByWs } = indexExecutionRunsByWorkspaceAndTask(launchRecords);
    const poolById = new Map(taxonomy.pools.map(pool => [pool.id, pool]));
    const storedByWs = new Map<string, SpaceEntry>();
    for (const entry of Object.values(spacesFile.entries)) {
      if (entry.workspaceId) storedByWs.set(entry.workspaceId, entry);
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

    // SINGLE PASS over active designs via `DesignCatalogProjection` (`listDesignsWithMetaForRoot`, zero duplicate stat()).
    const designsByRef = await aggregateDesignsFromProjection({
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
    const wsDir = ws?.workspaceDirectory ?? ws?.projectRootPath;
    const cwdKey = wsDir && !wsDir.startsWith("pn:") ? keyFromDirectory(wsDir) : null;
    if (cwdKey) addCandidateKey(cwdKey);

    const [taskMap, scopedLibraryBundles] = await Promise.all([
      fetchActiveTasksByIds(this.deps.boards, rawWsTaskIds),
      candidateDesignKeys.size > 0
        ? listDesignsWithMetaForKeysInRoot(root, [...candidateDesignKeys]).catch(() => [] as DesignLibraryBundle[])
        : Promise.resolve([] as DesignLibraryBundle[]),
    ]);

    const taskById = new Map<string, BoardItem>(taskMap);
    const extraTaskIds = new Set<string>();
    for (const { entry } of scopedLibraryBundles) {
      if (entry.key === REPORT_LIBRARY_KEY) continue;
      const ref = designRef(entry.key, entry.slug);
      if (designMetas[ref]?.archived) continue;
      for (const linked of linkIdx?.tasksByDesign.get(ref) ?? []) {
        if (!taskById.has(linked.taskId)) extraTaskIds.add(linked.taskId);
      }
      const folderNoteId = /^note-(.+)$/.exec(entry.key)?.[1] ?? null;
      if (folderNoteId && !taskById.has(folderNoteId)) extraTaskIds.add(folderNoteId);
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
    const { launchWsByTask } = indexExecutionRunsByWorkspaceAndTask(launchRecords);
    const launchRecordsByWs = new Map<string, Array<{ archivedAt?: string | null }>>([[wsFilter, wsLaunches]]);

    const designsByRef = await aggregateDesignsFromProjection({
      root,
      bundles: scopedLibraryBundles,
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
