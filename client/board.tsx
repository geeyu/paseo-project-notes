import { t } from "../shared/text";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useMemo, useRef, useState, type ElementRef, type ReactElement, type ReactNode } from "react";
import { currentLanguage } from "../shared/i18n";
import { defaultWorkflowStartsDesign, issueLevel } from "./workflow-form";
import { issuesForWorkflow, workflowsReadRpc } from "../shared/workflows";
import { Platform, Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot, type NoteKind, type TaskStatus } from "../shared/board";
import { effectiveItemPoolId, resolvePoolDisplayName, sanitizeDesignLabel } from "../shared/display-labels";
import { buildWorkTree, flattenWorkTree } from "../shared/tree";
import { DetailMarkButtons, NoteDetail, detailLaunchInfo, resolveDetailActions, type DetailActionId } from "./detail";
import { OverlayModalShell } from "./design-modal-shell";
import { defaultShareHostConfig, toReportExportRpcInput, type AttachedReportSummary, type DesignLibraryEntryView, type ExportRecord, type ShareHostCandidate, type ShareHostConfig } from "../shared/report-schema";
import { reportExportRpc, reportListRpc } from "../shared/report-rpc";
import type { SpaceInboxDesign, SpaceInboxEntry, SpaceInboxTask } from "../shared/space-checklist";
import { EditorForm, editorFor } from "./editor";
import { ActionMenu, Banner, Button, EmptyState, IconButton, NO_WRAP_LABEL, Skeleton, Spacer, control, fontSize, hairline, iconSize, isDarkTheme, radius, space, toneColor, withAlpha, type MenuAction } from "./kit";
import { LaunchDialog } from "./launch";
import { activeFilterList, GroupHeader, KIND_ICONS, KIND_LABELS, NeedsYouStrip, NoteCard, NoteRow, STATUSES, STATUS_LABELS, STATUS_TONES, itemKey, statusColor, statusText } from "./ui";
import type { ResolvedDesignAuthorityRef } from "./primitives/host-bridge";
import { ReparentPicker } from "./primitives/reparent-picker";
import { StatusGlyph } from "./primitives/task-status";
import { queryKeys } from "./queries/keys";
import { useForeground } from "./use-foreground";
import { WorkspaceBinder } from "./launch-ui";
import { QuickManager, quickChanges } from "./quick-ui";
import { quickRef } from "../shared/quick";
import { cancelQueuedRpc, NO_REPO_ID } from "../shared/launch";
import { DesignGallery, designMatchesSearch } from "./design-gallery";
import { hasOpenWebOverlay, isEditableKeyTarget, listenWebKeydown } from "./web";
import { DesignCanvasOverlayHost, DesignCardMenu, NewDesignDialog } from "./design-gallery-dialogs";
import { OnboardingGuide } from "./onboarding";
import { copyShareUrl, displayShareUrl, ExportPanel } from "./export";
import { TaxonomyManager } from "./taxonomy";
import { ArchivePanel } from "./archive";
import { WorkTreeView } from "./tree-view";
import { SpacesGlobalView } from "./spaces-global-view";
import { InboxView, MoveDialog } from "./board-inbox-view";
import { BoardActiveFilterBar, BoardFilterBar, BoardToolbar } from "./board-toolbar";
import { COMPACT_BELOW, useBoardController, useBoardDashboard, type HostProps, type NotesServices } from "./board-controller";
import { isInboxItem, isWorkItem } from "./board-selectors";
import type { DashboardData } from "./sync";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";

export type { NotesServices };
export { compareItems } from "./board-controller";

const kindNoun = (kind: NoteKind) => kind === "task" ? t("board.taskNoun") : kind === "prompt" ? t("board.promptNoun") : t("board.ideaNoun");
type Section = { key: string; title: string; items: BoardItem[]; collapsible: boolean; status?: TaskStatus; projectId?: string };
/** Phones read what is running first; the wide board keeps the 待办 → 已完成 flow. */
const COMPACT_ORDER: TaskStatus[] = ["doing", "todo", "done"];
const MobileCardSeparator = () => <View style={{ height: space.sm }} />;
const ColumnCardSeparator = () => <View style={{ height: 10 }} />;

export function NotesSurface(props: PluginSurfaceProps & { services?: NotesServices; params?: PluginScreenProps["params"]; openScreen?: PluginScreenProps["openScreen"] }) {
  return <NotesApp key={props.host.id} {...props} />;
}

function NotesApp(props: HostProps & { defaultProjectId?: string }) {
  const { theme, host, layout } = props;
  const [width, setWidth] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const visible = useForeground() && !collapsed;
  const { dashboard, queryKey, patchBoard } = useBoardDashboard(host.id, visible);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width: next, height } = event.nativeEvent.layout;
    setCollapsed(next <= 0 || height <= 0);
    if (next > 0) setWidth(next);
  }, []);
  const compact = width > 0 ? width < COMPACT_BELOW : layout.compact;
  return <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }} onLayout={onLayout}>
    <Board {...props} dashboard={dashboard} queryKey={queryKey} patchBoard={patchBoard} compact={compact} width={width} visible={visible} />
  </View>;
}

