import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ElementRef, type ReactElement, type ReactNode } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem, type BoardProject, type TaskStatus } from "../shared/board";
import { effectiveItemPoolId, resolvePoolDisplayName, sanitizeDesignLabel } from "../shared/display-labels";
import { NO_REPO_ID, type DesignStatus } from "../shared/launch";
import { reportExportRpc, reportListRpc } from "../shared/report-rpc";
import { defaultShareHostConfig, toReportExportRpcInput, type AttachedReportSummary, type DesignLibraryEntryView, type ExportRecord, type ShareHostCandidate, type ShareHostConfig } from "../shared/report-schema";
import type { SpaceInboxDesign, SpaceInboxEntry, SpaceInboxTask } from "../shared/space-checklist";
import type { WorkTreeRollup } from "../shared/tree";
import { COMPACT_BELOW, useBoardController, useBoardDashboard, type HostProps, type NotesServices } from "./board-controller";
import { InboxView } from "./board-inbox-view";
import { BoardOverlays, type DesignCreatePrefill } from "./board-overlays";
import { isInboxItem, isWorkItem } from "./board-selectors";
import { BoardActiveFilterBar, BoardFilterBar, BoardToolbar } from "./board-toolbar";
import { DesignGallery } from "./design-gallery";
import { copyShareUrl, displayShareUrl } from "./export";
import { Banner, Button, EmptyState, IconButton, NO_WRAP_LABEL, Skeleton, Spacer, SurfaceVisibilityContext, control, fontSize, hairline, iconSize, isDarkTheme, radius, space, toneColor, withAlpha } from "./kit";
import type { LaunchLinks } from "./launch-ui";
import { resolveHostId, type ResolvedDesignAuthorityRef } from "./primitives/host-bridge";
import { StatusGlyph } from "./primitives/task-status";
import { queryKeys, useHostWorkspaceStateInvalidation } from "./queries/keys";
import { SpacesGlobalView } from "./spaces-global-view";
import type { BoardPatchInput, DashboardData } from "./sync";
import { WorkTreeView } from "./tree-view";
import { activeFilterList, GroupHeader, KIND_ICONS, NeedsYouStrip, NoteCard, NoteRow, STATUSES, STATUS_LABELS, STATUS_TONES, itemKey, statusColor, statusText, type NoteActions } from "./ui";
import { useBoardKeyboard } from "./use-board-keyboard";
import { useForeground } from "./use-foreground";
import { useQueryClient, type UseQueryResult } from "@tanstack/react-query";

export type { NotesServices };
export { compareItems } from "./board-controller";

type Section = { key: string; title: string; items: BoardItem[]; collapsible: boolean; status?: TaskStatus; projectId?: string };
type ListEntry = { key: string; item: BoardItem } | { key: string; section: Section; open: boolean } | { key: string; empty: true };

/** Phones read what is running first; the wide board keeps the 待办 → 已完成 flow. */
const COMPACT_ORDER: TaskStatus[] = ["doing", "todo", "done"];
const NO_ATTACHED_REPORTS: AttachedReportSummary[] = [];
const MobileCardSeparator = () => <View style={{ height: space.sm }} />;
const ColumnCardSeparator = () => <View style={{ height: 10 }} />;
const COLUMN_LIST_CONTENT_STYLE = { paddingBottom: space.xl };
const MOBILE_LIST_CONTENT_STYLE = { padding: space.sm, paddingBottom: space.xl, flexGrow: 1 };
const FLAT_LIST_CONTENT_STYLE_COMPACT = { padding: space.sm, gap: 6, paddingBottom: 72 };
const FLAT_LIST_CONTENT_STYLE_WIDE = { padding: space.sm, gap: 6, paddingBottom: space.xxl };
const listEntryKey = (entry: ListEntry) => entry.key;

function statusWashOf(theme: PluginTheme, dark: boolean, status: TaskStatus, strength: number) {
  return status === "todo" || status === "inbox"
    ? theme.colors.surface2
    : withAlpha(statusColor(theme, status), (dark ? 1 : 0.65) * strength);
}

interface BoardColumnProps {
  theme: PluginTheme;
  dark: boolean;
  status: TaskStatus;
  items: BoardItem[];
  canCreate: boolean;
  showPool: boolean;
  asProject: (item: BoardItem) => BoardProject;
  pendingKey: string | null;
  actions: NoteActions;
  launches: LaunchLinks | undefined;
  compact: boolean;
  designs: Readonly<Record<string, DesignStatus | null | undefined>>;
  onOpenDesign: (itemId: string, artboardId?: string | null, slug?: string | null) => void;
  workRollups: ReadonlyMap<string, WorkTreeRollup>;
  boardFlatMode: boolean;
  parentTitles: ReadonlyMap<string, string>;
  selectedIds: ReadonlySet<string> | null;
  activePeekKey: string | null;
  activeFocusKey: string | null;
  keyboardFocusKey: string | null;
  onSelect: (id: string) => void;
  onMore: (item: BoardItem) => void;
  onCreate: (status: TaskStatus) => void;
}

