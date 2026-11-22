import { t } from "../shared/text";
import { currentLanguage, joinList } from "../shared/i18n";
import { useRpc, useWorkspace, type PluginScreenProps, type PluginSurfaceProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, TextInput, View, type LayoutChangeEvent } from "react-native";
import { BOARD_FILE_LIMIT_BYTES, INBOX_PROJECT_ID, OVERVIEW_LIMIT_BYTES, readDashboardRpc, writeBoardRpc, type BoardItem, type BoardProject, type BoardSnapshot, type NoteKind, type TaskStatus, type UnavailableBoard, type WriteBoardInput } from "../shared/board";
import { NoteDetail, type QuickToggle } from "./detail";
import { ProjexDialog } from "./projex-ui";
import { DUE_FILTERS, collectTags, matchesDue, tagKey, type DueFilter } from "../shared/organize";
import { EditorForm, editorFor, newFields, type Editor } from "./editor";
import { ActionMenu, Banner, Button, Chip, EmptyState, IconButton, SearchField, Segmented, Skeleton, Spacer, SplitView, SyncStatus, Toolbar, fontSize, hairline, radius, relativeTime, space, toneColor, type MenuAction } from "./kit";
import { LaunchDialog } from "./launch";
import { ProjectList } from "./projects";
import { mergeDashboard, patchDashboard, pollInterval, type DashboardData } from "./sync";
import { GroupHeader, KIND_ICONS, KIND_LABELS, KIND_TONES, NoteCard, NoteRow, PrimaryIconButton, STATUSES, STATUS_LABELS, STATUS_TONES, StatusGlyph, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES, workTypeOf, itemKey, statusColor, statusText, type NoteActions } from "./ui";
import { useForeground } from "./visibility";
import { searchText } from "./search";
import type { AgentDirectory } from "./agent-directory";
import { launchEntries, primaryLaunch } from "./launch-status";
import type { QuickStore } from "./quick-store";
import { useLaunchLinks } from "./launch-ui";
import { QuickManager, QuickStrip, isTemplate, quickChanges, quickCorrections, useQuickList, useQuickSave } from "./quick-ui";
import { quickRef, type QuickEntry } from "../shared/quick";
import { readTaxonomyRpc, writeTaxonomyRpc, type Module, type Pool, type Taxonomy, type TaxonomyOperation } from "../shared/taxonomy";

/** Live copies the resident plugin keeps for the board: the agent directory and the quick prompt list. */
export interface NotesServices { directory: AgentDirectory; quick: QuickStore }

const kindNoun = (kind: NoteKind) => kind === "task" ? t("board.taskNoun") : kind === "prompt" ? t("board.promptNoun") : t("board.ideaNoun");