function Board({ theme, host, layout, navigation, openScreen, services, params, dashboard, queryKey, patchBoard, compact, width, defaultProjectId, visible }: HostProps & {
  dashboard: UseQueryResult<DashboardData, Error>; queryKey: readonly unknown[]; patchBoard: (board: BoardSnapshot) => void; compact: boolean; width: number; defaultProjectId?: string; visible: boolean;
}) {
  const { colors } = theme;
  const c = useBoardController({ host, navigation, openScreen, services, params, defaultProjectId, compact, width, visible, dashboard, queryKey, patchBoard });
  const {
    hostId, board, mutation, syncState, refresh, errorText, copy, setFilters, applyTaxonomy, pools, filters, activeFilter, setActiveSavedFilterId,
    needsOnly, toggleNeedsOnly, setPoolScope, selectionPool, stats, needsCount, boardLayout, setBoardLayout, boardFlatMode, setBoardFlatMode,
    treeIncludeInbox, setTreeIncludeInbox,
    workCounts, activeItems, activeWorkItems, trashedItems, allItems, visibleItems, byStatus, workRollups, parentTitles,
    boardView, mobileBoard, showPool, isSpacesView, repos, projectOf, projectName, poolOf, poolById,
    poolLabel, asProject, reposFor, defaultRepoFor, search, setSearch, needle, resetViewFilters, filterBarOpen, setFilterBarOpen, shortcutsBlocked, confirmDone, setConfirmDone, submitConfirmDone,
    detailSpace, detailOnOpenSpace,
    designs, designLibrary, rawDesigns, designFocus, openDesignEntry, closeDesignFocus,
    openDesign, openDesignArtboard, openDesignReport, view, switchView,
    allPrompts, promptCount, openPromptsScreen,
    exportOpen, setExportOpen, archiveTab, setArchiveTab, menuOpen, setMenuOpen,
    manageOpen, setManageOpen, openMenu, closedSections, toggleSection, sheet, setSheet, sheetItem, editor, editorParentLabel, editorRepos,
    editorChangedElsewhere, latestEditorItem, spaceInbox, spaceInboxQuery,
    undoAutoTransition, openNeedsYou, dismissNeedsYou, dismissAllNeedsYou, openInboxSpace, startingSpace, instantStartSpace,
    capturingInbox, quickCaptureInbox, moveInboxToTodo, startInboxItem, attachInboxToParent, changeItemPool, focusInboxCaptureRef,
    promoteItem, createSubtask, stablePromote, stableDemote, stableReparent,
    openCreate, cancelEditor,
    dismissSheet, updateDraft, save, launchItem, launchOpen, closeLaunch, chooseAgent, bindItem,
    setBindItem, purgeItem, setPurgeItem, purging, confirmPurge, actionPurge, actionEmptyTrash, operationError, setOperationError, pendingKey,
    selectedIds, setSelectedIds, selectedItems, toggleSelect, moving, setMoving, bulkBusy, bulkChange, requestBulkDone, bulkDelete, moveSelected, cardMenu, setCardMenu,
    launches, openAgent, quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, quickNote,
    changeQuick, quickFor, restoreVersion, repairHistory, unbindWorkspaceFrom, openDetail, startNote, actions, filing, unavailable, unavailableText,
  } = c;

  // Phones: one status page at a time behind three tabs, swiped or tapped.
  const [mobileStatus, setMobileStatus] = useState<TaskStatus>("doing");
  const [pagerWidth, setPagerWidth] = useState(0);
  const [detailMenuOpen, setDetailMenuOpen] = useState(false);
  const [detailProfileId, setDetailProfileId] = useState<string | null>(null);
  const [cancellingDetail, setCancellingDetail] = useState(false);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [reparentMenuTarget, setReparentMenuTarget] = useState<BoardItem | null>(null);
  const [designCardMenu, setDesignCardMenu] = useState<{ design: DesignLibraryEntryView; step: "menu" | "status" } | null>(null);
  const [designCreateOpen, setDesignCreateOpen] = useState(false);
  const [designCreateBrief, setDesignCreateBrief] = useState<string | undefined>(undefined);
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
  const readDetailWorkflows = useRpc(workflowsReadRpc);
  const detailWorkflows = useQuery({
    queryKey: queryKeys.workflows(hostId, currentLanguage()),
    queryFn: () => readDetailWorkflows({}),
    enabled: compact && sheet?.mode === "detail" && sheetItem?.kind === "task" && sheetItem.deletedAt === null,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false,
  });
  const detailStartDesign = detailWorkflows.data ? defaultWorkflowStartsDesign(detailWorkflows.data.config) : false;
  const detailWorkflowId = detailWorkflows.data?.config.workflows.default;
  const detailBlocked = Boolean(detailWorkflowId && detailWorkflows.data && issuesForWorkflow(detailWorkflows.data.issues, detailWorkflowId).some(issue => issueLevel(issue) === "error"));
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
  const queryClient = useQueryClient();
  const cancelQueuedCall = useRpc(cancelQueuedRpc);
  useEffect(() => { setDetailProfileId(null); }, [sheetItem?.id]);
  useEffect(() => { setSelectedIds(null); setKeyboardFocusKey(null); }, [view, setSelectedIds]);
  useEffect(() => { if (selectedIds !== null) setKeyboardFocusKey(null); }, [selectedIds]);

  const handleTreeMore = useCallback((item: BoardItem) => setCardMenu(item), [setCardMenu]);
  const handleToggleIncludeInbox = useCallback(() => setTreeIncludeInbox(value => !value), [setTreeIncludeInbox]);

  const dark = isDarkTheme(theme);
  const statusWash = (status: TaskStatus, strength: number) => status === "todo" || status === "inbox" ? colors.surface2 : withAlpha(statusColor(theme, status), (dark ? 1 : 0.65) * strength);
  const jumpStatus = (status: TaskStatus) => {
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

  const mobilePage = (status: TaskStatus) => <View key={status} style={{ width: pagerWidth, flexGrow: 1, minHeight: 0, paddingHorizontal: space.sm, paddingTop: space.xxs, paddingBottom: space.sm }}>
    <View style={{ flex: 1, minHeight: 0, borderRadius: radius.lg, borderWidth: hairline, borderColor: status === "todo" ? colors.border : withAlpha(statusColor(theme, status), dark ? 0.28 : 0.22),
      backgroundColor: statusWash(status, dark ? 0.07 : 0.04), overflow: "hidden" }}>
      <FlatList data={byStatus[status]} keyExtractor={itemKey} initialNumToRender={10} maxToRenderPerBatch={10} windowSize={5} nestedScrollEnabled
        style={{ flex: 1 }} contentContainerStyle={{ padding: space.sm, paddingBottom: space.xl, flexGrow: 1 }} ItemSeparatorComponent={MobileCardSeparator}
        renderItem={({ item }) => card(item)}
        ListEmptyComponent={<View style={{ flexGrow: 1, minHeight: 120, alignItems: "center", justifyContent: "center", gap: space.sm, borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, STATUS_TONES[status], "line") }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
          <Button theme={theme} label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} icon="Plus" size="sm" onPress={() => openCreate(status)} />
        </View>} />
    </View>
  </View>;

  const mobilePager = <View style={{ flex: 1, minHeight: 0 }} onLayout={event => { const next = Math.round(event.nativeEvent.layout.width); if (next !== pagerWidth) setPagerWidth(next); }}>
    {pagerWidth > 0 ? <ScrollView testID="status-pager" ref={pagerRef} horizontal pagingEnabled snapToInterval={pagerWidth} decelerationRate="fast" showsHorizontalScrollIndicator={false} nestedScrollEnabled directionalLockEnabled
      onScroll={event => { const x = event.nativeEvent.contentOffset.x; lastPagerXRef.current = x; const status = COMPACT_ORDER[Math.round(x / pagerWidth)]; if (status && status !== mobileStatus) setMobileStatus(status); }} scrollEventThrottle={16}
      style={{ flex: 1 }} contentContainerStyle={{ flexDirection: "row" }}>{COMPACT_ORDER.map(mobilePage)}</ScrollView> : null}
  </View>;

  useEffect(() => {
    if (mobileBoard && pagerWidth > 0) scrollPagerTo(COMPACT_ORDER.indexOf(mobileStatus) * pagerWidth, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the viewport width realigns the page
  }, [pagerWidth, mobileBoard, scrollPagerTo]);

  const sections = useMemo<Section[]>(() => COMPACT_ORDER.map(status => ({
    key: `status:${status}`, title: STATUS_LABELS[status], status, items: byStatus[status], collapsible: true,
  })), [byStatus]);

  const createHere = filters.poolId !== null ? selectionPool?.name : activeFilter?.poolId ? poolById.get(activeFilter.poolId)?.name ?? null : null;
  const sheetTitle = sheet?.mode === "editor"
    ? (sheet.editor.original
      ? t("board.edit", { kind: kindNoun(sheet.editor.fields.kind) })
      : editorParentLabel
        ? t("editor.newSubtaskIn", { name: editorParentLabel })
        : createHere ? t("editor.newIn", { name: createHere }) : t("board.create", { kind: kindNoun(sheet.editor.fields.kind) }))
    : sheetItem ? (sheetItem.deletedAt ? t("board.trashDetail", { kind: KIND_LABELS[sheetItem.kind] }) : t("board.detail", { kind: KIND_LABELS[sheetItem.kind] })) : "";

  const compactLaunch = sheetItem ? detailLaunchInfo(launches, sheetItem.id) : null;
  const compactActions = sheetItem && compact && sheet?.mode === "detail" ? resolveDetailActions({
    item: sheetItem, phase: compactLaunch?.phase === "ended" ? null : compactLaunch?.phase ?? null, launchId: compactLaunch?.launchId ?? null, pages: [],
    design: designs[sheetItem.id] ?? null, startDesign: detailStartDesign, blocked: detailBlocked, busy: pendingKey === itemKey(sheetItem) || quickBusy, cancelling: cancellingDetail,
    hasSession: Boolean(compactLaunch?.agentId && openAgent), hasChooseAgent: !sheetItem.deletedAt,
    hasDesignAction: Boolean(openDesign),
  }) : null;

  const cancelCompactQueued = async (launchId: string) => {
    if (cancellingDetail) return;
    setCancellingDetail(true);
    try {
      await cancelQueuedCall({ launchId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId, "item", sheetItem?.id] }),
      ]);
    } catch (error) { setOperationError(error instanceof Error ? error.message : t("board.operationFailed")); }
    finally { setCancellingDetail(false); }
  };

  const compactActionPress = (id: DetailActionId): (() => void) | undefined => {
    if (!sheetItem) return undefined;
    switch (id) {
      case "restore": return () => actions.restore(sheetItem);
      case "copy": return () => actions.copy(sheetItem);
      case "start": case "wake": return () => { setOperationError(null); void startNote(sheetItem, undefined, detailProfileId ?? undefined); };
      case "edit": return () => actions.edit(sheetItem);
      case "session": return compactLaunch?.agentId ? () => openAgent?.(compactLaunch.agentId!) : undefined;
      case "designMain": return () => openDesign(sheetItem.id, null, designs[sheetItem.id]?.slug ?? null);
      case "reopen": return () => actions.status(sheetItem, "todo");
      case "delete": return () => actions.remove(sheetItem);
      case "cancelQueued": return compactActions?.queuedLaunchId ? () => void cancelCompactQueued(compactActions.queuedLaunchId!) : undefined;
      default: return undefined;
    }
  };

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
  const attachedReports = designLibrary.data?.attachedReports ?? [];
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
  const openDesignCreate = (initialBrief?: string) => { setDesignCreateBrief(initialBrief); setDesignCreateOpen(true); };
  const promoteToDesign = (item: BoardItem) => {
    setSheet(null);
    openDesignCreate([item.title, item.body].filter(Boolean).join("\n\n"));
  };
  const openDesignExport = (design: DesignLibraryEntryView) => {
    setExportPreset({
      key: design.key,
      slug: design.slug,
      title: sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("designs.cardUntitled")),
    });
    setExportOpen(true);
  };
  const shareDesignQuick = async (design: DesignLibraryEntryView) => {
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
  };

  const openExportPlain = () => { setExportPreset(null); setExportOpen(true); };
  const clearDesignFilters = () => { setSearch(""); resetViewFilters(); };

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

  const viewActions: MenuAction[] = [
    { key: "view-tree", label: t("board.viewTree"), icon: "ListTree", onPress: () => { switchView("tree"); setViewMenuOpen(false); } },
    { key: "view-board", label: `${t("board.viewBoard")} (${workCounts.tasks})`, icon: "Columns3", onPress: () => { switchView("board"); setViewMenuOpen(false); } },
    { key: "view-inbox", label: `${t("board.viewInbox")} (${workCounts.inbox})`, icon: "Inbox", onPress: () => { switchView("inbox"); setViewMenuOpen(false); } },
    { key: "view-design", label: `${t("designLibrary.title")} (${designCountForFilter})`, icon: "LayoutGrid", onPress: () => { switchView("designs"); setViewMenuOpen(false); } },
    { key: "view-spaces", label: activeSpacesCount > 0 ? `${t("board.viewSpaces")} (${activeSpacesCount})` : t("board.viewSpaces"), icon: "Layers", onPress: () => { switchView("spaces"); setViewMenuOpen(false); } },
    { key: "open-prompts", section: t("board.sectionTools"), label: `${t("boot.promptsTitle")} (${promptCount})`, icon: KIND_ICONS.prompt, onPress: () => { setViewMenuOpen(false); openPromptsScreen(); } },
  ];

  const archiveMenus: MenuAction[] = compact ? [
    { key: "archive", section: t("board.sectionArchive"), label: t("board.completed"), icon: "Archive", hint: t("boardShell.kindCount", { count: activeItems.filter(item => isWorkItem(item) && item.status === "done").length }), onPress: () => { setMenuOpen(false); setArchiveTab("done"); } },
    { key: "trash", section: t("board.sectionArchive"), label: t("board.trash"), icon: "Trash2", tone: "red" as const, hint: trashedItems.length ? t("board.recoverableCount", { count: trashedItems.length }) : t("board.empty"), onPress: () => { setMenuOpen(false); setArchiveTab("trash"); } },
  ] : [];
  const desktopTrashMenu: MenuAction[] = !compact ? [
    { key: "trash", section: t("board.sectionTools"), label: t("board.trash"), icon: "Trash2", tone: "red" as const, hint: trashedItems.length ? t("board.recoverableCount", { count: trashedItems.length }) : t("board.empty"), onPress: () => { setMenuOpen(false); setArchiveTab("trash"); } },
  ] : [];
  const selectMenus: MenuAction[] = compact && view !== "designs" && !isSpacesView ? [
    { key: "select", section: t("board.sectionTools"), label: selectedIds ? t("library.cancelSelect") : t("library.select"), icon: "CheckSquare", onPress: () => { setMenuOpen(false); setSelectedIds(current => current ? null : new Set()); } },
  ] : [];
  const menuActions: MenuAction[] = [
    ...archiveMenus,
    ...(compact ? [{ key: "prompts", section: t("board.sectionTools"), label: `${t("boot.promptsTitle")} (${promptCount})`, icon: KIND_ICONS.prompt, onPress: () => { setMenuOpen(false); openPromptsScreen(); } }] : []),
    ...(services ? [{ key: "quick-prompts", section: t("board.sectionTools"), label: t("quick.managerTitle"), icon: "Zap", onPress: () => { setMenuOpen(false); setQuickError(null); setQuickOpen(true); } }] : []),
    { key: "manage-pools", section: t("board.sectionTools"), label: t("board.managePools"), icon: "FolderTree", onPress: () => { setMenuOpen(false); setManageOpen(true); } },
    ...selectMenus,
    { key: "export", section: t("board.sectionTools"), label: t("board.shareManager"), icon: "Share2", onPress: () => { setMenuOpen(false); openExportPlain(); } },
    ...desktopTrashMenu,
    { key: "onboarding", section: t("board.sectionTools"), label: t("onboarding.reopenAction"), icon: "Compass", onPress: () => { setMenuOpen(false); setOnboardingOpen(true); } },
  ];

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
  const wrapKeyboardFocus = (item: BoardItem, focused: boolean, child: ReactElement): ReactElement => {
    if (!focused) return child;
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
        {child}
      </View>
    );
  };
  const card = (item: BoardItem) => {
    const key = itemKey(item);
    const isKeyboardFocused = selectedIds === null && activePeekKey === null && keyboardFocusKey === key;
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activeFocusKey === key;
    return wrapKeyboardFocus(
      item,
      isKeyboardFocused,
      <NoteCard theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === key} actions={actions} launches={launches} compact={compact} hasLaunch={(launches?.records(item.id)?.length ?? 0) > 0}
        design={designs[item.id] ?? null} onOpenDesign={openDesign} onUndoAutoTransition={undoAutoTransition}
        rollup={workRollups.get(item.id) ?? null} parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
        selectable={selectedIds !== null} selected={isSelected} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />,
    );
  };
  const row = (item: BoardItem) => {
    const key = itemKey(item);
    const isKeyboardFocused = selectedIds === null && activePeekKey === null && keyboardFocusKey === key;
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activeFocusKey === key;
    return wrapKeyboardFocus(
      item,
      isKeyboardFocused,
      <NoteRow key={key} theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === key} actions={actions} launches={launches} compact={compact}
        design={designs[item.id] ?? null} onOpenDesign={openDesign} onUndoAutoTransition={undoAutoTransition}
        rollup={workRollups.get(item.id) ?? null} parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
        selectable={selectedIds !== null} selected={isSelected} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />,
    );
  };

  type ListEntry = { key: string; item: BoardItem } | { key: string; section: Section; open: boolean } | { key: string; empty: true };
  const listEntries = useMemo<ListEntry[]>(() => sections.flatMap(section => {
    const open = !section.collapsible || Boolean(needle) || !closedSections.has(section.key);
    const entries: ListEntry[] = section.title ? [{ key: `head:${section.key}`, section, open }] : [];
    if (open) entries.push(...section.items.map(item => ({ key: itemKey(item), item })));
    if (open && section.collapsible && !section.items.length) entries.push({ key: `empty:${section.key}`, empty: true });
    return entries;
  }), [sections, needle, closedSections]);

  type KeyboardNavTarget =
    | { key: string; kind: "item"; item: BoardItem }
    | { key: string; kind: "design"; design: DesignLibraryEntryView };

  const keyboardNavItems = useMemo<KeyboardNavTarget[]>(() => {
    if (view === "board") {
      const items = boardView
        ? [...byStatus.todo, ...byStatus.doing, ...byStatus.done]
        : listEntries.filter((entry): entry is { key: string; item: BoardItem } => "item" in entry).map(entry => entry.item);
      return items.map(item => ({ key: itemKey(item), kind: "item", item }));
    }
    if (view === "tree") {
      return flattenWorkTree(buildWorkTree(visibleItems)).map(node => ({ key: itemKey(node.item), kind: "item", item: node.item }));
    }
    if (view === "inbox") {
      return visibleItems.map(item => ({ key: itemKey(item), kind: "item", item }));
    }
    if (view === "designs") {
      return activeGalleryDesigns
        .filter(design => (filters.poolId === null || design.poolId === filters.poolId) && designMatchesSearch(design, needle, designPoolName(design)))
        .map(design => ({ key: `design:${design.key}/${design.slug}`, kind: "design", design }));
    }
    return [];
  }, [view, boardView, byStatus, listEntries, visibleItems, activeGalleryDesigns, filters.poolId, needle, designPoolName]);

  const anyModalOpen = shortcutsBlocked || viewMenuOpen || detailMenuOpen || reparentMenuTarget !== null
    || designCardMenu !== null || designCreateOpen || onboardingOpen || onboardingVisible || inboxOverlayOpen;

  const keyboardCtxRef = useRef({
    view,
    navItems: keyboardNavItems,
    focusKey: keyboardFocusKey,
    openCreate,
    openDesignCreate,
    instantStartSpace,
    openDetail,
    openDesignEntry,
    setFilterBarOpen,
    resetViewFilters,
    focusInboxCaptureRef,
  });
  keyboardCtxRef.current = {
    view,
    navItems: keyboardNavItems,
    focusKey: keyboardFocusKey,
    openCreate,
    openDesignCreate,
    instantStartSpace,
    openDetail,
    openDesignEntry,
    setFilterBarOpen,
    resetViewFilters,
    focusInboxCaptureRef,
  };

  // Desktop Linear-grade keyboard flow (`/` search, `n` new, `j`/`k`/`ArrowDown`/`ArrowUp` move, `Enter` open, `Escape` clear).
  useEffect(() => {
    if (Platform?.OS !== "web" || compact || anyModalOpen || typeof window === "undefined" || typeof listenWebKeydown !== "function") return;
    const isEditable = (target: unknown): boolean => {
      if (typeof isEditableKeyTarget === "function" && isEditableKeyTarget(target)) return true;
      if (!target || typeof target !== "object") return false;
      const el = target as { tagName?: unknown; isContentEditable?: unknown; getAttribute?: unknown; closest?: unknown };
      if (typeof el.tagName === "string" && /^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)) return true;
      if (el.isContentEditable === true) return true;
      if (typeof el.getAttribute === "function") {
        const attr = el.getAttribute("contenteditable");
        if (attr === "" || attr === "true" || attr === "plaintext-only") return true;
      }
      if (typeof el.closest === "function") {
        try {
          if (el.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]')) return true;
        } catch {
          // Ignore malformed host shims.
        }
      }
      return false;
    };
    const INTERACTIVE_TAG_RE = /^(BUTTON|A|SELECT)$/i;
    const INTERACTIVE_ROLE_RE = /^(button|link|menuitem|tab|checkbox|switch)$/i;
    const INTERACTIVE_SELECTOR = 'button, a, select, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="switch"]';
    const isInteractiveControl = (target: unknown): boolean => {
      if (!target || typeof target !== "object") return false;
      const el = target as { tagName?: unknown; role?: unknown; getAttribute?: unknown; closest?: unknown };
      if (typeof el.tagName === "string" && INTERACTIVE_TAG_RE.test(el.tagName)) return true;
      if (typeof el.role === "string" && INTERACTIVE_ROLE_RE.test(el.role)) return true;
      if (typeof el.getAttribute === "function") {
        const role = el.getAttribute("role");
        if (typeof role === "string" && INTERACTIVE_ROLE_RE.test(role)) return true;
      }
      if (typeof el.closest === "function") {
        try {
          if (el.closest(INTERACTIVE_SELECTOR)) return true;
        } catch {
          // Ignore malformed host shims.
        }
      }
      return false;
    };
    return listenWebKeydown(event => {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditable(event.target)) return;
      if (typeof document !== "undefined" && document.activeElement && document.activeElement !== event.target && isEditable(document.activeElement)) return;
      if (typeof hasOpenWebOverlay === "function" && hasOpenWebOverlay()) return;

      const ctx = keyboardCtxRef.current;
      const key = event.key;

      if (key === "/") {
        if (event.repeat) return;
        const input = searchInputRef.current;
        if (input && typeof input.focus === "function") {
          event.preventDefault();
          input.focus();
        }
        return;
      }
      if (key === "n") {
        if (event.repeat) return;
        event.preventDefault();
        if (ctx.view === "designs") {
          ctx.openDesignCreate();
          return;
        }
        if (ctx.view === "inbox") {
          if (ctx.focusInboxCaptureRef.current) {
            ctx.focusInboxCaptureRef.current();
            return;
          }
          ctx.openCreate("inbox");
          return;
        }
        if (ctx.view === "spaces") {
          void ctx.instantStartSpace();
          return;
        }
        ctx.openCreate("todo");
        return;
      }
      if (key === "j" || key === "ArrowDown") {
        if (!ctx.navItems.length) return;
        event.preventDefault();
        const idx = ctx.focusKey ? ctx.navItems.findIndex(entry => entry.key === ctx.focusKey) : -1;
        const nextIdx = idx < 0 ? 0 : Math.min(idx + 1, ctx.navItems.length - 1);
        setKeyboardFocusKey(ctx.navItems[nextIdx]!.key);
        return;
      }
      if (key === "k" || key === "ArrowUp") {
        if (!ctx.navItems.length) return;
        event.preventDefault();
        const idx = ctx.focusKey ? ctx.navItems.findIndex(entry => entry.key === ctx.focusKey) : -1;
        const nextIdx = idx < 0 ? ctx.navItems.length - 1 : Math.max(idx - 1, 0);
        setKeyboardFocusKey(ctx.navItems[nextIdx]!.key);
        return;
      }
      if (key === "Enter") {
        if (event.repeat || !ctx.focusKey) return;
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        if (isInteractiveControl(event.target) || isInteractiveControl(activeEl)) return;
        const target = ctx.navItems.find(entry => entry.key === ctx.focusKey);
        if (!target) return;
        event.preventDefault();
        if (target.kind === "item") ctx.openDetail(target.item);
        else ctx.openDesignEntry(target.design);
        return;
      }
      if (key === "f") {
        if (event.repeat) return;
        event.preventDefault();
        ctx.setFilterBarOpen(value => !value);
        return;
      }
      if (key === "Escape") {
        if (event.repeat) return;
        if (ctx.focusKey !== null) {
          event.preventDefault();
          setKeyboardFocusKey(null);
          return;
        }
        ctx.resetViewFilters();
      }
    }, { platform: Platform?.OS });
  }, [compact, anyModalOpen]);

  const list = <FlatList data={listEntries} keyExtractor={entry => entry.key} initialNumToRender={12} maxToRenderPerBatch={12} windowSize={5}
    style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.sm, gap: 6, paddingBottom: compact ? 72 : space.xxl }}
    renderItem={({ item: entry }) => {
      if ("item" in entry) return row(entry.item);
      if ("empty" in entry) return <Text style={{ paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.sm, color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>;
      const { section, open } = entry;
      return <GroupHeader theme={theme} title={section.title} count={section.items.length} open={open} onToggle={section.collapsible && !needle ? () => toggleSection(section.key) : undefined}
        leading={section.status ? <StatusGlyph theme={theme} status={section.status} size={14} /> : section.projectId ? <Icon name="Folder" size={14} color={colors.foregroundMuted} /> : undefined}
        color={section.status ? statusText(theme, section.status) : section.projectId ? colors.foreground : undefined} />;
    }} />;

  const column = (status: TaskStatus) => {
    const neutral = status === "todo";
    const tone = STATUS_TONES[status];
    const laneBg = neutral ? (dark ? withAlpha(colors.surface1, 0.68) : colors.surface1) : statusWash(status, dark ? 0.08 : 0.068);
    const laneBorder = neutral ? withAlpha(colors.border, 0.85) : withAlpha(statusColor(theme, status), dark ? 0.24 : 0.2);
    const countBg = neutral ? colors.surface2 : toneColor(theme, tone, "soft");
    return <View key={status} style={{
      flex: 1, minWidth: 0, minHeight: 0, borderRadius: radius.lg, borderWidth: hairline,
      borderColor: laneBorder, backgroundColor: laneBg, paddingTop: space.sm, paddingHorizontal: space.sm,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, minHeight: 34, paddingHorizontal: space.xs, marginBottom: space.sm }}>
        <StatusGlyph theme={theme} status={status} size={14} />
        <Text style={{ ...NO_WRAP_LABEL, color: statusText(theme, status), fontSize: fontSize.small, fontWeight: "600" }}>{STATUS_LABELS[status]}</Text>
        <View style={{ flexShrink: 0, minWidth: 22, paddingHorizontal: 7, paddingVertical: 1, borderRadius: radius.full, backgroundColor: countBg, alignItems: "center" }}>
          <Text style={{ ...NO_WRAP_LABEL, color: neutral ? colors.foregroundMuted : statusText(theme, status), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{byStatus[status].length}</Text>
        </View>
        <Spacer />
        <IconButton theme={theme} icon="Plus" size="sm" label={t("board.createStatusTask", { status: STATUS_LABELS[status] })} disabled={!board.data} onPress={() => openCreate(status)} />
      </View>
      <FlatList data={byStatus[status]} keyExtractor={itemKey} initialNumToRender={10} maxToRenderPerBatch={10} windowSize={5}
        style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space.xl }} ItemSeparatorComponent={ColumnCardSeparator}
        renderItem={({ item }) => card(item)}
        ListEmptyComponent={<View style={{ minHeight: 84, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderStyle: "dashed", borderColor: toneColor(theme, tone, "line") }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("board.none")}</Text>
        </View>} />
    </View>;
  };

  const compactFooterActions = compactActions?.actions ?? [];
  const compactPrimary = compactFooterActions.filter(action =>
    action.id !== "edit" && action.id !== "copy" && action.id !== "choose" && action.id !== "delete"
    && !(action.id === "queued" && compactFooterActions.some(entry => entry.id === "cancelQueued")))[0] ?? compactFooterActions[0];
  const compactSession = compactPrimary?.id === "session" ? undefined : compactFooterActions.find(action => action.id === "session");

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
    content = <DesignGallery theme={theme} hostId={hostId} designs={rawDesigns} attachedReports={attachedReports} poolFilterId={filters.poolId} needle={needle} searchText={search} width={width}
      layout={boardLayout && !compact ? "board" : "list"}
      loading={designLibrary.isPending} error={designLibrary.isError ? errorText(designLibrary.error) : null} sharingKey={sharingDesignKey} onRetry={() => void designLibrary.refetch()}
      poolNameOf={designPoolName} onOpen={openDesignEntry} onMore={design => setDesignCardMenu({ design, step: "menu" })}
      onStatus={design => setDesignCardMenu({ design, step: "status" })}
      onShare={design => void shareDesignQuick(design)} onCreate={() => openDesignCreate()} onClearFilters={clearDesignFilters}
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
      onMore={handleTreeMore}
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
      onMore={handleTreeMore}
      onOverlayOpenChange={setInboxOverlayOpen}
    />;
  } else if (mobileBoard) {
    content = mobilePager;
  } else if (!visibleItems.length) {
    content = <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingBottom: space.xxl }}>{empty()}</ScrollView>;
  } else if (boardView) {
    content = <View style={{ flex: 1, minHeight: 0, flexDirection: "row", gap: space.md, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.md }}>{STATUSES.map(column)}</View>;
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
    if (designs[item.id]) {
      openDesign(item.id, null, target.slug);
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
    openDesign(item.id, null, target.slug);
  }, [rawDesigns, openDesignEntry, designs, openDesign]);

  const renderDetailNode = (item: BoardItem, isCompactDetail: boolean) => (
    <NoteDetail
      key={itemKey(item)}
      theme={theme}
      hostId={hostId}
      item={item}
      project={projectOf(item.projectId)}
      actions={actions}
      busy={pendingKey === itemKey(item) || quickBusy}
      compact={isCompactDetail}
      primaryFooter={isCompactDetail}
      hideStart={isCompactDetail}
      hideEdit
      onRestoreVersion={revision => restoreVersion(item, revision)}
      onRepairHistory={revision => repairHistory(item, revision)}
      quick={quickFor(item)}
      launches={launches}
      design={designs[item.id] ?? null}
      onOpenDesign={slug => openDesign(item.id, null, slug ?? null)}
      onOpenAuthorityDesign={target => handleOpenAuthorityDesign(item, target)}
      onOpenDesignArtboard={(artboardId, slug) => openDesignArtboard(item.id, artboardId, slug ?? null)}
      onOpenDesignReport={(reportId, slug) => openDesignReport(item.id, reportId, slug ?? null)}
      {...filing(item)}
      onManage={() => setManageOpen(true)}
      onPromoteToTask={isInboxItem(item) && !item.deletedAt ? () => void moveInboxToTodo(item) : undefined}
      onPromoteToDesign={isInboxItem(item) && !item.deletedAt ? () => promoteToDesign(item) : undefined}
      onBindWorkspace={() => setBindItem(item)}
      onUnbindWorkspace={launchId => void unbindWorkspaceFrom(launchId)}
      onStart={profileId => { setOperationError(null); void startNote(item, undefined, profileId); }}
      onProfileChange={setDetailProfileId}
      onOpenSession={openAgent}
      spaceInfo={detailSpace}
      onOpenSpace={detailOnOpenSpace}
      allItems={allItems}
      onOpenItem={openDetail}
      onCreateSubtask={createSubtask}
      onReparent={stableReparent}
      onPromote={stablePromote}
      onDemote={stableDemote}
    />
  );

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

    {compact ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface1 }}>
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

    {editor ? (
      <OverlayModalShell
        theme={theme}
        title={sheetTitle}
        icon={KIND_ICONS[editor.fields.kind]}
        open={sheet !== null && sheet.mode === "editor"}
        onClose={dismissSheet}
        size="md"
        compact={compact}
        disabled={mutation.isPending || manageOpen || confirmDone !== null}
        scroll={false}
      >
        <EditorForm theme={theme} hostId={hostId} editor={editor} poolName={editor.original ? poolLabel(editor.original) : undefined} parentLabel={editorParentLabel} allItems={allItems} busy={mutation.isPending} compact={compact} error={operationError} changedElsewhere={editorChangedElsewhere}
          pools={pools} repos={editorRepos} onFiling={poolId => updateDraft({ poolId, ...(poolId ? { repoId: defaultRepoFor(poolId) } : {}) })} onManage={() => setManageOpen(true)} defaultRepo={defaultRepoFor}
          onCancel={cancelEditor} onSave={fields => void save(false, fields)} onStart={(fields, workflowId, profileId) => void save(true, fields, false, workflowId, profileId)} onCopyDraft={fields => void copy(`${fields.title}\n\n${fields.body}`.trim())}
          onLoadLatest={() => { if (latestEditorItem) setSheet(current => current?.mode === "editor" ? { ...current, editor: editorFor(latestEditorItem) } : current); }} />
      </OverlayModalShell>
    ) : null}

    <OverlayModalShell
      theme={theme}
      title={sheetItem?.title.trim() || sheetTitle}
      icon={sheetItem ? KIND_ICONS[sheetItem.kind] : KIND_ICONS.task}
      open={sheet?.mode === "detail" && sheetItem !== null}
      onClose={dismissSheet}
      size="md"
      compact={compact}
      scroll={!compact}
      testID={compact ? "compact-detail" : "task-detail-modal"}
      disabled={detailMenuOpen || confirmDone !== null || purgeItem !== null || bindItem !== null || moving !== null || reparentMenuTarget !== null || manageOpen || launchOpen || designFocus !== null || designCreateOpen}
      onMore={sheetItem ? () => setDetailMenuOpen(true) : undefined}
      moreLabel={t("detail.more")}
      headerActions={sheetItem ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xxs }}>
          {!sheetItem.deletedAt && designs[sheetItem.id] ? (
            <IconButton
              theme={theme}
              icon="Palette"
              tone="accent"
              size="sm"
              compact={compact}
              label={t("cockpit.openCanvas")}
              onPress={() => openDesign(sheetItem.id, null, designs[sheetItem.id]?.slug ?? null)}
            />
          ) : null}
          {!compact && !sheetItem.deletedAt ? (
            <DetailMarkButtons
              theme={theme}
              item={sheetItem}
              busy={pendingKey === itemKey(sheetItem) || quickBusy}
              size="sm"
              compact={compact}
              onUpdate={patch => actions.update(sheetItem, patch)}
            />
          ) : null}
          <IconButton
            theme={theme}
            icon="Pencil"
            size="sm"
            compact={compact}
            label={t("detail.edit")}
            disabled={pendingKey === itemKey(sheetItem) || quickBusy}
            onPress={() => actions.edit(sheetItem)}
          />
        </View>
      ) : undefined}
    >
      {sheetItem ? (compact ? (
        <View style={{ flex: 1, minHeight: 0 }}>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.md, gap: space.lg, paddingBottom: space.xxl }}>
            {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
            {renderDetailNode(sheetItem, true)}
          </ScrollView>
          {compactPrimary ? (() => {
            const showCompactDone = isWorkItem(sheetItem) && !sheetItem.deletedAt && sheetItem.status !== "done";
            const hasThreeFooterActions = showCompactDone && Boolean(compactSession);
            const primaryButton = (
              <Button theme={theme} label={compactPrimary.label} icon={compactPrimary.icon} variant={compactPrimary.variant} tone={compactPrimary.tone} compact={compact} grow busy={compactPrimary.busy} disabled={compactPrimary.disabled} onPress={compactActionPress(compactPrimary.id) ?? (() => undefined)} />
            );
            return (
              <View testID="compact-detail-footer" style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, padding: space.md, backgroundColor: colors.surface1, borderTopWidth: hairline, borderTopColor: colors.border }}>
                {hasThreeFooterActions ? (
                  <View testID="compact-detail-footer-primary-row" style={{ flexDirection: "row", flexBasis: "100%", minWidth: 0 }}>{primaryButton}</View>
                ) : primaryButton}
                {showCompactDone ? (
                  <Button theme={theme} label={t("library.archiveDone")} icon="Check" compact={compact} grow={hasThreeFooterActions} disabled={pendingKey === itemKey(sheetItem) || quickBusy} onPress={() => actions.status(sheetItem, "done")} />
                ) : null}
                {compactSession ? (
                  <Button theme={theme} label={compactSession.label} icon={compactSession.icon} compact={compact} grow={hasThreeFooterActions} onPress={compactActionPress(compactSession.id) ?? (() => undefined)} />
                ) : null}
              </View>
            );
          })() : null}
        </View>
      ) : (
        <>
          {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
          {renderDetailNode(sheetItem, false)}
        </>
      )) : null}
    </OverlayModalShell>

    <ActionMenu theme={theme} title={t("board.more")} open={menuOpen} onClose={() => setMenuOpen(false)} actions={menuActions} />
    <ActionMenu theme={theme} title={t("board.sectionViewType")} open={viewMenuOpen} onClose={() => setViewMenuOpen(false)} actions={viewActions} />
    <DesignCanvasOverlayHost theme={theme} hostId={hostId} focus={designFocus} designs={rawDesigns} pending={designLibrary.isPending} compact={compact} openAgent={openAgent} onClose={closeDesignFocus} />
    <DesignCardMenu theme={theme} hostId={hostId} design={designCardMenu?.design ?? null} initialStep={designCardMenu?.step ?? "menu"} pools={pools} tasks={activeTasks} poolNameOf={designPoolName}
      onClose={() => setDesignCardMenu(null)} onOpenCanvas={openDesignEntry} onExport={openDesignExport} />
    <NewDesignDialog theme={theme} hostId={hostId} open={designCreateOpen} compact={compact} defaultPoolId={filters.poolId} initialBrief={designCreateBrief} pools={pools} tasks={activeTasks} openAgent={openAgent} onClose={() => { setDesignCreateOpen(false); setDesignCreateBrief(undefined); }} />
    <ExportPanel theme={theme} hostId={hostId} compact={compact} open={exportOpen} singleDesign={exportPreset} onClose={() => { setExportOpen(false); setExportPreset(null); }} />
    <ArchivePanel theme={theme} hostId={hostId} compact={compact} open={archiveTab !== null} onClose={() => setArchiveTab(null)} initialTab={archiveTab ?? "done"}
      items={allItems} pools={pools} poolLabel={poolLabel} actions={actions} busyKey={pendingKey} launches={launches}
      onOpenDesign={openDesign} onPurge={item => void actionPurge(item)} onOpenItem={item => { setArchiveTab(null); openDetail(item); }} onEmptyTrash={() => void actionEmptyTrash()} />
    <TaxonomyManager theme={theme} compact={compact} open={manageOpen} onClose={() => { setManageOpen(false); setOperationError(null); }} pools={pools} repos={repos} stats={stats} items={activeItems} designCounts={activeDesignCountsByPool} apply={applyTaxonomy}
      error={operationError} onDismiss={() => setOperationError(null)} />
    <OnboardingGuide theme={theme} hostId={hostId} manualOpen={onboardingOpen} onManualClose={() => setOnboardingOpen(false)} onVisibleChange={setOnboardingVisible} onManage={() => setManageOpen(true)} onNewTask={() => openCreate("todo")} onStartSpace={() => void instantStartSpace()} repos={repos} />
    {services ? <QuickManager theme={theme} hostId={hostId} open={quickOpen} onClose={() => { setQuickOpen(false); setQuickError(null); }} entries={quickList} prompts={allPrompts.length ? allPrompts : undefined} find={quickNote} busy={quickBusy} error={quickError}
      onMove={(entry, delta) => void changeQuick(quickChanges.move(quickRef(entry), delta))} onRemove={entry => void changeQuick(quickChanges.remove([quickRef(entry)]), t("board.quickRemoved"))}
      onEditPrompt={() => { setQuickOpen(false); setQuickError(null); openPromptsScreen(); }}
      onEdit={(_, item) => { setQuickOpen(false); setQuickError(null); setSheet({ mode: "editor", editor: editorFor(item), returnTo: null }); }} /> : null}
    {launchItem ? <LaunchDialog key={`${hostId}:${itemKey(launchItem)}`} theme={theme} host={host} layout={{ ...layout, compact }} navigation={navigation}
      repoIds={reposFor(effectiveItemPoolId(launchItem)).map(repo => repo.id)} defaultRepoId={launchItem.repoId ?? defaultRepoFor(effectiveItemPoolId(launchItem))}
      item={allItems.find(item => itemKey(item) === itemKey(launchItem)) ?? launchItem} open={launchOpen} onOpenChange={closeLaunch} /> : null}

    <ActionMenu theme={theme} title={t("detail.more")} open={detailMenuOpen && sheetItem !== null} onClose={() => setDetailMenuOpen(false)} actions={sheetItem ? [
      { key: "copy", label: t("detail.copyContent"), icon: "Copy", onPress: () => actions.copy(sheetItem) },
      ...(sheetItem.deletedAt !== null ? [
        { key: "restore", label: t("detail.restore"), icon: "RotateCcw", onPress: () => actions.restore(sheetItem) },
        { key: "purge", label: t("detail.purge"), icon: "Trash2", tone: "danger" as const, divider: true, onPress: () => setPurgeItem(sheetItem) },
      ] : [
        ...(compact ? [
          { key: "pin", label: sheetItem.pinned ? t("detail.unpin") : t("detail.pin"), icon: "Pin", onPress: () => actions.update(sheetItem, { pinned: !sheetItem.pinned }) },
          { key: "priority", label: sheetItem.priority === "high" ? t("detail.unmarkPriority") : t("detail.markPriority"), icon: "Flag", onPress: () => actions.update(sheetItem, { priority: sheetItem.priority === "high" ? "normal" : "high" }) },
        ] : []),
        ...(isWorkItem(sheetItem) ? [
          { key: "subtask", label: t("treeView.addSubtask"), icon: "Plus", onPress: () => createSubtask(sheetItem) },
          { key: "reparent", label: t("reparent.action"), icon: "GitBranch", onPress: () => setReparentMenuTarget(sheetItem) },
        ] : []),
        ...(sheetItem.kind === "task" ? [
          { key: "new-design", label: t("detail.newDesign"), icon: "Palette", onPress: () => openDesignCreate([sheetItem.title, sheetItem.body].filter(Boolean).join("\n\n")) },
        ] : []),
        ...(sheetItem.parentId ? [{ key: "promote", label: t("treeView.promote"), icon: "ArrowLeftToLine", onPress: () => void promoteItem(sheetItem) }] : []),
        ...(pools.length > 0 || effectiveItemPoolId(sheetItem) !== null ? [{ key: "move", label: t("detail.move"), icon: "FolderInput", onPress: () => setMoving([sheetItem]) }] : []),
        { key: "delete", label: t("detail.moveToTrash"), icon: "Trash2", tone: "danger" as const, divider: true, onPress: () => actions.remove(sheetItem) },
      ]),
    ] : []} />

    <Modal title={t("board.confirmDoneTitle")} open={confirmDone !== null} onOpenChange={open => { if (!open) setConfirmDone(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
        <Banner theme={theme} tone="warning" message={
          !confirmDone ? ""
            : confirmDone.kind === "bulk" ? t("board.confirmDoneBulkWarning", { count: confirmDone.items.length })
              : t("board.confirmDoneWarning", { title: confirmDone.kind === "single" ? confirmDone.item.title : confirmDone.fields.title })
        } />
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button theme={theme} label={t("board.cancel")} grow onPress={() => setConfirmDone(null)} testID="confirm-done-cancel" />
          <Button theme={theme} label={t("board.confirmDoneAction")} icon="Check" tone="warning" variant="secondary" grow onPress={() => void submitConfirmDone()} testID="confirm-done-submit" />
        </View>
      </Modal.Content>
    </Modal>

    <Modal title={t("board.purgeNote")} open={purgeItem !== null} onOpenChange={open => { if (!open && !purging) setPurgeItem(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
        <Banner theme={theme} tone="danger" message={purgeItem ? t("board.purgeWarning", { title: purgeItem.title }) : ""} />
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button theme={theme} label={t("board.cancel")} disabled={purging} grow onPress={() => setPurgeItem(null)} />
          <Button theme={theme} label={t("board.confirmPurge")} icon="Trash2" tone="danger" variant="secondary" busy={purging} grow onPress={() => void confirmPurge()} />
        </View>
      </Modal.Content>
    </Modal>

    <WorkspaceBinder theme={theme} hostId={hostId} item={bindItem} open={bindItem !== null} onOpenChange={open => { if (!open) setBindItem(null); }} />
    <MoveDialog theme={theme} open={moving !== null && (pools.length > 0 || moving.some(item => effectiveItemPoolId(item) !== null))} count={moving?.length ?? 0} pools={pools} onClose={() => setMoving(null)} onMove={poolId => void moveSelected(poolId)} />

    {reparentMenuTarget ? (
      <ReparentPicker
        itemId={reparentMenuTarget.id}
        currentParentId={reparentMenuTarget.parentId ?? null}
        items={allItems}
        pools={pools}
        theme={theme}
        open={true}
        busy={pendingKey === itemKey(reparentMenuTarget)}
        onClose={() => setReparentMenuTarget(null)}
        onSelectParent={nextParentId => {
          const target = reparentMenuTarget;
          setReparentMenuTarget(null);
          if (isInboxItem(target) && nextParentId !== null) void attachInboxToParent(target, nextParentId);
          else stableReparent(target, nextParentId);
        }}
      />
    ) : null}

    <ActionMenu theme={theme} title={cardMenu?.title ?? ""} open={cardMenu !== null} onClose={() => setCardMenu(null)} actions={cardMenu ? [
      { key: "open", label: t("library.openTask"), icon: "Maximize2", onPress: () => actions.open(cardMenu) },
      { key: "edit", section: t("board.sectionContent"), label: t("detail.edit"), icon: "Pencil", onPress: () => setSheet({ mode: "editor", editor: editorFor(cardMenu), returnTo: null }) },
      ...(isWorkItem(cardMenu) && cardMenu.deletedAt === null ? [
        { key: "add-subtask", section: t("board.sectionContent"), label: t("treeView.addSubtask"), icon: "Plus", onPress: () => createSubtask(cardMenu) },
        { key: "reparent", section: t("board.sectionContent"), label: t("reparent.action"), icon: "GitBranch", onPress: () => setReparentMenuTarget(cardMenu) },
        ...(cardMenu.parentId ? [{ key: "promote-level", section: t("board.sectionContent"), label: t("treeView.promote"), icon: "ArrowLeftToLine", onPress: () => void promoteItem(cardMenu) }] : []),
      ] : []),
      ...(isInboxItem(cardMenu) && cardMenu.deletedAt === null ? [
        { key: "inbox-todo", section: t("board.sectionContent"), label: t("inboxView.moveToTodo"), icon: "CheckSquare", onPress: () => void moveInboxToTodo(cardMenu) },
        { key: "inbox-start", section: t("board.sectionContent"), label: t("inboxView.startNow"), icon: "Play", onPress: () => void startInboxItem(cardMenu) },
        { key: "promote-design", section: t("board.sectionContent"), label: t("inboxView.toDesign"), icon: "Palette", onPress: () => promoteToDesign(cardMenu) },
      ] : []),
      ...(pools.length > 0 || effectiveItemPoolId(cardMenu) !== null ? [{ key: "move", section: t("board.sectionView"), label: t("detail.move"), icon: "FolderInput", onPress: () => setMoving([cardMenu]) }] : []),
      { key: "pin", section: t("board.sectionManage"), label: cardMenu.pinned ? t("detail.pinned") : t("detail.pin"), icon: "Pin", onPress: () => actions.update(cardMenu, { pinned: !cardMenu.pinned }) },
      { key: "priority", section: t("board.sectionManage"), label: cardMenu.priority === "high" ? t("detail.priority") : t("detail.markPriority"), icon: "Flag", onPress: () => actions.update(cardMenu, { priority: cardMenu.priority === "high" ? "normal" : "high" }) },
      ...(cardMenu.deletedAt === null ? [{ key: "launch", section: t("board.sectionManage"), label: t("launchUi.chooseAgent"), icon: "Bot", onPress: () => chooseAgent(cardMenu) }] : []),
      { key: "delete", section: t("board.sectionManage"), label: cardMenu.deletedAt === null ? t("detail.delete") : t("detail.restore"), icon: cardMenu.deletedAt === null ? "Trash2" : "RotateCcw", tone: cardMenu.deletedAt === null ? "danger" : undefined,
        onPress: () => { if (cardMenu.deletedAt === null) actions.remove(cardMenu); else actions.restore(cardMenu); } },
    ] : []} />
  </View>;
}
