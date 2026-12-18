import { t } from "../shared/text";
import { currentLanguage, joinList } from "../shared/i18n";
import { useRpc, useWorkspace, type PluginScreenProps, type PluginSurfaceProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useMemo, useRef, useState, type ElementRef, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { BOARD_FILE_LIMIT_BYTES, INBOX_PROJECT_ID, OVERVIEW_LIMIT_BYTES, readDashboardRpc, writeBoardRpc, type BoardItem, type BoardProject, type BoardSnapshot, type NoteFields, type NoteKind, type TaskStatus, type UnavailableBoard, type WriteBoardInput } from "../shared/board";
import { NoteDetail, type QuickToggle } from "./detail";
import { WideSheet } from "./wide-sheet";
import { collectTags, tagKey } from "../shared/organize";
import { EditorForm, editorFor, newFields, type Editor } from "./editor";
import { ActionMenu, Banner, Button, Chip, ChipBar, EmptyState, IconButton, SearchField, Segmented, Skeleton, Spacer, SyncStatus, Toolbar, fontSize, hairline, isDarkTheme, radius, space, toneColor, withAlpha, type MenuAction } from "./kit";
import { LaunchDialog } from "./launch";
import { orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import { inferFields } from "../shared/infer";
import { mergeDashboard, patchDashboard, pollInterval, type DashboardData } from "./sync";
import { FilterPanel, GroupHeader, KIND_ICONS, KIND_LABELS, KIND_TONES, NoteCard, NoteRow, PrimaryIconButton, STATUSES, STATUS_LABELS, STATUS_TONES, StatusGlyph, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES, workTypeOf, itemKey, statusColor, statusText, type ArchiveTab, type NoteActions } from "./ui";
import { useForeground } from "./visibility";
import { searchText } from "./search";
import type { AgentDirectory } from "./agent-directory";
import { launchEntries, primaryLaunch } from "./launch-status";
import type { QuickStore } from "./quick-store";
import { useLaunchLinks, WorkspaceBinder } from "./launch-ui";
import { DESIGN_BATCH, useDesignStatus } from "./design";
import { QuickManager, QuickStrip, isTemplate, quickChanges, quickCorrections, useQuickList, useQuickSave } from "./quick-ui";
import { quickRef, type QuickEntry } from "../shared/quick";
import { readTaxonomyRpc, writeTaxonomyRpc, type Module, type Pool, type SavedFilter, type TaxonomyOperation } from "../shared/taxonomy";
import { DesignsPanel } from "./designs";
import { OnboardingGuide } from "./onboarding";
import { ExportPanel } from "./export";
import { hasActiveFilters, matchesFilters, spaceKeyOfItem, useNotesFilters } from "./store";
import { ScopeSelect, TaxonomyManager, type ScopeSelection } from "./taxonomy";
import { ArchivePanel } from "./archive";
import { SpacePanel, notePagePill, spaceKeyForNote, spaceOfNote, useSpaceConfig, useSpacePanelQuery, type SpacePanelTarget } from "./space-panel";

/** Live copies the resident plugin keeps for the board: the agent directory and the quick prompt list. */
export interface NotesServices {
  directory: AgentDirectory;
  quick: QuickStore;
  /** Opens the host's project settings screen (the top bar's ⚙); wired by index.client.tsx. */
  openSettings?: () => void;
  /** Opens a Space workspace in Paseo; falls back to `navigation.openWorkspace`. */
  openWorkspace?: (workspaceId: string) => void;
}

const kindNoun = (kind: NoteKind) => kind === "task" ? t("board.taskNoun") : kind === "prompt" ? t("board.promptNoun") : t("board.ideaNoun");

type HostProps = PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] };
type Sheet = { mode: "detail"; key: string } | { mode: "editor"; editor: Editor; returnTo: string | null };
type Section = { key: string; title: string; items: BoardItem[]; collapsible: boolean; status?: TaskStatus; projectId?: string };
const NO_PROJECTS: BoardProject[] = [];
const NO_BOARDS: BoardSnapshot[] = [];
const NO_UNAVAILABLE: UnavailableBoard[] = [];
/** Below this width (or when the host says so) one pane at a time: lists with collapsible sections, sheets for detail. */
const COMPACT_BELOW = 560;
/** Three status columns need this much width; below it the list stays the readable fallback. */
const BOARD_MIN_WIDTH = 620;
/** Phones read what is running first; the wide board keeps the 待办 → 已完成 flow. */
const COMPACT_ORDER: TaskStatus[] = ["doing", "todo", "done"];
type ViewState = { selection: ScopeSelection; boardLayout: boolean };
/** The last place this host was left in: reopening the plugin returns there instead of to 全部任务. */
function readViewState(hostId: string): Partial<ViewState> | null {
  try {
    const raw = globalThis.localStorage?.getItem(`project-notes.view.${hostId}`);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ViewState>;
    const okSelection = value.selection && typeof value.selection === "object" && ["all", "needs", "doing", "bugs", "pool", "module", "filter"].includes(value.selection.kind);
    return { ...(okSelection ? { selection: value.selection } : {}), ...(typeof value.boardLayout === "boolean" ? { boardLayout: value.boardLayout } : {}) };
  } catch { return null; }
}
const NO_POOLS: Pool[] = [];
const NO_FILTERS: SavedFilter[] = [];
const NO_MODULES: Module[] = [];
const STATUS_RANK: Record<TaskStatus, number> = { doing: 0, todo: 1, done: 2 };
let localRequestSequence = 0;
function requestId() { return `notes-${Date.now().toString(36)}-${(++localRequestSequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }
function errorText(error: unknown) { return error instanceof Error ? error.message : t("board.operationFailed"); }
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
function unavailableText(boards: readonly UnavailableBoard[], projectName: (projectId: string) => string) {
  const named = boards.flatMap(board => board.projectId ? [t("board.quotedProject", { name: projectName(board.projectId) })] : []), unnamed = boards.length - named.length;
  const names = joinList([...named.slice(0, 3), ...(unnamed ? [t("board.removedProjects", { count: unnamed })] : [])]);
  const who = named.length > 3 ? t("board.projectOverflow", { names, count: boards.length }) : names;
  return t("board.unavailableProjects", { projects: who, reason: unavailableReason(boards) });
}

export function NotesSurface(props: PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] }) {
  return <>
    <NotesApp key={props.host.id} {...props} />
    {props.theme ? <OnboardingGuide theme={props.theme} onOpenSettings={props.services?.openSettings} /> : null}
  </>;
}

export function NotesWorkspacePanel(props: PluginWorkspacePanelProps & { services?: NotesServices }) {
  const workspace = useWorkspace(props.workspaceId, value => ({ projectId: value.projectId, name: value.projectDisplayName }));
  return <NotesApp key={props.host.id} {...props} defaultProjectId={workspace?.projectId} />;
}

/** Moves one or several tasks to a pool or module; pressing a module commits at once. */
function MoveDialog({ theme, open, count, pools, modules, onClose, onMove }: {
  theme: PluginTheme; open: boolean; count: number; pools: readonly Pool[]; modules: readonly Module[]; onClose(): void;
  onMove(poolId: string, moduleId: string | null): void;
}) {
  const { colors } = theme;
  const [poolId, setPoolId] = useState<string | null>(null);
  useEffect(() => { if (open) setPoolId(pools[0]?.id ?? null); }, [open, pools]);
  return <Modal title={t("library.moveTo", { count })} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.sm }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.moveHint")}</Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 0 }} contentContainerStyle={{ flexDirection: "row", gap: space.xs + 2 }}>
        {pools.map(pool => <Chip key={pool.id} theme={theme} label={pool.name} selected={poolId === pool.id} onPress={() => setPoolId(pool.id)} />)}
      </ScrollView>
      {poolId ? <View style={{ gap: 2 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={t("checklist.ungrouped")} onPress={() => onMove(poolId, null)} style={{ minHeight: 40, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface1 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body }}>{t("checklist.ungrouped")}</Text>
        </Pressable>
        {modules.filter(module => module.poolId === poolId).map(module => <Pressable key={module.id} accessibilityRole="button" accessibilityLabel={module.name} onPress={() => onMove(poolId, module.id)}
          style={{ minHeight: 40, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface1 }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>{module.name}</Text>
        </Pressable>)}
      </View> : null}
      <Button theme={theme} label={t("board.cancel")} onPress={onClose} />
    </Modal.Content>
  </Modal>;
}

function NotesApp(props: HostProps & { defaultProjectId?: string }) {
  const { theme, host, layout } = props;
  const loadDashboard = useRpc(readDashboardRpc);
  const queryClient = useQueryClient();
  const language = currentLanguage();
  const queryKey = useMemo(() => ["project-notes", "dashboard", host.id, language], [host.id, language]);
  const [width, setWidth] = useState(0);
  // A retained-but-inactive tab or collapsed sidebar lays this view out at zero size.
  const [collapsed, setCollapsed] = useState(false);
  const visible = useForeground() && !collapsed;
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
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width: next, height } = event.nativeEvent.layout;
    setCollapsed(next <= 0 || height <= 0);
    if (next > 0) setWidth(next);
  }, []);
  // The host's own "compact" hint also covers side panels; the measured width decides, so a desktop panel keeps the
  // three-column board unless it is genuinely phone-sized.
  const compact = width > 0 ? width < COMPACT_BELOW : layout.compact;
  return <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }} onLayout={onLayout}>
    <Board {...props} dashboard={dashboard} queryKey={queryKey} patchBoard={patchBoard} compact={compact} width={width} visible={visible} />
  </View>;
}

function Board({ theme, host, layout, navigation, dashboard: board, queryKey, patchBoard, compact, width, defaultProjectId, services, params, visible }: HostProps & {
  dashboard: UseQueryResult<DashboardData, Error>; queryKey: readonly unknown[]; patchBoard: (board: BoardSnapshot) => void; compact: boolean; width: number; defaultProjectId?: string; visible: boolean;
}) {
  const { colors } = theme;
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
  const [exportOpen, setExportOpen] = useState(false);
  const [boardLayout, setBoardLayout] = useState(initialView?.boardLayout ?? true);
  const [filterPanelOpen, setFilterPanelOpen] = useState(false);
  const [spaceOpen, setSpaceOpen] = useState(false);
  const [spaceTarget, setSpaceTarget] = useState<SpacePanelTarget | undefined>(undefined);
  const [archiveTab, setArchiveTab] = useState<ArchiveTab | null>(null);
  // Phones: one status page at a time behind three tabs, swiped or tapped.
  const [mobileStatus, setMobileStatus] = useState<TaskStatus>("doing");
  const [pagerWidth, setPagerWidth] = useState(0);
  const pagerRef = useRef<ElementRef<typeof ScrollView>>(null);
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
  // The library tree: pools and their modules. Separate from the dashboard (it changes rarely) but invalidated with it.
  const taxKey = useMemo(() => ["project-notes", "taxonomy", host.id], [host.id]);
  const loadTaxonomy = useRpc(readTaxonomyRpc);
  const saveTaxonomy = useRpc(writeTaxonomyRpc);
  const taxonomy = useQuery({ queryKey: taxKey, retry: false, staleTime: Infinity, refetchOnWindowFocus: false, queryFn: () => loadTaxonomy({}) });
  const pools = taxonomy.data?.pools ?? NO_POOLS;
  const modules = taxonomy.data?.modules ?? NO_MODULES;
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
  const spacePoll = visible ? 10_000 : false;
  useEffect(() => { if (!spacePoll) return; const timer = setInterval(() => void spacePanel.refetch(), spacePoll); return () => clearInterval(timer); }, [spacePoll, spacePanel.refetch]);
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
  const moduleById = useMemo(() => new Map(modules.map(module => [module.id, module])), [modules]);
  // A pool's bound repositories are the only choices; the first is the default. An unbound pool still gets one
  // fallback so "create and start" never opens a picker, matching the configured default.
  const reposFor = useCallback(() => repos, [repos]);
  const defaultRepoFor = useCallback((_poolId: string | null | undefined, moduleId?: string | null) => {
    const moduleRepo = moduleId ? moduleById.get(moduleId)?.repoId ?? null : null;
    if (moduleRepo && repos.some(repo => repo.id === moduleRepo)) return moduleRepo;
    return repos[0]?.id ?? null;
  }, [repos, moduleById]);
  const filterById = useMemo(() => new Map(filters$.map(filter => [filter.id, filter])), [filters$]);
  const activeFilter = selection.kind === "filter" ? filterById.get(selection.filterId) ?? null : null;
  const poolLabel = useCallback((item: BoardItem) => poolById.get(poolOf(item))?.name ?? (poolOf(item) === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject")), [poolById, poolOf]);
  const moduleLabel = useCallback((item: BoardItem) => item.moduleId ? moduleById.get(item.moduleId)?.name ?? null : null, [moduleById]);
  const asProject = useCallback((item: BoardItem): BoardProject => ({ id: poolOf(item), name: moduleLabel(item) ? `${poolLabel(item)} · ${moduleLabel(item)}` : poolLabel(item), path: "" }), [poolOf, poolLabel, moduleLabel]);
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
    if ((selection.kind === "pool" || selection.kind === "module") && !pools.some(pool => pool.id === selection.poolId)) setSelection({ kind: "all" });
    else if (selection.kind === "module" && selection.moduleId !== "__ungrouped__" && !modules.some(module => module.id === selection.moduleId)) setSelection({ kind: "pool", poolId: selection.poolId });
    else if (selection.kind === "filter" && !filters$.some(filter => filter.id === selection.filterId)) setSelection({ kind: "all" });
  }, [taxonomy.data, pools, modules, filters$, selection]);
  const stats = useMemo(() => {
    const pool = new Map<string, number>(), module = new Map<string, number>();
    let doing = 0, bugs = 0;
    for (const item of activeItems) {
      if (item.kind !== "task") continue;
      const poolId = poolOf(item);
      pool.set(poolId, (pool.get(poolId) ?? 0) + 1);
      if (item.moduleId) module.set(item.moduleId, (module.get(item.moduleId) ?? 0) + 1);
      if (item.status === "doing") doing++;
      if (workTypeOf(item) === "bug") bugs++;
    }
    return { pool, module, doing, bugs, all: [...pool.values()].reduce((sum, value) => sum + value, 0) };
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
    setSelection(item.moduleId ? { kind: "module", poolId: poolOf(item), moduleId: item.moduleId } : { kind: "pool", poolId: poolOf(item) });
    setDetailStack([itemKey(item)]);
    setSheet({ mode: "detail", key: itemKey(item) });
  }, [params, allItems, poolOf, setFilters]);
  useEffect(() => {
    try { globalThis.localStorage?.setItem(`project-notes.view.${host.id}`, JSON.stringify({ selection, boardLayout })); } catch { /* storage unavailable: the next open starts at 全部任务 */ }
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
    (!filter.moduleId || (filter.moduleId === "__ungrouped__" ? !item.moduleId : item.moduleId === filter.moduleId)) &&
    (!filter.workType || workTypeOf(item) === filter.workType) &&
    (!filter.status || item.status === filter.status);
  const inSelection = (item: BoardItem) => {
    if (kind !== "task") return true;
    if (selection.kind === "pool") return poolOf(item) === selection.poolId;
    if (selection.kind === "module") return poolOf(item) === selection.poolId && (selection.moduleId === "__ungrouped__" ? !item.moduleId : item.moduleId === selection.moduleId);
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
    return ids;
  }, [scoped, sheetItem]);
  const designs = useDesignStatus(host.id, designIds);
  const indexed = useMemo(() => scoped.map(item => {
    const space = spaceOf(item);
    const pages = spaceEntries.flatMap(entry => entry.pages).filter(page => page.itemId === item.id)
      .map(page => ({ title: null, stage: page.workflowStage ?? page.defId, status: page.stage, error: page.error }));
    const text = searchText(item, { poolName: poolLabel(item), moduleName: moduleLabel(item), spaces: space ? [space.entry.title, space.entry.key] : null, pages });
    return { item, text };
  }), [scoped, spaceOf, spaceEntries, poolLabel, moduleLabel]);
  const searched = useMemo(() => indexed.filter(entry => !needle || entry.text.includes(needle)).map(entry => entry.item), [indexed, needle]);
  const visibleItems = useMemo(() => searched.filter(item => matchesFilters(item, { ...filters, kind: "all" }, {
    hasDesign: Boolean(designs[item.id]), waiting: waitingIds.has(item.id), spaceKey: spaceKeyForNote(spaceMode, item) ?? spaceKeyOfItem(item),
  })), [searched, filters, designs, waitingIds, spaceMode]);
  const kindCounts = useMemo(() => { const result: Record<NoteKind, number> = { task: 0, prompt: 0, idea: 0 }; for (const item of activeItems) result[item.kind]++; return result; }, [activeItems]);
  const boardView = kind === "task" && !filters.includeTrash && !compact && boardLayout && width >= BOARD_MIN_WIDTH;
  // The phone keeps the same three statuses: tabs, swipeable pages, a tinted page per status.
  const mobileBoard = kind === "task" && !filters.includeTrash && compact && boardLayout;
  // Cross-cutting views say which pool a task came from; a pool or module view already says it.
  const showPool = kind === "task" && (selection.kind === "all" || selection.kind === "needs" || selection.kind === "doing" || selection.kind === "bugs" || (selection.kind === "filter" && !activeFilter?.poolId));
  const byStatus = useMemo(() => {
    const columns: Record<TaskStatus, BoardItem[]> = { todo: [], doing: [], done: [] };
    for (const item of visibleItems) columns[item.status].push(item);
    return columns;
  }, [visibleItems]);
  // Tabs and pages share one selection: tapping scrolls, swiping moves the highlight.
  const dark = isDarkTheme(theme);
  // A status colour as a light theme-adaptive wash: low alpha over the surrounding surface, so it reads as a tinted
  // panel rather than a second palette. 待办 stays neutral (surface2) like its grey dot.
  const statusWash = (status: TaskStatus, strength: number) => status === "todo" ? colors.surface2 : withAlpha(statusColor(theme, status), (dark ? 1 : 0.65) * strength);
  const jumpStatus = (status: TaskStatus) => {
    setMobileStatus(status);
    if (pagerWidth > 0) pagerRef.current?.scrollTo({ x: COMPACT_ORDER.indexOf(status) * pagerWidth, animated: true });
  };
  const statusTab = (status: TaskStatus) => {
    const selected = mobileStatus === status, tone = STATUS_TONES[status];
    return <Pressable key={status} accessibilityRole="tab" accessibilityLabel={STATUS_LABELS[status]} aria-selected={selected} onPress={() => jumpStatus(status)} hitSlop={{ top: 6, bottom: 6 }}
      style={{ flex: 1, minWidth: 0, minHeight: 40, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 1, paddingHorizontal: space.xs,
        borderRadius: radius.md, borderWidth: selected ? 1.5 : hairline, borderColor: selected ? (status === "todo" ? colors.foregroundMuted : toneColor(theme, tone, "line")) : colors.border,
        backgroundColor: statusWash(status, selected ? (dark ? 0.16 : 0.11) : (dark ? 0.07 : 0.04)), opacity: selected ? 1 : 0.9 }}>
      <StatusGlyph theme={theme} status={status} size={14} />
      <Text numberOfLines={1} style={{ color: statusText(theme, status), fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>{STATUS_LABELS[status]}</Text>
      <Text style={{ color: status === "todo" ? colors.foregroundMuted : toneColor(theme, tone), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{byStatus[status].length}</Text>
    </Pressable>;
  };
  const mobileTabs = mobileBoard ? <View accessibilityRole="tablist" accessibilityLabel={t("board.statusTabs")} style={{ flexDirection: "row", gap: space.xs, paddingHorizontal: space.md, paddingBottom: space.sm }}>{COMPACT_ORDER.map(statusTab)}</View> : null;
  // Each page is an inset panel: rounded, bordered and tinted just enough to say which column it is.
  const mobilePage = (status: TaskStatus) => <View key={status} style={{ width: pagerWidth, flexGrow: 1, minHeight: 0, paddingHorizontal: space.sm, paddingTop: space.xxs, paddingBottom: space.sm }}>
    <View style={{ flex: 1, minHeight: 0, borderRadius: radius.lg, borderWidth: hairline, borderColor: status === "todo" ? colors.border : withAlpha(statusColor(theme, status), dark ? 0.28 : 0.22),
      backgroundColor: statusWash(status, dark ? 0.07 : 0.04), overflow: "hidden" }}>
      <FlatList data={byStatus[status]} keyExtractor={itemKey} initialNumToRender={10} maxToRenderPerBatch={10} windowSize={5}
        style={{ flex: 1 }} contentContainerStyle={{ padding: space.sm, paddingBottom: space.xl, flexGrow: 1 }} ItemSeparatorComponent={() => <View style={{ height: space.sm }} />}
        renderItem={({ item }) => card(item)}
        ListEmptyComponent={<View style={{ flexGrow: 1, minHeight: 120, alignItems: "center", justifyContent: "center", gap: space.sm, borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, STATUS_TONES[status], "line") }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
          <Button theme={theme} label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} icon="Plus" size="sm" onPress={() => openCreate(status)} />
        </View>} />
    </View>
  </View>;
  // pagingEnabled snaps on web and native; scroll events keep the tab bar in step while the finger moves.
  const mobilePager = <View style={{ flex: 1, minHeight: 0 }} onLayout={event => { const next = Math.round(event.nativeEvent.layout.width); if (next !== pagerWidth) setPagerWidth(next); }}>
    {pagerWidth > 0 ? <ScrollView testID="status-pager" ref={pagerRef} horizontal pagingEnabled snapToInterval={pagerWidth} decelerationRate="fast" showsHorizontalScrollIndicator={false}
      onScroll={event => { const status = COMPACT_ORDER[Math.round(event.nativeEvent.contentOffset.x / pagerWidth)]; if (status && status !== mobileStatus) setMobileStatus(status); }} scrollEventThrottle={16}
      style={{ flex: 1 }} contentContainerStyle={{ flexDirection: "row" }}>{COMPACT_ORDER.map(mobilePage)}</ScrollView> : null}
  </View>;
  // Re-align the page after a width change (rotation, host resize) instead of leaving the old offset.
  useEffect(() => {
    if (mobileBoard && pagerWidth > 0) pagerRef.current?.scrollTo({ x: COMPACT_ORDER.indexOf(mobileStatus) * pagerWidth, animated: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the viewport width realigns the page
  }, [pagerWidth, mobileBoard]);
  const sections = useMemo<Section[]>(() => {
    if (kind === "task") return COMPACT_ORDER.map(status => ({ key: `status:${status}`, title: STATUS_LABELS[status], status, items: byStatus[status], collapsible: true }));
    return [{ key: "all", title: "", items: visibleItems, collapsible: false }];
  }, [kind, visibleItems, byStatus]);
  // A task's design opens inside this plugin's design page, focused on that task's design.
  const openDesign = useCallback((itemId: string) => {
    const design = designs[itemId] ?? null;
    if (!design) { toast.show(t("designs.noLaunch"), { variant: "error" }); return; }
    setDesignFocusNote(itemId);
    setDesignsOpen(true);
  }, [designs, toast]);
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
  const editorRepos = repos;

  const openSection = (key: string) => setClosedSections(current => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; });
  const toggleSection = (key: string) => setClosedSections(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const openCreate = (status: TaskStatus = "todo", returnTo: string | null = null, parent: BoardItem | null = null) => {
    setOperationError(null);
    // A subtask lives in the parent's board, pool, module and work type; its status starts at 待办.
    if (parent) {
      const poolId = parent.poolId ?? parent.projectId;
      const fields: NoteFields = { ...newFields("task", "todo", { poolId, moduleId: parent.moduleId ?? null, workType: parent.workType }), parentId: parent.id, repoId: parent.repoId ?? defaultRepoFor(poolId, parent.moduleId) };
      setDetailStack(current => current.includes(itemKey(parent)) ? current : [...current, itemKey(parent)]);
      setSheet({ mode: "editor", returnTo: itemKey(parent), editor: { original: null, projectId: parent.projectId, fields } });
      return;
    }
    const filedPool = kind === "task" && (selection.kind === "pool" || selection.kind === "module") ? selection.poolId : activeFilter?.poolId ?? null;
    const suggested = defaultProjectId && projects.some(project => project.id === defaultProjectId) ? defaultProjectId : INBOX_PROJECT_ID;
    const poolId = filedPool ?? (projects.some(project => project.id === suggested) ? suggested : INBOX_PROJECT_ID);
    const selectedModule = kind === "task" && selection.kind === "module" ? selection.moduleId : activeFilter?.moduleId ?? null;
    const moduleId = selectedModule && selectedModule !== "__ungrouped__" ? selectedModule : null;
    setSheet({ mode: "editor", returnTo, editor: { original: null, projectId: suggested, fields: { ...newFields(kind, status, { poolId, moduleId }), repoId: defaultRepoFor(poolId, moduleId) } } });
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
  const save = async (start = false, override?: NoteFields, askAgent = false) => {
    if (sheet?.mode !== "editor") return;
    const { editor: draft, returnTo } = sheet;
    if (!projects.some(project => project.id === draft.projectId)) { setOperationError(t("board.invalidProject")); return; }
    const creating = draft.original === null;
    const draftFields = override ? { ...draft.fields, ...override } : draft.fields;
    let fields: NoteFields = { ...draftFields, title: draftFields.title.trim(), ...(creating && start && !askAgent ? { status: "doing" as const } : {}) };
    // A new card is organized locally at once: the title is derived when blank and attributes fill gaps. The agent
    // refines exactly those fields afterwards, so creating never waits for it.
    const inferred = creating && draftFields.body.trim()
      ? inferFields({ body: draftFields.body, kind: draftFields.kind, pools, modules, knownTags })
      : null;
    const fill = { title: false, workType: false, priority: false, tags: false, pool: false, module: false };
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
      if (task && !fields.moduleId && inferred.moduleId) { fill.module = true; fields = { ...fields, moduleId: inferred.moduleId }; }
    }
    if (!fields.title.trim()) { setOperationError(t(creating ? "schema.bodyRequired" : "schema.titleRequired")); return; }
    if (creating) {
      setFilters({ kind: fields.kind, includeTrash: false });
      setSearch("");
      // A new card must be visible where it lands: clear any narrowing that would hide it.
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
          else if (created) void startNote(created);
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
  const moveSelected = async (poolId: string, moduleId: string | null) => {
    const items = moving;
    setMoving(null);
    if (!items?.length || bulkBusy) return;
    setBulkBusy(true);
    let done = 0;
    for (const item of items) {
      const result = await perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields: { poolId, moduleId } });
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
  const startNote = async (item: BoardItem) => {
    if (starting.current.has(item.id)) return;
    starting.current.add(item.id);
    setPendingKey(itemKey(item));
    try {
      setSheet(null);
      const result = await orchestrate({ launchId: `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`,
        sourceProjectId: item.projectId, itemId: item.id, projectId: item.projectId, ...(item.repoId ? { repoId: item.repoId } : {}) });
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
    poolName: poolLabel(item), moduleName: moduleLabel(item), pools, modules,
    onFiling: (poolId: string, moduleId: string | null) => actions.update(item, { poolId, moduleId }),
  });

  // ── Toolbar ────────────────────────────────────────────────────────────────────────────────────────────
  // Quiet unless something is happening: a spinner while refreshing on request, a dot while the last sync failed.
  const syncState = board.isError ? (board.data ? "stale" : "error") : refreshing ? "syncing" : null;
  const createLabel = t("board.create", { kind: kindNoun(kind) });
  const searchPlaceholder = filters.includeTrash ? t("board.searchTrash") : t("board.search", { kind: kindNoun(kind) });
  const searchField = <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={searchPlaceholder} />;
  const sync = syncState ? <SyncStatus theme={theme} state={syncState} label={syncState === "syncing" && !compact ? t("board.syncing") : undefined} /> : null;
  const activePoolId = selection.kind === "pool" || selection.kind === "module" ? selection.poolId : activeFilter?.poolId ?? null;
  const selectionPool = activePoolId ? poolById.get(activePoolId) ?? null : null;
  const selectionModule = selection.kind === "module" ? moduleById.get(selection.moduleId) ?? null : null;
  const title = activeFilter ? activeFilter.name
    : selection.kind === "needs" ? t("library.needs") : selection.kind === "bugs" ? t("library.bugs")
      : selection.kind === "module" && selection.moduleId === "__ungrouped__" ? t("checklist.ungrouped")
        : selectionModule ? selectionModule.name : selectionPool ? selectionPool.name : t("library.all");
  const openSpacePanel = (target?: SpacePanelTarget) => { setSpaceTarget(target); setSpaceOpen(true); };
  const openSettings = () => {
    if (services?.openSettings) services.openSettings();
    else toast.show(t("boardShell.settingsUnavailable"), { variant: "success" });
  };
  const viewSegmented = <Segmented theme={theme} size="sm" value={boardLayout ? "board" : "list"} accessibilityLabel={t("boardShell.viewLabel")}
    onChange={value => setBoardLayout(value === "board")}
    options={[
      { value: "board", label: t("boardShell.viewBoard") },
      { value: "list", label: t("boardShell.viewList") },
    ]} />;
  const scopeSelect = <ScopeSelect theme={theme} compact={compact} disabled={!taxonomy.data} pools={pools} modules={modules} filters={filters$}
    stats={{ ...stats, pool: stats.pool, module: stats.module }} needsCount={needsIds.size} value={kind === "task" ? selection : { kind: "all" }}
    onChange={next => { setSelection(next); if (kind !== "task") setFilters({ kind: "task" }); }} onManage={() => setManageOpen(true)} />;
  const filterButton = <IconButton theme={theme} icon="Filter" label={t("library.filters")} active={filterPanelOpen || hasActiveFilters(filters)} badge={hasActiveFilters(filters)}
    onPress={() => setFilterPanelOpen(value => !value)} />;
  const settingsButton = <IconButton theme={theme} icon="Settings" label={t("boardShell.projectSettings")} onPress={openSettings} />;
  const kindSegmented = <Segmented theme={theme} size="sm" value={filters.kind} accessibilityLabel={t("boardShell.kindLabel")}
    options={[
      { value: "task", label: t("board.taskNoun") },
      { value: "prompt", label: t("library.prompts") },
      { value: "idea", label: t("library.ideas") },
    ]} onChange={kind => { setFilters({ kind }); setSelection({ kind: "all" }); }} />;
  const designsButton = <Button theme={theme} label={t("board.designLibrary")} icon="Library" size="sm" variant={designsOpen ? "primary" : "secondary"} onPress={() => { setDesignFocusNote(null); setDesignsOpen(true); }} />;
  const create = compact ? <PrimaryIconButton theme={theme} icon="Plus" label={createLabel} disabled={!board.data} onPress={() => openCreate()} />
    : <Button theme={theme} label={createLabel} icon="Plus" variant="primary" disabled={!board.data} onPress={() => openCreate()} />;
  const more = <IconButton theme={theme} icon="Ellipsis" label={t("board.more")} onPress={openMenu} />;
  const toolbar = compact ? <Toolbar theme={theme} border={false}>
    <View style={{ flex: 1, minWidth: 0 }}>{searchField}</View>
    <Spacer />{sync}{filterButton}{more}
  </Toolbar> : <Toolbar theme={theme}>
    {width >= 900 ? designsButton : null}
    {scopeSelect}
    <View style={{ flexBasis: 200, flexShrink: 1, minWidth: 130 }}>{searchField}</View>
    <Spacer />
    {viewSegmented}
    {kindSegmented}
    {filterButton}
    {settingsButton}
    {sync}{create}{more}
  </Toolbar>;
  const doneCount = activeItems.filter(item => item.kind === "task" && item.status === "done").length;
  const menuActions: MenuAction[] = [
    ...(compact ? [
      { key: "kind-task", section: t("board.sectionContent"), label: t("board.taskNoun"), icon: "ListChecks", hint: t("boardShell.kindCount", { count: kindCounts.task }), onPress: () => { setFilters({ kind: "task" }); setSelection({ kind: "all" }); } },
      { key: "kind-prompt", section: t("board.sectionContent"), label: t("library.prompts"), icon: "Quote", hint: t("boardShell.kindCount", { count: kindCounts.prompt }), onPress: () => { setFilters({ kind: "prompt" }); setSelection({ kind: "all" }); } },
      { key: "kind-idea", section: t("board.sectionContent"), label: t("library.ideas"), icon: "Lightbulb", hint: t("boardShell.kindCount", { count: kindCounts.idea }), onPress: () => { setFilters({ kind: "idea" }); setSelection({ kind: "all" }); } },
    ] : []),
    ...(compact ? [{ key: "settings", section: t("board.sectionOther"), label: t("boardShell.projectSettings"), icon: "Settings", onPress: openSettings }] : []),
    { key: "manage", section: t("board.sectionManage"), label: t("library.manage"), icon: "FolderTree", onPress: () => setManageOpen(true) },
    ...(spaceEntries.length ? [{ key: "space-panel", section: t("board.sectionManage"), label: t("boardShell.spacePanel"), icon: "LayoutGrid", hint: t("boardShell.spaceCount", { count: spaceEntries.length }), onPress: () => openSpacePanel(undefined) }] : []),
    { key: "archive", section: t("board.sectionArchive"), label: t("board.completed"), icon: "Archive", hint: t("boardShell.kindCount", { count: doneCount }), onPress: () => setArchiveTab("done") },
    { key: "trash", section: t("board.sectionArchive"), label: t("board.trash"), icon: "Trash2", tone: "red", hint: trashedItems.length ? t("board.recoverableCount", { count: trashedItems.length }) : t("board.empty"), onPress: () => setArchiveTab("trash") },
    ...(width < 900 ? [{ key: "designs", section: t("board.sectionShare"), label: t("board.designLibrary"), icon: "Library", onPress: () => { setDesignFocusNote(null); setDesignsOpen(true); } }] : []),
    { key: "export", section: t("board.sectionShare"), label: t("board.export"), icon: "Share2", onPress: () => setExportOpen(true) },
    { key: "select", section: t("board.sectionOther"), label: selectedIds ? t("library.cancelSelect") : t("library.select"), icon: "CheckSquare", onPress: () => setSelectedIds(current => current ? null : new Set()) },
  ];

  // ── Content ────────────────────────────────────────────────────────────────────────────────────────────
  const empty = () => {
    // Notes that exist but are too large to show must not read as an empty project.
    if (!needle && hasActiveFilters(filters)) {
      return <EmptyState theme={theme} icon="Filter" tone="violet" title={t("boardShell.emptyFiltered")}
        action={{ label: t("filters.clearAll"), onPress: clearFilters }} />;
    }
    if (activeFilter) return <EmptyState theme={theme} icon="Filter" tone="violet" title={t("board.emptyFilter", { name: activeFilter.name })}
      action={{ label: t("library.editFilter"), icon: "Pencil", onPress: () => setFilterPanelOpen(true) }} />;
    if (needle) return <EmptyState theme={theme} icon="Search" tone={KIND_TONES[kind]} title={t("boardShell.noMatchesFiltered", { query: search.trim() })}
      action={{ label: t("filters.clearAll"), onPress: () => { setSearch(""); clearFilters(); } }} />;
    return <EmptyState theme={theme} icon={KIND_ICONS[kind]} tone={KIND_TONES[kind]} title={t("board.noKind", { kind: kindNoun(kind) })} action={{ label: createLabel, icon: "Plus", onPress: () => openCreate() }} />;
  };
  // One card: page pill (stage · state) + Space tag; pressing the tag opens the Space panel on that Space.
  const card = (item: BoardItem) => {
    const space = spaceOf(item);
    return <NoteCard theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === itemKey(item)} actions={actions} launches={launches} compact={compact} hasLaunch={(launches?.records(item.id)?.length ?? 0) > 0}
      design={designs[item.id] ?? null} onOpenDesign={openDesign} pagePill={notePagePill(space, item.id)}
      spaceTitle={space ? space.entry.title || space.entry.key : null} onOpenSpace={space ? () => openSpacePanel({ key: space.entry.key }) : undefined}
      selectable={selectedIds !== null} selected={selectedIds?.has(item.id)} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />;
  };
  const row = (item: BoardItem) => {
    const space = spaceOf(item);
    return <NoteRow key={itemKey(item)} theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === itemKey(item)} actions={actions} launches={launches}
      design={designs[item.id] ?? null} onOpenDesign={openDesign} spaceTitle={space ? space.entry.title || space.entry.key : null} onOpenSpace={space ? () => openSpacePanel({ key: space.entry.key }) : undefined}
      selectable={selectedIds !== null} selected={selectedIds?.has(item.id)} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />;
  };
  type ListEntry = { key: string; item: BoardItem } | { key: string; section: Section; open: boolean } | { key: string; empty: true };
  const listEntries = useMemo<ListEntry[]>(() => sections.flatMap(section => {
    const open = !section.collapsible || Boolean(needle) || !closedSections.has(section.key);
    const entries: ListEntry[] = section.title ? [{ key: `head:${section.key}`, section, open }] : [];
    if (open) entries.push(...section.items.map(item => ({ key: itemKey(item), item })));
    if (open && section.collapsible && !section.items.length) entries.push({ key: `empty:${section.key}`, empty: true });
    return entries;
  }), [sections, needle, closedSections]);
  const list = <FlatList data={listEntries} keyExtractor={entry => entry.key} initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5}
    style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.xs, paddingBottom: compact ? 72 : space.xxl }}
    renderItem={({ item: entry }) => {
      if ("item" in entry) return row(entry.item);
      if ("empty" in entry) return <Text style={{ paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.sm, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>;
      const { section, open } = entry;
      return <GroupHeader theme={theme} title={section.title} count={section.items.length} open={open} onToggle={section.collapsible && !needle ? () => toggleSection(section.key) : undefined}
        leading={section.status ? <StatusGlyph theme={theme} status={section.status} size={14} /> : section.projectId ? <Icon name="Folder" size={14} color={colors.foregroundMuted} /> : undefined}
        color={section.status ? statusText(theme, section.status) : section.projectId ? colors.foreground : undefined} />;
    }} />;
  // Column heads carry the status color: glyph, name and count, over a rule in the same color.
  const column = (status: TaskStatus) => <View key={status} style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 40, paddingLeft: space.xs }}>
      <StatusGlyph theme={theme} status={status} size={14} />
      <Text style={{ color: statusText(theme, status), fontSize: fontSize.small, fontWeight: "600" }}>{STATUS_LABELS[status]}</Text>
      <Text style={{ color: status === "todo" ? colors.foregroundMuted : statusText(theme, status), fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{byStatus[status].length}</Text>
      <Spacer />
      <IconButton theme={theme} icon="Plus" size="sm" label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} disabled={!board.data} onPress={() => openCreate(status)} />
    </View>
    <View style={{ height: 2, marginBottom: space.sm, borderRadius: 1, backgroundColor: status === "todo" ? colors.border : statusColor(theme, status) }} />
    <FlatList data={byStatus[status]} keyExtractor={itemKey} initialNumToRender={10} maxToRenderPerBatch={10} windowSize={5}
      style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space.xl }} ItemSeparatorComponent={() => <View style={{ height: space.sm }} />}
      renderItem={({ item }) => card(item)}
      ListEmptyComponent={<View style={{ minHeight: 64, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, STATUS_TONES[status], "line") }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
      </View>} />
  </View>;
  let content: ReactNode;
  if (board.isPending) content = boardView ? <View style={{ flex: 1, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: 50 }}>{STATUSES.map(status => <View key={status} style={{ flex: 1 }}><Skeleton theme={theme} rows={3} /></View>)}</View> : <Skeleton theme={theme} rows={6} />;
  else if (!board.data) content = <EmptyState theme={theme} icon="CloudOff" tone="danger" title={t("board.readFailed")} message={errorText(board.error)} action={{ label: t("board.retry"), icon: "RefreshCw", onPress: () => void refresh() }} />;
  else if (mobileBoard) content = mobilePager;
  else if (!visibleItems.length) content = <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingBottom: space.xxl }}>{empty()}</ScrollView>;
  else if (boardView) content = <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: space.md, paddingHorizontal: space.md }}>{STATUSES.map(column)}</View>;
  else content = list;

  const createHere = selection.kind === "module" ? selectionModule?.name : selection.kind === "pool" ? selectionPool?.name : activeFilter?.poolId ? poolById.get(activeFilter.poolId)?.name ?? null : null;
  const sheetTitle = sheet?.mode === "editor" ? (sheet.editor.original ? t("board.edit", { kind: kindNoun(sheet.editor.fields.kind) })
    : sheet.editor.fields.kind === "task" && createHere ? t("editor.newIn", { name: createHere }) : t("board.create", { kind: kindNoun(sheet.editor.fields.kind) }))
    : sheetItem ? (sheetItem.deletedAt ? t("board.trashDetail", { kind: KIND_LABELS[sheetItem.kind] }) : t("board.detail", { kind: KIND_LABELS[sheetItem.kind] })) : "";
  const sheetSpace = sheetItem ? spaceOf(sheetItem) : undefined;
  const detailSpace = sheetSpace ? { title: sheetSpace.entry.title || sheetSpace.entry.key, workspaceId: sheetSpace.entry.workspaceId, isolation: sheetSpace.entry.isolation, running: sheetSpace.running, queued: sheetSpace.queued } : null;
  const detailSpacePages = sheetSpace && sheetItem ? sheetSpace.pages.filter(page => page.itemId === sheetItem.id) : [];
  const detailOnOpenSpace = openWorkspace ? (workspaceId?: string) => { if (workspaceId) openWorkspace(workspaceId); } : undefined;
  const spaceFilterOptions = spaceEntries.map(entry => ({ key: entry.entry.key, title: entry.entry.title || entry.entry.key }));
  const tagsInScope = collectTags(scoped).map(entry => entry.tag);
  return <View style={{ flex: 1, minHeight: 0 }}>
    {toolbar}
    {mobileTabs}
    <ChipBar theme={theme} border>
      {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} tone={WORK_TYPE_TONES[type]}
        selected={filters.workType === type} onPress={() => setFilters({ workType: filters.workType === type ? "all" : type })} testID={`quick-worktype-${type}`} />)}
      <Chip theme={theme} label={t("ui.priority")} tone="danger" selected={filters.priority === "high"}
        onPress={() => setFilters({ priority: filters.priority === "high" ? "all" : "high" })} testID="quick-priority-high" />
      {STATUSES.map(status => <Chip key={status} theme={theme} label={STATUS_LABELS[status]}
        selected={filters.status === status} onPress={() => setFilters({ status: filters.status === status ? "all" : status })} testID={`quick-status-${status}`} />)}
      <Chip theme={theme} label={t("filters.waiting")} selected={filters.waiting} onPress={() => setFilters({ waiting: !filters.waiting })} testID="quick-waiting" />
      <Chip theme={theme} label={t("filters.hasDesign")} selected={filters.hasDesign} onPress={() => setFilters({ hasDesign: !filters.hasDesign })} testID="quick-has-design" />
      <Chip theme={theme} label={t("filters.dueOverdue")} selected={filters.due === "overdue"} onPress={() => setFilters({ due: filters.due === "overdue" ? "all" : "overdue" })} testID="quick-due-overdue" />
      {hasActiveFilters(filters) ? <Chip theme={theme} label={t("filters.clearAll")} selected onPress={clearFilters} testID="quick-clear" /> : null}
      <Chip theme={theme} label={t("library.filters")} icon="Filter" selected={filterPanelOpen} onPress={() => setFilterPanelOpen(value => !value)} testID="quick-more" />
    </ChipBar>
    {filterPanelOpen ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
      <FilterPanel theme={theme} spaces={spaceFilterOptions} tags={tagsInScope} />
    </View> : null}
    {selectedIds ? <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ height: 48, flexGrow: 0, flexShrink: 0, borderTopWidth: hairline, borderBottomWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("library.selectedCount", { count: selectedItems.length })}</Text>
      <Button theme={theme} label={t("library.selectAll")} size="sm" variant="ghost" onPress={() => setSelectedIds(new Set(visibleItems.map(item => item.id)))} />
      <Button theme={theme} label={t("library.moveToShort")} icon="FolderInput" size="sm" disabled={!selectedItems.length || bulkBusy} onPress={() => setMoving(selectedItems)} />
      {(["todo", "doing"] as const).map(status => <Button key={status} theme={theme} label={STATUS_LABELS[status]} size="sm" disabled={!selectedItems.length || bulkBusy} onPress={() => void bulkChange(() => ({ status }))} />)}
      <Button theme={theme} label={t("library.archiveDone")} icon="Check" size="sm" disabled={!selectedItems.length || bulkBusy} onPress={() => void bulkChange(() => ({ status: "done" }))} />
      <Button theme={theme} label={t("library.cancelSelect")} size="sm" variant="ghost" onPress={() => setSelectedIds(null)} />
    </ScrollView> : null}
    {operationError && !sheet ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /></View> : null}
    {board.isError && board.data ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={t("board.syncInterrupted")} action={{ label: t("board.retry"), onPress: () => void refresh() }} /></View> : null}
    {unavailable.length > 0 ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={unavailableText(unavailable, projectName)} /></View> : null}
    {services && kind === "prompt" && !filters.includeTrash ? <QuickStrip theme={theme} entries={quickList} compact={compact} onManage={() => { setQuickError(null); setQuickOpen(true); }} /> : null}
    <View style={{ flex: 1, minHeight: 0 }}>{content}</View>

    {compact && board.data ? <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface1 }}>
      <Button theme={theme} label={createLabel} icon="Plus" variant="primary" grow disabled={!board.data} onPress={() => openCreate()} />
    </View> : null}

    <Modal title={sheetTitle} open={sheet !== null && sheet.mode === "editor"} onOpenChange={open => { if (!open) dismissSheet(); }}>
      {/* The editor bounds its own scrolling so 保存 stays pinned. */}
      <Modal.Content scrollable={!editor} contentContainerStyle={editor ? { padding: 0, gap: 0 } : { padding: space.xl, gap: space.lg }}>
        {editor ? <EditorForm theme={theme} hostId={host.id} editor={editor} projectName={projectOf(editor.projectId)?.name ?? editor.projectId} parentTitle={editorParent?.title ?? null} busy={mutation.isPending} compact={compact} error={operationError} changedElsewhere={editorChangedElsewhere}
          pools={pools} modules={modules} repos={editorRepos} knownTags={knownTags} onFiling={(poolId, moduleId) => updateDraft({ poolId, moduleId, repoId: defaultRepoFor(poolId, moduleId) })} onManage={() => setManageOpen(true)} defaultRepo={defaultRepoFor}
          onCancel={cancelEditor} onSave={fields => void save(false, fields)} onStart={fields => void save(true, fields)} onChooseAgent={fields => void startWithAgent(fields)} onCopyDraft={fields => void copy(`${fields.title}\n\n${fields.body}`.trim())}
          onLoadLatest={() => { if (latestEditorItem) setSheet(current => current?.mode === "editor" ? { ...current, editor: editorFor(latestEditorItem) } : current); }} /> : null}
      </Modal.Content>
    </Modal>
    <WideSheet theme={theme} title={sheetTitle} open={sheet?.mode === "detail" && sheetItem !== null && !compact} onClose={dismissSheet}>
      {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
      {sheet?.mode === "detail" && sheetItem ? <NoteDetail key={itemKey(sheetItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); setPurgeItem(sheetItem); }} item={sheetItem} project={projectOf(sheetItem.projectId)} actions={actions} busy={pendingKey === itemKey(sheetItem) || quickBusy} compact={compact} onRestoreVersion={revision => restoreVersion(sheetItem, revision)} onRepairHistory={revision => repairHistory(sheetItem, revision)} quick={quickFor(sheetItem)} launches={launches} design={designs[sheetItem.id] ?? null} onOpenDesign={() => openDesign(sheetItem.id)} {...filing(sheetItem)}
        parentChain={detailTree?.chain} parentMissing={detailTree?.missing} parentMore={detailTree?.more} children={detailChildren}
        onBindWorkspace={() => setBindItem(sheetItem)} onUnbindWorkspace={launchId => void unbindWorkspaceFrom(launchId)}
        onOpenItem={target => openDetail(target, true)} onCreateChild={() => openCreate("todo", itemKey(sheetItem), sheetItem)} onChooseAgent={sheetItem.deletedAt ? undefined : () => chooseAgentFromDetail(sheetItem)}
        onOpenSession={openAgent} onOpenSettings={openSettings} spaceInfo={detailSpace} spacePages={detailSpacePages} concurrent={spaceConfig?.concurrent} onOpenSpace={detailOnOpenSpace} /> : null}
    </WideSheet>
    <ActionMenu theme={theme} title={t("board.more")} open={menuOpen} onClose={() => setMenuOpen(false)} actions={menuActions} />
    <DesignsPanel theme={theme} open={designsOpen} direct={designFocusNote !== null} focusNoteId={designFocusNote} openAgent={openAgent} onClose={() => { setDesignsOpen(false); setDesignFocusNote(null); }} />
    <ExportPanel theme={theme} open={exportOpen} onClose={() => setExportOpen(false)} />
    <SpacePanel theme={theme} hostId={host.id} open={spaceOpen} onClose={() => setSpaceOpen(false)}
      initialKey={spaceTarget?.key ?? null} initialWorkspaceId={spaceTarget?.workspaceId ?? null}
      onOpenTask={itemId => { const item = allItems.find(entry => entry.id === itemId); if (item) openDetail(item); }}
      onOpenSpace={openWorkspace} onOpenSession={openAgent} onOpenDesign={openDesign} />
    <ArchivePanel theme={theme} hostId={host.id} open={archiveTab !== null} onClose={() => setArchiveTab(null)} initialTab={archiveTab ?? "done"}
      items={allItems} poolLabel={poolLabel} moduleLabel={moduleLabel} actions={actions} busyKey={pendingKey} launches={launches}
      onOpenDesign={openDesign} onPurge={item => void actionPurge(item)} onOpenItem={item => openDetail(item)} onEmptyTrash={() => void actionEmptyTrash()} />
    <TaxonomyManager theme={theme} hostId={host.id} open={manageOpen} onClose={() => { setManageOpen(false); setOperationError(null); }} pools={pools} modules={modules} repos={repos} stats={stats} apply={applyTaxonomy}
      error={operationError} onDismiss={() => setOperationError(null)} onOpenSpace={openWorkspace} />
    {services ? <QuickManager theme={theme} open={quickOpen} onClose={() => { setQuickOpen(false); setQuickError(null); }} entries={quickList} find={quickNote} busy={quickBusy} error={quickError}
      onMove={(entry, delta) => void changeQuick(quickChanges.move(quickRef(entry), delta))} onRemove={entry => void changeQuick(quickChanges.remove([quickRef(entry)]), t("board.quickRemoved"))} /> : null}
    {launchItem ? <LaunchDialog key={`${host.id}:${itemKey(launchItem)}`} theme={theme} host={host} layout={{ ...layout, compact }} navigation={navigation}
      repoIds={repos.map(repo => repo.id)} defaultRepoId={launchItem.repoId ?? defaultRepoFor(launchItem.poolId ?? launchItem.projectId, launchItem.moduleId)}
      item={allItems.find(item => itemKey(item) === itemKey(launchItem)) ?? launchItem} open={launchOpen} onOpenChange={closeLaunch} /> : null}
    {compact && sheet?.mode === "detail" && sheetItem ? <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 30, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
        <IconButton theme={theme} icon="ChevronLeft" label={t("board.backToNotes")} onPress={backFromDetail} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{sheetTitle}</Text>
        <IconButton theme={theme} icon="Pencil" label={t("detail.edit")} disabled={pendingKey === itemKey(sheetItem) || quickBusy} onPress={() => actions.edit(sheetItem)} />
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, paddingBottom: 120 }}>
        {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
        <NoteDetail key={itemKey(sheetItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); void actionPurge(sheetItem); }} item={sheetItem} project={projectOf(sheetItem.projectId)} actions={actions} busy={pendingKey === itemKey(sheetItem) || quickBusy} compact primaryFooter
          onRestoreVersion={revision => restoreVersion(sheetItem, revision)} onRepairHistory={revision => repairHistory(sheetItem, revision)} quick={quickFor(sheetItem)} launches={launches} design={designs[sheetItem.id] ?? null} onOpenDesign={() => openDesign(sheetItem.id)} hideStart hideEdit {...filing(sheetItem)}
          parentChain={detailTree?.chain} parentMissing={detailTree?.missing} parentMore={detailTree?.more} children={detailChildren}
          onBindWorkspace={() => setBindItem(sheetItem)} onUnbindWorkspace={launchId => void unbindWorkspaceFrom(launchId)}
          onOpenItem={target => openDetail(target, true)} onCreateChild={() => openCreate("todo", itemKey(sheetItem), sheetItem)} onChooseAgent={sheetItem.deletedAt ? undefined : () => chooseAgentFromDetail(sheetItem)}
          onOpenSession={openAgent} onOpenSettings={openSettings} spaceInfo={detailSpace} spacePages={detailSpacePages} concurrent={spaceConfig?.concurrent} onOpenSpace={detailOnOpenSpace} />
      </ScrollView>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, flexDirection: "row", gap: space.sm, padding: space.md, backgroundColor: colors.surface1, borderTopWidth: hairline, borderTopColor: colors.border }}>
        {sheetItem.deletedAt ? <Button theme={theme} label={t("detail.restore")} icon="RotateCcw" grow onPress={() => actions.restore(sheetItem)} />
          : sheetItem.kind === "task" ? <Button theme={theme} variant="primary" icon={sheetItem.status === "done" ? "RotateCcw" : "Check"} label={sheetItem.status === "done" ? t("library.doing") : STATUS_LABELS.done} grow busy={pendingKey === itemKey(sheetItem) || quickBusy}
            onPress={() => actions.status(sheetItem, sheetItem.status === "done" ? "todo" : "done")} /> : null}
        {!sheetItem.deletedAt ? <Button theme={theme} label={sheetItem.kind === "task" && sheetItem.projectId !== INBOX_PROJECT_ID ? t("detail.orchestrate") : t("detail.start")}
          icon="Play" variant={sheetItem.kind === "task" ? "secondary" : "primary"} grow busy={pendingKey === itemKey(sheetItem)} onPress={() => actions.start(sheetItem)} /> : null}
      </View>
    </View> : null}
    <Modal title={t("board.purgeNote")} open={purgeItem !== null} onOpenChange={open => { if (!open && !purging) setPurgeItem(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
        <Banner theme={theme} tone="danger" message={purgeItem ? t("board.purgeWarning", { title: purgeItem.title }) : ""} />
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button theme={theme} label={t("board.cancel")} disabled={purging} grow onPress={() => setPurgeItem(null)} />
          <Button theme={theme} label={t("board.confirmPurge")} icon="Trash2" tone="danger" variant="secondary" busy={purging} grow onPress={() => void confirmPurge()} />
        </View>
      </Modal.Content>
    </Modal>
    <WorkspaceBinder theme={theme} hostId={host.id} item={bindItem} open={bindItem !== null} onOpenChange={open => { if (!open) setBindItem(null); }} />
    <MoveDialog theme={theme} open={moving !== null} count={moving?.length ?? 0} pools={pools} modules={modules} onClose={() => setMoving(null)} onMove={(poolId, moduleId) => void moveSelected(poolId, moduleId)} />
    <ActionMenu theme={theme} title={cardMenu?.title ?? ""} open={cardMenu !== null} onClose={() => setCardMenu(null)} actions={cardMenu ? [
      { key: "open", label: t("library.openTask"), icon: "Maximize2", onPress: () => actions.open(cardMenu) },
      ...(cardMenu.kind === "task" && cardMenu.deletedAt === null ? [{ key: "child", section: t("board.sectionContent"), label: t("detail.newChild"), icon: "Layers", onPress: () => openCreate("todo", itemKey(cardMenu), cardMenu) }] : []),
      { key: "edit", section: t("board.sectionContent"), label: t("detail.edit"), icon: "Pencil", onPress: () => setSheet({ mode: "editor", editor: editorFor(cardMenu), returnTo: null }) },
      { key: "move", section: t("board.sectionView"), label: t("detail.move"), icon: "FolderInput", onPress: () => setMoving([cardMenu]) },
      { key: "pin", section: t("board.sectionManage"), label: cardMenu.pinned ? t("detail.pinned") : t("detail.pin"), icon: "Pin", onPress: () => actions.update(cardMenu, { pinned: !cardMenu.pinned }) },
      { key: "priority", section: t("board.sectionManage"), label: cardMenu.priority === "high" ? t("detail.priority") : t("detail.markPriority"), icon: "Flag", onPress: () => actions.update(cardMenu, { priority: cardMenu.priority === "high" ? "normal" : "high" }) },
      ...(cardMenu.deletedAt === null ? [{ key: "launch", section: t("board.sectionManage"), label: t("launchUi.settings"), icon: "Settings2", onPress: () => chooseAgent(cardMenu) }] : []),
      { key: "delete", section: t("board.sectionManage"), label: cardMenu.deletedAt === null ? t("detail.delete") : t("detail.restore"), icon: cardMenu.deletedAt === null ? "Trash2" : "RotateCcw", tone: cardMenu.deletedAt === null ? "danger" : undefined,
        onPress: () => { if (cardMenu.deletedAt === null) actions.remove(cardMenu); else actions.restore(cardMenu); } },
    ] : []} />
  </View>;
}
