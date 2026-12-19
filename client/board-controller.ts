import { t } from "../shared/text";
import { currentLanguage, joinList } from "../shared/i18n";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
import { BOARD_FILE_LIMIT_BYTES, INBOX_PROJECT_ID, OVERVIEW_LIMIT_BYTES, readDashboardRpc, writeBoardRpc, type BoardItem, type BoardProject, type BoardSnapshot, type NoteFields, type NoteKind, type TaskStatus, type UnavailableBoard, type WriteBoardInput } from "../shared/board";
import { orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import { designLibraryCreateRpc } from "../shared/report-rpc";
import { inferFields } from "../shared/infer";
import { mergeDashboard, patchDashboard, pollInterval, type DashboardData } from "./sync";
import { collectTags } from "../shared/organize";
import type { Editor } from "./editor";
import { editorFor, newFields } from "./editor";
import { KIND_LABELS, STATUS_LABELS, workTypeOf, itemKey, type ArchiveTab, type NoteActions } from "./ui";
import { useForeground } from "./visibility";
import { searchText } from "./search";
import type { AgentDirectory } from "./agent-directory";
import { launchEntries, primaryLaunch } from "./launch-status";
import type { QuickStore } from "./quick-store";
import { useLaunchLinks } from "./launch-ui";
import { DESIGN_BATCH, useDesignStatus } from "./design";
import { isTemplate, quickChanges, quickCorrections, useQuickList, useQuickSave } from "./quick-ui";
import { quickRef, type QuickEntry } from "../shared/quick";
import type { QuickToggle } from "./detail";
import { readTaxonomyRpc, writeTaxonomyRpc, type Pool, type SavedFilter, type TaxonomyOperation } from "../shared/taxonomy";
import { hasActiveFilters, matchesFilters, spaceKeyOfItem, useNotesFilters } from "./store";
import type { ScopeSelection } from "./taxonomy";
import { spaceKeyForNote, spaceOfNote, useSpaceConfig, useSpacePanelQuery, type SpacePanelTarget } from "./space-panel";
import { readPref, writePref } from "./prefs";

/** Live copies the resident plugin keeps for the board: the agent directory and the quick prompt list. */
export interface NotesServices {
  directory: AgentDirectory;
  quick: QuickStore;
  /** Opens the host's project settings screen (the top bar's ⚙); wired by index.client.tsx. */
  openSettings?: () => void;
  /** Opens a Space workspace in Paseo; falls back to `navigation.openWorkspace`. */
  openWorkspace?: (workspaceId: string) => void;
}

export type HostProps = PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] };
export type Sheet = { mode: "detail"; key: string } | { mode: "editor"; editor: Editor; returnTo: string | null };

