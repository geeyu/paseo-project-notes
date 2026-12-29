import { t } from "../shared/text";
import * as paseoClient from "@getpaseo/plugin/client";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { keepPreviousData, useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { INBOX_PROJECT_ID, searchItemsRpc, writeBoardRpc, type BoardItem, type BoardProject, type BoardSnapshot, type NoteFields, type NoteKind, type TaskStatus, type UnavailableBoard, type WriteBoardInput } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";
import { NO_REPO_ID, orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import { promptsReadRpc, type PromptItem, type PromptsFile } from "../shared/prompts";
import { undoTaskTransitionRpc } from "../shared/reconcile";
import { spaceDismissNeedsYouRpc, spaceInboxRpc, type SpaceInboxEntry, type SpaceInboxSnapshot } from "../shared/space-checklist";
import { indexWorkTreeRollups } from "../shared/tree";
import type { BoardPatchInput, DashboardData } from "./sync";
import { collectTags } from "../shared/organize";
import type { Editor } from "./editor";
import { itemKey, type ArchiveTab } from "./ui";
import { useForeground } from "./use-foreground";
import { useBoardQuickPrompts } from "./board-quick";
import type { AgentDirectory } from "./agent-directory";
import { LIVE_PHASES, launchEntries, primaryLaunch } from "./launch-status";
import type { QuickStore } from "./quick-store";
import { useLaunchLinks } from "./launch-ui";
import { DESIGN_BATCH, useDesignStatus } from "./design";
import { designLibraryListRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report";
import { readTaxonomyRpc, writeTaxonomyRpc, type Pool, type SavedFilter, type TaxonomyOperation } from "../shared/taxonomy";
import type { NotesFilters } from "./store";
import { openPromptScreen, openSpaceCockpit, openSpaceWorkspace, resolveHostId } from "./primitives/host-bridge";
import { invalidateProjectNotesQueries, markOwnMutationRequestId, queryKeys } from "./queries/keys";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";
import {
  boardViewFlags, boundRepoIds, collectLaunchIds, computeStats, countKinds, countWorkViews, createProjectLookup,
  designIdsOf, errorText, filterBoardHierarchy, filterSearched, filterVisibleItems, groupByStatus,
  indexItems, inferDraftFields, isInboxItem, isWorkItem, normalizeBoardView, poolIdOf, poolLabelOf,
  repoOptionsOf, reposForPool, rootDraft, selectWorkScopedItems, selectedItemsOf, splitItems, syncStateOf, unavailableText,
  type BoardView,
} from "./board-selectors";
import {
  useBoardControllerActions,
  type DesignFocusRequest,
  type DoneConfirmation,
  type Sheet,
} from "./board-controller-actions";
import { useWorkbenchActions, useWorkbenchSelector } from "./workbench-state";

export { compareItems, errorText, unavailableText, BOARD_MIN_WIDTH, type BoardView } from "./board-selectors";
export { useBoardDashboard } from "./board-dashboard";
export type { DesignFocusRequest, DoneConfirmation, Sheet };

/** Live copies the resident plugin keeps for the board: the agent directory and the quick prompt list. */
export interface NotesServices {
  directory: AgentDirectory;
  quick: QuickStore;
  /** Opens a Space workspace in Paseo; falls back to `navigation.openWorkspace`. */
  openWorkspace?: (workspaceId: string) => void;
  /** Opens the resident Boot Bundle's DesignDialog when mounted; returns false if no dialog host is active. */
  openDesignDialog?: (itemId: string, agentId?: string) => boolean;
  /** Opens the resident Boot Bundle's latest Space design dialog; returns false if no dialog host is active. */
  openLatestDesignDialog?: (workspaceId: string, agentId?: string, itemId?: string) => boolean;
  /** Keeps the composer's prompt-library pill in step with the live PromptStore count. */
  setPromptCount?: (count: number, hostId?: string) => void;
  /** Opens the resident Boot Bundle's TaskDialog when mounted; returns false if no dialog host is active. */
  openTaskDialog?: (itemId: string, agentId?: string) => boolean;
  /** Opens Paseo's Space Cockpit panel on the specified tab, injected by index.client.tsx. */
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
const NO_PROMPTS: PromptItem[] = [];
const NO_INBOX_SPACES: readonly SpaceInboxEntry[] = [];
const EMPTY_NEEDS_IDS: ReadonlySet<string> = new Set();
const NEEDS_PHASES = new Set(["needs", "check", "failed"]);

let localRequestSequence = 0;
function requestId() { return `notes-${Date.now().toString(36)}-${(++localRequestSequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }

// Module-level capability check so React hooks are NEVER called conditionally or inside try/catch,
// while tolerating Vitest namespace mocks that omit optional exports.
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
  navigation?: HostProps["navigation"];
  openScreen?: HostProps["openScreen"];
  services?: NotesServices;
  params?: HostProps["params"];
  defaultProjectId?: string;
  compact: boolean;
  width: number;
  visible: boolean;
  dashboard: UseQueryResult<DashboardData, Error>;
  queryKey: readonly unknown[];
  patchBoard: (board: BoardPatchInput) => void;
  onIncludeTrashChange?: (includeTrash: boolean) => void;
}

export function useBoardController({ host, navigation, openScreen, services, params, defaultProjectId, compact, width, visible, dashboard: board, queryKey, patchBoard, onIncludeTrashChange }: BoardControllerInput) {
  const hostId = resolveHostId(host);
  const write = useRpc(writeBoardRpc);
  const loadSearchItems = useRpc(searchItemsRpc);
  const orchestrate = useRpc(orchestrateRpc);
  const loadSpaceInbox = useRpc(spaceInboxRpc);
  const dismissNeedsYouRpc = useRpc(spaceDismissNeedsYouRpc);
  const undoTaskTransitionRpcCall = useRpc(undoTaskTransitionRpc);
  const readPromptsRpc = useRpc(promptsReadRpc);
  const unbindWorkspace = useRpc(unbindWorkspaceRpc);
  const paseo = useSafePaseo();
  const toast = useToast();
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const starting = useRef(new Set<string>());
  const lastRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const focusInboxCaptureRef = useRef<(() => void) | null>(null);

  // Unified host-bridge handle for zero-coupling cross-surface navigation (prompts, cockpit, workspace).
  const hostBridge = useMemo(() => ({
    host,
    id: hostId,
    serverId: hostId,
    navigation,
    openScreen,
    services,
  }), [host, hostId, navigation, openScreen, services]);

  // Fine-grained WorkbenchState selector (excludes treeCollapsedIds / treeCollapsedGroupIds / treeGroupByPool so tree folding never re-renders the Board).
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
      && a.search === b.search
      && a.includeTrash === b.includeTrash
      && a.kind === b.kind,
  );

  const search = wb.search;
  const setSearch = wbActions.setSearch;

  // Combined filter view for legacy helpers (`activeFilterList`, `filterVisibleItems`).
  const filters = useMemo<NotesFilters>(() => ({
    kind: wb.kind,
    poolId: wb.poolId,
    workType: wb.workType ?? "all",
    priority: wb.priority ?? "all",
    includeTrash: wb.includeTrash,
  }), [wb.kind, wb.includeTrash, wb.poolId, wb.workType, wb.priority]);

  const wbPatch = wbActions.patch;
  const wbResetFilters = wbActions.resetFilters;
  const wbSwitchView = wbActions.switchView;
  const wbSetSearch = wbActions.setSearch;
  const wbStore = wbActions.store;

  const setFilters = useCallback((patch: Partial<NotesFilters>) => {
    const patchObj: Partial<typeof wb> = {};
    let hasWb = false;
    if ("poolId" in patch) { patchObj.poolId = patch.poolId ?? null; hasWb = true; }
    if ("workType" in patch) { patchObj.workType = patch.workType && patch.workType !== "all" ? patch.workType : null; hasWb = true; }
    if ("priority" in patch) { patchObj.priority = patch.priority === "high" ? "high" : null; hasWb = true; }
    if ("kind" in patch && patch.kind !== undefined) { patchObj.kind = patch.kind; hasWb = true; }
    if ("includeTrash" in patch && patch.includeTrash !== undefined) { patchObj.includeTrash = patch.includeTrash; hasWb = true; }
    if (hasWb) wbPatch(patchObj);
  }, [wbPatch]);

  const [activeSavedFilterId, setActiveSavedFilterId] = useState<string | null>(null);

  const clearFilters = useCallback(() => {
    setActiveSavedFilterId(null);
    wbResetFilters();
    wbPatch({ boardFlatMode: false });
    wbSetSearch("");
  }, [wbResetFilters, wbPatch, wbSetSearch]);

  const [designFocus, setDesignFocus] = useState<DesignFocusRequest | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [confirmDone, setConfirmDone] = useState<DoneConfirmation | null>(null);
  const [archiveTab, setArchiveTab] = useState<ArchiveTab | null>(null);
  useEffect(() => {
    onIncludeTrashChange?.(archiveTab !== null || wb.includeTrash);
  }, [archiveTab, wb.includeTrash, onIncludeTrashChange]);
  const [closedSections, setClosedSections] = useState<ReadonlySet<string>>(() => new Set(["status:done"]));
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  const [moving, setMoving] = useState<BoardItem[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [cardMenu, setCardMenu] = useState<BoardItem | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [startingSpace, setStartingSpace] = useState(false);
  const [capturingInbox, setCapturingInbox] = useState(false);
  const [launchItem, setLaunchItem] = useState<BoardItem | null>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [bindItem, setBindItem] = useState<BoardItem | null>(null);
  const [purgeItem, setPurgeItem] = useState<BoardItem | null>(null);
  const [purging, setPurging] = useState(false);
  const [savingEditor, setSavingEditor] = useState(false);
  const savingEditorRef = useRef(false);

  const view: BoardView = wb.view;
  const boardLayout = wb.boardLayout === "kanban";
  const boardFlatMode = wb.boardFlatMode;
  const treeIncludeInbox = wb.treeIncludeInbox;
  const filterBarTouchedRef = useRef(false);
  const [filterBarOpen, setFilterBarOpenState] = useState<boolean>(() => !compact);
  useEffect(() => {
    if (!filterBarTouchedRef.current) setFilterBarOpenState(!compact);
  }, [compact]);
  const needsOnly = wb.needsOnly;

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
    filterBarTouchedRef.current = true;
    setFilterBarOpenState(prev => (typeof value === "function" ? value(prev) : value));
  }, []);
  const toggleNeedsOnly = useCallback(() => {
    wbPatch({ needsOnly: !wbStore.getState().needsOnly });
  }, [wbPatch, wbStore]);
  const setPoolScope = useCallback((poolId: string | null) => {
    setActiveSavedFilterId(null);
    wbPatch({ poolId });
  }, [wbPatch]);

  const designView = view === "designs";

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

  // Respond when route params switch view or pool explicitly (tracks params object ref so repeat openScreen calls re-apply).
  const appliedViewNav = useRef<{ params: unknown; rawView: string; pool: string | null } | null>(null);
  useEffect(() => {
    const rawView = typeof params?.view === "string" ? params.view : null;
    const rawPool = typeof params?.pool === "string" && params.pool.trim() ? params.pool.trim() : null;
    if (!rawView && !rawPool) {
      appliedViewNav.current = null;
      return;
    }
    if (appliedViewNav.current && appliedViewNav.current.params === params && appliedViewNav.current.rawView === (rawView ?? "") && appliedViewNav.current.pool === rawPool) {
      return;
    }
    appliedViewNav.current = { params, rawView: rawView ?? "", pool: rawPool };
    if (rawView === "prompt") {
      openPromptScreen(hostBridge);
      return;
    }
    const mapped = rawView ? normalizeBoardView(rawView) : null;
    if (mapped && rawPool) {
      wbPatch({ view: mapped, poolId: rawPool });
    } else if (mapped) {
      wbSwitchView(mapped);
    } else if (rawPool) {
      wbPatch({ poolId: rawPool });
    }
  }, [params, hostBridge, wbPatch, wbSwitchView]);

  // Only an explicit refresh shows 同步中; background polls must not re-render the board.
  const [refreshing, setRefreshing] = useState(false);
  const mutation = useMutation({ mutationFn: (input: WriteBoardInput) => write(input), onSuccess: result => { patchBoard(result); } });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // What the agents each note started are doing (cards, detail): the shared directory plus the plugin's launch records.
  const openAgent = useMemo(() => navigation?.openAgent ? (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) : undefined, [navigation, hostId]);
  const openWorkspace = useCallback((workspaceId: string) => {
    openSpaceWorkspace(hostBridge, workspaceId);
  }, [hostBridge]);
  const launches = useLaunchLinks({ directory: services?.directory, hostId, enabled: visible, open: openAgent });

  // Decoupled global PromptStore query (fetches deleted prompts only while QuickManager is open).
  const [needDeletedPrompts, setNeedDeletedPrompts] = useState(params?.view === "quick");
  const promptsKey = useMemo(() => [...queryKeys.prompts(hostId), needDeletedPrompts ? "all" : "active"] as const, [hostId, needDeletedPrompts]);
  const promptsQuery = useQuery<PromptsFile | null>({
    queryKey: promptsKey,
    enabled: visible,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
    queryFn: async () => {
      try {
        return await readPromptsRpc({ includeDeleted: needDeletedPrompts });
      } catch {
        return null;
      }
    },
  });
  const allPrompts = promptsQuery.data?.prompts ?? NO_PROMPTS;
  const activePrompts = useMemo(() => allPrompts.filter(item => item.deletedAt === null), [allPrompts]);

  // The library: pools and their repository bindings. Separate from the dashboard (it changes rarely) but invalidated with it.
  const taxKey = useMemo(() => queryKeys.taxonomy(hostId), [hostId]);
  const loadTaxonomy = useRpc(readTaxonomyRpc);
  const saveTaxonomy = useRpc(writeTaxonomyRpc);
  const taxonomy = useQuery({ queryKey: taxKey, enabled: visible, retry: false, staleTime: Infinity, refetchOnWindowFocus: false, queryFn: () => loadTaxonomy({}) });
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
    } catch (error) { if (mounted.current) setOperationError(errorText(error)); return false; }
  };

  const perform = async (projectId: string, operation: WriteBoardInput["operation"], key: string | null = null) => {
    if (inFlight.current) return null;
    inFlight.current = true;
    setOperationError(null); setPendingKey(key);
    const fingerprint = JSON.stringify({ projectId, operation });
    if (lastRequest.current?.fingerprint !== fingerprint) lastRequest.current = { fingerprint, id: requestId() };
    const reqId = lastRequest.current.id;
    markOwnMutationRequestId(hostId, reqId);
    try {
      const result = await mutation.mutateAsync({
        projectId,
        requestId: reqId,
        operation,
        ...(operation.type !== "emptyTrash" ? { compactResponse: true } : {}),
      });
      lastRequest.current = null;
      return result;
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
      return null;
    } finally { inFlight.current = false; if (mounted.current) setPendingKey(null); }
  };

  const copy = async (value: string) => {
    try { await copyText(value); toast.show(t("board.copied"), { variant: "success" }); }
    catch (error) { setOperationError(t("board.copyFailed", { error: errorText(error) })); }
  };

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await Promise.all([board.refetch(), taxonomy.refetch(), spaceInboxQuery.refetch(), promptsQuery.refetch()]);
    } finally { if (mounted.current) setRefreshing(false); }
  };

  const projects = board.data?.projects ?? NO_PROJECTS;
  const repos = useMemo(() => repoOptionsOf(projects), [projects]);
  const boards = board.data?.boards ?? NO_BOARDS;

  // 一键发送: the list the pills show, its manager, and keeping it in line with PromptStore & notes.
  const { quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, changeQuick, dropQuick, quickFor, quickNote } = useBoardQuickPrompts({
    services, boards, prompts: allPrompts, params, hasData: Boolean(board.data), mounted, setFilters, setOperationError, t, toast,
  });
  useEffect(() => {
    setNeedDeletedPrompts(quickOpen);
  }, [quickOpen]);

  const unavailable = board.data?.unavailable ?? NO_UNAVAILABLE;
  const projectOf = useMemo(() => createProjectLookup(projects, { inbox: t("board.inbox"), unnamed: t("board.unnamedProject") }), [projects, t]);
  const projectName = useCallback((projectId: string) => projectOf(projectId).name, [projectOf]);
  const poolOf = useCallback(poolIdOf, []);
  const poolById = useMemo(() => new Map(pools.map(pool => [pool.id, pool])), [pools]);
  const repoIdsFor = useCallback((poolId: string | null | undefined) => boundRepoIds(poolId, poolById, repos), [poolById, repos]);
  const reposFor = useCallback((poolId: string | null | undefined) => {
    const ids = boundRepoIds(poolId, poolById, repos);
    if (ids.length > 0) return reposForPool(poolId, poolById, repos);
    // For a 0-repo pool (or unassigned Inbox), expose all available repos alongside the projectless option.
    return repos;
  }, [poolById, repos]);
  const defaultRepoFor = useCallback((poolId: string | null | undefined) => {
    const bound = boundRepoIds(poolId, poolById, repos);
    return bound.length > 0 ? bound[0]! : NO_REPO_ID;
  }, [poolById, repos]);
  const filterById = useMemo(() => new Map(filters$.map(filter => [filter.id, filter])), [filters$]);
  const activeFilter = activeSavedFilterId ? filterById.get(activeSavedFilterId) ?? null : null;
  const poolLabel = useCallback((item: BoardItem) => poolLabelOf(item, poolById, (id) => id === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject")), [poolById, t]);
  // Cache stable ScopeProject objects per poolId so memoized NoteCard / NoteRow never break shallow equality.
  const poolProjectCache = useMemo(() => {
    const map = new Map<string, BoardProject>();
    for (const pool of pools) {
      map.set(pool.id, { id: pool.id, name: pool.name, path: "" });
    }
    map.set(INBOX_PROJECT_ID, { id: INBOX_PROJECT_ID, name: t("board.inbox"), path: "" });
    return map;
  }, [pools, t]);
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
  const trashCount = useMemo(
    () => (trashedItems.length > 0 ? trashedItems.length : boards.reduce((sum, snapshot) => sum + (snapshot.trashCount ?? 0), 0)),
    [trashedItems.length, boards],
  );

  // Clear deleted pool/saved-filter references safely once taxonomy loads.
  useEffect(() => {
    if (!taxonomy.data) return;
    if (wb.poolId !== null && wb.poolId !== INBOX_PROJECT_ID && !pools.some(pool => pool.id === wb.poolId)) wbPatch({ poolId: null });
    if (activeSavedFilterId && !filters$.some(filter => filter.id === activeSavedFilterId)) setActiveSavedFilterId(null);
  }, [taxonomy.data, pools, filters$, wb.poolId, activeSavedFilterId, wbPatch]);

  const stats = useMemo(() => computeStats(activeItems, poolOf), [activeItems, poolOf]);
  const workCounts = useMemo(() => countWorkViews(activeItems), [activeItems]);
  const kindCounts = useMemo(() => countKinds(activeItems), [activeItems]);

  // Sync decoupled PromptStore active count to the composer pill (falls back to legacy board prompt count when store RPC absent).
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
    if ((appliedTask.current !== null && appliedTask.current.params === params && appliedTask.current.itemId === itemId) || params?.view === "design" || params?.view === "designs" || Boolean(params?.design)) return;
    const item = allItems.find(entry => entry.id === itemId && entry.deletedAt === null && isWorkItem(entry));
    if (!item) return;
    appliedTask.current = { params, itemId };
    setOperationError(null);
    const explicitPool = typeof params?.pool === "string" && params.pool.trim() ? params.pool.trim() : null;
    wbPatch({ view: isInboxItem(item) ? "inbox" : "board", poolId: explicitPool ?? effectiveItemPoolId(item), kind: "all", includeTrash: false });
    setSheet({ mode: "detail", key: itemKey(item) });
  }, [params, allItems, wbPatch]);

  const [needsTick, setNeedsTick] = useState(0);
  const foreground = useForeground();
  useEffect(() => foreground && launches?.directory ? launches.directory.subscribe(() => setNeedsTick(value => value + 1)) : undefined, [foreground, launches?.directory]);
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
        if (!prev.has(id)) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    prevNeedsIdsRef.current = next;
    return next;
  }, [activeItems, launches, launchPhaseOf, needsTick]);
  const effectiveNeedsIds = needsOnly ? needsIds : EMPTY_NEEDS_IDS;

  // Debouncing is owned by `ToolbarSearchField` so typing never re-renders the Board per keystroke.
  const settledSearch = search;
  const needle = settledSearch.trim().toLowerCase();

  // Compatibility kind axis for legacy helpers/dialogs: inbox items map to "task" (status="inbox") on create.
  const kind: NoteKind = "task";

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

  const sheetItem = sheet?.mode === "detail" ? allItems.find(item => itemKey(item) === sheet.key) ?? null : null;
  const designIds = useMemo(() => {
    const paramItem = typeof params?.design === "string" && params.design && typeof params?.itemId === "string" ? params.itemId : null;
    return designIdsOf(scoped, DESIGN_BATCH, sheetItem, paramItem);
  }, [scoped, sheetItem, params]);
  const designs = useDesignStatus(hostId, designIds);

  const designParam = typeof params?.design === "string" && params.design ? params.design : null;
  const wantsDesignLibrary = view === "designs" || designFocus !== null || params?.view === "design" || params?.view === "designs" || Boolean(designParam);
  const loadLibrary = useRpc(designLibraryListRpc);
  const designLibrary = useQuery({
    queryKey: queryKeys.designLibrary(hostId, "board"),
    enabled: visible && wantsDesignLibrary,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadLibrary({ filter: "designs", includeComments: false }),
  });
  const rawDesigns = designLibrary.data?.designs ?? NO_DESIGNS;

  const { boardView, mobileBoard, showPool, activePoolId, isSpacesView } = boardViewFlags({
    view, kind, includeTrash: wb.includeTrash, compact, boardLayout, width, poolId: wb.poolId, activeFilter,
  });

  // Zero-polling Space Inbox query without heavy body text (invalidated reactively by the host state subscription).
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
    const effectiveFilters = view === "inbox" ? { ...filters, workType: "all" as const } : filters;
    return filterVisibleItems(searched, effectiveFilters, poolOf);
  }, [searched, filters, poolOf, view]);

  // Notion-style Rollups & Parent Breadcrumbs computed over all active WorkNodes so progress stays accurate under any filter.
  const activeWorkItems = useMemo(() => activeItems.filter(isWorkItem), [activeItems]);
  const workRollups = useMemo(() => indexWorkTreeRollups(activeWorkItems), [activeWorkItems]);
  const parentTitles = useMemo(() => new Map(allItems.map(item => [item.id, item.title])), [allItems]);

  // Board dual-mode hierarchy: top-level only (default) vs flattened all levels.
  const boardVisibleItems = useMemo(
    () => (view === "board" ? filterBoardHierarchy(visibleItems, boardFlatMode) : visibleItems),
    [view, visibleItems, boardFlatMode],
  );
  const byStatus = useMemo(() => groupByStatus(boardVisibleItems), [boardVisibleItems]);

  // Active space count per item (for `shouldConfirmMarkDone` & detailSpace).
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
    const activeSpaceCount = inboxActiveSpaces + launchActiveSpaces;
    const phase = launchPhaseOf(item);
    const hasRunningAgent = Boolean(phase && LIVE_PHASES.has(phase));
    return shouldConfirmMarkDone({ activeSpaceCount, hasRunningAgent });
  }, [activeSpacesByItemId, launches, launchPhaseOf]);

  const openDesign = useCallback((itemId: string, artboardId: string | null = null, slug: string | null = null) => {
    const design = designs[itemId] ?? null;
    if (!design) { toast.show(t("designs.noLaunch"), { variant: "error" }); return; }
    setDesignFocus({ noteId: itemId, slug, artboardId, reportId: null });
  }, [designs, toast]);
  const openDesignArtboard = useCallback((itemId: string, artboardId: string, slug: string | null = null) => {
    openDesign(itemId, artboardId, slug);
  }, [openDesign]);
  const openDesignReport = useCallback((itemId: string, reportId: string, slug: string | null = null) => {
    const design = designs[itemId] ?? null;
    if (!design) { toast.show(t("designs.noLaunch"), { variant: "error" }); return; }
    setDesignFocus({ noteId: itemId, slug, artboardId: null, reportId });
  }, [designs, toast]);
  const openDesignEntry = useCallback((entry: DesignLibraryEntryView, reportId: string | null = null, artboardId: string | null = null) => {
    setDesignFocus({ design: entry, reportId, artboardId });
  }, []);
  const closeDesignFocus = useCallback(() => setDesignFocus(null), []);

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
        setDesignFocus({ design: matched, reportId: paramReport, artboardId: paramArtboard });
        return;
      }
    }
    if (designItem || paramSlug || paramReport || paramArtboard) {
      setDesignFocus({ ...(designItem ? { noteId: designItem } : {}), slug: paramSlug, reportId: paramReport, artboardId: paramArtboard });
    }
  }, [params?.view, designParam, designItem, paramSlug, paramReport, paramArtboard, parsedDesignRef, rawDesigns, designLibrary.isPending, wbSwitchView]);

  const editor = sheet?.mode === "editor" ? sheet.editor : null;
  const editorParentLabel = useMemo(() => {
    const pid = editor?.fields.parentId;
    if (!pid) return undefined;
    return parentTitles.get(pid);
  }, [editor?.fields.parentId, parentTitles]);
  const latestEditorItem = editor?.original ? allItems.find(item => item.id === editor.original?.id && item.projectId === editor.projectId) ?? null : null;
  const editorChangedElsewhere = Boolean(!savingEditor && !savingEditorRef.current && editor?.original && latestEditorItem && latestEditorItem.revision !== editor.original.revision);

  useEffect(() => { if (sheet?.mode === "detail" && board.data && !sheetItem) setSheet(null); }, [sheet, sheetItem, board.data]);
  const editorRepos = reposFor(editor?.fields.poolId);

  const openSection = (key: string) => setClosedSections(current => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; });
  const toggleSection = (key: string) => setClosedSections(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });

  const openCreate = useCallback((status: TaskStatus = wbStore.getState().view === "inbox" ? "inbox" : "todo", options?: { returnTo?: string | null; parentId?: string | null; poolId?: string | null }) => {
    setOperationError(null);
    const currentWb = wbStore.getState();
    const filedPool = options?.poolId !== undefined
      ? options.poolId
      : activeFilter?.poolId ?? currentWb.poolId ?? null;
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
    setSheet({ mode: "editor", returnTo: options?.returnTo ?? null, editor: { original: null, ...draft } });
  }, [wbStore, activeFilter, defaultProjectId, projects, defaultRepoFor]);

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
    setSheet(current => ({
      mode: "editor",
      returnTo: current?.mode === "detail" ? current.key : null,
      editor: { original: null, ...draft },
    }));
  }, [projects, defaultRepoFor]);

  const closeSheet = () => {
    if (sheet?.mode === "editor" && inFlight.current) return;
    setSheet(null);
    setOperationError(null);
  };
  const cancelEditor = () => {
    if (sheet?.mode === "editor" && sheet.returnTo) { setSheet({ mode: "detail", key: sheet.returnTo }); setOperationError(null); return; }
    closeSheet();
  };
  const backFromDetail = () => { closeSheet(); };
  const dismissSheet = () => {
    if (sheet?.mode === "editor") { if (!inFlight.current) cancelEditor(); return; }
    closeSheet();
  };
  const closeLaunch = (open: boolean) => setLaunchOpen(open);
  const chooseAgent = (item: BoardItem) => { setLaunchItem(item); setLaunchOpen(true); };
  const openMenu = () => setMenuOpen(true);

  const switchView = useCallback((next: BoardView) => {
    wbSwitchView(next);
  }, [wbSwitchView]);

  const openDetail = useCallback((item: BoardItem) => {
    const key = itemKey(item);
    setOperationError(null);
    setSheet({ mode: "detail", key });
  }, []);

  const updateDraft = (fields: Partial<Editor["fields"]>) => setSheet(current => current?.mode === "editor" ? { ...current, editor: { ...current.editor, fields: { ...current.editor.fields, ...fields } } } : current);

  const commitEdit = async (projectId: string, id: string, expectedRevision: number, fields: NoteFields, returnTo: string | null) => {
    if (savingEditorRef.current) return;
    savingEditorRef.current = true;
    setSavingEditor(true);
    try {
      const result = await perform(projectId, { type: "update", id, expectedRevision, fields });
      if (!result || !mounted.current) return;
      setOperationError(null);
      wbPatch({ includeTrash: false });
      if (fields.kind === "task") openSection(`status:${fields.status}`);
      setSheet(returnTo ? { mode: "detail", key: returnTo } : null);
      toast.show(t("board.saved"), { variant: "success" });
    } finally {
      savingEditorRef.current = false;
      if (mounted.current) setSavingEditor(false);
    }
  };

  const resetViewFilters = useCallback(() => {
    setActiveSavedFilterId(null);
    wbResetFilters();
    wbPatch({ boardFlatMode: false });
    wbSetSearch("");
  }, [wbResetFilters, wbPatch, wbSetSearch]);

  const shortcutsBlocked = !visible || sheet !== null || confirmDone !== null || designFocus !== null
    || exportOpen || archiveTab !== null || manageOpen || cardMenu !== null || menuOpen
    || launchOpen || bindItem !== null || purgeItem !== null || quickOpen || moving !== null;

  const selectedItems = useMemo(() => selectedItemsOf(activeItems, selectedIds), [activeItems, selectedIds]);
  const toggleSelect = useCallback((id: string) => setSelectedIds(current => {
    const next = new Set(current ?? []);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }), []);

  const controllerActions = useBoardControllerActions({
    hostId, queryClient, queryKey, mounted, inFlight, starting, t, toast, perform, copy, paseo,
    orchestrate, unbindWorkspace, dismissNeedsYouRpc, undoTaskTransitionRpc: undoTaskTransitionRpcCall,
    projects, repos, pools, boards, allItems, rawDesigns, designs, spaceInbox, inboxPoolId,
    poolId: wb.poolId, defaultProjectId, boardView, sheet, sheetItem, setSheet, closeSheet,
    openDetail, openCreate, createSubtask, switchView, openAgent, openWorkspace, openDesign,
    openDesignEntry, setDesignFocus, poolOf, poolLabel, repoIdsFor, defaultRepoFor, needsDoneConfirm,
    commitEdit, dropQuick, launches, selectedItems, setSelectedIds, moving, setMoving, bulkBusy,
    setBulkBusy, confirmDone, setConfirmDone, purgeItem, setPurgeItem, purging, setPurging,
    startingSpace, setStartingSpace, capturingInbox, setCapturingInbox, setOperationError, setPendingKey,
  });

  const save = async (start = false, override?: NoteFields, askAgent = false, workflowId?: string, profileId?: string) => {
    if (sheet?.mode !== "editor") return;
    const { editor: draft, returnTo } = sheet;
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
        setSheet(returnTo ? { mode: "detail", key: returnTo } : null);
        if (start) {
          const created = result.item ?? result.board.items.find(item => item.id === result.itemId);
          if (created && askAgent) chooseAgent(created);
          else if (created) void controllerActions.startNote(created, workflowId, profileId);
        } else toast.show(t("library.saved"), { variant: "success" });
      } finally {
        savingEditorRef.current = false;
        if (mounted.current) setSavingEditor(false);
      }
      return;
    }
    if (draft.original!.kind === "task" && draft.original!.status !== "done" && fields.status === "done" && needsDoneConfirm(draft.original!)) {
      setConfirmDone({ kind: "editor", projectId: draft.projectId, id: draft.original!.id, expectedRevision: draft.original!.revision, fields, returnTo });
      return;
    }
    await commitEdit(draft.projectId, draft.original!.id, draft.original!.revision, fields, returnTo);
  };

  const detailSpace = useMemo(() => {
    if (!sheetItem) return null;
    const active = activeSpacesByItemId.get(sheetItem.id)?.[0];
    if (active) return { workspaceId: active.workspaceId };
    const anyLinked = inboxSpaces.find(entry => entry.linkedTasks.some(task => task.itemId === sheetItem.id));
    return anyLinked ? { workspaceId: anyLinked.workspaceId } : null;
  }, [sheetItem, activeSpacesByItemId, inboxSpaces]);

  const detailOnOpenSpace = useCallback((workspaceId?: string) => {
    if (workspaceId) openWorkspace(workspaceId);
    else switchView("spaces");
  }, [openWorkspace, switchView]);

  const syncState = syncStateOf(board, refreshing);
  const selectionPool = activePoolId ? poolById.get(activePoolId) ?? null : null;

  return {
    hostId, board, taxonomy, mutation, refreshing, syncState, refresh, errorText, copy, setFilters,
    taxonomyData: taxonomy.data, applyTaxonomy, pools, filters, filters$, filterById, activeFilter, setActiveSavedFilterId,
    needsOnly, toggleNeedsOnly, setPoolScope, selectionPool, activePoolId, stats, needsCount: needsIds.size,
    boardLayout, setBoardLayout, boardFlatMode, setBoardFlatMode, treeIncludeInbox, setTreeIncludeInbox,
    compact, width, visible, kind, counts, kindCounts, workCounts, activeItems, activeWorkItems, trashedItems, trashCount, allItems,
    visibleItems, boardVisibleItems, scoped, byStatus, workRollups, parentTitles,
    boardView, mobileBoard, showPool, isSpacesView,
    projects, repos, projectOf, projectName, poolOf, poolById, poolLabel, asProject, repoIdsFor, reposFor, defaultRepoFor, knownTags,
    search, setSearch, needle, settledSearch, clearFilters, resetViewFilters, filterBarOpen, setFilterBarOpen, shortcutsBlocked, confirmDone, setConfirmDone,
    detailSpace, detailOnOpenSpace, openSpaceCockpitEntry,
    designs, designIds, designLibrary, rawDesigns, designFocus, setDesignFocus, openDesignEntry, closeDesignFocus, openDesign, openDesignArtboard, openDesignReport,
    view, designView, switchView,
    promptsQuery, allPrompts, activePrompts, promptCount, openPromptsScreen,
    exportOpen, setExportOpen, archiveTab, setArchiveTab, menuOpen, setMenuOpen, manageOpen, setManageOpen, openMenu,
    closedSections, openSection, toggleSection,
    sheet, setSheet, sheetItem, editor, editorParentLabel, editorRepos, editorChangedElsewhere, latestEditorItem,
    spaceInbox, spaceInboxQuery, startingSpace, capturingInbox, focusInboxCaptureRef,
    openCreate, createSubtask, closeSheet, cancelEditor, backFromDetail, dismissSheet, updateDraft, save,
    launchItem, launchOpen, closeLaunch, chooseAgent,
    bindItem, setBindItem, purgeItem, setPurgeItem, purging,
    operationError, setOperationError, pendingKey, selectedIds, setSelectedIds, selectedItems, toggleSelect,
    moving, setMoving, bulkBusy, cardMenu, setCardMenu,
    launches, openAgent, openWorkspace, quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, quickNote, changeQuick, quickFor,
    openDetail, unavailable, unavailableText,
    ...controllerActions,
  };
}

export type BoardController = ReturnType<typeof useBoardController>;
