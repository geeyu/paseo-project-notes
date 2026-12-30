import pLimit from "p-limit";
import {
  effectiveItemPoolId,
  resolvePoolDisplayName,
  resolveSpaceDisplayTitle,
} from "../../shared/display-labels";
import type { LaunchRecord } from "../../shared/launch";
import { parseDesignRef } from "../../shared/links";
import type { BoardItem, TaskSummaryEntry } from "../../shared/schema";
import type { SpaceEntry } from "../../shared/spaces";
import type { Taxonomy } from "../../shared/taxonomy-schema";
import { t } from "../../shared/text";
import {
  ancestorChain,
  buildWorkTree,
  flattenWorkTree,
} from "../../shared/tree";
import { keyFromDirectory } from "../canvas/paths";
import { designLibraryRoot, readDesignMeta, type DesignMeta } from "../design-library";
import { buildLinkIndex, type LinkIndex, type LinkStore } from "../links";
import {
  isSubagentLike,
  isWorkspaceArchived,
  paseoHostGateway,
  type PaseoHostGateway,
} from "../paseo-host-gateway";
import type { SpacesService } from "../spaces";
import type { BoardStore } from "../store";
import { readTaskSummariesForBoard } from "../store/summaries";
import type { TaxonomyStore } from "../taxonomy";
import type { WorkspaceTitleCache } from "../workspace-titles";
import {
  DesignCatalogProjection,
  designCatalogProjection,
  type DesignCatalogItem,
  type DesignCatalogLaunchLike,
} from "./design-catalog-projection";

const isWorkNodeKind = (kind: BoardItem["kind"]): boolean => kind === "task" || kind === "idea";

const EMPTY_LINK_INDEX: LinkIndex = buildLinkIndex({
  version: 1,
  revision: 0,
  edges: [],
  updatedAt: "",
});

export type SpaceWorkTreeFlatNode = ReturnType<typeof flattenWorkTree<BoardItem>>[number];

export interface SpaceContextLaunchProvider {
  taskIdsForWorkspace?(wsId: string): Promise<string[]>;
  records?(options?: { itemId?: string; workspaceId?: string }): Promise<{
    records: ReadonlyArray<{ workspaceId?: string | null; itemId?: string | null }>;
  }>;
}

export interface SpaceArchivedSignals {
  ws?: { archivedAt?: string | null; archivingAt?: string | null; status?: string | null } | null;
  activeAgent?: { id: string } | null;
  archivedAgent?: { id: string } | null;
  stored?: Pick<SpaceEntry, "state"> | null;
  launches?: ReadonlyArray<{ archivedAt?: string | null }>;
}

/**
 * Single authoritative Space archived-state resolver shared across Space Inbox, Space Context,
 * Admin queries, and Task Context.
 */
export function resolveSpaceArchivedState(signals: SpaceArchivedSignals): boolean {
  if (isWorkspaceArchived(signals.ws)) return true;
  if (signals.ws || signals.activeAgent) return false;
  if (signals.stored?.state === "archived") return true;
  if (signals.archivedAgent) return true;
  if (signals.launches && signals.launches.length > 0 && signals.launches.every(r => Boolean(r.archivedAt))) {
    return true;
  }
  return false;
}

/** Single-pass index of execution runs (`LaunchRecord`) by workspaceId and taskId. */
export function indexExecutionRunsByWorkspaceAndTask<
  T extends { workspaceId?: string | null; itemId?: string | null },
>(records: readonly T[]): {
  launchWsByTask: Map<string, Set<string>>;
  launchRecordsByWs: Map<string, T[]>;
} {
  const launchWsByTask = new Map<string, Set<string>>();
  const launchRecordsByWs = new Map<string, T[]>();
  for (const record of records) {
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
        wsSet = new Set<string>();
        launchWsByTask.set(record.itemId, wsSet);
      }
      wsSet.add(record.workspaceId);
    }
  }
  return { launchWsByTask, launchRecordsByWs };
}

