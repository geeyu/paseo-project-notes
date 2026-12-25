import { t } from "../shared/text";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
import { INBOX_PROJECT_ID, writeBoardRpc, type BoardItem, type BoardProject, type BoardSnapshot, type NoteFields, type NoteKind, type TaskStatus, type UnavailableBoard, type WriteBoardInput } from "../shared/board";
import { orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import type { DashboardData } from "./sync";
import { collectTags } from "../shared/organize";
import type { Editor } from "./editor";
import { editorFor } from "./editor";
import { KIND_LABELS, STATUS_LABELS, itemKey, type ArchiveTab, type NoteActions } from "./ui";
import { useForeground } from "./visibility";
import { useBoardQuickPrompts } from "./board-quick";
import { runBulkBoardOperations } from "./board-bulk";
import { createBoardActions } from "./board-actions";
import type { AgentDirectory } from "./agent-directory";
import { launchEntries, primaryLaunch } from "./launch-status";
import type { QuickStore } from "./quick-store";
import { useLaunchLinks } from "./launch-ui";
import { DESIGN_BATCH, useDesignStatus } from "./design";
import { designLibraryListRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report";
import { readTaxonomyRpc, writeTaxonomyRpc, type Pool, type SavedFilter, type TaxonomyOperation } from "../shared/taxonomy";
import { useNotesFilters } from "./store";
import type { ScopeSelection } from "./taxonomy";
import { spaceOfNote, useSpaceConfig, useSpacePanelQuery, type SpacePanelTarget } from "./space-panel";
import type { SpacePanelSpace } from "../shared/spaces";
import { writePref } from "./prefs";
import {
  ancestorTree, boardViewFlags, boundRepoIds, collectLaunchIds, computeStats, countKinds, createProjectLookup,
  defaultRepoId, designIdsOf, detailChildrenOf, errorText, filterSearched, filterVisibleItems, groupByStatus,
  indexItems, inferDraftFields, poolIdOf, poolLabelOf, repoOptionsOf, reposForPool, rootDraft, selectScopedItems, selectedItemsOf,
  splitItems, subtaskDraft, syncStateOf, unavailableText,
} from "./board-selectors";
import { readViewState } from "./board-dashboard";
export { compareItems, errorText, unavailableText, BOARD_MIN_WIDTH } from "./board-selectors";
export { useBoardDashboard } from "./board-dashboard";

/** Live copies the resident plugin keeps for the board: the agent directory and the quick prompt list. */
export interface NotesServices {
  directory: AgentDirectory;
  quick: QuickStore;
  /** Opens a Space workspace in Paseo; falls back to `navigation.openWorkspace`. */
  openWorkspace?: (workspaceId: string) => void;
  /** Keeps the composer's prompt-library pill in step with the board's live prompt count. */
  setPromptCount?: (count: number) => void;
}

export type HostProps = PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] };
export type Sheet = { mode: "detail"; key: string } | { mode: "editor"; editor: Editor; returnTo: string | null };
export type DoneConfirmation =
  | { kind: "single"; item: BoardItem }
  | { kind: "bulk"; items: BoardItem[] }
  | { kind: "editor"; projectId: string; id: string; expectedRevision: number; fields: NoteFields; returnTo: string | null };