const BoardColumn = memo(function BoardColumn({
  theme, dark, status, items, canCreate, showPool, asProject, pendingKey, actions, launches, compact,
  designs, onOpenDesign, workRollups, boardFlatMode, parentTitles, selectedIds, activePeekKey,
  activeFocusKey, keyboardFocusKey, onSelect, onMore, onCreate,
}: BoardColumnProps) {
  const { colors } = theme;
  const neutral = status === "todo";
  const tone = STATUS_TONES[status];
  const laneBg = neutral ? (dark ? withAlpha(colors.surface1, 0.68) : colors.surface1) : statusWashOf(theme, dark, status, dark ? 0.08 : 0.068);
  const laneBorder = neutral ? withAlpha(colors.border, 0.85) : withAlpha(statusColor(theme, status), dark ? 0.24 : 0.2);
  const countBg = neutral ? colors.surface2 : toneColor(theme, tone, "soft");

  const handleCreate = useCallback(() => onCreate(status), [onCreate, status]);
  const renderItem = useCallback(({ item }: { item: BoardItem }) => {
    const key = itemKey(item);
    const isKeyboardFocused = selectedIds === null && activePeekKey === null && keyboardFocusKey === key;
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activeFocusKey === key;
    const node = (
      <NoteCard
        theme={theme}
        item={item}
        project={showPool ? asProject(item) : null}
        busy={pendingKey === key}
        actions={actions}
        launches={launches}
        compact={compact}
        design={designs[item.id] ?? null}
        onOpenDesign={onOpenDesign}
        rollup={workRollups.get(item.id) ?? null}
        parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
        selectable={selectedIds !== null}
        selected={isSelected}
        onSelect={onSelect}
        onMore={onMore}
      />
    );
    if (!isKeyboardFocused) return node;
    return (
      <View
        testID={`keyboard-focus-${item.id}`}
        style={{
          borderRadius: radius.lg + 2,
          borderWidth: 2,
          borderColor: withAlpha(colors.accent, 0.55),
          padding: 1,
        }}
      >
        {node}
      </View>
    );
  }, [theme, colors.accent, showPool, asProject, pendingKey, actions, launches, compact, designs, onOpenDesign, workRollups, boardFlatMode, parentTitles, selectedIds, activePeekKey, activeFocusKey, keyboardFocusKey, onSelect, onMore]);

  const listEmpty = useMemo(() => (
    <View style={{ minHeight: 84, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, tone, "line") }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
    </View>
  ), [theme, tone, colors.foregroundMuted]);

  return (
    <View style={{
      flex: 1, minWidth: 0, minHeight: 0, borderRadius: radius.lg, borderWidth: hairline,
      borderColor: laneBorder, backgroundColor: laneBg, paddingTop: space.sm, paddingHorizontal: space.sm,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 34, paddingHorizontal: space.xs, marginBottom: space.sm }}>
        <StatusGlyph theme={theme} status={status} size={14} />
        <Text style={{ ...NO_WRAP_LABEL, color: statusText(theme, status), fontSize: fontSize.small, fontWeight: "600" }}>{STATUS_LABELS[status]}</Text>
        <View style={{ flexShrink: 0, minWidth: 22, paddingHorizontal: 7, paddingVertical: 1, borderRadius: radius.full, backgroundColor: countBg, alignItems: "center" }}>
          <Text style={{ ...NO_WRAP_LABEL, color: neutral ? colors.foregroundMuted : statusText(theme, status), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{items.length}</Text>
        </View>
        <Spacer />
        <IconButton theme={theme} icon="Plus" size="sm" label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} disabled={!canCreate} onPress={handleCreate} />
      </View>
      <FlatList
        data={items}
        keyExtractor={itemKey}
        initialNumToRender={10}
        maxToRenderPerBatch={10}
        windowSize={5}
        style={{ flex: 1 }}
        contentContainerStyle={COLUMN_LIST_CONTENT_STYLE}
        ItemSeparatorComponent={ColumnCardSeparator}
        renderItem={renderItem}
        ListEmptyComponent={listEmpty}
      />
    </View>
  );
});

const MobileStatusPage = memo(function MobileStatusPage({
  pagerWidth, theme, dark, status, items, showPool, asProject, pendingKey, actions, launches, compact,
  designs, onOpenDesign, workRollups, boardFlatMode, parentTitles, selectedIds, activePeekKey,
  activeFocusKey, keyboardFocusKey, onSelect, onMore, onCreate,
}: Omit<BoardColumnProps, "canCreate"> & { pagerWidth: number }) {
  const { colors } = theme;
  const handleCreate = useCallback(() => onCreate(status), [onCreate, status]);
  const renderItem = useCallback(({ item }: { item: BoardItem }) => {
    const key = itemKey(item);
    const isKeyboardFocused = selectedIds === null && activePeekKey === null && keyboardFocusKey === key;
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activeFocusKey === key;
    const node = (
      <NoteCard
        theme={theme}
        item={item}
        project={showPool ? asProject(item) : null}
        busy={pendingKey === key}
        actions={actions}
        launches={launches}
        compact={compact}
        design={designs[item.id] ?? null}
        onOpenDesign={onOpenDesign}
        rollup={workRollups.get(item.id) ?? null}
        parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
        selectable={selectedIds !== null}
        selected={isSelected}
        onSelect={onSelect}
        onMore={onMore}
      />
    );
    if (!isKeyboardFocused) return node;
    return (
      <View
        testID={`keyboard-focus-${item.id}`}
        style={{
          borderRadius: radius.lg + 2,
          borderWidth: 2,
          borderColor: withAlpha(colors.accent, 0.55),
          padding: 1,
        }}
      >
        {node}
      </View>
    );
  }, [theme, colors.accent, showPool, asProject, pendingKey, actions, launches, compact, designs, onOpenDesign, workRollups, boardFlatMode, parentTitles, selectedIds, activePeekKey, activeFocusKey, keyboardFocusKey, onSelect, onMore]);

  const listEmpty = useMemo(() => (
    <View style={{ flexGrow: 1, minHeight: 120, alignItems: "center", justifyContent: "center", gap: space.sm, borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, STATUS_TONES[status], "line") }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
      <Button theme={theme} label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} icon="Plus" size="sm" onPress={handleCreate} />
    </View>
  ), [theme, status, colors.foregroundMuted, handleCreate]);

  return (
    <View style={{ width: pagerWidth, flexGrow: 1, minHeight: 0, paddingHorizontal: space.sm, paddingTop: space.xxs, paddingBottom: space.sm }}>
      <View style={{
        flex: 1, minHeight: 0, borderRadius: radius.lg, borderWidth: hairline,
        borderColor: status === "todo" ? colors.border : withAlpha(statusColor(theme, status), dark ? 0.28 : 0.22),
        backgroundColor: statusWashOf(theme, dark, status, dark ? 0.07 : 0.04), overflow: "hidden",
      }}>
        <FlatList
          data={items}
          keyExtractor={itemKey}
          initialNumToRender={10}
          maxToRenderPerBatch={10}
          windowSize={5}
          nestedScrollEnabled
          style={{ flex: 1 }}
          contentContainerStyle={MOBILE_LIST_CONTENT_STYLE}
          ItemSeparatorComponent={MobileCardSeparator}
          renderItem={renderItem}
          ListEmptyComponent={listEmpty}
        />
      </View>
    </View>
  );
});

export function NotesSurface(props: PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"]; openScreen?: PluginScreenProps["openScreen"] }) {
  return <NotesApp key={props.host.id} {...props} />;
}

