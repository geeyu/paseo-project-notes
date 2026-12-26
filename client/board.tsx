import { t } from "../shared/text";
import { useRpc, type PluginScreenProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { FlatList, Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useEffect, useMemo, useRef, useState, type ElementRef, type MutableRefObject, type ReactNode } from "react";
import { currentLanguage } from "../shared/i18n";
import { defaultWorkflowStartsDesign, issueLevel } from "./workflow-form";
import { issuesForWorkflow, workflowsReadRpc } from "../shared/workflows";
import { Pressable, Text, View, type LayoutChangeEvent, type TextInput as NativeTextInput } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem, type BoardSnapshot, type NoteKind, type TaskStatus } from "../shared/board";
import { effectiveItemPoolId, resolvePoolDisplayName, sanitizeDesignLabel } from "../shared/display-labels";
import { DetailMarkButtons, NoteDetail, detailLaunchInfo, resolveDetailActions, type DetailActionId } from "./detail";
import { WideSheet } from "./wide-sheet";
import { defaultShareHostConfig, toReportExportRpcInput, type AttachedReportSummary, type DesignLibraryEntryView, type ExportRecord, type ShareHostCandidate, type ShareHostConfig } from "../shared/report-schema";
import { reportExportRpc, reportListRpc } from "../shared/report-rpc";
import { EditorForm, editorFor } from "./editor";
import { ActionMenu, Banner, Button, Chip, ChipBar, EmptyState, IconButton, SearchField, Segmented, Skeleton, Spacer, SyncStatus, Toolbar, fontSize, hairline, isDarkTheme, radius, relativeTime, space, toneColor, withAlpha, type MenuAction } from "./kit";
import { LaunchDialog } from "./launch";
import { activeFilterList, GroupHeader, KIND_ICONS, KIND_LABELS, NeedsYouStrip, NoteCard, NoteRow, PrimaryIconButton, RollupPill, ScopeMark, STATUSES, STATUS_LABELS, STATUS_TONES, WORK_TYPES, WORK_TYPE_LABELS, WORK_TYPE_TONES, excerpt, itemKey, statusColor, statusText } from "./ui";
import { ReparentPicker } from "./primitives/reparent-picker";
import { StatusGlyph } from "./primitives/task-status";
import { useForeground } from "./visibility";
import { WorkspaceBinder } from "./launch-ui";
import { QuickManager, quickChanges } from "./quick-ui";
import { quickRef } from "../shared/quick";
import { cancelQueuedRpc, NO_REPO_ID } from "../shared/launch";
import { type Pool } from "../shared/taxonomy";
import { DesignGallery } from "./design-gallery";
import { DesignCanvasOverlayHost, DesignCardMenu, NewDesignDialog } from "./design-gallery-dialogs";
import { OnboardingGuide } from "./onboarding";
import { copyShareUrl, displayShareUrl, ExportPanel } from "./export";
import { TaxonomyManager } from "./taxonomy";
import { ArchivePanel } from "./archive";
import { WorkTreeView } from "./tree-view";
import { COMPACT_BELOW, useBoardController, useBoardDashboard, type BoardView, type HostProps, type NotesServices } from "./board-controller";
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