export const COMPACT_BELOW = 560;
/** Three status columns need this much width; below it the list stays the readable fallback. */
export const BOARD_MIN_WIDTH = 620;
const NO_PROJECTS: BoardProject[] = [];
const NO_BOARDS: BoardSnapshot[] = [];
const NO_UNAVAILABLE: UnavailableBoard[] = [];
const NO_POOLS: Pool[] = [];
const NO_FILTERS: SavedFilter[] = [];
const STATUS_RANK: Record<TaskStatus, number> = { doing: 0, todo: 1, done: 2 };
let localRequestSequence = 0;
function requestId() { return `notes-${Date.now().toString(36)}-${(++localRequestSequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }
export function errorText(error: unknown) { return error instanceof Error ? error.message : t("board.operationFailed"); }

/** Completed tasks sink by completion time; everything else keeps pins, priority and freshness first. */
export function compareItems(a: BoardItem, b: BoardItem) {
  // Status is the primary key, so the comparator stays transitive across a mixed list (columns are grouped from it).
  if (a.kind === "task" && b.kind === "task") {
    const byStatus = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (byStatus) return byStatus;
    if (a.status === "done")
      return (b.completedAt ?? b.updatedAt).localeCompare(a.completedAt ?? a.updatedAt) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
  }
  return Number(b.pinned) - Number(a.pinned) || Number(b.priority === "high") - Number(a.priority === "high") || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

const megabytes = (bytes: number) => t("board.megabytes", { count: Math.round(bytes / (1024 * 1024)) });
/** Why boards were left out of the overview (they exceed the size limits); the other projects still show. */
function unavailableReason(boards: readonly UnavailableBoard[]) {
  if (boards.every(board => board.reason === "file")) return t("board.fileTooLarge", { size: megabytes(BOARD_FILE_LIMIT_BYTES) });
  if (boards.every(board => board.reason === "total")) return t("board.totalTooLarge", { size: megabytes(OVERVIEW_LIMIT_BYTES) });
  return t("board.dataTooLarge");
}
export function unavailableText(boards: readonly UnavailableBoard[], projectName: (projectId: string) => string) {
  const named = boards.flatMap(board => board.projectId ? [t("board.quotedProject", { name: projectName(board.projectId) })] : []), unnamed = boards.length - named.length;
  const names = joinList([...named.slice(0, 3), ...(unnamed ? [t("board.removedProjects", { count: unnamed })] : [])]);
  const who = named.length > 3 ? t("board.projectOverflow", { names, count: boards.length }) : names;
  return t("board.unavailableProjects", { projects: who, reason: unavailableReason(boards) });
}

type ViewState = { selection: ScopeSelection; boardLayout: boolean };
/** The last place this host was left in: reopening the plugin returns there instead of to 全部任务. */
function readViewState(hostId: string): Partial<ViewState> | null {
  try {
    const raw = readPref(`project-notes.view.${hostId}`).value;
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ViewState>;
    const okSelection = value.selection && typeof value.selection === "object" && ["all", "needs", "doing", "bugs", "pool", "filter"].includes(value.selection.kind);
    return { ...(okSelection ? { selection: value.selection } : {}), ...(typeof value.boardLayout === "boolean" ? { boardLayout: value.boardLayout } : {}) };
  } catch { return null; }
}

/** The shared dashboard query with incremental delta sync and visibility-aware polling. */
export function useBoardDashboard(hostId: string, visible: boolean) {
  const loadDashboard = useRpc(readDashboardRpc);
  const queryClient = useQueryClient();
  const language = currentLanguage();
  const queryKey = useMemo(() => ["project-notes", "dashboard", hostId, language], [hostId, language]);
  const dashboard = useQuery({
    queryKey, retry: false, staleTime: 5_000, refetchOnWindowFocus: false, refetchIntervalInBackground: false,
    queryFn: async (): Promise<DashboardData> => {
      // The query cache is shared by every open view of this host: its revision describes exactly what they show.
      const before = queryClient.getQueryData<DashboardData>(queryKey);
      const known = before?.revision;
      const update = await loadDashboard({ ...(known ? { revision: known } : {}), ...(before?.pendingProjectIds?.length ? { refreshProjectIds: before.pendingProjectIds } : {}) });
      const current = queryClient.getQueryData<DashboardData>(queryKey);
      if (update.unchanged && !current) return mergeDashboard(undefined, await loadDashboard({}), Date.now());
      return mergeDashboard(current, update, Date.now(), before?.writeEpoch ?? 0);
    },
    refetchInterval: query => pollInterval(visible, query.state.data, Date.now()),
  });
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current) void dashboard.refetch({ cancelRefetch: false });
    wasVisible.current = visible;
  }, [visible, dashboard.refetch]);
  const patchBoard = useCallback((snapshot: BoardSnapshot) => {
    queryClient.setQueryData<DashboardData>(queryKey, current => patchDashboard(current, snapshot, Date.now()));
  }, [queryClient, queryKey]);
  return { dashboard, queryKey, patchBoard };
}

export interface BoardControllerInput {
  host: HostProps["host"];
  navigation?: HostProps["navigation"];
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

export function useBoardController({ host, navigation, services, params, defaultProjectId, compact, width, visible, dashboard: board, queryKey, patchBoard }: BoardControllerInput) {
  const write = useRpc(writeBoardRpc);
  const orchestrate = useRpc(orchestrateRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const starting = useRef(new Set<string>());
  const lastRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  // The one shared filter/search state (store.ts): board, list, filter panel and search results all read it.
  const { filters, setFilters, clearFilters, search, setSearch } = useNotesFilters();
  const initialView = useMemo(() => readViewState(host.id), [host.id]);
  const [selection, setSelection] = useState<ScopeSelection>(initialView?.selection ?? { kind: "all" });
  const [designsOpen, setDesignsOpen] = useState(false);
  const [designFocusNote, setDesignFocusNote] = useState<string | null>(null);
  const [designFocusSlug, setDesignFocusSlug] = useState<string | null>(null);
  const [designFocusReport, setDesignFocusReport] = useState<string | null>(null);
  const [designFocusArtboard, setDesignFocusArtboard] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [boardLayout, setBoardLayout] = useState(initialView?.boardLayout ?? true);
  const [filterPanelOpen, setFilterPanelOpen] = useState(false);
  const [spaceOpen, setSpaceOpen] = useState(false);
  const [spaceTarget, setSpaceTarget] = useState<SpacePanelTarget | undefined>(undefined);
  const [archiveTab, setArchiveTab] = useState<ArchiveTab | null>(null);
  const [closedSections, setClosedSections] = useState<ReadonlySet<string>>(() => new Set(["status:done"]));
  const [sheet, setSheet] = useState<Sheet | null>(null);
  // The detail trail: card opens reset it; moving to a parent or child pushes, and the phone back button pops.
  const [detailStack, setDetailStack] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  const [moving, setMoving] = useState<BoardItem[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [cardMenu, setCardMenu] = useState<BoardItem | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [launchItem, setLaunchItem] = useState<BoardItem | null>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [bindItem, setBindItem] = useState<BoardItem | null>(null);
  const [purgeItem, setPurgeItem] = useState<BoardItem | null>(null);
  const [purging, setPurging] = useState(false);
  const unbindWorkspace = useRpc(unbindWorkspaceRpc);

  // Only an explicit refresh shows 同步中; background polls must not re-render the board.
  const [refreshing, setRefreshing] = useState(false);
  const mutation = useMutation({ mutationFn: (input: WriteBoardInput) => write(input), onSuccess: result => { patchBoard(result.board); } });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // What the agents each note started are doing (cards, detail): the shared directory plus the plugin's launch records.
  const openAgent = useMemo(() => navigation?.openAgent ? (agentId: string) => navigation.openAgent({ agentId, serverId: host.id }) : undefined, [navigation, host.id]);
  const openWorkspace = useMemo(() => {
    if (services?.openWorkspace) return services.openWorkspace;
    return navigation?.openWorkspace ? (workspaceId: string) => navigation.openWorkspace({ workspaceId, serverId: host.id }) : undefined;
  }, [navigation, host.id, services]);
  const launches = useLaunchLinks({ directory: services?.directory, hostId: host.id, enabled: visible, open: openAgent });
  // The library: pools and their repository bindings. Separate from the dashboard (it changes rarely) but invalidated with it.
  const taxKey = useMemo(() => ["project-notes", "taxonomy", host.id], [host.id]);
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
      return true;
    } catch (error) { if (mounted.current) setOperationError(errorText(error)); return false; }
  };
  // Spaces: the panel data is the single source for card tags, detail Space blocks and bindings.
  const spaceConfig = useSpaceConfig(host.id, visible);
  const spacePanel = useSpacePanelQuery(host.id, visible);
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => void spacePanel.refetch(), 10_000);
    return () => clearInterval(timer);
  }, [visible, spacePanel.refetch]);
  const spaceEntries = spacePanel.data?.spaces ?? [];
  const spaceMode = spaceConfig?.mode ?? "per-pool";
  // 一键发送: the list the pills show, its manager, and keeping it in line with the notes.
  const quickList = useQuickList(services?.quick), saveQuick = useQuickSave(services?.quick);
  const quickRefs = useMemo(() => new Set(quickList.map(quickRef)), [quickList]);
  const [quickOpen, setQuickOpen] = useState(params?.view === "quick");
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  useEffect(() => { if (params?.view === "quick") { setFilters({ kind: "prompt" }); setQuickOpen(true); } }, [params?.view, setFilters]);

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
  /** Saves a change to the quick prompt list; a failure shows in the manager when it is open, else above the board. */
  const changeQuick = async (change: (entries: QuickEntry[]) => QuickEntry[] | null, done?: string) => {
    if (quickBusy) return;
    setQuickBusy(true); setQuickError(null);
    try { if (await saveQuick(change) && done && mounted.current) toast.show(done, { variant: "success" }); }
    catch (error) { if (mounted.current) (quickOpen ? setQuickError : setOperationError)(errorText(error)); }
    finally { if (mounted.current) setQuickBusy(false); }
  };
  /** Notes deleted for good leave the list (in the background: the deletion itself already succeeded). */
  const dropQuick = (refs: readonly string[]) => { if (refs.some(ref => quickRefs.has(ref))) void saveQuick(quickChanges.remove(refs)).catch(() => undefined); };
  const quickFor = (item: BoardItem): QuickToggle | undefined => {
    if (!services || item.kind !== "prompt" || item.deletedAt !== null) return undefined;
    const on = quickRefs.has(itemKey(item)), template = isTemplate(item);
    return { on, template, toggle: () => void changeQuick(quickChanges.toggle(item, on), on ? t("board.quickRemoved") : template ? t("board.quickAddedTemplate") : t("board.quickAdded")) };
  };
  const restoreVersion = (item: BoardItem, revision: number) => void perform(item.projectId, { type: "restoreVersion", id: item.id, expectedRevision: item.revision, revision }, itemKey(item)).then(result => {
    if (result && mounted.current) toast.show(t("board.restoredRevision", { revision }), { variant: "success" });
  });
  const repairHistory = async (item: BoardItem, expectedRevision: number) => {
    const result = await perform(item.projectId, { type: "repairHistory", id: item.id, expectedRevision }, itemKey(item));
    if (result && mounted.current) toast.show(t("board.discardedSnapshots"), { variant: "success" });
    return result !== null;
  };
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try { await Promise.all([board.refetch(), taxonomy.refetch(), spacePanel.refetch()]); } finally { if (mounted.current) setRefreshing(false); }
  };
  const confirmPurge = async () => {
    if (!purgeItem || purging) return;
    setPurging(true);
    try { await actionPurge(purgeItem); setPurgeItem(null); } finally { setPurging(false); }
  };
  /** Permanent delete of one trashed note (ArchivePanel confirms its own rows; the detail confirms here). */
  const actionPurge = async (item: BoardItem) => {
    const result = await perform(item.projectId, { type: "purge", id: item.id, expectedRevision: item.revision }, itemKey(item));
    if (!result) return;
    setSheet(current => current?.mode === "detail" && current.key === itemKey(item) ? null : current);
    dropQuick([itemKey(item)]);
    if (mounted.current) toast.show(t("board.deleted"), { variant: "success" });
  };
  /** Empty the recycle bin on every board that has trashed notes (confirmation lives in ArchivePanel). */
  const actionEmptyTrash = async () => {
    if (inFlight.current) return;
    let done = 0;
    for (const snapshot of boards.filter(entry => entry.items.some(item => item.deletedAt !== null))) {
      if (!await perform(snapshot.projectId, { type: "emptyTrash", expectedRevision: snapshot.revision })) break;
      dropQuick(snapshot.items.filter(item => item.deletedAt !== null).map(itemKey));
      done++;
    }
    if (done && mounted.current) toast.show(t("board.deleted"), { variant: "success" });
  };

  const projects = board.data?.projects ?? NO_PROJECTS;
  const repos = useMemo(() => projects.filter(project => project.id !== INBOX_PROJECT_ID && !project.retired && project.path.trim()).map(project => ({ id: project.id, name: project.name, path: project.path })), [projects]);
  const boards = board.data?.boards ?? NO_BOARDS;
  // Quick prompt titles, {{variables}} and trash follow the notes; each entry only from a copy of its note newer than it.
  const latestBoards = useRef(boards);
  latestBoards.current = boards;
  useEffect(() => {
    if (!services?.quick.ready() || !board.data || !quickCorrections(quickList, boards)) return;
    void saveQuick(entries => quickCorrections(entries, latestBoards.current)).catch(() => undefined);
  }, [quickList, boards, services, board.data, saveQuick]);
  const quickNote = (entry: QuickEntry): BoardItem | null | undefined => {
    const snapshot = boards.find(candidate => candidate.projectId === entry.projectId);
    return snapshot ? snapshot.items.find(item => item.id === entry.itemId) ?? null : undefined;
  };
  const unavailable = board.data?.unavailable ?? NO_UNAVAILABLE;
  // One stable object per project (memoized rows compare it by reference); boards without a listed project get a stand-in.
  const projectOf = useMemo(() => {
    const known = new Map(projects.map(project => [project.id, project])), standIns = new Map<string, BoardProject>();
    return (projectId: string): BoardProject => {
      const project = known.get(projectId) ?? standIns.get(projectId);
      if (project) return project;
      const standIn = { id: projectId, name: projectId === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject"), path: "" };
      standIns.set(projectId, standIn);
      return standIn;
    };
  }, [projects]);
  const projectName = useCallback((projectId: string) => projectOf(projectId).name, [projectOf]);
  /** A task's pool: set when filed, else the board it was written to (every legacy board became a pool). */
  const poolOf = useCallback((item: BoardItem) => item.poolId ?? item.projectId, []);
  const poolById = useMemo(() => new Map(pools.map(pool => [pool.id, pool])), [pools]);
  // A pool's bound repositories are the only choices; the first is the default. An unbound pool still gets one
  // fallback so "create and start" never opens a picker, matching the configured default.
  const repoIdsFor = useCallback((poolId: string | null | undefined) => {
    const pool = poolId ? poolById.get(poolId) : null;
    const bound = (pool?.repoIds ?? []).filter(id => repos.some(repo => repo.id === id));
    if (bound.length) return bound;
    return repos.some(repo => repo.id === poolId) ? [poolId!] : [];
  }, [poolById, repos]);
  const reposFor = useCallback((poolId: string | null | undefined) => {
    const ids = repoIdsFor(poolId), found = ids.flatMap(id => repos.filter(repo => repo.id === id));
    return found.length ? found : repos.slice(0, 1);
  }, [repoIdsFor, repos]);
  const defaultRepoFor = useCallback((poolId: string | null | undefined) => reposFor(poolId)[0]?.id ?? null, [reposFor]);
  const filterById = useMemo(() => new Map(filters$.map(filter => [filter.id, filter])), [filters$]);
  const activeFilter = selection.kind === "filter" ? filterById.get(selection.filterId) ?? null : null;
  const poolLabel = useCallback((item: BoardItem) => poolById.get(poolOf(item))?.name ?? (poolOf(item) === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject")), [poolById, poolOf]);
  const asProject = useCallback((item: BoardItem): BoardProject => ({ id: poolOf(item), name: poolLabel(item), path: "" }), [poolOf, poolLabel]);
  const allItems = useMemo(() => boards.flatMap(snapshot => snapshot.items), [boards]);
  // Reused tag names, so a body mention like "#线上问题" matches the tag the project already uses.
  const knownTags = useMemo(() => collectTags(allItems).map(entry => entry.tag), [allItems]);
  const { activeItems, trashedItems, counts } = useMemo(() => {
    const active: BoardItem[] = [], trashed: BoardItem[] = [], tally: Record<NoteKind, number> = { task: 0, prompt: 0, idea: 0 };
    for (const item of allItems) {
      if (item.deletedAt === null) { active.push(item); tally[item.kind]++; } else trashed.push(item);
    }
    return { activeItems: active, trashedItems: trashed, counts: tally };
  }, [allItems]);
  /** Counts for the rail and the mobile pool screens, over live tasks only. */
  useEffect(() => {
    if (!taxonomy.data) return;
    if (selection.kind === "pool" && !pools.some(pool => pool.id === selection.poolId)) setSelection({ kind: "all" });
    else if (selection.kind === "filter" && !filters$.some(filter => filter.id === selection.filterId)) setSelection({ kind: "all" });
  }, [taxonomy.data, pools, filters$, selection]);
  const stats = useMemo(() => {
    const pool = new Map<string, number>();
    let doing = 0, bugs = 0;
    for (const item of activeItems) {
      if (item.kind !== "task") continue;
      const poolId = poolOf(item);
      pool.set(poolId, (pool.get(poolId) ?? 0) + 1);
      if (item.status === "doing") doing++;
      if (workTypeOf(item) === "bug") bugs++;
    }
    return { pool, doing, bugs, all: [...pool.values()].reduce((sum, value) => sum + value, 0) };
  }, [activeItems, poolOf]);
  // Tasks whose agents wait for a person (approval, question) or failed: the 需要我 view and the waiting filter.
  const appliedTask = useRef<string | null>(null);
  useEffect(() => {
    const itemId = typeof params?.itemId === "string" ? params.itemId : null;
    if (!itemId || appliedTask.current === itemId) return;
    const item = allItems.find(entry => entry.id === itemId && entry.deletedAt === null && entry.kind === "task");
    if (!item) return;
    appliedTask.current = itemId;
    setFilters({ kind: "task", includeTrash: false });
    setOperationError(null);
    setSelection({ kind: "pool", poolId: poolOf(item) });
    setDetailStack([itemKey(item)]);
    setSheet({ mode: "detail", key: itemKey(item) });
  }, [params, allItems, poolOf, setFilters]);
  useEffect(() => {
    writePref(`project-notes.view.${host.id}`, JSON.stringify({ selection, boardLayout }));
  }, [host.id, selection, boardLayout]);
  const [needsTick, setNeedsTick] = useState(0);
  const foreground = useForeground();
  useEffect(() => foreground && launches?.directory ? launches.directory.subscribe(() => setNeedsTick(value => value + 1)) : undefined, [foreground, launches?.directory]);
  const launchPhaseOf = useCallback((item: BoardItem) => {
    if (!launches?.directory) return null;
    return primaryLaunch(launchEntries(launches.directory, item.id, launches.records(item.id)))?.phase ?? null;
  }, [launches]);
  const needsIds = useMemo(() => {
    const ids = new Set<string>();
    if (!launches?.directory?.ready()) return ids;
    for (const item of activeItems) {
      if (item.kind !== "task") continue;
      const phase = launchPhaseOf(item);
      if (phase === "needs" || phase === "check" || phase === "failed") ids.add(item.id);
    }
    return ids;
  }, [activeItems, launches, launchPhaseOf, needsTick]);
  const waitingIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of activeItems) {
      if (item.kind !== "task") continue;
      const phase = launchPhaseOf(item);
      if (phase === "needs" || phase === "unread") ids.add(item.id);
    }
    return ids;
  }, [activeItems, launchPhaseOf, needsTick]);
  const [settledSearch, setSettledSearch] = useState("");
  useEffect(() => { const timer = setTimeout(() => setSettledSearch(search), 160); return () => clearTimeout(timer); }, [search]);
  const needle = settledSearch.trim().toLowerCase();
  // The board shows one kind at a time (tasks by default); filters.kind switches to 提示词 / 想法.
  const kind: NoteKind = filters.kind === "prompt" ? "prompt" : filters.kind === "idea" ? "idea" : "task";
  const matchesSaved = (item: BoardItem, filter: SavedFilter) =>
    (!filter.poolId || poolOf(item) === filter.poolId) &&
    (!filter.workType || workTypeOf(item) === filter.workType) &&
    (!filter.status || item.status === filter.status);
  const inSelection = (item: BoardItem) => {
    if (kind !== "task") return true;
    if (selection.kind === "pool") return poolOf(item) === selection.poolId;
    if (selection.kind === "needs") return needsIds.has(item.id);
    if (selection.kind === "doing") return item.status === "doing";
    if (selection.kind === "bugs") return workTypeOf(item) === "bug";
    if (selection.kind === "filter") { const filter = filterById.get(selection.filterId); return filter ? matchesSaved(item, filter) : false; }
    return true;
  };
  const spaceOf = useCallback((item: BoardItem) => spaceOfNote(spaceEntries, spaceMode, item), [spaceEntries, spaceMode]);
  // Rows before the filter panel narrows them: designs and Space names join the searchable text below.
  const scoped = useMemo(() => (filters.includeTrash ? [...activeItems, ...trashedItems] : activeItems)
    .filter(item => item.kind === kind && inSelection(item))
    .sort(compareItems), [filters.includeTrash, activeItems, trashedItems, kind, selection, needsIds]);
  // Designs: the notes on screen (and the open sheet, even beyond the batch), read together; pressing the line opens
  // the design canvas on that note's agent.
  const sheetItem = sheet?.mode === "detail" ? allItems.find(item => itemKey(item) === sheet.key) ?? null : null;
  const designIds = useMemo(() => {
    const ids = scoped.slice(0, DESIGN_BATCH).map(item => item.id);
    if (sheetItem && !ids.includes(sheetItem.id)) ids.push(sheetItem.id);
    const paramItem = typeof params?.design === "string" && params.design && typeof params?.itemId === "string" ? params.itemId : null;
    if (paramItem && !ids.includes(paramItem)) ids.push(paramItem);
    return ids;
  }, [scoped, sheetItem, params]);
  const designs = useDesignStatus(host.id, designIds);
  const indexed = useMemo(() => scoped.map(item => {
    const space = spaceOf(item);
    const pages = spaceEntries.flatMap(entry => entry.pages).filter(page => page.itemId === item.id)
      .map(page => ({ title: null, stage: page.workflowStage ?? page.defId, status: page.stage, error: page.error }));
    const text = searchText(item, { poolName: poolLabel(item), spaces: space ? [space.entry.title, space.entry.key] : null, pages });
    return { item, text };
  }), [scoped, spaceOf, spaceEntries, poolLabel]);
  const searched = useMemo(() => indexed.filter(entry => !needle || entry.text.includes(needle)).map(entry => entry.item), [indexed, needle]);
  const visibleItems = useMemo(() => searched.filter(item => matchesFilters(item, { ...filters, kind: "all" }, {
    hasDesign: Boolean(designs[item.id]), waiting: waitingIds.has(item.id), spaceKey: spaceKeyForNote(spaceMode, item) ?? spaceKeyOfItem(item),
  })), [searched, filters, designs, waitingIds, spaceMode]);
  const kindCounts = useMemo(() => { const result: Record<NoteKind, number> = { task: 0, prompt: 0, idea: 0 }; for (const item of activeItems) result[item.kind]++; return result; }, [activeItems]);
  const boardView = kind === "task" && !filters.includeTrash && !compact && boardLayout && width >= BOARD_MIN_WIDTH;
  // The phone keeps the same three statuses: tabs, swipeable pages, a tinted page per status.
  const mobileBoard = kind === "task" && !filters.includeTrash && compact && boardLayout;
  // Cross-cutting views say which pool a task came from; a pool view already says it.
  const showPool = kind === "task" && (selection.kind === "all" || selection.kind === "needs" || selection.kind === "doing" || selection.kind === "bugs" || (selection.kind === "filter" && !activeFilter?.poolId));
  const byStatus = useMemo(() => {
    const columns: Record<TaskStatus, BoardItem[]> = { todo: [], doing: [], done: [] };
    for (const item of visibleItems) columns[item.status].push(item);
    return columns;
  }, [visibleItems]);
  // A task's design opens inside this plugin's design page, focused on that task's design (optionally one artboard).
  const openDesign = useCallback((itemId: string, artboardId: string | null = null, slug: string | null = null) => {
    const design = designs[itemId] ?? null;
    if (!design) { toast.show(t("designs.noLaunch"), { variant: "error" }); return; }
    setDesignFocusSlug(slug);
    setDesignFocusReport(null);
    setDesignFocusArtboard(artboardId);
    setDesignFocusNote(itemId);
    setDesignsOpen(true);
  }, [designs, toast]);
  const openDesignArtboard = useCallback((itemId: string, artboardId: string, slug: string | null = null) => {
    openDesign(itemId, artboardId, slug);
  }, [openDesign]);
  const openDesignReport = useCallback((itemId: string, reportId: string, slug: string | null = null) => {
    const design = designs[itemId] ?? null;
    if (!design) { toast.show(t("designs.noLaunch"), { variant: "error" }); return; }
    setDesignFocusSlug(slug);
    setDesignFocusArtboard(null);
    setDesignFocusReport(reportId);
    setDesignFocusNote(itemId);
    setDesignsOpen(true);
  }, [designs, toast]);
  const createLibraryDesign = useRpc(designLibraryCreateRpc);
  // Low-frequency manual blank artboard: reachable from the task detail's more menu.
  const createDesign = useCallback(async (item: BoardItem) => {
    try {
      await createLibraryDesign({ folderKey: `note-${item.id}`, title: item.title });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "design"] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library", "list"] }),
      ]);
      setDesignFocusSlug(null);
      setDesignFocusReport(null);
      setDesignFocusArtboard("starter");
      setDesignFocusNote(item.id);
      setDesignsOpen(true);
    } catch (failure) {
      toast.show(errorText(failure), { variant: "error" });
    }
  }, [createLibraryDesign, queryClient, toast]);
  // A 「设计」 entry from the chat footer or composer pill opens this task's design, or the design library when it has none yet.
  const designParam = typeof params?.design === "string" && params.design ? params.design : null;
  const designItem = typeof params?.itemId === "string" ? params.itemId : "";
  const appliedDesign = useRef<string | null>(null);
  useEffect(() => {
    if (!designParam) { appliedDesign.current = null; return; }
    // Each openScreen call carries a fresh design token; a later design-status refresh must not reopen a panel the person closed.
    const token = `${designItem}:${designParam}`;
    if (appliedDesign.current === token) return;
    if (designItem && !Object.prototype.hasOwnProperty.call(designs, designItem)) return;
    appliedDesign.current = token;
    if (designItem && designs[designItem]) { setDesignFocusNote(designItem); setDesignFocusSlug(null); setDesignsOpen(true); return; }
    setDesignFocusNote(null);
    setDesignFocusSlug(null);
    setDesignFocusReport(null);
    setDesignFocusArtboard(null);
    setDesignsOpen(true);
  }, [designParam, designItem, designs]);
  const editor = sheet?.mode === "editor" ? sheet.editor : null;
  const latestEditorItem = editor?.original ? allItems.find(item => item.id === editor.original?.id && item.projectId === editor.projectId) ?? null : null;
  const editorChangedElsewhere = Boolean(editor?.original && latestEditorItem && latestEditorItem.revision !== editor.original.revision);
  // A board refresh can remove the open card (another process purged it): close the empty sheet instead of keeping
  // shortcuts disabled behind a hidden dialog.
  useEffect(() => { if (sheet?.mode === "detail" && board.data && !sheetItem) { setSheet(null); setDetailStack([]); } }, [sheet, sheetItem, board.data]);
  /** Ancestors from the nearest up to five; `missing` when a parentId points at a purged card. */
  const treeOf = (item: BoardItem) => {
    const chain: BoardItem[] = [], seen = new Set([item.id]);
    let parentId = item.parentId ?? null, missing = false, more = false;
    while (parentId) {
      if (chain.length >= 5) { more = true; break; }
      if (seen.has(parentId)) break;
      const parent = allItems.find(entry => entry.id === parentId);
      if (!parent) { missing = true; break; }
      chain.push(parent); seen.add(parentId);
      if (parent.deletedAt !== null) break;
      parentId = parent.parentId ?? null;
    }
    return { chain, missing, more };
  };
  const detailTree = sheetItem ? treeOf(sheetItem) : null;
  const detailChildren = sheetItem ? allItems.filter(entry => entry.parentId === sheetItem.id && entry.deletedAt === null)
    .sort((a, b) => Number(a.status === "done") - Number(b.status === "done") || b.updatedAt.localeCompare(a.updatedAt)) : [];
  const editorParent = editor?.fields.parentId ? allItems.find(item => item.id === editor.fields.parentId) ?? null : null;
  const editorRepos = reposFor(editor?.fields.poolId);

  const openSection = (key: string) => setClosedSections(current => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; });
  const toggleSection = (key: string) => setClosedSections(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const openCreate = (status: TaskStatus = "todo", returnTo: string | null = null, parent: BoardItem | null = null) => {
    setOperationError(null);
    // A subtask lives in the parent's board, pool and work type; its status starts at 待办.
    if (parent) {
      const poolId = parent.poolId ?? parent.projectId;
      const fields: NoteFields = { ...newFields("task", "todo", { poolId, workType: parent.workType }), parentId: parent.id, repoId: parent.repoId ?? defaultRepoFor(poolId) };
      setDetailStack(current => current.includes(itemKey(parent)) ? current : [...current, itemKey(parent)]);
      setSheet({ mode: "editor", returnTo: itemKey(parent), editor: { original: null, projectId: parent.projectId, fields } });
      return;
    }
    const filedPool = kind === "task" && selection.kind === "pool" ? selection.poolId : activeFilter?.poolId ?? null;
    const suggested = defaultProjectId && projects.some(project => project.id === defaultProjectId) ? defaultProjectId : INBOX_PROJECT_ID;
    const poolId = filedPool ?? (projects.some(project => project.id === suggested) ? suggested : INBOX_PROJECT_ID);
    setSheet({ mode: "editor", returnTo, editor: { original: null, projectId: suggested, fields: { ...newFields(kind, status, { poolId }), repoId: defaultRepoFor(poolId) } } });
  };
  const closeSheet = () => { if (sheet?.mode === "editor" && inFlight.current) return; setSheet(null); setDetailStack([]); setOperationError(null); };
  const cancelEditor = () => {
    if (sheet?.mode === "editor" && sheet.returnTo) { setSheet({ mode: "detail", key: sheet.returnTo }); setOperationError(null); return; }
    closeSheet();
  };
  /** The phone's back arrow: one detail back, or to the board from the first one. */
  const backFromDetail = () => {
    if (detailStack.length > 1) {
      const next = detailStack.slice(0, -1);
      setDetailStack(next);
      setSheet({ mode: "detail", key: next[next.length - 1]! });
    } else closeSheet();
  };
  // Closing the editor with its X / backdrop / Esc is a cancel, so it goes back to the detail it was opened from.
  const dismissSheet = () => {
    if (sheet?.mode === "editor") { if (!inFlight.current) cancelEditor(); return; }
    closeSheet();
  };
  const closeLaunch = (open: boolean) => setLaunchOpen(open);
  /** Opens 启动设置 for this note, where the Agent 配置 (and workspace options) can be picked by hand. */
  const chooseAgent = (item: BoardItem) => { setLaunchItem(item); setLaunchOpen(true); };
  const chooseAgentFromDetail = (item: BoardItem) => { setSheet(null); setDetailStack([]); chooseAgent(item); };
  /** 创建并开始 with 选智能体: save the draft, then open 启动设置 on the saved note. */
  const startWithAgent = async (fields: NoteFields) => save(true, fields, true);
  const unbindWorkspaceFrom = async (launchId: string) => {
    try {
      await unbindWorkspace({ launchId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", host.id] }),
        sheetItem ? queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", host.id, "item", sheetItem.id] }) : Promise.resolve(),
      ]);
    } catch (error) { if (mounted.current) setOperationError(errorText(error)); }
  };
  const updateDraft = (fields: Partial<Editor["fields"]>) => setSheet(current => current?.mode === "editor" ? { ...current, editor: { ...current.editor, fields: { ...current.editor.fields, ...fields } } } : current);
  const save = async (start = false, override?: NoteFields, askAgent = false, workflowId?: string) => {
    if (sheet?.mode !== "editor") return;
    const { editor: draft, returnTo } = sheet;
    if (!projects.some(project => project.id === draft.projectId)) { setOperationError(t("board.invalidProject")); return; }
    const creating = draft.original === null;
    const draftFields = override ? { ...draft.fields, ...override } : draft.fields;
    let fields: NoteFields = { ...draftFields, title: draftFields.title.trim(), ...(creating && start && !askAgent ? { status: "doing" as const } : {}) };
    // A new card is organized locally at once: the title is derived when blank and attributes fill gaps. The agent
    // refines exactly those fields afterwards, so creating never waits for it.
    const inferred = creating && draftFields.body.trim()
      ? inferFields({ body: draftFields.body, kind: draftFields.kind, pools, knownTags })
      : null;
    const fill = { title: false, workType: false, priority: false, tags: false, pool: false };
    if (inferred) {
      const task = fields.kind === "task";
      if (!fields.title && inferred.title) { fill.title = true; fields = { ...fields, title: inferred.title }; }
      if (task) {
        // A subtask inherits its parent's type. A root create hides type, so the agent may refine it, but a local
        // "requirement" is only a default: a bug word in the body should show immediately.
        fill.workType = !fields.parentId;
        if (!fields.parentId && (!fields.workType || fields.workType === "requirement") && inferred.workType !== fields.workType) {
          fields = { ...fields, workType: inferred.workType };
        }
      }
      if (fields.priority !== "high" && inferred.priority === "high") { fill.priority = true; fields = { ...fields, priority: "high" }; }
      if (!fields.tags?.length && inferred.tags.length) { fill.tags = true; fields = { ...fields, tags: inferred.tags }; }
      if (task && !fields.poolId && inferred.poolId) { fill.pool = true; fields = { ...fields, poolId: inferred.poolId }; }
    }
    if (!fields.title.trim()) { setOperationError(t(creating ? "schema.bodyRequired" : "schema.titleRequired")); return; }
    if (creating) {
      // A new card must be visible where it lands: clear any narrowing that would hide it.
      setFilters({ kind: fields.kind, includeTrash: false, status: "all", workType: "all", priority: "all", tag: null, due: "all", hasDesign: false, waiting: false, spaceKey: null });
      setSearch("");
      if (selection.kind === "needs" || selection.kind === "doing" || selection.kind === "bugs" || selection.kind === "filter") setSelection({ kind: "all" });
      if (fields.kind === "task") openSection(`status:${fields.status}`);
      setSheet(returnTo ? { mode: "detail", key: returnTo } : null);
      // The dialog is done; the write and the agent's refinement continue in the background.
      const request = mutation.mutateAsync({ projectId: draft.projectId, requestId: requestId(), operation: { type: "create", fields, organize: fill } });
      void request.then(result => {
        if (!mounted.current) return;
        patchBoard(result.board);
        if (start) {
          const created = result.board.items.find(item => item.id === result.itemId);
          if (created && askAgent) chooseAgent(created);
          else if (created) void startNote(created, workflowId);
        } else toast.show(t("library.saved"), { variant: "success" });
      }).catch(error => {
        if (!mounted.current) return;
        setOperationError(errorText(error));
        toast.error(t("board.operationFailed"));
      });
      return;
    }
    const result = await perform(draft.projectId, { type: "update", id: draft.original!.id, expectedRevision: draft.original!.revision, fields });
    if (!result || !mounted.current) return;
    setFilters({ kind: fields.kind, includeTrash: false });
    if (fields.kind === "task") openSection(`status:${fields.status}`);
    setSheet(returnTo ? { mode: "detail", key: returnTo } : null);
    toast.show(t("board.saved"), { variant: "success" });
  };
  // Web shortcuts, ignored while typing: n creates, f toggles the filter panel, Escape clears filters.
  useEffect(() => {
    if (Platform?.OS !== "web" || typeof window === "undefined" || sheet !== null || designsOpen || exportOpen || spaceOpen || archiveTab !== null || manageOpen) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (event.key === "n") { event.preventDefault(); openCreate(); }
      else if (event.key === "f") { event.preventDefault(); setFilterPanelOpen(value => !value); }
      else if (event.key === "Escape") clearFilters();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sheet, designsOpen, exportOpen, spaceOpen, archiveTab, manageOpen, clearFilters]);
  const selectedItems = useMemo(() => selectedIds ? activeItems.filter(item => selectedIds.has(item.id)) : [], [activeItems, selectedIds]);
  const toggleSelect = (id: string) => setSelectedIds(current => { const next = new Set(current ?? []); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const bulkChange = async (fields: (item: BoardItem) => Partial<NoteFields>) => {
    if (bulkBusy || !selectedItems.length) return;
    setBulkBusy(true);
    let done = 0;
    for (const item of selectedItems) {
      const result = await perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields: fields(item) });
      if (!result) break;
      done++;
    }
    setBulkBusy(false);
    if (done) { setSelectedIds(null); toast.show(t("library.updated", { count: done }), { variant: "success" }); }
  };
  const moveSelected = async (poolId: string) => {
    const items = moving;
    setMoving(null);
    if (!items?.length || bulkBusy) return;
    setBulkBusy(true);
    let done = 0;
    for (const item of items) {
      const result = await perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields: { poolId } });
      if (!result) break;
      done++;
    }
    setBulkBusy(false);
    if (done) { setSelectedIds(null); toast.show(t("library.moved", { count: done }), { variant: "success" }); }
  };
  const openMenu = () => setMenuOpen(true);

  // A card opens a fresh trail; a parent/child inside the detail pushes onto it.
  const openDetail = (item: BoardItem, push = false) => {
    const key = itemKey(item);
    setOperationError(null);
    setDetailStack(current => push ? [...current, key] : [key]);
    setSheet({ mode: "detail", key });
  };

  /** One click starts a note in its configured repository with the remembered Agent 配置; 启动设置 can change it. */
  const startNote = async (item: BoardItem, workflow?: string) => {
    if (starting.current.has(item.id)) return;
    starting.current.add(item.id);
    setPendingKey(itemKey(item));
    try {
      setSheet(null);
      const result = await orchestrate({ launchId: `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`,
        sourceProjectId: item.projectId, itemId: item.id, projectId: item.projectId, ...(item.repoId ? { repoId: item.repoId } : {}), ...(workflow ? { workflow } : {}) });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", host.id] });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] });
      if (!mounted.current) return;
      if (result.error) setOperationError(result.error);
      else {
        toast.show(t(item.kind === "task" ? "board.orchestrated" : "board.started"), { variant: "success" });
        // The workspace and its agent exist; open the conversation so the launch is visible, not just a toast.
        if (result.agentId) openAgent?.(result.agentId);
      }
    } catch (error) {
      if (mounted.current) setOperationError(error instanceof Error ? error.message : t("launchUi.requestFailed"));
    } finally { starting.current.delete(item.id); if (mounted.current) setPendingKey(null); }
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
      // Another write is already on the wire: keep the tap from painting an optimistic state the single-write lock
      // will immediately discard.
      if (inFlight.current) return;
      // Show the new status at once; the write confirms it (and a failure brings the stored board back).
      const at = new Date().toISOString();
      queryClient.setQueryData<DashboardData>(queryKey, current => current && {
        ...current,
        boards: current.boards.map(entry => entry.projectId !== item.projectId ? entry : {
          ...entry,
          items: entry.items.map(value => value.id !== item.id ? value : { ...value, status: next, updatedAt: at, completedAt: next === "done" ? at : null }),
        }),
      });
      void perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields: { status: next } }, itemKey(item)).then(result => {
        if (!result) { void queryClient.invalidateQueries({ queryKey }); return; }
        void queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] });
        if (!mounted.current) return;
        if (next === "done") { toast.show(t("lifecycle.archivedToast"), { variant: "success" }); return; }
        if (item.status === "done") { toast.show(t("lifecycle.restoredToast"), { variant: "success" }); return; }
        // On the board the card visibly changes column; in a list it may leave a collapsed section.
        if (!boardView && sheet === null) toast.show(t("board.movedStatus", { status: STATUS_LABELS[next] }), { variant: "success" });
      });
    },
    update: (item, fields) => void perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields }, itemKey(item)),
  };
  const actions = useMemo<NoteActions>(() => ({
    open: item => latest.current.open(item), start: item => latest.current.start(item), edit: item => latest.current.edit(item), copy: item => latest.current.copy(item),
    remove: item => latest.current.remove(item), restore: item => latest.current.restore(item), status: (item, next) => latest.current.status(item, next), update: (item, fields) => latest.current.update(item, fields),
  }), []);
  const filing = (item: BoardItem) => ({
    poolName: poolLabel(item), pools,
    onFiling: (poolId: string) => actions.update(item, { poolId }),
  });

  const openSpacePanel = (target?: SpacePanelTarget) => { setSpaceTarget(target); setSpaceOpen(true); };
  const openSettings = () => {
    if (services?.openSettings) services.openSettings();
    else toast.show(t("boardShell.settingsUnavailable"), { variant: "success" });
  };
  const detailOnOpenSpace = openWorkspace ? (workspaceId?: string) => { if (workspaceId) openWorkspace(workspaceId); } : undefined;
  const syncState: "stale" | "error" | "syncing" | null = board.isError ? (board.data ? "stale" : "error") : refreshing ? "syncing" : null;
  const activePoolId = selection.kind === "pool" ? selection.poolId : activeFilter?.poolId ?? null;
  const selectionPool = activePoolId ? poolById.get(activePoolId) ?? null : null;
  const doneCount = activeItems.filter(item => item.kind === "task" && item.status === "done").length;

  return {
    board, taxonomy, mutation, refreshing, syncState, refresh, errorText, copy, setFilters,
    taxonomyData: taxonomy.data, applyTaxonomy, pools, filters, filters$, filterById, activeFilter,
    selection, setSelection, selectionPool, activePoolId, stats, needsCount: needsIds.size,
    boardLayout, setBoardLayout, compact, width, visible, kind, counts, kindCounts, activeItems, trashedItems, allItems, visibleItems, scoped, byStatus,
    boardView, mobileBoard, showPool,
    projects, repos, projectOf, projectName, poolOf, poolById, poolLabel, asProject, repoIdsFor, reposFor, defaultRepoFor, knownTags,
    search, setSearch, needle, settledSearch, clearFilters, filterPanelOpen, setFilterPanelOpen,
    spaceEntries, spaceMode, spaceConfig, spaceOf, spaceOpen, setSpaceOpen, spaceTarget, openSpacePanel,
    designs, designIds, designsOpen, setDesignsOpen, designFocusNote, setDesignFocusNote, designFocusSlug, setDesignFocusSlug, designFocusReport, setDesignFocusReport, designFocusArtboard, setDesignFocusArtboard, openDesign, openDesignArtboard, openDesignReport, createDesign,
    exportOpen, setExportOpen, archiveTab, setArchiveTab, menuOpen, setMenuOpen, manageOpen, setManageOpen, openMenu,
    closedSections, openSection, toggleSection,
    sheet, setSheet, sheetItem, detailStack, editor, editorParent, editorRepos, editorChangedElsewhere, latestEditorItem,
    detailTree, detailChildren, detailOnOpenSpace,
    openCreate, closeSheet, cancelEditor, backFromDetail, dismissSheet, updateDraft, save, startWithAgent,
    launchItem, launchOpen, closeLaunch, chooseAgent, chooseAgentFromDetail,
    bindItem, setBindItem, purgeItem, setPurgeItem, purging, confirmPurge, actionPurge, actionEmptyTrash,
    operationError, setOperationError, pendingKey, selectedIds, setSelectedIds, selectedItems, toggleSelect,
    moving, setMoving, bulkBusy, bulkChange, moveSelected, cardMenu, setCardMenu,
    launches, openAgent, openWorkspace, openSettings, quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, quickNote, changeQuick, quickFor,
    restoreVersion, repairHistory, unbindWorkspaceFrom, openDetail, startNote, actions, filing,
    unavailable, unavailableText,
  };
}
