import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { View } from "react-native";
import type { BoardItem, NoteKind } from "../shared/board";
import { effectiveItemPoolId } from "../shared/display-labels";
import { currentLanguage } from "../shared/i18n";
import { cancelQueuedRpc } from "../shared/launch";
import { quickRef } from "../shared/quick";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { t } from "../shared/text";
import { issuesForWorkflow, workflowsReadRpc } from "../shared/workflows";
import { ArchivePanel } from "./archive";
import type { BoardController } from "./board-controller";
import { MoveDialog } from "./board-inbox-view";
import { isInboxItem, isWorkItem } from "./board-selectors";
import { DesignCanvasOverlayHost, DesignCardMenu, NewDesignDialog } from "./design-gallery-dialogs";
import { OverlayModalShell } from "./design-modal-shell";
import { DetailMarkButtons, NoteDetail, detailLaunchInfo, resolveDetailActions, type DetailActionId } from "./detail";
import { EditorForm, editorFor } from "./editor";
import { ExportPanel } from "./export";
import { ActionMenu, Banner, Button, IconButton, hairline, space, type MenuAction } from "./kit";
import { LaunchDialog } from "./launch";
import { WorkspaceBinder } from "./launch-ui";
import { OnboardingGuide } from "./onboarding";
import type { ResolvedDesignAuthorityRef } from "./primitives/host-bridge";
import { ReparentPicker } from "./primitives/reparent-picker";
import { invalidateProjectNotesQueries, queryKeys } from "./queries/keys";
import { QuickManager, quickChanges } from "./quick-ui";
import { TaxonomyManager } from "./taxonomy";
import { KIND_ICONS, KIND_LABELS, itemKey } from "./ui";
import { defaultWorkflowStartsDesign, issueLevel } from "./workflow-form";

const kindNoun = (kind: NoteKind) => kind === "task" ? t("board.taskNoun") : kind === "prompt" ? t("board.promptNoun") : t("board.ideaNoun");

export interface DesignCreatePrefill {
  initialBrief?: string;
  defaultNoteId?: string | null;
  defaultPoolId?: string | null;
}

export interface BoardOverlaysProps {
  theme: PluginTheme;
  host: PluginSurfaceProps["host"];
  layout: PluginSurfaceProps["layout"];
  navigation: PluginSurfaceProps["navigation"];
  c: BoardController;
  compact: boolean;
  hasServices: boolean;
  createHere: string | null;
  activeTasks: readonly BoardItem[];
  activeDesignCountsByPool: ReadonlyMap<string, number>;
  designCountForFilter: number;
  activeSpacesCount: number;
  designPoolName: (design: DesignLibraryEntryView) => string;
  viewMenuOpen: boolean;
  setViewMenuOpen: Dispatch<SetStateAction<boolean>>;
  exportPreset: { key: string; slug: string; title: string } | null;
  setExportPreset: Dispatch<SetStateAction<{ key: string; slug: string; title: string } | null>>;
  designCardMenu: { design: DesignLibraryEntryView; step: "menu" | "status" } | null;
  setDesignCardMenu: Dispatch<SetStateAction<{ design: DesignLibraryEntryView; step: "menu" | "status" } | null>>;
  designCreateOpen: boolean;
  designCreatePrefill: DesignCreatePrefill | null;
  onCloseDesignCreate: () => void;
  onOpenDesignCreate: (prefill?: DesignCreatePrefill) => void;
  onOpenDesignExport: (design: DesignLibraryEntryView) => void;
  onOpenExportPlain: () => void;
  onboardingOpen: boolean;
  setOnboardingOpen: Dispatch<SetStateAction<boolean>>;
  setOnboardingVisible: Dispatch<SetStateAction<boolean>>;
  onOpenAuthorityDesign: (item: BoardItem, target: ResolvedDesignAuthorityRef) => void;
  promoteToDesign: (item: BoardItem) => void;
  onInternalOverlayChange?: (open: boolean) => void;
}

/**
 * Isolated overlay host for all board menus, modals, detail/editor sheets, and confirmation dialogs.
 * Keeping overlay trees separate avoids re-rendering board lists when transient menus open/close.
 */