/** Resolves all task IDs associated with a Space via `LinkStore` (`space_task`) and `LaunchService`. */
export async function resolveSpaceTaskIds(args: {
  workspaceId: string;
  linkIndex: LinkIndex | null;
  launches?: SpaceContextLaunchProvider;
  launchTaskIds?: readonly string[];
}): Promise<string[]> {
  const fromLinks = args.linkIndex?.tasksBySpace.get(args.workspaceId) ?? [];
  const fromLaunches = args.launchTaskIds !== undefined
    ? args.launchTaskIds
    : args.launches?.taskIdsForWorkspace
      ? await args.launches.taskIdsForWorkspace(args.workspaceId).catch(() => [])
      : [];
  if (fromLaunches.length === 0) return [...fromLinks];
  return [...new Set([...fromLinks, ...fromLaunches])];
}

/** Loads active tasks by ID via indexed `BoardStore.getItemsByIds` and optionally walks ancestor chains in O(depth). */
export async function loadSpaceTasksWithAncestors(args: {
  boards: Pick<BoardStore, "getItemsByIds" | "readAll">;
  taskIds: Iterable<string>;
  includeAncestors?: boolean;
  maxAncestorDepth?: number;
  prefetchedItems?: readonly BoardItem[];
}): Promise<BoardItem[]> {
  const idSet = new Set<string>(args.taskIds);
  if (idSet.size === 0) return [];

  const byId = new Map<string, BoardItem>();
  if (args.prefetchedItems) {
    for (const item of args.prefetchedItems) {
      if (item.deletedAt === null && item.kind === "task" && idSet.has(item.id)) {
        byId.set(item.id, item);
      }
    }
  } else if (typeof args.boards.getItemsByIds === "function") {
    const fetched = await args.boards
      .getItemsByIds(idSet, { includeDeleted: false })
      .catch(() => new Map<string, { item: BoardItem; projectId: string }>());
    for (const { item } of fetched.values()) {
      if (item.deletedAt === null && item.kind === "task") {
        byId.set(item.id, item);
      }
    }
  } else {
    const snapshots = await args.boards.readAll().catch(() => []);
    for (const board of snapshots) {
      for (const item of board.items) {
        if (item.deletedAt === null && item.kind === "task" && idSet.has(item.id)) {
          byId.set(item.id, item);
        }
      }
    }
  }

  if (args.includeAncestors) {
    const maxDepth = args.maxAncestorDepth ?? 8;
    if (args.prefetchedItems) {
      const prefetchedById = new Map<string, BoardItem>();
      for (const item of args.prefetchedItems) {
        if (item.deletedAt === null && item.kind === "task") prefetchedById.set(item.id, item);
      }
      let frontier = [...byId.values()]
        .map(item => item.parentId)
        .filter((pid): pid is string => Boolean(pid && !byId.has(pid)));
      let depth = 0;
      while (frontier.length > 0 && depth < maxDepth) {
        depth += 1;
        const next: string[] = [];
        for (const pid of frontier) {
          const parent = prefetchedById.get(pid);
          if (!parent || byId.has(parent.id)) continue;
          byId.set(parent.id, parent);
          if (parent.parentId && !byId.has(parent.parentId)) next.push(parent.parentId);
        }
        frontier = next;
      }
    } else if (typeof args.boards.getItemsByIds === "function") {
      let frontier = [...byId.values()]
        .map(item => item.parentId)
        .filter((pid): pid is string => Boolean(pid && !byId.has(pid)));
      let depth = 0;
      while (frontier.length > 0 && depth < maxDepth) {
        depth += 1;
        const parents = await args.boards
          .getItemsByIds(frontier, { includeDeleted: false })
          .catch(() => new Map<string, { item: BoardItem; projectId: string }>());
        const nextFrontier: string[] = [];
        for (const { item } of parents.values()) {
          if (item.deletedAt !== null || item.kind !== "task" || byId.has(item.id)) continue;
          byId.set(item.id, item);
          if (item.parentId && !byId.has(item.parentId)) nextFrontier.push(item.parentId);
        }
        frontier = nextFrontier;
      }
    }
  }

  return [...byId.values()];
}

