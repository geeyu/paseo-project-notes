import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { ArtboardLayout, DesignWorkflowFile } from "../../shared/canvas/design";
import type { ArtboardView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { deriveWorkflowMenuFlags } from "../../shared/canvas/workflow-presenter";
import { elevationStyle, fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { useCanvasSession, useCanvasUi } from "./canvas-context";
import {
  MobileAddArtboardDialog,
  MobileCommentDialog,
  MobileCommentDraftOverlay,
  MobileConfirmDialog,
  MobileDeleteArtboardConfirmDialog,
  MobileEditArtboardDialog,
  MobileEditContentDialog,
  MobileGateResultDialog,
  MobileHistoryDialog,
  MobileMetaLinksSheet,
  MobilePendingCommentsSheet,
  type MobileArtboardSourceResult,
  type MobileEditContentInput,
  type MobileMetaLinksSavedPayload,
} from "./mobile-dialogs";
import { MobileMoreMenu, MobileNavDrawer, type MobileMoreAction } from "./mobile-drawer";
import type { MobileCanvasMode } from "./mobile-overview";
import type { ViewMode } from "./mobile-page-canvas";
import { canvasTouch } from "./shared-views";

type Translate = (key: string, values?: Record<string, string | number>) => string;
const ROW = { flexDirection: "row" as const, alignItems: "center" as const };
const CTR = { alignItems: "center" as const, justifyContent: "center" as const };
const mBtn = (
  label: string,
  onPress: (() => void) | undefined,
  style: object | ((s: { pressed: boolean }) => object),
  children: ReactNode,
  opts?: { testID?: string; disabled?: boolean; hitSlop?: number | object; a11yDisabled?: boolean },
) => (
  <Pressable
    testID={opts?.testID}
    accessibilityRole="button"
    accessibilityLabel={label}
    accessibilityState={opts?.a11yDisabled !== undefined ? { disabled: opts.a11yDisabled } : undefined}
    disabled={opts?.disabled}
    hitSlop={opts?.hitSlop as never}
    onPress={onPress}
    style={style as never}
  >
    {children}
  </Pressable>
);

export interface BuildMobileMoreActionsParams {
  t: Translate;
  mode: MobileCanvasMode | null;
  activeBoard: ArtboardView | null;
  viewMode: ViewMode;
  isViewModeLocked?: boolean;
  grayscale: boolean;
  motionSlow: boolean;
  motionReduced: boolean;
  gateBusy: boolean;
  gateResult: RunDesignGateOutput | null;
  hasManifest: boolean;
  isReadOnly: boolean;
  isBaseReadOnly?: boolean;
  artboardCount?: number;
  workflow: DesignWorkflowFile | undefined;
  starter: boolean;
  actionBusy: string | null;
  publishing: boolean;
  refreshing: boolean;
  onSwitchViewMode(next: ViewMode): void;
  onResetViewModeAuto?(): void;
  onToggleGrayscale(): void;
  onToggleMotionSlow(): void;
  onToggleMotionReduced(): void;
  onOpenComments(): void;
  onRunGate(): void;
  onOpenGateResult(): void;
  onOpenHistory(): void;
  onConfirmApprove(): void;
  onSwitchToInReview?(): void;
  onBackToDraft?(): void;
  onConfirmDiscard(): void;
  onDeliverDemo(): void;
  onDeliver(): void;
  isArchived?: boolean;
  onOpenAddArtboard?(): void;
  onOpenEditContent?(): void;
  onOpenEditArtboard?(): void;
  onOpenDeleteArtboard?(): void;
  onOpenMetaLinks?(): void;
  onToggleArchive?(): void;
  onSwitchDesign?(): void;
  onRenameDesign?(): void;
  onRefresh(): void;
  onOpenLibrary?(): void;
}

export function MobileTopBar({
  theme, t, title, statusLabel, versionLabel, isDirty = false, isReadOnly, reviewing,
  onClose, onOpenHistory, onEnterImmersive, onMore,
}: {
  theme: PluginTheme;
  t: Translate;
  title: string | null;
  statusLabel: string | null;
  versionLabel?: string | null;
  isDirty?: boolean;
  isReadOnly: boolean;
  reviewing: boolean;
  onClose?(): void;
  onOpenHistory?(): void;
  onEnterImmersive?(): void;
  onMore?(): void;
}) {
  const { colors: c } = theme;
  const iBtn = { width: 44, height: 44, ...CTR, borderRadius: radius.md };
  const warn = c.statusWarning ?? toneColor(theme, "warning", "mark");
  return (
    <View style={{ ...ROW, gap: 4, minHeight: 48, maxHeight: 52, paddingHorizontal: 6, borderBottomWidth: 1, borderBottomColor: c.border, backgroundColor: c.surface0 }}>
      {onClose ? mBtn(t("back"), onClose, iBtn, <Icon name="ChevronLeft" size={19} color={c.foreground} />) : null}
      <View style={{ flex: 1, minWidth: 0, overflow: "hidden", ...ROW, gap: 5 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 72, color: c.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{title ?? t("panelTitle")}</Text>
        {statusLabel ? (
          <View style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: c.surface2, borderWidth: 1, borderColor: c.border }}>
            <Text numberOfLines={1} style={{ color: isReadOnly ? c.foregroundMuted : reviewing ? c.statusWarning : toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{statusLabel}</Text>
          </View>
        ) : null}
        {versionLabel ? mBtn(
          `${t("mobileVersionTreeTitle")} ${versionLabel}`,
          onOpenHistory,
          { flexShrink: 1, ...ROW, gap: 4, maxWidth: 84, minHeight: 24, paddingHorizontal: 6, borderRadius: radius.full, backgroundColor: c.surface1, borderWidth: 1, borderColor: isDirty ? warn : c.border },
          <>
            {isDirty ? <View testID="mobile-version-dirty-dot" style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: warn }} /> : null}
            <Text numberOfLines={1} style={{ flexShrink: 1, color: c.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{versionLabel}</Text>
          </>,
          { testID: "mobile-topbar-version-pill", disabled: !onOpenHistory, hitSlop: { top: 10, bottom: 10, left: 4, right: 4 } },
        ) : null}
      </View>
      {onEnterImmersive ? mBtn(t("mobileImmersiveEnter"), onEnterImmersive, iBtn, <Icon name="Maximize2" size={17} color={c.foregroundMuted} />) : null}
      {onMore ? mBtn(t("more"), onMore, iBtn, <Icon name="Ellipsis" size={19} color={c.foregroundMuted} />) : null}
    </View>
  );
}

/** Builds the categorized mobile overflow menu (View / Review / Manage). */
export function buildMobileMoreActions(p: BuildMobileMoreActionsParams): MobileMoreAction[] {
  const { t, mode, activeBoard, viewMode, grayscale, motionSlow, motionReduced, gateBusy, gateResult, hasManifest, isReadOnly, workflow, starter, actionBusy, publishing, refreshing } = p;
  const out: MobileMoreAction[] = [];
  const V = t("mobileSectionView"), R = t("mobileSectionReview"), M = t("mobileSectionManage");
  const flags = deriveWorkflowMenuFlags({ workflow: workflow ?? null, isReadOnly, starter });
  const busy = actionBusy !== null;
  const push = (section: string, key: string, label: string, icon: string, onPress: () => void, extra?: Omit<MobileMoreAction, "section" | "key" | "label" | "icon" | "onPress">) =>
    out.push({ key, section, label, icon, onPress, ...extra });

  const interactive = mode?.kind === "artboard" && activeBoard?.kind !== "image";
  if (mode?.kind === "artboard") {
    if (interactive) {
      push(V, "view-phone", viewMode === "phone" ? `${t("menuViewPhone")} ✓` : t("menuViewPhone"), "Smartphone", () => p.onSwitchViewMode("phone"), { hint: activeBoard?.height != null ? t("mobileFixedWidthHint") : undefined });
      push(V, "view-desktop", viewMode === "desktop" ? `${t("menuViewDesktop")} ✓` : t("menuViewDesktop"), "Layers", () => p.onSwitchViewMode("desktop"));
      if (p.isViewModeLocked && p.onResetViewModeAuto) push(V, "view-auto", t("menuViewAuto"), "RotateCcw", p.onResetViewModeAuto);
    }
    push(V, "toggle-grayscale", t(grayscale ? "menuGrayscaleOff" : "menuGrayscaleOn"), "Contrast", p.onToggleGrayscale);
    if (interactive) {
      push(V, "toggle-motion-slow", `${t("motionSlowRate")} · 0.25×${motionSlow ? " ✓" : ""}`, "Play", p.onToggleMotionSlow);
      push(V, "toggle-motion-reduced", `${t("motionReduced")}${motionReduced ? " ✓" : ""}`, "EyeOff", p.onToggleMotionReduced);
    }
  }

  push(R, "review-stream", t("streamTitle"), "MessageSquareText", p.onOpenComments);
  push(R, "run-gate", t(gateBusy ? "gateRunning" : gateResult ? "gateViewResult" : "desktopGateShort"), gateResult ? "FileCheck2" : "ShieldCheck", gateResult ? p.onOpenGateResult : p.onRunGate, {
    hint: gateResult ? gateResult.summary || t("gateCleanSummary") : undefined,
    disabled: gateBusy || !hasManifest,
  });
  push(R, "history", t("menuHistory"), "History", p.onOpenHistory);
  if (!isReadOnly && hasManifest && workflow?.state === "drafting" && p.onSwitchToInReview) {
    push(R, "to-in-review", t("statusSwitchToInReview"), "CheckCircle2", p.onSwitchToInReview, { disabled: busy });
  }
  if (
    !isReadOnly
    && hasManifest
    && (workflow?.state === "in_review" || workflow?.state === "approved")
    && p.onBackToDraft
  ) {
    push(R, "back-to-draft", t("statusBackToDraft"), "RotateCcw", p.onBackToDraft, { disabled: busy });
  }
  if (flags.showConfirmDesignInMenu) push(R, "confirm-design", t("actionConfirmDesign"), "Check", p.onConfirmApprove, { disabled: busy });
  if (flags.showDiscardRevision) push(R, "discard-revision", t("menuDiscardRevision"), "RotateCcw", p.onConfirmDiscard, { tone: "danger", disabled: busy });

  if (p.onOpenEditContent && !isReadOnly && hasManifest && mode?.kind === "artboard" && activeBoard && activeBoard.kind !== "image") {
    push(M, "edit-artboard-content", t("editArtboardContent"), "FileText", p.onOpenEditContent, { disabled: busy });
  }
  if (p.onOpenEditArtboard && !isReadOnly && hasManifest && mode?.kind === "artboard" && activeBoard) {
    push(M, "edit-artboard", t("mobileEditArtboard"), "Pencil", p.onOpenEditArtboard, { disabled: busy });
  }
  if (p.onOpenDeleteArtboard && !isReadOnly && hasManifest && mode?.kind === "artboard" && activeBoard && (p.artboardCount ?? 0) > 1) {
    push(M, "delete-artboard", t("deleteArtboard"), "Trash2", p.onOpenDeleteArtboard, { tone: "danger", disabled: busy });
  }
  if (p.onOpenAddArtboard && !isReadOnly && hasManifest) push(M, "add-artboard", t("mobileAddArtboard"), "PlusSquare", p.onOpenAddArtboard, { disabled: busy });
  if (p.onOpenMetaLinks && !(p.isBaseReadOnly ?? isReadOnly) && hasManifest) {
    push(M, "edit-links", t("metaEditLinks"), "Link", p.onOpenMetaLinks, { disabled: busy });
  }
  if (hasManifest && mode?.kind !== "report") push(M, "publish-demo", t("demoCopyLink"), "Play", p.onDeliverDemo, { disabled: publishing });
  if (!(mode?.kind === "report" || isReadOnly)) push(M, "publish", t("menuPublish"), "Link", p.onDeliver, { disabled: publishing || !hasManifest });
  if (p.onSwitchDesign) push(M, "switch-design", t("menuSwitchDesign"), "Layers", p.onSwitchDesign);
  if (p.onRenameDesign && !isReadOnly) push(M, "rename-design", t("renameDesign"), "Pencil", p.onRenameDesign);
  if (p.onToggleArchive) push(M, "toggle-archive", t(p.isArchived ? "menuUnarchive" : "menuArchive"), p.isArchived ? "ArchiveRestore" : "Archive", p.onToggleArchive, { disabled: busy });
  push(M, "refresh", t("menuRefresh"), "RefreshCw", p.onRefresh, { disabled: refreshing });
  if (p.onOpenLibrary) push(M, "library", t("menuOpenLibrary"), "Library", p.onOpenLibrary);
  return out;
}

export function MobileImmersivePill({
  theme, t, pagePosition, pageIndex = 0, pageTotal = 1, onStepPage, isFitted, zoomLabel, onToggleFit, onExit,
}: {
  theme: PluginTheme;
  t: Translate;
  pagePosition: string | null;
  pageIndex?: number;
  pageTotal?: number;
  onStepPage?(delta: -1 | 1): void;
  isFitted: boolean;
  zoomLabel: string;
  onToggleFit(): void;
  onExit(): void;
}) {
  const { colors: c } = theme;
  const tab = { fontSize: fontSize.meta, fontWeight: "600" as const, fontVariant: ["tabular-nums" as const] };
  const pill = { flexShrink: 0, minHeight: 32, borderRadius: 14, ...CTR };
  const step = (delta: -1 | 1) => {
    const left = delta < 0;
    const dis = left ? pageIndex <= 0 : pageIndex >= pageTotal - 1;
    return mBtn(
      t(left ? "mobileCapsulePrev" : "mobileCapsuleNext"),
      () => onStepPage?.(delta),
      ({ pressed }) => ({
        minWidth: 30, minHeight: 32, ...CTR,
        ...(left ? { borderTopLeftRadius: 14, borderBottomLeftRadius: 14 } : { borderTopRightRadius: 14, borderBottomRightRadius: 14 }),
        backgroundColor: pressed ? c.surface2 : "transparent",
        opacity: dis ? 0.35 : 1,
      }),
      <Icon name={left ? "ChevronLeft" : "ChevronRight"} size={14} color={c.foreground} />,
      { testID: left ? "mobile-capsule-prev" : "mobile-capsule-next", disabled: dis, a11yDisabled: dis, hitSlop: left ? { top: 6, bottom: 6, left: 6, right: 2 } : { top: 6, bottom: 6, left: 2, right: 6 } },
    );
  };
  return (
    <View testID="mobile-immersive-pill" style={[canvasTouch.boxNone, { position: "absolute", right: 14, bottom: 18, maxWidth: "92%", ...ROW, flexWrap: "wrap", gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 22, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, opacity: 0.92 }]}>
      {pageTotal > 1 && onStepPage ? (
        <View testID="mobile-capsule-pager" style={{ ...ROW, borderRadius: 14, backgroundColor: c.surface0 }}>
          {step(-1)}
          <SingleLineText style={{ ...tab, paddingHorizontal: 3, color: c.foregroundMuted }}>{pagePosition ?? `${pageIndex + 1}/${pageTotal}`}</SingleLineText>
          {step(1)}
        </View>
      ) : pagePosition ? <SingleLineText style={{ ...tab, color: c.foregroundMuted }}>{pagePosition}</SingleLineText> : null}
      {mBtn(
        t(isFitted ? "mobileZoomActual" : "mobileZoomFit"),
        onToggleFit,
        ({ pressed }) => ({ ...pill, paddingHorizontal: space.sm, backgroundColor: pressed ? c.surface2 : c.surface0 }),
        <SingleLineText style={{ ...tab, color: c.foreground }}>{zoomLabel}</SingleLineText>,
        { hitSlop: 4 },
      )}
      {mBtn(
        t("mobileImmersiveExit"),
        onExit,
        ({ pressed }) => ({ ...pill, paddingHorizontal: 10, backgroundColor: c.accent, flexDirection: "row", gap: space.xs, opacity: pressed ? 0.8 : 1 }),
        <>
          <Icon name="Minimize2" size={13} color={c.accentForeground} />
          <SingleLineText style={{ color: c.accentForeground, fontSize: fontSize.meta, fontWeight: "600" }}>{t("mobileImmersiveExit")}</SingleLineText>
        </>,
        { hitSlop: 4 },
      )}
    </View>
  );
}

export function MobileInlineNotice({
  theme, t, notice, onDismiss,
}: {
  theme: PluginTheme;
  t: Translate;
  notice: { variant: "success" | "warning" | "error"; message: string } | null;
  onDismiss(): void;
}) {
  if (!notice) return null;
  const { colors: c } = theme;
  return (
    <View style={[canvasTouch.boxNone, { position: "absolute", left: space.md, right: space.md, bottom: 96, zIndex: 90 }]}>
      {mBtn(
        t("inlineNotice"),
        onDismiss,
        [
          { ...ROW, gap: 10, paddingHorizontal: space.md, paddingVertical: 10, borderRadius: radius.md, borderWidth: 1, borderColor: notice.variant === "error" ? c.statusDanger : notice.variant === "warning" ? c.statusWarning : c.statusSuccess, backgroundColor: c.surface2 },
          elevationStyle("md", theme),
        ],
        <>
          <Text style={{ flex: 1, flexShrink: 1, minWidth: 0, color: c.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{notice.message}</Text>
          <SingleLineText style={{ color: c.foregroundMuted, fontSize: fontSize.meta }}>{t("close")}</SingleLineText>
        </>,
      )}
    </View>
  );
}

/** Mobile overlay orchestrator reading state and callbacks from CanvasSessionContext & CanvasUiContext. */
export function MobileCanvasOverlays({
  isBaseReadOnly,
  isDirty = false,
  addArtboardOpen = false,
  addArtboardBusy = false,
  onCloseAddArtboard,
  onSubmitAddArtboard,
  editContentOpen = false,
  editContentBusy = false,
  editContentBoard = null,
  onLoadEditContentSource,
  onCloseEditContent,
  onSubmitEditContent,
  editArtboardBoard = null,
  editArtboardBusy = false,
  canDeleteArtboard = false,
  onEditArtboardFromDrawer,
  onCloseEditArtboard,
  onSubmitEditArtboard,
  onRequestDeleteArtboard,
  deleteArtboardTarget = null,
  deleteArtboardBusy = false,
  onCloseDeleteArtboard,
  onConfirmDeleteArtboard,
  metaLinksOpen = false,
  designKey = "",
  currentPoolId = null,
  currentTaskIds = [],
  onCloseMetaLinks,
  onSavedMetaLinks,
}: {
  isBaseReadOnly?: boolean;
  isDirty?: boolean;
  addArtboardOpen?: boolean;
  addArtboardBusy?: boolean;
  onCloseAddArtboard?(): void;
  onSubmitAddArtboard?(input: { title: string; layout: ArtboardLayout }): Promise<void> | void;
  editContentOpen?: boolean;
  editContentBusy?: boolean;
  editContentBoard?: ArtboardView | null;
  onLoadEditContentSource?(artboardId: string): Promise<MobileArtboardSourceResult | null>;
  onCloseEditContent?(): void;
  onSubmitEditContent?(input: MobileEditContentInput): Promise<void> | void;
  editArtboardBoard?: ArtboardView | null;
  editArtboardBusy?: boolean;
  canDeleteArtboard?: boolean;
  onEditArtboardFromDrawer?(artboard: ArtboardView): void;
  onCloseEditArtboard?(): void;
  onSubmitEditArtboard?(input: { artboardId: string; title: string; width?: number }): Promise<boolean> | boolean | void;
  onRequestDeleteArtboard?(artboard: Pick<ArtboardView, "id" | "title">): void;
  deleteArtboardTarget?: Pick<ArtboardView, "id" | "title"> | null;
  deleteArtboardBusy?: boolean;
  onCloseDeleteArtboard?(): void;
  onConfirmDeleteArtboard?(artboardId: string): Promise<boolean> | boolean | void;
  metaLinksOpen?: boolean;
  designKey?: string;
  currentPoolId?: string | null;
  currentTaskIds?: readonly string[];
  onCloseMetaLinks?(): void;
  onSavedMetaLinks?(payload: MobileMetaLinksSavedPayload): void;
} = {}) {
  const s = useCanvasSession();
  const u = useCanvasUi();
  const m = u.mobile!;
  const base = { theme: s.theme, t: s.t };

  return (
    <>
      {m.showChrome && s.displayedView ? (
        <>
          <MobileNavDrawer {...base} open={m.drawerOpen} view={s.displayedView} active={m.mode} openDecisions={s.openDecisionCount} isReadOnly={s.isReadOnly} onEditArtboard={onEditArtboardFromDrawer} onClose={m.onCloseDrawer} onSelectOverview={m.onSelectOverview} onSelectArtboard={m.onSelectArtboard} onSelectReport={m.onSelectReport} />
          <MobileMoreMenu open={m.menuOpen} theme={s.theme} title={s.t("more")} closeLabel={s.t("close")} actions={m.moreActions} onClose={m.onCloseMenu} />
        </>
      ) : null}
      <MobileHistoryDialog {...base} open={m.historyOpen} workflow={m.historyWorkflow} activeBaseline={m.historyWorkflow?.activeBaseline ?? null} comments={m.historyComments} revisions={m.historyRevisions} viewingVersion={m.viewingVersion} isReadOnly={isBaseReadOnly ?? s.isReadOnly} isViewingSnapshot={m.viewingVersion !== null} isDirty={isDirty} actionBusy={s.actionBusy} onSelectVersion={m.onSelectVersion} onSaveVersion={s.saveVersion} onForkVersion={s.forkVersion} onSwitchVersion={s.switchVersion} onSetPrimaryVersion={s.setPrimaryVersion} onClose={m.onCloseHistory} />
      {onCloseAddArtboard && onSubmitAddArtboard ? <MobileAddArtboardDialog {...base} open={addArtboardOpen} busy={addArtboardBusy} onClose={onCloseAddArtboard} onSubmit={onSubmitAddArtboard} /> : null}
      {onCloseEditContent && onSubmitEditContent ? <MobileEditContentDialog {...base} open={editContentOpen} busy={editContentBusy} artboard={editContentBoard} loadSource={onLoadEditContentSource} onClose={onCloseEditContent} onSubmit={onSubmitEditContent} /> : null}
      {onCloseEditArtboard && onSubmitEditArtboard ? (
        <MobileEditArtboardDialog
          {...base}
          open={editArtboardBoard !== null}
          artboard={editArtboardBoard}
          canDelete={canDeleteArtboard}
          busy={editArtboardBusy}
          onClose={onCloseEditArtboard}
          onSubmit={onSubmitEditArtboard}
          onRequestDelete={onRequestDeleteArtboard}
        />
      ) : null}
      {onCloseDeleteArtboard && onConfirmDeleteArtboard ? (
        <MobileDeleteArtboardConfirmDialog
          {...base}
          open={deleteArtboardTarget !== null}
          artboard={deleteArtboardTarget}
          busy={deleteArtboardBusy}
          onClose={onCloseDeleteArtboard}
          onConfirm={onConfirmDeleteArtboard}
        />
      ) : null}
      {onCloseMetaLinks && onSavedMetaLinks && s.slug ? (
        <MobileMetaLinksSheet
          {...base}
          open={metaLinksOpen}
          hostId={s.hostId}
          designKey={designKey}
          slug={s.slug}
          currentPoolId={currentPoolId}
          currentTaskIds={currentTaskIds}
          callRpc={s.callRpc}
          onClose={onCloseMetaLinks}
          onSaved={onSavedMetaLinks}
        />
      ) : null}
      <MobileConfirmDialog {...base} confirm={u.confirm} workflow={s.workflow ?? undefined} activeBaseline={s.activeBaseline} activeBaselineRecord={s.activeBaselineRecord} confirmVersion={s.workingVersion} blocking={s.blockingDecisions} busy={u.confirmBusy} error={u.confirmError} onClose={u.cancelConfirm} onCancel={u.cancelConfirm} onResolveDecisions={m.onResolveDecisions} onConfirm={(k) => u.executeConfirm(k)} />
      <MobileCommentDraftOverlay {...base} draft={m.draft} saving={m.savingDraft} error={m.draftError} onPickStep={m.onPickStep} onClose={m.onCloseDraft} onCancel={m.onCancelDraft} onChangeText={m.onChangeDraftText} onSubmit={m.onSubmitDraft} />
      <MobileCommentDialog {...base} comment={m.openComment} readOnly={s.isReadOnly} busy={m.commentBusy} error={m.commentError} onUpdate={m.onUpdateComment} onDelete={m.onDeleteComment} onClose={m.onCloseComment} />
      <MobileGateResultDialog {...base} open={m.gateOpen} result={s.gateResult} artboards={s.artboards} busy={s.gateBusy} onRerun={m.onRerunGate} onAttachReport={m.onAttachGateReport} onOpenReport={m.onOpenGateReport} onLocateArtboard={m.onSelectArtboard} onClose={m.onCloseGate} />
      <MobilePendingCommentsSheet {...base} open={m.commentsOpen} pendingComments={s.pendingComments} allComments={s.displayedView?.comments ?? []} artboards={s.artboards} activeBoard={m.activeBoard} openTotal={m.openTotal} agentId={s.agentId} sendDisabledReason={s.sendDisabledReason} isReadOnly={s.isReadOnly} sending={m.sendingComments} error={m.commentsError} onClose={m.onCloseComments} onLocate={m.onLocateComment} onAddAnother={m.onAddAnotherComment} onSend={m.onSendPendingComments} />
    </>
  );
}