export function BoardOverlays({
  theme, host, layout, navigation, c, compact, hasServices, createHere, activeTasks, activeDesignCountsByPool,
  designCountForFilter, activeSpacesCount, designPoolName, viewMenuOpen, setViewMenuOpen, exportPreset,
  setExportPreset, designCardMenu, setDesignCardMenu, designCreateOpen, designCreatePrefill,
  onCloseDesignCreate, onOpenDesignCreate, onOpenDesignExport, onOpenExportPlain, onboardingOpen,
  setOnboardingOpen, setOnboardingVisible, onOpenAuthorityDesign, promoteToDesign, onInternalOverlayChange,
}: BoardOverlaysProps) {
  const {
    hostId, view, isSpacesView, sheet, setSheet, sheetItem, editor, editorParentLabel, editorRepos,
    editorChangedElsewhere, latestEditorItem, mutation, operationError, setOperationError, pendingKey,
    allItems, activeItems, trashedItems, trashCount, pools, repos, stats, filters, workCounts, promptCount, allPrompts,
    projectOf, poolLabel, reposFor, defaultRepoFor, filing, actions, launches, designs, rawDesigns,
    designLibrary, designFocus, detailSpace, detailOnOpenSpace, openAgent, selectedIds, setSelectedIds,
    menuOpen, setMenuOpen, manageOpen, setManageOpen, archiveTab, setArchiveTab, exportOpen, setExportOpen,
    quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, quickNote, quickFor, changeQuick,
    launchItem, launchOpen, closeLaunch, chooseAgent, bindItem, setBindItem, confirmDone, setConfirmDone,
    submitConfirmDone, purgeItem, setPurgeItem, purging, confirmPurge, actionPurge, actionEmptyTrash,
    moving, setMoving, moveSelected, cardMenu, setCardMenu, switchView, openPromptsScreen, openCreate,
    openDetail, openDesign, openDesignArtboard, openDesignReport, openDesignEntry, closeDesignFocus,
    applyTaxonomy, dismissSheet, cancelEditor, updateDraft, save, copy, restoreVersion, repairHistory,
    moveInboxToTodo, startInboxItem, attachInboxToParent, unbindWorkspaceFrom, startNote, createSubtask,
    promoteItem, stablePromote, stableDemote, stableReparent, instantStartSpace,
  } = c;

  const { colors } = theme;
  const queryClient = useQueryClient();
  const readDetailWorkflows = useRpc(workflowsReadRpc);
  const cancelQueuedCall = useRpc(cancelQueuedRpc);

  const [detailMenuOpen, setDetailMenuOpen] = useState(false);
  const [detailProfileId, setDetailProfileId] = useState<string | null>(null);
  const [cancellingDetail, setCancellingDetail] = useState(false);
  const [reparentMenuTarget, setReparentMenuTarget] = useState<BoardItem | null>(null);

  useEffect(() => { setDetailProfileId(null); }, [sheetItem?.id]);
  useEffect(() => {
    onInternalOverlayChange?.(detailMenuOpen || reparentMenuTarget !== null);
  }, [detailMenuOpen, reparentMenuTarget, onInternalOverlayChange]);

  const detailWorkflows = useQuery({
    queryKey: queryKeys.workflows(hostId, currentLanguage()),
    queryFn: () => readDetailWorkflows({}),
    enabled: compact && sheet?.mode === "detail" && sheetItem?.kind === "task" && sheetItem.deletedAt === null,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false,
  });
  const detailStartDesign = detailWorkflows.data ? defaultWorkflowStartsDesign(detailWorkflows.data.config) : false;
  const detailWorkflowId = detailWorkflows.data?.config.workflows.default;
  const detailBlocked = Boolean(detailWorkflowId && detailWorkflows.data && issuesForWorkflow(detailWorkflows.data.issues, detailWorkflowId).some(issue => issueLevel(issue) === "error"));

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
    onOpenDesignCreate({
      initialBrief: [target.title, target.body].filter(Boolean).join("\n\n"),
      defaultNoteId: target.id,
      defaultPoolId: effectiveItemPoolId(target) ?? filters.poolId,
    });
  };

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
    { key: "trash", section: t("board.sectionArchive"), label: t("board.trash"), icon: "Trash2", tone: "red" as const, hint: trashCount ? t("board.recoverableCount", { count: trashCount }) : t("board.empty"), onPress: () => { setMenuOpen(false); setArchiveTab("trash"); } },
  ] : [];
  const desktopTrashMenu: MenuAction[] = !compact ? [
    { key: "trash", section: t("board.sectionTools"), label: t("board.trash"), icon: "Trash2", tone: "red" as const, hint: trashCount ? t("board.recoverableCount", { count: trashCount }) : t("board.empty"), onPress: () => { setMenuOpen(false); setArchiveTab("trash"); } },
  ] : [];
  const selectMenus: MenuAction[] = compact && view !== "designs" && !isSpacesView ? [
    { key: "select", section: t("board.sectionTools"), label: selectedIds ? t("library.cancelSelect") : t("library.select"), icon: "CheckSquare", onPress: () => { setMenuOpen(false); setSelectedIds(current => current ? null : new Set()); } },
  ] : [];
  const menuActions: MenuAction[] = [
    ...archiveMenus,
    ...(compact ? [{ key: "prompts", section: t("board.sectionTools"), label: `${t("boot.promptsTitle")} (${promptCount})`, icon: KIND_ICONS.prompt, onPress: () => { setMenuOpen(false); openPromptsScreen(); } }] : []),
    ...(hasServices ? [{ key: "quick-prompts", section: t("board.sectionTools"), label: t("quick.managerTitle"), icon: "Zap", onPress: () => { setMenuOpen(false); setQuickError(null); setQuickOpen(true); } }] : []),
    { key: "manage-pools", section: t("board.sectionTools"), label: t("board.managePools"), icon: "FolderTree", onPress: () => { setMenuOpen(false); setManageOpen(true); } },
    ...selectMenus,
    { key: "export", section: t("board.sectionTools"), label: t("board.shareManager"), icon: "Share2", onPress: () => { setMenuOpen(false); onOpenExportPlain(); } },
    ...desktopTrashMenu,
    { key: "onboarding", section: t("board.sectionTools"), label: t("onboarding.reopenAction"), icon: "Compass", onPress: () => { setMenuOpen(false); setOnboardingOpen(true); } },
  ];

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
      onRequestNewDesign={() => openNewDesignForTask(item)}
      onOpenAuthorityDesign={target => onOpenAuthorityDesign(item, target)}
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

  return (
    <>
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
              <IconButton theme={theme} icon="Palette" tone="accent" size="sm" compact={compact} label={t("cockpit.openCanvas")}
                onPress={() => openDesign(sheetItem.id, null, designs[sheetItem.id]?.slug ?? null)} />
            ) : null}
            {!compact && !sheetItem.deletedAt ? (
              <DetailMarkButtons theme={theme} item={sheetItem} busy={pendingKey === itemKey(sheetItem) || quickBusy} size="sm" compact={compact}
                onUpdate={patch => actions.update(sheetItem, patch)} />
            ) : null}
            <IconButton theme={theme} icon="Pencil" size="sm" compact={compact} label={t("detail.edit")}
              disabled={pendingKey === itemKey(sheetItem) || quickBusy} onPress={() => actions.edit(sheetItem)} />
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
      {designFocus !== null ? (
        <DesignCanvasOverlayHost theme={theme} hostId={hostId} focus={designFocus} designs={rawDesigns} pending={designLibrary.isPending} compact={compact} openAgent={openAgent} onClose={closeDesignFocus} />
      ) : null}
      {designCardMenu !== null ? (
        <DesignCardMenu theme={theme} hostId={hostId} design={designCardMenu.design} initialStep={designCardMenu.step} pools={pools} tasks={activeTasks} poolNameOf={designPoolName}
          onClose={() => setDesignCardMenu(null)} onOpenCanvas={openDesignEntry} onExport={onOpenDesignExport} />
      ) : null}
      {designCreateOpen ? (
        <NewDesignDialog
          theme={theme}
          hostId={hostId}
          open={true}
          compact={compact}
          defaultPoolId={designCreatePrefill?.defaultPoolId !== undefined ? designCreatePrefill.defaultPoolId : filters.poolId}
          initialBrief={designCreatePrefill?.initialBrief}
          {...(designCreatePrefill?.defaultNoteId ? ({ defaultNoteId: designCreatePrefill.defaultNoteId } as Record<string, unknown>) : {})}
          pools={pools}
          tasks={activeTasks}
          openAgent={openAgent}
          onClose={onCloseDesignCreate}
        />
      ) : null}
      {exportOpen ? (
        <ExportPanel theme={theme} hostId={hostId} compact={compact} open={true} singleDesign={exportPreset} onClose={() => { setExportOpen(false); setExportPreset(null); }} />
      ) : null}
      {archiveTab !== null ? (
        <ArchivePanel theme={theme} hostId={hostId} compact={compact} open={true} onClose={() => setArchiveTab(null)} initialTab={archiveTab}
          items={allItems} pools={pools} poolLabel={poolLabel} actions={actions} busyKey={pendingKey} launches={launches}
          onOpenDesign={openDesign} onPurge={item => void actionPurge(item)} onOpenItem={item => { setArchiveTab(null); openDetail(item); }} onEmptyTrash={() => void actionEmptyTrash()} />
      ) : null}
      {manageOpen ? (
        <TaxonomyManager theme={theme} compact={compact} open={true} onClose={() => { setManageOpen(false); setOperationError(null); }} pools={pools} repos={repos} stats={stats} items={activeItems} designCounts={activeDesignCountsByPool} apply={applyTaxonomy}
          error={operationError} onDismiss={() => setOperationError(null)} />
      ) : null}
      <OnboardingGuide theme={theme} hostId={hostId} compact={compact} manualOpen={onboardingOpen} onManualClose={() => setOnboardingOpen(false)} onVisibleChange={setOnboardingVisible} onManage={() => setManageOpen(true)} onNewTask={() => openCreate("todo")} onStartSpace={() => void instantStartSpace()} repos={repos} />
      {hasServices && quickOpen ? (
        <QuickManager theme={theme} hostId={hostId} compact={compact} open={true} onClose={() => { setQuickOpen(false); setQuickError(null); }} entries={quickList} prompts={allPrompts.length ? allPrompts : undefined} find={quickNote} busy={quickBusy} error={quickError}
          onMove={(entry, delta) => void changeQuick(quickChanges.move(quickRef(entry), delta))} onRemove={entry => void changeQuick(quickChanges.remove([quickRef(entry)]), t("board.quickRemoved"))}
          onEditPrompt={() => { setQuickOpen(false); setQuickError(null); openPromptsScreen(); }}
          onEdit={(_, item) => { setQuickOpen(false); setQuickError(null); setSheet({ mode: "editor", editor: editorFor(item), returnTo: null }); }} />
      ) : null}
      {launchItem && launchOpen ? (
        <LaunchDialog key={`${hostId}:${itemKey(launchItem)}`} theme={theme} host={host} layout={{ ...layout, compact }} navigation={navigation}
          repoIds={reposFor(effectiveItemPoolId(launchItem)).map(repo => repo.id)} defaultRepoId={launchItem.repoId ?? defaultRepoFor(effectiveItemPoolId(launchItem))}
          item={allItems.find(item => itemKey(item) === itemKey(launchItem)) ?? launchItem} open={true} onOpenChange={closeLaunch} />
      ) : null}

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
            { key: "new-design", label: t("detail.newDesign"), icon: "Palette", onPress: () => openNewDesignForTask(sheetItem) },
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

      {bindItem !== null ? (
        <WorkspaceBinder theme={theme} hostId={hostId} compact={compact} item={bindItem} open={true} onOpenChange={open => { if (!open) setBindItem(null); }} />
      ) : null}
      {moving !== null && (pools.length > 0 || moving.some(item => effectiveItemPoolId(item) !== null)) ? (
        <MoveDialog theme={theme} open={true} count={moving.length} pools={pools} onClose={() => setMoving(null)} onMove={poolId => void moveSelected(poolId)} />
      ) : null}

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
        ...(pools.length > 0 || effectiveItemPoolId(cardMenu) !== null ? [{ key: "move", section: t("board.sectionManage"), label: t("detail.move"), icon: "FolderInput", onPress: () => setMoving([cardMenu]) }] : []),
        { key: "pin", section: t("board.sectionManage"), label: cardMenu.pinned ? t("detail.unpin") : t("detail.pin"), icon: "Pin", onPress: () => actions.update(cardMenu, { pinned: !cardMenu.pinned }) },
        { key: "priority", section: t("board.sectionManage"), label: cardMenu.priority === "high" ? t("detail.unmarkPriority") : t("detail.markPriority"), icon: "Flag", onPress: () => actions.update(cardMenu, { priority: cardMenu.priority === "high" ? "normal" : "high" }) },
        ...(cardMenu.deletedAt === null ? [{ key: "launch", section: t("board.sectionManage"), label: t("launchUi.chooseAgent"), icon: "Bot", onPress: () => chooseAgent(cardMenu) }] : []),
        { key: "delete", section: t("board.sectionManage"), label: cardMenu.deletedAt === null ? t("detail.delete") : t("detail.restore"), icon: cardMenu.deletedAt === null ? "Trash2" : "RotateCcw", tone: cardMenu.deletedAt === null ? "danger" : undefined,
          onPress: () => { if (cardMenu.deletedAt === null) actions.remove(cardMenu); else actions.restore(cardMenu); } },
      ] : []} />
    </>
  );
}