export interface LoadSpaceContextInput {
  workspaceId: string;
  cwd?: string | null;
  wsName?: string | null;
  wsTitle?: string | null;
  wsStatus?: string | null;
  stored?: SpaceEntry | null;
  cachedTitle?: string | null;
  boards: Pick<BoardStore, "getItemsByIds" | "readAll">;
  links?: Pick<LinkStore, "snapshotIndex">;
  linkIndex?: LinkIndex | null;
  taxonomy?: Pick<TaxonomyStore, "read">;
  prefetchedTaxonomy?: Taxonomy;
  launches?: SpaceContextLaunchProvider;
  launchTaskIds?: readonly string[];
  launchRecords?: readonly DesignCatalogLaunchLike[];
  prefetchedItems?: readonly BoardItem[];
  prefetchedDesigns?: readonly DesignCatalogItem[];
  includeTaskAncestors?: boolean;
  includeArchivedDesigns?: boolean;
  includeManifest?: boolean;
  env?: Record<string, string | undefined>;
  root?: string;
}

export interface SpaceContextResult {
  workspaceId: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  state: string;
  archived: boolean;
  cwd: string | null;
  cwdDesignKey: string | null;
  taskIds: string[];
  tasks: BoardItem[];
  taskTree: SpaceWorkTreeFlatNode[];
  designIds: string[];
  designs: DesignCatalogItem[];
}

export interface LoadTaskContextInput {
  itemId: string;
  paseo: unknown;
  boards: BoardStore;
  links: LinkStore;
  launches: {
    records(options?: { itemId?: string }): Promise<{ records: LaunchRecord[] }>;
  };
  taxonomy: TaxonomyStore;
  spaces: Pick<SpacesService, "read">;
  hostGateway?: PaseoHostGateway;
  workspaceTitles: WorkspaceTitleCache;
  listActiveAgentIds?: (paseo: unknown, candidateIds?: readonly string[]) => Promise<Set<string> | null>;
  latestAgentOf?: (workspaceId: string) => string | null;
  env?: Record<string, string | undefined>;
}

export interface TaskContextResult {
  task: BoardItem | null;
  ancestors: BoardItem[];
  descendants: BoardItem[];
  linkedSpaces: Array<{
    workspaceId: string;
    title: string;
    poolId: string | null;
    poolName: string | null;
    agentId: string | null;
    agentStatus: string | null;
    archived: boolean;
  }>;
  linkedDesigns: Array<{
    key: string;
    slug: string;
    title: string;
    lifecycleState: string;
    openDecisions: number;
    artboardCount: number;
    needsDevSync: boolean;
    activeBaseline: string | null;
    workingVersion: string | null;
  }>;
  summaries: TaskSummaryEntry[];
}

/**
 * Single authoritative CQRS Read Projection for `Space × Tasks × Designs × ExecutionRuns`.
 * Backs Live Space Context prompt injection (`hooks.ts`), Admin `overview` / `pm_get(space)`,
 * `readTaskContextRpc` (`rpc-board.ts`), and `SpaceInboxService` helpers.
 */
export class SpaceContextProjection {
  constructor(private readonly designCatalog: DesignCatalogProjection = designCatalogProjection) {}

