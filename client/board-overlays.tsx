import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { INBOX_PROJECT_ID, readTaskContextRpc, type BoardItem, type NoteKind } from "../shared/board";
import { effectiveItemPoolId, sanitizeDesignLabel } from "../shared/display-labels";
import { parseDecisionEntityId, type EntityNode } from "../shared/entity-graph";
import { parseDesignRef } from "../shared/links";
import { currentLanguage } from "../shared/i18n";
import { NO_REPO_ID, cancelQueuedRpc } from "../shared/launch";
import { quickRef } from "../shared/quick";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import type { SpacePage } from "../shared/spaces";
import { t } from "../shared/text";
import { issuesForWorkflow, workflowsReadRpc } from "../shared/workflows";
import { useBoardActions, useBoardData, useBoardOverlay, useBoardOverlayStatus } from "./board-context";
import type { BoardLazyChunks } from "./board-chunks";
import { MoveDialog } from "./board-inbox-view";
import { isInboxItem, isWorkItem } from "./board-selectors";
import { OverlayModalShell } from "./design-modal-shell";
import { detailLaunchInfo, resolveDetailActions, type DetailActionId } from "./detail-actions";
import { editorFor } from "./editor-draft";
import { ActionMenu, AdaptiveModal, Banner, Button, IconButton, hairline, space, type MenuAction } from "./kit";
import { activeDesignFocus, type DesignCreatePrefill } from "./overlay-state";
import { readOnboarded } from "./prefs";
import { invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "./queries/keys";
import { quickChanges } from "./quick-changes";
import { KIND_ICONS, KIND_LABELS, itemKey } from "./ui";
import { defaultWorkflowStartsDesign, issueLevel } from "./workflow-form";

export type { DesignCreatePrefill };

const kindNoun = (kind: NoteKind) => kind === "task" ? t("board.taskNoun") : kind === "prompt" ? t("board.promptNoun") : t("board.ideaNoun");

/**
 * Isolated overlay host driven by the two-slot `BoardOverlayContext` (`primary` + `sub`).
 * Memoized and subscribed only to cold `BoardDataContext` + minimal `BoardOverlayStatusContext` so
 * typing in search or collapsing sections causes ZERO `BoardOverlays` re-renders.
 */
export const BoardOverlays = memo(function BoardOverlays({
  theme,
  chunks,
}: {
  theme: PluginTheme;
  chunks?: Partial<BoardLazyChunks>;
}) {
  const DesignCanvasOverlayHost = chunks?.DesignCanvasOverlayHost;
  const DesignCardMenu = chunks?.DesignCardMenu;
  const NewDesignDialog = chunks?.NewDesignDialog;
  const ExportPanel = chunks?.ExportPanel;
  const ArchivePanel = chunks?.ArchivePanel;
  const TaxonomyManager = chunks?.TaxonomyManager;
  const OnboardingGuide = chunks?.OnboardingGuide;
  const LaunchDialog = chunks?.LaunchDialog;
  const NoteDetail = chunks?.NoteDetail;
  const DetailMarkButtons = chunks?.DetailMarkButtons;
  const EditorForm = chunks?.EditorForm;
  const WorkspaceBinder = chunks?.WorkspaceBinder;
  const ReparentPicker = chunks?.ReparentPicker;
  const QuickManager = chunks?.QuickManager;
  const GlobalEntitySearchModal = chunks?.GlobalEntitySearchModal;
  const CrossTreeGraphModal = chunks?.CrossTreeGraphModal;
  const EntityBacklinksPanel = chunks?.EntityBacklinksPanel;
  const PortfolioViewsModal = chunks?.PortfolioViewsModal;
  const data = useBoardData();
  const overlayStatus = useBoardOverlayStatus();
  const boardActions = useBoardActions();
  const overlay = useBoardOverlay();

  const {
    hostId, host, layout, navigation, hasServices, view, isSpacesView,
    allItems, activeItems, activeWorkItems, trashCount, pools, repos, stats, filters, workCounts, promptCount, allPrompts,
    designCountForFilter, activeDesignCountsByPool, activeSpacesCount, designPoolName, createHere,
    projectOf, poolLabel, reposFor, defaultRepoFor, filing, launches, designs, rawDesigns, designLibrary,
    quickList, quickNote, quickFor,
  } = data;

  const {
    compact, savingEditor, operationError, pendingKey, busyKeys, purging,
    quickBusy, quickError, hasSelection,
  } = overlayStatus;

  const {
    actions, switchView, openPromptsScreen, openDesign, openDesignArtboard, openDesignReport, openDesignEntry,
    openAuthorityDesign, promoteToDesign, applyTaxonomy, setOperationError, setSelectedIds, setQuickError,
    changeQuick, save, copy, restoreVersion, repairHistory, confirmPurge, actionPurge, actionEmptyTrash,
    moveSelected, submitConfirmDone, moveInboxToTodo, startInboxItem, attachInboxToParent, unbindWorkspaceFrom,
    startNote, promoteItem, stablePromote, stableDemote, stableReparent, instantStartSpace, openAgent,
    notifyDesignArchived,
  } = boardActions;

  const {
    primary, sub, primaryBlocked, poolManagerOpen, sheetItem, editor, editorParentLabel, editorRepos,
    editorChangedElsewhere, latestEditorItem, detailSpace, detailOnOpenSpace,
    openDetail, openCreate, createSubtask, openEditor, updateDraft, replaceEditor, closePrimary, cancelEditor,
    dismissPrimary, openDesignFocus, closeDesignFocus, openDesignCreate, closeDesignCreate, openPoolManager, closePoolManager,
    openArchive, openExport, openQuickPrompts, openLaunch, openOnboarding, openEntitySearch, openEntityGraph, openPortfolioViews, openDetailMenu, openConfirmPurge,
    openMove, openReparent, openBindWorkspace, closeSub, setExternalOverlay,
  } = overlay;

  const { colors } = theme;
  const queryClient = usePluginQueryClient();
  const readDetailWorkflows = useRpc(workflowsReadRpc);
  const cancelQueuedCall = useRpc(cancelQueuedRpc);
  const loadEntityTaskContext = useRpc(readTaskContextRpc);

  const [detailProfileId, setDetailProfileId] = useState<string | null>(null);
  const [cancellingDetail, setCancellingDetail] = useState(false);
  const [detailNestedOpen, setDetailNestedOpen] = useState(false);
  const [editorNestedOpen, setEditorNestedOpen] = useState(false);

  useEffect(() => { setDetailProfileId(null); }, [sheetItem?.id]);

  const handleOnboardingVisible = useCallback((visible: boolean) => {
    setExternalOverlay("onboarding", visible);
  }, [setExternalOverlay]);

  const isDetailPrimary = primary?.kind === "detail";
  const isEditorPrimary = primary?.kind === "editor";
  useEffect(() => { if (!isDetailPrimary) setDetailNestedOpen(false); }, [isDetailPrimary]);
  useEffect(() => { if (!isEditorPrimary) setEditorNestedOpen(false); }, [isEditorPrimary]);
  const designFocus = activeDesignFocus(overlay.state);
  const designCreateOverlay = primary?.kind === "designCreate" ? primary : null;
  const archiveOverlay = primary?.kind === "archive" ? primary : null;
  const exportOverlay = primary?.kind === "export" ? primary : null;
  const quickOpen = primary?.kind === "quickPrompts";
  const launchOverlay = primary?.kind === "launch" ? primary : null;
  const onboardingOpen = primary?.kind === "onboarding";
  const entitySearchOpen = primary?.kind === "entitySearch";
  const entityGraphOverlay = primary?.kind === "entityGraph" ? primary : null;
  const portfolioViewsOverlay = primary?.kind === "portfolioViews" ? primary : null;

  const openEntityNode = useCallback((node: EntityNode) => {
    if (node.kind === "task") {
      const matched = allItems.find(entry => entry.id === node.id && entry.deletedAt === null)
        ?? allItems.find(entry => entry.id === node.id);
      if (matched) { openDetail(matched); return; }
      void loadEntityTaskContext({ itemId: node.id, projectId: node.meta.taskProjectId ?? INBOX_PROJECT_ID })
        .then(res => {
          if (res?.task) openDetail(res.task);
          else setOperationError(t("board.operationFailed"));
        })
        .catch(err => {
          setOperationError(err instanceof Error ? err.message : t("board.operationFailed"));
        });
      return;
    }
    if (node.kind === "design") {
      const ref = parseDesignRef(node.id);
      const key = node.meta.designKey ?? ref?.key ?? null;
      const slug = node.meta.designSlug ?? ref?.slug ?? null;
      const matched = rawDesigns.find(d => d.key === key && d.slug === slug);
      if (matched) { openDesignEntry(matched); return; }
      if (key && slug) openDesignFocus({ designKey: key, slug, artboardId: null, reportId: null }, false);
      return;
    }
    if (node.kind === "decision") {
      const parsedDec = parseDecisionEntityId(node.id);
      const key = node.meta.designKey ?? parsedDec?.key ?? null;
      const slug = node.meta.designSlug ?? parsedDec?.slug ?? null;
      if (key && slug) {
        const matched = rawDesigns.find(d => d.key === key && d.slug === slug);
        if (matched) { openDesignEntry(matched, null, null); return; }
        openDesignFocus({ designKey: key, slug, artboardId: null, reportId: null }, false);
      }
      return;
    }
    if (node.kind === "space") {
      const wsId = node.meta.workspaceId ?? node.id;
      if (wsId) {
        boardActions.openWorkspace(wsId);
      } else {
        switchView("spaces");
      }
      return;
    }
    if (node.kind === "prompt") {
      openPromptsScreen(node.title);
    }
  }, [allItems, boardActions, loadEntityTaskContext, openDesignEntry, openDesignFocus, openDetail, openPromptsScreen, rawDesigns, setOperationError, switchView]);

  const boardMenuOpen = sub?.kind === "actionMenu" && sub.menu === "board";
  const viewMenuOpen = sub?.kind === "actionMenu" && sub.menu === "view";
  const detailMenuOpen = sub?.kind === "actionMenu" && sub.menu === "detail";
  const cardMenu = sub?.kind === "cardMenu" ? sub.item : null;
  const designCardMenu = sub?.kind === "designCardMenu" ? sub : null;
  const confirmDone = sub?.kind === "confirm" ? sub.confirm : null;
  const purgeItem = sub?.kind === "purge" ? sub.item : null;
  const moving = sub?.kind === "popover" && sub.target === "move" ? sub.items : null;
  const reparentTarget = sub?.kind === "popover" && sub.target === "reparent" ? sub.item : null;
  const bindItem = sub?.kind === "popover" && sub.target === "bindWorkspace" ? sub.item : null;

  const detailWorkflows = useQuery({
    queryKey: queryKeys.workflows(hostId, currentLanguage()),
    queryFn: () => readDetailWorkflows({}),
    enabled: compact && isDetailPrimary && sheetItem?.kind === "task" && sheetItem.deletedAt === null,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const detailStartDesign = detailWorkflows.data ? defaultWorkflowStartsDesign(detailWorkflows.data.config) : false;
  const detailWorkflowId = detailWorkflows.data?.config.workflows.default;
  const detailBlocked = Boolean(detailWorkflowId && detailWorkflows.data && issuesForWorkflow(detailWorkflows.data.issues, detailWorkflowId).some(issue => issueLevel(issue) === "error"));

  const sheetTitle = isEditorPrimary && editor
    ? (editor.original
      ? t("board.edit", { kind: kindNoun(editor.fields.kind) })
      : editorParentLabel
        ? t("editor.newSubtaskIn", { name: editorParentLabel })
        : createHere ? t("editor.newIn", { name: createHere }) : t("board.create", { kind: kindNoun(editor.fields.kind) }))
    : sheetItem ? (sheetItem.deletedAt ? t("board.trashDetail", { kind: KIND_LABELS[sheetItem.kind] }) : t("board.detail", { kind: KIND_LABELS[sheetItem.kind] })) : "";

  const isSheetItemBusy = Boolean(sheetItem && (pendingKey === itemKey(sheetItem) || busyKeys.has(sheetItem.id) || quickBusy));
  const detailSpacePages = useMemo<readonly SpacePage[]>(() => {
    if (!sheetItem || !launches) return [];
    const records = launches.records(sheetItem.id) ?? [];
    const dirReady = launches.directory?.ready?.() ?? false;
    return records.map(record => {
      const live = record.agentId ? launches.directory?.get?.(record.agentId) : undefined;
      const liveStatus = live?.status ?? (record.agentId && dirReady ? "closed" : null);
      return {
        ...record,
        liveStatus,
        queued: record.stage === "queued",
      };
    });
  }, [sheetItem, launches]);
  const compactLaunch = sheetItem ? detailLaunchInfo(launches, sheetItem.id) : null;
  const compactActions = sheetItem && compact && isDetailPrimary ? resolveDetailActions({
    item: sheetItem,
    phase: compactLaunch?.phase === "ended" ? null : compactLaunch?.phase ?? null,
    launchId: compactLaunch?.launchId ?? null,
    pages: detailSpacePages,
    design: designs[sheetItem.id] ?? null,
    startDesign: detailStartDesign,
    blocked: detailBlocked,
    busy: isSheetItemBusy,
    cancelling: cancellingDetail,
    hasSession: Boolean(compactLaunch?.agentId && openAgent),
    hasChooseAgent: !sheetItem.deletedAt,
    hasDesignAction: Boolean(openDesign),
  }) : null;

  const cancelCompactQueued = async (launchId: string) => {
    if (cancellingDetail) return;
    setCancellingDetail(true);
    try {
      await cancelQueuedCall({ launchId });
      await invalidateProjectNotesQueries(queryClient, hostId, {
        ...(sheetItem ? { itemId: sheetItem.id } : {}),
        includeDashboard: false,
        includeLaunches: true,
      });
    } catch (error) {
      setOperationError(error instanceof Error ? error.message : t("board.operationFailed"));
    } finally {
      setCancellingDetail(false);
    }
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

  const compactFooterActions = compactActions?.actions ?? [];
  const compactPrimary = compactFooterActions.filter(action =>
    action.id !== "edit" && action.id !== "copy" && action.id !== "choose" && action.id !== "delete"
    && !(action.id === "queued" && compactFooterActions.some(entry => entry.id === "cancelQueued")))[0] ?? compactFooterActions[0];
  const compactSession = compactPrimary?.id === "session" ? undefined : compactFooterActions.find(action => action.id === "session");

  const openNewDesignForTask = (target: BoardItem) => {
    openDesignCreate({
      initialBrief: [target.title, target.body].filter(Boolean).join("\n\n"),
      defaultNoteId: target.id,
      defaultPoolId: effectiveItemPoolId(target) ?? filters.poolId,
    }, true);
  };

  const openDesignExport = (design: DesignLibraryEntryView) => {
    openExport({
      key: design.key,
      slug: design.slug,
      title: sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("designs.cardUntitled")),
    });
  };

  const viewActions: MenuAction[] = [
    { key: "view-tree", label: t("board.viewTree"), icon: "ListTree", onPress: () => switchView("tree") },
    { key: "view-board", label: `${t("board.viewBoard")} (${workCounts.tasks})`, icon: "Columns3", onPress: () => switchView("board") },
    { key: "view-inbox", label: `${t("board.viewInbox")} (${workCounts.inbox})`, icon: "Inbox", onPress: () => switchView("inbox") },
    { key: "view-design", label: `${t("designLibrary.title")} (${designCountForFilter})`, icon: "LayoutGrid", onPress: () => switchView("designs") },
    { key: "view-spaces", label: activeSpacesCount > 0 ? `${t("board.viewSpaces")} (${activeSpacesCount})` : t("board.viewSpaces"), icon: "Layers", onPress: () => switchView("spaces") },
    { key: "open-prompts", section: t("board.sectionTools"), label: `${t("boot.promptsTitle")} (${promptCount})`, icon: KIND_ICONS.prompt, onPress: openPromptsScreen },
  ];

  const archiveMenus: MenuAction[] = compact ? [
    { key: "archive", section: t("board.sectionArchive"), label: t("board.completed"), icon: "Archive", hint: t("boardShell.kindCount", { count: activeItems.filter(item => isWorkItem(item) && item.status === "done").length }), onPress: () => openArchive("done") },
    { key: "trash", section: t("board.sectionArchive"), label: t("board.trash"), icon: "Trash2", tone: "danger" as const, hint: trashCount ? t("board.recoverableCount", { count: trashCount }) : t("board.empty"), onPress: () => openArchive("trash") },
  ] : [];
  const desktopTrashMenu: MenuAction[] = !compact ? [
    { key: "trash", section: t("board.sectionTools"), label: t("board.trash"), icon: "Trash2", tone: "danger" as const, hint: trashCount ? t("board.recoverableCount", { count: trashCount }) : t("board.empty"), onPress: () => openArchive("trash") },
  ] : [];
  const selectMenus: MenuAction[] = compact && view !== "designs" && !isSpacesView ? [
    { key: "select", section: t("board.sectionTools"), label: hasSelection ? t("library.cancelSelect") : t("library.select"), icon: "CheckSquare", onPress: () => setSelectedIds(current => (current ? null : new Set())) },
  ] : [];
  const menuActions: MenuAction[] = [
    ...(compact ? [
      { key: "entity-search", section: t("board.sectionTools"), label: t("entityGraph.searchTrigger"), icon: "Search", onPress: openEntitySearch },
      { key: "portfolio-views", section: t("board.sectionTools"), label: t("entityGraph.portfolioTrigger"), icon: "LayoutDashboard", onPress: () => openPortfolioViews("portfolio") },
      { key: "entity-graph", section: t("board.sectionTools"), label: t("entityGraph.graphTrigger"), icon: "Network", onPress: () => openEntityGraph(null) },
    ] : []),
    ...archiveMenus,
    ...(compact ? [{ key: "prompts", section: t("board.sectionTools"), label: `${t("boot.promptsTitle")} (${promptCount})`, icon: KIND_ICONS.prompt, onPress: openPromptsScreen }] : []),
    ...(hasServices ? [{ key: "quick-prompts", section: t("board.sectionTools"), label: t("quick.managerTitle"), icon: "Zap", onPress: openQuickPrompts }] : []),
    { key: "manage-pools", section: t("board.sectionTools"), label: t("board.managePools"), icon: "FolderTree", onPress: openPoolManager },
    ...selectMenus,
    { key: "export", section: t("board.sectionTools"), label: t("board.shareManager"), icon: "Share2", onPress: () => openExport(null) },
    ...desktopTrashMenu,
    { key: "onboarding", section: t("board.sectionTools"), label: t("onboarding.reopenAction"), icon: "Compass", onPress: openOnboarding },
  ];

  const renderDetailNode = (item: BoardItem, isCompactDetail: boolean) => {
    const resolvedRepoId = item.repoId === NO_REPO_ID
      ? null
      : item.repoId && item.repoId !== INBOX_PROJECT_ID
        ? item.repoId
        : item.projectId !== INBOX_PROJECT_ID
          ? item.projectId
          : null;
    const resolvedRepoName = resolvedRepoId
      ? (repos.find(repo => repo.id === resolvedRepoId)?.name ?? projectOf(resolvedRepoId).name)
      : null;
    if (!NoteDetail) return null;
    return (
      <NoteDetail
        key={itemKey(item)}
        theme={theme}
        hostId={hostId}
        item={item}
        project={projectOf(item.projectId)}
        repoName={resolvedRepoName}
        actions={actions}
        busy={isSheetItemBusy}
        compact={isCompactDetail}
        primaryFooter={isCompactDetail}
        hideStart={isCompactDetail}
        hideEdit
        onRestoreVersion={revision => restoreVersion(item, revision)}
        onRepairHistory={revision => repairHistory(item, revision)}
        quick={quickFor(item)}
        launches={launches}
        design={designs[item.id] ?? null}
        onOpenDesign={(slug, designKey) => openDesign(item.id, null, slug ?? null, designKey ?? null)}
        onRequestNewDesign={() => openNewDesignForTask(item)}
        onOpenAuthorityDesign={target => openAuthorityDesign(item, target)}
        onOpenDesignArtboard={(artboardId, slug, designKey) => openDesignArtboard(item.id, artboardId, slug ?? null, designKey ?? null)}
        onOpenDesignReport={(reportId, slug, designKey) => openDesignReport(item.id, reportId, slug ?? null, designKey ?? null)}
        {...filing(item)}
        onManage={openPoolManager}
        onPromoteToTask={isInboxItem(item) && !item.deletedAt ? () => void moveInboxToTodo(item) : undefined}
        onPromoteToDesign={isInboxItem(item) && !item.deletedAt ? () => promoteToDesign(item) : undefined}
        onBindWorkspace={() => openBindWorkspace(item)}
        onUnbindWorkspace={launchId => void unbindWorkspaceFrom(launchId)}
        onStart={profileId => { setOperationError(null); void startNote(item, undefined, profileId); }}
        onProfileChange={setDetailProfileId}
        onOpenSession={openAgent}
        spaceInfo={detailSpace}
        spacePages={detailSpacePages}
        onOpenSpace={detailOnOpenSpace}
        allItems={allItems}
        onOpenItem={openDetail}
        onCreateSubtask={createSubtask}
        onReparent={stableReparent}
        onPromote={stablePromote}
        onDemote={stableDemote}
        onNestedOverlayChange={setDetailNestedOpen}
        EntityBacklinksPanel={EntityBacklinksPanel}
        onOpenEntityNode={openEntityNode}
        onOpenEntityGraph={uid => openEntityGraph(uid)}
      />
    );
  };

  return (
    <>
      {editor && EditorForm ? (
        <OverlayModalShell
          theme={theme}
          title={sheetTitle}
          icon={KIND_ICONS[editor.fields.kind]}
          open={isEditorPrimary}
          onClose={dismissPrimary}
          size="md"
          compact={compact}
          disabled={savingEditor || primaryBlocked || editorNestedOpen}
          scroll={false}
        >
          <EditorForm
            theme={theme}
            hostId={hostId}
            editor={editor}
            poolName={editor.original ? poolLabel(editor.original) : undefined}
            parentLabel={editorParentLabel}
            allItems={allItems}
            busy={savingEditor}
            compact={compact}
            error={operationError}
            changedElsewhere={editorChangedElsewhere}
            pools={pools}
            repos={editorRepos}
            onFiling={poolId => updateDraft({ poolId, ...(poolId ? { repoId: defaultRepoFor(poolId) } : {}) })}
            onManage={openPoolManager}
            defaultRepo={defaultRepoFor}
            onCancel={cancelEditor}
            onSave={fields => void save(false, fields)}
            onStart={(fields, workflowId, profileId) => void save(true, fields, false, workflowId, profileId)}
            onCopyDraft={fields => void copy(`${fields.title}\n\n${fields.body}`.trim())}
            onLoadLatest={() => { if (latestEditorItem) replaceEditor(editorFor(latestEditorItem)); }}
            onNestedOverlayChange={setEditorNestedOpen}
          />
        </OverlayModalShell>
      ) : null}

      <OverlayModalShell
        theme={theme}
        title={sheetItem?.title.trim() || sheetTitle}
        icon={sheetItem ? KIND_ICONS[sheetItem.kind] : KIND_ICONS.task}
        open={isDetailPrimary && sheetItem !== null}
        onClose={dismissPrimary}
        size="md"
        compact={compact}
        scroll={!compact}
        testID={compact ? "compact-detail" : "task-detail-modal"}
        disabled={primaryBlocked || detailNestedOpen}
        onMore={sheetItem ? openDetailMenu : undefined}
        moreLabel={t("detail.more")}
        headerActions={sheetItem ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xxs }}>
            {!compact && !sheetItem.deletedAt && DetailMarkButtons ? (
              <DetailMarkButtons theme={theme} item={sheetItem} busy={isSheetItemBusy} size="sm" compact={compact}
                onUpdate={patch => actions.update(sheetItem, patch)} />
            ) : null}
            <IconButton theme={theme} icon="Pencil" size="sm" compact={compact} label={t("detail.edit")}
              disabled={isSheetItemBusy} onPress={() => actions.edit(sheetItem)} />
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
                    <Button theme={theme} label={t("library.archiveDone")} icon="Check" compact={compact} grow={hasThreeFooterActions} disabled={isSheetItemBusy} onPress={() => actions.status(sheetItem, "done")} />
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

      <ActionMenu theme={theme} title={t("board.more")} open={boardMenuOpen} onClose={closeSub} actions={menuActions} />
      <ActionMenu theme={theme} title={t("board.sectionViewType")} open={viewMenuOpen} onClose={closeSub} actions={viewActions} />

      {designFocus !== null && DesignCanvasOverlayHost ? (
        <DesignCanvasOverlayHost theme={theme} hostId={hostId} focus={designFocus} designs={rawDesigns} pending={designLibrary.isPending} compact={compact} layer={sub?.kind === "design" ? "PRESENT" : "MODAL"} openAgent={openAgent} onClose={closeDesignFocus} />
      ) : null}
      {designCardMenu !== null && DesignCardMenu ? (
        <DesignCardMenu theme={theme} hostId={hostId} design={designCardMenu.design} initialStep={designCardMenu.step} pools={pools} tasks={activeWorkItems} poolNameOf={designPoolName}
          onClose={closeSub} onOpenCanvas={openDesignEntry} onExport={openDesignExport} onArchived={notifyDesignArchived} />
      ) : null}
      {designCreateOverlay !== null && NewDesignDialog ? (() => {
        const prefillTask = designCreateOverlay.prefill?.defaultNoteId
          ? allItems.find(item => item.id === designCreateOverlay.prefill?.defaultNoteId) ?? null
          : null;
        return (
          <NewDesignDialog
            theme={theme}
            hostId={hostId}
            open={true}
            compact={compact}
            initialMode="manual"
            defaultPoolId={designCreateOverlay.prefill?.defaultPoolId !== undefined ? designCreateOverlay.prefill.defaultPoolId : filters.poolId}
            defaultNoteId={designCreateOverlay.prefill?.defaultNoteId ?? null}
            initialTitle={prefillTask?.title}
            initialBrief={designCreateOverlay.prefill?.initialBrief}
            pools={pools}
            tasks={activeWorkItems}
            openAgent={openAgent}
            onCreatedDesign={created => {
              const matchedPool = created.poolId ? pools.find(p => p.id === created.poolId) ?? null : null;
              const matchedTask = created.taskIds[0] ? activeWorkItems.find(item => item.id === created.taskIds[0]) ?? null : null;
              const ext = created as typeof created & {
                initialArtboardId?: string;
                initialArtboardTitle?: string;
                artboards?: Array<{ id: string; title: string; file?: string; width?: number; height?: number }>;
              };
              const firstBoard = ext.artboards?.[0];
              const initialArtboardId = ext.initialArtboardId ?? firstBoard?.id ?? "board-1";
              const initialBoardTitle = firstBoard?.title ?? ext.initialArtboardTitle ?? created.title;
              openDesignEntry({
                key: created.key,
                slug: created.slug,
                title: created.title,
                commit: "",
                createdAt: new Date().toISOString(),
                live: true,
                archived: false,
                artboards: ext.artboards?.length ? ext.artboards.map(a => a.title) : [initialBoardTitle],
                artboardRefs: ext.artboards?.length
                  ? ext.artboards.map(a => ({ id: a.id, title: a.title, file: a.file ?? `${a.id}.html`, ...(a.width ? { width: a.width } : {}), ...(a.height ? { height: a.height } : {}) }))
                  : [{ id: initialArtboardId, title: initialBoardTitle, file: `${initialArtboardId}.html` }],
                artboardCount: ext.artboards?.length || 1,
                poolId: created.poolId,
                ...(matchedPool ? { poolName: matchedPool.name } : {}),
                ...(created.taskIds[0] ? { noteId: created.taskIds[0] } : {}),
                ...(matchedTask ? { noteTitle: matchedTask.title } : {}),
                ...(created.taskIds.length ? { taskIds: created.taskIds } : {}),
                lifecycleState: "drafting",
                versionCount: 1,
                branchCount: 1,
                currentVersionId: created.versionId,
              }, null, initialArtboardId);
            }}
            onClose={closeDesignCreate}
          />
        );
      })() : null}
      {exportOverlay !== null && ExportPanel ? (
        <ExportPanel theme={theme} hostId={hostId} compact={compact} open={true} singleDesign={exportOverlay.preset} onClose={() => closePrimary(false)} />
      ) : null}
      {archiveOverlay !== null && ArchivePanel ? (
        <ArchivePanel theme={theme} hostId={hostId} compact={compact} open={true} onClose={() => closePrimary(false)} initialTab={archiveOverlay.tab}
          items={allItems} pools={pools} poolLabel={poolLabel} actions={actions} busyKey={pendingKey} launches={launches}
          onOpenDesign={itemId => openDesignFocus({ noteId: itemId, slug: null, artboardId: null, reportId: null }, false)}
          onPurge={item => void actionPurge(item)} onOpenItem={item => openDetail(item)} onEmptyTrash={() => void actionEmptyTrash()} />
      ) : null}
      {poolManagerOpen && TaxonomyManager ? (
        <TaxonomyManager theme={theme} compact={compact} open={true} layer={sub?.kind === "popover" && sub.target === "poolManager" ? "PRESENT" : "MODAL"} onClose={closePoolManager} pools={pools} repos={repos} stats={stats} items={activeItems} designCounts={activeDesignCountsByPool} apply={applyTaxonomy}
          error={operationError} onDismiss={() => setOperationError(null)} />
      ) : null}
      {OnboardingGuide && (onboardingOpen || !readOnboarded()) ? (
        <OnboardingGuide
          theme={theme}
          hostId={hostId}
          compact={compact}
          manualOpen={onboardingOpen}
          onManualClose={() => closePrimary(false)}
          onVisibleChange={handleOnboardingVisible}
          onManage={openPoolManager}
          onNewTask={() => openCreate("todo")}
          onStartSpace={() => void instantStartSpace()}
          repos={repos}
        />
      ) : null}
      {hasServices && quickOpen && QuickManager ? (
        <QuickManager
          theme={theme}
          hostId={hostId}
          compact={compact}
          open={true}
          onClose={() => { setQuickError(null); closePrimary(false); }}
          entries={quickList}
          prompts={allPrompts.length ? allPrompts : undefined}
          find={quickNote}
          busy={quickBusy}
          error={quickError}
          onMove={(entry, delta) => void changeQuick(quickChanges.move(quickRef(entry), delta))}
          onRemove={entry => void changeQuick(quickChanges.remove([quickRef(entry)]), t("board.quickRemoved"))}
          onEditPrompt={() => { setQuickError(null); closePrimary(false); openPromptsScreen(); }}
          onEdit={(_, item) => { setQuickError(null); openEditor(editorFor(item), null); }}
        />
      ) : null}
      {launchOverlay !== null && LaunchDialog ? (
        <LaunchDialog
          key={`${hostId}:${itemKey(launchOverlay.item)}`}
          theme={theme}
          host={host}
          layout={{ ...layout, compact }}
          navigation={navigation}
          repoIds={reposFor(effectiveItemPoolId(launchOverlay.item)).map(repo => repo.id)}
          defaultRepoId={launchOverlay.item.repoId ?? defaultRepoFor(effectiveItemPoolId(launchOverlay.item))}
          item={allItems.find(item => itemKey(item) === itemKey(launchOverlay.item)) ?? launchOverlay.item}
          open={true}
          onOpenChange={open => { if (!open) closePrimary(false); }}
        />
      ) : null}
      {entitySearchOpen && GlobalEntitySearchModal ? (
        <GlobalEntitySearchModal
          theme={theme}
          hostId={hostId}
          open={true}
          compact={compact}
          poolId={filters.poolId}
          onClose={() => closePrimary(false)}
          onSelectNode={openEntityNode}
          onInspectGraph={node => openEntityGraph(node.uid)}
        />
      ) : null}
      {entityGraphOverlay !== null && CrossTreeGraphModal ? (
        <CrossTreeGraphModal
          theme={theme}
          hostId={hostId}
          open={true}
          compact={compact}
          initialFocusUid={entityGraphOverlay.focusUid}
          poolId={filters.poolId}
          onClose={() => closePrimary(false)}
          onOpenNode={openEntityNode}
        />
      ) : null}
      {portfolioViewsOverlay !== null && PortfolioViewsModal ? (
        <PortfolioViewsModal
          theme={theme}
          hostId={hostId}
          open={true}
          compact={compact}
          initialTab={portfolioViewsOverlay.initialTab}
          onClose={() => closePrimary(false)}
          onSelectNode={openEntityNode}
          onInspectGraph={uid => openEntityGraph(uid)}
        />
      ) : null}

      <ActionMenu theme={theme} title={t("detail.more")} open={detailMenuOpen && sheetItem !== null} onClose={closeSub} actions={sheetItem ? [
        { key: "copy", label: t("detail.copyContent"), icon: "Copy", onPress: () => actions.copy(sheetItem) },
        ...(sheetItem.deletedAt !== null ? [
          { key: "restore", label: t("detail.restore"), icon: "RotateCcw", onPress: () => actions.restore(sheetItem) },
          { key: "purge", label: t("detail.purge"), icon: "Trash2", tone: "danger" as const, divider: true, onPress: () => openConfirmPurge(sheetItem) },
        ] : [
          ...(compact ? [
            { key: "pin", label: sheetItem.pinned ? t("detail.unpin") : t("detail.pin"), icon: "Pin", onPress: () => actions.update(sheetItem, { pinned: !sheetItem.pinned }) },
            { key: "priority", label: sheetItem.priority === "high" ? t("detail.unmarkPriority") : t("detail.markPriority"), icon: "Flag", onPress: () => actions.update(sheetItem, { priority: sheetItem.priority === "high" ? "normal" : "high" }) },
          ] : []),
          ...(isWorkItem(sheetItem) ? [
            { key: "subtask", label: t("treeView.addSubtask"), icon: "Plus", onPress: () => createSubtask(sheetItem) },
            { key: "reparent", label: t("reparent.action"), icon: "GitBranch", onPress: () => openReparent(sheetItem) },
          ] : []),
          ...(sheetItem.kind === "task" ? [
            { key: "new-design", label: t("detail.newDesign"), icon: "Palette", onPress: () => openNewDesignForTask(sheetItem) },
          ] : []),
          ...(sheetItem.parentId ? [{ key: "promote", label: t("treeView.promote"), icon: "ArrowLeftToLine", onPress: () => void promoteItem(sheetItem) }] : []),
          ...(pools.length > 0 || effectiveItemPoolId(sheetItem) !== null ? [{ key: "move", label: t("detail.move"), icon: "FolderInput", onPress: () => openMove([sheetItem]) }] : []),
          { key: "delete", label: t("detail.moveToTrash"), icon: "Trash2", tone: "danger" as const, divider: true, onPress: () => actions.remove(sheetItem) },
        ]),
      ] : []} />

      <AdaptiveModal
        theme={theme}
        title={t("board.confirmDoneTitle")}
        open={confirmDone !== null}
        onOpenChange={open => { if (!open) closeSub(); }}
        layer="CONFIRM"
        contentContainerStyle={{ padding: space.xl, gap: space.lg }}
      >
        <Banner theme={theme} tone="warning" message={
          !confirmDone ? ""
            : confirmDone.kind === "bulk" ? t("board.confirmDoneBulkWarning", { count: confirmDone.items.length })
              : t("board.confirmDoneWarning", { title: confirmDone.kind === "single" ? confirmDone.item.title : confirmDone.fields.title })
        } />
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button theme={theme} label={t("board.cancel")} grow onPress={closeSub} testID="confirm-done-cancel" />
          <Button theme={theme} label={t("board.confirmDoneAction")} icon="Check" tone="warning" variant="secondary" grow onPress={() => void submitConfirmDone()} testID="confirm-done-submit" />
        </View>
      </AdaptiveModal>

      <AdaptiveModal
        theme={theme}
        title={t("board.purgeNote")}
        open={purgeItem !== null}
        onOpenChange={open => { if (!open && !purging) closeSub(); }}
        layer="CONFIRM"
        dismissible={!purging}
        contentContainerStyle={{ padding: space.xl, gap: space.lg }}
      >
        <Banner theme={theme} tone="danger" message={purgeItem ? t("board.purgeWarning", { title: purgeItem.title }) : ""} />
        <View style={{ flexDirection: "row", gap: space.md }}>
          <Button theme={theme} label={t("board.cancel")} disabled={purging} grow onPress={closeSub} />
          <Button theme={theme} label={t("board.confirmPurge")} icon="Trash2" tone="danger" variant="secondary" busy={purging} grow onPress={() => void confirmPurge()} />
        </View>
      </AdaptiveModal>

      {bindItem !== null && WorkspaceBinder ? (
        <WorkspaceBinder theme={theme} hostId={hostId} compact={compact} item={bindItem} open={true} onOpenChange={open => { if (!open) closeSub(); }} />
      ) : null}
      {moving !== null && (pools.length > 0 || moving.some(item => effectiveItemPoolId(item) !== null)) ? (
        <MoveDialog theme={theme} open={true} count={moving.length} pools={pools} onClose={closeSub} onMove={poolId => void moveSelected(poolId)} />
      ) : null}

      {reparentTarget !== null && ReparentPicker ? (
        <ReparentPicker
          itemId={reparentTarget.id}
          currentParentId={reparentTarget.parentId ?? null}
          items={allItems}
          pools={pools}
          theme={theme}
          open={true}
          busy={pendingKey === itemKey(reparentTarget) || busyKeys.has(reparentTarget.id)}
          onClose={closeSub}
          onSelectParent={nextParentId => {
            const target = reparentTarget;
            closeSub();
            if (isInboxItem(target) && nextParentId !== null) void attachInboxToParent(target, nextParentId);
            else stableReparent(target, nextParentId);
          }}
        />
      ) : null}

      <ActionMenu theme={theme} title={cardMenu?.title ?? ""} open={cardMenu !== null} onClose={closeSub} actions={cardMenu ? [
        { key: "open", label: t("library.openTask"), icon: "Maximize2", onPress: () => actions.open(cardMenu) },
        { key: "edit", section: t("board.sectionContent"), label: t("detail.edit"), icon: "Pencil", onPress: () => openEditor(editorFor(cardMenu), null) },
        ...(isWorkItem(cardMenu) && cardMenu.deletedAt === null ? [
          { key: "add-subtask", section: t("board.sectionContent"), label: t("treeView.addSubtask"), icon: "Plus", onPress: () => createSubtask(cardMenu) },
          { key: "reparent", section: t("board.sectionContent"), label: t("reparent.action"), icon: "GitBranch", onPress: () => openReparent(cardMenu) },
          ...(cardMenu.parentId ? [{ key: "promote-level", section: t("board.sectionContent"), label: t("treeView.promote"), icon: "ArrowLeftToLine", onPress: () => void promoteItem(cardMenu) }] : []),
        ] : []),
        ...(isInboxItem(cardMenu) && cardMenu.deletedAt === null ? [
          { key: "inbox-todo", section: t("board.sectionContent"), label: t("inboxView.moveToTodo"), icon: "CheckSquare", onPress: () => void moveInboxToTodo(cardMenu) },
          { key: "inbox-start", section: t("board.sectionContent"), label: t("inboxView.startNow"), icon: "Play", onPress: () => void startInboxItem(cardMenu) },
          { key: "promote-design", section: t("board.sectionContent"), label: t("inboxView.toDesign"), icon: "Palette", onPress: () => promoteToDesign(cardMenu) },
        ] : []),
        ...(pools.length > 0 || effectiveItemPoolId(cardMenu) !== null ? [{ key: "move", section: t("board.sectionManage"), label: t("detail.move"), icon: "FolderInput", onPress: () => openMove([cardMenu]) }] : []),
        { key: "pin", section: t("board.sectionManage"), label: cardMenu.pinned ? t("detail.unpin") : t("detail.pin"), icon: "Pin", onPress: () => actions.update(cardMenu, { pinned: !cardMenu.pinned }) },
        { key: "priority", section: t("board.sectionManage"), label: cardMenu.priority === "high" ? t("detail.unmarkPriority") : t("detail.markPriority"), icon: "Flag", onPress: () => actions.update(cardMenu, { priority: cardMenu.priority === "high" ? "normal" : "high" }) },
        ...(cardMenu.deletedAt === null ? [{ key: "launch", section: t("board.sectionManage"), label: t("launchUi.chooseAgent"), icon: "Bot", onPress: () => openLaunch(cardMenu) }] : []),
        {
          key: "delete",
          section: t("board.sectionManage"),
          label: cardMenu.deletedAt === null ? t("detail.delete") : t("detail.restore"),
          icon: cardMenu.deletedAt === null ? "Trash2" : "RotateCcw",
          tone: cardMenu.deletedAt === null ? "danger" : undefined,
          onPress: () => { if (cardMenu.deletedAt === null) actions.remove(cardMenu); else actions.restore(cardMenu); },
        },
      ] : []} />
    </>
  );
});
