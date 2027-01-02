import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import type { UseQueryResult } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ElementRef, type ReactElement, type ReactNode } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { readTaskContextRpc, type BoardItem, type TaskStatus } from "../shared/board";
import { effectiveItemPoolId, sanitizeDesignLabel } from "../shared/display-labels";
import type { AttachedReportSummary, DesignLibraryEntryView } from "../shared/report-schema";
import type { SpaceInboxDesign, SpaceInboxEntry, SpaceInboxTask } from "../shared/space-checklist";
import { BoardProvider, useBoardActions, useBoardData, useBoardOverlay, useBoardUiState } from "./board-context";
import type { BoardLazyChunks } from "./board-chunks";
import { COMPACT_BELOW, useBoardController, useBoardDashboard, type HostProps, type NotesServices } from "./board-controller";
import { InboxView } from "./board-inbox-view";
import { BoardOverlays } from "./board-overlays";
import { isInboxItem, isWorkItem } from "./board-selectors";
import { BoardActiveFilterBar, BoardFilterBar, BoardToolbar } from "./board-toolbar";
import {
  ActionMenu,
  Banner,
  Button,
  EmptyState,
  NO_WRAP_LABEL,
  Skeleton,
  SurfaceVisibilityContext,
  UndoToast,
  control,
  fontSize,
  hairline,
  iconSize,
  isDarkTheme,
  radius,
  space,
  toneColor,
  withAlpha,
  type MenuAction,
} from "./kit";
import { NeedsYouStrip } from "./needs-you-strip";
import { NativeOverlayBoundary } from "./platform/overlay-portal";
import { resolveHostId } from "./primitives/host-bridge";
import { StatusGlyph } from "./primitives/task-status";
import { useHostWorkspaceStateInvalidation, usePluginQueryClient } from "./queries/keys";
import { StatusTaskList, statusWashOf } from "./status-task-list";
import type { DashboardData } from "./sync";
import { WorkTreeView } from "./tree-view";
import {
  activeFilterList,
  GroupHeader,
  KIND_ICONS,
  NoteRow,
  STATUSES,
  STATUS_LABELS,
  STATUS_TONES,
  itemKey,
  statusText,
} from "./ui";
import { useBoardKeyboard } from "./use-board-keyboard";
import { useForeground } from "./use-foreground";

export type { NotesServices };
export { compareItems } from "./board-controller";

type Section = { key: string; title: string; items: BoardItem[]; collapsible: boolean; status?: TaskStatus; projectId?: string };
type ListEntry = { key: string; item: BoardItem } | { key: string; section: Section; open: boolean } | { key: string; empty: true };

/** Phones read what is running first; the wide board keeps the 待办 → 已完成 flow. */
const COMPACT_ORDER: TaskStatus[] = ["doing", "todo", "done"];
const FLAT_LIST_CONTENT_STYLE_COMPACT = { padding: space.sm, gap: 6, paddingBottom: 72 };
const FLAT_LIST_CONTENT_STYLE_WIDE = { padding: space.sm, gap: 6, paddingBottom: space.xxl };
const listEntryKey = (entry: ListEntry) => entry.key;

export type NotesSurfaceBaseProps = PluginSurfaceProps & {
  services?: NotesServices;
  params?: PluginScreenProps["params"];
  openScreen?: PluginScreenProps["openScreen"];
  chunks?: Partial<BoardLazyChunks>;
};

export function NotesSurfaceBase(props: NotesSurfaceBaseProps) {
  return <NotesApp key={props.host.id} {...props} />;
}

function NotesApp(props: HostProps & { defaultProjectId?: string; chunks?: Partial<BoardLazyChunks> }) {
  const { theme, host, layout } = props;
  const [width, setWidth] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [includeTrash, setIncludeTrash] = useState(false);
  const visible = useForeground() && !collapsed;
  const hostId = resolveHostId(host);
  const queryClient = usePluginQueryClient();
  const liveConnected = useHostWorkspaceStateInvalidation({
    queryClient,
    hostId,
    workspaceId: "*",
  });
  const { dashboard } = useBoardDashboard(hostId, visible, {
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
      <NativeOverlayBoundary>
        <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }} onLayout={onLayout}>
          <BoardRoot {...props} dashboard={dashboard} onIncludeTrashChange={setIncludeTrash} compact={compact} width={width} visible={visible} />
        </View>
      </NativeOverlayBoundary>
    </SurfaceVisibilityContext.Provider>
  );
}