type HostProps = PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] };
type Sheet = { mode: "detail"; key: string } | { mode: "editor"; editor: Editor; returnTo: string | null };
type Section = { key: string; title: string; items: BoardItem[]; collapsible: boolean; status?: TaskStatus; projectId?: string };
type Selection = { kind: "all" } | { kind: "needs" } | { kind: "doing" } | { kind: "bugs" } | { kind: "pool"; poolId: string } | { kind: "module"; poolId: string; moduleId: string };
const NO_PROJECTS: BoardProject[] = [];
const NO_BOARDS: BoardSnapshot[] = [];
const NO_UNAVAILABLE: UnavailableBoard[] = [];
/** Below this width (or when the host says so) one pane at a time: lists with collapsible sections, sheets for detail. */
const COMPACT_BELOW = 760;
/** Phones read what is running first; the wide board keeps the 待办 → 已完成 flow. */
const COMPACT_ORDER: TaskStatus[] = ["doing", "todo", "done"];
const NO_POOLS: Pool[] = [];
const NO_MODULES: Module[] = [];
const STATUS_RANK: Record<TaskStatus, number> = { doing: 0, todo: 1, done: 2 };
let localRequestSequence = 0;
function requestId() { return `notes-${Date.now().toString(36)}-${(++localRequestSequence).toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }
function errorText(error: unknown) { return error instanceof Error ? error.message : t("board.operationFailed"); }
function compareItems(a: BoardItem, b: BoardItem) { return Number(b.pinned) - Number(a.pinned) || Number(b.priority === "high") - Number(a.priority === "high") || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id); }
function byDeletion(a: BoardItem, b: BoardItem) { return (b.deletedAt ?? "").localeCompare(a.deletedAt ?? "") || compareItems(a, b); }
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

export function NotesSurface(props: PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] }) { return <NotesApp key={props.host.id} {...props} />; }

export function NotesWorkspacePanel(props: PluginWorkspacePanelProps & { services?: NotesServices }) {
  const workspace = useWorkspace(props.workspaceId, value => ({ projectId: value.projectId, name: value.projectDisplayName }));
  return <NotesApp key={props.host.id} {...props} defaultProjectId={workspace?.projectId} />;
}

type RailProps = {
  theme: PluginTheme; pools: readonly Pool[]; modules: readonly Module[]; stats: { pool: Map<string, number>; module: Map<string, number>; doing: number; bugs: number; all: number };
  selection: Selection; kind: NoteKind; trash: boolean; counts: Record<NoteKind, number>; trashed: number; needs: number;
  onSelection(selection: Selection): void; onKind(kind: NoteKind): void; onTrash(): void; onManage(): void;
};

function RailRow({ theme, label, count, selected, icon, tone, onPress, indent = 0 }: {
  theme: PluginTheme; label: string; count?: number; selected: boolean; icon?: string; tone?: "info" | "violet" | "success"; onPress(): void; indent?: number;
}) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }} onPress={onPress}
    style={state => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 34, paddingLeft: space.sm + indent, paddingRight: space.sm, borderRadius: radius.sm,
      backgroundColor: selected ? toneColor(theme, tone ?? "info", "soft") : (state as { hovered?: boolean }).hovered ? theme.colors.surface2 : "transparent" })}>
    {icon ? <Icon name={icon} size={14} color={selected ? toneColor(theme, tone ?? "info", "mark") : theme.colors.foregroundMuted} /> : <View style={{ width: 14 }} />}
    <Text numberOfLines={1} style={{ flex: 1, color: selected ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: fontSize.body, fontWeight: selected ? "600" : "400" }}>{label}</Text>
    {count !== undefined ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
  </Pressable>;
}

/** Desktop navigation: the fixed views, then pools with their modules, then the note kinds. */
function LibraryRail({ theme, pools, modules, stats, selection, kind, trash, counts, trashed, needs, onSelection, onKind, onTrash, onManage }: RailProps) {
  const { colors } = theme;
  const is = (value: Selection) => !trash && kind === "task" && JSON.stringify(selection) === JSON.stringify(value);
  return <View style={{ width: 216, flexShrink: 0, borderRightWidth: hairline, borderRightColor: colors.border, backgroundColor: colors.surface1, paddingVertical: space.sm, paddingHorizontal: space.xs }}>
    <RailRow theme={theme} icon="Layers" label={t("library.all")} count={stats.all} selected={is({ kind: "all" })} onPress={() => { onSelection({ kind: "all" }); onKind("task"); }} />
    <RailRow theme={theme} icon="BellRing" label={t("library.needs")} count={needs} tone="violet" selected={is({ kind: "needs" })} onPress={() => { onSelection({ kind: "needs" }); onKind("task"); }} />
    <RailRow theme={theme} icon="PlayCircle" label={t("library.doing")} count={stats.doing} selected={is({ kind: "doing" })} onPress={() => { onSelection({ kind: "doing" }); onKind("task"); }} />
    <RailRow theme={theme} icon="Bug" label={t("library.bugs")} count={stats.bugs} tone="info" selected={is({ kind: "bugs" })} onPress={() => { onSelection({ kind: "bugs" }); onKind("task"); }} />
    <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.sm, marginHorizontal: space.sm }} />
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: space.sm, paddingBottom: 2 }}>
      <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("library.pools")}</Text>
      <IconButton theme={theme} icon="Settings2" size="sm" label={t("library.manage")} onPress={onManage} />
    </View>
    {!pools.length ? <Text style={{ paddingHorizontal: space.sm, paddingVertical: space.sm, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.emptyPools")}</Text> : null}
    {pools.map(pool => {
      const poolSelection: Selection = { kind: "pool", poolId: pool.id };
      return <View key={pool.id}>
        <RailRow theme={theme} icon="Folder" label={pool.name} count={stats.pool.get(pool.id) ?? 0} selected={is(poolSelection)} onPress={() => { onSelection(poolSelection); onKind("task"); }} />
        {is(poolSelection) || selection.kind === "module" && selection.poolId === pool.id ? <>
          {modules.filter(module => module.poolId === pool.id).map(module =>
            <RailRow key={module.id} theme={theme} label={module.name} count={stats.module.get(module.id) ?? 0} indent={18} selected={is({ kind: "module", poolId: pool.id, moduleId: module.id })}
              onPress={() => { onSelection({ kind: "module", poolId: pool.id, moduleId: module.id }); onKind("task"); }} />)}
          {(() => {
            const grouped = modules.filter(module => module.poolId === pool.id).reduce((sum, module) => sum + (stats.module.get(module.id) ?? 0), 0);
            const ungrouped = (stats.pool.get(pool.id) ?? 0) - grouped;
            return ungrouped > 0 ? <RailRow theme={theme} label={t("checklist.ungrouped")} count={ungrouped} indent={18}
              selected={is({ kind: "module", poolId: pool.id, moduleId: "__ungrouped__" })}
              onPress={() => { onSelection({ kind: "module", poolId: pool.id, moduleId: "__ungrouped__" }); onKind("task"); }} /> : null;
          })()}
        </> : null}
      </View>;
    })}
    <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.sm, marginHorizontal: space.sm }} />
    <RailRow theme={theme} icon="Quote" label={t("library.prompts")} count={counts.prompt} selected={kind === "prompt" && !trash} onPress={() => onKind("prompt")} />
    <RailRow theme={theme} icon="Lightbulb" label={t("library.ideas")} count={counts.idea} selected={kind === "idea" && !trash} onPress={() => onKind("idea")} />
    <RailRow theme={theme} icon="Trash2" label={t("library.trash")} count={trashed} selected={trash} onPress={onTrash} />
  </View>;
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
  const compact = layout.compact || (width > 0 && width < COMPACT_BELOW);
  return <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }} onLayout={onLayout}>
    <Board {...props} dashboard={dashboard} queryKey={queryKey} patchBoard={patchBoard} compact={compact} width={width} visible={visible} />
  </View>;
}

/** Adds, renames and deletes pools and modules. Small on purpose: the tree is set up once and then lived in. */
function TaxonomyManager({ theme, open, onClose, pools, modules, stats, apply, error, onDismiss }: {
  theme: PluginTheme; open: boolean; onClose(): void; pools: readonly Pool[]; modules: readonly Module[]; stats: { pool: Map<string, number>; module: Map<string, number> };
  apply(operation: TaxonomyOperation): Promise<boolean>; error?: string | null; onDismiss?(): void;
}) {
  const { colors } = theme;
  const [poolName, setPoolName] = useState("");
  const [addingModuleFor, setAddingModuleFor] = useState<string | null>(null);
  const [moduleName, setModuleName] = useState("");
  const [renaming, setRenaming] = useState<{ type: "pool" | "module"; id: string; name: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const submitPool = async () => { if (!poolName.trim()) return; if (await apply({ type: "pool.create", name: poolName.trim() })) setPoolName(""); };
  const submitModule = async (poolId: string) => { if (!moduleName.trim()) return; if (await apply({ type: "module.create", poolId, name: moduleName.trim() })) { setModuleName(""); setAddingModuleFor(null); } };
  return <Modal title={t("library.manage")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("library.manageHint")}</Text>
      {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={onDismiss} /> : null}
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <TextInput value={poolName} onChangeText={setPoolName} placeholder={t("library.poolName")} onSubmitEditing={() => void submitPool()}
          style={{ flex: 1, minHeight: 38, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, color: colors.foreground, backgroundColor: colors.surface1 }} />
        <Button theme={theme} label={t("library.newPool")} icon="Plus" size="sm" disabled={!poolName.trim()} onPress={() => void submitPool()} />
      </View>
      {pools.map(pool => <View key={pool.id} style={{ gap: space.xs, paddingTop: space.sm, borderTopWidth: hairline, borderTopColor: colors.border }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="Folder" size={14} color={colors.foregroundMuted} />
          {renaming?.type === "pool" && renaming.id === pool.id
            ? <>
              <TextInput value={renaming.name} onChangeText={name => setRenaming({ ...renaming, name })} autoFocus style={{ flex: 1, minHeight: 34, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, color: colors.foreground }} />
              <Button theme={theme} label={t("editor.save")} size="sm" onPress={() => void apply({ type: "pool.update", id: pool.id, name: renaming.name.trim() }).then(ok => { if (ok) setRenaming(null); })} />
            </>
            : <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{pool.name}</Text>}
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{stats.pool.get(pool.id) ?? 0}</Text>
          <IconButton theme={theme} icon="Pencil" size="sm" label={t("library.rename")} onPress={() => setRenaming({ type: "pool", id: pool.id, name: pool.name })} />
          {confirming === pool.id
            ? <Button theme={theme} label={t("board.confirmPurge")} size="sm" tone="danger" onPress={() => void apply({ type: "pool.delete", id: pool.id }).then(ok => { if (ok) setConfirming(null); })} />
            : <IconButton theme={theme} icon="Trash2" size="sm" label={t("library.deletePool")} onPress={() => setConfirming(pool.id)} />}
        </View>
        {modules.filter(module => module.poolId === pool.id).map(module => <View key={module.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.lg }}>
          {renaming?.type === "module" && renaming.id === module.id
            ? <>
              <TextInput value={renaming.name} onChangeText={name => setRenaming({ ...renaming, name })} autoFocus style={{ flex: 1, minHeight: 32, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, color: colors.foreground }} />
              <Button theme={theme} label={t("editor.save")} size="sm" onPress={() => void apply({ type: "module.update", id: module.id, name: renaming.name.trim() }).then(ok => { if (ok) setRenaming(null); })} />
            </>
            : <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small }}>{module.name}</Text>}
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{stats.module.get(module.id) ?? 0}</Text>
          <IconButton theme={theme} icon="Pencil" size="sm" label={t("library.rename")} onPress={() => setRenaming({ type: "module", id: module.id, name: module.name })} />
          <IconButton theme={theme} icon="Trash2" size="sm" label={t("library.deleteModule")} onPress={() => void apply({ type: "module.delete", id: module.id })} />
        </View>)}
        {addingModuleFor === pool.id
          ? <View style={{ flexDirection: "row", gap: space.sm, paddingLeft: space.lg }}>
            <TextInput value={moduleName} onChangeText={setModuleName} autoFocus placeholder={t("library.moduleName")} onSubmitEditing={() => void submitModule(pool.id)}
              style={{ flex: 1, minHeight: 34, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, color: colors.foreground }} />
            <Button theme={theme} label={t("library.newModule")} size="sm" disabled={!moduleName.trim()} onPress={() => void submitModule(pool.id)} />
          </View>
          : <Pressable accessibilityRole="button" onPress={() => { setAddingModuleFor(pool.id); setModuleName(""); }} style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingLeft: space.lg, paddingVertical: space.xs }}>
            <Icon name="Plus" size={13} color={colors.accent} /><Text style={{ color: colors.accent, fontSize: fontSize.small }}>{t("library.newModule")}</Text>
          </Pressable>}
      </View>)}
      <Button theme={theme} label={t("board.cancel")} onPress={onClose} />
    </Modal.Content>
  </Modal>;
}

function Board({ theme, host, layout, navigation, dashboard: board, queryKey, patchBoard, compact, width, defaultProjectId, services, params, visible }: HostProps & {
  dashboard: UseQueryResult<DashboardData, Error>; queryKey: readonly unknown[]; patchBoard: (board: BoardSnapshot) => void; compact: boolean; width: number; defaultProjectId?: string; visible: boolean;
}) {
  const { colors } = theme;
  const write = useRpc(writeBoardRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const lastRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const [selection, setSelection] = useState<Selection>({ kind: "all" });
  const [typeFilter, setTypeFilter] = useState<"all" | "requirement" | "bug" | "chore">("all");
  const [kind, setKind] = useState<NoteKind>(params?.view === "quick" ? "prompt" : "task");
  const [search, setSearch] = useState("");
  const [trash, setTrash] = useState(false);
  const [dueFilter, setDueFilter] = useState<DueFilter>("all");
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [projexOpen, setProjexOpen] = useState(false);
  const [groupByProject, setGroupByProject] = useState(false);
  const [boardLayout, setBoardLayout] = useState(false);
  const [closedSections, setClosedSections] = useState<ReadonlySet<string>>(() => new Set(["status:done"]));
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuHint, setMenuHint] = useState("");
  const [manageOpen, setManageOpen] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [erase, setErase] = useState<{ item: BoardItem } | { boards: BoardSnapshot[]; count: number } | null>(null);
  const [erasing, setErasing] = useState(false);
  const [launchItem, setLaunchItem] = useState<BoardItem | null>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  // Only an explicit refresh shows 同步中; background polls must not re-render the board.
  const [refreshing, setRefreshing] = useState(false);
  const mutation = useMutation({ mutationFn: (input: WriteBoardInput) => write(input), onSuccess: result => { patchBoard(result.board); } });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // What the agents each note started are doing (cards, detail): the shared directory plus the plugin's launch records.
  const openAgent = useMemo(() => navigation?.openAgent ? (agentId: string) => navigation.openAgent({ agentId, serverId: host.id }) : undefined, [navigation, host.id]);
  const launches = useLaunchLinks({ directory: services?.directory, hostId: host.id, enabled: visible, open: openAgent });
  // The library tree: pools and their modules. Separate from the dashboard (it changes rarely) but invalidated with it.
  const taxKey = useMemo(() => ["project-notes", "taxonomy", host.id], [host.id]);
  const loadTaxonomy = useRpc(readTaxonomyRpc);
  const saveTaxonomy = useRpc(writeTaxonomyRpc);
  const taxonomy = useQuery({ queryKey: taxKey, retry: false, staleTime: Infinity, refetchOnWindowFocus: false, queryFn: () => loadTaxonomy({}) });
  const pools = taxonomy.data?.pools ?? NO_POOLS;
  const modules = taxonomy.data?.modules ?? NO_MODULES;
  const applyTaxonomy = async (operation: TaxonomyOperation) => {
    const current = taxonomy.data;
    if (!current) return false;
    try {
      const next = await saveTaxonomy({ expectedRevision: current.revision, operation });
      queryClient.setQueryData(taxKey, next);
      return true;
    } catch (error) { if (mounted.current) setOperationError(errorText(error)); return false; }
  };
  // 一键发送: the list the pills show, its manager, and keeping it in line with the notes.
  const quickList = useQuickList(services?.quick), saveQuick = useQuickSave(services?.quick);
  const quickRefs = useMemo(() => new Set(quickList.map(quickRef)), [quickList]);
  const [quickOpen, setQuickOpen] = useState(params?.view === "quick");
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  useEffect(() => { if (params?.view === "quick") { setKind("prompt"); setTrash(false); setQuickOpen(true); } }, [params?.view]);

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
  const eraseConfirmed = async () => {
    if (!erase || erasing || inFlight.current) return;
    setErasing(true);
    try {
      if ("item" in erase) {
        const item = erase.item;
        if (!await perform(item.projectId, { type: "purge", id: item.id, expectedRevision: item.revision }, itemKey(item))) return;
        setSheet(current => current?.mode === "detail" && current.key === itemKey(item) ? null : current);
        dropQuick([itemKey(item)]);
      } else {
        // The id is an argument, not the loop's `snapshot`: the app's Hermes gives a loop variable one slot for every
        // iteration, and React may run this update after the next iteration has started.
        const erased = (projectId: string) => setErase(current => current && "boards" in current ? { ...current, boards: current.boards.filter(board => board.projectId !== projectId) } : current);
        for (const snapshot of erase.boards) {
          if (!await perform(snapshot.projectId, { type: "emptyTrash", expectedRevision: snapshot.revision })) return;
          // Completed projects leave the confirmation, so retry after a later failure does not erase twice.
          erased(snapshot.projectId);
          dropQuick(snapshot.items.filter(item => item.deletedAt !== null).map(itemKey));
        }
      }
      setErase(null); toast.show(t("board.deleted"), { variant: "success" });
    } finally { setErasing(false); }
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
    try { await board.refetch(); } finally { if (mounted.current) setRefreshing(false); }
  };

  const projects = board.data?.projects ?? NO_PROJECTS;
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
  const poolLabel = useCallback((item: BoardItem) => poolById.get(poolOf(item))?.name ?? (poolOf(item) === INBOX_PROJECT_ID ? t("board.inbox") : t("board.unnamedProject")), [poolById, poolOf]);
  const moduleLabel = useCallback((item: BoardItem) => item.moduleId ? moduleById.get(item.moduleId)?.name ?? null : null, [moduleById]);
  const asProject = useCallback((item: BoardItem): BoardProject => ({ id: poolOf(item), name: moduleLabel(item) ? `${poolLabel(item)} · ${moduleLabel(item)}` : poolLabel(item), path: "" }), [poolOf, poolLabel, moduleLabel]);
  const allItems = useMemo(() => boards.flatMap(snapshot => snapshot.items), [boards]);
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
  }, [taxonomy.data, pools, modules, selection]);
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
  // Tasks whose agents wait for a person (approval, question) or failed: the rail's 需要我.
  // Opened from an agent's 项目手记 pill: land on that task, in its module, with the detail already open.
  const appliedTask = useRef<string | null>(null);
  useEffect(() => {
    const itemId = typeof params?.itemId === "string" ? params.itemId : null;
    if (!itemId || appliedTask.current === itemId) return;
    const item = allItems.find(entry => entry.id === itemId && entry.deletedAt === null && entry.kind === "task");
    if (!item) return;
    appliedTask.current = itemId;
    const poolId = poolOf(item);
    setKind("task"); setTrash(false); setOperationError(null);
    setSelection(item.moduleId ? { kind: "module", poolId, moduleId: item.moduleId } : { kind: "pool", poolId });
    setSelectedKey(itemKey(item));
    if (compact) setSheet({ mode: "detail", key: itemKey(item) });
  }, [params, allItems, compact, poolOf]);
  const [needsTick, setNeedsTick] = useState(0);
  const foreground = useForeground();
  useEffect(() => foreground && launches?.directory ? launches.directory.subscribe(() => setNeedsTick(value => value + 1)) : undefined, [foreground, launches?.directory]);
  const needsIds = useMemo(() => {
    const ids = new Set<string>(), directory = launches?.directory;
    if (!directory?.ready()) return ids;
    for (const item of activeItems) {
      if (item.kind !== "task") continue;
      const phase = primaryLaunch(launchEntries(directory, item.id, launches!.records(item.id)))?.phase;
      if (phase === "needs" || phase === "check" || phase === "failed") ids.add(item.id);
    }
    return ids;
  }, [activeItems, launches, needsTick]);
  const [settledSearch, setSettledSearch] = useState("");
  useEffect(() => { const timer = setTimeout(() => setSettledSearch(search), 160); return () => clearTimeout(timer); }, [search]);
  const needle = settledSearch.trim().toLowerCase();
  const inSelection = (item: BoardItem) => {
    if (kind !== "task") return true;
    if (selection.kind === "pool") return poolOf(item) === selection.poolId;
    if (selection.kind === "module") return poolOf(item) === selection.poolId && (selection.moduleId === "__ungrouped__" ? !item.moduleId : item.moduleId === selection.moduleId);
    if (selection.kind === "needs") return needsIds.has(item.id);
    if (selection.kind === "doing") return item.status === "doing";
    if (selection.kind === "bugs") return workTypeOf(item) === "bug";
    return true;
  };
  const sorted = useMemo(() => (trash ? trashedItems : activeItems.filter(item => item.kind === kind && inSelection(item) && (kind !== "task" || typeFilter === "all" || workTypeOf(item) === typeFilter))).sort(trash ? byDeletion : compareItems), [activeItems, trashedItems, trash, kind, selection, typeFilter]);
  const indexed = useMemo(() => sorted.map(item => ({ item, text: [searchText(item), ...(item.checklist ?? []).map(step => step.text)].join(" ") })), [sorted]);
  const items = useMemo(() => indexed.filter(entry => !needle || entry.text.includes(needle)).map(entry => entry.item), [indexed, needle]);
  // A deadline narrows tasks only; tags apply to every note kind. Both are cleared when their control disappears.
  const dueActive = kind === "task" && !trash;
  const tagsInScope = useMemo(() => collectTags(activeItems.filter(item => item.kind === kind && inSelection(item))), [activeItems, kind, selection]);
  useEffect(() => { if (!dueActive && dueFilter !== "all") setDueFilter("all"); }, [dueActive, dueFilter]);
  useEffect(() => { if (tagFilter && !tagsInScope.some(entry => tagKey(entry.tag) === tagKey(tagFilter))) setTagFilter(null); }, [tagFilter, tagsInScope]);
  const visibleItems = useMemo(() => items.filter(item =>
    (!dueActive || matchesDue(item.due, dueFilter)) && (!tagFilter || (item.tags ?? []).some(tag => tagKey(tag) === tagKey(tagFilter)))), [items, dueActive, dueFilter, tagFilter]);
  const filtersActive = (dueActive && dueFilter !== "all") || tagFilter !== null;
  const clearFilters = () => { setDueFilter("all"); setTagFilter(null); };
  const boardView = kind === "task" && !trash && !groupByProject && !compact && boardLayout;
  const split = !compact && !boardView;
  // Cross-cutting views say which pool a task came from; a pool or module view already says it.
  const showPool = kind === "task" && (selection.kind === "all" || selection.kind === "needs" || selection.kind === "doing" || selection.kind === "bugs");
  const byStatus = useMemo(() => {
    const columns: Record<TaskStatus, BoardItem[]> = { todo: [], doing: [], done: [] };
    for (const item of visibleItems) columns[item.status].push(item);
    return columns;
  }, [visibleItems]);
  const sections = useMemo<Section[]>(() => {
    if (trash) return [{ key: "trash", title: "", items: visibleItems, collapsible: false }];
    if (groupByProject) {
      const groups = new Map<string, BoardItem[]>();
      for (const item of visibleItems) { const poolId = kind === "task" ? poolOf(item) : item.projectId; const group = groups.get(poolId); if (group) group.push(item); else groups.set(poolId, [item]); }
      const order = new Map(pools.map((pool, index) => [pool.id, index]));
      return [...groups].sort(([a], [b]) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity) || a.localeCompare(b)).map(([poolId, group]) => ({
        key: `pool:${poolId}`, title: kind === "task" ? poolById.get(poolId)?.name ?? poolLabel(group[0]!) : projectName(poolId), projectId: poolId, collapsible: true,
        items: kind === "task" ? [...group].sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || compareItems(a, b)) : group,
      }));
    }
    if (kind === "task") return COMPACT_ORDER.map(status => ({ key: `status:${status}`, title: STATUS_LABELS[status], status, items: byStatus[status], collapsible: true }));
    return [{ key: "all", title: "", items: visibleItems, collapsible: false }];
  }, [trash, groupByProject, kind, visibleItems, byStatus, projects, projectName, pools, poolById, poolOf, poolLabel]);
  const selectedItem = split ? visibleItems.find(item => itemKey(item) === selectedKey) ?? sections.find(section => section.items.length)?.items[0] ?? null : null;
  const sheetItem = sheet?.mode === "detail" ? allItems.find(item => itemKey(item) === sheet.key) ?? null : null;
  const editor = sheet?.mode === "editor" ? sheet.editor : null;
  const latestEditorItem = editor?.original ? allItems.find(item => item.id === editor.original?.id && item.projectId === editor.projectId) ?? null : null;
  const editorChangedElsewhere = Boolean(editor?.original && latestEditorItem && latestEditorItem.revision !== editor.original.revision);

  const openSection = (key: string) => setClosedSections(current => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; });
  const toggleSection = (key: string) => setClosedSections(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const openCreate = (status: TaskStatus = "todo", returnTo: string | null = null) => {
    setOperationError(null);
    const filedPool = kind === "task" && (selection.kind === "pool" || selection.kind === "module") ? selection.poolId : null;
    const suggested = defaultProjectId && projects.some(project => project.id === defaultProjectId) ? defaultProjectId : INBOX_PROJECT_ID;
    const poolId = filedPool ?? (projects.some(project => project.id === suggested) ? suggested : INBOX_PROJECT_ID);
    const moduleId = kind === "task" && selection.kind === "module" && selection.moduleId !== "__ungrouped__" ? selection.moduleId : null;
    setSheet({ mode: "editor", returnTo, editor: { original: null, projectId: suggested, fields: newFields(kind, status, { poolId, moduleId }) } });
  };
  const closeSheet = () => { if (sheet?.mode === "editor" && inFlight.current) return; setSheet(null); setOperationError(null); };
  const cancelEditor = () => { setSheet(current => current?.mode === "editor" && current.returnTo ? { mode: "detail", key: current.returnTo } : null); setOperationError(null); };
  const updateDraft = (fields: Partial<Editor["fields"]>) => setSheet(current => current?.mode === "editor" ? { ...current, editor: { ...current.editor, fields: { ...current.editor.fields, ...fields } } } : current);
  const save = async () => {
    if (sheet?.mode !== "editor") return;
    const { editor: draft, returnTo } = sheet;
    if (!draft.fields.title.trim()) return;
    if (!projects.some(project => project.id === draft.projectId)) { setOperationError(t("board.invalidProject")); return; }
    const fields = { ...draft.fields, title: draft.fields.title.trim() };
    const result = await perform(draft.projectId, draft.original ? { type: "update", id: draft.original.id, expectedRevision: draft.original.revision, fields } : { type: "create", fields });
    if (!result || !mounted.current) return;
    setKind(fields.kind); setTrash(false);
    if (fields.kind === "task") openSection(`status:${fields.status}`);
    if (!draft.original) { setSearch(""); setSelectedKey(`${draft.projectId}:${result.itemId}`); }
    setSheet(returnTo ? { mode: "detail", key: returnTo } : null);
    toast.show(draft.original ? t("board.saved") : t("library.saved"), { variant: "success" });
  };
  // Web shortcuts, ignored while typing: n creates, t toggles today's deadline filter, e clears filters.
  useEffect(() => {
    if (Platform?.OS !== "web" || typeof window === "undefined" || sheet !== null || projexOpen) return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if (event.key === "n") { event.preventDefault(); openCreate(); }
      else if (event.key === "t" && kind === "task" && !trash) { event.preventDefault(); setDueFilter(current => current === "today" ? "all" : "today"); }
      else if (event.key === "Escape") clearFilters();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sheet, projexOpen, kind, trash]);
  const openMenu = () => {
    const syncedAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt;
    setMenuHint(syncedAt ? t("board.storedAndSynced", { host: host.label, time: relativeTime(syncedAt) }) : t("board.storedAt", { host: host.label }));
    setMenuOpen(true);
  };

  // Stable row callbacks that always run the latest handlers, so memoized rows skip unrelated re-renders.
  const latest = useRef<NoteActions>(null as unknown as NoteActions);
  latest.current = {
    open: item => { setOperationError(null); if (split) setSelectedKey(itemKey(item)); else setSheet({ mode: "detail", key: itemKey(item) }); },
    start: item => { setSheet(null); setLaunchItem(item); setLaunchOpen(true); },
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
    status: (item, next) => void perform(item.projectId, { type: "update", id: item.id, expectedRevision: item.revision, fields: { status: next } }, itemKey(item)).then(result => {
      if (!result || !mounted.current) return;
      if (next === "done") { toast.show(t("lifecycle.archivedToast"), { variant: "success" }); return; }
      if (item.status === "done") { toast.show(t("lifecycle.restoredToast"), { variant: "success" }); return; }
      // On the board the card visibly changes column; in a list it may leave a collapsed section.
      if (!boardView && sheet === null) toast.show(t("board.movedStatus", { status: STATUS_LABELS[next] }), { variant: "success" });
    }),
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
  const searchField = <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={trash ? t("board.searchTrash") : t("board.search", { kind: kindNoun(kind) })} />;
  const selectionPool = selection.kind === "pool" || selection.kind === "module" ? poolById.get(selection.poolId) ?? null : null;
  const selectionModule = selection.kind === "module" ? moduleById.get(selection.moduleId) ?? null : null;
  const title = trash ? t("library.trash") : kind === "prompt" ? t("board.promptNoun") : kind === "idea" ? t("board.ideaNoun")
    : selection.kind === "needs" ? t("library.needs") : selection.kind === "doing" ? t("library.doing") : selection.kind === "bugs" ? t("library.bugs")
      : selection.kind === "module" && selection.moduleId === "__ungrouped__" ? t("checklist.ungrouped")
        : selectionModule ? selectionModule.name : selectionPool ? selectionPool.name : t("library.all");
  const crumb = selectionModule && selectionPool ? selectionPool.name : null;
  const back = compact && !trash ? (kind !== "task" ? () => { setKind("task"); setSelection({ kind: "all" }); }
    : selection.kind === "module" ? () => setSelection({ kind: "pool", poolId: selection.poolId })
      : selection.kind === "pool" ? () => setSelection({ kind: "all" }) : null) : null;
  const titleBlock = <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 1, minWidth: 0 }}>
    {trash ? <IconButton theme={theme} icon="ChevronLeft" label={t("board.backToNotes")} onPress={() => { setTrash(false); setSearch(""); }} />
      : back ? <IconButton theme={theme} icon="ChevronLeft" label={t("library.backToPools")} onPress={back} /> : null}
    <View style={{ flexShrink: 1, minWidth: 0 }}>
      {crumb ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{crumb}</Text> : null}
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: compact ? fontSize.body : fontSize.heading, fontWeight: "600" }}>{title}</Text>
    </View>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{visibleItems.length}</Text>
  </View>;
  const drill = compact && kind === "task" && !trash && (selection.kind === "all" || selection.kind === "needs" || selection.kind === "doing" || selection.kind === "bugs" || selection.kind === "pool");
  const typeChips = kind === "task" && !trash && !drill ? <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: "row", gap: space.xs + 2 }}>
    <Chip theme={theme} label={t("library.typeAll")} selected={typeFilter === "all"} onPress={() => setTypeFilter("all")} />
    {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} tone={WORK_TYPE_TONES[type]} selected={typeFilter === type}
      onPress={() => setTypeFilter(typeFilter === type ? "all" : type)} />)}
  </ScrollView> : null;
  const sync = syncState ? <SyncStatus theme={theme} state={syncState} label={syncState === "syncing" && !compact ? t("board.syncing") : undefined} /> : null;
  const create = trash ? null : compact ? <PrimaryIconButton theme={theme} icon="Plus" label={createLabel} disabled={!board.data} onPress={() => openCreate()} />
    : <Button theme={theme} label={createLabel} icon="Plus" variant="primary" disabled={!board.data} onPress={() => openCreate()} />;
  const more = <IconButton theme={theme} icon="Ellipsis" label={t("board.more")} onPress={openMenu} />;
  const toolbar = compact ? <>
    <Toolbar theme={theme} border={false}>{titleBlock}<Spacer />{sync}{create}{more}</Toolbar>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingBottom: space.xs, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
      <View style={{ flex: 1, minWidth: 0 }}>{searchField}</View>
    </View>
    {typeChips ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>{typeChips}</View> : null}
  </> : <Toolbar theme={theme}>
    {titleBlock}
    {typeChips}
    <Spacer />
    <View style={{ flexBasis: 220, flexShrink: 1, minWidth: 150 }}>{searchField}</View>
    {sync}{create}{more}
  </Toolbar>;
  // Deadlines narrow tasks only; tags are collected from the notes in scope so the row never offers an empty filter.
  const dueLabels: Record<DueFilter, string> = { all: t("board.dueAll"), today: t("board.dueToday"), overdue: t("board.dueOverdue"), week: t("board.dueWeek") };
  const filtersBar = !compact && !drill && (dueActive || tagsInScope.length) ? <View style={{ borderBottomWidth: hairline, borderBottomColor: colors.border }}>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel={dueActive ? t("board.dueFilterLabel") : t("board.tagsFilterLabel")}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.sm }}>
      {dueActive ? <>
        <Icon name="CalendarClock" size={13} color={colors.foregroundMuted} />
        {DUE_FILTERS.filter(value => value !== "all" || dueFilter !== "all").map(value => <Chip key={value} theme={theme} label={value === "all" ? t("board.clearFilters") : dueLabels[value]}
          selected={dueFilter === value} onPress={() => setDueFilter(dueFilter === value ? "all" : value)} />)}
      </> : null}
      {tagsInScope.length ? <>
        {dueActive ? <View style={{ width: hairline, height: 16, backgroundColor: colors.border, marginHorizontal: space.xs }} /> : null}
        <Icon name="Tag" size={13} color={colors.foregroundMuted} />
        {tagsInScope.slice(0, 8).map(({ tag, count }) => <Chip key={tag} theme={theme} label={`${tag} ${count}`} selected={tagFilter !== null && tagKey(tagFilter) === tagKey(tag)}
          onPress={() => setTagFilter(tagFilter && tagKey(tagFilter) === tagKey(tag) ? null : tag)} />)}
        {tagsInScope.length > 8 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>+{tagsInScope.length - 8}</Text> : null}
      </> : null}
      {filtersActive ? <IconButton theme={theme} icon="X" size="sm" label={t("board.clearFilters")} onPress={clearFilters} /> : null}
    </ScrollView>
  </View> : null;
  const menuActions: MenuAction[] = trash ? [
    { key: "empty-trash", label: t("board.emptyTrash"), icon: "Trash2", tone: "danger", disabled: erasing || !trashedItems.length,
      hint: t("board.purgeCount", { count: trashedItems.length }), onPress: () => {
        setOperationError(null); setErase({ boards: boards.filter(board => board.items.some(item => item.deletedAt !== null)), count: trashedItems.length });
      } },
    { key: "back", label: t("board.backToNotes"), icon: "ArrowLeft", onPress: () => { setTrash(false); setSearch(""); } },
    { key: "refresh", label: t("board.refresh"), icon: "RefreshCw", hint: menuHint, onPress: () => void refresh() },
  ] : [
    { key: "trash", label: t("board.trash"), icon: "Trash2", tone: "red", hint: trashedItems.length ? t("board.recoverableCount", { count: trashedItems.length }) : t("board.empty"), onPress: () => { setTrash(true); setSearch(""); } },
    ...(kind === "task" ? [{ key: "layout", label: boardLayout ? t("board.byStatus") : t("board.viewBoard"), icon: boardLayout ? "List" : "Columns3", onPress: () => setBoardLayout(value => !value) }] : []),
    groupByProject ? { key: "group", label: kind === "task" ? t("board.byStatus") : t("board.ungroup"), icon: kind === "task" ? "Columns3" : "List", onPress: () => setGroupByProject(false) }
      : { key: "group", label: t("board.group"), icon: "Folders", onPress: () => setGroupByProject(true) },
    { key: "manage", label: t("library.manage"), icon: "FolderTree", onPress: () => setManageOpen(true) },
    { key: "projex", label: t("projex.title"), icon: "CloudDownload", hint: t("projex.description"), onPress: () => setProjexOpen(true) },
    { key: "refresh", label: t("board.refresh"), icon: "RefreshCw", hint: menuHint, onPress: () => void refresh() },
  ];

  // ── Content ────────────────────────────────────────────────────────────────────────────────────────────
  const scopeUnavailable: typeof unavailable = [];
  const empty = () => {
    // Notes that exist but are too large to show must not read as an empty project.
    if (!needle && filtersActive) {
      const title = tagFilter ? t("board.noTagged", { tag: tagFilter }) : dueFilter === "today" ? t("board.emptyToday") : dueFilter === "overdue" ? t("board.emptyOverdue") : t("board.emptyWeek");
      return <EmptyState theme={theme} icon={dueFilter === "overdue" ? "CalendarCheck" : "CalendarClock"} tone="neutral" title={title} action={{ label: t("board.clearFilters"), onPress: clearFilters }} />;
    }
    if (needle) return <EmptyState theme={theme} icon="Search" tone={trash ? "neutral" : KIND_TONES[kind]} title={trash ? t("board.noMatchingNotes", { query: search.trim() }) : t("board.noMatchingKind", { query: search.trim(), kind: kindNoun(kind) })} action={{ label: t("board.clearSearch"), onPress: () => setSearch("") }} />;
    if (trash) return <EmptyState theme={theme} icon="Trash2" tone="neutral" title={t("board.trashEmpty")} />;
    return <EmptyState theme={theme} icon={KIND_ICONS[kind]} tone={KIND_TONES[kind]} title={t("board.noKind", { kind: kindNoun(kind) })} action={{ label: createLabel, icon: "Plus", onPress: () => openCreate() }} />;
  };
  const row = (item: BoardItem) => <NoteRow key={itemKey(item)} theme={theme} item={item} project={showPool && !groupByProject ? asProject(item) : null} selected={selectedItem !== null && itemKey(item) === itemKey(selectedItem)} busy={pendingKey === itemKey(item)} actions={actions} launches={launches} />;
  type ListEntry = { key: string; item: BoardItem } | { key: string; section: Section; open: boolean } | { key: string; empty: true };
  const listEntries = useMemo<ListEntry[]>(() => sections.flatMap(section => {
    const open = !section.collapsible || Boolean(needle) || !closedSections.has(section.key);
    const entries: ListEntry[] = section.title ? [{ key: `head:${section.key}`, section, open }] : [];
    if (open) entries.push(...section.items.map(item => ({ key: itemKey(item), item })));
    if (open && section.collapsible && !section.items.length) entries.push({ key: `empty:${section.key}`, empty: true });
    return entries;
  }), [sections, needle, closedSections]);
  const list = <FlatList data={listEntries} keyExtractor={entry => entry.key} initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5}
    style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.xs, paddingBottom: space.xxl }}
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
      renderItem={({ item }) => <NoteCard theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === itemKey(item)} actions={actions} launches={launches} />}
      ListEmptyComponent={<View style={{ minHeight: 64, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, STATUS_TONES[status], "line") }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
      </View>} />
  </View>;
  const mobileNavRow = (label: string, detail: string, count: number, onPress: () => void, icon: string, tone?: "info" | "violet" | "success") =>
    <Pressable key={`${label}:${detail}`} accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={state => ({ flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingHorizontal: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border,
        backgroundColor: (state as { hovered?: boolean }).hovered ? colors.surface2 : "transparent" })}>
      <View style={{ width: 34, height: 34, borderRadius: radius.md, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, tone ?? "info", "soft") }}>
        <Icon name={icon} size={16} color={toneColor(theme, tone ?? "info", "mark")} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{label}</Text>
        {detail ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{detail}</Text> : null}
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, fontVariant: ["tabular-nums"] }}>{count}</Text>
      <Icon name="ChevronRight" size={15} color={colors.foregroundMuted} />
    </Pressable>;
  const mobilePools = <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space.xxl }}>
    <Text style={{ paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.sm, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("library.pools")}</Text>
    {mobileNavRow(t("library.needs"), "", needsIds.size, () => setSelection({ kind: "needs" }), "BellRing")}
    {mobileNavRow(t("library.doing"), "", stats.doing, () => setSelection({ kind: "doing" }), "PlayCircle")}
    {mobileNavRow(t("library.bugs"), "", stats.bugs, () => setSelection({ kind: "bugs" }), "Bug")}
    <View style={{ height: space.sm }} />
    {pools.map(pool => mobileNavRow(pool.name, "", stats.pool.get(pool.id) ?? 0, () => setSelection({ kind: "pool", poolId: pool.id }), "Folder"))}
    {!pools.length ? <Text style={{ padding: space.md, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.emptyPools")}</Text> : null}
    <View style={{ height: space.sm }} />
    {mobileNavRow(t("library.prompts"), "", counts.prompt, () => { setKind("prompt"); setTrash(false); }, "Quote")}
    {mobileNavRow(t("library.ideas"), "", counts.idea, () => { setKind("idea"); setTrash(false); }, "Lightbulb")}
    {mobileNavRow(t("library.trash"), "", trashedItems.length, () => setTrash(true), "Trash2")}
    <Pressable accessibilityRole="button" accessibilityLabel={t("library.newPool")} onPress={() => setManageOpen(true)} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.md }}>
      <Icon name="Plus" size={15} color={colors.accent} /><Text style={{ color: colors.accent, fontSize: fontSize.body }}>{t("library.newPool")}</Text>
    </Pressable>
  </ScrollView>;
  const mobileModules = (() => {
    if (selection.kind !== "pool") return null;
    const pool = poolById.get(selection.poolId);
    const inPool = modules.filter(module => module.poolId === selection.poolId);
    const grouped = inPool.reduce((sum, module) => sum + (stats.module.get(module.id) ?? 0), 0);
    return <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space.xxl }}>
      {inPool.map(module => mobileNavRow(module.name, "", stats.module.get(module.id) ?? 0, () => setSelection({ kind: "module", poolId: selection.poolId, moduleId: module.id }), "LayoutList"))}
      {mobileNavRow(t("checklist.ungrouped"), "", Math.max(0, (stats.pool.get(selection.poolId) ?? 0) - grouped), () => setSelection({ kind: "module", poolId: selection.poolId, moduleId: "__ungrouped__" }), "Inbox")}
      <Pressable accessibilityRole="button" onPress={() => setManageOpen(true)} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.md }}>
        <Icon name="Plus" size={15} color={colors.accent} /><Text style={{ color: colors.accent, fontSize: fontSize.body }}>{t("library.newModule")}</Text>
      </Pressable>
      {!inPool.length ? <Text style={{ paddingHorizontal: space.md, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.emptyModules")}</Text> : null}
    </ScrollView>;
  })();
  let content: ReactNode;
  if (compact && kind === "task" && !trash && (selection.kind === "all" || selection.kind === "needs" || selection.kind === "doing" || selection.kind === "bugs")) content = mobilePools;
  else if (compact && kind === "task" && !trash && selection.kind === "pool") content = mobileModules ?? mobilePools;
  else if (board.isPending) content = boardView ? <View style={{ flex: 1, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: 50 }}>{STATUSES.map(status => <View key={status} style={{ flex: 1 }}><Skeleton theme={theme} rows={3} /></View>)}</View> : <Skeleton theme={theme} rows={6} />;
  else if (!board.data) content = <EmptyState theme={theme} icon="CloudOff" tone="danger" title={t("board.readFailed")} message={errorText(board.error)} action={{ label: t("board.retry"), icon: "RefreshCw", onPress: () => void refresh() }} />;
  else if (!visibleItems.length) content = <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingBottom: space.xxl }}>{empty()}</ScrollView>;
  else if (boardView) content = <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: space.md, paddingHorizontal: space.md }}>{STATUSES.map(column)}</View>;
  else if (split) content = <SplitView theme={theme} compact={false} showDetail listWidth={Math.round(Math.min(420, Math.max(320, width * 0.36)))} list={list}
    detail={selectedItem ? <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.xl, maxWidth: 760 }}>
      <NoteDetail key={itemKey(selectedItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); setErase({ item: selectedItem }); }} item={selectedItem} project={projectOf(selectedItem.projectId)} actions={actions} busy={pendingKey === itemKey(selectedItem) || quickBusy} compact={false} onRestoreVersion={revision => restoreVersion(selectedItem, revision)} onRepairHistory={revision => repairHistory(selectedItem, revision)} quick={quickFor(selectedItem)} launches={launches} {...filing(selectedItem)} />
    </ScrollView> : null} />;
  else content = list;

  const createHere = selection.kind === "module" ? selectionModule?.name : selection.kind === "pool" ? selectionPool?.name : null;
  const sheetTitle = sheet?.mode === "editor" ? (sheet.editor.original ? t("board.edit", { kind: kindNoun(sheet.editor.fields.kind) })
    : sheet.editor.fields.kind === "task" && createHere ? t("editor.newIn", { name: createHere }) : t("board.create", { kind: kindNoun(sheet.editor.fields.kind) }))
    : sheetItem ? (sheetItem.deletedAt ? t("board.trashDetail", { kind: KIND_LABELS[sheetItem.kind] }) : t("board.detail", { kind: KIND_LABELS[sheetItem.kind] })) : "";
  return <View style={{ flex: 1, minHeight: 0, flexDirection: compact ? "column" : "row" }}>
    {compact ? null : <LibraryRail theme={theme} pools={pools} modules={modules} stats={stats} selection={selection} kind={kind} trash={trash}
      counts={counts} trashed={trashedItems.length} needs={needsIds.size} onSelection={setSelection}
      onKind={value => { setKind(value); setTrash(false); if (value !== "task") setSelection({ kind: "all" }); }}
      onTrash={() => { setTrash(true); setSearch(""); }} onManage={() => setManageOpen(true)} />}
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    {toolbar}
    {filtersBar}
    {operationError && !sheet ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /></View> : null}
    {board.isError && board.data ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={t("board.syncInterrupted")} action={{ label: t("board.retry"), onPress: () => void refresh() }} /></View> : null}
    {unavailable.length > 0 && scopeUnavailable.length === 0 ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={unavailableText(unavailable, projectName)} /></View> : null}
    {services && kind === "prompt" && !trash ? <QuickStrip theme={theme} entries={quickList} compact={compact} onManage={() => { setQuickError(null); setQuickOpen(true); }} /> : null}
    <View style={{ flex: 1, minHeight: 0 }}>{content}</View>

    <Modal title={sheetTitle} open={sheet !== null && (sheet.mode === "editor" || (sheetItem !== null && !compact))} onOpenChange={open => { if (!open) closeSheet(); }}>
      {/* The editor bounds its own scrolling so 保存 stays pinned; the detail is content-sized. */}
      <Modal.Content scrollable={!editor} contentContainerStyle={editor ? { padding: 0, gap: 0 } : { padding: space.xl, gap: space.lg }}>
        {sheet?.mode === "detail" && sheetItem ? <>
          {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
          <NoteDetail key={itemKey(sheetItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); setErase({ item: sheetItem }); }} item={sheetItem} project={projectOf(sheetItem.projectId)} actions={actions} busy={pendingKey === itemKey(sheetItem) || quickBusy} compact={compact} onRestoreVersion={revision => restoreVersion(sheetItem, revision)} onRepairHistory={revision => repairHistory(sheetItem, revision)} quick={quickFor(sheetItem)} launches={launches} {...filing(sheetItem)} />
        </> : null}
        {editor ? <EditorForm theme={theme} hostId={host.id} editor={editor} busy={mutation.isPending} compact={compact} error={operationError} changedElsewhere={editorChangedElsewhere}
          pools={pools} modules={modules} onFiling={(poolId, moduleId) => updateDraft({ poolId, moduleId })} onManage={() => setManageOpen(true)}
          onChange={updateDraft} onCancel={cancelEditor} onSave={() => void save()} onCopyDraft={() => void copy(`${editor.fields.title}\n\n${editor.fields.body}`.trim())}
          onLoadLatest={() => { if (latestEditorItem) setSheet(current => current?.mode === "editor" ? { ...current, editor: editorFor(latestEditorItem) } : current); }} /> : null}
      </Modal.Content>
    </Modal>
    <Modal title={erase && "item" in erase ? t("board.purgeNote") : t("board.emptyTrash")} open={erase !== null} onOpenChange={open => { if (!open && !erasing) { setErase(null); setOperationError(null); } }}>
      <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
        <Banner theme={theme} tone="danger" message={erase && "item" in erase ? t("board.purgeWarning", { title: erase.item.title }) : t("board.emptyTrashWarning", { count: erase && "count" in erase ? erase.count : 0 })} />
        {operationError ? <Banner theme={theme} tone="danger" message={operationError} /> : null}
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button theme={theme} label={t("board.cancel")} disabled={erasing} grow onPress={() => { setErase(null); setOperationError(null); }} />
          <Button theme={theme} label={t("board.confirmPurge")} icon="Trash2" tone="danger" variant="secondary" busy={erasing} grow onPress={() => void eraseConfirmed()} />
        </View>
      </Modal.Content>
    </Modal>
    <ActionMenu theme={theme} title={t("board.more")} open={menuOpen} onClose={() => setMenuOpen(false)} actions={menuActions} />
    <ProjexDialog theme={theme} projectId={defaultProjectId ?? INBOX_PROJECT_ID} open={projexOpen} onOpenChange={setProjexOpen} onSynced={() => void refresh()} />
    {services ? <QuickManager theme={theme} open={quickOpen} onClose={() => { setQuickOpen(false); setQuickError(null); }} entries={quickList} find={quickNote} busy={quickBusy} error={quickError}
      onMove={(entry, delta) => void changeQuick(quickChanges.move(quickRef(entry), delta))} onRemove={entry => void changeQuick(quickChanges.remove([quickRef(entry)]), t("board.quickRemoved"))} /> : null}
    {launchItem ? <LaunchDialog key={`${host.id}:${itemKey(launchItem)}`} theme={theme} host={host} layout={{ ...layout, compact }} navigation={navigation}
      item={allItems.find(item => itemKey(item) === itemKey(launchItem)) ?? launchItem} open={launchOpen} onOpenChange={setLaunchOpen} /> : null}
    {compact && sheet?.mode === "detail" && sheetItem ? <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 30, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
        <IconButton theme={theme} icon="ChevronLeft" label={t("board.backToNotes")} onPress={closeSheet} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{sheetTitle}</Text>
        <IconButton theme={theme} icon="Pencil" label={t("detail.edit")} disabled={pendingKey === itemKey(sheetItem) || quickBusy} onPress={() => actions.edit(sheetItem)} />
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, paddingBottom: 96 }}>
        {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
        <NoteDetail key={itemKey(sheetItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); setErase({ item: sheetItem }); }} item={sheetItem} project={projectOf(sheetItem.projectId)} actions={actions} busy={pendingKey === itemKey(sheetItem) || quickBusy} compact
          onRestoreVersion={revision => restoreVersion(sheetItem, revision)} onRepairHistory={revision => repairHistory(sheetItem, revision)} quick={quickFor(sheetItem)} launches={launches} hideStart {...filing(sheetItem)} />
      </ScrollView>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, flexDirection: "row", gap: space.sm, padding: space.md, backgroundColor: colors.surface1, borderTopWidth: hairline, borderTopColor: colors.border }}>
        {sheetItem.deletedAt ? <Button theme={theme} label={t("detail.restore")} icon="RotateCcw" grow onPress={() => actions.restore(sheetItem)} />
          : <Button theme={theme} variant="primary" icon={sheetItem.status === "done" ? "RotateCcw" : "Check"} label={sheetItem.status === "done" ? t("library.doing") : STATUS_LABELS.done} grow busy={pendingKey === itemKey(sheetItem) || quickBusy}
            onPress={() => actions.status(sheetItem, sheetItem.status === "done" ? "todo" : "done")} />}
        {sheetItem.kind === "task" && !sheetItem.deletedAt ? <Button theme={theme} label={t("detail.start")} icon="Play" grow onPress={() => actions.start(sheetItem)} /> : null}
      </View>
    </View> : null}
    <TaxonomyManager theme={theme} open={manageOpen} onClose={() => { setManageOpen(false); setOperationError(null); }} pools={pools} modules={modules} stats={stats} apply={applyTaxonomy}
      error={operationError} onDismiss={() => setOperationError(null)} />
    </View>
  </View>;
}
