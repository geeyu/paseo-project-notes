import { t } from "../shared/text";
import * as paseoClient from "@getpaseo/plugin/client";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
import { INBOX_PROJECT_ID, writeBoardRpc, type BoardItem, type BoardProject, type BoardSnapshot, type NoteFields, type NoteKind, type TaskStatus, type UnavailableBoard, type WriteBoardInput } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";
import { NO_REPO_ID, orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import { promptsReadRpc, type PromptItem, type PromptsFile } from "../shared/prompts";
import { undoTaskTransitionRpc } from "../shared/reconcile";
import { WORKSPACE_META_KEYS, spaceDismissNeedsYouRpc, spaceInboxRpc, type NeedsYouItem, type SpaceInboxEntry, type SpaceInboxSnapshot } from "../shared/space-checklist";
import { computeDemoteParent, computePromoteParent, indexWorkTreeRollups, wouldCreateCycle } from "../shared/tree";
import type { DashboardData } from "./sync";
import { collectTags } from "../shared/organize";
import type { Editor } from "./editor";
import { editorFor } from "./editor";
import { KIND_LABELS, STATUS_LABELS, itemKey, type ArchiveTab, type NoteActions } from "./ui";
import { useForeground } from "./use-foreground";
import { useBoardQuickPrompts } from "./board-quick";
import { runBulkBoardOperations } from "./board-bulk";
import { createBoardActions } from "./board-actions";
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
import { invalidateProjectNotesQueries, queryKeys, useHostWorkspaceStateInvalidation } from "./queries/keys";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";
import { hasOpenWebOverlay, isEditableKeyTarget, listenWebKeydown } from "./web";
import {
  boardViewFlags, boundRepoIds, collectLaunchIds, computeStats, countKinds, countWorkViews, createProjectLookup,
  designIdsOf, errorText, filterBoardHierarchy, filterSearched, filterVisibleItems, groupByStatus,
  indexItems, inferDraftFields, isInboxItem, isWorkItem, normalizeBoardView, poolIdOf, poolLabelOf,
  repoOptionsOf, reposForPool, rootDraft, selectWorkScopedItems, selectedItemsOf, splitItems, syncStateOf, unavailableText,
  type BoardView,
} from "./board-selectors";
import { useWorkbenchState } from "./workbench-state";

export { compareItems, errorText, unavailableText, BOARD_MIN_WIDTH, type BoardView } from "./board-selectors";
export { useBoardDashboard } from "./board-dashboard";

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
  setPromptCount?: (count: number) => void;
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
export type Sheet = { mode: "detail"; key: string } | { mode: "editor"; editor: Editor; returnTo: string | null };
export type DoneConfirmation =
  | { kind: "single"; item: BoardItem }
  | { kind: "bulk"; items: BoardItem[] }
  | { kind: "editor"; projectId: string; id: string; expectedRevision: number; fields: NoteFields; returnTo: string | null };
export interface DesignFocusRequest {
  design?: DesignLibraryEntryView;
  noteId?: string;
  slug?: string | null;
  reportId?: string | null;
  artboardId?: string | null;
}

export const COMPACT_BELOW = 560;
const NO_PROJECTS: BoardProject[] = [];
const NO_BOARDS: BoardSnapshot[] = [];
const NO_UNAVAILABLE: UnavailableBoard[] = [];
const NO_POOLS: Pool[] = [];
const NO_FILTERS: SavedFilter[] = [];
const NO_DESIGNS: DesignLibraryEntryView[] = [];
const NO_PROMPTS: PromptItem[] = [];
const NO_INBOX_SPACES: readonly SpaceInboxEntry[] = [];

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
  patchBoard: (board: BoardSnapshot) => void;
}