function BoardRoot({
  theme,
  host,
  layout,
  navigation,
  openScreen,
  services,
  params,
  dashboard,
  onIncludeTrashChange,
  compact,
  width,
  defaultProjectId,
  visible,
  chunks,
}: HostProps & {
  dashboard: UseQueryResult<DashboardData, Error>;
  onIncludeTrashChange?: (includeTrash: boolean) => void;
  compact: boolean;
  width: number;
  defaultProjectId?: string;
  visible: boolean;
  chunks?: Partial<BoardLazyChunks>;
}) {
  const { data, ui, overlayStatus, actions, overlay } = useBoardController({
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
    dashboard,
    onIncludeTrashChange,
  });

  return (
    <BoardProvider data={data} ui={ui} overlayStatus={overlayStatus} actions={actions} overlay={overlay}>
      <BoardContent theme={theme} chunks={chunks} />
    </BoardProvider>
  );
}

function BoardContent({ theme, chunks }: { theme: PluginTheme; chunks?: Partial<BoardLazyChunks> }) {
  const { colors } = theme;
  const data = useBoardData();
  const ui = useBoardUiState();
  const boardActions = useBoardActions();
  const overlay = useBoardOverlay();

  const {
    hostId, hasServices, board, errorText, pools, filters, activeFilter,
    needsOnly, stats, needsCount, boardLayout, boardFlatMode, treeIncludeInbox,
    workCounts, activeItems, activeWorkItems, allItems, trashCount, workRollups, parentTitles,
    showPool, isSpacesView, projectName, poolOf, poolLabel, asProject,
    designs, designLibrary, rawDesigns, activeGalleryDesigns, attachedReports,
    designCountForFilter, designPoolName,
    view, promptCount, spaceInbox, spaceInboxQuery, activeSpacesCount,
    focusInboxCaptureRef, launches, unavailable, unavailableText,
  } = data;

  const {
    compact, width, syncState, boardView, mobileBoard,
    visibleItems, boardVisibleItems, byStatus,
    search, needle, settledSearch, filterBarOpen,
    sharingDesignKey, closedSections,
    startingSpace, capturingInbox,
    operationError, pendingKey, busyKeys, selectedIds, selectedItems, bulkBusy,
    undoToast, undoBusy,
  } = ui;

  const {
    refresh, setFilters, setActiveSavedFilterId, toggleNeedsOnly, setPoolScope, setBoardLayout, setBoardFlatMode,
    setTreeIncludeInbox, setSearch, resetViewFilters, setFilterBarOpen, switchView, openPromptsScreen,
    toggleSection, openNeedsYou, dismissNeedsYou, dismissAllNeedsYou, openInboxSpace, instantStartSpace,
    quickCaptureInbox, moveInboxToTodo, startInboxItem, attachInboxToParent, changeItemPool,
    stablePromote, stableDemote, stableReparent, setOperationError, setSelectedIds, toggleSelect,
    bulkChange, requestBulkDone, bulkDelete, actions, openDesign, openDesignEntry, promoteToDesign,
    shareDesignQuick, executeUndoToast, dismissUndoToast,
  } = boardActions;

  const {
    primary, sub, shortcutsBlocked, activePeekKey,
    openDetail, openCreate, createSubtask, openDesignCreate, openPoolManager, openArchive,
    openExport, openQuickPrompts, openOnboarding, openEntitySearch, openEntityGraph, openPortfolioViews,
    openBoardMenu, openViewMenu, openCardMenu, openDesignCardMenu, openMove, setExternalOverlay,
  } = overlay;

  // Phones: one status page at a time behind three tabs, swiped or tapped (lazy-mounted on first visit and kept alive).
  const [mobileStatus, setMobileStatus] = useState<TaskStatus>("doing");
  const [visitedMobileStatuses, setVisitedMobileStatuses] = useState<ReadonlySet<TaskStatus>>(() => new Set<TaskStatus>(["doing"]));
  const [pagerWidth, setPagerWidth] = useState(0);
  const [keyboardFocusKey, setKeyboardFocusKey] = useState<string | null>(null);
  const [desktopMoreOpen, setDesktopMoreOpen] = useState(false);
  const searchInputRef = useRef<{ focus?: () => void } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => { setDesktopMoreOpen(false); }, [compact, view]);
  useEffect(() => {
    setExternalOverlay("desktop-more-menu", !compact && desktopMoreOpen);
    return () => setExternalOverlay("desktop-more-menu", false);
  }, [compact, desktopMoreOpen, setExternalOverlay]);
  const readTaskContext = useRpc(readTaskContextRpc);
  const toast = useToast();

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

  const handleToggleIncludeInbox = useCallback(() => setTreeIncludeInbox(value => !value), [setTreeIncludeInbox]);
  const handleInboxOverlayChange = useCallback((open: boolean) => {
    setExternalOverlay("inbox", open);
  }, [setExternalOverlay]);
  const handleTreeOverlayChange = useCallback((open: boolean) => {
    setExternalOverlay("tree-reparent", open);
  }, [setExternalOverlay]);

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
    return (
      <Pressable
        key={status}
        accessibilityRole="tab"
        accessibilityLabel={STATUS_LABELS[status]}
        aria-selected={selected}
        onPress={() => jumpStatus(status)}
        hitSlop={{ top: 6, bottom: 6 }}
        style={{
          flex: 1, minWidth: 0, minHeight: control.compactMd, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 1, paddingHorizontal: space.xs,
          borderRadius: radius.md, borderWidth: selected ? 1.5 : hairline, borderColor: selected ? (status === "todo" ? colors.foregroundMuted : toneColor(theme, tone, "line")) : colors.border,
          backgroundColor: statusWash(status, selected ? (dark ? 0.16 : 0.11) : (dark ? 0.07 : 0.04)), opacity: selected ? 1 : 0.9,
        }}
      >
        <StatusGlyph theme={theme} status={status} size={iconSize.md} />
        <Text style={{ ...NO_WRAP_LABEL, color: statusText(theme, status), fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>{STATUS_LABELS[status]}</Text>
        <Text style={{ ...NO_WRAP_LABEL, color: status === "todo" ? colors.foregroundMuted : toneColor(theme, tone), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{byStatus[status].length}</Text>
      </Pressable>
    );
  };
  const mobileTabs = mobileBoard && view === "board"
    ? <View accessibilityRole="tablist" accessibilityLabel={t("board.statusTabs")} style={{ flexDirection: "row", gap: space.xs, paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.sm }}>{COMPACT_ORDER.map(statusTab)}</View>
    : null;

  useEffect(() => {
    if (!mobileBoard) {
      lastPagerXRef.current = -1;
      return;
    }
    if (pagerWidth > 0) scrollPagerTo(COMPACT_ORDER.indexOf(mobileStatus) * pagerWidth, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the viewport width realigns the page
  }, [pagerWidth, mobileBoard, scrollPagerTo]);

  const sections = useMemo<Section[]>(() => COMPACT_ORDER.map(status => ({
    key: `status:${status}`, title: STATUS_LABELS[status], status, items: byStatus[status], collapsible: true,
  })), [byStatus]);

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

  const handleOpenSpaceTask = useCallback((task: SpaceInboxTask) => {
    const matched = allItems.find(entry => entry.id === task.itemId && entry.deletedAt === null)
      ?? allItems.find(entry => entry.id === task.itemId);
    if (matched) { openDetail(matched); return; }
    void (async () => {
      try {
        const ctx = await readTaskContext({ itemId: task.itemId, projectId: task.projectId });
        if (!mountedRef.current) return;
        if (ctx?.task) {
          openDetail(ctx.task);
          void refresh();
          return;
        }
      } catch {
        // Fall through to notFound warning when task cannot be hydrated.
      }
      if (mountedRef.current) toast.show(t("peek.notFound"), { variant: "warning" });
    })();
  }, [allItems, openDetail, readTaskContext, refresh, toast]);

  const handleOpenSpaceDesign = useCallback((design: SpaceInboxDesign, entry: SpaceInboxEntry) => {
    const matched = rawDesigns.find(d => d.key === design.key && d.slug === design.slug);
    if (matched) { openDesignEntry(matched); return; }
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

  const openDesignAttachedReport = useCallback((report: AttachedReportSummary, design?: DesignLibraryEntryView) => {
    const owner = design ?? rawDesigns.find(entry => entry.key === report.designKey && entry.slug === report.designSlug)
      ?? {
        key: report.designKey,
        slug: report.designSlug,
        title: sanitizeDesignLabel({ title: report.designTitle, slug: report.designSlug, key: report.designKey }, t("designs.cardUntitled")),
        commit: "",
        createdAt: report.createdAt,
        updatedAt: report.updatedAt,
        archived: false,
        artboards: [],
        artboardRefs: [],
        live: true,
      };
    openDesignEntry(owner, report.id);
  }, [openDesignEntry, rawDesigns]);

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

  const treeWithInboxStats = useMemo(() => {
    const pool = new Map<string, number>();
    let all = 0;
    for (const item of activeItems) {
      if (!isWorkItem(item)) continue;
      all++;
      const id = poolOf(item);
      pool.set(id, (pool.get(id) ?? 0) + 1);
    }
    return { pool, all };
  }, [activeItems, poolOf]);

  const clearDesignFilters = useCallback(() => { setSearch(""); resetViewFilters(); }, [setSearch, resetViewFilters]);
  const handleRetryDesignLibrary = useCallback(() => { void designLibrary.refetch(); }, [designLibrary.refetch]);
  const handleDesignMore = useCallback((design: DesignLibraryEntryView) => openDesignCardMenu(design, "menu"), [openDesignCardMenu]);
  const handleDesignStatus = useCallback((design: DesignLibraryEntryView) => openDesignCardMenu(design, "status"), [openDesignCardMenu]);
  const handleDesignShare = useCallback((design: DesignLibraryEntryView) => { void shareDesignQuick(design); }, [shareDesignQuick]);
  const handleDesignCreateBlank = useCallback(() => openDesignCreate(null), [openDesignCreate]);

  const createLabel = view === "designs" ? t("designGallery.createDesign") : t("board.create", { kind: t("board.taskNoun") });
  const searchPlaceholder = view === "designs"
    ? t("designGallery.searchPlaceholder")
    : filters.includeTrash
      ? t("board.searchTrash")
      : t("board.search", { kind: view === "inbox" ? t("board.viewInbox") : t("board.taskNoun") });
  const poolStats = view === "designs"
    ? designScopeStats
    : view === "inbox"
      ? inboxScopeStats
      : view === "tree" && treeIncludeInbox
        ? treeWithInboxStats
        : stats;
  const filterActive = view === "designs" || isSpacesView
    ? filters.poolId !== null
    : view === "inbox"
      ? filters.poolId !== null || filters.priority === "high"
      : filters.poolId !== null || (filters.workType !== null && filters.workType !== "all") || filters.priority === "high" || needsOnly || activeFilter !== null || (view === "board" && boardFlatMode);
  const hasCollapsedActiveBar = !isSpacesView && !filterBarOpen && (activeFilters.length > 0 || scopeActiveChip !== null || (view === "board" && boardFlatMode));
  const createDisabled = view === "designs" ? designLibrary.isPending : !board.data;
  const handleCreate = view === "designs" ? handleDesignCreateBlank : () => openCreate(view === "inbox" ? "inbox" : "todo");

  const empty = () => {
    if (activeFilter) return <EmptyState theme={theme} icon="Filter" tone="violet" title={t("board.emptyFilter", { name: activeFilter.name })} action={{ label: t("filters.clearAll"), onPress: resetViewFilters }} />;
    if (!needle && filterActive) return <EmptyState theme={theme} icon="Filter" tone="violet" title={t("boardShell.emptyFiltered")} action={{ label: t("filters.clearAll"), onPress: resetViewFilters }} />;
    if (needle) return <EmptyState theme={theme} icon="Search" tone="blue" title={t("boardShell.noMatchesFiltered", { query: search.trim() })} action={{ label: t("filters.clearAll"), onPress: () => { setSearch(""); resetViewFilters(); } }} />;
    return <EmptyState theme={theme} icon={KIND_ICONS.task} tone="blue" title={t("board.noKind", { kind: t("board.taskNoun") })} action={{ label: createLabel, icon: "Plus", onPress: () => openCreate("todo") }} />;
  };

  const activeFocusKey = activePeekKey ?? keyboardFocusKey;
  const renderListRow = useCallback((item: BoardItem): ReactElement => {
    const key = itemKey(item);
    const isKeyboardFocused = selectedIds === null && activePeekKey === null && keyboardFocusKey === key;
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activeFocusKey === key;
    const node = (
      <NoteRow
        key={key}
        theme={theme}
        item={item}
        project={showPool ? asProject(item) : null}
        busy={pendingKey === key || busyKeys.has(item.id)}
        actions={actions}
        launches={launches}
        compact={compact}
        design={designs[item.id] ?? null}
        onOpenDesign={openDesign}
        rollup={workRollups.get(item.id) ?? null}
        parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
        selectable={selectedIds !== null}
        selected={isSelected}
        onSelect={toggleSelect}
        onMore={openCardMenu}
      />
    );
    if (!isKeyboardFocused) return node;
    return (
      <View
        testID={`keyboard-focus-${item.id}`}
        style={{ borderRadius: radius.lg + 2, borderWidth: 2, borderColor: withAlpha(colors.accent, 0.55), padding: 1 }}
      >
        {node}
      </View>
    );
  }, [theme, colors.accent, showPool, asProject, pendingKey, busyKeys, actions, launches, compact, designs, openDesign, workRollups, boardFlatMode, parentTitles, selectedIds, activePeekKey, activeFocusKey, keyboardFocusKey, toggleSelect, openCardMenu]);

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
    return (
      <GroupHeader
        theme={theme}
        title={section.title}
        count={section.items.length}
        open={open}
        onToggle={section.collapsible && !needle ? () => toggleSection(section.key) : undefined}
        leading={section.status ? <StatusGlyph theme={theme} status={section.status} size={14} /> : section.projectId ? <Icon name="Folder" size={14} color={colors.foregroundMuted} /> : undefined}
        color={section.status ? statusText(theme, section.status) : section.projectId ? colors.foreground : undefined}
      />
    );
  }, [renderListRow, colors.foregroundMuted, colors.foreground, theme, needle, toggleSection]);

  useBoardKeyboard({
    compact,
    anyModalOpen: shortcutsBlocked,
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
    openDesignCreate: handleDesignCreateBlank,
    instantStartSpace,
    openDetail,
    openDesignEntry,
    openEntitySearch,
    setFilterBarOpen,
    resetViewFilters,
  });

  const mobilePager = (
    <View style={{ flex: 1, minHeight: 0 }} onLayout={event => { const next = Math.round(event.nativeEvent.layout.width); if (next !== pagerWidth) setPagerWidth(next); }}>
      {pagerWidth > 0 ? (
        <ScrollView
          testID="status-pager"
          ref={pagerRef}
          horizontal
          pagingEnabled
          snapToInterval={pagerWidth}
          decelerationRate="fast"
          showsHorizontalScrollIndicator={false}
          nestedScrollEnabled
          directionalLockEnabled
          onScroll={event => {
            const x = event.nativeEvent.contentOffset.x;
            lastPagerXRef.current = x;
            const status = COMPACT_ORDER[Math.round(x / pagerWidth)];
            if (status && status !== mobileStatus) {
              markMobileStatusVisited(status);
              setMobileStatus(status);
            }
          }}
          scrollEventThrottle={16}
          style={{ flex: 1 }}
          contentContainerStyle={{ flexDirection: "row" }}
        >
          {COMPACT_ORDER.map(status => (
            visitedMobileStatuses.has(status) ? (
              <StatusTaskList
                key={status}
                variant="page"
                pagerWidth={pagerWidth}
                theme={theme}
                dark={dark}
                status={status}
                items={byStatus[status]}
                showPool={showPool}
                asProject={asProject}
                pendingKey={pendingKey}
                busyKeys={busyKeys}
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
                onMore={openCardMenu}
                onCreate={openCreate}
              />
            ) : (
              <View key={status} style={{ width: pagerWidth, flexGrow: 1, minHeight: 0 }} />
            )
          ))}
        </ScrollView>
      ) : null}
    </View>
  );

  const list = (
    <FlatList
      data={listEntries}
      keyExtractor={listEntryKey}
      initialNumToRender={12}
      maxToRenderPerBatch={12}
      windowSize={5}
      style={{ flex: 1 }}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={compact ? FLAT_LIST_CONTENT_STYLE_COMPACT : FLAT_LIST_CONTENT_STYLE_WIDE}
      renderItem={renderFlatListEntry}
    />
  );

  const SpacesGlobalView = chunks?.SpacesGlobalView;
  const DesignGallery = chunks?.DesignGallery;

  let content: ReactNode;
  if (isSpacesView) {
    content = SpacesGlobalView ? (
      <SpacesGlobalView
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
      />
    ) : <Skeleton theme={theme} rows={4} />;
  } else if (view === "designs") {
    content = DesignGallery ? (
      <DesignGallery
        theme={theme}
        hostId={hostId}
        designs={rawDesigns}
        attachedReports={attachedReports}
        poolFilterId={filters.poolId}
        needle={needle}
        searchText={settledSearch}
        width={width}
        layout={boardLayout && !compact ? "board" : "list"}
        loading={designLibrary.isPending}
        error={designLibrary.isError ? errorText(designLibrary.error) : null}
        sharingKey={sharingDesignKey}
        focusedDesignKey={keyboardFocusKey}
        onRetry={handleRetryDesignLibrary}
        poolNameOf={designPoolName}
        onOpen={openDesignEntry}
        onMore={handleDesignMore}
        onStatus={handleDesignStatus}
        onShare={handleDesignShare}
        onCreate={handleDesignCreateBlank}
        onClearFilters={clearDesignFilters}
        onOpenReport={openDesignAttachedReport}
      />
    ) : <Skeleton theme={theme} rows={4} />;
  } else if (board.isPending) {
    content = boardView
      ? <View style={{ flex: 1, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: 50 }}>{STATUSES.map(status => <View key={status} style={{ flex: 1 }}><Skeleton theme={theme} rows={3} /></View>)}</View>
      : <Skeleton theme={theme} rows={6} />;
  } else if (!board.data) {
    content = <EmptyState theme={theme} icon="CloudOff" tone="danger" title={t("board.readFailed")} message={errorText(board.error)} action={{ label: t("board.retry"), icon: "RefreshCw", onPress: () => void refresh() }} />;
  } else if (view === "tree") {
    content = (
      <WorkTreeView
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
        onMore={openCardMenu}
        selectable={selectedIds !== null}
        selectedIds={selectedIds}
        onToggleSelect={toggleSelect}
        onOverlayOpenChange={handleTreeOverlayChange}
      />
    );
  } else if (view === "inbox") {
    content = (
      <InboxView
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
        onEdit={actions.edit}
        onDelete={actions.remove}
        onMore={openCardMenu}
        onOverlayOpenChange={handleInboxOverlayChange}
      />
    );
  } else if (mobileBoard) {
    content = mobilePager;
  } else if (!visibleItems.length) {
    content = <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingBottom: space.xxl }}>{empty()}</ScrollView>;
  } else if (boardView) {
    content = (
      <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.md }}>
        {STATUSES.map(status => (
          <StatusTaskList
            key={status}
            variant="column"
            theme={theme}
            dark={dark}
            status={status}
            items={byStatus[status]}
            canCreate={Boolean(board.data)}
            showPool={showPool}
            asProject={asProject}
            pendingKey={pendingKey}
            busyKeys={busyKeys}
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
            onMore={openCardMenu}
            onCreate={openCreate}
          />
        ))}
      </View>
    );
  } else {
    content = list;
  }

  const selectableItems = view === "board" ? boardVisibleItems : visibleItems;
  const canMoveSelected = selectedItems.length > 0 && (pools.length > 0 || selectedItems.some(item => effectiveItemPoolId(item) !== null));
  const hasUndoneSelected = selectedItems.some(item => isWorkItem(item) && item.status !== "done");
  const viewMenuOpen = sub?.kind === "actionMenu" && sub.menu === "view";
  const hasSheetOpen = primary?.kind === "detail" || primary?.kind === "editor";
  const doneCount = useMemo(() => activeItems.filter(item => isWorkItem(item) && item.status === "done").length, [activeItems]);
  const desktopMenuActions: MenuAction[] = [
    { key: "entity-search", section: t("board.sectionTools"), label: `${t("entityGraph.searchTrigger")} (⌘K)`, icon: "Search", onPress: openEntitySearch },
    { key: "portfolio-views", section: t("board.sectionTools"), label: t("entityGraph.portfolioTrigger"), icon: "LayoutDashboard", onPress: () => openPortfolioViews("portfolio") },
    { key: "entity-graph", section: t("board.sectionTools"), label: t("entityGraph.graphTrigger"), icon: "Network", onPress: () => openEntityGraph(null) },
    { key: "archive", section: t("board.sectionArchive"), label: t("board.completed"), icon: "Archive", hint: t("boardShell.kindCount", { count: doneCount }), onPress: () => openArchive("done") },
    { key: "trash", section: t("board.sectionArchive"), label: t("board.trash"), icon: "Trash2", tone: "danger" as const, hint: trashCount ? t("board.recoverableCount", { count: trashCount }) : t("board.empty"), onPress: () => openArchive("trash") },
    { key: "prompts", section: t("board.sectionTools"), label: `${t("boot.promptsTitle")} (${promptCount})`, icon: KIND_ICONS.prompt, onPress: openPromptsScreen },
    ...(hasServices ? [{ key: "quick-prompts", section: t("board.sectionTools"), label: t("quick.managerTitle"), icon: "Zap", onPress: openQuickPrompts }] : []),
    { key: "manage-pools", section: t("board.sectionTools"), label: t("board.managePools"), icon: "FolderTree", onPress: openPoolManager },
    ...(view !== "designs" && !isSpacesView ? [{ key: "select", section: t("board.sectionTools"), label: selectedIds ? t("library.cancelSelect") : t("library.select"), icon: "CheckSquare", onPress: () => setSelectedIds(current => (current ? null : new Set())) }] : []),
    { key: "export", section: t("board.sectionTools"), label: t("board.shareManager"), icon: "Share2", onPress: () => openExport(null) },
    { key: "onboarding", section: t("board.sectionTools"), label: t("onboarding.reopenAction"), icon: "Compass", onPress: openOnboarding },
  ];

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <BoardToolbar
        theme={theme}
        compact={compact}
        view={view}
        isSpacesView={isSpacesView}
        workCounts={workCounts}
        designCountForFilter={designCountForFilter}
        activeSpacesCount={activeSpacesCount}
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
        onOpenViewMenu={openViewMenu}
        onSwitchView={switchView}
        startingSpace={startingSpace}
        onStartSpace={() => void instantStartSpace()}
        createLabel={createLabel}
        createDisabled={createDisabled}
        onCreate={handleCreate}
        onOpenMore={compact ? openBoardMenu : () => setDesktopMoreOpen(open => !open)}
        onOpenEntitySearch={openEntitySearch}
        onOpenEntityGraph={() => openEntityGraph(null)}
        onOpenPortfolioViews={() => openPortfolioViews("portfolio")}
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
        onManagePools={openPoolManager}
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
      {selectedIds ? (compact ? (
        <View style={{ flexGrow: 0, flexShrink: 0, borderTopWidth: hairline, borderBottomWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingVertical: space.xs }}>
            <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("library.selectedCount", { count: selectedItems.length })}</Text>
            <Button theme={theme} label={t("detail.delete")} icon="Trash2" size="sm" tone="danger" disabled={!selectedItems.length || bulkBusy} onPress={() => void bulkDelete()} />
            <Button theme={theme} label={t("library.cancelSelect")} size="sm" variant="ghost" onPress={() => setSelectedIds(null)} />
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} nestedScrollEnabled directionalLockEnabled style={{ flexGrow: 0, flexShrink: 0 }}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingBottom: space.xs }}>
            <Button theme={theme} label={t("library.selectAll")} size="sm" variant="ghost" disabled={!selectableItems.length || bulkBusy} onPress={() => setSelectedIds(new Set(selectableItems.map(item => item.id)))} />
            <Button theme={theme} label={t("library.moveToShort")} icon="FolderInput" size="sm" disabled={!canMoveSelected || bulkBusy} onPress={() => openMove(selectedItems)} />
            {(["todo", "doing"] as const).map(status => (
              <Button key={status} theme={theme} label={STATUS_LABELS[status]} size="sm" disabled={!selectedItems.length || bulkBusy}
                onPress={() => void bulkChange(item => (item.kind === "idea" ? { kind: "task", status, workType: item.workType ?? "requirement" } : { status }))} />
            ))}
            <Button theme={theme} label={t("library.archiveDone")} icon="Check" size="sm" disabled={!hasUndoneSelected || bulkBusy} onPress={requestBulkDone} />
          </ScrollView>
        </View>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ height: 48, flexGrow: 0, flexShrink: 0, borderTopWidth: hairline, borderBottomWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md }}>
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("library.selectedCount", { count: selectedItems.length })}</Text>
          <Button theme={theme} label={t("library.selectAll")} size="sm" variant="ghost" disabled={!selectableItems.length || bulkBusy} onPress={() => setSelectedIds(new Set(selectableItems.map(item => item.id)))} />
          <Button theme={theme} label={t("library.moveToShort")} icon="FolderInput" size="sm" disabled={!canMoveSelected || bulkBusy} onPress={() => openMove(selectedItems)} />
          {(["todo", "doing"] as const).map(status => (
            <Button key={status} theme={theme} label={STATUS_LABELS[status]} size="sm" disabled={!selectedItems.length || bulkBusy}
              onPress={() => void bulkChange(item => (item.kind === "idea" ? { kind: "task", status, workType: item.workType ?? "requirement" } : { status }))} />
          ))}
          <Button theme={theme} label={t("library.archiveDone")} icon="Check" size="sm" disabled={!hasUndoneSelected || bulkBusy} onPress={requestBulkDone} />
          <Button theme={theme} label={t("detail.delete")} icon="Trash2" size="sm" tone="danger" disabled={!selectedItems.length || bulkBusy} onPress={() => void bulkDelete()} />
          <Button theme={theme} label={t("library.cancelSelect")} size="sm" variant="ghost" onPress={() => setSelectedIds(null)} />
        </ScrollView>
      )) : null}
      {operationError && !hasSheetOpen ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /></View> : null}
      {board.isError && board.data ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={t("board.syncInterrupted")} action={{ label: t("board.retry"), onPress: () => void refresh() }} /></View> : null}
      {unavailable.length > 0 ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="warning" message={unavailableText(unavailable, projectName)} /></View> : null}

      <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{content}</View>

      {compact && view !== "inbox" ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface1 }}>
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
        </View>
      ) : null}

      <UndoToast
        theme={theme}
        visible={undoToast !== null}
        toastKey={undoToast?.id}
        message={undoToast?.message ?? ""}
        undoLabel={undoToast?.undoLabel ?? t("board.undoAction")}
        busy={undoBusy}
        bottomOffset={compact && view !== "inbox" ? 68 : space.lg}
        onUndo={executeUndoToast}
        onDismiss={dismissUndoToast}
        testID="board-undo-toast"
      />
      <ActionMenu theme={theme} title={t("board.more")} open={!compact && desktopMoreOpen} onClose={() => setDesktopMoreOpen(false)} actions={desktopMenuActions} />
      <BoardOverlays theme={theme} chunks={chunks} />
    </View>
  );
}