export type BoardView = NoteKind | "design";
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
const NO_SPACES: readonly SpacePanelSpace[] = [];
let localRequestSequence = 0;
function requestId() { return `notes-${Date.now().toString(36)}-${(++localRequestSequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }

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
  const [designView, setDesignView] = useState(() => params?.view === "design" || Boolean(params?.design));
  const [designFocus, setDesignFocus] = useState<DesignFocusRequest | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [boardLayout, setBoardLayout] = useState(initialView?.boardLayout ?? true);
  const [filterBarOpen, setFilterBarOpen] = useState(initialView?.filterBarOpen ?? true);
  const [confirmDone, setConfirmDone] = useState<DoneConfirmation | null>(null);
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
  const [savingEditor, setSavingEditor] = useState(false);
  const savingEditorRef = useRef(false);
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
  const spaceMode = spaceConfig?.mode ?? "per-pool";
  // Poll every 10s only while the Space panel is actively open to avoid idle background RPCs.
  const spacePolling = visible && spaceOpen;
  useEffect(() => {
    if (!spacePolling) return;
    void spacePanel.refetch();
    const timer = setInterval(() => void spacePanel.refetch(), 10_000);
    return () => clearInterval(timer);
  }, [spacePolling, spacePanel.refetch]);
  const spaceEntries = spacePanel.data?.spaces ?? NO_SPACES;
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
    try { await Promise.all([board.refetch(), taxonomy.refetch(), spacePanel.refetch()]); } finally { if (mounted.current) setRefreshing(false); }
  };

  const projects = board.data?.projects ?? NO_PROJECTS;
  const repos = useMemo(() => repoOptionsOf(projects), [projects]);
  const boards = board.data?.boards ?? NO_BOARDS;
  // 一键发送: the list the pills show, its manager, and keeping it in line with the notes.
  const { quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, changeQuick, dropQuick, quickFor, quickNote } = useBoardQuickPrompts({
    services, boards, params, hasData: Boolean(board.data), mounted, setFilters, setOperationError, t, toast,
  });
  const unavailable = board.data?.unavailable ?? NO_UNAVAILABLE;
  // One stable object per project (memoized rows compare it by reference); boards without a listed project get a stand-in.
  const projectOf = useMemo(() => createProjectLookup(projects, { inbox: t("board.inbox"), unnamed: t("board.unnamedProject") }), [projects, t]);
  const projectName = useCallback((projectId: string) => projectOf(projectId).name, [projectOf]);
  /** A task's pool: set when filed, else the board it was written to (every legacy board became a pool). */
  const poolOf = useCallback(poolIdOf, []);
  const poolById = useMemo(() => new Map(pools.map(pool => [pool.id, pool])), [pools]);
  // A pool's bound repositories are the only choices; the first is the default. An unbound pool still gets one
  // fallback so "create and start" never opens a picker, matching the configured default.
  const repoIdsFor = useCallback((poolId: string | null | undefined) => boundRepoIds(poolId, poolById, repos), [poolById, repos]);
  const reposFor = useCallback((poolId: string | null | undefined) => reposForPool(poolId, poolById, repos), [poolById, repos]);
  const defaultRepoFor = useCallback((poolId: string | null | undefined) => defaultRepoId(poolId, poolById, repos), [poolById, repos]);
  const filterById = useMemo(() => new Map(filters$.map(filter => [filter.id, filter])), [filters$]);
  const activeFilter = selection.kind === "filter" ? filterById.get(selection.filterId) ?? null : null;
  const poolLabel = useCallback((item: BoardItem) => poolLabelOf(item, poolById, (id) => id === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject")), [poolById, t]);
  const asProject = useCallback((item: BoardItem): BoardProject => ({ id: poolOf(item), name: poolLabel(item), path: "" }), [poolOf, poolLabel]);
  const allItems = useMemo(() => boards.flatMap(snapshot => snapshot.items), [boards]);
  // Reused tag names, so a body mention like "#线上问题" matches the tag the project already uses.
  const knownTags = useMemo(() => collectTags(allItems).map(entry => entry.tag), [allItems]);
  const { activeItems, trashedItems, counts } = useMemo(() => splitItems(allItems), [allItems]);
  /** Counts for the rail and the mobile pool screens, over live tasks only. */
  useEffect(() => {
    if (!taxonomy.data) return;
    if (selection.kind === "pool" && !pools.some(pool => pool.id === selection.poolId)) setSelection({ kind: "all" });
    else if (selection.kind === "filter" && !filters$.some(filter => filter.id === selection.filterId)) setSelection({ kind: "all" });
  }, [taxonomy.data, pools, filters$, selection]);
  const stats = useMemo(() => computeStats(activeItems, poolOf), [activeItems, poolOf]);
  // Tasks whose agents wait for a person (approval, question) or failed: the 需要我 view and the waiting filter.
  const appliedTask = useRef<string | null>(null);
  useEffect(() => {
    const itemId = typeof params?.itemId === "string" ? params.itemId : null;
    if (!itemId || appliedTask.current === itemId || params?.view === "design" || Boolean(params?.design)) return;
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
    writePref(`project-notes.view.${host.id}`, JSON.stringify({ selection, boardLayout, filterBarOpen }));
  }, [host.id, selection, boardLayout, filterBarOpen]);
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
  // The board shows one kind at a time (tasks by default); filters.kind switches to 提示词 / 想法.
  const kind: NoteKind = filters.kind === "prompt" ? "prompt" : filters.kind === "idea" ? "idea" : "task";
  const spaceOf = useCallback((item: BoardItem) => spaceOfNote(spaceEntries, spaceMode, item), [spaceEntries, spaceMode]);
  // Rows before the filter panel narrows them: designs and Space names join the searchable text below.
  const scoped = useMemo(() => selectScopedItems({
    activeItems, trashedItems, includeTrash: filters.includeTrash, kind, selection, needsIds, filterById, poolOf,
  }), [filters.includeTrash, activeItems, trashedItems, kind, selection, needsIds, filterById, poolOf]);
  // Designs: the notes on screen (and the open sheet, even beyond the batch), read together; pressing the line opens
  // the design canvas on that note's agent.
  const sheetItem = sheet?.mode === "detail" ? allItems.find(item => itemKey(item) === sheet.key) ?? null : null;
  const designIds = useMemo(() => {
    const paramItem = typeof params?.design === "string" && params.design && typeof params?.itemId === "string" ? params.itemId : null;
    return designIdsOf(scoped, DESIGN_BATCH, sheetItem, paramItem);
  }, [scoped, sheetItem, params]);
  const designs = useDesignStatus(host.id, designIds);
  // The design gallery reads the flat library once; the view filters it by project, status and search on the client.
  const loadLibrary = useRpc(designLibraryListRpc);
  const designLibrary = useQuery({
    queryKey: ["project-notes", "design-library", "list"],
    enabled: visible,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    queryFn: () => loadLibrary({ filter: "designs" }),
  });
  const rawDesigns = designLibrary.data?.designs ?? NO_DESIGNS;
  const indexed = useMemo(() => indexItems(scoped, { spaceOf, spaceEntries, poolLabel }), [scoped, spaceOf, spaceEntries, poolLabel]);
  const searched = useMemo(() => filterSearched(indexed, needle), [indexed, needle]);
  const visibleItems = useMemo(() => filterVisibleItems(searched, filters, poolOf), [searched, filters, poolOf]);
  const kindCounts = useMemo(() => countKinds(activeItems), [activeItems]);
  // The board is the live view of the prompt library: every new or removed prompt updates the composer pill at once.
  useEffect(() => {
    if (!board.data) return;
    services?.setPromptCount?.(kindCounts.prompt);
  }, [board.data, kindCounts.prompt, services]);
  const { boardView, mobileBoard, showPool, activePoolId } = boardViewFlags({ kind, filters, compact, boardLayout, width, selection, activeFilter });
  const byStatus = useMemo(() => groupByStatus(visibleItems), [visibleItems]);
  // A task's design opens full-screen, focused on that task's design (optionally one artboard or attached report).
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
  // params: view=design opens the gallery; legacy design=1 opens it too, and with itemId opens that task's canvas.
  const designParam = typeof params?.design === "string" && params.design ? params.design : null;
  const designItem = typeof params?.itemId === "string" ? params.itemId : "";
  const paramSlug = typeof params?.slug === "string" && params.slug ? params.slug : null;
  const paramReport = typeof params?.reportId === "string" && params.reportId ? params.reportId : null;
  const paramArtboard = typeof params?.artboardId === "string" && params.artboardId ? params.artboardId : null;
  const appliedDesign = useRef<string | null>(null);
  useEffect(() => {
    const wantsView = params?.view === "design" || Boolean(designParam);
    if (!wantsView) { appliedDesign.current = null; return; }
    const token = `${params?.view ?? ""}:${designParam ?? ""}:${designItem}:${paramSlug ?? ""}:${paramReport ?? ""}:${paramArtboard ?? ""}`;
    if (appliedDesign.current === token) return;
    const direct = Boolean(designItem || paramSlug || paramReport || paramArtboard);
    if (direct && designLibrary.isPending) return;
    appliedDesign.current = token;
    setDesignView(true);
    if (designItem || paramSlug || paramReport || paramArtboard) {
      setDesignFocus({ ...(designItem ? { noteId: designItem } : {}), slug: paramSlug, reportId: paramReport, artboardId: paramArtboard });
    }
  }, [params?.view, designParam, designItem, paramSlug, paramReport, paramArtboard, designLibrary.isPending]);
  const editor = sheet?.mode === "editor" ? sheet.editor : null;
  const latestEditorItem = editor?.original ? allItems.find(item => item.id === editor.original?.id && item.projectId === editor.projectId) ?? null : null;
  const editorChangedElsewhere = Boolean(!savingEditor && !savingEditorRef.current && editor?.original && latestEditorItem && latestEditorItem.revision !== editor.original.revision);
  // A board refresh can remove the open card (another process purged it): close the empty sheet instead of keeping
  // shortcuts disabled behind a hidden dialog.
  useEffect(() => { if (sheet?.mode === "detail" && board.data && !sheetItem) { setSheet(null); setDetailStack([]); } }, [sheet, sheetItem, board.data]);
  const detailTree = sheetItem ? ancestorTree(sheetItem, allItems) : null;
  const detailChildren = sheetItem ? detailChildrenOf(sheetItem, allItems) : [];
  const editorParent = editor?.fields.parentId ? allItems.find(item => item.id === editor.fields.parentId) ?? null : null;
  const editorRepos = reposFor(editor?.fields.poolId);

  const openSection = (key: string) => setClosedSections(current => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; });
  const toggleSection = (key: string) => setClosedSections(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const openCreate = (status: TaskStatus = "todo", returnTo: string | null = null, parent: BoardItem | null = null) => {
    setOperationError(null);
    // A subtask lives in the parent's board, pool and work type; its status starts at 待办.
    if (parent) {
      const draft = subtaskDraft(parent, defaultRepoFor);
      setDetailStack(current => current.includes(itemKey(parent)) ? current : [...current, itemKey(parent)]);
      setSheet({ mode: "editor", returnTo: itemKey(parent), editor: { original: null, ...draft } });
      return;
    }
    const filedPool = kind === "task" && selection.kind === "pool" ? selection.poolId : activeFilter?.poolId ?? filters.poolId ?? null;
    const draft = rootDraft({ kind, status, filedPool, defaultProjectId, projects, defaultRepoFor });
    if (kind === "task") {
      if (filters.workType !== "all") draft.fields = { ...draft.fields, workType: filters.workType };
      if (filters.priority === "high") draft.fields = { ...draft.fields, priority: "high" };
    }
    setSheet({ mode: "editor", returnTo, editor: { original: null, ...draft } });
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
  /** Opens the card menu's 选择执行 Agent dialog to pick the Paseo Agent 配置 before starting. */
  const chooseAgent = (item: BoardItem) => { setLaunchItem(item); setLaunchOpen(true); };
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
  const commitEdit = async (projectId: string, id: string, expectedRevision: number, fields: NoteFields, returnTo: string | null) => {
    if (savingEditorRef.current) return;
    savingEditorRef.current = true;
    setSavingEditor(true);
    try {
      const result = await perform(projectId, { type: "update", id, expectedRevision, fields });
      if (!result || !mounted.current) return;
      setOperationError(null);
      setFilters({ kind: fields.kind, includeTrash: false });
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
    // A new card is organized locally at once: the title is derived when blank and attributes fill gaps. The agent
    // refines exactly those fields afterwards, so creating never waits for it.
    const draftInput: NoteFields = { ...draftFields, title: draftFields.title.trim(), ...(creating && start && !askAgent ? { status: "doing" as const } : {}) };
    const { fields, fill } = inferDraftFields({ creating, fields: draftInput, pools, knownTags });
    if (!fields.title.trim()) { setOperationError(t(creating ? "schema.bodyRequired" : "schema.titleRequired")); return; }
    if (creating) {
      if (savingEditorRef.current) return;
      savingEditorRef.current = true;
      setSavingEditor(true);
      try {
        const result = await perform(draft.projectId, { type: "create", fields, organize: fill });
        if (!result || !mounted.current) return;
        // Preserve the user's active filters, search and selection until explicitly cleared; only leave trash / switch kind.
        setFilters({ kind: fields.kind, includeTrash: false });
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
    if (draft.original!.kind === "task" && draft.original!.status !== "done" && fields.status === "done") {
      setConfirmDone({ kind: "editor", projectId: draft.projectId, id: draft.original!.id, expectedRevision: draft.original!.revision, fields, returnTo });
      return;
    }
    await commitEdit(draft.projectId, draft.original!.id, draft.original!.revision, fields, returnTo);
  };
  const resetViewFilters = useCallback(() => {
    setFilters({ poolId: null, workType: "all", priority: "all" });
    setSelection({ kind: "all" });
  }, [setFilters]);
  const openCreateRef = useRef(openCreate);
  openCreateRef.current = openCreate;
  const shortcutsBlocked = !visible || sheet !== null || confirmDone !== null || designFocus !== null || designView || exportOpen || spaceOpen || archiveTab !== null || manageOpen
    || cardMenu !== null || menuOpen || launchOpen || bindItem !== null || purgeItem !== null || quickOpen || moving !== null;
  // Web shortcuts, ignored while typing or when any modal/menu/terminal overlay is open.
  useEffect(() => {
    if (Platform?.OS !== "web" || typeof window === "undefined" || typeof window.addEventListener !== "function" || shortcutsBlocked) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        if (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable) return;
        if (typeof target.closest === "function" && target.closest('[role="dialog"], [role="menu"], .xterm, #overlay-root')) return;
      }
      if (typeof document !== "undefined" && document.querySelector?.('[data-testid="confirm-backdrop"], #overlay-root [role="dialog"], #overlay-root [aria-modal="true"], #overlay-root [role="menu"], #overlay-root [role="listbox"]')) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (event.key === "n") { event.preventDefault(); openCreateRef.current(); }
      else if (event.key === "f") { event.preventDefault(); setFilterBarOpen(value => !value); }
      else if (event.key === "Escape") resetViewFilters();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("keydown", onKey);
      }
    };
  }, [shortcutsBlocked, resetViewFilters]);
  const selectedItems = useMemo(() => selectedItemsOf(activeItems, selectedIds), [activeItems, selectedIds]);
  const toggleSelect = (id: string) => setSelectedIds(current => { const next = new Set(current ?? []); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const bulkChange = async (fields: (item: BoardItem) => Partial<NoteFields>, targets: BoardItem[] = selectedItems) => {
    if (bulkBusy || !targets.length) return;
    const done = await runBulkBoardOperations({ items: targets, perform, setBusy: setBulkBusy, operationOf: item => ({ type: "update", id: item.id, expectedRevision: item.revision, fields: fields(item) }) });
    if (done) { setSelectedIds(null); toast.show(t("library.updated", { count: done }), { variant: "success" }); }
  };
  const requestBulkDone = () => {
    if (bulkBusy) return;
    const pending = selectedItems.filter(item => item.kind === "task" && item.status !== "done");
    if (!pending.length) return;
    setConfirmDone({ kind: "bulk", items: pending });
  };
  const bulkDelete = async () => {
    if (bulkBusy || !selectedItems.length) return;
    const done = await runBulkBoardOperations({ items: selectedItems, perform, setBusy: setBulkBusy, operationOf: item => ({ type: "delete", id: item.id, expectedRevision: item.revision }) });
    if (done) { setSelectedIds(null); toast.show(t("board.trashed"), { variant: "success" }); }
  };
  const moveSelected = async (poolId: string) => {
    const items = moving;
    setMoving(null);
    if (!items?.length || bulkBusy) return;
    const done = await runBulkBoardOperations({ items, perform, setBusy: setBulkBusy, operationOf: item => ({ type: "update", id: item.id, expectedRevision: item.revision, fields: { poolId } }) });
    if (done) { setSelectedIds(null); toast.show(t("library.moved", { count: done }), { variant: "success" }); }
  };
  const openMenu = () => setMenuOpen(true);
  const view: BoardView = designView ? "design" : kind;
  const switchView = (next: BoardView) => {
    if (next === "design") {
      const projectId = selection.kind === "pool" ? selection.poolId : filters.poolId;
      setDesignView(true);
      setFilters({ poolId: projectId });
      return;
    }
    if (designView) {
      const projectId = filters.poolId;
      setSelection(projectId ? { kind: "pool", poolId: projectId } : { kind: "all" });
      setFilters({ kind: next, poolId: projectId });
    } else {
      const projectId = selection.kind === "pool" ? selection.poolId : filters.poolId;
      setFilters({ kind: next, poolId: projectId });
      setSelection(projectId ? { kind: "pool", poolId: projectId } : { kind: "all" });
    }
    setDesignView(false);
  };

  // A card opens a fresh trail; a parent/child inside the detail pushes onto it.
  const openDetail = (item: BoardItem, push = false) => {
    const key = itemKey(item);
    setOperationError(null);
    setDetailStack(current => push ? [...current, key] : [key]);
    setSheet({ mode: "detail", key });
  };

  const { restoreVersion, repairHistory, confirmPurge, actionPurge, actionEmptyTrash, startNote } = createBoardActions({
    perform, mounted, inFlight, toast, t, itemKey,
    closeDetailIfKey: key => setSheet(current => current?.mode === "detail" && current.key === key ? null : current),
    closeSheet, dropQuick, boards, purgeItem, setPurgeItem, purging, setPurging, starting, launches, orchestrate,
    queryClient, hostId: host.id, openAgent, setOperationError, setPendingKey,
  });

  const commitStatus = (item: BoardItem, next: TaskStatus) => {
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
  };
  const submitConfirmDone = async () => {
    const pending = confirmDone;
    if (!pending) return;
    setConfirmDone(null);
    if (pending.kind === "single") { commitStatus(pending.item, "done"); return; }
    if (pending.kind === "bulk") { await bulkChange(() => ({ status: "done" }), pending.items); return; }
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
      // Completing a task archives its Space/session per TaskLifecycle, so always require explicit confirmation first.
      if (item.kind === "task" && next === "done") { setConfirmDone({ kind: "single", item }); return; }
      commitStatus(item, next);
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
  const updateItem = async (item: BoardItem, fields: Partial<NoteFields>): Promise<boolean> =>
    Boolean(await perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields }, itemKey(item)));
  const detailOnOpenSpace = openWorkspace ? (workspaceId?: string) => { if (workspaceId) openWorkspace(workspaceId); } : undefined;
  const syncState = syncStateOf(board, refreshing);
  const selectionPool = activePoolId ? poolById.get(activePoolId) ?? null : null;

  return {
    board, taxonomy, mutation, refreshing, syncState, refresh, errorText, copy, setFilters,
    taxonomyData: taxonomy.data, applyTaxonomy, pools, filters, filters$, filterById, activeFilter,
    selection, setSelection, selectionPool, activePoolId, stats, needsCount: needsIds.size,
    boardLayout, setBoardLayout, compact, width, visible, kind, counts, kindCounts, activeItems, trashedItems, allItems, visibleItems, scoped, byStatus,
    boardView, mobileBoard, showPool,
    projects, repos, projectOf, projectName, poolOf, poolById, poolLabel, asProject, repoIdsFor, reposFor, defaultRepoFor, knownTags,
    search, setSearch, needle, settledSearch, clearFilters, resetViewFilters, filterBarOpen, setFilterBarOpen, confirmDone, setConfirmDone, submitConfirmDone,
    spaceEntries, spaceMode, spaceOf, spaceOpen, setSpaceOpen, spaceTarget, openSpacePanel,
    designs, designIds, designLibrary, rawDesigns, designFocus, setDesignFocus, openDesignEntry, closeDesignFocus, openDesign, openDesignArtboard, openDesignReport,
    view, designView, switchView,
    exportOpen, setExportOpen, archiveTab, setArchiveTab, menuOpen, setMenuOpen, manageOpen, setManageOpen, openMenu,
    closedSections, openSection, toggleSection,
    sheet, setSheet, sheetItem, detailStack, editor, editorParent, editorRepos, editorChangedElsewhere, latestEditorItem,
    detailTree, detailChildren, detailOnOpenSpace,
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