export function useBoardController({ host, navigation, openScreen, services, params, defaultProjectId, compact, width, visible, dashboard: board, queryKey, patchBoard }: BoardControllerInput) {
  const hostId = resolveHostId(host);
  const write = useRpc(writeBoardRpc);
  const orchestrate = useRpc(orchestrateRpc);
  const loadSpaceInbox = useRpc(spaceInboxRpc);
  const dismissNeedsYouRpc = useRpc(spaceDismissNeedsYouRpc);
  const undoTaskTransition = useRpc(undoTaskTransitionRpc);
  const readPromptsRpc = useRpc(promptsReadRpc);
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

  // Unified per-hostId WorkbenchStateStore (single source of truth for persistent filters + session search/trash/kind).
  const workbench = useWorkbenchState(hostId);
  const wb = workbench.state;

  const search = wb.search;
  const setSearch = workbench.setSearch;

  // Combined filter view for legacy helpers (`activeFilterList`, `filterVisibleItems`).
  const filters = useMemo<NotesFilters>(() => ({
    kind: wb.kind,
    poolId: wb.poolId,
    workType: wb.workType ?? "all",
    priority: wb.priority ?? "all",
    includeTrash: wb.includeTrash,
  }), [wb.kind, wb.includeTrash, wb.poolId, wb.workType, wb.priority]);

  const wbPatch = workbench.patch;
  const wbResetFilters = workbench.resetFilters;
  const wbSwitchView = workbench.switchView;
  const wbSetSearch = workbench.setSearch;
  const wbStore = workbench.store;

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
    wbSetSearch("");
  }, [wbResetFilters, wbSetSearch]);

  const [designFocus, setDesignFocus] = useState<DesignFocusRequest | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [confirmDone, setConfirmDone] = useState<DoneConfirmation | null>(null);
  const [archiveTab, setArchiveTab] = useState<ArchiveTab | null>(null);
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
  const unbindWorkspace = useRpc(unbindWorkspaceRpc);

  const view: BoardView = wb.view;
  const boardLayout = wb.boardLayout === "kanban";
  const boardFlatMode = wb.boardFlatMode;
  const treeIncludeInbox = wb.treeIncludeInbox;
  const filterBarOpen = wb.filterBarOpen;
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
    const next = typeof value === "function" ? value(workbench.store.getState().filterBarOpen) : value;
    workbench.patch({ filterBarOpen: next });
  }, [workbench]);
  const toggleNeedsOnly = useCallback(() => {
    workbench.patch({ needsOnly: !workbench.store.getState().needsOnly });
  }, [workbench]);
  const setPoolScope = useCallback((poolId: string | null) => {
    setActiveSavedFilterId(null);
    workbench.patch({ poolId });
  }, [workbench]);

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
      workbench.patch({ view: mapped, poolId: rawPool });
    } else if (mapped) {
      workbench.switchView(mapped);
    } else if (rawPool) {
      workbench.patch({ poolId: rawPool });
    }
  }, [params, hostBridge, workbench]);

  // Only an explicit refresh shows 同步中; background polls must not re-render the board.
  const [refreshing, setRefreshing] = useState(false);
  const mutation = useMutation({ mutationFn: (input: WriteBoardInput) => write(input), onSuccess: result => { patchBoard(result.board); } });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // What the agents each note started are doing (cards, detail): the shared directory plus the plugin's launch records.
  const openAgent = useMemo(() => navigation?.openAgent ? (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) : undefined, [navigation, hostId]);
  const openWorkspace = useCallback((workspaceId: string) => {
    openSpaceWorkspace(hostBridge, workspaceId);
  }, [hostBridge]);
  const launches = useLaunchLinks({ directory: services?.directory, hostId, enabled: visible, open: openAgent });

  // Decoupled global PromptStore query (syncs prompt pill badge count without coupling to boards.sqlite).
  const promptsKey = useMemo(() => queryKeys.prompts(hostId), [hostId]);
  const promptsQuery = useQuery<PromptsFile | null>({
    queryKey: promptsKey,
    enabled: visible,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      try {
        return await readPromptsRpc({ includeDeleted: true });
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
  const taxonomy = useQuery({ queryKey: taxKey, retry: false, staleTime: Infinity, refetchOnWindowFocus: false, queryFn: () => loadTaxonomy({}) });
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
    try {
      const result = await mutation.mutateAsync({ projectId, requestId: lastRequest.current.id, operation });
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

  // 一键发送: the list the pills show, its manager, and keeping it in line with prompts.
  const { quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, changeQuick, dropQuick, quickFor, quickNote } = useBoardQuickPrompts({
    services, boards, params, hasData: Boolean(board.data), mounted, setFilters, setOperationError, t, toast,
  });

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
  const asProject = useCallback((item: BoardItem): BoardProject => ({ id: poolOf(item), name: poolLabel(item), path: "" }), [poolOf, poolLabel]);
  const allItems = useMemo(() => boards.flatMap(snapshot => snapshot.items), [boards]);
  const knownTags = useMemo(() => collectTags(allItems).map(entry => entry.tag), [allItems]);
  const { activeItems, trashedItems, counts } = useMemo(() => splitItems(allItems), [allItems]);

  // Clear deleted pool/saved-filter references safely once taxonomy loads.
  useEffect(() => {
    if (!taxonomy.data) return;
    if (wb.poolId !== null && !pools.some(pool => pool.id === wb.poolId)) workbench.patch({ poolId: null });
    if (activeSavedFilterId && !filters$.some(filter => filter.id === activeSavedFilterId)) setActiveSavedFilterId(null);
  }, [taxonomy.data, pools, filters$, wb.poolId, activeSavedFilterId, workbench]);

  const stats = useMemo(() => computeStats(activeItems, poolOf), [activeItems, poolOf]);
  const workCounts = useMemo(() => countWorkViews(activeItems), [activeItems]);
  const kindCounts = useMemo(() => countKinds(activeItems), [activeItems]);

  // Sync decoupled PromptStore active count to the composer pill (falls back to legacy board prompt count when store RPC absent).
  const promptCount = promptsQuery.data ? activePrompts.length : kindCounts.prompt;
  useEffect(() => {
    if (!promptsQuery.data && !board.data) return;
    services?.setPromptCount?.(promptCount);
  }, [promptsQuery.data, board.data, promptCount, services]);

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
    workbench.patch({ view: isInboxItem(item) ? "inbox" : "board", poolId: explicitPool ?? effectiveItemPoolId(item), kind: "all", includeTrash: false });
    setSheet({ mode: "detail", key: itemKey(item) });
  }, [params, allItems, poolOf, workbench]);

  const [needsTick, setNeedsTick] = useState(0);
  const foreground = useForeground();
  useEffect(() => foreground && launches?.directory ? launches.directory.subscribe(() => setNeedsTick(value => value + 1)) : undefined, [foreground, launches?.directory]);
  const launchPhaseOf = useCallback((item: BoardItem) => {
    if (!launches?.directory) return null;
    return primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)))?.phase ?? null;
  }, [launches]);
  const needsIds = useMemo(() => {
    if (!launches?.directory?.ready()) return new Set<string>();
    return collectLaunchIds(activeItems, launchPhaseOf, new Set(["needs", "check", "failed"]));
  }, [activeItems, launches, launchPhaseOf, needsTick]);

  const [settledSearch, setSettledSearch] = useState("");
  useEffect(() => { const timer = setTimeout(() => setSettledSearch(search), 160); return () => clearTimeout(timer); }, [search]);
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
    needsIds,
    poolOf,
  }), [activeItems, trashedItems, wb.includeTrash, workViewKind, treeIncludeInbox, wb.poolId, needsOnly, activeFilter, needsIds, poolOf]);

  const sheetItem = sheet?.mode === "detail" ? allItems.find(item => itemKey(item) === sheet.key) ?? null : null;
  const designIds = useMemo(() => {
    const paramItem = typeof params?.design === "string" && params.design && typeof params?.itemId === "string" ? params.itemId : null;
    return designIdsOf(scoped, DESIGN_BATCH, sheetItem, paramItem);
  }, [scoped, sheetItem, params]);
  const designs = useDesignStatus(hostId, designIds);

  const loadLibrary = useRpc(designLibraryListRpc);
  const designLibrary = useQuery({
    queryKey: queryKeys.designLibrary(hostId, "board"),
    enabled: visible,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadLibrary({ filter: "designs" }),
  });
  const rawDesigns = designLibrary.data?.designs ?? NO_DESIGNS;

  const { boardView, mobileBoard, showPool, activePoolId, isSpacesView } = boardViewFlags({
    view, kind, includeTrash: wb.includeTrash, compact, boardLayout, width, poolId: wb.poolId, activeFilter,
  });

  // Zero-polling Space Inbox query (invalidated reactively by `useHostWorkspaceStateInvalidation`).
  // In the full-screen Spaces view, read the host-wide inbox snapshot (same query key as Cockpit & Sidebar)
  // so every pool chip shows accurate counts and switching pools filters instantaneously.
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
        return await loadSpaceInbox({ poolId: inboxPoolId });
      } catch {
        return null;
      }
    },
  });
  const spaceInbox = spaceInboxQuery.data ?? null;
  const inboxSpaces = spaceInbox?.spaces ?? NO_INBOX_SPACES;

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  useHostWorkspaceStateInvalidation({
    queryClient,
    hostId,
    workspaceId: "*",
    onEvent: event => {
      if (!visibleRef.current) return;
      if (event.reason === "design" || event.reason === "reconciled") {
        void queryClient.invalidateQueries({ queryKey: ["project-notes", "designs", hostId] });
      }
    },
  });

  const indexed = useMemo(() => indexItems(scoped, { inboxSpaces, poolLabel }), [scoped, inboxSpaces, poolLabel]);
  const searched = useMemo(() => filterSearched(indexed, needle), [indexed, needle]);
  const visibleItems = useMemo(() => {
    const effectiveFilters = view === "inbox" ? { ...filters, workType: "all" as const } : filters;
    return filterVisibleItems(searched, effectiveFilters, poolOf);
  }, [searched, filters, poolOf, view]);

  // Notion-style Rollups & Parent Breadcrumbs computed over all active WorkNodes so progress stays accurate under any filter.
  const activeWorkItems = useMemo(() => activeItems.filter(isWorkItem), [activeItems]);
  const workRollups = useMemo(() => indexWorkTreeRollups(activeWorkItems), [activeWorkItems]);
  // Indexed by item UUID so `parentTitles.get(item.parentId)` resolves direct parent titles at any depth.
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

  const designParam = typeof params?.design === "string" && params.design ? params.design : null;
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
    workbench.switchView("designs");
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
  }, [params?.view, designParam, designItem, paramSlug, paramReport, paramArtboard, parsedDesignRef, rawDesigns, designLibrary.isPending, workbench]);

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

  const openCreate = useCallback((status: TaskStatus = workbench.store.getState().view === "inbox" ? "inbox" : "todo", options?: { returnTo?: string | null; parentId?: string | null; poolId?: string | null }) => {
    setOperationError(null);
    const currentWb = workbench.store.getState();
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
  }, [workbench, activeFilter, defaultProjectId, projects, defaultRepoFor]);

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

  const unbindWorkspaceFrom = async (launchId: string) => {
    try {
      await unbindWorkspace({ launchId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        sheetItem ? queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId, "item", sheetItem.id] }) : Promise.resolve(),
      ]);
    } catch (error) { if (mounted.current) setOperationError(errorText(error)); }
  };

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
          const created = result.board.items.find(item => item.id === result.itemId);
          if (created && askAgent) chooseAgent(created);
          else if (created) void startNote(created, workflowId, profileId);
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

  const resetViewFilters = useCallback(() => {
    setActiveSavedFilterId(null);
    wbResetFilters();
    wbSetSearch("");
  }, [wbResetFilters, wbSetSearch]);

  const openCreateRef = useRef(openCreate);
  openCreateRef.current = openCreate;
  const viewRef = useRef(view);
  viewRef.current = view;
  const shortcutsBlocked = !visible || sheet !== null || confirmDone !== null || designFocus !== null || designView
    || exportOpen || archiveTab !== null || manageOpen || cardMenu !== null || menuOpen
    || launchOpen || bindItem !== null || purgeItem !== null || quickOpen || moving !== null;

  // Web keyboard shortcuts via client/web.ts (zero DOM references in board-controller.ts).
  useEffect(() => {
    if (Platform?.OS !== "web" || shortcutsBlocked || typeof listenWebKeydown !== "function") return;
    return listenWebKeydown(event => {
      if (event.defaultPrevented) return;
      if (typeof isEditableKeyTarget === "function" && isEditableKeyTarget(event.target)) return;
      if (typeof hasOpenWebOverlay === "function" && hasOpenWebOverlay()) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (event.key === "n") {
        event.preventDefault();
        if (viewRef.current === "inbox" && focusInboxCaptureRef.current) {
          focusInboxCaptureRef.current();
          return;
        }
        openCreateRef.current();
      } else if (event.key === "f") {
        event.preventDefault();
        setFilterBarOpen(value => !value);
      } else if (event.key === "Escape") {
        resetViewFilters();
      }
    }, { platform: Platform?.OS });
  }, [shortcutsBlocked, resetViewFilters, setFilterBarOpen]);

  const selectedItems = useMemo(() => selectedItemsOf(activeItems, selectedIds), [activeItems, selectedIds]);
  const toggleSelect = useCallback((id: string) => setSelectedIds(current => {
    const next = new Set(current ?? []);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }), []);

  const bulkChange = async (fields: (item: BoardItem) => Partial<NoteFields>, targets: BoardItem[] = selectedItems) => {
    if (bulkBusy || !targets.length) return;
    const done = await runBulkBoardOperations({ items: targets, perform, setBusy: setBulkBusy, operationOf: item => ({ type: "update", id: item.id, expectedRevision: item.revision, fields: fields(item) }) });
    if (done) { setSelectedIds(null); toast.show(t("library.updated", { count: done }), { variant: "success" }); }
  };

  const requestBulkDone = () => {
    if (bulkBusy) return;
    const pending = selectedItems.filter(item => isWorkItem(item) && item.status !== "done");
    if (!pending.length) return;
    if (pending.some(needsDoneConfirm)) {
      setConfirmDone({ kind: "bulk", items: pending });
      return;
    }
    void bulkChange(item => (item.kind === "idea" ? { kind: "task", status: "done", workType: item.workType ?? "requirement" } : { status: "done" }), pending);
  };

  const bulkDelete = async () => {
    if (bulkBusy || !selectedItems.length) return;
    const done = await runBulkBoardOperations({ items: selectedItems, perform, setBusy: setBulkBusy, operationOf: item => ({ type: "delete", id: item.id, expectedRevision: item.revision }) });
    if (done) { setSelectedIds(null); toast.show(t("board.trashed"), { variant: "success" }); }
  };

  const moveSelected = async (poolId: string | null) => {
    const items = moving;
    setMoving(null);
    if (!items?.length || bulkBusy) return;
    const repoId = poolId ? defaultRepoFor(poolId) : null;
    const done = await runBulkBoardOperations({
      items, perform, setBusy: setBulkBusy,
      operationOf: item => ({ type: "update", id: item.id, expectedRevision: item.revision, fields: { poolId, ...(repoId ? { repoId } : {}) } }),
    });
    if (done) { setSelectedIds(null); toast.show(t("library.moved", { count: done }), { variant: "success" }); }
  };

  const openMenu = () => setMenuOpen(true);

  const switchView = useCallback((next: BoardView) => {
    wbSwitchView(next);
  }, [wbSwitchView]);

  const openDetail = useCallback((item: BoardItem) => {
    const key = itemKey(item);
    setOperationError(null);
    setSheet({ mode: "detail", key });
  }, []);

  // ── Hierarchy mutations (reparent / promote / demote) ────────────────────────────────────────
  const reparentItem = async (item: BoardItem, nextParentId: string | null): Promise<boolean> => {
    if (inFlight.current) return false;
    if ((item.parentId ?? null) === nextParentId) return false;
    if (wouldCreateCycle(allItems, item.id, nextParentId)) {
      toast.show(t("treeView.cycleError"), { variant: "error" });
      return false;
    }
    const at = new Date().toISOString();
    queryClient.setQueryData<DashboardData>(queryKey, current => current && {
      ...current,
      boards: current.boards.map(entry => entry.projectId !== item.projectId ? entry : {
        ...entry,
        items: entry.items.map(value => value.id !== item.id ? value : { ...value, parentId: nextParentId, updatedAt: at }),
      }),
    });
    const result = await perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields: { parentId: nextParentId } },
      itemKey(item),
    );
    if (!result) {
      void queryClient.invalidateQueries({ queryKey });
      return false;
    }
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDashboard: false });
    if (mounted.current) {
      toast.show(t(nextParentId ? "reparent.movedToast" : "reparent.movedToTopToast"), { variant: "success" });
    }
    return true;
  };

  const promoteItem = async (item: BoardItem) => {
    const nextParentId = computePromoteParent(allItems, item.id);
    if (nextParentId === undefined) return;
    const ok = await reparentItem(item, nextParentId);
    if (ok && mounted.current) toast.show(t("treeView.promotedToast"), { variant: "success" });
  };

  const demoteItem = async (item: BoardItem, orderedSiblingIds?: readonly string[]) => {
    const targetParentId = computeDemoteParent(allItems, item.id, { orderedSiblingIds });
    if (!targetParentId) return;
    const ok = await reparentItem(item, targetParentId);
    if (ok && mounted.current) toast.show(t("treeView.demotedToast"), { variant: "success" });
  };

  // ── Inbox fast capture & triage (move to todo, attach under parent, change project) ──────────
  const quickCaptureInbox = async (rawTitle: string): Promise<boolean> => {
    const title = rawTitle.trim();
    if (!title || capturingInbox) return false;
    const filedPool = wb.poolId ?? null;
    const targetProjectId = defaultProjectId && projects.some(project => project.id === defaultProjectId)
      ? defaultProjectId
      : filedPool && projects.some(project => project.id === filedPool)
        ? filedPool
        : INBOX_PROJECT_ID;
    const poolId = filedPool && filedPool !== INBOX_PROJECT_ID ? filedPool : null;
    setCapturingInbox(true);
    try {
      const result = await perform(targetProjectId, {
        type: "create",
        fields: {
          kind: "task",
          status: "inbox",
          title: title.slice(0, 160),
          body: "",
          priority: "normal",
          pinned: false,
          poolId,
          repoId: defaultRepoFor(poolId),
          workType: "requirement",
          parentId: null,
        },
      });
      if (!result || !mounted.current) return false;
      toast.show(t("inboxView.capturedToast"), { variant: "success" });
      return true;
    } finally {
      if (mounted.current) setCapturingInbox(false);
    }
  };

  const moveInboxToTodo = async (item: BoardItem): Promise<boolean> => {
    if (inFlight.current) return false;
    const patch: Partial<NoteFields> = item.kind === "idea"
      ? { kind: "task", status: "todo", workType: item.workType ?? "requirement" }
      : { status: "todo" };
    const result = await perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields: patch }, itemKey(item));
    if (!result || !mounted.current) return false;
    toast.show(t("inboxView.movedToTodoToast"), { variant: "success" });
    return true;
  };

  /** Attaches an Inbox item under a parent WorkNode and transitions it from `inbox -> todo` atomically. */
  const attachInboxToParent = async (item: BoardItem, nextParentId: string | null): Promise<boolean> => {
    if (nextParentId === null) return reparentItem(item, null);
    if (inFlight.current) return false;
    if (wouldCreateCycle(allItems, item.id, nextParentId)) {
      toast.show(t("treeView.cycleError"), { variant: "error" });
      return false;
    }
    const parent = allItems.find(entry => entry.id === nextParentId) ?? null;
    const itemPool = poolOf(item);
    const parentPool = parent ? poolOf(parent) : null;
    const inheritPool = itemPool === INBOX_PROJECT_ID && parentPool && parentPool !== INBOX_PROJECT_ID;
    const patch: Partial<NoteFields> = {
      parentId: nextParentId,
      status: "todo",
      ...(item.kind === "idea" ? { kind: "task", workType: item.workType ?? "requirement" } : {}),
      ...(inheritPool ? { poolId: parentPool, repoId: parent?.repoId ?? defaultRepoFor(parentPool) } : {}),
    };
    const result = await perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields: patch }, itemKey(item));
    if (!result || !mounted.current) return false;
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDashboard: false });
    toast.show(t("inboxView.attachedToParentToast"), { variant: "success" });
    return true;
  };

  const changeItemPool = async (item: BoardItem, poolId: string | null): Promise<boolean> => {
    if (inFlight.current) return false;
    const repoId = poolId ? defaultRepoFor(poolId) : null;
    const result = await perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields: { poolId, ...(repoId ? { repoId } : {}) } },
      itemKey(item),
    );
    if (!result || !mounted.current) return false;
    toast.show(t("library.moved", { count: 1 }), { variant: "success" });
    return true;
  };

  const undoAutoTransition = async (item: BoardItem) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setOperationError(null);
    setPendingKey(itemKey(item));
    try {
      await undoTaskTransition({ projectId: item.projectId, itemId: item.id });
      await Promise.all([
        board.refetch(),
        invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id }),
      ]);
      if (mounted.current) toast.show(t("cockpit.undoAutoSuccess"), { variant: "success" });
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
    } finally {
      inFlight.current = false;
      if (mounted.current) setPendingKey(null);
    }
  };

  const dismissNeedsYouRefs = async (designRefs: string[]) => {
    if (!designRefs.length) return;
    const refSet = new Set(designRefs);
    queryClient.setQueriesData<SpaceInboxSnapshot | null>({ queryKey: ["project-notes", "space-inbox", hostId] }, current => {
      if (!current) return current;
      const nextNeeds = current.needsYou.filter(item => !(item.designKey && item.designSlug && refSet.has(`${item.designKey}/${item.designSlug}`)));
      return { ...current, needsYou: nextNeeds, totals: { ...current.totals, needsYouCount: nextNeeds.length } };
    });
    try {
      await dismissNeedsYouRpc({ designRefs });
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] });
      if (mounted.current) toast.show(t("cockpit.needsYouDismissed"), { variant: "success" });
    } catch (error) {
      await queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] });
      if (mounted.current) setOperationError(errorText(error));
    }
  };

  const dismissNeedsYou = (entry: NeedsYouItem) => {
    if (!entry.designKey || !entry.designSlug) return;
    void dismissNeedsYouRefs([`${entry.designKey}/${entry.designSlug}`]);
  };

  const dismissAllNeedsYou = () => {
    const refs = [...new Set(
      (spaceInbox?.needsYou ?? [])
        .filter(entry => Boolean(entry.designKey && entry.designSlug))
        .map(entry => `${entry.designKey}/${entry.designSlug}`),
    )];
    if (refs.length) void dismissNeedsYouRefs(refs);
  };

  const openNeedsYou = (entry: NeedsYouItem) => {
    if ((entry.kind === "design_review" || entry.kind === "decision" || entry.kind === "dev_sync") && (entry.designKey || entry.designSlug)) {
      const matched = rawDesigns.find(design => (entry.designKey ? design.key === entry.designKey : true) && (!entry.designSlug || design.slug === entry.designSlug));
      if (matched) { openDesignEntry(matched); return; }
      if (entry.itemId && designs[entry.itemId]) { openDesign(entry.itemId, null, entry.designSlug ?? null); return; }
      setDesignFocus({ ...(entry.itemId ? { noteId: entry.itemId } : {}), slug: entry.designSlug ?? null });
      return;
    }
    if (entry.agentId && openAgent) { openAgent(entry.agentId); return; }
    if (entry.workspaceId) { openWorkspace(entry.workspaceId); return; }
    if (entry.itemId) {
      const matched = allItems.find(item => item.id === entry.itemId && item.deletedAt === null);
      if (matched) { openDetail(matched); return; }
    }
    switchView("spaces");
  };

  const openInboxSpace = (entry: SpaceInboxEntry) => {
    if (entry.agentId && openAgent) { openAgent(entry.agentId); return; }
    openWorkspace(entry.workspaceId);
  };

  const instantStartSpace = async () => {
    if (startingSpace) return;
    const boundRepoId = inboxPoolId ? repoIdsFor(inboxPoolId)[0] ?? null : null;
    const boundRepo = boundRepoId ? projects.find(project => project.id === boundRepoId) ?? null : null;
    const workspacesApi = (paseo as { workspaces?: { create?: (input: Record<string, unknown>) => Promise<unknown> } } | null)?.workspaces;
    if (typeof workspacesApi?.create === "function") {
      try {
        setStartingSpace(true);
        const metadata = inboxPoolId ? { [WORKSPACE_META_KEYS.POOL_ID]: inboxPoolId } : undefined;
        let created: unknown = null;
        if (boundRepo?.path) {
          created = await workspacesApi.create({
            source: { kind: "directory", projectId: boundRepo.id, path: boundRepo.path },
            ...(metadata ? { metadata } : {}),
          });
        } else {
          // Projectless start: 0-repo pool, global view without a repo scope, or host with 0 repos.
          try {
            created = await workspacesApi.create({
              source: { kind: "managed_directory" },
              ...(metadata ? { metadata } : {}),
            });
          } catch {
            const fallbackRepo = repos[0] ? projects.find(project => project.id === repos[0]!.id) ?? null : null;
            if (fallbackRepo?.path) {
              created = await workspacesApi.create({
                source: { kind: "directory", projectId: fallbackRepo.id, path: fallbackRepo.path },
                ...(metadata ? { metadata } : {}),
              });
            }
          }
        }
        const workspaceId = (created as { id?: string; ref?: { workspaceId?: string } } | null)?.id
          ?? (created as { ref?: { workspaceId?: string } } | null)?.ref?.workspaceId;
        if (workspaceId) {
          openWorkspace(workspaceId);
          void invalidateProjectNotesQueries(queryClient, hostId);
          return;
        }
      } catch {
        // Fall through to opening a quick doing-task draft when native workspace creation is unavailable.
      } finally {
        if (mounted.current) setStartingSpace(false);
      }
    }
    openCreate("doing");
  };

  const { restoreVersion, repairHistory, confirmPurge, actionPurge, actionEmptyTrash, startNote } = createBoardActions({
    perform, mounted, inFlight, toast, t, itemKey,
    closeDetailIfKey: key => setSheet(current => current?.mode === "detail" && current.key === key ? null : current),
    closeSheet, dropQuick, boards, purgeItem, setPurgeItem, purging, setPurging, starting, launches, orchestrate,
    queryClient, hostId, openAgent, setOperationError, setPendingKey,
  });

  const startInboxItem = async (item: BoardItem) => {
    if (inFlight.current) return;
    const patch: Partial<NoteFields> = item.kind === "idea"
      ? { kind: "task", status: "doing", workType: item.workType ?? "requirement" }
      : { status: "doing" };
    const result = await perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields: patch }, itemKey(item));
    if (!result || !mounted.current) return;
    const updated = result.board.items.find(entry => entry.id === item.id) ?? { ...item, ...patch };
    void startNote(updated);
  };

  const commitStatus = (item: BoardItem, next: TaskStatus) => {
    if (inFlight.current) return;
    const at = new Date().toISOString();
    queryClient.setQueryData<DashboardData>(queryKey, current => current && {
      ...current,
      boards: current.boards.map(entry => entry.projectId !== item.projectId ? entry : {
        ...entry,
        items: entry.items.map(value => value.id !== item.id ? value : { ...value, status: next, updatedAt: at, completedAt: next === "done" ? at : null }),
      }),
    });
    const fields: Partial<NoteFields> = item.kind === "idea" && next !== "inbox"
      ? { kind: "task", status: next, workType: item.workType ?? "requirement" }
      : { status: next };
    void perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields }, itemKey(item)).then(result => {
      if (!result) { void queryClient.invalidateQueries({ queryKey }); return; }
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDashboard: false });
      if (!mounted.current) return;
      if (next === "done") { toast.show(t("lifecycle.archivedToast"), { variant: "success" }); return; }
      if (item.status === "done") { toast.show(t("lifecycle.restoredToast"), { variant: "success" }); return; }
      if (!boardView && sheet === null) toast.show(t("board.movedStatus", { status: STATUS_LABELS[next] }), { variant: "success" });
    });
  };

  const submitConfirmDone = async () => {
    const pending = confirmDone;
    if (!pending) return;
    setConfirmDone(null);
    if (pending.kind === "single") { commitStatus(pending.item, "done"); return; }
    if (pending.kind === "bulk") {
      await bulkChange(item => (item.kind === "idea" ? { kind: "task", status: "done", workType: item.workType ?? "requirement" } : { status: "done" }), pending.items);
      return;
    }
    await commitEdit(pending.projectId, pending.id, pending.expectedRevision, pending.fields, pending.returnTo);
  };

  // Stable row callbacks that always run the latest handlers, so memoized rows skip unrelated re-renders.
  const latest = useRef<NoteActions>(null as unknown as NoteActions);
  latest.current = {
    open: item => openDetail(item),
    start: item => { setOperationError(null); void startNote(item); },
    edit: item => { setOperationError(null); setSheet({ mode: "editor", editor: editorFor(item), returnTo: sheet?.mode === "detail" ? itemKey(item) : null }); },
    copy: item => void copy(item.body || item.title),
    remove: item => void perform(item.projectId, { type: "delete", id: item.id, expectedRevision: item.revision }, itemKey(item)).then(result => {
      if (!result || !mounted.current) return;
      setSheet(current => current?.mode === "detail" && current.key === itemKey(item) ? null : current);
      toast.show(t("board.trashed"), { variant: "success" });
    }),
    restore: item => void perform(item.projectId, { type: "restore", id: item.id, expectedRevision: item.revision }, itemKey(item)).then(result => {
      if (!result || !mounted.current) return;
      setSheet(current => current?.mode === "detail" && current.key === itemKey(item) ? null : current);
      toast.show(t("board.restoredKind", { kind: KIND_LABELS[item.kind] }), { variant: "success" });
    }),
    status: (item, next) => {
      if (inFlight.current || item.status === next) return;
      if (isWorkItem(item) && next === "done" && needsDoneConfirm(item)) {
        setConfirmDone({ kind: "single", item });
        return;
      }
      commitStatus(item, next);
    },
    update: (item, fields) => void perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields }, itemKey(item)),
    undoAutoTransition: item => void undoAutoTransition(item),
    createSubtask: parent => createSubtask(parent),
    reparent: (item, nextParentId) => void reparentItem(item, nextParentId),
    promote: item => void promoteItem(item),
    demote: (item, orderedSiblingIds) => void demoteItem(item, orderedSiblingIds),
    moveToTodo: item => void moveInboxToTodo(item),
  };
  const actions = useMemo<NoteActions>(() => ({
    open: item => latest.current.open(item),
    start: item => latest.current.start(item),
    edit: item => latest.current.edit(item),
    copy: item => latest.current.copy(item),
    remove: item => latest.current.remove(item),
    restore: item => latest.current.restore(item),
    status: (item, next) => latest.current.status(item, next),
    update: (item, fields) => latest.current.update(item, fields),
    undoAutoTransition: item => latest.current.undoAutoTransition?.(item),
    createSubtask: parent => latest.current.createSubtask?.(parent),
    reparent: (item, nextParentId) => latest.current.reparent?.(item, nextParentId),
    promote: item => latest.current.promote?.(item),
    demote: (item, orderedSiblingIds) => latest.current.demote?.(item, orderedSiblingIds),
    moveToTodo: item => latest.current.moveToTodo?.(item),
  }), []);

  const stablePromote = useCallback((item: BoardItem) => { actions.promote?.(item); }, [actions]);
  const stableDemote = useCallback((item: BoardItem, sibs?: readonly string[]) => { actions.demote?.(item, sibs); }, [actions]);
  const stableReparent = useCallback((item: BoardItem, nextParentId: string | null) => { actions.reparent?.(item, nextParentId); }, [actions]);

  const filing = (item: BoardItem) => ({
    poolName: poolLabel(item), pools,
    onFiling: (poolId: string | null) => {
      const repoId = poolId ? defaultRepoFor(poolId) : null;
      actions.update(item, { poolId, ...(repoId ? { repoId } : {}) });
    },
  });

  const updateItem = async (item: BoardItem, fields: Partial<NoteFields>): Promise<boolean> =>
    Boolean(await perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields }, itemKey(item)));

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
    compact, width, visible, kind, counts, kindCounts, workCounts, activeItems, activeWorkItems, trashedItems, allItems,
    visibleItems, boardVisibleItems, scoped, byStatus, workRollups, parentTitles,
    boardView, mobileBoard, showPool, isSpacesView,
    projects, repos, projectOf, projectName, poolOf, poolById, poolLabel, asProject, repoIdsFor, reposFor, defaultRepoFor, knownTags,
    search, setSearch, needle, settledSearch, clearFilters, resetViewFilters, filterBarOpen, setFilterBarOpen, confirmDone, setConfirmDone, submitConfirmDone,
    detailSpace, detailOnOpenSpace, openSpaceCockpitEntry,
    designs, designIds, designLibrary, rawDesigns, designFocus, setDesignFocus, openDesignEntry, closeDesignFocus, openDesign, openDesignArtboard, openDesignReport,
    view, designView, switchView,
    promptsQuery, allPrompts, activePrompts, promptCount, openPromptsScreen,
    exportOpen, setExportOpen, archiveTab, setArchiveTab, menuOpen, setMenuOpen, manageOpen, setManageOpen, openMenu,
    closedSections, openSection, toggleSection,
    sheet, setSheet, sheetItem, editor, editorParentLabel, editorRepos, editorChangedElsewhere, latestEditorItem,
    spaceInbox, spaceInboxQuery, undoAutoTransition, openNeedsYou, dismissNeedsYou, dismissAllNeedsYou, openInboxSpace, startingSpace, instantStartSpace,
    capturingInbox, quickCaptureInbox, moveInboxToTodo, startInboxItem, attachInboxToParent, changeItemPool, focusInboxCaptureRef,
    reparentItem, promoteItem, demoteItem, createSubtask, stablePromote, stableDemote, stableReparent,
    openCreate, closeSheet, cancelEditor, backFromDetail, dismissSheet, updateDraft, save,
    launchItem, launchOpen, closeLaunch, chooseAgent,
    bindItem, setBindItem, purgeItem, setPurgeItem, purging, confirmPurge, actionPurge, actionEmptyTrash,
    operationError, setOperationError, pendingKey, selectedIds, setSelectedIds, selectedItems, toggleSelect,
    moving, setMoving, bulkBusy, bulkChange, requestBulkDone, bulkDelete, moveSelected, cardMenu, setCardMenu,
    launches, openAgent, openWorkspace, quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, quickNote, changeQuick, quickFor,
    restoreVersion, repairHistory, unbindWorkspaceFrom, openDetail, startNote, actions, updateItem, filing,
    unavailable, unavailableText,
  };
}
