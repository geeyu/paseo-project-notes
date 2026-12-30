import { t } from "../shared/text";
import * as paseoClient from "@getpaseo/plugin/client";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { keepPreviousData, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  INBOX_PROJECT_ID,
  searchItemsRpc,
  writeBoardRpc,
  type BoardItem,
  type BoardProject,
  type BoardSnapshot,
  type NoteFields,
  type TaskStatus,
  type UnavailableBoard,
} from "../shared/board";
import { effectiveItemPoolId, resolvePoolDisplayName, sanitizeDesignLabel } from "../shared/display-labels";
import { NO_REPO_ID, orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import { collectTags } from "../shared/organize";
import { promptsReadRpc, type PromptItem, type PromptsFile } from "../shared/prompts";
import { undoTaskTransitionRpc } from "../shared/reconcile";
import { designLibraryListRpc, reportExportRpc, reportListRpc } from "../shared/report-rpc";
import {
  defaultShareHostConfig,
  toReportExportRpcInput,
  type AttachedReportSummary,
  type DesignLibraryEntryView,
  type ExportRecord,
  type ShareHostCandidate,
  type ShareHostConfig,
} from "../shared/report-schema";
import { spaceDismissNeedsYouRpc, spaceInboxRpc, type SpaceInboxEntry, type SpaceInboxSnapshot } from "../shared/space-checklist";
import { readTaxonomyRpc, writeTaxonomyRpc, type Pool, type SavedFilter, type TaxonomyOperation } from "../shared/taxonomy";
import { indexWorkTreeRollups } from "../shared/tree";
import type { AgentDirectory } from "./agent-directory";
import type { PerformBoardWrite } from "./board-actions";
import type {
  BoardActionsContextValue,
  BoardDataContextValue,
  BoardOverlayContextValue,
} from "./board-context";
import { useBoardControllerActions } from "./board-controller-actions";
import { useBoardQuickPrompts } from "./board-quick";
import {
  boardViewFlags,
  boundRepoIds,
  collectLaunchIds,
  computeStats,
  countKinds,
  countWorkViews,
  createProjectLookup,
  designIdsOf,
  errorText,
  filterBoardHierarchy,
  filterSearched,
  filterVisibleItems,
  groupByStatus,
  indexItems,
  inferDraftFields,
  isInboxItem,
  isWorkItem,
  normalizeBoardView,
  poolIdOf,
  poolLabelOf,
  repoOptionsOf,
  reposForPool,
  rootDraft,
  selectWorkScopedItems,
  selectedItemsOf,
  splitItems,
  syncStateOf,
  unavailableText,
  type BoardView,
} from "./board-selectors";
import { DESIGN_BATCH, useDesignStatus } from "./design";
import type { Editor } from "./editor";
import { copyShareUrl, displayShareUrl } from "./export";
import { LIVE_PHASES, launchEntries, primaryLaunch } from "./launch-status";
import { useLaunchLinks } from "./launch-ui";
import { getTaskMutationService, nextMutationRequestId } from "./mutations/task-mutation-service";
import {
  activeDesignFocus,
  createInitialOverlayState,
  isAnyOverlayOpen,
  isPoolManagerOpen,
  isPrimaryOverlayBlocked,
  overlayReducer,
  type DesignCreatePrefill,
  type DesignFocusRequest,
  type DoneConfirmation,
  type ExportPreset,
} from "./overlay-state";
import {
  openPromptScreen,
  openSpaceCockpit,
  openSpaceWorkspace,
  resolveHostId,
  type ResolvedDesignAuthorityRef,
} from "./primitives/host-bridge";
import { invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "./queries/keys";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";
import type { QuickStore } from "./quick-store";
import type { NotesFilters } from "./store";
import type { DashboardData } from "./sync";
import { itemKey, type ArchiveTab } from "./ui";
import { useForeground } from "./use-foreground";
import { useWorkbenchActions, useWorkbenchSelector } from "./workbench-state";

export { compareItems, errorText, unavailableText, BOARD_MIN_WIDTH, type BoardView } from "./board-selectors";
export { useBoardDashboard } from "./board-dashboard";
export type { DesignCreatePrefill, DesignFocusRequest, DoneConfirmation, ExportPreset };

/** Live copies the resident plugin keeps for the board: the agent directory and the quick prompt list. */
export interface NotesServices {
  directory: AgentDirectory;
  quick: QuickStore;
  openWorkspace?: (workspaceId: string) => void;
  openDesignDialog?: (itemId: string, agentId?: string) => boolean;
  openLatestDesignDialog?: (workspaceId: string, agentId?: string, itemId?: string) => boolean;
  setPromptCount?: (count: number, hostId?: string) => void;
  openTaskDialog?: (itemId: string, agentId?: string) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
}

export type HostProps = PluginSurfaceProps & {
  services?: NotesServices;
  params?: PluginScreenProps["params"];
  openScreen?: PluginScreenProps["openScreen"];
};

export const COMPACT_BELOW = 560;
const NO_PROJECTS: BoardProject[] = [];
const NO_BOARDS: BoardSnapshot[] = [];
const NO_UNAVAILABLE: UnavailableBoard[] = [];
const NO_POOLS: Pool[] = [];
const NO_FILTERS: SavedFilter[] = [];
const NO_DESIGNS: DesignLibraryEntryView[] = [];
const NO_ATTACHED_REPORTS: AttachedReportSummary[] = [];
const NO_PROMPTS: PromptItem[] = [];
const NO_INBOX_SPACES: readonly SpaceInboxEntry[] = [];
const EMPTY_NEEDS_IDS: ReadonlySet<string> = new Set();
const NEEDS_PHASES = new Set(["needs", "check", "failed"]);

// Module-level capability check so React hooks are NEVER called conditionally or inside try/catch.
function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | null {
  try {
    const value = paseoClient[name];
    return typeof value === "function" ? value : null;
  } catch {
    return null;
  }
}
const rawUsePaseo = safeClientExport("usePaseo");
const useSafePaseo: () => ReturnType<typeof paseoClient.usePaseo> | null = rawUsePaseo ?? (() => null);

export interface BoardControllerInput {
  host: HostProps["host"];
  layout: HostProps["layout"];
  navigation?: HostProps["navigation"];
  openScreen?: HostProps["openScreen"];
  services?: NotesServices;
  params?: HostProps["params"];
  defaultProjectId?: string;
  compact: boolean;
  width: number;
  visible: boolean;
  dashboard: UseQueryResult<DashboardData, Error>;
  onIncludeTrashChange?: (includeTrash: boolean) => void;
}

export function useBoardController({
  host,
  layout,
  navigation,
  openScreen,
  services,
  params,
  defaultProjectId,
  compact,
  width,
  visible,
  dashboard: board,
  onIncludeTrashChange,
}: BoardControllerInput): {
  data: BoardDataContextValue;
  actions: BoardActionsContextValue;
  overlay: BoardOverlayContextValue;
} {
  const hostId = resolveHostId(host);
  const write = useRpc(writeBoardRpc);
  const loadSearchItems = useRpc(searchItemsRpc);
  const orchestrate = useRpc(orchestrateRpc);
  const loadSpaceInbox = useRpc(spaceInboxRpc);
  const dismissNeedsYouRpc = useRpc(spaceDismissNeedsYouRpc);
  const undoTaskTransitionRpcCall = useRpc(undoTaskTransitionRpc);
  const readPromptsRpc = useRpc(promptsReadRpc);
  const unbindWorkspace = useRpc(unbindWorkspaceRpc);
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const loadLibrary = useRpc(designLibraryListRpc);
  const loadTaxonomy = useRpc(readTaxonomyRpc);
  const saveTaxonomy = useRpc(writeTaxonomyRpc);

  const paseo = useSafePaseo();
  const toast = useToast();
  const queryClient = usePluginQueryClient();
  const mutationService = useMemo(() => getTaskMutationService(hostId, queryClient), [hostId, queryClient]);

  const mounted = useRef(true);
  const starting = useRef(new Set<string>());
  const lastRequest = useRef(new Map<string, { fingerprint: string; id: string }>());
  const focusInboxCaptureRef = useRef<(() => void) | null>(null);
  const compactRef = useRef(compact);
  compactRef.current = compact;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => mutationService.getBusyKeys());
  useEffect(() => {
    setBusyKeys(mutationService.getBusyKeys());
    return mutationService.subscribeBusy(() => {
      if (mounted.current) setBusyKeys(mutationService.getBusyKeys());
    });
  }, [mutationService]);

  const hostBridge = useMemo(() => ({
    host,
    id: hostId,
    serverId: hostId,
    navigation,
    openScreen,
    services,
  }), [host, hostId, navigation, openScreen, services]);

  // Fine-grained WorkbenchState selector (includes persisted `filterBarOpen` to fix filterBarOpen amnesia).
  const wbActions = useWorkbenchActions(hostId);
  const wb = useWorkbenchSelector(
    hostId,
    state => ({
      view: state.view,
      poolId: state.poolId,
      needsOnly: state.needsOnly,
      workType: state.workType,
      priority: state.priority,
      boardLayout: state.boardLayout,
      boardFlatMode: state.boardFlatMode,
      treeIncludeInbox: state.treeIncludeInbox,
      filterBarOpen: state.filterBarOpen,
      search: state.search,
      includeTrash: state.includeTrash,
      kind: state.kind,
    }),
    (a, b) =>
      a.view === b.view
      && a.poolId === b.poolId
      && a.needsOnly === b.needsOnly
      && a.workType === b.workType
      && a.priority === b.priority
      && a.boardLayout === b.boardLayout
      && a.boardFlatMode === b.boardFlatMode
      && a.treeIncludeInbox === b.treeIncludeInbox
      && a.filterBarOpen === b.filterBarOpen
      && a.search === b.search
      && a.includeTrash === b.includeTrash
      && a.kind === b.kind,
  );

  const {
    patch: wbPatch,
    resetFilters: wbResetFilters,
    switchView: wbSwitchView,
    setSearch: wbSetSearch,
    store: wbStore,
  } = wbActions;

  // `WorkbenchState` directly satisfies `NotesFilters` (zero wrapper adapter / translation noise).
  const filters: NotesFilters = wb;
  const setFilters = useCallback((patch: Partial<NotesFilters>) => {
    const next: Partial<typeof wb> = {};
    let hasChange = false;
    if ("poolId" in patch) { next.poolId = patch.poolId ?? null; hasChange = true; }
    if ("workType" in patch) { next.workType = patch.workType && patch.workType !== "all" ? patch.workType : null; hasChange = true; }
    if ("priority" in patch) { next.priority = patch.priority === "high" ? "high" : null; hasChange = true; }
    if ("kind" in patch && patch.kind !== undefined) { next.kind = patch.kind; hasChange = true; }
    if ("includeTrash" in patch && patch.includeTrash !== undefined) { next.includeTrash = patch.includeTrash; hasChange = true; }
    if (hasChange) wbPatch(next);
  }, [wbPatch]);

  // ── Two-slot Overlay State Machine (replaces all 22 scattered modal booleans/objects) ─────────
  const [overlayState, dispatchOverlay] = useReducer(
    overlayReducer,
    params?.view === "quick" ? ({ kind: "quickPrompts" } as const) : null,
    createInitialOverlayState,
  );

  const [activeSavedFilterId, setActiveSavedFilterId] = useState<string | null>(null);
  const [closedSections, setClosedSections] = useState<ReadonlySet<string>>(() => new Set(["status:done"]));
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [startingSpace, setStartingSpace] = useState(false);
  const [capturingInbox, setCapturingInbox] = useState(false);
  const [purging, setPurging] = useState(false);
  const [savingEditor, setSavingEditor] = useState(false);
  const savingEditorRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [sharingDesignKey, setSharingDesignKey] = useState<string | null>(null);
  const [fallbackDetailItem, setFallbackDetailItem] = useState<BoardItem | null>(null);

  const archiveOpen = overlayState.primary?.kind === "archive";
  useEffect(() => {
    onIncludeTrashChange?.(archiveOpen || wb.includeTrash);
  }, [archiveOpen, wb.includeTrash, onIncludeTrashChange]);

  const view: BoardView = wb.view;
  const boardLayout = wb.boardLayout === "kanban";
  const boardFlatMode = wb.boardFlatMode;
  const treeIncludeInbox = wb.treeIncludeInbox;
  const needsOnly = wb.needsOnly;
  const filterBarOpen = wb.filterBarOpen ?? !compact;

  const setBoardLayout = useCallback((kanban: boolean) => {
    wbPatch({ boardLayout: kanban ? "kanban" : "list" });
  }, [wbPatch]);
  const setBoardFlatMode = useCallback((flat: boolean) => {
    wbPatch({ boardFlatMode: flat });
  }, [wbPatch]);
  const setTreeIncludeInbox = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    const next = typeof value === "function" ? value(wbStore.getState().treeIncludeInbox) : value;
    wbPatch({ treeIncludeInbox: next });
  }, [wbPatch, wbStore]);
  const setFilterBarOpen = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    const current = wbStore.getState().filterBarOpen ?? !compactRef.current;
    const next = typeof value === "function" ? value(current) : value;
    wbPatch({ filterBarOpen: next });
  }, [wbPatch, wbStore]);
  const toggleNeedsOnly = useCallback(() => {
    wbPatch({ needsOnly: !wbStore.getState().needsOnly });
  }, [wbPatch, wbStore]);
  const setPoolScope = useCallback((poolId: string | null) => {
    setActiveSavedFilterId(null);
    wbPatch({ poolId });
  }, [wbPatch]);
  const clearFilters = useCallback(() => {
    setActiveSavedFilterId(null);
    wbResetFilters();
    wbPatch({ boardFlatMode: false });
    wbSetSearch("");
  }, [wbResetFilters, wbPatch, wbSetSearch]);
  const resetViewFilters = clearFilters;
  const switchView = useCallback((next: BoardView) => {
    wbSwitchView(next);
  }, [wbSwitchView]);

  const openPromptsScreen = useCallback(() => {
    openPromptScreen(hostBridge);
  }, [hostBridge]);
  const openSpaceCockpitEntry = useCallback((opts?: { tab?: "space" | "global"; workspaceId?: string | null }) => {
    if (opts?.workspaceId) {
      openSpaceCockpit(hostBridge, { tab: opts.tab ?? "space", workspaceId: opts.workspaceId, poolId: wb.poolId });
      return;
    }
    openSpaceCockpit(hostBridge, { tab: opts?.tab ?? "global", poolId: wb.poolId });
  }, [hostBridge, wb.poolId]);

  const appliedViewNav = useRef<{ params: unknown; rawView: string; pool: string | null } | null>(null);
  useEffect(() => {
    const rawView = typeof params?.view === "string" ? params.view : null;
    const rawPool = typeof params?.pool === "string" && params.pool.trim() ? params.pool.trim() : null;
    if (!rawView && !rawPool) {
      appliedViewNav.current = null;
      return;
    }
    if (
      appliedViewNav.current
      && appliedViewNav.current.params === params
      && appliedViewNav.current.rawView === (rawView ?? "")
      && appliedViewNav.current.pool === rawPool
    ) {
      return;
    }
    appliedViewNav.current = { params, rawView: rawView ?? "", pool: rawPool };
    if (rawView === "prompt") {
      openPromptScreen(hostBridge);
      return;
    }
    const mapped = rawView ? normalizeBoardView(rawView) : null;
    if (mapped && rawPool) wbPatch({ view: mapped, poolId: rawPool });
    else if (mapped) wbSwitchView(mapped);
    else if (rawPool) wbPatch({ poolId: rawPool });
  }, [params, hostBridge, wbPatch, wbSwitchView]);

  const openAgent = useMemo(
    () => (navigation?.openAgent ? (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) : undefined),
    [navigation, hostId],
  );
  const openWorkspace = useCallback((workspaceId: string) => {
    openSpaceWorkspace(hostBridge, workspaceId);
  }, [hostBridge]);
  const launches = useLaunchLinks({ directory: services?.directory, hostId, enabled: visible, open: openAgent });

  const quickOpen = overlayState.primary?.kind === "quickPrompts";
  const promptsKey = useMemo(() => [...queryKeys.prompts(hostId), quickOpen ? "all" : "active"] as const, [hostId, quickOpen]);
  const promptsQuery = useQuery<PromptsFile | null>({
    queryKey: promptsKey,
    enabled: visible,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      try {
        return await readPromptsRpc({ includeDeleted: quickOpen });
      } catch {
        return null;
      }
    },
  });
  const allPrompts = promptsQuery.data?.prompts ?? NO_PROMPTS;
  const activePrompts = useMemo(() => allPrompts.filter(item => item.deletedAt === null), [allPrompts]);

  const taxKey = useMemo(() => queryKeys.taxonomy(hostId), [hostId]);
  const taxonomy = useQuery({
    queryKey: taxKey,
    enabled: visible,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    queryFn: () => loadTaxonomy({}),
  });
  const pools = taxonomy.data?.pools ?? NO_POOLS;
  const filters$ = taxonomy.data?.filters ?? NO_FILTERS;
  const applyTaxonomy = async (operation: TaxonomyOperation) => {
    const current = taxonomy.data;
    if (!current) return false;
    try {
      const next = await saveTaxonomy({ expectedRevision: current.revision, operation });
      queryClient.setQueryData(taxKey, next);
      if (operation.type === "pool.delete") {
        void invalidateProjectNotesQueries(queryClient, hostId, { includeDesigns: true, includeTaxonomy: true });
      }
      return true;
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
      return false;
    }
  };

  // Unified per-item queued write routed through `TaskMutationService` (zero global `inFlight` mutex!).
  const perform: PerformBoardWrite = useCallback(async (projectId, operation, options) => {
    const key = options?.key ?? null;
    setOperationError(null);
    if (key) setPendingKey(key);
    const queueKey = ("id" in operation && typeof operation.id === "string") ? operation.id : projectId;
    const fingerprint = JSON.stringify({ projectId, operation });
    const existingReq = lastRequest.current.get(queueKey);
    const reqId = existingReq?.fingerprint === fingerprint
      ? existingReq.id
      : nextMutationRequestId("notes");
    if (existingReq?.fingerprint !== fingerprint) {
      lastRequest.current.set(queueKey, { fingerprint, id: reqId });
    }
    try {
      const result = await mutationService.writeBoard({
        queryClient,
        hostId,
        projectId,
        queueKey,
        requestId: reqId,
        operation,
        execute: write,
        optimisticPatch: options?.optimisticPatch,
      });
      if (lastRequest.current.get(queueKey)?.id === reqId) {
        lastRequest.current.delete(queueKey);
      }
      return result ? result.response : null;
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
      return null;
    } finally {
      if (mounted.current && key) {
        setPendingKey(current => (current === key ? null : current));
      }
    }
  }, [mutationService, queryClient, hostId, write]);

  const copy = useCallback(async (value: string) => {
    try {
      await copyText(value);
      toast.show(t("board.copied"), { variant: "success" });
    } catch (error) {
      setOperationError(t("board.copyFailed", { error: errorText(error) }));
    }
  }, [toast]);

  const projects = board.data?.projects ?? NO_PROJECTS;
  const repos = useMemo(() => repoOptionsOf(projects), [projects]);
  const boards = board.data?.boards ?? NO_BOARDS;

  const setQuickOpen = useCallback((open: boolean) => {
    if (open) dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "quickPrompts" } });
    else dispatchOverlay({ type: "CLOSE_PRIMARY" });
  }, []);

  const { quickList, quickBusy, quickError, setQuickError, changeQuick, dropQuick, quickFor, quickNote } = useBoardQuickPrompts({
    services,
    boards,
    prompts: allPrompts,
    params,
    hasData: Boolean(board.data),
    mounted,
    quickOpen,
    onQuickOpenChange: setQuickOpen,
    setFilters,
    setOperationError,
    t,
    toast,
  });

  const unavailable = board.data?.unavailable ?? NO_UNAVAILABLE;
  const projectOf = useMemo(() => createProjectLookup(projects, { inbox: t("board.inbox"), unnamed: t("board.unnamedProject") }), [projects]);
  const projectName = useCallback((projectId: string) => projectOf(projectId).name, [projectOf]);
  const poolOf = useCallback(poolIdOf, []);
  const poolById = useMemo(() => new Map(pools.map(pool => [pool.id, pool])), [pools]);
  const repoIdsFor = useCallback((poolId: string | null | undefined) => boundRepoIds(poolId, poolById, repos), [poolById, repos]);
  const reposFor = useCallback((poolId: string | null | undefined) => {
    const ids = boundRepoIds(poolId, poolById, repos);
    if (ids.length > 0) return reposForPool(poolId, poolById, repos);
    return repos;
  }, [poolById, repos]);
  const defaultRepoFor = useCallback((poolId: string | null | undefined) => {
    const bound = boundRepoIds(poolId, poolById, repos);
    return bound.length > 0 ? bound[0]! : NO_REPO_ID;
  }, [poolById, repos]);
  const filterById = useMemo(() => new Map(filters$.map(filter => [filter.id, filter])), [filters$]);
  const activeFilter = activeSavedFilterId ? filterById.get(activeSavedFilterId) ?? null : null;
  const poolLabel = useCallback((item: BoardItem) => poolLabelOf(item, poolById, id => (id === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject"))), [poolById]);
  const poolProjectCache = useMemo(() => {
    const map = new Map<string, BoardProject>();
    for (const pool of pools) map.set(pool.id, { id: pool.id, name: pool.name, path: "" });
    map.set(INBOX_PROJECT_ID, { id: INBOX_PROJECT_ID, name: t("board.inbox"), path: "" });
    return map;
  }, [pools]);
  const asProject = useCallback((item: BoardItem): BoardProject => {
    const id = poolOf(item);
    const existing = poolProjectCache.get(id);
    if (existing) return existing;
    const standIn: BoardProject = { id, name: poolLabel(item), path: "" };
    poolProjectCache.set(id, standIn);
    return standIn;
  }, [poolOf, poolProjectCache, poolLabel]);

  const allItems = useMemo(() => boards.flatMap(snapshot => snapshot.items), [boards]);
  const knownTags = useMemo(() => collectTags(allItems).map(entry => entry.tag), [allItems]);
  const { activeItems, trashedItems, counts } = useMemo(() => splitItems(allItems), [allItems]);
  const activeWorkItems = useMemo(() => activeItems.filter(isWorkItem), [activeItems]);
  const activeTasks = useMemo(() => activeItems.filter(item => isWorkItem(item) && !isInboxItem(item)), [activeItems]);
  const trashCount = useMemo(
    () => (trashedItems.length > 0 ? trashedItems.length : boards.reduce((sum, snapshot) => sum + (snapshot.trashCount ?? 0), 0)),
    [trashedItems.length, boards],
  );

  useEffect(() => {
    if (!taxonomy.data) return;
    if (wb.poolId !== null && wb.poolId !== INBOX_PROJECT_ID && !pools.some(pool => pool.id === wb.poolId)) wbPatch({ poolId: null });
    if (activeSavedFilterId && !filters$.some(filter => filter.id === activeSavedFilterId)) setActiveSavedFilterId(null);
  }, [taxonomy.data, pools, filters$, wb.poolId, activeSavedFilterId, wbPatch]);

  const stats = useMemo(() => computeStats(activeItems, poolOf), [activeItems, poolOf]);
  const workCounts = useMemo(() => countWorkViews(activeItems), [activeItems]);
  const kindCounts = useMemo(() => countKinds(activeItems), [activeItems]);
  const promptCount = promptsQuery.data ? activePrompts.length : kindCounts.prompt;
  useEffect(() => {
    if (!promptsQuery.data && !board.data) return;
    services?.setPromptCount?.(promptCount, hostId);
  }, [promptsQuery.data, board.data, promptCount, services, hostId]);

  const appliedTask = useRef<{ params: unknown; itemId: string } | null>(null);
  useEffect(() => {
    const itemId = typeof params?.itemId === "string" ? params.itemId : typeof params?.item === "string" ? params.item : null;
    if (!itemId) {
      appliedTask.current = null;
      return;
    }
    if (
      (appliedTask.current !== null && appliedTask.current.params === params && appliedTask.current.itemId === itemId)
      || params?.view === "design"
      || params?.view === "designs"
      || Boolean(params?.design)
    ) {
      return;
    }
    const item = allItems.find(entry => entry.id === itemId && entry.deletedAt === null && isWorkItem(entry));
    if (!item) return;
    appliedTask.current = { params, itemId };
    setOperationError(null);
    const explicitPool = typeof params?.pool === "string" && params.pool.trim() ? params.pool.trim() : null;
    wbPatch({ view: isInboxItem(item) ? "inbox" : "board", poolId: explicitPool ?? effectiveItemPoolId(item), kind: "all", includeTrash: false });
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "detail", key: itemKey(item) } });
  }, [params, allItems, wbPatch]);

  const [needsTick, setNeedsTick] = useState(0);
  const foreground = useForeground();
  useEffect(() => (foreground && launches?.directory ? launches.directory.subscribe(() => setNeedsTick(value => value + 1)) : undefined), [foreground, launches?.directory]);
  const launchPhaseOf = useCallback((item: BoardItem) => {
    if (!launches?.directory) return null;
    return primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)))?.phase ?? null;
  }, [launches]);
  const prevNeedsIdsRef = useRef<ReadonlySet<string>>(EMPTY_NEEDS_IDS);
  const needsIds = useMemo(() => {
    const next = launches?.directory?.ready()
      ? collectLaunchIds(activeItems, launchPhaseOf, NEEDS_PHASES)
      : EMPTY_NEEDS_IDS;
    const prev = prevNeedsIdsRef.current;
    if (prev.size === next.size) {
      let same = true;
      for (const id of next) {
        if (!prev.has(id)) { same = false; break; }
      }
      if (same) return prev;
    }
    prevNeedsIdsRef.current = next;
    return next;
  }, [activeItems, launches, launchPhaseOf, needsTick]);
  const effectiveNeedsIds = needsOnly ? needsIds : EMPTY_NEEDS_IDS;

  const search = wb.search;
  const settledSearch = search;
  const needle = settledSearch.trim().toLowerCase();
  const workViewKind: "tree" | "board" | "inbox" = view === "tree" ? "tree" : view === "inbox" ? "inbox" : "board";
  const scoped = useMemo(() => selectWorkScopedItems({
    activeItems,
    trashedItems,
    includeTrash: wb.includeTrash,
    view: workViewKind,
    includeInboxInTree: treeIncludeInbox,
    poolId: wb.poolId,
    needsOnly,
    savedFilter: activeFilter,
    needsIds: effectiveNeedsIds,
    poolOf,
  }), [activeItems, trashedItems, wb.includeTrash, workViewKind, treeIncludeInbox, wb.poolId, needsOnly, activeFilter, effectiveNeedsIds, poolOf]);

  const primaryDetailKey = overlayState.primary?.kind === "detail" ? overlayState.primary.key : null;
  const allItemsRef = useRef(allItems);
  allItemsRef.current = allItems;
  useEffect(() => {
    if (primaryDetailKey === null) {
      setFallbackDetailItem(null);
      return;
    }
    setFallbackDetailItem(current => {
      if (!current) return null;
      if (itemKey(current) !== primaryDetailKey) return null;
      return allItems.some(item => itemKey(item) === primaryDetailKey) ? null : current;
    });
  }, [primaryDetailKey, allItems]);
  const sheetItem = useMemo(() => {
    if (primaryDetailKey === null) return null;
    return allItems.find(item => itemKey(item) === primaryDetailKey)
      ?? (fallbackDetailItem && itemKey(fallbackDetailItem) === primaryDetailKey ? fallbackDetailItem : null);
  }, [primaryDetailKey, allItems, fallbackDetailItem]);
  const designIds = useMemo(() => {
    const paramItem = typeof params?.design === "string" && params.design && typeof params?.itemId === "string" ? params.itemId : null;
    return designIdsOf(scoped, DESIGN_BATCH, sheetItem, paramItem);
  }, [scoped, sheetItem, params]);
  const designs = useDesignStatus(hostId, designIds);

  const designParam = typeof params?.design === "string" && params.design ? params.design : null;
  const designFocus = activeDesignFocus(overlayState);
  const wantsDesignLibrary = view === "designs" || designFocus !== null || params?.view === "design" || params?.view === "designs" || Boolean(designParam);
  const designLibrary = useQuery({
    queryKey: queryKeys.designLibrary(hostId, "board"),
    enabled: visible && wantsDesignLibrary,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadLibrary({ filter: "designs", includeComments: false }),
  });
  const rawDesigns = designLibrary.data?.designs ?? NO_DESIGNS;
  const galleryDesigns = useMemo(() => rawDesigns.filter(design => design.kind !== "report" && design.key !== "reports"), [rawDesigns]);
  const activeGalleryDesigns = useMemo(() => galleryDesigns.filter(design => !design.archived), [galleryDesigns]);
  const attachedReports = designLibrary.data?.attachedReports ?? NO_ATTACHED_REPORTS;

  const poolNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, pool] of poolById) map.set(id, pool.name);
    return map;
  }, [poolById]);
  const designPoolName = useCallback((design: DesignLibraryEntryView) => {
    const direct = design.poolName && design.poolName !== INBOX_PROJECT_ID && design.poolName !== NO_REPO_ID ? design.poolName : null;
    if (!direct && (!design.poolId || design.poolId === INBOX_PROJECT_ID || design.poolId === NO_REPO_ID)) return "";
    return resolvePoolDisplayName(design.poolId, {
      poolName: direct,
      lookup: poolNameMap,
      fallback: t("board.unnamedProject"),
    }) ?? t("board.unnamedProject");
  }, [poolNameMap]);
  const designCountForFilter = useMemo(
    () => activeGalleryDesigns.filter(design => wb.poolId === null || design.poolId === wb.poolId).length,
    [activeGalleryDesigns, wb.poolId],
  );
  const activeDesignCountsByPool = useMemo(() => {
    const map = new Map<string, number>();
    for (const design of activeGalleryDesigns) {
      if (!design.poolId || design.poolId === INBOX_PROJECT_ID || design.poolId === NO_REPO_ID) continue;
      map.set(design.poolId, (map.get(design.poolId) ?? 0) + 1);
    }
    return map;
  }, [activeGalleryDesigns]);

  const { boardView, mobileBoard, showPool, activePoolId, isSpacesView } = boardViewFlags({
    view,
    kind: "task",
    includeTrash: wb.includeTrash,
    compact,
    // Compact phones hide the desktop board/list switcher, so they always keep the swipeable status-tab board.
    boardLayout: compact ? true : boardLayout,
    width,
    poolId: wb.poolId,
    activeFilter,
  });

  const inboxPoolId = isSpacesView ? null : (activePoolId ?? null);
  const spaceInboxKey = useMemo(() => queryKeys.spaceInbox(hostId, null, inboxPoolId), [hostId, inboxPoolId]);
  const spaceInboxQuery = useQuery<SpaceInboxSnapshot | null>({
    queryKey: spaceInboxKey,
    enabled: visible,
    retry: false,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      try {
        return await loadSpaceInbox({ ...(inboxPoolId ? { poolId: inboxPoolId } : {}), includeBody: false });
      } catch {
        return null;
      }
    },
  });
  const spaceInbox = spaceInboxQuery.data ?? null;
  const inboxSpaces = spaceInbox?.spaces ?? NO_INBOX_SPACES;
  const activeSpacesCount = useMemo(() => inboxSpaces.filter(entry => !entry.archived).length, [inboxSpaces]);

  const refresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([board.refetch(), taxonomy.refetch(), spaceInboxQuery.refetch(), promptsQuery.refetch()]);
    } finally {
      if (mounted.current) setRefreshing(false);
    }
  }, [refreshing, board, taxonomy, spaceInboxQuery, promptsQuery]);

  const hasTruncatedBody = useMemo(() => scoped.some(item => item.bodyTruncated === true), [scoped]);
  const searchTrimmed = settledSearch.trim();
  const remoteSearchQuery = useQuery({
    queryKey: queryKeys.searchItems(hostId, searchTrimmed),
    enabled: visible && hasTruncatedBody && searchTrimmed.length >= 2,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      try {
        const res = await loadSearchItems({ query: searchTrimmed, limit: 200 });
        return res.ids;
      } catch {
        return [] as string[];
      }
    },
  });
  const remoteSearchIds = useMemo(
    () => (searchTrimmed.length >= 2 && remoteSearchQuery.data?.length ? new Set(remoteSearchQuery.data) : null),
    [searchTrimmed, remoteSearchQuery.data],
  );

  const indexed = useMemo(() => indexItems(scoped, { inboxSpaces, poolLabel }), [scoped, inboxSpaces, poolLabel]);
  const searched = useMemo(() => {
    const local = filterSearched(indexed, needle);
    if (!needle || !remoteSearchIds || remoteSearchIds.size === 0) return local;
    const seen = new Set(local.map(item => item.id));
    const extras: BoardItem[] = [];
    for (const entry of indexed) {
      if (!seen.has(entry.item.id) && remoteSearchIds.has(entry.item.id)) {
        seen.add(entry.item.id);
        extras.push(entry.item);
      }
    }
    return extras.length > 0 ? [...local, ...extras] : local;
  }, [indexed, needle, remoteSearchIds]);

  const visibleItems = useMemo(() => {
    const effectiveFilters = view === "inbox" ? { ...filters, workType: null } : filters;
    return filterVisibleItems(searched, effectiveFilters, poolOf);
  }, [searched, filters, poolOf, view]);

  const workRollups = useMemo(() => indexWorkTreeRollups(activeWorkItems), [activeWorkItems]);
  const parentTitles = useMemo(() => new Map(allItems.map(item => [item.id, item.title])), [allItems]);
  const boardVisibleItems = useMemo(
    () => (view === "board" ? filterBoardHierarchy(visibleItems, boardFlatMode) : visibleItems),
    [view, visibleItems, boardFlatMode],
  );
  const byStatus = useMemo(() => groupByStatus(boardVisibleItems), [boardVisibleItems]);

  const activeSpacesByItemId = useMemo(() => {
    const map = new Map<string, SpaceInboxEntry[]>();
    for (const entry of inboxSpaces) {
      if (entry.archived) continue;
      for (const task of entry.linkedTasks) {
        const list = map.get(task.itemId);
        if (list) list.push(entry);
        else map.set(task.itemId, [entry]);
      }
    }
    return map;
  }, [inboxSpaces]);

  const needsDoneConfirm = useCallback((item: BoardItem): boolean => {
    const inboxActiveSpaces = activeSpacesByItemId.get(item.id)?.length ?? 0;
    const launchActiveSpaces = launches?.records(item.id)?.filter(r => !r.archivedAt && Boolean(r.workspaceId)).length ?? 0;
    const phase = launchPhaseOf(item);
    return shouldConfirmMarkDone({
      activeSpaceCount: inboxActiveSpaces + launchActiveSpaces,
      hasRunningAgent: Boolean(phase && LIVE_PHASES.has(phase)),
    });
  }, [activeSpacesByItemId, launches, launchPhaseOf]);

  // ── Overlay helpers backed by `overlayReducer` ────────────────────────────────────────────────
  const openDesignFocus = useCallback((focus: DesignFocusRequest, stackOverDetail = false) => {
    dispatchOverlay({ type: "OPEN_DESIGN", focus, stackOverDetail });
  }, []);
  const closeDesignFocus = useCallback(() => {
    dispatchOverlay({ type: "CLOSE_DESIGN" });
  }, []);
  const openDesign = useCallback((itemId: string, artboardId: string | null = null, slug: string | null = null) => {
    const cleanId = itemId.trim();
    const design = cleanId ? designs[cleanId] ?? null : null;
    const hasRawMatch = Boolean(cleanId && rawDesigns.some(entry =>
      entry.noteId === cleanId
      || Boolean(entry.taskIds?.includes(cleanId))
      || entry.key === cleanId
      || entry.key === `note-${cleanId}`,
    ));
    if (!design && !slug && !hasRawMatch && !cleanId) {
      toast.show(t("designs.noLaunch"), { variant: "error" });
      return;
    }
    openDesignFocus({ ...(cleanId ? { noteId: cleanId } : {}), slug, artboardId, reportId: null }, true);
  }, [designs, rawDesigns, toast, openDesignFocus]);
  const openDesignArtboard = useCallback((itemId: string, artboardId: string, slug: string | null = null) => {
    openDesign(itemId, artboardId, slug);
  }, [openDesign]);
  const openDesignReport = useCallback((itemId: string, reportId: string, slug: string | null = null) => {
    const cleanId = itemId.trim();
    const design = cleanId ? designs[cleanId] ?? null : null;
    const hasRawMatch = Boolean(cleanId && rawDesigns.some(entry =>
      entry.noteId === cleanId
      || Boolean(entry.taskIds?.includes(cleanId))
      || entry.key === cleanId
      || entry.key === `note-${cleanId}`,
    ));
    if (!design && !slug && !hasRawMatch && !cleanId) {
      toast.show(t("designs.noLaunch"), { variant: "error" });
      return;
    }
    openDesignFocus({ ...(cleanId ? { noteId: cleanId } : {}), slug, artboardId: null, reportId }, true);
  }, [designs, rawDesigns, toast, openDesignFocus]);
  const openDesignEntry = useCallback((entry: DesignLibraryEntryView, reportId: string | null = null, artboardId: string | null = null) => {
    openDesignFocus({ design: entry, reportId, artboardId }, true);
  }, [openDesignFocus]);

  const designItem = typeof params?.itemId === "string" ? params.itemId : "";
  const parsedDesignRef = designParam && designParam.includes("/")
    ? (() => {
      const idx = designParam.indexOf("/");
      const key = designParam.slice(0, idx).trim();
      const slug = designParam.slice(idx + 1).trim();
      return key && slug ? { key, slug } : null;
    })()
    : null;
  const paramSlug = (typeof params?.slug === "string" && params.slug ? params.slug : null) ?? parsedDesignRef?.slug ?? null;
  const paramReport = typeof params?.reportId === "string" && params.reportId ? params.reportId : null;
  const paramArtboard = typeof params?.artboardId === "string" && params.artboardId ? params.artboardId : null;
  const appliedDesign = useRef<string | null>(null);
  useEffect(() => {
    const wantsView = params?.view === "design" || params?.view === "designs" || Boolean(designParam);
    if (!wantsView) { appliedDesign.current = null; return; }
    const token = `${params?.view ?? ""}:${designParam ?? ""}:${designItem}:${paramSlug ?? ""}:${paramReport ?? ""}:${paramArtboard ?? ""}`;
    if (appliedDesign.current === token) return;
    const direct = Boolean(designItem || paramSlug || paramReport || paramArtboard);
    if (direct && designLibrary.isPending) return;
    appliedDesign.current = token;
    wbSwitchView("designs");
    if (parsedDesignRef) {
      const matched = rawDesigns.find(entry => entry.key === parsedDesignRef.key && entry.slug === parsedDesignRef.slug);
      if (matched) {
        openDesignFocus({ design: matched, reportId: paramReport, artboardId: paramArtboard });
        return;
      }
    }
    if (designItem || paramSlug || paramReport || paramArtboard) {
      openDesignFocus({ ...(designItem ? { noteId: designItem } : {}), slug: paramSlug, reportId: paramReport, artboardId: paramArtboard });
    }
  }, [params?.view, designParam, designItem, paramSlug, paramReport, paramArtboard, parsedDesignRef, rawDesigns, designLibrary.isPending, wbSwitchView, openDesignFocus]);

  const editor = overlayState.primary?.kind === "editor" ? overlayState.primary.editor : null;
  const editorParentLabel = useMemo(() => {
    const pid = editor?.fields.parentId;
    return pid ? parentTitles.get(pid) : undefined;
  }, [editor?.fields.parentId, parentTitles]);
  const latestEditorItem = useMemo(
    () => (editor?.original ? allItems.find(item => item.id === editor.original?.id && item.projectId === editor.projectId) ?? null : null),
    [editor?.original, editor?.projectId, allItems],
  );
  const editorChangedElsewhere = Boolean(!savingEditor && !savingEditorRef.current && editor?.original && latestEditorItem && latestEditorItem.revision !== editor.original.revision);

  useEffect(() => {
    if (overlayState.primary?.kind === "detail" && board.data && !sheetItem) {
      dispatchOverlay({ type: "CLOSE_PRIMARY" });
    }
  }, [overlayState.primary, sheetItem, board.data]);
  const editorRepos = useMemo(() => reposFor(editor?.fields.poolId), [reposFor, editor?.fields.poolId]);

  const openSection = useCallback((key: string) => setClosedSections(current => {
    if (!current.has(key)) return current;
    const next = new Set(current);
    next.delete(key);
    return next;
  }), []);
  const toggleSection = useCallback((key: string) => setClosedSections(current => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  }), []);

  const openDetail = useCallback((item: BoardItem) => {
    setOperationError(null);
    const key = itemKey(item);
    setFallbackDetailItem(allItemsRef.current.some(entry => itemKey(entry) === key) ? null : item);
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "detail", key } });
  }, []);
  const openEditor = useCallback((nextEditor: Editor, returnTo: string | null) => {
    setOperationError(null);
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "editor", editor: nextEditor, returnTo } });
  }, []);
  const openCreate = useCallback((status: TaskStatus = wbStore.getState().view === "inbox" ? "inbox" : "todo", options?: { returnTo?: string | null; parentId?: string | null; poolId?: string | null }) => {
    setOperationError(null);
    const currentWb = wbStore.getState();
    const filedPool = options?.poolId !== undefined ? options.poolId : activeFilter?.poolId ?? currentWb.poolId ?? null;
    const draft = rootDraft({
      kind: "task",
      status,
      filedPool,
      parentId: options?.parentId ?? null,
      defaultProjectId,
      projects,
      defaultRepoFor,
    });
    if (currentWb.workType) draft.fields = { ...draft.fields, workType: currentWb.workType };
    if (currentWb.priority === "high") draft.fields = { ...draft.fields, priority: "high" };
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "editor", returnTo: options?.returnTo ?? null, editor: { original: null, ...draft } } });
  }, [wbStore, activeFilter, defaultProjectId, projects, defaultRepoFor]);

  const overlayStateRef = useRef(overlayState);
  overlayStateRef.current = overlayState;
  const createSubtask = useCallback((parent: BoardItem) => {
    setOperationError(null);
    const parentPoolId = effectiveItemPoolId(parent);
    const targetProjectId = projects.some(project => project.id === parent.projectId) ? parent.projectId : INBOX_PROJECT_ID;
    const draft = rootDraft({
      kind: "task",
      status: "todo",
      filedPool: parentPoolId,
      parentId: parent.id,
      defaultProjectId: targetProjectId,
      projects,
      defaultRepoFor,
    });
    if (parent.repoId) draft.fields = { ...draft.fields, repoId: parent.repoId };
    const returnTo = overlayStateRef.current.primary?.kind === "detail" ? overlayStateRef.current.primary.key : null;
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "editor", returnTo, editor: { original: null, ...draft } } });
  }, [projects, defaultRepoFor]);

  const closePrimary = useCallback((restoreReturnTo = false) => {
    if (overlayStateRef.current.primary?.kind === "editor" && savingEditorRef.current) return;
    dispatchOverlay({ type: "CLOSE_PRIMARY", restoreReturnTo });
    setOperationError(null);
  }, []);
  const cancelEditor = useCallback(() => {
    if (savingEditorRef.current) return;
    dispatchOverlay({ type: "CLOSE_PRIMARY", restoreReturnTo: true });
    setOperationError(null);
  }, []);
  const dismissPrimary = useCallback(() => {
    if (overlayStateRef.current.primary?.kind === "editor") {
      cancelEditor();
      return;
    }
    closePrimary(true);
  }, [cancelEditor, closePrimary]);
  const closeDetailIfKey = useCallback((key: string) => {
    dispatchOverlay({ type: "CLOSE_DETAIL_IF_KEY", key });
  }, []);
  const updateDraft = useCallback((fields: Partial<Editor["fields"]>) => {
    dispatchOverlay({ type: "UPDATE_EDITOR_DRAFT", fields });
  }, []);
  const replaceEditor = useCallback((nextEditor: Editor) => {
    dispatchOverlay({ type: "REPLACE_EDITOR", editor: nextEditor });
  }, []);
  const openDesignCreate = useCallback((prefill: DesignCreatePrefill | null = null, preserveReturnTo = false) => {
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "designCreate", prefill }, preserveReturnTo });
  }, []);
  const closeDesignCreate = useCallback(() => {
    dispatchOverlay({ type: "CLOSE_PRIMARY", restoreReturnTo: true });
  }, []);
  const openPoolManager = useCallback(() => { dispatchOverlay({ type: "OPEN_POOL_MANAGER" }); }, []);
  const closePoolManager = useCallback(() => {
    dispatchOverlay({ type: "CLOSE_POOL_MANAGER" });
    setOperationError(null);
  }, []);
  const openArchive = useCallback((tab: ArchiveTab) => { dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "archive", tab } }); }, []);
  const openExport = useCallback((preset: ExportPreset | null = null) => { dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "export", preset } }); }, []);
  const openQuickPrompts = useCallback(() => {
    setQuickError(null);
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "quickPrompts" } });
  }, [setQuickError]);
  const openLaunch = useCallback((item: BoardItem) => { dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "launch", item } }); }, []);
  const openOnboarding = useCallback(() => { dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "onboarding" } }); }, []);
  const openBoardMenu = useCallback(() => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "board" } }); }, []);
  const openViewMenu = useCallback(() => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "view" } }); }, []);
  const openDetailMenu = useCallback(() => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "detail" } }); }, []);
  const openCardMenu = useCallback((item: BoardItem) => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "cardMenu", item } }); }, []);
  const openDesignCardMenu = useCallback((design: DesignLibraryEntryView, step: "menu" | "status") => {
    dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "designCardMenu", design, step } });
  }, []);
  const openConfirmDone = useCallback((confirm: DoneConfirmation) => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "confirm", confirm } }); }, []);
  const openConfirmPurge = useCallback((item: BoardItem) => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "purge", item } }); }, []);
  const openMove = useCallback((items: BoardItem[]) => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "popover", target: "move", items } }); }, []);
  const openReparent = useCallback((item: BoardItem) => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "popover", target: "reparent", item } }); }, []);
  const openBindWorkspace = useCallback((item: BoardItem) => { dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "popover", target: "bindWorkspace", item } }); }, []);
  const closeSub = useCallback(() => { dispatchOverlay({ type: "CLOSE_SUB" }); }, []);
  const closeAll = useCallback(() => { dispatchOverlay({ type: "CLOSE_ALL" }); }, []);
  const setExternalOverlay = useCallback((id: string, open: boolean) => { dispatchOverlay({ type: "SET_EXTERNAL_OVERLAY", id, open }); }, []);

  const commitEdit = async (projectId: string, id: string, expectedRevision: number, fields: NoteFields, returnTo: string | null) => {
    if (savingEditorRef.current) return;
    savingEditorRef.current = true;
    setSavingEditor(true);
    try {
      const result = await perform(
        projectId,
        { type: "update", id, expectedRevision, fields },
        { key: `${projectId}:${id}`, optimisticPatch: { itemId: id, projectId, fields } },
      );
      if (!result || !mounted.current) return;
      setOperationError(null);
      wbPatch({ includeTrash: false });
      if (fields.kind === "task") openSection(`status:${fields.status}`);
      if (returnTo) dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "detail", key: returnTo } });
      else dispatchOverlay({ type: "CLOSE_PRIMARY" });
      toast.show(t("board.saved"), { variant: "success" });
    } finally {
      savingEditorRef.current = false;
      if (mounted.current) setSavingEditor(false);
    }
  };

  const selectedItems = useMemo(() => selectedItemsOf(activeItems, selectedIds), [activeItems, selectedIds]);
  const toggleSelect = useCallback((id: string) => setSelectedIds(current => {
    const next = new Set(current ?? []);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }), []);

  const controllerActions = useBoardControllerActions({
    env: { hostId, queryClient, mounted, starting, t, toast, paseo, defaultProjectId },
    rpc: {
      mutationService,
      perform,
      copy,
      orchestrate,
      unbindWorkspace,
      dismissNeedsYou: dismissNeedsYouRpc,
      undoTaskTransition: undoTaskTransitionRpcCall,
      commitEdit,
      dropQuick,
    },
    data: {
      projects,
      repos,
      pools,
      boards,
      allItems,
      rawDesigns,
      designs,
      spaceInbox,
      inboxPoolId,
      poolId: wb.poolId,
      boardView,
      launches,
      selectedItems,
      poolOf,
      poolLabel,
      repoIdsFor,
      defaultRepoFor,
      needsDoneConfirm,
    },
    overlay: {
      state: overlayState,
      sheetItem,
      openDetail,
      openEditor,
      openCreate,
      createSubtask,
      closePrimary: () => closePrimary(false),
      closeDetailIfKey,
      closeSub,
      openConfirmDone,
      openDesignFocus,
      openDesign,
      openDesignEntry,
    },
    ui: {
      switchView,
      openAgent,
      openWorkspace,
      setSelectedIds,
      bulkBusy,
      setBulkBusy,
      purging,
      setPurging,
      startingSpace,
      setStartingSpace,
      capturingInbox,
      setCapturingInbox,
      setOperationError,
      setPendingKey,
    },
  });

  const save = async (start = false, override?: NoteFields, askAgent = false, workflowId?: string, profileId?: string) => {
    if (overlayState.primary?.kind !== "editor") return;
    const { editor: draft, returnTo } = overlayState.primary;
    if (!projects.some(project => project.id === draft.projectId)) { setOperationError(t("board.invalidProject")); return; }
    const creating = draft.original === null;
    const draftFields = override ? { ...draft.fields, ...override } : draft.fields;
    const draftInput: NoteFields = {
      ...draftFields,
      title: draftFields.title.trim(),
      ...(creating && start && !askAgent ? { status: "doing" as const } : {}),
    };
    const { fields, fill } = inferDraftFields({ creating, fields: draftInput, pools, knownTags });
    if (!fields.title.trim()) { setOperationError(t(creating ? "schema.bodyRequired" : "schema.titleRequired")); return; }
    if (creating) {
      if (savingEditorRef.current) return;
      savingEditorRef.current = true;
      setSavingEditor(true);
      try {
        const result = await perform(draft.projectId, { type: "create", fields, organize: fill });
        if (!result || !mounted.current) return;
        wbPatch({ includeTrash: false });
        if (fields.kind === "task") openSection(`status:${fields.status}`);
        if (returnTo) dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "detail", key: returnTo } });
        else dispatchOverlay({ type: "CLOSE_PRIMARY" });
        if (start) {
          const created = result.item ?? result.board.items.find(item => item.id === result.itemId);
          if (created && askAgent) openLaunch(created);
          else if (created) void controllerActions.startNote(created, workflowId, profileId);
        } else toast.show(t("library.saved"), { variant: "success" });
      } finally {
        savingEditorRef.current = false;
        if (mounted.current) setSavingEditor(false);
      }
      return;
    }
    if (draft.original!.kind === "task" && draft.original!.status !== "done" && fields.status === "done" && needsDoneConfirm(draft.original!)) {
      openConfirmDone({ kind: "editor", projectId: draft.projectId, id: draft.original!.id, expectedRevision: draft.original!.revision, fields, returnTo });
      return;
    }
    await commitEdit(draft.projectId, draft.original!.id, draft.original!.revision, fields, returnTo);
  };

  const promoteToDesign = useCallback((item: BoardItem) => {
    openDesignCreate({
      initialBrief: [item.title, item.body].filter(Boolean).join("\n\n"),
      defaultNoteId: item.id,
      defaultPoolId: effectiveItemPoolId(item) ?? wb.poolId,
    }, false);
  }, [openDesignCreate, wb.poolId]);

  const openAuthorityDesign = useCallback((item: BoardItem, target: ResolvedDesignAuthorityRef) => {
    const matched = rawDesigns.find(entry =>
      (target.key && entry.key === target.key && entry.slug === target.slug)
      || entry.slug === target.slug,
    );
    if (matched) { openDesignEntry(matched); return; }
    if (target.key && target.slug) {
      openDesignEntry({
        key: target.key,
        slug: target.slug,
        title: sanitizeDesignLabel({ title: target.matched?.title, slug: target.slug, key: target.key }, t("boot.designLabel")),
        commit: "",
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        archived: false,
        artboards: [],
        artboardRefs: [],
        live: true,
      });
      return;
    }
    openDesign(item.id, null, target.slug);
  }, [rawDesigns, openDesignEntry, openDesign]);

  const shareDesignQuick = useCallback(async (design: DesignLibraryEntryView) => {
    const busyId = `${design.key}/${design.slug}`;
    if (sharingDesignKey) return;
    setSharingDesignKey(busyId);
    try {
      type ReportListCache = { exports: ExportRecord[]; shareConfig: ShareHostConfig; hostCandidates: ShareHostCandidate[] };
      let listData = queryClient.getQueryData<ReportListCache>(queryKeys.reportExports(hostId));
      if (!listData) listData = await listReports({}).catch(() => undefined);
      const shareConfig = listData?.shareConfig ?? defaultShareHostConfig();
      const hostCandidates = listData?.hostCandidates ?? [];
      const title = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("designs.cardUntitled"));
      const result = await exportReport(toReportExportRpcInput({
        scope: { kind: "design", key: design.key, slug: design.slug },
        title,
        mode: "lan",
        ...(shareConfig.mode === "local" ? { local: true } : {}),
      }));
      void queryClient.invalidateQueries({ queryKey: queryKeys.reportExports(hostId) });
      const formatted = displayShareUrl(result.url, shareConfig, hostCandidates);
      const copied = await copyShareUrl(formatted);
      if (copied) {
        toast.show(t("reportExport.doneAndCopiedToast"), { variant: "success" });
      } else {
        openExport({ key: design.key, slug: design.slug, title });
        toast.show(t("reportExport.doneToast"), { variant: "success" });
      }
    } catch (failure) {
      toast.show(t("reportExport.shareFailedToast", { message: errorText(failure) }), { variant: "error" });
    } finally {
      if (mounted.current) setSharingDesignKey(null);
    }
  }, [sharingDesignKey, queryClient, hostId, listReports, exportReport, toast, openExport]);

  const detailSpace = useMemo(() => {
    if (!sheetItem) return null;
    const active = activeSpacesByItemId.get(sheetItem.id)?.[0];
    if (active) return { workspaceId: active.workspaceId };
    const anyLinked = inboxSpaces.find(entry => entry.linkedTasks.some(task => task.itemId === sheetItem.id));
    return anyLinked ? { workspaceId: anyLinked.workspaceId } : null;
  }, [sheetItem, activeSpacesByItemId, inboxSpaces]);

  const detailOnOpenSpace = useCallback((workspaceId?: string) => {
    if (workspaceId) {
      openWorkspace(workspaceId);
      return;
    }
    closePrimary(false);
    switchView("spaces");
  }, [openWorkspace, closePrimary, switchView]);

  const syncState = syncStateOf(board, refreshing);
  const selectionPool = activePoolId ? poolById.get(activePoolId) ?? null : null;
  const createHere = wb.poolId !== null
    ? (selectionPool?.name ?? null)
    : activeFilter?.poolId
      ? poolById.get(activeFilter.poolId)?.name ?? null
      : null;

  // Clean 1-line overlay derivations!
  const anyOverlayOpen = isAnyOverlayOpen(overlayState);
  const shortcutsBlocked = !visible || anyOverlayOpen;
  const primaryBlocked = isPrimaryOverlayBlocked(overlayState);
  const poolManagerOpen = isPoolManagerOpen(overlayState);
  const activePeekKey = overlayState.primary?.kind === "detail" ? overlayState.primary.key : null;

  const hasServices = Boolean(services);
  const needsCount = needsIds.size;
  const designView = view === "designs";

  const data = useMemo<BoardDataContextValue>(() => ({
    hostId,
    host,
    layout,
    navigation,
    hasServices,
    compact,
    width,
    visible,
    board,
    taxonomyData: taxonomy.data,
    syncState,
    refreshing,
    savingEditor,
    unavailable,
    unavailableText,
    errorText,
    pools,
    repos,
    projects,
    poolById,
    filters$,
    activeFilter,
    selectionPool,
    activePoolId,
    wb,
    filters,
    view,
    designView,
    boardView,
    mobileBoard,
    showPool,
    isSpacesView,
    boardLayout,
    boardFlatMode,
    treeIncludeInbox,
    needsOnly,
    needsCount,
    filterBarOpen,
    search,
    needle,
    settledSearch,
    stats,
    counts,
    workCounts,
    allItems,
    activeItems,
    activeWorkItems,
    activeTasks,
    trashedItems,
    trashCount,
    visibleItems,
    boardVisibleItems,
    scoped,
    byStatus,
    workRollups,
    parentTitles,
    knownTags,
    designs,
    designLibrary,
    rawDesigns,
    activeGalleryDesigns,
    attachedReports,
    designCountForFilter,
    activeDesignCountsByPool,
    designPoolName,
    sharingDesignKey,
    spaceInbox,
    spaceInboxQuery,
    activeSpacesCount,
    promptsQuery,
    allPrompts,
    activePrompts,
    promptCount,
    launches,
    quickList,
    quickBusy,
    quickError,
    operationError,
    pendingKey,
    busyKeys,
    bulkBusy,
    purging,
    startingSpace,
    capturingInbox,
    selectedIds,
    selectedItems,
    closedSections,
    createHere,
    focusInboxCaptureRef,
    projectOf,
    projectName,
    poolOf,
    poolLabel,
    asProject,
    repoIdsFor,
    reposFor,
    defaultRepoFor,
    quickNote,
    quickFor,
    filing: controllerActions.filing,
  }), [
    hostId, host, layout, navigation, hasServices, compact, width, visible, board, taxonomy.data,
    syncState, refreshing, savingEditor, unavailable, pools, repos, projects, poolById, filters$,
    activeFilter, selectionPool, activePoolId, wb, filters, view, designView, boardView, mobileBoard,
    showPool, isSpacesView, boardLayout, boardFlatMode, treeIncludeInbox, needsOnly, needsCount,
    filterBarOpen, search, needle, settledSearch, stats, counts, workCounts, allItems, activeItems,
    activeWorkItems, activeTasks, trashedItems, trashCount, visibleItems, boardVisibleItems, scoped,
    byStatus, workRollups, parentTitles, knownTags, designs, designLibrary, rawDesigns,
    activeGalleryDesigns, attachedReports, designCountForFilter, activeDesignCountsByPool,
    designPoolName, sharingDesignKey, spaceInbox, spaceInboxQuery, activeSpacesCount, promptsQuery,
    allPrompts, activePrompts, promptCount, launches, quickList, quickBusy, quickError,
    operationError, pendingKey, busyKeys, bulkBusy, purging, startingSpace, capturingInbox,
    selectedIds, selectedItems, closedSections, createHere, projectOf, projectName, poolOf,
    poolLabel, asProject, repoIdsFor, reposFor, defaultRepoFor, quickNote, quickFor,
    controllerActions.filing,
  ]);

  const actions = useMemo<BoardActionsContextValue>(() => ({
    refresh,
    switchView,
    setSearch: wbSetSearch,
    setFilters,
    setPoolScope,
    setActiveSavedFilterId,
    toggleNeedsOnly,
    setBoardLayout,
    setBoardFlatMode,
    setTreeIncludeInbox,
    setFilterBarOpen,
    clearFilters,
    resetViewFilters,
    openSection,
    toggleSection,
    toggleSelect,
    setSelectedIds,
    setOperationError,
    copy,
    applyTaxonomy,
    actions: controllerActions.actions,
    save,
    commitEdit,
    updateItem: controllerActions.updateItem,
    bulkChange: controllerActions.bulkChange,
    requestBulkDone: controllerActions.requestBulkDone,
    bulkDelete: controllerActions.bulkDelete,
    moveSelected: controllerActions.moveSelected,
    reparentItem: controllerActions.reparentItem,
    promoteItem: controllerActions.promoteItem,
    demoteItem: controllerActions.demoteItem,
    stablePromote: controllerActions.stablePromote,
    stableDemote: controllerActions.stableDemote,
    stableReparent: controllerActions.stableReparent,
    quickCaptureInbox: controllerActions.quickCaptureInbox,
    moveInboxToTodo: controllerActions.moveInboxToTodo,
    attachInboxToParent: controllerActions.attachInboxToParent,
    changeItemPool: controllerActions.changeItemPool,
    undoAutoTransition: controllerActions.undoAutoTransition,
    restoreVersion: controllerActions.restoreVersion,
    repairHistory: controllerActions.repairHistory,
    confirmPurge: controllerActions.confirmPurge,
    actionPurge: controllerActions.actionPurge,
    actionEmptyTrash: controllerActions.actionEmptyTrash,
    startNote: controllerActions.startNote,
    startInboxItem: controllerActions.startInboxItem,
    submitConfirmDone: controllerActions.submitConfirmDone,
    unbindWorkspaceFrom: controllerActions.unbindWorkspaceFrom,
    dismissNeedsYou: controllerActions.dismissNeedsYou,
    dismissAllNeedsYou: controllerActions.dismissAllNeedsYou,
    openNeedsYou: controllerActions.openNeedsYou,
    openInboxSpace: controllerActions.openInboxSpace,
    instantStartSpace: controllerActions.instantStartSpace,
    openAgent,
    openWorkspace,
    openPromptsScreen,
    openSpaceCockpitEntry,
    openDesign,
    openDesignArtboard,
    openDesignReport,
    openDesignEntry,
    openAuthorityDesign,
    promoteToDesign,
    shareDesignQuick,
    changeQuick,
    setQuickError,
  }), [
    refresh, switchView, wbSetSearch, setFilters, setPoolScope, toggleNeedsOnly, setBoardLayout,
    setBoardFlatMode, setTreeIncludeInbox, setFilterBarOpen, clearFilters, resetViewFilters,
    openSection, toggleSection, toggleSelect, copy, applyTaxonomy, controllerActions, save,
    commitEdit, openAgent, openWorkspace, openPromptsScreen, openSpaceCockpitEntry, openDesign,
    openDesignArtboard, openDesignReport, openDesignEntry, openAuthorityDesign, promoteToDesign,
    shareDesignQuick, changeQuick, setQuickError,
  ]);

  const overlay = useMemo<BoardOverlayContextValue>(() => ({
    state: overlayState,
    primary: overlayState.primary,
    sub: overlayState.sub,
    anyOverlayOpen,
    shortcutsBlocked,
    primaryBlocked,
    poolManagerOpen,
    activePeekKey,
    sheetItem,
    editor,
    editorParentLabel,
    editorRepos,
    editorChangedElsewhere,
    latestEditorItem,
    detailSpace,
    detailOnOpenSpace,
    openDetail,
    openCreate,
    createSubtask,
    openEditor,
    updateDraft,
    replaceEditor,
    closePrimary,
    cancelEditor,
    dismissPrimary,
    openDesignFocus,
    closeDesignFocus,
    openDesignCreate,
    closeDesignCreate,
    openPoolManager,
    closePoolManager,
    openArchive,
    openExport,
    openQuickPrompts,
    openLaunch,
    openOnboarding,
    openBoardMenu,
    openViewMenu,
    openDetailMenu,
    openCardMenu,
    openDesignCardMenu,
    openConfirmDone,
    openConfirmPurge,
    openMove,
    openReparent,
    openBindWorkspace,
    closeSub,
    closeAll,
    setExternalOverlay,
  }), [
    overlayState, anyOverlayOpen, shortcutsBlocked, primaryBlocked, poolManagerOpen, activePeekKey,
    sheetItem, editor, editorParentLabel, editorRepos, editorChangedElsewhere, latestEditorItem,
    detailSpace, detailOnOpenSpace, openDetail, openCreate, createSubtask, openEditor, updateDraft,
    replaceEditor, closePrimary, cancelEditor, dismissPrimary, openDesignFocus, closeDesignFocus,
    openDesignCreate, closeDesignCreate, openPoolManager, closePoolManager, openArchive, openExport,
    openQuickPrompts, openLaunch, openOnboarding, openBoardMenu, openViewMenu, openDetailMenu,
    openCardMenu, openDesignCardMenu, openConfirmDone, openConfirmPurge, openMove, openReparent,
    openBindWorkspace, closeSub, closeAll, setExternalOverlay,
  ]);

  return { data, actions, overlay };
}

export type BoardController = ReturnType<typeof useBoardController>;
