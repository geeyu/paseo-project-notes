import { t } from "../shared/text";
import * as paseoClient from "@getpaseo/plugin/client";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { keepPreviousData, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  INBOX_PROJECT_ID, searchItemsRpc, writeBoardRpc,
  type BoardItem, type BoardProject, type BoardSnapshot, type NoteFields, type TaskStatus, type UnavailableBoard,
} from "../shared/board";
import { effectiveItemPoolId, resolvePoolDisplayName, sanitizeDesignLabel } from "../shared/display-labels";
import { NO_REPO_ID, orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import { collectTags } from "../shared/organize";
import { promptsReadRpc, type PromptItem, type PromptsFile } from "../shared/prompts";
import { undoTaskTransitionRpc } from "../shared/reconcile";
import { designLibraryListRpc, designLibraryUpdateMetaRpc, reportExportRpc, reportListRpc } from "../shared/report-rpc";
import {
  defaultShareHostConfig, toReportExportRpcInput,
  type AttachedReportSummary, type DesignLibraryEntryView, type ExportRecord, type ShareHostCandidate, type ShareHostConfig,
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
  BoardOverlayStatusContextValue,
  BoardUiStateContextValue,
  BoardUndoToastState,
} from "./board-context";
import { useBoardControllerActions } from "./board-controller-actions";
import { useBoardQuickPrompts } from "./board-quick";
import {
  boardViewFlags, boundRepoIds, collectLaunchIds, computeStats, countKinds, countWorkViews,
  createProjectLookup, designIdsOf, errorText, filterBoardHierarchy, filterSearched, filterVisibleItems,
  groupByStatus, indexItems, inferDraftFields, isInboxItem, isWorkItem, normalizeBoardView,
  poolIdOf, poolLabelOf, repoOptionsOf, reposForPool, rootDraft, selectWorkScopedItems,
  selectedItemsOf, splitItems, syncStateOf, unavailableText, type BoardView,
} from "./board-selectors";
import { DESIGN_BATCH, useDesignStatus } from "./design";
import { registerEntityGraphOpener } from "./design-popover-bus";
import type { Editor } from "./editor-draft";
import { copyShareUrl, displayShareUrl } from "./share-url";
import { LIVE_PHASES, launchEntries, primaryLaunch } from "./launch-status";
import { useLaunchLinks } from "./launch-chip";
import { getTaskMutationService, nextMutationRequestId } from "./mutations/task-mutation-service";
import {
  activeDesignFocus, createInitialOverlayState, isAnyOverlayOpen, isPoolManagerOpen, isPrimaryOverlayBlocked,
  overlayReducer, type DesignCreatePrefill, type DesignFocusRequest, type DoneConfirmation, type ExportPreset,
} from "./overlay-state";
import {
  openPromptScreen, openSpaceCockpit, openSpaceWorkspace, resolveHostId, type ResolvedDesignAuthorityRef,
} from "./primitives/host-bridge";
import { invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "./queries/keys";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";
import type { QuickEntry } from "../shared/quick";
import type { QuickStore } from "./quick-store";
import type { NotesFilters } from "./store";
import type { DashboardData } from "./sync";
import { itemKey, type ArchiveTab } from "./ui";
import { useForeground } from "./use-foreground";
import { useWorkbenchActions, useWorkbenchSelector, type WorkbenchState } from "./workbench-state";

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
const NO_QUICK: readonly QuickEntry[] = [];
const NO_INBOX_SPACES: readonly SpaceInboxEntry[] = [];
const EMPTY_NEEDS_IDS: ReadonlySet<string> = new Set();
const NEEDS_PHASES = new Set(["needs", "check", "failed"]);
const ACTIVE_SPACE_AGENT_STATUSES = new Set(["running", "initializing", "waiting"]);
const QUERY_OPTS = { retry: false, refetchOnWindowFocus: false } as const;

const WB_KEYS = [
  "view", "poolId", "needsOnly", "workType", "priority", "boardLayout",
  "boardFlatMode", "treeIncludeInbox", "includeTrash", "kind",
] as const;
type WbSlice = Pick<WorkbenchState, (typeof WB_KEYS)[number]>;

const pickWb = (state: WorkbenchState): WbSlice => ({
  view: state.view, poolId: state.poolId, needsOnly: state.needsOnly, workType: state.workType,
  priority: state.priority, boardLayout: state.boardLayout, boardFlatMode: state.boardFlatMode,
  treeIncludeInbox: state.treeIncludeInbox, includeTrash: state.includeTrash, kind: state.kind,
});
const eqWb = (a: WbSlice, b: WbSlice) => WB_KEYS.every(k => a[k] === b[k]);
const pickSearch = (state: WorkbenchState) => state.search;
const pickFilterBarOpen = (state: WorkbenchState) => state.filterBarOpen;

/** Stabilizes TanStack Query v5 tracked result wrappers across unrelated parent re-renders (e.g. search typing). */
function useStableQueryResult<TData, TError>(
  query: UseQueryResult<TData, TError>,
): UseQueryResult<TData, TError> {
  return useMemo(
    () => query,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only re-emit when observable query state changes
    [
      query.data,
      query.dataUpdatedAt,
      query.error,
      query.errorUpdatedAt,
      query.status,
      query.fetchStatus,
      query.isPending,
      query.isError,
      query.isRefetching,
    ],
  );
}

// Module-level capability check so React hooks are NEVER called conditionally or inside try/catch.
function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | null {
  try {
    const value = paseoClient[name];
    return typeof value === "function" ? value : null;
  } catch { return null; }
}
const useSafePaseo: () => ReturnType<typeof paseoClient.usePaseo> | null = safeClientExport("usePaseo") ?? (() => null);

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
  host, layout, navigation, openScreen, services, params, defaultProjectId,
  compact, width, visible, dashboard: board, onIncludeTrashChange,
}: BoardControllerInput): {
  data: BoardDataContextValue;
  ui: BoardUiStateContextValue;
  overlayStatus: BoardOverlayStatusContextValue;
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
  const updateDesignMeta = useRpc(designLibraryUpdateMetaRpc);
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
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => mutationService.getBusyKeys());
  useEffect(() => {
    setBusyKeys(mutationService.getBusyKeys());
    return mutationService.subscribeBusy(() => { if (mounted.current) setBusyKeys(mutationService.getBusyKeys()); });
  }, [mutationService]);

  const hostBridge = useMemo(() => ({
    host, id: hostId, serverId: hostId, navigation, openScreen, services,
  }), [host, hostId, navigation, openScreen, services]);

  const { patch: wbPatch, resetFilters: wbResetFilters, switchView: wbSwitchView, setSearch: wbSetSearch, store: wbStore } = useWorkbenchActions(hostId);
  const wb = useWorkbenchSelector(hostId, pickWb, eqWb);
  const search = useWorkbenchSelector(hostId, pickSearch);
  const wbFilterBarOpen = useWorkbenchSelector(hostId, pickFilterBarOpen);
  const filters: NotesFilters = wb;

  const [overlayState, dispatchOverlay] = useReducer(
    overlayReducer,
    params?.view === "quick" ? ({ kind: "quickPrompts" } as const) : null,
    createInitialOverlayState,
  );
  const overlayStateRef = useRef(overlayState);
  overlayStateRef.current = overlayState;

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
  const [undoToast, setUndoToast] = useState<BoardUndoToastState | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const undoSeqRef = useRef(0);
  const undoActionRef = useRef<{ id: number; run: () => Promise<void> } | null>(null);

  const showUndoToast = useCallback((message: string, onUndo: () => Promise<void>) => {
    const id = ++undoSeqRef.current;
    undoActionRef.current = { id, run: onUndo };
    setUndoToast({ id, message, undoLabel: t("board.undoAction") });
  }, []);

  const dismissUndoToast = useCallback(() => {
    undoActionRef.current = null;
    setUndoToast(null);
  }, []);

  const executeUndoToast = useCallback(async () => {
    const pending = undoActionRef.current;
    if (!pending || undoBusy) return;
    setUndoBusy(true);
    try {
      await pending.run();
    } finally {
      if (mounted.current) {
        setUndoBusy(false);
        if (undoActionRef.current?.id === pending.id) {
          undoActionRef.current = null;
          setUndoToast(null);
        }
      }
    }
  }, [undoBusy]);

  const archiveOpen = overlayState.primary?.kind === "archive";
  useEffect(() => { onIncludeTrashChange?.(archiveOpen || wb.includeTrash); }, [archiveOpen, wb.includeTrash, onIncludeTrashChange]);

  const view: BoardView = wb.view;
  const boardLayout = wb.boardLayout === "kanban";
  const boardFlatMode = wb.boardFlatMode;
  const treeIncludeInbox = wb.treeIncludeInbox;
  const needsOnly = wb.needsOnly;
  const filterBarOpen = wbFilterBarOpen ?? !compact;

  const wbOps = useMemo(() => {
    const clearFilters = () => { setActiveSavedFilterId(null); wbResetFilters(); wbPatch({ boardFlatMode: false }); wbSetSearch(""); };
    const setFilters = (patch: Partial<NotesFilters>) => {
      const next: Partial<WbSlice> = {};
      if ("poolId" in patch) next.poolId = patch.poolId ?? null;
      if ("workType" in patch) next.workType = patch.workType && patch.workType !== "all" ? patch.workType : null;
      if ("priority" in patch) next.priority = patch.priority === "high" ? "high" : null;
      if ("kind" in patch && patch.kind !== undefined) next.kind = patch.kind;
      if ("includeTrash" in patch && patch.includeTrash !== undefined) next.includeTrash = patch.includeTrash;
      if (Object.keys(next).length > 0) wbPatch(next);
    };
    return {
      switchView: (next: BoardView) => wbSwitchView(next),
      setSearch: wbSetSearch,
      setFilters,
      setPoolScope: (poolId: string | null) => { setActiveSavedFilterId(null); wbPatch({ poolId }); },
      setActiveSavedFilterId,
      toggleNeedsOnly: () => wbPatch({ needsOnly: !wbStore.getState().needsOnly }),
      setBoardLayout: (kanban: boolean) => wbPatch({ boardLayout: kanban ? "kanban" : "list" }),
      setBoardFlatMode: (flat: boolean) => wbPatch({ boardFlatMode: flat }),
      setTreeIncludeInbox: (value: boolean | ((prev: boolean) => boolean)) =>
        wbPatch({ treeIncludeInbox: typeof value === "function" ? value(wbStore.getState().treeIncludeInbox) : value }),
      setFilterBarOpen: (value: boolean | ((prev: boolean) => boolean)) => {
        const cur = wbStore.getState().filterBarOpen ?? !compactRef.current;
        wbPatch({ filterBarOpen: typeof value === "function" ? value(cur) : value });
      },
      clearFilters,
      resetViewFilters: clearFilters,
      openSection: (key: string) => setClosedSections(cur => { if (!cur.has(key)) return cur; const next = new Set(cur); next.delete(key); return next; }),
      toggleSection: (key: string) => setClosedSections(cur => { const next = new Set(cur); if (next.has(key)) next.delete(key); else next.add(key); return next; }),
      toggleSelect: (id: string) => setSelectedIds(cur => { const next = new Set(cur ?? []); if (next.has(id)) next.delete(id); else next.add(id); return next; }),
      setSelectedIds,
      setOperationError,
    };
  }, [wbPatch, wbResetFilters, wbSwitchView, wbSetSearch, wbStore]);

  const openPromptsScreen = useCallback((query?: string | null) => {
    const clean = typeof query === "string" ? query.trim() : "";
    openPromptScreen(hostBridge, clean ? { query: clean } : undefined);
  }, [hostBridge]);
  const openSpaceCockpitEntry = useCallback((opts?: { tab?: "space" | "global"; workspaceId?: string | null }) => {
    openSpaceCockpit(hostBridge, opts?.workspaceId
      ? { tab: opts.tab ?? "space", workspaceId: opts.workspaceId, poolId: wb.poolId }
      : { tab: opts?.tab ?? "global", poolId: wb.poolId });
  }, [hostBridge, wb.poolId]);

  const appliedViewNav = useRef<{ params: unknown; rawView: string; pool: string | null } | null>(null);
  useEffect(() => {
    const rawView = typeof params?.view === "string" ? params.view : null;
    const rawPool = typeof params?.pool === "string" && params.pool.trim() ? params.pool.trim() : null;
    if (!rawView && !rawPool) { appliedViewNav.current = null; return; }
    const prevNav = appliedViewNav.current;
    if (prevNav && prevNav.params === params && prevNav.rawView === (rawView ?? "") && prevNav.pool === rawPool) return;
    appliedViewNav.current = { params, rawView: rawView ?? "", pool: rawPool };
    if (rawView === "prompt") { openPromptScreen(hostBridge); return; }
    const mapped = rawView ? normalizeBoardView(rawView) : null;
    if (mapped && rawPool) wbPatch({ view: mapped, poolId: rawPool });
    else if (mapped) wbSwitchView(mapped);
    else if (rawPool) wbPatch({ poolId: rawPool });
  }, [params, hostBridge, wbPatch, wbSwitchView]);

  const openAgent = useMemo(
    () => (navigation?.openAgent ? (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) : undefined),
    [navigation, hostId],
  );
  const openWorkspace = useCallback((workspaceId: string) => openSpaceWorkspace(hostBridge, workspaceId), [hostBridge]);
  const launches = useLaunchLinks({ directory: services?.directory, hostId, enabled: visible, open: openAgent });

  const quickOpen = overlayState.primary?.kind === "quickPrompts";
  const promptsQuery = useQuery<PromptsFile | null>({
    queryKey: useMemo(() => [...queryKeys.prompts(hostId), quickOpen ? "all" : "active"] as const, [hostId, quickOpen]),
    enabled: visible, staleTime: 15_000, placeholderData: keepPreviousData, ...QUERY_OPTS,
    queryFn: () => readPromptsRpc({ includeDeleted: quickOpen }).catch(() => null),
  });
  const allPrompts = promptsQuery.data?.prompts ?? NO_PROMPTS;
  const activePrompts = useMemo(() => allPrompts.filter(item => item.deletedAt === null), [allPrompts]);

  const taxKey = useMemo(() => queryKeys.taxonomy(hostId), [hostId]);
  const taxonomy = useQuery({ queryKey: taxKey, enabled: visible, staleTime: Infinity, ...QUERY_OPTS, queryFn: () => loadTaxonomy({}) });
  const pools = taxonomy.data?.pools ?? NO_POOLS;
  const filters$ = taxonomy.data?.filters ?? NO_FILTERS;
  const applyTaxonomy = useCallback(async (operation: TaxonomyOperation) => {
    const current = taxonomy.data;
    if (!current) return false;
    try {
      const next = await saveTaxonomy({ expectedRevision: current.revision, operation });
      queryClient.setQueryData(taxKey, next);
      if (operation.type === "pool.delete") void invalidateProjectNotesQueries(queryClient, hostId, { includeDesigns: true, includeTaxonomy: true });
      return true;
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
      return false;
    }
  }, [taxonomy.data, saveTaxonomy, queryClient, taxKey, hostId]);

  const perform: PerformBoardWrite = useCallback(async (projectId, operation, options) => {
    const key = options?.key ?? null;
    setOperationError(null);
    if (key) setPendingKey(key);
    const queueKey = ("id" in operation && typeof operation.id === "string") ? operation.id : projectId;
    const fingerprint = JSON.stringify({ projectId, operation });
    const existingReq = lastRequest.current.get(queueKey);
    const reqId = existingReq?.fingerprint === fingerprint ? existingReq.id : nextMutationRequestId("notes");
    if (existingReq?.fingerprint !== fingerprint) lastRequest.current.set(queueKey, { fingerprint, id: reqId });
    try {
      const result = await mutationService.writeBoard({
        queryClient, hostId, projectId, queueKey, requestId: reqId, operation, execute: write, optimisticPatch: options?.optimisticPatch,
      });
      if (lastRequest.current.get(queueKey)?.id === reqId) lastRequest.current.delete(queueKey);
      return result ? result.response : null;
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
      return null;
    } finally {
      if (mounted.current && key) setPendingKey(current => (current === key ? null : current));
    }
  }, [mutationService, queryClient, hostId, write]);

  const copy = useCallback(async (value: string) => {
    try { await copyText(value); toast.show(t("board.copied"), { variant: "success" }); }
    catch (error) { setOperationError(t("board.copyFailed", { error: errorText(error) })); }
  }, [toast]);

  const projects = board.data?.projects ?? NO_PROJECTS;
  const repos = useMemo(() => repoOptionsOf(projects), [projects]);
  const boards = board.data?.boards ?? NO_BOARDS;

  const setQuickOpen = useCallback((open: boolean) => {
    dispatchOverlay(open ? { type: "OPEN_PRIMARY", overlay: { kind: "quickPrompts" } } : { type: "CLOSE_PRIMARY" });
  }, []);
  const { quickList, quickBusy, quickError, setQuickError, changeQuick, dropQuick, quickFor, quickNote } = useBoardQuickPrompts({
    services, boards, prompts: allPrompts, params, hasData: Boolean(board.data), mounted,
    quickOpen, onQuickOpenChange: setQuickOpen, setFilters: wbOps.setFilters, setOperationError, t, toast,
  });
  const prevQuickListRef = useRef<readonly QuickEntry[]>(NO_QUICK);
  const stableQuickList = useMemo(() => {
    if (quickList.length === 0) {
      prevQuickListRef.current = NO_QUICK;
      return NO_QUICK;
    }
    const prev = prevQuickListRef.current;
    if (prev.length === quickList.length && prev.every((entry, idx) => entry === quickList[idx])) {
      return prev;
    }
    prevQuickListRef.current = quickList;
    return quickList;
  }, [quickList]);
  const quickForRef = useRef(quickFor);
  quickForRef.current = quickFor;
  const stableQuickFor = useCallback((item: BoardItem) => quickForRef.current(item), []);

  const unavailable = board.data?.unavailable ?? NO_UNAVAILABLE;
  const projectOf = useMemo(() => createProjectLookup(projects, { inbox: t("board.inbox"), unnamed: t("board.unnamedProject") }), [projects]);
  const projectName = useCallback((projectId: string) => projectOf(projectId).name, [projectOf]);
  const poolOf = useCallback(poolIdOf, []);
  const poolById = useMemo(() => new Map(pools.map(pool => [pool.id, pool])), [pools]);
  const repoIdsFor = useCallback((poolId: string | null | undefined) => boundRepoIds(poolId, poolById, repos), [poolById, repos]);
  const reposFor = useCallback((poolId: string | null | undefined) => {
    const ids = boundRepoIds(poolId, poolById, repos);
    return ids.length > 0 ? reposForPool(poolId, poolById, repos) : repos;
  }, [poolById, repos]);
  const defaultRepoFor = useCallback((poolId: string | null | undefined) => boundRepoIds(poolId, poolById, repos)[0] ?? NO_REPO_ID, [poolById, repos]);
  const activeFilter = useMemo(() => (activeSavedFilterId ? filters$.find(f => f.id === activeSavedFilterId) ?? null : null), [activeSavedFilterId, filters$]);
  const poolLabel = useCallback((item: BoardItem) => poolLabelOf(item, poolById, id => (id === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject"))), [poolById]);
  const poolProjectCache = useMemo(() => {
    const map = new Map<string, BoardProject>(pools.map(p => [p.id, { id: p.id, name: p.name, path: "" }]));
    map.set(INBOX_PROJECT_ID, { id: INBOX_PROJECT_ID, name: t("board.inbox"), path: "" });
    return map;
  }, [pools]);
  const asProject = useCallback((item: BoardItem): BoardProject => {
    const id = poolOf(item);
    let standIn = poolProjectCache.get(id);
    if (!standIn) { standIn = { id, name: poolLabel(item), path: "" }; poolProjectCache.set(id, standIn); }
    return standIn;
  }, [poolOf, poolProjectCache, poolLabel]);

  const allItems = useMemo(() => boards.flatMap(s => s.items), [boards]);
  const allItemsRef = useRef(allItems);
  allItemsRef.current = allItems;
  const knownTags = useMemo(() => collectTags(allItems).map(entry => entry.tag), [allItems]);
  const { activeItems, trashedItems, counts } = useMemo(() => splitItems(allItems), [allItems]);
  const activeWorkItems = useMemo(() => activeItems.filter(isWorkItem), [activeItems]);
  const activeTasks = useMemo(() => activeItems.filter(item => isWorkItem(item) && !isInboxItem(item)), [activeItems]);
  const trashCount = useMemo(
    () => (trashedItems.length > 0 ? trashedItems.length : boards.reduce((sum, s) => sum + (s.trashCount ?? 0), 0)),
    [trashedItems.length, boards],
  );

  useEffect(() => {
    if (!taxonomy.data) return;
    if (wb.poolId !== null && wb.poolId !== INBOX_PROJECT_ID && !pools.some(p => p.id === wb.poolId)) wbPatch({ poolId: null });
    if (activeSavedFilterId && !filters$.some(f => f.id === activeSavedFilterId)) setActiveSavedFilterId(null);
  }, [taxonomy.data, pools, filters$, wb.poolId, activeSavedFilterId, wbPatch]);

  const stats = useMemo(() => computeStats(activeItems, poolOf), [activeItems, poolOf]);
  const workCounts = useMemo(() => countWorkViews(activeItems), [activeItems]);
  const kindCounts = useMemo(() => countKinds(activeItems), [activeItems]);
  const promptCount = promptsQuery.data ? activePrompts.length : kindCounts.prompt;
  useEffect(() => { if (promptsQuery.data || board.data) services?.setPromptCount?.(promptCount, hostId); }, [promptsQuery.data, board.data, promptCount, services, hostId]);

  const appliedTask = useRef<{ params: unknown; itemId: string } | null>(null);
  useEffect(() => {
    const itemId = typeof params?.itemId === "string" ? params.itemId : typeof params?.item === "string" ? params.item : null;
    if (!itemId) { appliedTask.current = null; return; }
    const prevTask = appliedTask.current;
    if ((prevTask && prevTask.params === params && prevTask.itemId === itemId) || params?.view === "design" || params?.view === "designs" || Boolean(params?.design)) return;
    const item = allItems.find(e => e.id === itemId && e.deletedAt === null && isWorkItem(e));
    if (!item) return;
    appliedTask.current = { params, itemId };
    setOperationError(null);
    const explicitPool = typeof params?.pool === "string" && params.pool.trim() ? params.pool.trim() : null;
    wbPatch({ view: isInboxItem(item) ? "inbox" : "board", poolId: explicitPool ?? effectiveItemPoolId(item), kind: "all", includeTrash: false });
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "detail", key: itemKey(item) } });
  }, [params, allItems, wbPatch]);

  const [needsTick, setNeedsTick] = useState(0);
  const foreground = useForeground();
  useEffect(() => (foreground && launches?.directory ? launches.directory.subscribe(() => setNeedsTick(v => v + 1)) : undefined), [foreground, launches?.directory]);
  const launchPhaseOf = useCallback((item: BoardItem) => (
    launches?.directory ? primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)))?.phase ?? null : null
  ), [launches]);
  const prevNeedsIdsRef = useRef<ReadonlySet<string>>(EMPTY_NEEDS_IDS);
  const needsIds = useMemo(() => {
    const next = launches?.directory?.ready() ? collectLaunchIds(activeItems, launchPhaseOf, NEEDS_PHASES) : EMPTY_NEEDS_IDS;
    const prev = prevNeedsIdsRef.current;
    if (prev.size === next.size && [...next].every(id => prev.has(id))) return prev;
    prevNeedsIdsRef.current = next;
    return next;
  }, [activeItems, launches, launchPhaseOf, needsTick]);
  const effectiveNeedsIds = needsOnly ? needsIds : EMPTY_NEEDS_IDS;

  const settledSearch = search;
  const needle = settledSearch.trim().toLowerCase();
  const workViewKind: "tree" | "board" | "inbox" = view === "tree" ? "tree" : view === "inbox" ? "inbox" : "board";
  const scoped = useMemo(() => selectWorkScopedItems({
    activeItems, trashedItems, includeTrash: wb.includeTrash, view: workViewKind, includeInboxInTree: treeIncludeInbox,
    poolId: wb.poolId, needsOnly, savedFilter: activeFilter, needsIds: effectiveNeedsIds, poolOf,
  }), [activeItems, trashedItems, wb.includeTrash, workViewKind, treeIncludeInbox, wb.poolId, needsOnly, activeFilter, effectiveNeedsIds, poolOf]);

  const primaryDetailKey = overlayState.primary?.kind === "detail" ? overlayState.primary.key : null;
  useEffect(() => {
    if (primaryDetailKey === null) { setFallbackDetailItem(null); return; }
    setFallbackDetailItem(cur => (!cur || itemKey(cur) !== primaryDetailKey || allItems.some(item => itemKey(item) === primaryDetailKey) ? null : cur));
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
    enabled: visible && wantsDesignLibrary, staleTime: 15_000, ...QUERY_OPTS,
    queryFn: () => loadLibrary({ filter: "designs", includeComments: false }),
  });
  const rawDesigns = designLibrary.data?.designs ?? NO_DESIGNS;
  const galleryDesigns = useMemo(() => rawDesigns.filter(d => d.kind !== "report" && d.key !== "reports"), [rawDesigns]);
  const activeGalleryDesigns = useMemo(() => galleryDesigns.filter(d => !d.archived), [galleryDesigns]);
  const attachedReports = designLibrary.data?.attachedReports ?? NO_ATTACHED_REPORTS;

  const poolNameMap = useMemo(() => new Map([...poolById].map(([id, p]) => [id, p.name])), [poolById]);
  const designPoolName = useCallback((design: DesignLibraryEntryView) => {
    const direct = design.poolName && design.poolName !== INBOX_PROJECT_ID && design.poolName !== NO_REPO_ID ? design.poolName : null;
    if (!direct && (!design.poolId || design.poolId === INBOX_PROJECT_ID || design.poolId === NO_REPO_ID)) return "";
    return resolvePoolDisplayName(design.poolId, { poolName: direct, lookup: poolNameMap, fallback: t("board.unnamedProject") }) ?? t("board.unnamedProject");
  }, [poolNameMap]);
  const designCountForFilter = useMemo(() => activeGalleryDesigns.filter(d => wb.poolId === null || d.poolId === wb.poolId).length, [activeGalleryDesigns, wb.poolId]);
  const activeDesignCountsByPool = useMemo(() => {
    const map = new Map<string, number>();
    for (const d of activeGalleryDesigns) {
      if (d.poolId && d.poolId !== INBOX_PROJECT_ID && d.poolId !== NO_REPO_ID) map.set(d.poolId, (map.get(d.poolId) ?? 0) + 1);
    }
    return map;
  }, [activeGalleryDesigns]);

  const { boardView, mobileBoard, showPool, activePoolId, isSpacesView } = boardViewFlags({
    view, kind: "task", includeTrash: wb.includeTrash, compact,
    boardLayout: compact ? true : boardLayout, width, poolId: wb.poolId, activeFilter,
  });

  const inboxPoolId = isSpacesView ? null : (activePoolId ?? null);
  const spaceInboxQuery = useQuery<SpaceInboxSnapshot | null>({
    queryKey: useMemo(() => queryKeys.spaceInbox(hostId, null, inboxPoolId), [hostId, inboxPoolId]),
    enabled: visible, staleTime: 10_000, ...QUERY_OPTS,
    queryFn: () => loadSpaceInbox({ ...(inboxPoolId ? { poolId: inboxPoolId } : {}), includeBody: false }).catch(() => null),
  });
  const spaceInbox = spaceInboxQuery.data ?? null;
  const inboxSpaces = spaceInbox?.spaces ?? NO_INBOX_SPACES;
  const activeSpacesCount = useMemo(
    () => inboxSpaces.filter(e => !e.archived).length,
    [inboxSpaces],
  );

  const refresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([
        board.refetch(),
        taxonomy.refetch(),
        spaceInboxQuery.refetch(),
        promptsQuery.refetch(),
      ]);
    }
    finally { if (mounted.current) setRefreshing(false); }
  }, [refreshing, board, taxonomy, spaceInboxQuery, promptsQuery]);

  const hasTruncatedBody = useMemo(() => scoped.some(item => item.bodyTruncated === true), [scoped]);
  const searchTrimmed = settledSearch.trim();
  const remoteSearchQuery = useQuery({
    queryKey: queryKeys.searchItems(hostId, searchTrimmed),
    enabled: visible && hasTruncatedBody && searchTrimmed.length >= 2, staleTime: 15_000, ...QUERY_OPTS,
    queryFn: () => loadSearchItems({ query: searchTrimmed, limit: 200 }).then(r => r.ids).catch(() => [] as string[]),
  });
  const remoteSearchIds = useMemo(
    () => (searchTrimmed.length >= 2 && remoteSearchQuery.data?.length ? new Set(remoteSearchQuery.data) : null),
    [searchTrimmed, remoteSearchQuery.data],
  );

  const indexed = useMemo(() => indexItems(scoped, { inboxSpaces, poolLabel }), [scoped, inboxSpaces, poolLabel]);
  const searched = useMemo(() => {
    const local = filterSearched(indexed, needle);
    if (!needle || !remoteSearchIds?.size) return local;
    const seen = new Set(local.map(item => item.id));
    const extras = indexed.filter(e => !seen.has(e.item.id) && remoteSearchIds.has(e.item.id)).map(e => e.item);
    return extras.length > 0 ? [...local, ...extras] : local;
  }, [indexed, needle, remoteSearchIds]);

  const visibleItems = useMemo(
    () => filterVisibleItems(searched, view === "inbox" ? { ...filters, workType: null } : filters, poolOf),
    [searched, filters, poolOf, view],
  );
  const workRollups = useMemo(() => indexWorkTreeRollups(activeWorkItems), [activeWorkItems]);
  const parentTitles = useMemo(() => new Map(allItems.map(item => [item.id, item.title])), [allItems]);
  const boardVisibleItems = useMemo(() => (view === "board" ? filterBoardHierarchy(visibleItems, boardFlatMode) : visibleItems), [view, visibleItems, boardFlatMode]);
  const byStatus = useMemo(() => groupByStatus(boardVisibleItems), [boardVisibleItems]);

  const activeSpacesByItemId = useMemo(() => {
    const map = new Map<string, SpaceInboxEntry[]>();
    for (const entry of inboxSpaces) {
      if (entry.archived) continue;
      for (const task of entry.linkedTasks) {
        const list = map.get(task.itemId);
        if (list) list.push(entry); else map.set(task.itemId, [entry]);
      }
    }
    return map;
  }, [inboxSpaces]);

  const needsDoneConfirm = useCallback((item: BoardItem): boolean => {
    const linkedActiveSpaces = activeSpacesByItemId.get(item.id) ?? NO_INBOX_SPACES;
    const activeSpaces = linkedActiveSpaces.length
      + (launches?.records(item.id)?.filter(r => !r.archivedAt && Boolean(r.workspaceId)).length ?? 0);
    const hasRunningSpaceAgent = linkedActiveSpaces.some(
      sp => Boolean(sp.agentStatus && ACTIVE_SPACE_AGENT_STATUSES.has(sp.agentStatus)),
    );
    const phase = launchPhaseOf(item);
    return shouldConfirmMarkDone({
      activeSpaceCount: activeSpaces,
      hasRunningAgent: hasRunningSpaceAgent || Boolean(phase && LIVE_PHASES.has(phase)),
    });
  }, [activeSpacesByItemId, launches, launchPhaseOf]);

  // ── Stable overlay dispatch bundle (eliminates 25+ individual useCallback wrappers) ──
  const overlayOps = useMemo(() => {
    const closePrimary = (restoreReturnTo = false) => {
      if (overlayStateRef.current.primary?.kind === "editor" && savingEditorRef.current) return;
      dispatchOverlay({ type: "CLOSE_PRIMARY", restoreReturnTo });
      setOperationError(null);
    };
    const cancelEditor = () => {
      if (savingEditorRef.current) return;
      dispatchOverlay({ type: "CLOSE_PRIMARY", restoreReturnTo: true });
      setOperationError(null);
    };
    return {
      openDetail: (item: BoardItem) => {
        setOperationError(null);
        const key = itemKey(item);
        setFallbackDetailItem(allItemsRef.current.some(e => itemKey(e) === key) ? null : item);
        dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "detail", key } });
      },
      openEditor: (nextEditor: Editor, returnTo: string | null) => {
        setOperationError(null);
        dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "editor", editor: nextEditor, returnTo } });
      },
      closePrimary,
      cancelEditor,
      dismissPrimary: () => (overlayStateRef.current.primary?.kind === "editor" ? cancelEditor() : closePrimary(true)),
      closeDetailIfKey: (key: string) => dispatchOverlay({ type: "CLOSE_DETAIL_IF_KEY", key }),
      updateDraft: (fields: Partial<Editor["fields"]>) => dispatchOverlay({ type: "UPDATE_EDITOR_DRAFT", fields }),
      replaceEditor: (nextEditor: Editor) => dispatchOverlay({ type: "REPLACE_EDITOR", editor: nextEditor }),
      openDesignFocus: (focus: DesignFocusRequest, stackOverDetail = false) => dispatchOverlay({ type: "OPEN_DESIGN", focus, stackOverDetail }),
      closeDesignFocus: () => dispatchOverlay({ type: "CLOSE_DESIGN" }),
      openDesignCreate: (prefill: DesignCreatePrefill | null = null, preserveReturnTo = false) =>
        dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "designCreate", prefill }, preserveReturnTo }),
      closeDesignCreate: () => dispatchOverlay({ type: "CLOSE_PRIMARY", restoreReturnTo: true }),
      openPoolManager: () => dispatchOverlay({ type: "OPEN_POOL_MANAGER" }),
      closePoolManager: () => { dispatchOverlay({ type: "CLOSE_POOL_MANAGER" }); setOperationError(null); },
      openArchive: (tab: ArchiveTab) => dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "archive", tab } }),
      openExport: (preset: ExportPreset | null = null) => dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "export", preset } }),
      openQuickPrompts: () => { setQuickError(null); dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "quickPrompts" } }); },
      openLaunch: (item: BoardItem) => dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "launch", item } }),
      openOnboarding: () => dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "onboarding" } }),
      openEntitySearch: () => dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "entitySearch" } }),
      openEntityGraph: (focusUid: string | null = null) =>
        dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "entityGraph", focusUid } }),
      openPortfolioViews: (initialTab: "portfolio" | "views" = "portfolio") =>
        dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "portfolioViews", initialTab } }),
      openBoardMenu: () => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "board" } }),
      openViewMenu: () => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "view" } }),
      openDetailMenu: () => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "detail" } }),
      openCardMenu: (item: BoardItem) => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "cardMenu", item } }),
      openDesignCardMenu: (design: DesignLibraryEntryView, step: "menu" | "status") => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "designCardMenu", design, step } }),
      openConfirmDone: (confirm: DoneConfirmation) => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "confirm", confirm } }),
      openConfirmPurge: (item: BoardItem) => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "purge", item } }),
      openMove: (items: BoardItem[]) => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "popover", target: "move", items } }),
      openReparent: (item: BoardItem) => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "popover", target: "reparent", item } }),
      openBindWorkspace: (item: BoardItem) => dispatchOverlay({ type: "OPEN_SUB", overlay: { kind: "popover", target: "bindWorkspace", item } }),
      closeSub: () => dispatchOverlay({ type: "CLOSE_SUB" }),
      closeAll: () => dispatchOverlay({ type: "CLOSE_ALL" }),
      setExternalOverlay: (id: string, open: boolean) => dispatchOverlay({ type: "SET_EXTERNAL_OVERLAY", id, open }),
    };
  }, [setQuickError]);

  const openDesignTarget = useCallback((itemId: string, target: { artboardId: string | null; reportId: string | null; slug: string | null; designKey?: string | null }) => {
    const cleanId = itemId.trim();
    const hasRawMatch = Boolean(cleanId && rawDesigns.some(e =>
      e.noteId === cleanId || Boolean(e.taskIds?.includes(cleanId)) || e.key === cleanId || e.key === `note-${cleanId}`,
    ));
    if (!cleanId && !target.slug && !target.designKey && !hasRawMatch && !designs[cleanId]) {
      toast.show(t("designs.noLaunch"), { variant: "error" });
      return;
    }
    overlayOps.openDesignFocus({ ...(cleanId ? { noteId: cleanId } : {}), ...target }, true);
  }, [designs, rawDesigns, toast, overlayOps]);

  const openDesign = useCallback((itemId: string, artboardId: string | null = null, slug: string | null = null, designKey: string | null = null) =>
    openDesignTarget(itemId, { artboardId, reportId: null, slug, designKey }), [openDesignTarget]);
  const openDesignArtboard = useCallback((itemId: string, artboardId: string, slug: string | null = null, designKey: string | null = null) =>
    openDesignTarget(itemId, { artboardId, reportId: null, slug, designKey }), [openDesignTarget]);
  const openDesignReport = useCallback((itemId: string, reportId: string, slug: string | null = null, designKey: string | null = null) =>
    openDesignTarget(itemId, { artboardId: null, reportId, slug, designKey }), [openDesignTarget]);
  const openDesignEntry = useCallback((entry: DesignLibraryEntryView, reportId: string | null = null, artboardId: string | null = null) =>
    overlayOps.openDesignFocus({ design: entry, reportId, artboardId }, true), [overlayOps]);

  const designItem = typeof params?.itemId === "string" ? params.itemId : "";
  const parsedDesignRef = useMemo(() => {
    if (!designParam || !designParam.includes("/")) return null;
    const idx = designParam.indexOf("/");
    const key = designParam.slice(0, idx).trim(), slug = designParam.slice(idx + 1).trim();
    return key && slug ? { key, slug } : null;
  }, [designParam]);
  const paramSlug = (typeof params?.slug === "string" && params.slug ? params.slug : null) ?? parsedDesignRef?.slug ?? null;
  const paramReport = typeof params?.reportId === "string" && params.reportId ? params.reportId : null;
  const paramArtboard = typeof params?.artboardId === "string" && params.artboardId ? params.artboardId : null;
  const appliedDesign = useRef<string | null>(null);
  useEffect(() => {
    const wantsView = params?.view === "design" || params?.view === "designs" || Boolean(designParam);
    if (!wantsView) { appliedDesign.current = null; return; }
    const token = `${params?.view ?? ""}:${designParam ?? ""}:${designItem}:${paramSlug ?? ""}:${paramReport ?? ""}:${paramArtboard ?? ""}`;
    if (appliedDesign.current === token) return;
    if ((designItem || paramSlug || paramReport || paramArtboard) && designLibrary.isPending) return;
    appliedDesign.current = token;
    wbSwitchView("designs");
    if (parsedDesignRef) {
      const matched = rawDesigns.find(e => e.key === parsedDesignRef.key && e.slug === parsedDesignRef.slug);
      if (matched) { overlayOps.openDesignFocus({ design: matched, reportId: paramReport, artboardId: paramArtboard }); return; }
    }
    if (designItem || paramSlug || paramReport || paramArtboard) {
      overlayOps.openDesignFocus({ ...(designItem ? { noteId: designItem } : {}), ...(parsedDesignRef ? { designKey: parsedDesignRef.key } : {}), slug: paramSlug, reportId: paramReport, artboardId: paramArtboard });
    }
  }, [params?.view, designParam, designItem, paramSlug, paramReport, paramArtboard, parsedDesignRef, rawDesigns, designLibrary.isPending, wbSwitchView, overlayOps]);

  const editor = overlayState.primary?.kind === "editor" ? overlayState.primary.editor : null;
  const editorParentLabel = useMemo(() => (editor?.fields.parentId ? parentTitles.get(editor.fields.parentId) : undefined), [editor?.fields.parentId, parentTitles]);
  const latestEditorItem = useMemo(
    () => (editor?.original ? allItems.find(item => item.id === editor.original?.id && item.projectId === editor.projectId) ?? null : null),
    [editor?.original, editor?.projectId, allItems],
  );
  const editorChangedElsewhere = Boolean(!savingEditor && !savingEditorRef.current && editor?.original && latestEditorItem && latestEditorItem.revision !== editor.original.revision);
  useEffect(() => {
    if (overlayState.primary?.kind === "detail" && board.data && !sheetItem) dispatchOverlay({ type: "CLOSE_PRIMARY" });
  }, [overlayState.primary, sheetItem, board.data]);
  const editorRepos = useMemo(() => reposFor(editor?.fields.poolId), [reposFor, editor?.fields.poolId]);

  const openCreate = useCallback((status: TaskStatus = wbStore.getState().view === "inbox" ? "inbox" : "todo", options?: { returnTo?: string | null; parentId?: string | null; poolId?: string | null }) => {
    setOperationError(null);
    const currentWb = wbStore.getState();
    const filedPool = options?.poolId !== undefined ? options.poolId : activeFilter?.poolId ?? currentWb.poolId ?? null;
    const draft = rootDraft({ kind: "task", status, filedPool, parentId: options?.parentId ?? null, defaultProjectId, projects, defaultRepoFor });
    if (currentWb.workType) draft.fields = { ...draft.fields, workType: currentWb.workType };
    if (currentWb.priority === "high") draft.fields = { ...draft.fields, priority: "high" };
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "editor", returnTo: options?.returnTo ?? null, editor: { original: null, ...draft } } });
  }, [wbStore, activeFilter, defaultProjectId, projects, defaultRepoFor]);

  const createSubtask = useCallback((parent: BoardItem) => {
    setOperationError(null);
    const targetProjectId = projects.some(p => p.id === parent.projectId) ? parent.projectId : INBOX_PROJECT_ID;
    const draft = rootDraft({ kind: "task", status: "todo", filedPool: effectiveItemPoolId(parent), parentId: parent.id, defaultProjectId: targetProjectId, projects, defaultRepoFor });
    if (parent.repoId) draft.fields = { ...draft.fields, repoId: parent.repoId };
    const returnTo = overlayStateRef.current.primary?.kind === "detail" ? overlayStateRef.current.primary.key : null;
    dispatchOverlay({ type: "OPEN_PRIMARY", overlay: { kind: "editor", returnTo, editor: { original: null, ...draft } } });
  }, [projects, defaultRepoFor]);

  const finishEditorWrite = (fields: NoteFields, returnTo: string | null) => {
    setOperationError(null);
    wbPatch({ includeTrash: false });
    if (fields.kind === "task") wbOps.openSection(`status:${fields.status}`);
    dispatchOverlay(returnTo ? { type: "OPEN_PRIMARY", overlay: { kind: "detail", key: returnTo } } : { type: "CLOSE_PRIMARY" });
  };

  const commitEdit = async (projectId: string, id: string, expectedRevision: number, fields: NoteFields, returnTo: string | null) => {
    if (savingEditorRef.current) return;
    savingEditorRef.current = true; setSavingEditor(true);
    try {
      const result = await perform(projectId, { type: "update", id, expectedRevision, fields }, { key: `${projectId}:${id}`, optimisticPatch: { itemId: id, projectId, fields } });
      if (!result || !mounted.current) return;
      finishEditorWrite(fields, returnTo);
      toast.show(t("board.saved"), { variant: "success" });
    } finally {
      savingEditorRef.current = false;
      if (mounted.current) setSavingEditor(false);
    }
  };

  const selectedItems = useMemo(() => selectedItemsOf(activeItems, selectedIds), [activeItems, selectedIds]);
  const controllerActions = useBoardControllerActions({
    env: { hostId, queryClient, mounted, starting, t, toast, paseo, defaultProjectId },
    rpc: { mutationService, perform, copy, orchestrate, unbindWorkspace, dismissNeedsYou: dismissNeedsYouRpc, undoTaskTransition: undoTaskTransitionRpcCall, commitEdit, dropQuick },
    data: {
      projects, repos, pools, boards, allItems, rawDesigns, designs, spaceInbox, inboxPoolId, poolId: wb.poolId,
      boardView, launches, selectedItems, poolOf, poolLabel, repoIdsFor, defaultRepoFor, needsDoneConfirm,
    },
    overlay: {
      state: overlayState, sheetItem, openDetail: overlayOps.openDetail, openEditor: overlayOps.openEditor, openCreate, createSubtask,
      closePrimary: () => overlayOps.closePrimary(false), closeDetailIfKey: overlayOps.closeDetailIfKey, closeSub: overlayOps.closeSub,
      openConfirmDone: overlayOps.openConfirmDone, openDesignFocus: overlayOps.openDesignFocus, openDesign, openDesignEntry,
    },
    ui: {
      switchView: wbOps.switchView, openAgent, openWorkspace, setSelectedIds, bulkBusy, setBulkBusy, purging, setPurging,
      startingSpace, setStartingSpace, capturingInbox, setCapturingInbox, setOperationError, setPendingKey, showUndoToast,
    },
  });

  const save = async (start = false, override?: NoteFields, askAgent = false, workflowId?: string, profileId?: string) => {
    if (overlayState.primary?.kind !== "editor") return;
    const { editor: draft, returnTo } = overlayState.primary;
    if (!projects.some(p => p.id === draft.projectId)) { setOperationError(t("board.invalidProject")); return; }
    const creating = draft.original === null;
    const draftFields = override ? { ...draft.fields, ...override } : draft.fields;
    const draftInput: NoteFields = { ...draftFields, title: draftFields.title.trim(), ...(creating && start && !askAgent ? { status: "doing" as const } : {}) };
    const { fields, fill } = inferDraftFields({ creating, fields: draftInput, pools, knownTags });
    if (!fields.title.trim()) { setOperationError(t(creating ? "schema.bodyRequired" : "schema.titleRequired")); return; }
    if (creating) {
      if (savingEditorRef.current) return;
      savingEditorRef.current = true; setSavingEditor(true);
      try {
        const result = await perform(draft.projectId, { type: "create", fields, organize: fill });
        if (!result || !mounted.current) return;
        finishEditorWrite(fields, returnTo);
        if (start) {
          const created = result.item ?? result.board.items.find(item => item.id === result.itemId);
          if (created && askAgent) overlayOps.openLaunch(created);
          else if (created) void controllerActions.startNote(created, workflowId, profileId);
        } else toast.show(t("library.saved"), { variant: "success" });
      } finally {
        savingEditorRef.current = false;
        if (mounted.current) setSavingEditor(false);
      }
      return;
    }
    if (draft.original!.kind === "task" && draft.original!.status !== "done" && fields.status === "done" && needsDoneConfirm(draft.original!)) {
      overlayOps.openConfirmDone({ kind: "editor", projectId: draft.projectId, id: draft.original!.id, expectedRevision: draft.original!.revision, fields, returnTo });
      return;
    }
    await commitEdit(draft.projectId, draft.original!.id, draft.original!.revision, fields, returnTo);
  };

  const promoteToDesign = useCallback((item: BoardItem) => {
    overlayOps.openDesignCreate({
      initialBrief: [item.title, item.body].filter(Boolean).join("\n\n"),
      defaultNoteId: item.id, defaultPoolId: effectiveItemPoolId(item) ?? wb.poolId,
    }, false);
  }, [overlayOps, wb.poolId]);

  const openAuthorityDesign = useCallback((item: BoardItem, target: ResolvedDesignAuthorityRef) => {
    const matched = rawDesigns.find(e => (target.key && e.key === target.key && e.slug === target.slug) || e.slug === target.slug);
    if (matched) { openDesignEntry(matched); return; }
    if (target.key && target.slug) {
      openDesignEntry({
        key: target.key, slug: target.slug, title: sanitizeDesignLabel({ title: target.matched?.title, slug: target.slug, key: target.key }, t("boot.designLabel")),
        commit: "", createdAt: item.createdAt, updatedAt: item.updatedAt, archived: false, artboards: [], artboardRefs: [], live: true,
      });
      return;
    }
    openDesign(item.id, null, target.slug);
  }, [rawDesigns, openDesignEntry, openDesign]);

  const shareDesignQuick = useCallback(async (design: DesignLibraryEntryView) => {
    if (sharingDesignKey) return;
    setSharingDesignKey(`${design.key}/${design.slug}`);
    try {
      type ReportListCache = { exports: ExportRecord[]; shareConfig: ShareHostConfig; hostCandidates: ShareHostCandidate[] };
      const listData = queryClient.getQueryData<ReportListCache>(queryKeys.reportExports(hostId)) ?? await listReports({}).catch(() => undefined);
      const shareConfig = listData?.shareConfig ?? defaultShareHostConfig();
      const title = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("designs.cardUntitled"));
      const result = await exportReport(toReportExportRpcInput({
        scope: { kind: "design", key: design.key, slug: design.slug }, title, mode: "lan",
        ...(shareConfig.mode === "local" ? { local: true } : {}),
      }));
      void queryClient.invalidateQueries({ queryKey: queryKeys.reportExports(hostId) });
      if (await copyShareUrl(displayShareUrl(result.url, shareConfig, listData?.hostCandidates ?? []))) {
        toast.show(t("reportExport.doneAndCopiedToast"), { variant: "success" });
      } else {
        overlayOps.openExport({ key: design.key, slug: design.slug, title });
        toast.show(t("reportExport.doneToast"), { variant: "success" });
      }
    } catch (failure) {
      toast.show(t("reportExport.shareFailedToast", { message: errorText(failure) }), { variant: "error" });
    } finally { if (mounted.current) setSharingDesignKey(null); }
  }, [sharingDesignKey, queryClient, hostId, listReports, exportReport, toast, overlayOps]);

  const notifyDesignArchived = useCallback((design: DesignLibraryEntryView) => {
    showUndoToast(t("board.designArchivedToast"), async () => {
      try {
        await updateDesignMeta({ key: design.key, slug: design.slug, archived: false });
        await invalidateProjectNotesQueries(queryClient, hostId, { includeDesigns: true });
        if (mounted.current) toast.show(t("board.designUnarchivedToast"), { variant: "success" });
      } catch (error) {
        if (mounted.current) setOperationError(errorText(error));
      }
    });
  }, [showUndoToast, updateDesignMeta, queryClient, hostId, toast]);

  const appliedOverlayNav = useRef<unknown>(null);
  useEffect(() => {
    if (!params || appliedOverlayNav.current === params) return;
    const rawOverlay = typeof (params as { overlay?: unknown }).overlay === "string"
      ? (params as { overlay: string }).overlay
      : null;
    if (!rawOverlay) return;
    appliedOverlayNav.current = params;
    if (rawOverlay === "search") {
      overlayOps.openEntitySearch();
    } else if (rawOverlay === "graph") {
      const focus = typeof (params as { focusUid?: unknown }).focusUid === "string"
        ? (params as { focusUid: string }).focusUid
        : null;
      overlayOps.openEntityGraph(focus);
    } else if (rawOverlay === "portfolio" || rawOverlay === "views") {
      overlayOps.openPortfolioViews(rawOverlay);
    }
  }, [params, overlayOps]);

  useEffect(() => registerEntityGraphOpener(uid => {
    overlayOps.openEntityGraph(uid);
  }), [overlayOps]);

  const detailSpace = useMemo(() => {
    if (!sheetItem) return null;
    const target = activeSpacesByItemId.get(sheetItem.id)?.[0] ?? inboxSpaces.find(e => e.linkedTasks.some(tk => tk.itemId === sheetItem.id));
    return target ? { workspaceId: target.workspaceId } : null;
  }, [sheetItem, activeSpacesByItemId, inboxSpaces]);

  const detailOnOpenSpace = useCallback((workspaceId?: string) => {
    if (workspaceId) { openWorkspace(workspaceId); return; }
    overlayOps.closePrimary(false);
    wbOps.switchView("spaces");
  }, [openWorkspace, overlayOps, wbOps]);

  const syncState = syncStateOf(board, refreshing);
  const selectionPool = activePoolId ? poolById.get(activePoolId) ?? null : null;
  const createHere = wb.poolId !== null ? (selectionPool?.name ?? null) : activeFilter?.poolId ? poolById.get(activeFilter.poolId)?.name ?? null : null;
  const anyOverlayOpen = isAnyOverlayOpen(overlayState);
  const shortcutsBlocked = !visible || anyOverlayOpen;
  const primaryBlocked = isPrimaryOverlayBlocked(overlayState);
  const poolManagerOpen = isPoolManagerOpen(overlayState);
  const activePeekKey = overlayState.primary?.kind === "detail" ? overlayState.primary.key : null;
  const hasServices = Boolean(services);
  const needsCount = needsIds.size;
  const designView = view === "designs";

  const { filing, ...actionHandlers } = controllerActions;
  const hasSelection = selectedIds !== null;
  const stableBoard = useStableQueryResult(board);
  const stableDesignLibrary = useStableQueryResult(designLibrary);
  const stableSpaceInboxQuery = useStableQueryResult(spaceInboxQuery);
  const stablePromptsQuery = useStableQueryResult(promptsQuery);

  const data = useMemo<BoardDataContextValue>(() => ({
    hostId, host, layout, navigation, hasServices, visible, board: stableBoard, taxonomyData: taxonomy.data,
    unavailable, unavailableText, errorText, pools, repos, projects, poolById,
    filters$, activeFilter, selectionPool, activePoolId, wb, filters, view, designView,
    showPool, isSpacesView, boardLayout, boardFlatMode, treeIncludeInbox, needsOnly, needsCount,
    stats, counts, workCounts, allItems, activeItems, activeWorkItems, activeTasks,
    trashedItems, trashCount, workRollups, parentTitles, knownTags,
    designs, designLibrary: stableDesignLibrary, rawDesigns, activeGalleryDesigns, attachedReports, designCountForFilter,
    activeDesignCountsByPool, designPoolName, spaceInbox, spaceInboxQuery: stableSpaceInboxQuery, activeSpacesCount,
    promptsQuery: stablePromptsQuery, allPrompts, activePrompts, promptCount, launches, quickList: stableQuickList,
    createHere, focusInboxCaptureRef, projectOf, projectName, poolOf, poolLabel, asProject, repoIdsFor, reposFor,
    defaultRepoFor, quickNote, quickFor: stableQuickFor, filing,
  }), [
    hostId, host, layout, navigation, hasServices, visible, stableBoard, taxonomy.data,
    unavailable, pools, repos, projects, poolById, filters$,
    activeFilter, selectionPool, activePoolId, wb, filters, view, designView,
    showPool, isSpacesView, boardLayout, boardFlatMode, treeIncludeInbox, needsOnly, needsCount,
    stats, counts, workCounts, allItems, activeItems,
    activeWorkItems, activeTasks, trashedItems, trashCount,
    workRollups, parentTitles, knownTags, designs, stableDesignLibrary, rawDesigns,
    activeGalleryDesigns, attachedReports, designCountForFilter, activeDesignCountsByPool,
    designPoolName, spaceInbox, stableSpaceInboxQuery, activeSpacesCount, stablePromptsQuery,
    allPrompts, activePrompts, promptCount, launches, stableQuickList,
    createHere, projectOf, projectName, poolOf,
    poolLabel, asProject, repoIdsFor, reposFor, defaultRepoFor, quickNote, stableQuickFor, filing,
  ]);

  const ui = useMemo<BoardUiStateContextValue>(() => ({
    search, needle, settledSearch, width, compact, boardView, mobileBoard,
    filterBarOpen, closedSections, selectedIds, selectedItems, hasSelection,
    syncState, refreshing, savingEditor, quickBusy, quickError, operationError,
    pendingKey, busyKeys, bulkBusy, purging, startingSpace, capturingInbox,
    sharingDesignKey, visibleItems, boardVisibleItems, scoped, byStatus,
    undoToast, undoBusy,
  }), [
    search, needle, settledSearch, width, compact, boardView, mobileBoard,
    filterBarOpen, closedSections, selectedIds, selectedItems, hasSelection,
    syncState, refreshing, savingEditor, quickBusy, quickError, operationError,
    pendingKey, busyKeys, bulkBusy, purging, startingSpace, capturingInbox,
    sharingDesignKey, visibleItems, boardVisibleItems, scoped, byStatus,
    undoToast, undoBusy,
  ]);

  const overlayStatus = useMemo<BoardOverlayStatusContextValue>(() => ({
    compact, savingEditor, operationError, pendingKey, busyKeys, purging,
    quickBusy, quickError, hasSelection,
  }), [compact, savingEditor, operationError, pendingKey, busyKeys, purging, quickBusy, quickError, hasSelection]);

  const actions = useMemo<BoardActionsContextValue>(() => ({
    ...wbOps, ...actionHandlers, refresh, copy, applyTaxonomy, save, commitEdit,
    openAgent, openWorkspace, openPromptsScreen, openSpaceCockpitEntry, openDesign,
    openDesignArtboard, openDesignReport, openDesignEntry, openAuthorityDesign,
    promoteToDesign, shareDesignQuick, notifyDesignArchived, executeUndoToast, dismissUndoToast,
    changeQuick, setQuickError,
  }), [
    wbOps, actionHandlers, refresh, copy, applyTaxonomy, save, commitEdit, openAgent, openWorkspace,
    openPromptsScreen, openSpaceCockpitEntry, openDesign, openDesignArtboard, openDesignReport,
    openDesignEntry, openAuthorityDesign, promoteToDesign, shareDesignQuick, notifyDesignArchived,
    executeUndoToast, dismissUndoToast, changeQuick, setQuickError,
  ]);

  const overlay = useMemo<BoardOverlayContextValue>(() => ({
    ...overlayOps, state: overlayState, primary: overlayState.primary, sub: overlayState.sub,
    anyOverlayOpen, shortcutsBlocked, primaryBlocked, poolManagerOpen, activePeekKey, sheetItem,
    editor, editorParentLabel, editorRepos, editorChangedElsewhere, latestEditorItem,
    detailSpace, detailOnOpenSpace, openCreate, createSubtask,
  }), [
    overlayOps, overlayState, anyOverlayOpen, shortcutsBlocked, primaryBlocked, poolManagerOpen, activePeekKey,
    sheetItem, editor, editorParentLabel, editorRepos, editorChangedElsewhere, latestEditorItem,
    detailSpace, detailOnOpenSpace, openCreate, createSubtask,
  ]);

  return { data, ui, overlayStatus, actions, overlay };
}

export type BoardController = ReturnType<typeof useBoardController>;