  async loadSpaceContext(input: LoadSpaceContextInput): Promise<SpaceContextResult> {
    const env = input.env ?? process.env;
    const root = input.root ?? designLibraryRoot(env);
    const workspaceId = input.workspaceId.trim();
    const cwd = input.cwd && !input.cwd.startsWith("pn:") ? input.cwd : null;
    const cwdDesignKey = cwd ? keyFromDirectory(cwd) : null;

    const [linkIndex, tax] = await Promise.all([
      input.linkIndex !== undefined
        ? Promise.resolve(input.linkIndex ?? EMPTY_LINK_INDEX)
        : input.links
          ? input.links.snapshotIndex().catch(() => EMPTY_LINK_INDEX)
          : Promise.resolve(EMPTY_LINK_INDEX),
      input.prefetchedTaxonomy !== undefined
        ? Promise.resolve(input.prefetchedTaxonomy)
        : input.taxonomy
          ? input.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] }))
          : Promise.resolve({ revision: 0, pools: [], filters: [] }),
    ]);

    const taskIds = await resolveSpaceTaskIds({
      workspaceId,
      linkIndex,
      launches: input.launches,
      launchTaskIds: input.launchTaskIds,
    });
    const taskIdSet = new Set(taskIds);

    const tasks = await loadSpaceTasksWithAncestors({
      boards: input.boards,
      taskIds: taskIdSet,
      includeAncestors: input.includeTaskAncestors,
      prefetchedItems: input.prefetchedItems,
    });
    const taskTree = flattenWorkTree(buildWorkTree(tasks));

    const directDesignIds = new Set<string>(linkIndex.designsBySpace.get(workspaceId) ?? []);
    for (const taskId of taskIdSet) {
      for (const dl of linkIndex.designsByTask.get(taskId) ?? []) {
        directDesignIds.add(dl.designId);
      }
    }

    let designs: DesignCatalogItem[];
    if (input.prefetchedDesigns !== undefined) {
      designs = input.prefetchedDesigns.filter(design => {
        if (!input.includeArchivedDesigns && design.archived) return false;
        return (
          directDesignIds.has(design.designId)
          || (Boolean(cwdDesignKey) && design.key === cwdDesignKey)
          || design.taskIds.some(tid => taskIdSet.has(tid))
        );
      });
    } else {
      const candidateKeys = new Set<string>();
      for (const ref of directDesignIds) {
        const parsed = parseDesignRef(ref);
        if (parsed) candidateKeys.add(parsed.key);
      }
      if (cwdDesignKey) candidateKeys.add(cwdDesignKey);
      for (const tid of taskIdSet) {
        candidateKeys.add(`note-${tid}`);
      }
      const designMetas = taskIdSet.size > 0
        ? await readDesignMeta(env).catch((): Record<string, DesignMeta> => ({}))
        : undefined;
      if (designMetas) {
        for (const [metaKey, entry] of Object.entries(designMetas)) {
          if (entry.noteId && taskIdSet.has(entry.noteId)) {
            const key = metaKey.split("/")[0];
            if (key) candidateKeys.add(key);
          }
        }
      }
      if (candidateKeys.size > 0) {
        const catalog = await this.designCatalog.query({
          root,
          env,
          keys: [...candidateKeys],
          items: tasks,
          pools: tax.pools,
          linkIndex,
          ...(designMetas ? { designMetas } : {}),
          ...(input.launchRecords ? { launchRecords: input.launchRecords } : {}),
          includeReports: false,
          includeComments: false,
          includeManifest: input.includeManifest !== false,
          excludeArchived: !input.includeArchivedDesigns,
          cwdKeyToWsIds: cwdDesignKey ? new Map([[cwdDesignKey, [workspaceId]]]) : undefined,
        });
        designs = catalog.items.filter(design =>
          directDesignIds.has(design.designId)
          || (Boolean(cwdDesignKey) && design.key === cwdDesignKey)
          || design.taskIds.some(tid => taskIdSet.has(tid)),
        );
      } else {
        designs = [];
      }
    }

    const designIds = new Set<string>(directDesignIds);
    for (const d of designs) designIds.add(d.designId);

    const poolNames = new Map(tax.pools.map(p => [p.id, p.name]));
    const storedPoolId = input.stored ? effectiveItemPoolId(input.stored) : null;
    const projectId = linkIndex.projectBySpace.get(workspaceId) ?? storedPoolId ?? null;
    const projectName = resolvePoolDisplayName(projectId, { lookup: poolNames, fallback: null });
    const archived = resolveSpaceArchivedState({
      ws: input.wsStatus ? { status: input.wsStatus } : null,
      stored: input.stored ?? null,
    });
    const state = archived
      ? "archived"
      : (input.stored?.state && input.stored.state !== "archived"
        ? input.stored.state
        : (input.wsStatus ?? "active"));
    const title = resolveSpaceDisplayTitle({
      wsTitle: input.wsTitle ?? input.wsName,
      wsName: input.wsName,
      storedTitle: input.stored?.title,
      cachedTitle: input.cachedTitle,
      taskTitles: tasks.map(task => task.title),
      archived,
      formatMultiTask: (first, count) =>
        t("boot.spaceMultiTaskTitle", { title: first, count }) || `${first} (+${count - 1})`,
      untitledFallback: t("boot.spaceUntitled"),
      archivedFallback: t("boot.spaceArchivedUntitled"),
    });

    return {
      workspaceId,
      title,
      projectId,
      projectName,
      state,
      archived,
      cwd,
      cwdDesignKey,
      taskIds,
      tasks,
      taskTree,
      designIds: [...designIds],
      designs,
    };
  }

  /**
   * Authoritative Task Context assembler backing `readTaskContextRpc`:
   * loads task + O(depth) ancestors + descendants + hydrated linked Spaces + unified DesignCatalog designs.
   */
  async loadTaskContext(input: LoadTaskContextInput): Promise<TaskContextResult> {
    const {
      itemId,
      paseo,
      boards,
      links,
      launches,
      taxonomy,
      spaces,
      workspaceTitles,
      listActiveAgentIds,
      latestAgentOf,
    } = input;
    const gateway = input.hostGateway ?? paseoHostGateway;
    const env = input.env ?? process.env;

    const trimmedId = itemId.trim();
    const lookupId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmedId)
      ? trimmedId.toLowerCase()
      : trimmedId;
    const directMap = await boards
      .getItemsByIds([lookupId], { includeDeleted: true })
      .catch(() => new Map<string, { item: BoardItem; projectId: string }>());
    let found = directMap.get(lookupId) ?? null;
    if (!found && /^[0-9a-f]{8}[0-9a-f-]{0,28}$/i.test(trimmedId)) {
      const matches = (await boards.findItemsByPrefix(trimmedId, { includeDeleted: true, limit: 2 }).catch(() => []))
        .filter(m => m.item.kind !== "prompt");
      if (matches.length === 1) found = matches[0]!;
    }
    if (!found) {
      return { task: null, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [], summaries: [] };
    }
    const task = found.item;

    // Load ONLY the task's own board (O(single-board), never boards.readAll()).
    const board = await boards
      .read(found.projectId)
      .catch(() => ({ projectId: found.projectId, revision: 0, items: [] as BoardItem[] }));
    const activeTasks = board.items.filter(item => item.deletedAt === null && isWorkNodeKind(item.kind));
    const boardById = new Map(activeTasks.map(item => [item.id, item]));
    if (!boardById.has(task.id)) boardById.set(task.id, task);

    let ancestors = ancestorChain([...boardById.values()], task.id);
    let topMissingParent = (ancestors[0] ?? task).parentId ?? null;
    let depthGuard = 0;
    const seenAnc = new Set<string>([task.id, ...ancestors.map(a => a.id)]);
    while (topMissingParent && !seenAnc.has(topMissingParent) && depthGuard < 16) {
      depthGuard += 1;
      const parentHit = (await boards.getItemsByIds([topMissingParent], { includeDeleted: false }).catch(() => new Map()))
        .get(topMissingParent);
      if (!parentHit || parentHit.item.deletedAt !== null || !isWorkNodeKind(parentHit.item.kind)) break;
      seenAnc.add(parentHit.item.id);
      ancestors = [parentHit.item, ...ancestors];
      topMissingParent = parentHit.item.parentId ?? null;
    }

    const rawDescendants = (await boards.getDescendants(task.id).catch(() => [] as BoardItem[]))
      .filter(item => item.deletedAt === null && isWorkNodeKind(item.kind));
    const descendants = rawDescendants.length > 0
      ? flattenWorkTree(buildWorkTree([task, ...rawDescendants]))
          .filter(node => node.item.id !== task.id)
          .map(node => node.item)
      : [];

    const [linkIdx, launchRes, tax, spacesFile, listedAgents, designMeta] = await Promise.all([
      links.snapshotIndex().catch(() => null),
      launches.records({ itemId: task.id }).catch(() => ({ records: [] as LaunchRecord[] })),
      taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
      gateway.listAgents(paseo, { includeArchived: false, pageLimit: 200, timeoutMs: 2_500 }),
      readDesignMeta(env).catch((): Record<string, DesignMeta> => ({})),
    ]);

    const poolNames = new Map(tax.pools.map(p => [p.id, p.name]));
    const storedSpaceById = new Map(Object.values(spacesFile.entries).map(entry => [entry.workspaceId, entry]));
    const latestAgentByWs = new Map<string, { id: string; status: string | null; title: string | null; stamp: string }>();
    const archivedAgentByWs = new Map<string, { id: string; title: string | null; stamp: string }>();
    for (const ag of listedAgents.agents) {
      if (!ag.workspaceId || isSubagentLike(ag)) continue;
      const stamp = ag.updatedAt ?? ag.createdAt ?? "";
      if (ag.archivedAt) {
        const prevArch = archivedAgentByWs.get(ag.workspaceId);
        if (!prevArch || stamp > prevArch.stamp) {
          archivedAgentByWs.set(ag.workspaceId, {
            id: ag.id,
            title: ag.title ?? prevArch?.title ?? null,
            stamp,
          });
        } else if (!prevArch.title && ag.title) {
          archivedAgentByWs.set(ag.workspaceId, { ...prevArch, title: ag.title });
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
    const launchesByWs = new Map<string, LaunchRecord[]>();
    const launchAgentByWs = new Map<string, string>();
    const launchFallbackAgentByWs = new Map<string, string>();
    for (const rec of launchRes.records) {
      if (rec.workspaceId) {
        spaceIdSet.add(rec.workspaceId);
        let wsLaunches = launchesByWs.get(rec.workspaceId);
        if (!wsLaunches) {
          wsLaunches = [];
          launchesByWs.set(rec.workspaceId, wsLaunches);
        }
        wsLaunches.push(rec);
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

    const wsById = await gateway.hydrateWorkspacesBatch(paseo, spaceIdSet, {
      listTimeoutMs: 2_500,
      refTimeoutMs: 1_500,
      maxHydrate: 12,
      concurrency: 6,
    });

    const hydratedAgentsByWs = new Map<string, { id: string; status: string | null; title: string | null }>();
    const missingAgentEntries: Array<{ wsId: string; agentId: string }> = [];
    for (const workspaceId of spaceIdSet) {
      if (latestAgentByWs.has(workspaceId)) continue;
      const candidateId =
        launchAgentByWs.get(workspaceId)
        ?? latestAgentOf?.(workspaceId)
        ?? launchFallbackAgentByWs.get(workspaceId)
        ?? null;
      if (candidateId) missingAgentEntries.push({ wsId: workspaceId, agentId: candidateId });
    }
    if (missingAgentEntries.length > 0) {
      const agLimit = pLimit(6);
      await Promise.all(
        missingAgentEntries.slice(0, 12).map(({ wsId, agentId }) =>
          agLimit(async () => {
            const ag = await gateway.inspectAgent(paseo, agentId, { timeoutMs: 1_500, fallbackToList: false });
            if (!ag) return;
            if (!ag.archivedAt) {
              hydratedAgentsByWs.set(wsId, { id: ag.id, status: ag.status, title: ag.title });
            } else {
              const prevArch = archivedAgentByWs.get(wsId);
              if (!prevArch) {
                archivedAgentByWs.set(wsId, { id: ag.id, title: ag.title ?? null, stamp: "" });
              } else if (!prevArch.title && ag.title) {
                archivedAgentByWs.set(wsId, { ...prevArch, title: ag.title });
              }
            }
          }),
        ),
      );
    }

    const cachedTitles = await workspaceTitles.snapshot().catch(() => new Map<string, string>());
    const linkedSpaces = [...spaceIdSet].map(workspaceId => {
      const liveWs = wsById.get(workspaceId) ?? null;
      const storedWs = storedSpaceById.get(workspaceId) ?? null;
      const poolId = linkIdx?.projectBySpace.get(workspaceId) ?? (storedWs ? effectiveItemPoolId(storedWs) : null);
      const activeAgent = latestAgentByWs.get(workspaceId) ?? hydratedAgentsByWs.get(workspaceId) ?? null;
      const archivedAgent = archivedAgentByWs.get(workspaceId) ?? null;
      const wsLaunches = launchesByWs.get(workspaceId) ?? [];
      const agentTitle = activeAgent?.title ?? archivedAgent?.title ?? null;
      const archived = resolveSpaceArchivedState({
        ws: liveWs,
        activeAgent,
        archivedAgent,
        stored: storedWs,
        launches: wsLaunches,
      });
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
        agentId: archived
          ? null
          : (activeAgent?.id ?? launchAgentByWs.get(workspaceId) ?? latestAgentOf?.(workspaceId) ?? null),
        agentStatus: archived ? null : (activeAgent?.status ?? null),
        archived,
      };
    });

    const candidateAgentIds = launchRes.records
      .filter(r => !r.archivedAt && Boolean(r.agentId))
      .map(r => r.agentId!);
    const activeIds = candidateAgentIds.length > 0 && listActiveAgentIds
      ? await listActiveAgentIds(paseo, candidateAgentIds).catch(() => null)
      : null;

    // Route linkedDesigns through the authoritative DesignCatalogProjection.
    const catalog = await this.designCatalog.query({
      env,
      itemId: task.id,
      items: [task, ...ancestors, ...descendants],
      pools: tax.pools,
      linkIndex: linkIdx,
      designMetas: designMeta,
      launchRecords: launchRes.records,
      activeAgentIds: activeIds,
      includeReports: false,
      includeComments: false,
      includeManifest: true,
      // Keep non-manually-archived designs visible on a task's context card even after the task itself is done.
      excludeArchived: false,
    });
    const linkedDesigns = catalog.items
      .filter(item => !designMeta[item.designId]?.archived)
      .map(item => {
        const explicitCount = (item as DesignCatalogItem & { artboardCount?: unknown }).artboardCount;
        const rawArtboardCount =
          typeof explicitCount === "number"
            ? explicitCount
            : Array.isArray(item.artboardRefs) && item.artboardRefs.length > 0
              ? item.artboardRefs.length
              : Array.isArray(item.artboards)
                ? item.artboards.length
                : 0;
        const artboardCount = Number.isFinite(rawArtboardCount) && rawArtboardCount >= 0
          ? Math.trunc(rawArtboardCount)
          : 0;
        return {
          key: item.key,
          slug: item.slug,
          title: item.title,
          lifecycleState: item.lifecycleState,
          openDecisions: item.openDecisions,
          artboardCount,
          needsDevSync: item.needsDevSync,
          activeBaseline: item.activeBaseline,
          workingVersion: item.workingVersion,
        };
      });

    const summaries = await readTaskSummariesForBoard(boards, task).catch(() => [] as TaskSummaryEntry[]);

    return {
      task,
      ancestors,
      descendants,
      linkedSpaces,
      linkedDesigns,
      summaries,
    };
  }
}

export const spaceContextProjection = new SpaceContextProjection();