function NotesApp(props: HostProps & { defaultProjectId?: string }) {
  const { theme, host, layout } = props;
  const [width, setWidth] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [includeTrash, setIncludeTrash] = useState(false);
  const visible = useForeground() && !collapsed;
  const hostId = resolveHostId(host);
  const queryClient = useQueryClient();
  const liveConnected = useHostWorkspaceStateInvalidation({
    queryClient,
    hostId,
    workspaceId: "*",
  });
  const { dashboard, queryKey, patchBoard } = useBoardDashboard(hostId, visible, {
    includeTrash,
    liveConnected,
  });
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width: next, height } = event.nativeEvent.layout;
    setCollapsed(next <= 0 || height <= 0);
    if (next > 0) setWidth(next);
  }, []);
  const compact = width > 0 ? width < COMPACT_BELOW : layout.compact;
  return (
    <SurfaceVisibilityContext.Provider value={visible}>
      <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }} onLayout={onLayout}>
        <Board {...props} dashboard={dashboard} queryKey={queryKey} patchBoard={patchBoard} onIncludeTrashChange={setIncludeTrash} compact={compact} width={width} visible={visible} />
      </View>
    </SurfaceVisibilityContext.Provider>
  );
}

function Board({ theme, host, layout, navigation, openScreen, services, params, dashboard, queryKey, patchBoard, onIncludeTrashChange, compact, width, defaultProjectId, visible }: HostProps & {
  dashboard: UseQueryResult<DashboardData, Error>; queryKey: readonly unknown[]; patchBoard: (board: BoardPatchInput) => void; onIncludeTrashChange?: (includeTrash: boolean) => void; compact: boolean; width: number; defaultProjectId?: string; visible: boolean;
}) {
  const { colors } = theme;
  const c = useBoardController({ host, navigation, openScreen, services, params, defaultProjectId, compact, width, visible, dashboard, queryKey, patchBoard, onIncludeTrashChange });
  const {
    hostId, board, syncState, refresh, errorText, setFilters, pools, filters, activeFilter, setActiveSavedFilterId,
    needsOnly, toggleNeedsOnly, setPoolScope, selectionPool, stats, needsCount, boardLayout, setBoardLayout, boardFlatMode, setBoardFlatMode,
    treeIncludeInbox, setTreeIncludeInbox,
    workCounts, activeItems, activeWorkItems, allItems, visibleItems, byStatus, workRollups, parentTitles,
    boardView, mobileBoard, showPool, isSpacesView, projectName, poolOf, poolById,
    poolLabel, asProject, search, setSearch, needle, settledSearch, resetViewFilters, filterBarOpen, setFilterBarOpen, shortcutsBlocked,
    designs, designLibrary, rawDesigns, openDesignEntry,
    openDesign, view, switchView,
    promptCount, openPromptsScreen,
    setExportOpen, setArchiveTab, setManageOpen, openMenu, closedSections, toggleSection, sheet, setSheet,
    spaceInbox, spaceInboxQuery,
    openNeedsYou, dismissNeedsYou, dismissAllNeedsYou, openInboxSpace, startingSpace, instantStartSpace,
    capturingInbox, quickCaptureInbox, moveInboxToTodo, startInboxItem, attachInboxToParent, changeItemPool, focusInboxCaptureRef,
    createSubtask, stablePromote, stableDemote, stableReparent,
    openCreate, operationError, setOperationError, pendingKey,
    selectedIds, setSelectedIds, selectedItems, toggleSelect, setMoving, bulkBusy, bulkChange, requestBulkDone, bulkDelete, setCardMenu,
    launches, openDetail, actions, unavailable, unavailableText,
  } = c;

  // Phones: one status page at a time behind three tabs, swiped or tapped (lazy-mounted on first visit and kept alive).
  const [mobileStatus, setMobileStatus] = useState<TaskStatus>("doing");
  const [visitedMobileStatuses, setVisitedMobileStatuses] = useState<ReadonlySet<TaskStatus>>(() => new Set<TaskStatus>(["doing"]));
  const [pagerWidth, setPagerWidth] = useState(0);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [internalOverlayOpen, setInternalOverlayOpen] = useState(false);
  const [designCardMenu, setDesignCardMenu] = useState<{ design: DesignLibraryEntryView; step: "menu" | "status" } | null>(null);
  const [designCreateOpen, setDesignCreateOpen] = useState(false);
  const [designCreatePrefill, setDesignCreatePrefill] = useState<DesignCreatePrefill | null>(null);
  const [exportPreset, setExportPreset] = useState<{ key: string; slug: string; title: string } | null>(null);
  const [sharingDesignKey, setSharingDesignKey] = useState<string | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [onboardingVisible, setOnboardingVisible] = useState(false);
  const [inboxOverlayOpen, setInboxOverlayOpen] = useState(false);
  const [keyboardFocusKey, setKeyboardFocusKey] = useState<string | null>(null);
  const searchInputRef = useRef<{ focus?: () => void } | null>(null);
  const toast = useToast();
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const queryClient = useQueryClient();

  const pagerRef = useRef<ElementRef<typeof ScrollView>>(null);
  const lastPagerXRef = useRef(0);
  const scrollPagerTo = useCallback((x: number, animated: boolean) => {
    if (x === lastPagerXRef.current) return;
    lastPagerXRef.current = x;
    try {
      pagerRef.current?.scrollTo({ x, animated });
    } catch {
      const node = pagerRef.current as unknown as { scrollLeft?: number } | null;
      if (node && typeof node.scrollLeft === "number") node.scrollLeft = x;
    }
  }, []);

  useEffect(() => { setSelectedIds(null); setKeyboardFocusKey(null); }, [view, setSelectedIds]);
  useEffect(() => { if (selectedIds !== null) setKeyboardFocusKey(null); }, [selectedIds]);

  const handleCardMore = useCallback((item: BoardItem) => setCardMenu(item), [setCardMenu]);
  const handleToggleIncludeInbox = useCallback(() => setTreeIncludeInbox(value => !value), [setTreeIncludeInbox]);

  const dark = isDarkTheme(theme);
  const statusWash = (status: TaskStatus, strength: number) => statusWashOf(theme, dark, status, strength);
  const markMobileStatusVisited = useCallback((status: TaskStatus) => {
    setVisitedMobileStatuses(prev => {
      if (prev.has(status)) return prev;
      const next = new Set(prev);
      next.add(status);
      return next;
    });
  }, []);
  const jumpStatus = (status: TaskStatus) => {
    markMobileStatusVisited(status);
    setMobileStatus(status);
    if (pagerWidth > 0) scrollPagerTo(COMPACT_ORDER.indexOf(status) * pagerWidth, true);
  };
  const statusTab = (status: TaskStatus) => {
    const selected = mobileStatus === status, tone = STATUS_TONES[status];
    return <Pressable key={status} accessibilityRole="tab" accessibilityLabel={STATUS_LABELS[status]} aria-selected={selected} onPress={() => jumpStatus(status)} hitSlop={{ top: 6, bottom: 6 }}
      style={{ flex: 1, minWidth: 0, minHeight: control.compactMd, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 1, paddingHorizontal: space.xs,
        borderRadius: radius.md, borderWidth: selected ? 1.5 : hairline, borderColor: selected ? (status === "todo" ? colors.foregroundMuted : toneColor(theme, tone, "line")) : colors.border,
        backgroundColor: statusWash(status, selected ? (dark ? 0.16 : 0.11) : (dark ? 0.07 : 0.04)), opacity: selected ? 1 : 0.9 }}>
      <StatusGlyph theme={theme} status={status} size={iconSize.md} />
      <Text style={{ ...NO_WRAP_LABEL, color: statusText(theme, status), fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>{STATUS_LABELS[status]}</Text>
      <Text style={{ ...NO_WRAP_LABEL, color: status === "todo" ? colors.foregroundMuted : toneColor(theme, tone), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{byStatus[status].length}</Text>
    </Pressable>;
  };
  const mobileTabs = mobileBoard && view === "board" ? <View accessibilityRole="tablist" accessibilityLabel={t("board.statusTabs")} style={{ flexDirection: "row", gap: space.xs, paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.sm }}>{COMPACT_ORDER.map(statusTab)}</View> : null;

  useEffect(() => {
    if (mobileBoard && pagerWidth > 0) scrollPagerTo(COMPACT_ORDER.indexOf(mobileStatus) * pagerWidth, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the viewport width realigns the page
  }, [pagerWidth, mobileBoard, scrollPagerTo]);

  const sections = useMemo<Section[]>(() => COMPACT_ORDER.map(status => ({
    key: `status:${status}`, title: STATUS_LABELS[status], status, items: byStatus[status], collapsible: true,
  })), [byStatus]);

  const createHere = filters.poolId !== null ? (selectionPool?.name ?? null) : activeFilter?.poolId ? poolById.get(activeFilter.poolId)?.name ?? null : null;

  const activeFilters = activeFilterList(filters, pools).filter(entry =>
    view === "designs" ? entry.key === "pool" : view === "inbox" ? entry.key !== "workType" : true,
  );
  const scopeActiveChip = (view === "tree" || view === "board") && (needsOnly || activeFilter !== null)
    ? {
        key: "scope",
        label: needsOnly ? t("library.needsQuick") : activeFilter?.name ?? t("library.all"),
        onRemove: () => { if (needsOnly) toggleNeedsOnly(); else setActiveSavedFilterId(null); },
      }
    : null;

  const activeSpacesCount = useMemo(
    () => (spaceInbox?.spaces ?? []).filter(entry => !entry.archived).length,
    [spaceInbox],
  );

  const handleOpenSpaceTask = useCallback((task: SpaceInboxTask) => {
    const matched = allItems.find(entry => entry.id === task.itemId && entry.deletedAt === null)
      ?? allItems.find(entry => entry.id === task.itemId);
    if (matched) {
      openDetail(matched);
      return;
    }
    toast.show(t("peek.notFound"), { variant: "warning" });
  }, [allItems, openDetail, toast]);

  const handleOpenSpaceDesign = useCallback((design: SpaceInboxDesign, entry: SpaceInboxEntry) => {
    const matched = rawDesigns.find(d => d.key === design.key && d.slug === design.slug);
    if (matched) {
      openDesignEntry(matched);
      return;
    }
    openDesignEntry({
      key: design.key,
      slug: design.slug,
      title: sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel")),
      commit: "",
      createdAt: entry.updatedAt,
      updatedAt: entry.updatedAt,
      archived: false,
      artboards: [],
      artboardRefs: [],
      live: true,
      lifecycleState: design.lifecycleState as DesignLibraryEntryView["lifecycleState"],
      openDecisions: design.openDecisions,
      needsDevSync: Boolean(design.needsDevSync),
      ...(design.activeBaseline ? { activeBaseline: design.activeBaseline } : {}),
      ...(design.workingVersion ? { workingVersion: design.workingVersion } : {}),
      taskIds: design.taskIds,
      workspaceId: entry.workspaceId,
    });
  }, [rawDesigns, openDesignEntry]);

  const galleryDesigns = useMemo(() => rawDesigns.filter(design => design.kind !== "report" && design.key !== "reports"), [rawDesigns]);
  const activeGalleryDesigns = useMemo(() => galleryDesigns.filter(design => !design.archived), [galleryDesigns]);
  const attachedReports = designLibrary.data?.attachedReports ?? NO_ATTACHED_REPORTS;
  const openDesignAttachedReport = useCallback((report: AttachedReportSummary, design?: DesignLibraryEntryView) => {
    const owner = design ?? rawDesigns.find(entry => entry.key === report.designKey && entry.slug === report.designSlug)
      ?? { key: report.designKey, slug: report.designSlug, title: sanitizeDesignLabel({ title: report.designTitle, slug: report.designSlug, key: report.designKey }, t("designs.cardUntitled")), commit: "", createdAt: report.createdAt, updatedAt: report.updatedAt, archived: false, artboards: [], artboardRefs: [], live: true };
    openDesignEntry(owner, report.id);
  }, [openDesignEntry, rawDesigns]);

  const designProjectId = filters.poolId;
  const designCountForFilter = useMemo(
    () => activeGalleryDesigns.filter(design => designProjectId === null || design.poolId === designProjectId).length,
    [activeGalleryDesigns, designProjectId],
  );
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

  const activeDesignCountsByPool = useMemo(() => {
    const map = new Map<string, number>();
    for (const design of activeGalleryDesigns) {
      if (!design.poolId || design.poolId === INBOX_PROJECT_ID || design.poolId === NO_REPO_ID) continue;
      map.set(design.poolId, (map.get(design.poolId) ?? 0) + 1);
    }
    return map;
  }, [activeGalleryDesigns]);

  const designScopeStats = useMemo(() => {
    const pool = new Map<string, number>();
    for (const design of activeGalleryDesigns) if (design.poolId) pool.set(design.poolId, (pool.get(design.poolId) ?? 0) + 1);
    return { pool, all: activeGalleryDesigns.length, doing: 0, bugs: 0 };
  }, [activeGalleryDesigns]);

  const inboxScopeStats = useMemo(() => {
    const pool = new Map<string, number>();
    let all = 0;
    for (const item of activeItems) {
      if (!isInboxItem(item)) continue;
      all++;
      const id = poolOf(item);
      pool.set(id, (pool.get(id) ?? 0) + 1);
    }
    return { pool, all };
  }, [activeItems, poolOf]);

  const activeTasks = useMemo(() => activeItems.filter(item => isWorkItem(item) && !isInboxItem(item)), [activeItems]);
  const openDesignCreate = useCallback((prefill?: DesignCreatePrefill) => {
    setDesignCreatePrefill(prefill ?? null);
    setDesignCreateOpen(true);
  }, []);
  const closeDesignCreate = useCallback(() => {
    setDesignCreateOpen(false);
    setDesignCreatePrefill(null);
  }, []);
  const promoteToDesign = useCallback((item: BoardItem) => {
    setSheet(null);
    openDesignCreate({
      initialBrief: [item.title, item.body].filter(Boolean).join("\n\n"),
      defaultNoteId: item.id,
      defaultPoolId: effectiveItemPoolId(item) ?? filters.poolId,
    });
  }, [setSheet, openDesignCreate, filters.poolId]);

  const openDesignExport = useCallback((design: DesignLibraryEntryView) => {
    setExportPreset({
      key: design.key,
      slug: design.slug,
      title: sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("designs.cardUntitled")),
    });
    setExportOpen(true);
  }, [setExportOpen]);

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
      const result = await exportReport(toReportExportRpcInput({
        scope: { kind: "design", key: design.key, slug: design.slug },
        title: sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("designs.cardUntitled")),
        mode: "lan",
        ...(shareConfig.mode === "local" ? { local: true } : {}),
      }));
      void queryClient.invalidateQueries({ queryKey: queryKeys.reportExports(hostId) });
      const formatted = displayShareUrl(result.url, shareConfig, hostCandidates);
      const copied = await copyShareUrl(formatted);
      if (copied) {
        toast.show(t("reportExport.doneAndCopiedToast"), { variant: "success" });
      } else {
        openDesignExport(design);
        toast.show(t("reportExport.doneToast"), { variant: "success" });
      }
    } catch (failure) {
      const message = errorText(failure);
      toast.show(t("reportExport.shareFailedToast", { message }), { variant: "error" });
    } finally {
      setSharingDesignKey(null);
    }
  }, [sharingDesignKey, queryClient, hostId, listReports, exportReport, toast, openDesignExport, errorText]);

  const openExportPlain = useCallback(() => { setExportPreset(null); setExportOpen(true); }, [setExportOpen]);
  const clearDesignFilters = useCallback(() => { setSearch(""); resetViewFilters(); }, [setSearch, resetViewFilters]);
  const handleRetryDesignLibrary = useCallback(() => { void designLibrary.refetch(); }, [designLibrary.refetch]);
  const handleDesignMore = useCallback((design: DesignLibraryEntryView) => setDesignCardMenu({ design, step: "menu" }), []);
  const handleDesignStatus = useCallback((design: DesignLibraryEntryView) => setDesignCardMenu({ design, step: "status" }), []);
  const handleDesignShare = useCallback((design: DesignLibraryEntryView) => { void shareDesignQuick(design); }, [shareDesignQuick]);
  const handleDesignCreateBlank = useCallback(() => openDesignCreate(), [openDesignCreate]);

  const createLabel = view === "designs" ? t("designGallery.createDesign") : t("board.create", { kind: t("board.taskNoun") });
  const searchPlaceholder = view === "designs"
    ? t("designGallery.searchPlaceholder")
    : filters.includeTrash
      ? t("board.searchTrash")
      : t("board.search", { kind: view === "inbox" ? t("board.viewInbox") : t("board.taskNoun") });
  const poolStats = view === "designs" ? designScopeStats : view === "inbox" ? inboxScopeStats : stats;
  const filterActive = view === "designs" || isSpacesView
    ? filters.poolId !== null
    : view === "inbox"
      ? filters.poolId !== null || filters.priority === "high"
      : filters.poolId !== null || filters.workType !== "all" || filters.priority === "high" || needsOnly || activeFilter !== null || (view === "board" && boardFlatMode);
  const hasCollapsedActiveBar = !isSpacesView && !filterBarOpen && (activeFilters.length > 0 || scopeActiveChip !== null || (view === "board" && boardFlatMode));
  const createDisabled = view === "designs" ? designLibrary.isPending : !board.data;
  const handleCreate = view === "designs" ? () => openDesignCreate() : () => openCreate(view === "inbox" ? "inbox" : "todo");

  // ── Content ────────────────────────────────────────────────────────────────────────────────────────────
  const empty = () => {
    if (activeFilter) return <EmptyState theme={theme} icon="Filter" tone="violet" title={t("board.emptyFilter", { name: activeFilter.name })}
      action={{ label: t("filters.clearAll"), onPress: resetViewFilters }} />;
    if (!needle && filterActive) {
      return <EmptyState theme={theme} icon="Filter" tone="violet" title={t("boardShell.emptyFiltered")}
        action={{ label: t("filters.clearAll"), onPress: resetViewFilters }} />;
    }
    if (needle) return <EmptyState theme={theme} icon="Search" tone="blue" title={t("boardShell.noMatchesFiltered", { query: search.trim() })}
      action={{ label: t("filters.clearAll"), onPress: () => { setSearch(""); resetViewFilters(); } }} />;
    return <EmptyState theme={theme} icon={KIND_ICONS.task} tone="blue" title={t("board.noKind", { kind: t("board.taskNoun") })} action={{ label: createLabel, icon: "Plus", onPress: () => openCreate("todo") }} />;
  };

  const activePeekKey = sheet?.mode === "detail" ? sheet.key : null;
  const activeFocusKey = activePeekKey ?? keyboardFocusKey;
  const renderListRow = useCallback((item: BoardItem): ReactElement => {
    const key = itemKey(item);
    const isKeyboardFocused = selectedIds === null && activePeekKey === null && keyboardFocusKey === key;
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activeFocusKey === key;
    const node = (
      <NoteRow key={key} theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === key} actions={actions} launches={launches} compact={compact}
        design={designs[item.id] ?? null} onOpenDesign={openDesign}
        rollup={workRollups.get(item.id) ?? null} parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
        selectable={selectedIds !== null} selected={isSelected} onSelect={toggleSelect} onMore={handleCardMore} />
    );
    if (!isKeyboardFocused) return node;
    return (
      <View
        testID={`keyboard-focus-${item.id}`}
        style={{
          borderRadius: radius.lg + 2,
          borderWidth: 2,
          borderColor: withAlpha(colors.accent, 0.55),
          padding: 1,
        }}
      >
        {node}
      </View>
    );
  }, [theme, colors.accent, showPool, asProject, pendingKey, actions, launches, compact, designs, openDesign, workRollups, boardFlatMode, parentTitles, selectedIds, activePeekKey, activeFocusKey, keyboardFocusKey, toggleSelect, handleCardMore]);

  const listEntries = useMemo<ListEntry[]>(() => sections.flatMap(section => {
    const open = !section.collapsible || Boolean(needle) || !closedSections.has(section.key);
    const entries: ListEntry[] = section.title ? [{ key: `head:${section.key}`, section, open }] : [];
    if (open) entries.push(...section.items.map(item => ({ key: itemKey(item), item })));
    if (open && section.collapsible && !section.items.length) entries.push({ key: `empty:${section.key}`, empty: true });
    return entries;
  }), [sections, needle, closedSections]);

  const listItems = useMemo(
    () => listEntries.filter((entry): entry is { key: string; item: BoardItem } => "item" in entry).map(entry => entry.item),
    [listEntries],
  );

  const renderFlatListEntry = useCallback(({ item: entry }: { item: ListEntry }) => {
    if ("item" in entry) return renderListRow(entry.item);
    if ("empty" in entry) return <Text style={{ paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.sm, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>;
    const { section, open } = entry;
    return <GroupHeader theme={theme} title={section.title} count={section.items.length} open={open} onToggle={section.collapsible && !needle ? () => toggleSection(section.key) : undefined}
      leading={section.status ? <StatusGlyph theme={theme} status={section.status} size={14} /> : section.projectId ? <Icon name="Folder" size={14} color={colors.foregroundMuted} /> : undefined}
      color={section.status ? statusText(theme, section.status) : section.projectId ? colors.foreground : undefined} />;
  }, [renderListRow, colors.foregroundMuted, colors.foreground, theme, needle, toggleSection]);

  const anyModalOpen = shortcutsBlocked || viewMenuOpen || internalOverlayOpen
    || designCardMenu !== null || designCreateOpen || onboardingOpen || onboardingVisible || inboxOverlayOpen;

  useBoardKeyboard({
    compact,
    anyModalOpen,
    view,
    boardView,
    byStatus,
    listItems,
    visibleItems,
    activeGalleryDesigns,
    poolId: filters.poolId,
    needle,
    designPoolName,
    keyboardFocusKey,
    setKeyboardFocusKey,
    searchInputRef,
    focusInboxCaptureRef,
    openCreate,
    openDesignCreate,
    instantStartSpace,
    openDetail,
    openDesignEntry,
    setFilterBarOpen,
    resetViewFilters,
  });

  const mobilePager = <View style={{ flex: 1, minHeight: 0 }} onLayout={event => { const next = Math.round(event.nativeEvent.layout.width); if (next !== pagerWidth) setPagerWidth(next); }}>
    {pagerWidth > 0 ? <ScrollView testID="status-pager" ref={pagerRef} horizontal pagingEnabled snapToInterval={pagerWidth} decelerationRate="fast" showsHorizontalScrollIndicator={false} nestedScrollEnabled directionalLockEnabled
      onScroll={event => { const x = event.nativeEvent.contentOffset.x; lastPagerXRef.current = x; const status = COMPACT_ORDER[Math.round(x / pagerWidth)]; if (status && status !== mobileStatus) { markMobileStatusVisited(status); setMobileStatus(status); } }} scrollEventThrottle={16}
      style={{ flex: 1 }} contentContainerStyle={{ flexDirection: "row" }}>
      {COMPACT_ORDER.map(status => (
        visitedMobileStatuses.has(status) ? (
          <MobileStatusPage
            key={status}
            pagerWidth={pagerWidth}
            theme={theme}
            dark={dark}
            status={status}
            items={byStatus[status]}
            showPool={showPool}
            asProject={asProject}
            pendingKey={pendingKey}
            actions={actions}
            launches={launches}
            compact={compact}
            designs={designs}
            onOpenDesign={openDesign}
            workRollups={workRollups}
            boardFlatMode={boardFlatMode}
            parentTitles={parentTitles}
            selectedIds={selectedIds}
            activePeekKey={activePeekKey}
            activeFocusKey={activeFocusKey}
            keyboardFocusKey={keyboardFocusKey}
            onSelect={toggleSelect}
            onMore={handleCardMore}
            onCreate={openCreate}
          />
        ) : (
          <View key={status} style={{ width: pagerWidth, flexGrow: 1, minHeight: 0 }} />
        )
      ))}
    </ScrollView> : null}
  </View>;

  const list = <FlatList data={listEntries} keyExtractor={listEntryKey} initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5}
    style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={compact ? FLAT_LIST_CONTENT_STYLE_COMPACT : FLAT_LIST_CONTENT_STYLE_WIDE}
    renderItem={renderFlatListEntry} />;

  let content: ReactNode;
  if (isSpacesView) {
    content = <SpacesGlobalView
      theme={theme}
      hostId={hostId}
      width={width}
      compact={compact}
      spaceInbox={spaceInbox}
      loading={spaceInboxQuery.isPending}
      refreshing={spaceInboxQuery.isRefetching}
      error={spaceInboxQuery.isError && !spaceInbox ? errorText(spaceInboxQuery.error) : null}
      pools={pools}
      poolId={filters.poolId}
      onSelectPool={setPoolScope}
      search={search}
      onChangeSearch={setSearch}
      onRefresh={() => void spaceInboxQuery.refetch()}
      onStartSpace={() => void instantStartSpace()}
      startingSpace={startingSpace}
      onOpenSpace={openInboxSpace}
      onOpenTask={handleOpenSpaceTask}
      onOpenDesign={handleOpenSpaceDesign}
      onJumpNeedsYou={openNeedsYou}
      onDismissNeedsYou={dismissNeedsYou}
      onClearAllNeedsYou={dismissAllNeedsYou}
    />;
  } else if (view === "designs") {
    content = <DesignGallery theme={theme} hostId={hostId} designs={rawDesigns} attachedReports={attachedReports} poolFilterId={filters.poolId} needle={needle} searchText={settledSearch} width={width}
      layout={boardLayout && !compact ? "board" : "list"}
      loading={designLibrary.isPending} error={designLibrary.isError ? errorText(designLibrary.error) : null} sharingKey={sharingDesignKey} onRetry={handleRetryDesignLibrary}
      poolNameOf={designPoolName} onOpen={openDesignEntry} onMore={handleDesignMore}
      onStatus={handleDesignStatus}
      onShare={handleDesignShare} onCreate={handleDesignCreateBlank} onClearFilters={clearDesignFilters}
      onOpenReport={openDesignAttachedReport} />;
  } else if (board.isPending) {
    content = boardView
      ? <View style={{ flex: 1, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: 50 }}>{STATUSES.map(status => <View key={status} style={{ flex: 1 }}><Skeleton theme={theme} rows={3} /></View>)}</View>
      : <Skeleton theme={theme} rows={6} />;
  } else if (!board.data) {
    content = <EmptyState theme={theme} icon="CloudOff" tone="danger" title={t("board.readFailed")} message={errorText(board.error)} action={{ label: t("board.retry"), icon: "RefreshCw", onPress: () => void refresh() }} />;
  } else if (view === "tree") {
    content = <WorkTreeView
      theme={theme}
      hostId={hostId}
      items={visibleItems}
      allItems={allItems}
      pools={pools}
      poolOf={poolOf}
      poolLabel={poolLabel}
      allowGroupByPool={filters.poolId === null}
      includeInbox={treeIncludeInbox}
      onToggleIncludeInbox={handleToggleIncludeInbox}
      selectedKey={activeFocusKey}
      busyKey={pendingKey}
      compact={compact}
      actions={actions}
      launches={launches}
      designs={designs}
      onOpenDesign={openDesign}
      onOpenCreate={openCreate}
      onCreateSubtask={createSubtask}
      onPromote={stablePromote}
      onDemote={stableDemote}
      onReparent={stableReparent}
      onMore={handleCardMore}
      selectable={selectedIds !== null}
      selectedIds={selectedIds}
      onToggleSelect={toggleSelect}
    />;
  } else if (view === "inbox") {
    content = <InboxView
      theme={theme}
      items={visibleItems}
      allWorkItems={activeWorkItems}
      pools={pools}
      selectedKey={activeFocusKey}
      busyKey={pendingKey}
      capturing={capturingInbox}
      compact={compact}
      asProject={asProject}
      workRollups={workRollups}
      selectable={selectedIds !== null}
      selectedIds={selectedIds}
      onToggleSelect={toggleSelect}
      focusCaptureRef={focusInboxCaptureRef}
      onCapture={quickCaptureInbox}
      onOpen={openDetail}
      onMoveToTodo={item => void moveInboxToTodo(item)}
      onStartNow={item => void startInboxItem(item)}
      onToDesign={promoteToDesign}
      onChangePool={changeItemPool}
      onAttachParent={attachInboxToParent}
      onMore={handleCardMore}
      onOverlayOpenChange={setInboxOverlayOpen}
    />;
  } else if (mobileBoard) {
    content = mobilePager;
  } else if (!visibleItems.length) {
    content = <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingBottom: space.xxl }}>{empty()}</ScrollView>;
  } else if (boardView) {
    content = (
      <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.md }}>
        {STATUSES.map(status => (
          <BoardColumn
            key={status}
            theme={theme}
            dark={dark}
            status={status}
            items={byStatus[status]}
            canCreate={Boolean(board.data)}
            showPool={showPool}
            asProject={asProject}
            pendingKey={pendingKey}
            actions={actions}
            launches={launches}
            compact={compact}
            designs={designs}
            onOpenDesign={openDesign}
            workRollups={workRollups}
            boardFlatMode={boardFlatMode}
            parentTitles={parentTitles}
            selectedIds={selectedIds}
            activePeekKey={activePeekKey}
            activeFocusKey={activeFocusKey}
            keyboardFocusKey={keyboardFocusKey}
            onSelect={toggleSelect}
            onMore={handleCardMore}
            onCreate={openCreate}
          />
        ))}
      </View>
    );
  } else {
    content = list;
  }

  const handleOpenAuthorityDesign = useCallback((item: BoardItem, target: ResolvedDesignAuthorityRef) => {
    const matched = rawDesigns.find(entry =>
      (target.key && entry.key === target.key && entry.slug === target.slug)
      || entry.slug === target.slug,
    );
    if (matched) {
      openDesignEntry(matched);
      return;
    }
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
    if (designs[item.id]) {
      openDesign(item.id, null, target.slug);
      return;
    }
    openDesign(item.id, null, target.slug);
  }, [rawDesigns, openDesignEntry, designs, openDesign]);

  const canMoveSelected = selectedItems.length > 0 && (pools.length > 0 || selectedItems.some(item => effectiveItemPoolId(item) !== null));

  return <View style={{ flex: 1, minHeight: 0 }}>
    <BoardToolbar
      theme={theme}
      compact={compact}
      view={view}
      isSpacesView={isSpacesView}
      workCounts={workCounts}
      designCountForFilter={designCountForFilter}
      activeSpacesCount={activeSpacesCount}
      promptCount={promptCount}
      search={search}
      onChangeSearch={setSearch}
      searchPlaceholder={searchPlaceholder}
      searchInputRef={searchInputRef}
      syncState={syncState}
      filterBarOpen={filterBarOpen}
      filterActive={filterActive}
      hasCollapsedActiveBar={hasCollapsedActiveBar}
      onToggleFilterBar={() => setFilterBarOpen(value => !value)}
      viewMenuOpen={viewMenuOpen}
      onOpenViewMenu={() => setViewMenuOpen(true)}
      onSwitchView={switchView}
      onOpenPrompts={openPromptsScreen}
      selectedActive={selectedIds !== null}
      onToggleMultiselect={() => setSelectedIds(current => current ? null : new Set())}
      onOpenArchive={() => setArchiveTab("done")}
      startingSpace={startingSpace}
      onStartSpace={() => void instantStartSpace()}
      createLabel={createLabel}
      createDisabled={createDisabled}
      onCreate={handleCreate}
      onOpenMore={openMenu}
      boardLayout={boardLayout}
      onChangeBoardLayout={setBoardLayout}
    />
    <BoardFilterBar
      theme={theme}
      compact={compact}
      open={filterBarOpen}
      view={view}
      isSpacesView={isSpacesView}
      pools={pools}
      poolStats={poolStats}
      filters={filters}
      needsOnly={needsOnly}
      needsCount={needsCount}
      filterActive={filterActive}
      onSelectPool={setPoolScope}
      onManagePools={() => setManageOpen(true)}
      onToggleNeedsOnly={toggleNeedsOnly}
      onUpdateFilters={setFilters}
      onResetFilters={resetViewFilters}
      boardFlatMode={boardFlatMode}
      onToggleBoardFlatMode={() => setBoardFlatMode(!boardFlatMode)}
    />
    {!isSpacesView && spaceInbox && spaceInbox.needsYou.length > 0
      ? <NeedsYouStrip theme={theme} items={spaceInbox.needsYou} compact={compact} onJump={openNeedsYou} onDismiss={dismissNeedsYou} onClearAll={dismissAllNeedsYou} />
      : null}
    <BoardActiveFilterBar
      theme={theme}
      compact={compact}
      visible={hasCollapsedActiveBar}
      scopeActiveChip={scopeActiveChip}
      activeFilters={activeFilters}
      onClearFilter={setFilters}
      flatModeActive={view === "board" && boardFlatMode}
      onClearFlatMode={() => setBoardFlatMode(false)}
      onResetAll={resetViewFilters}
    />
    {mobileTabs}
    {selectedIds ? (compact
      ? <View style={{ flexGrow: 0, flexShrink: 0, borderTopWidth: hairline, borderBottomWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingVertical: space.xs }}>
            <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("library.selectedCount", { count: selectedItems.length })}</Text>
            <Button theme={theme} label={t("detail.delete")} icon="Trash2" size="sm" tone="danger" disabled={!selectedItems.length || bulkBusy} onPress={() => void bulkDelete()} />
            <Button theme={theme} label={t("library.cancelSelect")} size="sm" variant="ghost" onPress={() => setSelectedIds(null)} />
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} nestedScrollEnabled directionalLockEnabled style={{ flexGrow: 0, flexShrink: 0 }}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingBottom: space.xs }}>
            <Button theme={theme} label={t("library.selectAll")} size="sm" variant="ghost" onPress={() => setSelectedIds(new Set(visibleItems.map(item => item.id)))} />
            <Button theme={theme} label={t("library.moveToShort")} icon="FolderInput" size="sm" disabled={!canMoveSelected || bulkBusy} onPress={() => setMoving(selectedItems)} />
            {(["todo", "doing"] as const).map(status => <Button key={status} theme={theme} label={STATUS_LABELS[status]} size="sm" disabled={!selectedItems.length || bulkBusy}
              onPress={() => void bulkChange(item => (item.kind === "idea" ? { kind: "task", status, workType: item.workType ?? "requirement" } : { status }))} />)}
            <Button theme={theme} label={t("library.archiveDone")} icon="Check" size="sm" disabled={!selectedItems.length || bulkBusy} onPress={requestBulkDone} />
          </ScrollView>
        </View>
      : <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ height: 48, flexGrow: 0, flexShrink: 0, borderTopWidth: hairline, borderBottomWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}
        contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md }}>
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("library.selectedCount", { count: selectedItems.length })}</Text>
        <Button theme={theme} label={t("library.selectAll")} size="sm" variant="ghost" onPress={() => setSelectedIds(new Set(visibleItems.map(item => item.id)))} />
        <Button theme={theme} label={t("library.moveToShort")} icon="FolderInput" size="sm" disabled={!canMoveSelected || bulkBusy} onPress={() => setMoving(selectedItems)} />
        {(["todo", "doing"] as const).map(status => <Button key={status} theme={theme} label={STATUS_LABELS[status]} size="sm" disabled={!selectedItems.length || bulkBusy}
          onPress={() => void bulkChange(item => (item.kind === "idea" ? { kind: "task", status, workType: item.workType ?? "requirement" } : { status }))} />)}
        <Button theme={theme} label={t("library.archiveDone")} icon="Check" size="sm" disabled={!selectedItems.length || bulkBusy} onPress={requestBulkDone} />
        <Button theme={theme} label={t("detail.delete")} icon="Trash2" size="sm" disabled={!selectedItems.length || bulkBusy} onPress={() => void bulkDelete()} />
        <Button theme={theme} label={t("library.cancelSelect")} size="sm" variant="ghost" onPress={() => setSelectedIds(null)} />
      </ScrollView>) : null}
    {operationError && !sheet ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /></View> : null}
    {board.isError && board.data ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={t("board.syncInterrupted")} action={{ label: t("board.retry"), onPress: () => void refresh() }} /></View> : null}
    {unavailable.length > 0 ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={unavailableText(unavailable, projectName)} /></View> : null}

    {/* Main workspace */}
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{content}</View>

    {compact && view !== "inbox" ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface1 }}>
      {view !== "designs" ? (
        <Button
          theme={theme}
          testID="instant-start-space"
          label={t("cockpit.instantStartSpace")}
          icon="TerminalSquare"
          variant={isSpacesView ? "primary" : "secondary"}
          compact={compact}
          grow
          busy={startingSpace}
          disabled={startingSpace}
          onPress={() => void instantStartSpace()}
        />
      ) : null}
      {!isSpacesView ? (
        <Button
          theme={theme}
          label={createLabel}
          icon="Plus"
          variant="primary"
          compact={compact}
          grow
          disabled={createDisabled}
          onPress={handleCreate}
        />
      ) : null}
    </View> : null}

    <BoardOverlays
      theme={theme}
      host={host}
      layout={layout}
      navigation={navigation}
      c={c}
      compact={compact}
      hasServices={Boolean(services)}
      createHere={createHere}
      activeTasks={activeTasks}
      activeDesignCountsByPool={activeDesignCountsByPool}
      designCountForFilter={designCountForFilter}
      activeSpacesCount={activeSpacesCount}
      designPoolName={designPoolName}
      viewMenuOpen={viewMenuOpen}
      setViewMenuOpen={setViewMenuOpen}
      exportPreset={exportPreset}
      setExportPreset={setExportPreset}
      designCardMenu={designCardMenu}
      setDesignCardMenu={setDesignCardMenu}
      designCreateOpen={designCreateOpen}
      designCreatePrefill={designCreatePrefill}
      onCloseDesignCreate={closeDesignCreate}
      onOpenDesignCreate={openDesignCreate}
      onOpenDesignExport={openDesignExport}
      onOpenExportPlain={openExportPlain}
      onboardingOpen={onboardingOpen}
      setOnboardingOpen={setOnboardingOpen}
      setOnboardingVisible={setOnboardingVisible}
      onOpenAuthorityDesign={handleOpenAuthorityDesign}
      promoteToDesign={promoteToDesign}
      onInternalOverlayChange={setInternalOverlayOpen}
    />
  </View>;
}
