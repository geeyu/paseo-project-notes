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
import { ProjexDialog } from "./projex-ui";
import { DUE_FILTERS, collectTags, matchesDue, tagKey, type DueFilter } from "../shared/organize";
import { EditorForm, editorFor, newFields, type Editor } from "./editor";
import { ActionMenu, Banner, Button, Chip, EmptyState, IconButton, InlineInput, SearchField, Segmented, Skeleton, Spacer, SyncStatus, Toolbar, fontSize, hairline, isDarkTheme, radius, relativeTime, space, toneColor, withAlpha, type MenuAction } from "./kit";
import { LaunchDialog, rememberedAgentId } from "./launch";
import { orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import { inferFields } from "../shared/infer";
import { mergeDashboard, patchDashboard, pollInterval, type DashboardData } from "./sync";
import { GroupHeader, KIND_ICONS, KIND_LABELS, KIND_TONES, NoteCard, NoteRow, PrimaryIconButton, STATUSES, STATUS_LABELS, STATUS_TONES, StatusGlyph, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES, workTypeOf, itemKey, statusColor, statusText, type NoteActions } from "./ui";
import { useForeground } from "./visibility";
import { searchText } from "./search";
import type { AgentDirectory } from "./agent-directory";
import { launchEntries, primaryLaunch } from "./launch-status";
import type { QuickStore } from "./quick-store";
import { useLaunchLinks, WorkspaceBinder } from "./launch-ui";
import { DESIGN_BATCH, useDesignStatus } from "./design";
import { designTarget, type DesignOpener } from "./design-open";
import { QuickManager, QuickStrip, isTemplate, quickChanges, quickCorrections, useQuickList, useQuickSave } from "./quick-ui";
import { quickRef, type QuickEntry } from "../shared/quick";
import { readTaxonomyRpc, writeTaxonomyRpc, type Module, type Pool, type SavedFilter, type Taxonomy, type TaxonomyOperation } from "../shared/taxonomy";
import { DesignSlides, type DesignSlideTarget } from "./design-slides";
import { DesignsPanel } from "./designs";
import { ExportPanel } from "./export";

/** Live copies the resident plugin keeps for the board: the agent directory and the quick prompt list. */
export interface NotesServices { directory: AgentDirectory; quick: QuickStore; openDesign?: DesignOpener }

const kindNoun = (kind: NoteKind) => kind === "task" ? t("board.taskNoun") : kind === "prompt" ? t("board.promptNoun") : t("board.ideaNoun");

type HostProps = PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"] };
type Sheet = { mode: "detail"; key: string } | { mode: "editor"; editor: Editor; returnTo: string | null };
type Section = { key: string; title: string; items: BoardItem[]; collapsible: boolean; status?: TaskStatus; projectId?: string };
type Selection = { kind: "all" } | { kind: "needs" } | { kind: "doing" } | { kind: "bugs" } | { kind: "pool"; poolId: string } | { kind: "module"; poolId: string; moduleId: string } | { kind: "filter"; filterId: string };
const NO_PROJECTS: BoardProject[] = [];
const NO_BOARDS: BoardSnapshot[] = [];
const NO_UNAVAILABLE: UnavailableBoard[] = [];
/** Below this width (or when the host says so) one pane at a time: lists with collapsible sections, sheets for detail. */
const COMPACT_BELOW = 560;
/** Three status columns need this much width; below it the list stays the readable fallback. */
const BOARD_MIN_WIDTH = 620;
/** Phones read what is running first; the wide board keeps the 待办 → 已完成 flow. */
const COMPACT_ORDER: TaskStatus[] = ["doing", "todo", "done"];
type ViewState = { kind: NoteKind; selection: Selection; boardLayout: boolean; typeFilter: "all" | "requirement" | "bug" | "chore" };
/** The last place this host was left in: reopening the plugin returns there instead of to 全部任务. */
function readViewState(hostId: string): Partial<ViewState> | null {
  try {
    const raw = globalThis.localStorage?.getItem(`project-notes.view.${hostId}`);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ViewState>;
    const okKind = value.kind === "task" || value.kind === "prompt" || value.kind === "idea";
    const okSelection = value.selection && typeof value.selection === "object" && ["all", "needs", "doing", "bugs", "pool", "module", "filter"].includes(value.selection.kind);
    const okType = value.typeFilter === undefined || ["all", "requirement", "bug", "chore"].includes(value.typeFilter);
    return { ...(okKind ? { kind: value.kind } : {}), ...(okSelection ? { selection: value.selection } : {}), ...(typeof value.boardLayout === "boolean" ? { boardLayout: value.boardLayout } : {}), ...(okType ? { typeFilter: value.typeFilter } : {}) };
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

/** One tab of the two-level filter: a pool, a module, or a saved view. */
function TabChip({ theme, label, count, selected, icon, tone, onPress }: {
  theme: PluginTheme; label: string; count?: number; selected: boolean; icon?: string; tone?: "info" | "violet" | "success"; onPress(): void;
}) {
  const { colors } = theme;
  return <Pressable accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected }} onPress={onPress}
    style={state => ({ flexDirection: "row", alignItems: "center", gap: 6, height: 32, paddingHorizontal: space.sm + 2, borderRadius: 9, borderWidth: hairline,
      borderColor: selected ? toneColor(theme, tone ?? "info", "line") : colors.border,
      backgroundColor: selected ? toneColor(theme, tone ?? "info", "soft") : (state as { hovered?: boolean }).hovered ? colors.surface2 : "transparent" })}>
    {icon ? <Icon name={icon} size={13} color={selected ? toneColor(theme, tone ?? "info", "mark") : colors.foregroundMuted} /> : null}
    <Text numberOfLines={1} style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{label}</Text>
    {count !== undefined ? <Text style={{ color: selected ? toneColor(theme, tone ?? "info", "mark") : colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
  </Pressable>;
}

/** Creates and deletes saved views: a name plus any of pool, module, type and status. */
function FilterDialog({ theme, open, onClose, pools, modules, filters, busy, apply }: {
  theme: PluginTheme; open: boolean; onClose(): void; pools: readonly Pool[]; modules: readonly Module[]; filters: readonly SavedFilter[]; busy: boolean;
  apply(operation: TaxonomyOperation): Promise<boolean>;
}) {
  const { colors } = theme;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [poolId, setPoolId] = useState<string | null>(null);
  const [moduleId, setModuleId] = useState<string | null>(null);
  const [workType, setWorkType] = useState<SavedFilter["workType"]>(null);
  const [status, setStatus] = useState<SavedFilter["status"]>(null);
  const reset = () => { setEditingId(null); setName(""); setPoolId(null); setModuleId(null); setWorkType(null); setStatus(null); };
  useEffect(() => { if (open) reset(); }, [open]);
  const edit = (filter: SavedFilter) => {
    setEditingId(filter.id); setName(filter.name); setPoolId(filter.poolId); setModuleId(filter.moduleId);
    setWorkType(filter.workType); setStatus(filter.status);
  };
  const save = async () => {
    if (!name.trim() || busy) return;
    const filter = { name: name.trim(), poolId, moduleId, workType, status };
    const saved = editingId ? await apply({ type: "filter.update", id: editingId, filter }) : await apply({ type: "filter.create", filter });
    if (saved) onClose();
  };
  const row = (label: string, children: ReactNode) => <View style={{ gap: space.xs }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{label}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>{children}</View>
  </View>;
  const none = (selected: boolean, onPress: () => void) => <Chip theme={theme} label={t("library.filterAny")} selected={selected} onPress={onPress} />;
  return <Modal title={editingId ? t("library.editFilter") : t("library.newFilter")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <InlineInput theme={theme} value={name} onChangeText={setName} autoFocus placeholder={t("library.filterName")} maxLength={40} onSubmitEditing={() => void save()}
        minHeight={38} style={{ backgroundColor: colors.surface1 }} />
      {row(t("library.filterPool"), <>
        {none(poolId === null, () => { setPoolId(null); setModuleId(null); })}
        {pools.map(pool => <Chip key={pool.id} theme={theme} label={pool.name} selected={poolId === pool.id} onPress={() => { setPoolId(pool.id); setModuleId(null); }} />)}
      </>)}
      {row(t("library.filterModule"), <>
        {none(moduleId === null, () => setModuleId(null))}
        {modules.filter(module => !poolId || module.poolId === poolId).map(module => <Chip key={module.id} theme={theme} label={module.name} selected={moduleId === module.id} onPress={() => setModuleId(module.id)} />)}
        <Chip theme={theme} label={t("checklist.ungrouped")} selected={moduleId === "__ungrouped__"} onPress={() => setModuleId("__ungrouped__")} />
      </>)}
      {row(t("editor.workType"), <>
        {none(workType === null, () => setWorkType(null))}
        {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} tone={WORK_TYPE_TONES[type]} selected={workType === type} onPress={() => setWorkType(type)} />)}
      </>)}
      {row(t("editor.status"), <>
        {none(status === null, () => setStatus(null))}
        {(["todo", "doing", "done"] as const).map(value => <Chip key={value} theme={theme} label={STATUS_LABELS[value]} selected={status === value} onPress={() => setStatus(value)} />)}
      </>)}
      <View style={{ flexDirection: "row", gap: space.sm }}>
        <Button theme={theme} label={t("editor.save")} variant="primary" disabled={!name.trim() || busy} onPress={() => void save()} />
        {editingId ? <Button theme={theme} label={t("board.cancel")} onPress={reset} /> : null}
      </View>
      {filters.length ? <View style={{ gap: space.xs, borderTopWidth: hairline, borderTopColor: colors.border, paddingTop: space.sm }}>
        {filters.map(filter => <View key={filter.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, borderRadius: radius.sm,
          backgroundColor: editingId === filter.id ? colors.surface1 : "transparent" }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("library.editFilterNamed", { name: filter.name })} onPress={() => edit(filter)}
            style={state => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36, paddingHorizontal: space.sm, borderRadius: radius.sm,
              backgroundColor: (state as { hovered?: boolean }).hovered ? colors.surface1 : "transparent" })}>
            <Icon name="Filter" size={13} color={colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small }}>{filter.name}</Text>
            <Icon name="Pencil" size={13} color={colors.foregroundMuted} />
          </Pressable>
          <IconButton theme={theme} icon="ChevronUp" size="sm" label={t("library.moveFilterUp", { name: filter.name })} disabled={busy || filters.indexOf(filter) === 0}
            onPress={() => void apply({ type: "filter.move", id: filter.id, delta: -1 })} />
          <IconButton theme={theme} icon="ChevronDown" size="sm" label={t("library.moveFilterDown", { name: filter.name })} disabled={busy || filters.indexOf(filter) === filters.length - 1}
            onPress={() => void apply({ type: "filter.move", id: filter.id, delta: 1 })} />
          <IconButton theme={theme} icon="Trash2" size="sm" label={t("library.deleteFilter", { name: filter.name })} disabled={busy}
            onPress={() => { if (editingId === filter.id) reset(); void apply({ type: "filter.delete", id: filter.id }); }} />
        </View>)}
      </View> : null}
    </Modal.Content>
  </Modal>;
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

/** Adds, renames and deletes pools and modules. Small on purpose: the tree is set up once and then lived in. */
function TaxonomyManager({ theme, open, onClose, pools, modules, repos, stats, apply, error, onDismiss }: {
  theme: PluginTheme; open: boolean; onClose(): void; pools: readonly Pool[]; modules: readonly Module[]; repos: readonly { id: string; name: string }[];
  stats: { pool: Map<string, number>; module: Map<string, number> }; apply(operation: TaxonomyOperation): Promise<boolean>; error?: string | null; onDismiss?(): void;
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
        <InlineInput theme={theme} value={poolName} onChangeText={setPoolName} placeholder={t("library.poolName")} onSubmitEditing={() => void submitPool()}
          minHeight={38} style={{ flex: 1, backgroundColor: colors.surface1 }} />
        <Button theme={theme} label={t("library.newPool")} icon="Plus" size="sm" disabled={!poolName.trim()} onPress={() => void submitPool()} />
      </View>
      {pools.map(pool => <View key={pool.id} style={{ gap: space.xs, paddingTop: space.sm, borderTopWidth: hairline, borderTopColor: colors.border }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="Folder" size={14} color={colors.foregroundMuted} />
          {renaming?.type === "pool" && renaming.id === pool.id
            ? <>
              <InlineInput theme={theme} value={renaming.name} onChangeText={name => setRenaming({ ...renaming, name })} autoFocus minHeight={34} style={{ flex: 1 }} />
              <Button theme={theme} label={t("editor.save")} size="sm" onPress={() => void apply({ type: "pool.update", id: pool.id, name: renaming.name.trim() }).then(ok => { if (ok) setRenaming(null); })} />
            </>
            : <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{pool.name}</Text>}
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{stats.pool.get(pool.id) ?? 0}</Text>
          <IconButton theme={theme} icon="Pencil" size="sm" label={t("library.rename")} onPress={() => setRenaming({ type: "pool", id: pool.id, name: pool.name })} />
          {confirming === pool.id
            ? <Button theme={theme} label={t("board.confirmPurge")} size="sm" tone="danger" onPress={() => void apply({ type: "pool.delete", id: pool.id }).then(ok => { if (ok) setConfirming(null); })} />
            : <IconButton theme={theme} icon="Trash2" size="sm" label={t("library.deletePool")} onPress={() => setConfirming(pool.id)} />}
        </View>
        {/* A pool's launch defaults: the first repository is the default, the rest are the only alternatives. */}
        <View style={{ gap: space.xs, paddingLeft: space.lg }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("library.repoBind")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {repos.map(repo => {
              const at = (pool.repoIds ?? []).indexOf(repo.id), selected = at >= 0;
              return <Chip key={repo.id} theme={theme} label={selected && at === 0 ? `${repo.name} · ${t("library.repoDefault")}` : repo.name} selected={selected}
                onPress={() => void apply({ type: "pool.update", id: pool.id, repoIds: selected ? (pool.repoIds ?? []).filter(id => id !== repo.id) : [...(pool.repoIds ?? []), repo.id] })} />;
            })}
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>{(pool.repoIds ?? []).length ? t("library.repoBindHint") : t("library.repoNone")}</Text>
        </View>
        {modules.filter(module => module.poolId === pool.id).map(module => <View key={module.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingLeft: space.lg }}>
          {renaming?.type === "module" && renaming.id === module.id
            ? <>
              <InlineInput theme={theme} value={renaming.name} onChangeText={name => setRenaming({ ...renaming, name })} autoFocus minHeight={32} style={{ flex: 1 }} />
              <Button theme={theme} label={t("editor.save")} size="sm" onPress={() => void apply({ type: "module.update", id: module.id, name: renaming.name.trim() }).then(ok => { if (ok) setRenaming(null); })} />
            </>
            : <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small }}>{module.name}</Text>}
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{stats.module.get(module.id) ?? 0}</Text>
          <IconButton theme={theme} icon="Pencil" size="sm" label={t("library.rename")} onPress={() => setRenaming({ type: "module", id: module.id, name: module.name })} />
          <IconButton theme={theme} icon="Trash2" size="sm" label={t("library.deleteModule")} onPress={() => void apply({ type: "module.delete", id: module.id })} />
        </View>)}
        {addingModuleFor === pool.id
          ? <View style={{ flexDirection: "row", gap: space.sm, paddingLeft: space.lg }}>
            <InlineInput theme={theme} value={moduleName} onChangeText={setModuleName} autoFocus placeholder={t("library.moduleName")} onSubmitEditing={() => void submitModule(pool.id)}
              minHeight={34} style={{ flex: 1 }} />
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
  const orchestrate = useRpc(orchestrateRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const starting = useRef(new Set<string>());
  const lastRequest = useRef<{ fingerprint: string; id: string } | null>(null);
  const initialView = useMemo(() => readViewState(host.id), [host.id]);
  const [selection, setSelection] = useState<Selection>(initialView?.selection ?? { kind: "all" });
  const [typeFilter, setTypeFilter] = useState<"all" | "requirement" | "bug" | "chore">(initialView?.typeFilter ?? "all");
  const [kind, setKind] = useState<NoteKind>(params?.view === "quick" ? "prompt" : initialView?.kind ?? "task");
  const [search, setSearch] = useState("");
  const [trash, setTrash] = useState(false);
  const [dueFilter, setDueFilter] = useState<DueFilter>("all");
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [projexOpen, setProjexOpen] = useState(false);
  const [slidesTarget, setSlidesTarget] = useState<DesignSlideTarget | null>(null);
  const [slidesOpen, setSlidesOpen] = useState(false);
  const [designsOpen, setDesignsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [boardLayout, setBoardLayout] = useState(initialView?.boardLayout ?? true);
  // Phones: one status page at a time behind three tabs, swiped or tapped.
  const [mobileStatus, setMobileStatus] = useState<TaskStatus>("doing");
  const [pagerWidth, setPagerWidth] = useState(0);
  const pagerRef = useRef<ElementRef<typeof ScrollView>>(null);
  const [closedSections, setClosedSections] = useState<ReadonlySet<string>>(() => new Set(["status:done"]));
  const [sheet, setSheet] = useState<Sheet | null>(null);
  // The detail trail: card opens reset it; moving to a parent or child pushes, and the phone back button pops.
  const [detailStack, setDetailStack] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuHint, setMenuHint] = useState("");
  const [manageOpen, setManageOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  const [moving, setMoving] = useState<BoardItem[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [cardMenu, setCardMenu] = useState<BoardItem | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [erase, setErase] = useState<{ item: BoardItem } | { boards: BoardSnapshot[]; count: number } | null>(null);
  const [erasing, setErasing] = useState(false);
  const [launchItem, setLaunchItem] = useState<BoardItem | null>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [bindItem, setBindItem] = useState<BoardItem | null>(null);
  const unbindWorkspace = useRpc(unbindWorkspaceRpc);
  // Where to come back to when the launch dialog closes: opening it from a note's detail must not drop the detail.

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
  const filters = taxonomy.data?.filters ?? NO_FILTERS;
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
  const repos = useMemo(() => projects.filter(project => project.id !== INBOX_PROJECT_ID && !project.retired && project.path.trim()).map(project => ({ id: project.id, name: project.name })), [projects]);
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
  const filterById = useMemo(() => new Map(filters.map(filter => [filter.id, filter])), [filters]);
  const activeFilter = selection.kind === "filter" ? filterById.get(selection.filterId) ?? null : null;
  const moduleById = useMemo(() => new Map(modules.map(module => [module.id, module])), [modules]);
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
    else if (selection.kind === "filter" && !filters.some(filter => filter.id === selection.filterId)) setSelection({ kind: "all" });
  }, [taxonomy.data, pools, modules, filters, selection]);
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
  // Opened from an agent's 项目 pill: land on that task, in its module, with the detail already open.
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
    setDetailStack([itemKey(item)]);
    setSheet({ mode: "detail", key: itemKey(item) });
  }, [params, allItems, poolOf]);
  useEffect(() => {
    if (trash) return;
    try { globalThis.localStorage?.setItem(`project-notes.view.${host.id}`, JSON.stringify({ kind, selection, boardLayout, typeFilter })); } catch { /* storage unavailable: the next open starts at 全部任务 */ }
  }, [host.id, kind, selection, boardLayout, typeFilter, trash]);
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
  const matchesFilter = (item: BoardItem, filter: SavedFilter) =>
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
    if (selection.kind === "filter") { const filter = filterById.get(selection.filterId); return filter ? matchesFilter(item, filter) : false; }
    return true;
  };
  const sorted = useMemo(() => (trash ? trashedItems : activeItems.filter(item => item.kind === kind && inSelection(item) && (kind !== "task" || typeFilter === "all" || workTypeOf(item) === typeFilter))).sort(trash ? byDeletion : compareItems), [activeItems, trashedItems, trash, kind, selection, typeFilter]);
  const indexed = useMemo(() => sorted.map(item => ({ item, text: searchText(item) })), [sorted]);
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
  const kindCounts = useMemo(() => { const counts: Record<NoteKind, number> = { task: 0, prompt: 0, idea: 0 }; for (const item of activeItems) counts[item.kind]++; return counts; }, [activeItems]);
  const boardView = kind === "task" && !trash && !compact && boardLayout && width >= BOARD_MIN_WIDTH;
  // The phone keeps the same three statuses: tabs, swipeable pages, a tinted page per status.
  const mobileBoard = kind === "task" && !trash && compact && boardLayout;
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
        renderItem={({ item }) => <NoteCard theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === itemKey(item)} actions={actions} launches={launches}
          design={designs[item.id] ?? null} onOpenDesign={openDesign}
          selectable={selectedIds !== null} selected={selectedIds?.has(item.id)} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />}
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
    if (trash) return [{ key: "trash", title: "", items: visibleItems, collapsible: false }];
    if (kind === "task") return COMPACT_ORDER.map(status => ({ key: `status:${status}`, title: STATUS_LABELS[status], status, items: byStatus[status], collapsible: true }));
    return [{ key: "all", title: "", items: visibleItems, collapsible: false }];
  }, [trash, kind, visibleItems, byStatus]);
  const sheetItem = sheet?.mode === "detail" ? allItems.find(item => itemKey(item) === sheet.key) ?? null : null;
  // Designs: the notes on screen (and the open sheet, even beyond the batch), read together; pressing the line opens
  // the design canvas on that note's agent.
  const designIds = useMemo(() => {
    const ids = visibleItems.slice(0, DESIGN_BATCH).map(item => item.id);
    if (sheetItem && !ids.includes(sheetItem.id)) ids.push(sheetItem.id);
    return ids;
  }, [visibleItems, sheetItem]);
  const designs = useDesignStatus(host.id, designIds);
  const openDesign = useCallback((itemId: string) => {
    const target = designTarget(launches?.records(itemId));
    if (!target) { toast.show(t("designs.noLaunch"), { variant: "error" }); return; }
    const result = services?.openDesign?.(target.workspaceId, target.agentId) ?? { ok: false as const, reason: "unavailable" as const };
    if (!result.ok) toast.show(result.reason === "unavailable" ? t("designs.unavailable") : t("designs.openFailed", { message: result.message ?? "" }), { variant: "error" });
  }, [launches, services, toast]);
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
  const editorRepos = useMemo(() => reposFor(editor?.fields.poolId), [reposFor, editor?.fields.poolId]);

  const openSection = (key: string) => setClosedSections(current => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; });
  const toggleSection = (key: string) => setClosedSections(current => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  const openCreate = (status: TaskStatus = "todo", returnTo: string | null = null, parent: BoardItem | null = null) => {
    setOperationError(null);
    // A subtask lives in the parent's board, pool, module and work type; its status starts at 待办.
    if (parent) {
      const poolId = parent.poolId ?? parent.projectId;
      const fields: NoteFields = { ...newFields("task", "todo", { poolId, moduleId: parent.moduleId ?? null, workType: parent.workType }), parentId: parent.id, repoId: parent.repoId ?? defaultRepoFor(poolId) };
      setDetailStack(current => current.includes(itemKey(parent)) ? current : [...current, itemKey(parent)]);
      setSheet({ mode: "editor", returnTo: itemKey(parent), editor: { original: null, projectId: parent.projectId, fields } });
      return;
    }
    const activeFilter = selection.kind === "filter" ? filterById.get(selection.filterId) ?? null : null;
    const filedPool = kind === "task" && (selection.kind === "pool" || selection.kind === "module") ? selection.poolId : activeFilter?.poolId ?? null;
    const suggested = defaultProjectId && projects.some(project => project.id === defaultProjectId) ? defaultProjectId : INBOX_PROJECT_ID;
    const poolId = filedPool ?? (projects.some(project => project.id === suggested) ? suggested : INBOX_PROJECT_ID);
    const selectedModule = kind === "task" && selection.kind === "module" ? selection.moduleId : activeFilter?.moduleId ?? null;
    const moduleId = selectedModule && selectedModule !== "__ungrouped__" ? selectedModule : null;
    setSheet({ mode: "editor", returnTo, editor: { original: null, projectId: suggested, fields: { ...newFields(kind, status, { poolId, moduleId }), repoId: defaultRepoFor(poolId) } } });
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
      setKind(fields.kind); setTrash(false); setSearch("");
      // A new card must be visible where it lands: clear any narrowing that would hide it.
      setTypeFilter("all"); setDueFilter("all"); setTagFilter(null);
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
    setKind(fields.kind); setTrash(false);
    if (fields.kind === "task") openSection(`status:${fields.status}`);
    setSheet(returnTo ? { mode: "detail", key: returnTo } : null);
    toast.show(t("board.saved"), { variant: "success" });
  };
  // Web shortcuts, ignored while typing: n creates, t toggles today's deadline filter, e clears filters.
  useEffect(() => {
    if (Platform?.OS !== "web" || typeof window === "undefined" || sheet !== null || projexOpen || slidesOpen || designsOpen || exportOpen || slidesTarget !== null) return;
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
  }, [sheet, projexOpen, slidesOpen, designsOpen, exportOpen, slidesTarget, kind, trash]);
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
  const openMenu = () => {
    const syncedAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt;
    setMenuHint(syncedAt ? t("board.storedAndSynced", { host: host.label, time: relativeTime(syncedAt) }) : t("board.storedAt", { host: host.label }));
    setMenuOpen(true);
  };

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
      const profileId = rememberedAgentId();
      const result = await orchestrate({ launchId: `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`,
        sourceProjectId: item.projectId, itemId: item.id, projectId: item.projectId, ...(item.repoId ? { repoId: item.repoId } : {}), ...(profileId ? { profileId } : {}) });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", host.id] });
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
  const searchField = <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={trash ? t("board.searchTrash") : t("board.search", { kind: kindNoun(kind) })} />;
  const activePoolId = selection.kind === "pool" || selection.kind === "module" ? selection.poolId : activeFilter?.poolId ?? null;
  const selectionPool = activePoolId ? poolById.get(activePoolId) ?? null : null;
  const selectionModule = selection.kind === "module" ? moduleById.get(selection.moduleId) ?? null : null;
  const title = trash ? t("library.trash") : kind === "prompt" ? t("board.promptNoun") : kind === "idea" ? t("board.ideaNoun")
    : activeFilter ? activeFilter.name
      : selection.kind === "needs" ? t("library.needs") : selection.kind === "bugs" ? t("library.bugs")
        : selection.kind === "module" && selection.moduleId === "__ungrouped__" ? t("checklist.ungrouped")
          : selectionModule ? selectionModule.name : selectionPool ? selectionPool.name : t("library.all");
  const titleBlock = <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 1, minWidth: 0 }}>
    {trash ? <IconButton theme={theme} icon="ChevronLeft" label={t("board.backToNotes")} onPress={() => { setTrash(false); setSearch(""); }} /> : null}
    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: compact ? fontSize.body : fontSize.heading, fontWeight: "600" }}>{title}</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{visibleItems.length}</Text>
  </View>;
  const kindTabs = <Segmented theme={theme} size="sm" value={kind} accessibilityLabel={t("library.prompts")} onChange={value => { setKind(value); setTrash(false); if (value !== "task") setSelection({ kind: "all" }); }}
    options={(["task", "prompt", "idea"] as const).map(value => ({ value, label: `${KIND_LABELS[value]} ${kindCounts[value]}` }))} />;
  // Level one: the fixed views and the pools. Level two: that pool's modules, saved views and the type chips.
  const scopeTabs = kind === "task" && !trash ? <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ height: 48, flexGrow: 0, flexShrink: 0 }} contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.sm }}>
    <TabChip theme={theme} label={t("library.all")} count={stats.all} selected={selection.kind === "all"} onPress={() => setSelection({ kind: "all" })} />
    <TabChip theme={theme} icon="BellRing" tone="violet" label={t("library.needs")} count={needsIds.size} selected={selection.kind === "needs"} onPress={() => setSelection({ kind: "needs" })} />
    <TabChip theme={theme} icon="Bug" label={t("library.bugs")} count={stats.bugs} selected={selection.kind === "bugs"} onPress={() => setSelection({ kind: "bugs" })} />
    <View style={{ width: hairline, height: 18, backgroundColor: colors.border }} />
    {pools.map(pool => <TabChip key={pool.id} theme={theme} icon="Folder" label={pool.name} count={stats.pool.get(pool.id) ?? 0}
      selected={activePoolId === pool.id} onPress={() => setSelection({ kind: "pool", poolId: pool.id })} />)}
    <IconButton theme={theme} icon="Settings2" size="sm" label={t("library.manage")} onPress={() => setManageOpen(true)} />
  </ScrollView> : null;
  const poolModules = activePoolId ? modules.filter(module => module.poolId === activePoolId) : [];
  const ungroupedCount = activePoolId ? Math.max(0, (stats.pool.get(activePoolId) ?? 0) - poolModules.reduce((sum, module) => sum + (stats.module.get(module.id) ?? 0), 0)) : 0;
  const filtersVisible = filtersOpen || filtersActive;
  const moduleTabs = kind === "task" && !trash ? <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ height: 40, flexGrow: 0, flexShrink: 0 }} contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingBottom: space.sm }}>
    {activePoolId ? <TabChip theme={theme} label={t("library.moduleAll")} selected={selection.kind === "pool"} onPress={() => setSelection({ kind: "pool", poolId: activePoolId })} /> : null}
    {poolModules.map(module => <TabChip theme={theme} key={module.id} label={module.name} count={stats.module.get(module.id) ?? 0} selected={selection.kind === "module" && selection.moduleId === module.id}
      onPress={() => setSelection({ kind: "module", poolId: activePoolId!, moduleId: module.id })} />)}
    {activePoolId && ungroupedCount > 0 ? <TabChip theme={theme} label={t("checklist.ungrouped")} count={ungroupedCount} selected={selection.kind === "module" && selection.moduleId === "__ungrouped__"}
      onPress={() => setSelection({ kind: "module", poolId: activePoolId, moduleId: "__ungrouped__" })} /> : null}
    {activePoolId || filters.length ? <View style={{ width: hairline, height: 18, backgroundColor: colors.border }} /> : null}
    {filters.map(filter => <TabChip theme={theme} key={filter.id} tone="violet" icon="Filter" label={filter.name} selected={selection.kind === "filter" && selection.filterId === filter.id}
      onPress={() => setSelection({ kind: "filter", filterId: filter.id })} />)}
    <TabChip theme={theme} icon="Plus" label={t("library.filters")} selected={false} onPress={() => setFilterOpen(true)} />
    <TabChip theme={theme} icon="Filter" label={t("board.moreFilters")} selected={filtersVisible} onPress={() => setFiltersOpen(value => !value)} />
    <View style={{ width: hairline, height: 16, backgroundColor: colors.border, marginHorizontal: 2 }} />
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("library.typeLabel")}</Text>
    <Chip theme={theme} label={t("library.typeAll")} selected={typeFilter === "all"} onPress={() => setTypeFilter("all")} />
    {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} tone={WORK_TYPE_TONES[type]} selected={typeFilter === type}
      onPress={() => setTypeFilter(typeFilter === type ? "all" : type)} />)}
  </ScrollView> : null;
  const sync = syncState ? <SyncStatus theme={theme} state={syncState} label={syncState === "syncing" && !compact ? t("board.syncing") : undefined} /> : null;
  const create = trash ? null : compact ? <PrimaryIconButton theme={theme} icon="Plus" label={createLabel} disabled={!board.data} onPress={() => openCreate()} />
    : <Button theme={theme} label={createLabel} icon="Plus" variant="primary" disabled={!board.data} onPress={() => openCreate()} />;
  const more = <IconButton theme={theme} icon="Ellipsis" label={t("board.more")} onPress={openMenu} />;
  const openSlides = () => { setSlidesTarget(null); setSlidesOpen(true); };
  const openDesignSlides = (design: { key: string; slug: string }, artboardId?: string) => { setSlidesTarget({ key: design.key, slug: design.slug, ...(artboardId ? { artboardId } : {}) }); setSlidesOpen(true); };
  const slidesButton = <IconButton theme={theme} icon="Presentation" label={t("board.slides")} active={slidesOpen} onPress={openSlides} />;
  const designsButton = <IconButton theme={theme} icon="Library" label={t("board.designLibrary")} active={designsOpen} onPress={() => setDesignsOpen(true)} />;
  const exportButton = <IconButton theme={theme} icon="Share2" label={t("board.export")} active={exportOpen} onPress={() => setExportOpen(true)} />;
  // Icons appear only while there is room; the same actions stay in 「···」 below that width.
  const wide = width >= 1120, medium = width >= 900;
  const viewButton = <IconButton theme={theme} icon={boardLayout ? "List" : "Columns3"} label={boardLayout ? t("board.viewList") : t("board.viewBoard")} active={!boardLayout} onPress={() => setBoardLayout(value => !value)} />;
  const filterButton = <IconButton theme={theme} icon="Filter" label={t("library.newFilter")} active={typeFilter !== "all"} badge={typeFilter !== "all"} onPress={() => setFilterOpen(true)} />;
  const manageButton = <IconButton theme={theme} icon="FolderTree" label={t("library.manage")} onPress={() => setManageOpen(true)} />;
  const selectButton = <IconButton theme={theme} icon={selectedIds ? "SquareX" : "CheckSquare"} label={selectedIds ? t("library.cancelSelect") : t("library.select")} active={selectedIds !== null}
    onPress={() => setSelectedIds(current => current ? null : new Set())} />;
  const toolbar = compact ? <>
    <Toolbar theme={theme} border={false}>
      {trash ? titleBlock : <View style={{ flex: 1, minWidth: 0 }}>{searchField}</View>}
      <Spacer />{sync}{create}{more}
    </Toolbar>
    {trash ? <View style={{ paddingHorizontal: space.md, paddingBottom: space.sm }}>{searchField}</View> : null}
  </> : <Toolbar theme={theme}>
    {trash ? titleBlock : null}
    <View style={{ flexBasis: 240, flexShrink: 1, minWidth: 160 }}>{searchField}</View>
    <Spacer />
    {kindTabs}
    {medium ? selectButton : null}
    {medium ? viewButton : null}
    {medium ? filterButton : null}
    {!trash ? slidesButton : null}
    {designsButton}
    {exportButton}
    {wide ? manageButton : null}
    {sync}{create}{more}
  </Toolbar>;
  // Deadlines narrow tasks only; tags are collected from the notes in scope so the row never offers an empty filter.
  const dueLabels: Record<DueFilter, string> = { all: t("board.dueAll"), today: t("board.dueToday"), overdue: t("board.dueOverdue"), week: t("board.dueWeek") };
  const filtersBar = filtersVisible && (dueActive || tagsInScope.length) ? <View style={{ borderBottomWidth: hairline, borderBottomColor: colors.border }}>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ height: 40, flexGrow: 0, flexShrink: 0 }} accessibilityLabel={dueActive ? t("board.dueFilterLabel") : t("board.tagsFilterLabel")}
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
    ...(compact && kind !== "task" ? [{ key: "tasks", section: t("board.sectionContent"), label: t("board.taskNoun"), icon: "ListChecks", onPress: () => { setKind("task"); setSelection({ kind: "all" }); } }] : []),
    ...(compact && kind !== "prompt" ? [{ key: "prompts", section: t("board.sectionContent"), label: t("library.prompts"), icon: "Quote", onPress: () => { setKind("prompt"); setTrash(false); setSelection({ kind: "all" }); } }] : []),
    ...(compact && kind !== "idea" ? [{ key: "ideas", section: t("board.sectionContent"), label: t("library.ideas"), icon: "Lightbulb", onPress: () => { setKind("idea"); setTrash(false); setSelection({ kind: "all" }); } }] : []),
    ...(!medium && kind === "task" ? [{ key: "layout", section: t("board.sectionView"), label: boardLayout ? t("board.viewList") : t("board.viewBoard"), icon: boardLayout ? "List" : "Columns3", onPress: () => setBoardLayout(value => !value) }] : []),
    ...(!medium ? [{ key: "select", section: t("board.sectionView"), label: t("library.select"), icon: "CheckSquare", onPress: () => setSelectedIds(current => current ? null : new Set()) }] : []),
    ...(!medium ? [{ key: "filters", section: t("board.sectionView"), label: t("library.filters"), icon: "Filter", onPress: () => setFilterOpen(true) }] : []),
    ...(!wide ? [{ key: "manage", section: t("board.sectionManage"), label: t("library.manage"), icon: "FolderTree", onPress: () => setManageOpen(true) }] : []),
    ...(!trash ? [{ key: "slides", section: t("board.sectionDeliver"), label: t("board.slides"), icon: "Presentation", onPress: openSlides }] : []),
    { key: "designs", section: t("board.sectionDeliver"), label: t("board.designLibrary"), icon: "Library", onPress: () => setDesignsOpen(true) },
    { key: "export", section: t("board.sectionDeliver"), label: t("board.export"), icon: "Share2", onPress: () => setExportOpen(true) },
    { key: "projex", section: t("board.sectionSync"), label: t("projex.title"), icon: "CloudDownload", hint: t("projex.description"), onPress: () => setProjexOpen(true) },
    { key: "trash", section: t("board.sectionMaintain"), label: t("board.trash"), icon: "Trash2", tone: "red", hint: trashedItems.length ? t("board.recoverableCount", { count: trashedItems.length }) : t("board.empty"), onPress: () => { setTrash(true); setSearch(""); } },
    { key: "refresh", section: t("board.sectionMaintain"), label: t("board.refresh"), icon: "RefreshCw", hint: menuHint, onPress: () => void refresh() },
  ];

  // ── Content ────────────────────────────────────────────────────────────────────────────────────────────
  const scopeUnavailable: typeof unavailable = [];
  const empty = () => {
    // Notes that exist but are too large to show must not read as an empty project.
    if (!needle && filtersActive) {
      const title = tagFilter ? t("board.noTagged", { tag: tagFilter }) : dueFilter === "today" ? t("board.emptyToday") : dueFilter === "overdue" ? t("board.emptyOverdue") : t("board.emptyWeek");
      return <EmptyState theme={theme} icon={dueFilter === "overdue" ? "CalendarCheck" : "CalendarClock"} tone="neutral" title={title} action={{ label: t("board.clearFilters"), onPress: clearFilters }} />;
    }
    if (activeFilter) return <EmptyState theme={theme} icon="Filter" tone="violet" title={t("board.emptyFilter", { name: activeFilter.name })}
      action={{ label: t("library.editFilter"), icon: "Pencil", onPress: () => setFilterOpen(true) }} />;
    if (needle) return <EmptyState theme={theme} icon="Search" tone={trash ? "neutral" : KIND_TONES[kind]} title={trash ? t("board.noMatchingNotes", { query: search.trim() }) : t("board.noMatchingKind", { query: search.trim(), kind: kindNoun(kind) })} action={{ label: t("board.clearSearch"), onPress: () => setSearch("") }} />;
    if (trash) return <EmptyState theme={theme} icon="Trash2" tone="neutral" title={t("board.trashEmpty")} />;
    return <EmptyState theme={theme} icon={KIND_ICONS[kind]} tone={KIND_TONES[kind]} title={t("board.noKind", { kind: kindNoun(kind) })} action={{ label: createLabel, icon: "Plus", onPress: () => openCreate() }} />;
  };
  const row = (item: BoardItem) => <NoteRow key={itemKey(item)} theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === itemKey(item)} actions={actions} launches={launches}
    design={designs[item.id] ?? null} onOpenDesign={openDesign}
    selectable={selectedIds !== null} selected={selectedIds?.has(item.id)} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />;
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
      renderItem={({ item }) => <NoteCard theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === itemKey(item)} actions={actions} launches={launches}
        design={designs[item.id] ?? null} onOpenDesign={openDesign}
        selectable={selectedIds !== null} selected={selectedIds?.has(item.id)} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />}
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
  return <View style={{ flex: 1, minHeight: 0 }}>
    {toolbar}
    {scopeTabs}
    {moduleTabs}
    {mobileTabs}
    {selectedIds ? <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ height: 48, flexGrow: 0, flexShrink: 0, borderTopWidth: hairline, borderBottomWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("library.selectedCount", { count: selectedItems.length })}</Text>
      <Button theme={theme} label={t("library.selectAll")} size="sm" variant="ghost" onPress={() => setSelectedIds(new Set(visibleItems.map(item => item.id)))} />
      <Button theme={theme} label={t("library.moveToShort")} icon="FolderInput" size="sm" disabled={!selectedItems.length || bulkBusy} onPress={() => setMoving(selectedItems)} />
      {(["todo", "doing"] as const).map(status => <Button key={status} theme={theme} label={STATUS_LABELS[status]} size="sm" disabled={!selectedItems.length || bulkBusy} onPress={() => void bulkChange(() => ({ status }))} />)}
      <Button theme={theme} label={t("library.archiveDone")} icon="Check" size="sm" disabled={!selectedItems.length || bulkBusy} onPress={() => void bulkChange(() => ({ status: "done" }))} />
      <Button theme={theme} label={t("library.cancelSelect")} size="sm" variant="ghost" onPress={() => setSelectedIds(null)} />
    </ScrollView> : null}
    {filtersBar}
    {operationError && !sheet ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /></View> : null}
    {board.isError && board.data ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={t("board.syncInterrupted")} action={{ label: t("board.retry"), onPress: () => void refresh() }} /></View> : null}
    {unavailable.length > 0 && scopeUnavailable.length === 0 ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={unavailableText(unavailable, projectName)} /></View> : null}
    {services && kind === "prompt" && !trash ? <QuickStrip theme={theme} entries={quickList} compact={compact} onManage={() => { setQuickError(null); setQuickOpen(true); }} /> : null}
    <View style={{ flex: 1, minHeight: 0 }}>{content}</View>

    <Modal title={sheetTitle} open={sheet !== null && (sheet.mode === "editor" || (sheetItem !== null && !compact))} onOpenChange={open => { if (!open) dismissSheet(); }}>
      {/* The editor bounds its own scrolling so 保存 stays pinned; the detail is content-sized. */}
      <Modal.Content scrollable={!editor} contentContainerStyle={editor ? { padding: 0, gap: 0 } : { padding: space.xl, paddingBottom: 96, gap: space.lg }}>
        {sheet?.mode === "detail" && sheetItem ? <>
          {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
          <NoteDetail key={itemKey(sheetItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); setErase({ item: sheetItem }); }} item={sheetItem} project={projectOf(sheetItem.projectId)} actions={actions} busy={pendingKey === itemKey(sheetItem) || quickBusy} compact={compact} onRestoreVersion={revision => restoreVersion(sheetItem, revision)} onRepairHistory={revision => repairHistory(sheetItem, revision)} quick={quickFor(sheetItem)} launches={launches} design={designs[sheetItem.id] ?? null} onOpenDesign={() => openDesign(sheetItem.id)} {...filing(sheetItem)}
            parentChain={detailTree?.chain} parentMissing={detailTree?.missing} parentMore={detailTree?.more} children={detailChildren}
            onBindWorkspace={() => setBindItem(sheetItem)} onUnbindWorkspace={launchId => void unbindWorkspaceFrom(launchId)}
            onOpenItem={target => openDetail(target, true)} onCreateChild={() => openCreate("todo", itemKey(sheetItem), sheetItem)} onChooseAgent={sheetItem.deletedAt ? undefined : () => chooseAgent(sheetItem)} />
        </> : null}
        {editor ? <EditorForm theme={theme} hostId={host.id} editor={editor} projectName={projectOf(editor.projectId)?.name ?? editor.projectId} parentTitle={editorParent?.title ?? null} busy={mutation.isPending} compact={compact} error={operationError} changedElsewhere={editorChangedElsewhere}
          pools={pools} modules={modules} repos={editorRepos} knownTags={knownTags} onFiling={(poolId, moduleId) => updateDraft({ poolId, moduleId, repoId: defaultRepoFor(poolId) })} onManage={() => setManageOpen(true)} defaultRepo={defaultRepoFor}
          onCancel={cancelEditor} onSave={fields => void save(false, fields)} onStart={fields => void save(true, fields)} onChooseAgent={fields => void startWithAgent(fields)} onCopyDraft={fields => void copy(`${fields.title}\n\n${fields.body}`.trim())}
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
    <DesignSlides theme={theme} open={slidesOpen && slidesTarget === null} initial={null}
      onClose={() => { setSlidesOpen(false); setSlidesTarget(null); }} />
    <DesignSlides theme={theme} open={slidesOpen && slidesTarget !== null} initial={slidesTarget}
      onClose={() => { setSlidesOpen(false); setSlidesTarget(null); }} />
    <DesignsPanel theme={theme} open={designsOpen} onClose={() => setDesignsOpen(false)}
      onOpenSlides={(design, artboardId) => openDesignSlides(design, artboardId)} />
    <ExportPanel theme={theme} open={exportOpen} onClose={() => setExportOpen(false)} />
    <ProjexDialog theme={theme} projectId={defaultProjectId ?? INBOX_PROJECT_ID} open={projexOpen} onOpenChange={setProjexOpen} onSynced={() => void refresh()} />
    {services ? <QuickManager theme={theme} open={quickOpen} onClose={() => { setQuickOpen(false); setQuickError(null); }} entries={quickList} find={quickNote} busy={quickBusy} error={quickError}
      onMove={(entry, delta) => void changeQuick(quickChanges.move(quickRef(entry), delta))} onRemove={entry => void changeQuick(quickChanges.remove([quickRef(entry)]), t("board.quickRemoved"))} /> : null}
    {launchItem ? <LaunchDialog key={`${host.id}:${itemKey(launchItem)}`} theme={theme} host={host} layout={{ ...layout, compact }} navigation={navigation}
      repoIds={reposFor(launchItem.poolId ?? launchItem.projectId).map(repo => repo.id)} defaultRepoId={launchItem.repoId ?? defaultRepoFor(launchItem.poolId ?? launchItem.projectId)}
      item={allItems.find(item => itemKey(item) === itemKey(launchItem)) ?? launchItem} open={launchOpen} onOpenChange={closeLaunch} /> : null}
    {compact && sheet?.mode === "detail" && sheetItem ? <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 30, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
        <IconButton theme={theme} icon="ChevronLeft" label={t("board.backToNotes")} onPress={backFromDetail} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{sheetTitle}</Text>
        <IconButton theme={theme} icon="Pencil" label={t("detail.edit")} disabled={pendingKey === itemKey(sheetItem) || quickBusy} onPress={() => actions.edit(sheetItem)} />
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, paddingBottom: 120 }}>
        {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
        <NoteDetail key={itemKey(sheetItem)} theme={theme} hostId={host.id} onPurge={() => { setOperationError(null); setErase({ item: sheetItem }); }} item={sheetItem} project={projectOf(sheetItem.projectId)} actions={actions} busy={pendingKey === itemKey(sheetItem) || quickBusy} compact
          onRestoreVersion={revision => restoreVersion(sheetItem, revision)} onRepairHistory={revision => repairHistory(sheetItem, revision)} quick={quickFor(sheetItem)} launches={launches} design={designs[sheetItem.id] ?? null} onOpenDesign={() => openDesign(sheetItem.id)} hideStart hideEdit {...filing(sheetItem)}
          parentChain={detailTree?.chain} parentMissing={detailTree?.missing} parentMore={detailTree?.more} children={detailChildren}
          onBindWorkspace={() => setBindItem(sheetItem)} onUnbindWorkspace={launchId => void unbindWorkspaceFrom(launchId)}
          onOpenItem={target => openDetail(target, true)} onCreateChild={() => openCreate("todo", itemKey(sheetItem), sheetItem)} onChooseAgent={sheetItem.deletedAt ? undefined : () => chooseAgent(sheetItem)} />
      </ScrollView>
      <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, flexDirection: "row", gap: space.sm, padding: space.md, backgroundColor: colors.surface1, borderTopWidth: hairline, borderTopColor: colors.border }}>
        {sheetItem.deletedAt ? <Button theme={theme} label={t("detail.restore")} icon="RotateCcw" grow onPress={() => actions.restore(sheetItem)} />
          : sheetItem.kind === "task" ? <Button theme={theme} variant="primary" icon={sheetItem.status === "done" ? "RotateCcw" : "Check"} label={sheetItem.status === "done" ? t("library.doing") : STATUS_LABELS.done} grow busy={pendingKey === itemKey(sheetItem) || quickBusy}
            onPress={() => actions.status(sheetItem, sheetItem.status === "done" ? "todo" : "done")} /> : null}
        {!sheetItem.deletedAt ? <Button theme={theme} label={sheetItem.kind === "task" && sheetItem.projectId !== INBOX_PROJECT_ID ? t("detail.orchestrate") : t("detail.start")}
          icon="Play" variant={sheetItem.kind === "task" ? "secondary" : "primary"} grow busy={pendingKey === itemKey(sheetItem)} onPress={() => actions.start(sheetItem)} /> : null}
      </View>
    </View> : null}
    <WorkspaceBinder theme={theme} hostId={host.id} item={bindItem} open={bindItem !== null} onOpenChange={open => { if (!open) setBindItem(null); }} />
    <TaxonomyManager theme={theme} open={manageOpen} onClose={() => { setManageOpen(false); setOperationError(null); }} pools={pools} modules={modules} repos={repos} stats={stats} apply={applyTaxonomy}
      error={operationError} onDismiss={() => setOperationError(null)} />
    <FilterDialog theme={theme} open={filterOpen} onClose={() => setFilterOpen(false)} pools={pools} modules={modules} filters={filters} busy={false} apply={applyTaxonomy} />
    <MoveDialog theme={theme} open={moving !== null} count={moving?.length ?? 0} pools={pools} modules={modules} onClose={() => setMoving(null)} onMove={(poolId, moduleId) => void moveSelected(poolId, moduleId)} />
    <ActionMenu theme={theme} title={cardMenu?.title ?? ""} open={cardMenu !== null} onClose={() => setCardMenu(null)} actions={cardMenu ? [
      { key: "open", label: t("library.openTask"), icon: "Maximize2", onPress: () => actions.open(cardMenu) },
      ...(cardMenu.kind === "task" && cardMenu.deletedAt === null ? [{ key: "child", section: t("board.sectionContent"), label: t("detail.newChild"), icon: "Layers", onPress: () => openCreate("todo", itemKey(cardMenu), cardMenu) }] : []),
      { key: "edit", section: t("board.sectionContent"), label: t("detail.edit"), icon: "Pencil", onPress: () => setSheet({ mode: "editor", editor: editorFor(cardMenu), returnTo: null }) },
      { key: "move", section: t("board.sectionView"), label: t("detail.move"), icon: "FolderInput", onPress: () => setMoving([cardMenu]) },
      { key: "pin", section: t("board.sectionManage"), label: cardMenu.pinned ? t("detail.pinned") : t("detail.pin"), icon: "Pin", onPress: () => actions.update(cardMenu, { pinned: !cardMenu.pinned }) },
      { key: "priority", section: t("board.sectionManage"), label: cardMenu.priority === "high" ? t("detail.priority") : t("detail.markPriority"), icon: "Flag", onPress: () => actions.update(cardMenu, { priority: cardMenu.priority === "high" ? "normal" : "high" }) },
      ...(cardMenu.deletedAt === null ? [      { key: "launch", section: t("board.sectionManage"), label: t("launchUi.settings"), icon: "Settings2", onPress: () => chooseAgent(cardMenu) }] : []),
      { key: "delete", section: t("board.sectionMaintain"), label: t("detail.delete"), icon: "Trash2", tone: "danger", onPress: () => actions.remove(cardMenu) },
    ] : []} />
  </View>;
}