/** Moves one or several tasks to a pool (or removes them to Unassigned); pressing a choice commits at once. */
function MoveDialog({ theme, open, count, pools, onClose, onMove }: {
  theme: PluginTheme; open: boolean; count: number; pools: readonly Pool[]; onClose(): void;
  onMove(poolId: string | null): void;
}) {
  const { colors } = theme;
  return <Modal title={t("library.moveTo", { count })} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.sm }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.moveHint")}</Text>
      <Pressable key="__unassigned__" testID="move-to-unassigned" accessibilityRole="button" accessibilityLabel={t("boot.moveToUnassigned")} onPress={() => onMove(null)}
        style={({ pressed }) => ({ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
        <Icon name="Inbox" size={15} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>{t("boot.moveToUnassigned")}</Text>
      </Pressable>
      {pools.map(pool => <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name} onPress={() => onMove(pool.id)}
        style={({ pressed }) => ({ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>{pool.name}</Text>
      </Pressable>)}
      <Button theme={theme} label={t("board.cancel")} onPress={onClose} />
    </Modal.Content>
  </Modal>;
}

/**
 * Supercharged Inbox triage view:
 * - Instant Enter capture bar (focused by `n` shortcut, `fontSize: 16`)
 * - Inline Project selector pill + "Attach under parent" (`ReparentPicker` -> auto `inbox -> todo`)
 * - Batch multi-select support
 */
function InboxView({
  theme,
  items,
  allWorkItems,
  pools,
  selectedKey,
  busyKey,
  capturing,
  compact,
  asProject,
  workRollups,
  selectable,
  selectedIds,
  onToggleSelect,
  focusCaptureRef,
  onCapture,
  onOpen,
  onMoveToTodo,
  onStartNow,
  onToDesign,
  onChangePool,
  onAttachParent,
  onMore,
}: {
  theme: PluginTheme;
  items: readonly BoardItem[];
  allWorkItems: readonly BoardItem[];
  pools: readonly Pool[];
  selectedKey: string | null;
  busyKey: string | null;
  capturing: boolean;
  compact: boolean;
  asProject: (item: BoardItem) => { id: string; name: string; path: string };
  workRollups: ReadonlyMap<string, import("../shared/tree").WorkTreeRollup>;
  selectable: boolean;
  selectedIds: ReadonlySet<string> | null;
  onToggleSelect: (id: string) => void;
  focusCaptureRef: MutableRefObject<(() => void) | null>;
  onCapture: (title: string) => Promise<boolean>;
  onOpen: (item: BoardItem) => void;
  onMoveToTodo: (item: BoardItem) => void;
  onStartNow: (item: BoardItem) => void;
  onToDesign: (item: BoardItem) => void;
  onChangePool: (item: BoardItem, poolId: string | null) => Promise<boolean> | void;
  onAttachParent: (item: BoardItem, nextParentId: string | null) => Promise<boolean> | void;
  onMore: (item: BoardItem) => void;
}) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const [draft, setDraft] = useState("");
  const [poolPickerItem, setPoolPickerItem] = useState<BoardItem | null>(null);
  const [parentPickerItem, setParentPickerItem] = useState<BoardItem | null>(null);
  const inputRef = useRef<NativeTextInput>(null);

  useEffect(() => {
    focusCaptureRef.current = () => { inputRef.current?.focus(); };
    return () => { focusCaptureRef.current = null; };
  }, [focusCaptureRef]);

  const submit = async () => {
    const text = draft.trim();
    if (!text || capturing) return;
    const ok = await onCapture(text);
    if (ok) setDraft("");
  };

  return (
    <View testID="inbox-view" style={{ flex: 1, minHeight: 0 }}>
      {/* Zero-burden instant capture bar (`n` focuses this input when Inbox view is active) */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <Icon name="Inbox" size={16} color={toneColor(theme, "accent", "mark")} />
        <TextInput
          ref={inputRef}
          testID="inbox-quick-input"
          accessibilityLabel={t("inboxView.capturePlaceholder")}
          value={draft}
          onChangeText={setDraft}
          placeholder={t("inboxView.capturePlaceholder")}
          placeholderTextColor={colors.foregroundMuted}
          maxLength={160}
          editable={!capturing}
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: compact ? 44 : 36,
            paddingHorizontal: space.md,
            paddingVertical: space.xs + 2,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            color: colors.foreground,
            fontSize: 16,
          }}
        />
        <Button
          theme={theme}
          testID="inbox-quick-submit"
          label={t("inboxView.captureAction")}
          icon="Plus"
          variant="primary"
          size={compact ? "md" : "sm"}
          busy={capturing}
          disabled={!draft.trim()}
          onPress={() => void submit()}
        />
      </View>

      {items.length === 0 ? (
        <View style={{ flex: 1, justifyContent: "center", padding: space.lg }}>
          <EmptyState
            theme={theme}
            icon="Inbox"
            tone="accent"
            title={t("inboxView.emptyTitle")}
            message={t("inboxView.emptyHint")}
          />
        </View>
      ) : (
        <FlatList
          data={items as BoardItem[]}
          keyExtractor={itemKey}
          initialNumToRender={12}
          maxToRenderPerBatch={12}
          windowSize={5}
          style={{ flex: 1 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{
            padding: space.md,
            gap: space.sm,
            paddingBottom: compact ? 84 : space.xxl,
          }}
          ListHeaderComponent={
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500", paddingBottom: space.xs }}>
              {t("inboxView.countHint", { count: items.length })}
            </Text>
          }
          renderItem={({ item }) => {
            const key = itemKey(item);
            const checked = Boolean(selectedIds?.has(item.id));
            const selected = selectable ? checked : selectedKey === key;
            const busy = busyKey === key;
            const preview = excerpt(item.body);
            const rollup = workRollups.get(item.id) ?? null;
            const project = asProject(item);
            return (
              <View
                testID={`inbox-card-${item.id}`}
                style={{
                  borderRadius: radius.lg,
                  borderWidth: hairline,
                  borderColor: selected ? toneColor(theme, "accent", "line") : colors.border,
                  backgroundColor: selected ? toneColor(theme, "accent", "soft") : dark ? colors.surface1 : colors.surface0,
                  overflow: "hidden",
                  opacity: busy ? 0.65 : 1,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: space.sm,
                    padding: space.md,
                  }}
                >
                  {selectable ? (
                    <Pressable
                      testID={`inbox-select-${item.id}`}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked }}
                      accessibilityLabel={t("ui.selectTitle", { title: item.title })}
                      onPress={() => onToggleSelect(item.id)}
                      hitSlop={8}
                      style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center", marginTop: 1 }}
                    >
                      <View
                        style={{
                          width: 18,
                          height: 18,
                          borderRadius: 5,
                          borderWidth: 1.5,
                          borderColor: checked ? toneColor(theme, "info", "mark") : colors.border,
                          backgroundColor: checked ? toneColor(theme, "info", "mark") : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        {checked ? <Icon name="Check" size={12} color={colors.surface0} /> : null}
                      </View>
                    </Pressable>
                  ) : null}

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                    onPress={() => (selectable ? onToggleSelect(item.id) : onOpen(item))}
                    style={({ pressed }) => ({
                      flex: 1,
                      minWidth: 0,
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: space.sm,
                      borderRadius: radius.sm,
                      backgroundColor: pressed ? colors.surface2 : "transparent",
                    })}
                  >
                    {!selectable ? (
                      <View style={{ paddingTop: 2 }}>
                        <StatusGlyph theme={theme} status="inbox" size={16} />
                      </View>
                    ) : null}
                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 20 }}>
                        {item.title}
                      </Text>
                      {preview ? (
                        <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>
                          {preview}
                        </Text>
                      ) : null}
                      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
                        {rollup && rollup.totalDescendants > 0 ? <RollupPill theme={theme} rollup={rollup} compact={compact} /> : null}
                        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                          {relativeTime(item.updatedAt)}
                        </Text>
                      </View>
                    </View>
                  </Pressable>
                  {!selectable ? (
                    <IconButton theme={theme} icon="Ellipsis" size={compact ? "md" : "sm"} label={t("ui.moreTitle", { title: item.title })} onPress={() => onMore(item)} />
                  ) : null}
                </View>

                {/* Triage bar: inline Project selector pill + Attach under parent + 1-tap actions (zero nested Pressables) */}
                {!selectable ? (
                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      gap: space.xs + 2,
                      paddingHorizontal: space.md,
                      paddingVertical: space.xs + 2,
                      borderTopWidth: hairline,
                      borderTopColor: colors.border,
                      backgroundColor: colors.surface1,
                    }}
                  >
                    {pools.length > 0 || effectiveItemPoolId(item) !== null ? (
                      <Pressable
                        testID={`inbox-project-${item.id}`}
                        accessibilityRole="button"
                        accessibilityLabel={t("inboxView.pickProjectTitle", { name: project.name })}
                        disabled={busy}
                        onPress={() => setPoolPickerItem(item)}
                        hitSlop={4}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          minHeight: compact ? 36 : 28,
                          maxWidth: 160,
                          paddingHorizontal: 9,
                          borderRadius: radius.full,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: pressed ? colors.surface2 : colors.surface0,
                          opacity: busy ? 0.5 : 1,
                        })}
                      >
                        <ScopeMark theme={theme} project={project} size={13} />
                        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
                          {project.name}
                        </Text>
                        <Icon name="ChevronDown" size={11} color={colors.foregroundMuted} />
                      </Pressable>
                    ) : null}

                    <Button
                      theme={theme}
                      testID={`inbox-attach-parent-${item.id}`}
                      label={t("inboxView.attachParent")}
                      icon="CornerDownRight"
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onPress={() => setParentPickerItem(item)}
                    />
                    <Button
                      theme={theme}
                      testID={`inbox-to-todo-${item.id}`}
                      label={t("inboxView.moveToTodo")}
                      icon="CheckSquare"
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onPress={() => onMoveToTodo(item)}
                    />
                    <Button
                      theme={theme}
                      testID={`inbox-start-now-${item.id}`}
                      label={t("inboxView.startNow")}
                      icon="Play"
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onPress={() => onStartNow(item)}
                    />
                    <Button
                      theme={theme}
                      testID={`inbox-to-design-${item.id}`}
                      label={t("inboxView.toDesign")}
                      icon="Palette"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onPress={() => onToDesign(item)}
                    />
                  </View>
                ) : null}
              </View>
            );
          }}
        />
      )}

      <MoveDialog
        theme={theme}
        open={poolPickerItem !== null && (pools.length > 0 || effectiveItemPoolId(poolPickerItem) !== null)}
        count={1}
        pools={pools}
        onClose={() => setPoolPickerItem(null)}
        onMove={poolId => {
          const target = poolPickerItem;
          setPoolPickerItem(null);
          if (target) void onChangePool(target, poolId);
        }}
      />

      {parentPickerItem ? (
        <ReparentPicker
          itemId={parentPickerItem.id}
          currentParentId={parentPickerItem.parentId ?? null}
          items={allWorkItems}
          pools={pools}
          theme={theme}
          open={true}
          busy={busyKey === itemKey(parentPickerItem)}
          onClose={() => setParentPickerItem(null)}
          onSelectParent={nextParentId => {
            const target = parentPickerItem;
            setParentPickerItem(null);
            void onAttachParent(target, nextParentId);
          }}
        />
      ) : null}
    </View>
  );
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
    treeIncludeInbox, setTreeIncludeInbox, sidePeekEnabled, sidePeekExpanded, setSidePeekExpanded,
    workCounts, activeItems, activeWorkItems, trashedItems, allItems, visibleItems, byStatus, workRollups, parentTitles,
    boardView, mobileBoard, showPool, repos, projectOf, projectName, poolOf, poolById,
    poolLabel, asProject, reposFor, defaultRepoFor, search, setSearch, needle, resetViewFilters, filterBarOpen, setFilterBarOpen, confirmDone, setConfirmDone, submitConfirmDone,
    detailSpace, detailOnOpenSpace, openSpaceCockpitEntry,
    designs, designLibrary, rawDesigns, designFocus, openDesignEntry, closeDesignFocus,
    openDesign, openDesignArtboard, openDesignReport, view, switchView,
    allPrompts, promptCount, openPromptsScreen,
    exportOpen, setExportOpen, archiveTab, setArchiveTab, menuOpen, setMenuOpen,
    manageOpen, setManageOpen, openMenu, closedSections, toggleSection, sheet, setSheet, sheetItem, editor, editorParentLabel, editorRepos,
    editorChangedElsewhere, latestEditorItem, spaceInbox,
    undoAutoTransition, openNeedsYou, dismissNeedsYou, dismissAllNeedsYou, startingSpace, instantStartSpace,
    capturingInbox, quickCaptureInbox, moveInboxToTodo, startInboxItem, attachInboxToParent, changeItemPool, focusInboxCaptureRef,
    promoteItem, createSubtask, stablePromote, stableDemote, stableReparent,
    openCreate, cancelEditor, backFromDetail,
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
  const [detailTab, setDetailTab] = useState<"overview" | "designs">("overview");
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
  const toast = useToast();
  const exportReport = useRpc(reportExportRpc);
  const listReports = useRpc(reportListRpc);
  const readDetailWorkflows = useRpc(workflowsReadRpc);
  const detailWorkflows = useQuery({
    queryKey: ["project-notes", "workflows", currentLanguage()],
    queryFn: () => readDetailWorkflows({}),
    enabled: compact && sheet?.mode === "detail" && sheetItem?.kind === "task" && sheetItem.deletedAt === null,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false,
  });
  const detailStartDesign = detailWorkflows.data ? defaultWorkflowStartsDesign(detailWorkflows.data.config) : false;
  const detailWorkflowId = detailWorkflows.data?.config.workflows.default;
  const detailBlocked = Boolean(detailWorkflowId && detailWorkflows.data && issuesForWorkflow(detailWorkflows.data.issues, detailWorkflowId).some(issue => issueLevel(issue) === "error"));
  const pagerRef = useRef<ElementRef<typeof ScrollView>>(null);
  const queryClient = useQueryClient();
  const cancelQueuedCall = useRpc(cancelQueuedRpc);
  useEffect(() => { setDetailTab("overview"); setDetailProfileId(null); }, [sheetItem?.id]);
  useEffect(() => { setSelectedIds(null); }, [view, setSelectedIds]);

  const handleTreeMore = useCallback((item: BoardItem) => setCardMenu(item), [setCardMenu]);
  const handleToggleIncludeInbox = useCallback(() => setTreeIncludeInbox(value => !value), [setTreeIncludeInbox]);

  const dark = isDarkTheme(theme);
  const statusWash = (status: TaskStatus, strength: number) => status === "todo" || status === "inbox" ? colors.surface2 : withAlpha(statusColor(theme, status), (dark ? 1 : 0.65) * strength);
  const jumpStatus = (status: TaskStatus) => {
    setMobileStatus(status);
    if (pagerWidth > 0) pagerRef.current?.scrollTo({ x: COMPACT_ORDER.indexOf(status) * pagerWidth, animated: true });
  };
  const statusTab = (status: TaskStatus) => {
    const selected = mobileStatus === status, tone = STATUS_TONES[status];
    return <Pressable key={status} accessibilityRole="tab" accessibilityLabel={STATUS_LABELS[status]} aria-selected={selected} onPress={() => jumpStatus(status)} hitSlop={{ top: 6, bottom: 6 }}
      style={{ flex: 1, minWidth: 0, minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 1, paddingHorizontal: space.xs,
        borderRadius: radius.md, borderWidth: selected ? 1.5 : hairline, borderColor: selected ? (status === "todo" ? colors.foregroundMuted : toneColor(theme, tone, "line")) : colors.border,
        backgroundColor: statusWash(status, selected ? (dark ? 0.16 : 0.11) : (dark ? 0.07 : 0.04)), opacity: selected ? 1 : 0.9 }}>
      <StatusGlyph theme={theme} status={status} size={14} />
      <Text numberOfLines={1} style={{ color: statusText(theme, status), fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>{STATUS_LABELS[status]}</Text>
      <Text style={{ color: status === "todo" ? colors.foregroundMuted : toneColor(theme, tone), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{byStatus[status].length}</Text>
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
      onScroll={event => { const status = COMPACT_ORDER[Math.round(event.nativeEvent.contentOffset.x / pagerWidth)]; if (status && status !== mobileStatus) setMobileStatus(status); }} scrollEventThrottle={16}
      style={{ flex: 1 }} contentContainerStyle={{ flexDirection: "row" }}>{COMPACT_ORDER.map(mobilePage)}</ScrollView> : null}
  </View>;

  useEffect(() => {
    if (mobileBoard && pagerWidth > 0) pagerRef.current?.scrollTo({ x: COMPACT_ORDER.indexOf(mobileStatus) * pagerWidth, animated: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the viewport width realigns the page
  }, [pagerWidth, mobileBoard]);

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

  const viewLabels = (value: BoardView) => value === "tree" ? t("board.viewTree")
    : value === "board" ? t("board.viewBoard")
    : value === "inbox" ? t("board.viewInbox")
    : t("designLibrary.title");
  const viewIcons = (value: BoardView) => value === "tree" ? "ListTree"
    : value === "board" ? "Columns3"
    : value === "inbox" ? "Inbox"
    : "LayoutGrid";
  const viewTone = (value: BoardView) => value === "designs" ? "green" as const
    : value === "inbox" ? "amber" as const
    : "blue" as const;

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
      let listData = queryClient.getQueryData<ReportListCache>(["project-notes", "report", "exports"]);
      if (!listData) listData = await listReports({}).catch(() => undefined);
      const shareConfig = listData?.shareConfig ?? defaultShareHostConfig();
      const hostCandidates = listData?.hostCandidates ?? [];
      const result = await exportReport(toReportExportRpcInput({
        scope: { kind: "design", key: design.key, slug: design.slug },
        title: sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("designs.cardUntitled")),
        mode: "lan",
        ...(shareConfig.mode === "local" ? { local: true } : {}),
      }));
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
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
  const searchField = <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={searchPlaceholder} />;
  const sync = syncState ? <SyncStatus theme={theme} state={syncState} label={syncState === "syncing" && !compact ? t("board.syncing") : undefined} /> : null;

  const poolStats = view === "designs" ? designScopeStats : view === "inbox" ? inboxScopeStats : stats;

  const filterActive = view === "designs"
    ? filters.poolId !== null
    : view === "inbox"
      ? filters.poolId !== null || filters.priority === "high"
      : filters.poolId !== null || filters.workType !== "all" || filters.priority === "high" || needsOnly || activeFilter !== null;
  const hasCollapsedActiveBar = !filterBarOpen && (activeFilters.length > 0 || scopeActiveChip !== null);
  const filterDivider = <View style={{ width: hairline, height: 16, backgroundColor: colors.border, marginHorizontal: 2 }} />;
  const clearChip = <Chip theme={theme} label={t("filters.clearAll")} icon="X" onPress={resetViewFilters} testID="quick-clear" />;
  const poolChips = <>
    <Chip theme={theme} label={t("library.allProjects")} icon="Layers" count={poolStats.all} tone={filters.poolId === null ? "accent" : undefined}
      selected={filters.poolId === null} onPress={() => setPoolScope(null)} testID="filter-pool-all" />
    {pools.map(pool => {
      const selected = filters.poolId === pool.id;
      return <Chip key={pool.id} theme={theme} label={pool.name} icon="Folder" count={poolStats.pool.get(pool.id) ?? 0}
        tone={selected ? "accent" : undefined} selected={selected} onPress={() => setPoolScope(selected ? null : pool.id)} testID={`filter-pool-${pool.id}`} />;
    })}
    <IconButton theme={theme} icon="Settings2" size="sm" label={t("library.manage")} testID="filter-manage-pools" onPress={() => setManageOpen(true)} />
  </>;
  const extraFilterChips = (view === "tree" || view === "board") ? <>
    <Chip theme={theme} label={t("library.needsQuick")} count={needsCount} tone={needsCount > 0 ? "warning" : undefined}
      selected={needsOnly} onPress={toggleNeedsOnly} testID="quick-needs" />
    {filterDivider}
    {WORK_TYPES.map(type => {
      const selected = filters.workType === type;
      return <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} tone={WORK_TYPE_TONES[type]} selected={selected}
        onPress={() => setFilters({ workType: filters.workType === type ? "all" : type })} testID={`filter-worktype-${type}`} />;
    })}
    {filterDivider}
    <Chip theme={theme} label={t("ui.priority")} icon="Flag" tone="danger" selected={filters.priority === "high"}
      onPress={() => setFilters({ priority: filters.priority === "high" ? "all" : "high" })} testID="filter-priority-high" />
    {filterActive ? clearChip : null}
  </> : view === "inbox" ? <>
    <Chip theme={theme} label={t("ui.priority")} icon="Flag" tone="danger" selected={filters.priority === "high"}
      onPress={() => setFilters({ priority: filters.priority === "high" ? "all" : "high" })} testID="filter-priority-high" />
    {filterActive ? clearChip : null}
  </> : null;

  const filterBar = !filterBarOpen ? null : compact
    ? <View testID="filter-bar" style={{ flexGrow: 0, flexShrink: 0, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        <ScrollView testID="filter-pool-list" horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" nestedScrollEnabled
          style={{ flexGrow: 0, flexShrink: 0 }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingTop: space.xs + 2, paddingBottom: view === "designs" ? space.xs + 2 : space.xxs }}>
          {poolChips}
          {view === "designs" && filterActive ? clearChip : null}
        </ScrollView>
        {view === "designs" ? null : <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" nestedScrollEnabled
          style={{ flexGrow: 0, flexShrink: 0 }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingTop: space.xxs, paddingBottom: space.xs + 2 }}>
          {extraFilterChips}
        </ScrollView>}
      </View>
    : <View testID="filter-bar" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.xs + 2, rowGap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        <View testID="filter-pool-list" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
          {poolChips}
        </View>
        {view === "designs" ? (filterActive ? clearChip : null) : <>
          {filterDivider}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
            {extraFilterChips}
          </View>
        </>}
      </View>;

  const filterButton = <IconButton theme={theme} icon="Filter" label={t("library.filters")} active={filterBarOpen || filterActive} badge={filterActive}
    testID="filter-bar-toggle" onPress={() => setFilterBarOpen(value => !value)} />;

  // Notion Multi-View segmented switcher: 大纲树 | 看板 | 收集箱 | 设计
  const multiViewSegmented = <Segmented theme={theme} size="sm" value={view} accessibilityLabel={t("boardShell.viewLabel")}
    options={[
      { value: "tree", label: t("board.viewTree"), icon: "ListTree" },
      { value: "board", label: t("board.viewBoard"), icon: "Columns3", count: workCounts.tasks },
      { value: "inbox", label: t("board.viewInbox"), icon: "Inbox", count: workCounts.inbox },
      { value: "designs", label: t("designLibrary.title"), icon: "LayoutGrid", count: designCountForFilter },
    ]} onChange={next => switchView(next)} />;

  // Standalone Prompt Library button (routes to dedicated `prompts` screen — zero static `./composer` import in `ui-chunk`)
  const promptLibraryButton = <Pressable testID="prompt-library-button" accessibilityRole="button" accessibilityLabel={t("boot.promptsTitle")}
    onPress={openPromptsScreen}
    style={state => {
      const { pressed, hovered } = state as { pressed: boolean; hovered?: boolean };
      return {
        flexDirection: "row", alignItems: "center", gap: 5, minHeight: 32, paddingHorizontal: space.sm + 2, borderRadius: radius.md,
        borderWidth: hairline,
        borderColor: hovered ? toneColor(theme, "violet", "line") : colors.border,
        backgroundColor: pressed || hovered ? toneColor(theme, "violet", "soft") : colors.surface1,
      };
    }}>
    <Icon name={KIND_ICONS.prompt} size={13} color={toneColor(theme, "violet", "mark")} />
    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
      {t("boot.promptsTitle")}
    </Text>
    <Text style={{ color: toneColor(theme, "violet", "text"), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
      {promptCount}
    </Text>
  </Pressable>;

  const mediumDesktop = !compact && width > 0 && width < 1040;
  const createDisabled = view === "designs" ? designLibrary.isPending : !board.data;
  const handleCreate = view === "designs" ? () => openDesignCreate() : () => openCreate(view === "inbox" ? "inbox" : "todo");
  const create = compact || mediumDesktop ? <PrimaryIconButton theme={theme} icon="Plus" label={createLabel} disabled={createDisabled} onPress={handleCreate} />
    : <Button theme={theme} label={createLabel} icon="Plus" variant="primary" disabled={createDisabled} onPress={handleCreate} />;
  const startSpaceButton = view !== "designs"
    ? (mediumDesktop
      ? <IconButton theme={theme} testID="instant-start-space" icon="TerminalSquare" label={t("cockpit.instantStartSpace")} disabled={startingSpace} onPress={() => void instantStartSpace()} />
      : <Button theme={theme} testID="instant-start-space" label={t("cockpit.instantStartSpace")} icon="TerminalSquare" size="sm" variant="secondary" busy={startingSpace} onPress={() => void instantStartSpace()} />)
    : null;
  const more = <IconButton theme={theme} icon="Ellipsis" label={t("board.more")} onPress={openMenu} />;
  const viewSwitchButton = <Pressable accessibilityRole="button" accessibilityLabel={t("boardShell.viewLabel")} accessibilityState={{ expanded: viewMenuOpen }} testID="kind-switch" onPress={() => setViewMenuOpen(true)}
    hitSlop={compact ? { top: 4, bottom: 4, left: 4, right: 4 } : undefined}
    style={state => {
      const { pressed, hovered } = state as { pressed: boolean; hovered?: boolean };
      return { flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: compact ? 44 : 32, paddingHorizontal: space.sm, borderRadius: radius.md,
        borderWidth: hairline, borderColor: hovered ? colors.foregroundMuted : colors.border, backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1 };
    }}>
    <Icon name={viewIcons(view)} size={14} color={toneColor(theme, viewTone(view), "mark")} />
    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{viewLabels(view)}</Text>
    <Icon name="ChevronDown" size={13} color={colors.foregroundMuted} />
  </Pressable>;

  const toolbar = compact ? <Toolbar theme={theme} border={!filterBarOpen && !hasCollapsedActiveBar}>
    {viewSwitchButton}
    <View style={{ flex: 1, minWidth: 0 }}>{searchField}</View>
    {sync}{filterButton}{more}
  </Toolbar> : <Toolbar theme={theme} border={!filterBarOpen && !hasCollapsedActiveBar}>
    {mediumDesktop ? viewSwitchButton : multiViewSegmented}
    <View style={{ flexBasis: mediumDesktop ? 170 : 210, flexGrow: mediumDesktop ? 1 : 0, flexShrink: 1, minWidth: mediumDesktop ? 110 : 150, maxWidth: mediumDesktop ? 320 : 280 }}>{searchField}</View>
    <Spacer />
    {mediumDesktop ? <IconButton theme={theme} testID="prompt-library-button" icon="Terminal" tone="violet" label={t("boot.promptsTitle")} onPress={openPromptsScreen} /> : promptLibraryButton}
    {filterButton}
    {view === "designs" ? null : <IconButton theme={theme} icon="CheckSquare" label={selectedIds ? t("library.cancelSelect") : t("library.select")} active={selectedIds !== null}
      testID="toolbar-multiselect" onPress={() => setSelectedIds(current => current ? null : new Set())} />}
    <IconButton theme={theme} icon="Archive" label={t("board.completed")} testID="toolbar-archive" onPress={() => setArchiveTab("done")} />
    {sync}{startSpaceButton}{create}{more}
  </Toolbar>;

  const boardSubBar = view === "board" ? (
    <View
      testID="board-mode-bar"
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        paddingHorizontal: space.md,
        paddingVertical: space.xs + 1,
        borderBottomWidth: hairline,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      <Segmented
        theme={theme}
        size="sm"
        value={boardFlatMode ? "flat" : "top"}
        accessibilityLabel={t("board.boardHierarchyLabel")}
        onChange={value => setBoardFlatMode(value === "flat")}
        options={[
          { value: "top", label: t("board.boardModeTopOnly") },
          { value: "flat", label: t("board.boardModeFlat") },
        ]}
      />
      <Spacer />
      {!compact ? (
        <Segmented
          theme={theme}
          size="sm"
          value={boardLayout ? "board" : "list"}
          accessibilityLabel={t("boardShell.viewLabel")}
          onChange={value => setBoardLayout(value === "board")}
          options={[
            { value: "board", label: t("boardShell.viewBoard") },
            { value: "list", label: t("boardShell.viewList") },
          ]}
        />
      ) : null}
    </View>
  ) : null;

  const viewActions: MenuAction[] = [
    { key: "view-tree", label: t("board.viewTree"), icon: "ListTree", onPress: () => { switchView("tree"); setViewMenuOpen(false); } },
    { key: "view-board", label: `${t("board.viewBoard")} (${workCounts.tasks})`, icon: "Columns3", onPress: () => { switchView("board"); setViewMenuOpen(false); } },
    { key: "view-inbox", label: `${t("board.viewInbox")} (${workCounts.inbox})`, icon: "Inbox", onPress: () => { switchView("inbox"); setViewMenuOpen(false); } },
    { key: "view-design", label: `${t("designLibrary.title")} (${designCountForFilter})`, icon: "LayoutGrid", onPress: () => { switchView("designs"); setViewMenuOpen(false); } },
    { key: "open-prompts", section: t("board.sectionTools"), label: `${t("boot.promptsTitle")} (${promptCount})`, icon: KIND_ICONS.prompt, onPress: () => { setViewMenuOpen(false); openPromptsScreen(); } },
  ];

  const archiveMenus: MenuAction[] = compact ? [
    { key: "archive", section: t("board.sectionArchive"), label: t("board.completed"), icon: "Archive", hint: t("boardShell.kindCount", { count: activeItems.filter(item => isWorkItem(item) && item.status === "done").length }), onPress: () => { setMenuOpen(false); setArchiveTab("done"); } },
    { key: "trash", section: t("board.sectionArchive"), label: t("board.trash"), icon: "Trash2", tone: "red" as const, hint: trashedItems.length ? t("board.recoverableCount", { count: trashedItems.length }) : t("board.empty"), onPress: () => { setMenuOpen(false); setArchiveTab("trash"); } },
  ] : [];
  const desktopTrashMenu: MenuAction[] = !compact ? [
    { key: "trash", section: t("board.sectionTools"), label: t("board.trash"), icon: "Trash2", tone: "red" as const, hint: trashedItems.length ? t("board.recoverableCount", { count: trashedItems.length }) : t("board.empty"), onPress: () => { setMenuOpen(false); setArchiveTab("trash"); } },
  ] : [];
  const selectMenus: MenuAction[] = compact && view !== "designs" ? [
    { key: "select", section: t("board.sectionTools"), label: selectedIds ? t("library.cancelSelect") : t("library.select"), icon: "CheckSquare", onPress: () => { setMenuOpen(false); setSelectedIds(current => current ? null : new Set()); } },
  ] : [];
  const menuActions: MenuAction[] = [
    ...archiveMenus,
    ...(compact ? [{ key: "prompts", section: t("board.sectionTools"), label: `${t("boot.promptsTitle")} (${promptCount})`, icon: KIND_ICONS.prompt, onPress: () => { setMenuOpen(false); openPromptsScreen(); } }] : []),
    ...(services ? [{ key: "quick-prompts", section: t("board.sectionTools"), label: t("quick.managerTitle"), icon: "Zap", onPress: () => { setMenuOpen(false); setQuickError(null); setQuickOpen(true); } }] : []),
    { key: "manage-pools", section: t("board.sectionTools"), label: t("board.managePools"), icon: "FolderTree", onPress: () => { setMenuOpen(false); setManageOpen(true); } },
    { key: "space-cockpit", section: t("board.sectionTools"), label: t("boot.chatFooterOpenCockpit"), icon: "LayoutDashboard", onPress: () => { setMenuOpen(false); openSpaceCockpitEntry({ tab: "global" }); } },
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
  const card = (item: BoardItem) => {
    const key = itemKey(item);
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activePeekKey === key;
    return <NoteCard theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === key} actions={actions} launches={launches} compact={compact} hasLaunch={(launches?.records(item.id)?.length ?? 0) > 0}
      design={designs[item.id] ?? null} onOpenDesign={openDesign} onUndoAutoTransition={undoAutoTransition}
      rollup={workRollups.get(item.id) ?? null} parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
      selectable={selectedIds !== null} selected={isSelected} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />;
  };
  const row = (item: BoardItem) => {
    const key = itemKey(item);
    const isSelected = selectedIds !== null ? selectedIds.has(item.id) : activePeekKey === key;
    return <NoteRow key={key} theme={theme} item={item} project={showPool ? asProject(item) : null} busy={pendingKey === key} actions={actions} launches={launches} compact={compact}
      design={designs[item.id] ?? null} onOpenDesign={openDesign} onUndoAutoTransition={undoAutoTransition}
      rollup={workRollups.get(item.id) ?? null} parentTitle={boardFlatMode && item.parentId ? parentTitles.get(item.parentId) ?? null : null}
      selectable={selectedIds !== null} selected={isSelected} onSelect={() => toggleSelect(item.id)} onMore={() => setCardMenu(item)} />;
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
        <Text numberOfLines={1} style={{ color: statusText(theme, status), fontSize: fontSize.small, fontWeight: "600" }}>{STATUS_LABELS[status]}</Text>
        <View style={{ minWidth: 22, paddingHorizontal: 7, paddingVertical: 1, borderRadius: radius.full, backgroundColor: countBg, alignItems: "center" }}>
          <Text style={{ color: neutral ? colors.foregroundMuted : statusText(theme, status), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{byStatus[status].length}</Text>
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
  const compactTaskControlsHidden = Boolean(sheetItem && sheetItem.kind === "task" && !sheetItem.deletedAt && detailTab === "designs");

  // Side Peek on wide desktop (>= 960px): docked right drawer keeps left tree/board/inbox live & clickable.
  const showDockedSidePeek = sidePeekEnabled && sheet?.mode === "detail" && sheetItem !== null && !sidePeekExpanded;
  const showWideSheetDetail = !compact && sheet?.mode === "detail" && sheetItem !== null && (!sidePeekEnabled || sidePeekExpanded);
  const sidePeekWidth = width >= 1320 ? 480 : 430;

  let content: ReactNode;
  if (view === "designs") {
    content = <DesignGallery theme={theme} designs={rawDesigns} attachedReports={attachedReports} poolFilterId={filters.poolId} needle={needle} searchText={search} width={width}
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
      selectedKey={activePeekKey}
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
      selectedKey={activePeekKey}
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
      onOpenDesignArtboard={(artboardId, slug) => openDesignArtboard(item.id, artboardId, slug ?? null)}
      onOpenDesignReport={(reportId, slug) => openDesignReport(item.id, reportId, slug ?? null)}
      {...filing(item)}
      tab={isCompactDetail ? detailTab : undefined}
      onTabChange={isCompactDetail ? setDetailTab : undefined}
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
    {toolbar}
    {filterBar}
    {boardSubBar}
    {spaceInbox && spaceInbox.needsYou.length > 0
      ? <NeedsYouStrip theme={theme} items={spaceInbox.needsYou} compact={compact} onJump={openNeedsYou} onDismiss={dismissNeedsYou} onClearAll={dismissAllNeedsYou} />
      : null}
    {hasCollapsedActiveBar ? <ChipBar theme={theme} border>
      {scopeActiveChip ? <Chip key={scopeActiveChip.key} theme={theme} label={scopeActiveChip.label} selected onRemove={scopeActiveChip.onRemove} testID="active-filter-scope" /> : null}
      {activeFilters.map(entry => <Chip key={entry.key} theme={theme} label={entry.label} selected onRemove={() => setFilters(entry.clear)} testID={`active-filter-${entry.key}`} />)}
      <Chip theme={theme} label={t("filters.clearAll")} onPress={resetViewFilters} testID="quick-clear" />
    </ChipBar> : null}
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
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("library.selectedCount", { count: selectedItems.length })}</Text>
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

    {/* Main workspace + docked Desktop Side Peek drawer */}
    <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
      <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{content}</View>
      {showDockedSidePeek && sheetItem ? (
        <View
          testID="side-peek-panel"
          style={{
            width: sidePeekWidth,
            flexShrink: 0,
            minHeight: 0,
            borderLeftWidth: hairline,
            borderLeftColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              minHeight: 46,
              paddingHorizontal: space.md,
              borderBottomWidth: hairline,
              borderBottomColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <IconButton theme={theme} testID="side-peek-expand" icon="Maximize2" size="sm" label={t("board.expandPeek")} onPress={() => setSidePeekExpanded(true)} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "600" }}>
              {sheetTitle}
            </Text>
            {!sheetItem.deletedAt ? <DetailMarkButtons theme={theme} item={sheetItem} busy={pendingKey === itemKey(sheetItem) || quickBusy} size="sm" onUpdate={patch => actions.update(sheetItem, patch)} /> : null}
            <IconButton theme={theme} icon="Pencil" size="sm" label={t("detail.edit")} disabled={pendingKey === itemKey(sheetItem) || quickBusy} onPress={() => actions.edit(sheetItem)} />
            <IconButton theme={theme} icon="Ellipsis" size="sm" label={t("detail.more")} onPress={() => setDetailMenuOpen(true)} />
            <IconButton theme={theme} testID="side-peek-close" icon="X" size="sm" label={t("board.closePeek")} onPress={dismissSheet} />
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.lg, paddingBottom: space.xxl }}>
            {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
            {renderDetailNode(sheetItem, false)}
          </ScrollView>
        </View>
      ) : null}
    </View>

    {compact ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface1 }}>
      {view !== "designs" ? <Pressable testID="instant-start-space" accessibilityRole="button" accessibilityLabel={t("cockpit.instantStartSpace")}
        accessibilityState={{ disabled: startingSpace, busy: startingSpace }} disabled={startingSpace}
        onPress={() => void instantStartSpace()}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0, opacity: startingSpace ? 0.5 : 1, flexShrink: 1 })}>
        <Icon name="TerminalSquare" size={15} color={colors.foreground} />
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{t("cockpit.instantStartSpace")}</Text>
      </Pressable> : null}
      <Pressable accessibilityRole="button" accessibilityLabel={createLabel} accessibilityState={{ disabled: createDisabled }}
        disabled={createDisabled} onPress={handleCreate}
        style={({ pressed }) => ({ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 2, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: colors.accent, opacity: createDisabled ? 0.45 : pressed ? 0.8 : 1 })}>
        <Icon name="Plus" size={16} color={colors.accentForeground} />
        <Text numberOfLines={1} style={{ color: colors.accentForeground, fontSize: fontSize.body, fontWeight: "500" }}>{createLabel}</Text>
      </Pressable>
    </View> : null}

    {editor ? (compact
      ? <Modal title={sheetTitle} open={sheet !== null && sheet.mode === "editor"} onOpenChange={open => { if (!open) dismissSheet(); }}>
          <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
            <EditorForm theme={theme} hostId={hostId} editor={editor} poolName={editor.original ? poolLabel(editor.original) : undefined} parentLabel={editorParentLabel} allItems={allItems} busy={mutation.isPending} compact={compact} error={operationError} changedElsewhere={editorChangedElsewhere}
              pools={pools} repos={editorRepos} onFiling={poolId => updateDraft({ poolId, ...(poolId ? { repoId: defaultRepoFor(poolId) } : {}) })} onManage={() => setManageOpen(true)} defaultRepo={defaultRepoFor}
              onCancel={cancelEditor} onSave={fields => void save(false, fields)} onStart={(fields, workflowId, profileId) => void save(true, fields, false, workflowId, profileId)} onCopyDraft={fields => void copy(`${fields.title}\n\n${fields.body}`.trim())}
              onLoadLatest={() => { if (latestEditorItem) setSheet(current => current?.mode === "editor" ? { ...current, editor: editorFor(latestEditorItem) } : current); }} />
          </Modal.Content>
        </Modal>
      : <WideSheet theme={theme} title={sheetTitle} open={sheet !== null && sheet.mode === "editor"} onClose={dismissSheet} maxWidth={760} scroll={false}>
          <EditorForm theme={theme} hostId={hostId} editor={editor} poolName={editor.original ? poolLabel(editor.original) : undefined} parentLabel={editorParentLabel} allItems={allItems} busy={mutation.isPending} compact={compact} error={operationError} changedElsewhere={editorChangedElsewhere}
            pools={pools} repos={editorRepos} onFiling={poolId => updateDraft({ poolId, ...(poolId ? { repoId: defaultRepoFor(poolId) } : {}) })} onManage={() => setManageOpen(true)} defaultRepo={defaultRepoFor}
            onCancel={cancelEditor} onSave={fields => void save(false, fields)} onStart={(fields, workflowId, profileId) => void save(true, fields, false, workflowId, profileId)} onCopyDraft={fields => void copy(`${fields.title}\n\n${fields.body}`.trim())}
            onLoadLatest={() => { if (latestEditorItem) setSheet(current => current?.mode === "editor" ? { ...current, editor: editorFor(latestEditorItem) } : current); }} />
        </WideSheet>) : null}

    <WideSheet theme={theme} title={sheetTitle} open={showWideSheetDetail} onClose={dismissSheet} onMore={sheetItem ? () => setDetailMenuOpen(true) : undefined} moreLabel={t("detail.more")}
      actions={sheetItem ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xxs }}>
        {sidePeekEnabled ? <IconButton theme={theme} testID="side-peek-dock" icon="PanelRight" label={t("board.dockSidePeek")} onPress={() => setSidePeekExpanded(false)} /> : null}
        {!sheetItem.deletedAt ? <DetailMarkButtons theme={theme} item={sheetItem} busy={pendingKey === itemKey(sheetItem) || quickBusy} onUpdate={patch => actions.update(sheetItem, patch)} /> : null}
        <IconButton theme={theme} icon="Pencil" label={t("detail.edit")} disabled={pendingKey === itemKey(sheetItem) || quickBusy} onPress={() => actions.edit(sheetItem)} />
      </View> : undefined}>
      {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
      {sheetItem ? renderDetailNode(sheetItem, false) : null}
    </WideSheet>

    <ActionMenu theme={theme} title={t("board.more")} open={menuOpen} onClose={() => setMenuOpen(false)} actions={menuActions} />
    <ActionMenu theme={theme} title={t("board.sectionViewType")} open={viewMenuOpen} onClose={() => setViewMenuOpen(false)} actions={viewActions} />
    <DesignCanvasOverlayHost theme={theme} focus={designFocus} designs={rawDesigns} pending={designLibrary.isPending} compact={compact} openAgent={openAgent} onClose={closeDesignFocus} />
    <DesignCardMenu theme={theme} design={designCardMenu?.design ?? null} initialStep={designCardMenu?.step ?? "menu"} pools={pools} tasks={activeTasks} poolNameOf={designPoolName}
      onClose={() => setDesignCardMenu(null)} onOpenCanvas={openDesignEntry} onExport={openDesignExport} />
    <NewDesignDialog theme={theme} open={designCreateOpen} compact={compact} defaultPoolId={filters.poolId} initialBrief={designCreateBrief} pools={pools} tasks={activeTasks} openAgent={openAgent} onClose={() => { setDesignCreateOpen(false); setDesignCreateBrief(undefined); }} />
    <ExportPanel theme={theme} open={exportOpen} singleDesign={exportPreset} onClose={() => { setExportOpen(false); setExportPreset(null); }} />
    <ArchivePanel theme={theme} hostId={hostId} open={archiveTab !== null} onClose={() => setArchiveTab(null)} initialTab={archiveTab ?? "done"}
      items={allItems} pools={pools} poolLabel={poolLabel} actions={actions} busyKey={pendingKey} launches={launches}
      onOpenDesign={openDesign} onPurge={item => void actionPurge(item)} onOpenItem={item => { setArchiveTab(null); openDetail(item); }} onEmptyTrash={() => void actionEmptyTrash()} />
    <TaxonomyManager theme={theme} open={manageOpen} onClose={() => { setManageOpen(false); setOperationError(null); }} pools={pools} repos={repos} stats={stats} items={activeItems} designCounts={activeDesignCountsByPool} apply={applyTaxonomy}
      error={operationError} onDismiss={() => setOperationError(null)} />
    <OnboardingGuide theme={theme} manualOpen={onboardingOpen} onManualClose={() => setOnboardingOpen(false)} onManage={() => setManageOpen(true)} onNewTask={() => openCreate("todo")} onStartSpace={() => void instantStartSpace()} repos={repos} />
    {services ? <QuickManager theme={theme} open={quickOpen} onClose={() => { setQuickOpen(false); setQuickError(null); }} entries={quickList} prompts={allPrompts.length ? allPrompts : undefined} find={quickNote} busy={quickBusy} error={quickError}
      onMove={(entry, delta) => void changeQuick(quickChanges.move(quickRef(entry), delta))} onRemove={entry => void changeQuick(quickChanges.remove([quickRef(entry)]), t("board.quickRemoved"))}
      onEditPrompt={() => { setQuickOpen(false); setQuickError(null); openPromptsScreen(); }}
      onEdit={(_, item) => { setQuickOpen(false); setQuickError(null); setSheet({ mode: "editor", editor: editorFor(item), returnTo: null }); }} /> : null}
    {launchItem ? <LaunchDialog key={`${hostId}:${itemKey(launchItem)}`} theme={theme} host={host} layout={{ ...layout, compact }} navigation={navigation}
      repoIds={reposFor(effectiveItemPoolId(launchItem)).map(repo => repo.id)} defaultRepoId={launchItem.repoId ?? defaultRepoFor(effectiveItemPoolId(launchItem))}
      item={allItems.find(item => itemKey(item) === itemKey(launchItem)) ?? launchItem} open={launchOpen} onOpenChange={closeLaunch} /> : null}

    {compact && sheet?.mode === "detail" && sheetItem ? <View testID="compact-detail" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 30, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.xs, paddingVertical: 2, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        <IconButton theme={theme} icon="ChevronLeft" size="sm" label={t("board.backToNotes")} onPress={backFromDetail} />
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "600" }}>{sheetTitle}</Text>
        {!sheetItem.deletedAt ? <DetailMarkButtons theme={theme} item={sheetItem} busy={pendingKey === itemKey(sheetItem) || quickBusy} size="sm" onUpdate={patch => actions.update(sheetItem, patch)} /> : null}
        <IconButton theme={theme} icon="Pencil" size="sm" label={t("detail.edit")} disabled={pendingKey === itemKey(sheetItem) || quickBusy} onPress={() => actions.edit(sheetItem)} />
        <IconButton theme={theme} icon="Ellipsis" size="sm" label={t("detail.more")} onPress={() => setDetailMenuOpen(true)} />
      </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, paddingBottom: 120 }}>
        {operationError ? <Banner theme={theme} tone="danger" message={operationError} onDismiss={() => setOperationError(null)} /> : null}
        {renderDetailNode(sheetItem, true)}
      </ScrollView>
      {!compactTaskControlsHidden && compactPrimary ? <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, flexDirection: "row", gap: space.sm, padding: space.md, backgroundColor: colors.surface1, borderTopWidth: hairline, borderTopColor: colors.border }}>
        <Button theme={theme} label={compactPrimary.label} icon={compactPrimary.icon} variant={compactPrimary.variant} tone={compactPrimary.tone} grow busy={compactPrimary.busy} disabled={compactPrimary.disabled} onPress={compactActionPress(compactPrimary.id) ?? (() => undefined)} />
        {isWorkItem(sheetItem) && !sheetItem.deletedAt && sheetItem.status !== "done" ? <Button theme={theme} label={t("library.archiveDone")} icon="Check" disabled={pendingKey === itemKey(sheetItem) || quickBusy}
          onPress={() => actions.status(sheetItem, "done")} /> : null}
        {compactSession ? <Button theme={theme} label={compactSession.label} icon={compactSession.icon} onPress={compactActionPress(compactSession.id) ?? (() => undefined)} /> : null}
      </View> : null}
    </View> : null}

    <ActionMenu theme={theme} title={t("detail.more")} open={detailMenuOpen && sheetItem !== null} onClose={() => setDetailMenuOpen(false)} actions={sheetItem ? [
      { key: "copy", label: t("detail.copyContent"), icon: "Copy", onPress: () => actions.copy(sheetItem) },
      ...(sheetItem.deletedAt !== null ? [
        { key: "restore", label: t("detail.restore"), icon: "RotateCcw", onPress: () => actions.restore(sheetItem) },
        { key: "purge", label: t("detail.purge"), icon: "Trash2", tone: "danger" as const, divider: true, onPress: () => setPurgeItem(sheetItem) },
      ] : [
        ...(isWorkItem(sheetItem) ? [
          { key: "subtask", label: t("treeView.addSubtask"), icon: "Plus", onPress: () => createSubtask(sheetItem) },
          { key: "reparent", label: t("reparent.action"), icon: "GitBranch", onPress: () => setReparentMenuTarget(sheetItem) },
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
