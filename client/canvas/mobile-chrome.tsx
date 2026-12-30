import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import type { ArtboardView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { deriveWorkflowMenuFlags } from "../../shared/canvas/workflow-presenter";
import { elevationStyle, fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { useCanvasSession, useCanvasUi } from "./canvas-context";
import {
  MobileCommentDialog,
  MobileCommentDraftOverlay,
  MobileConfirmDialog,
  MobileGateResultDialog,
  MobileHistoryDialog,
  MobilePendingCommentsSheet,
} from "./mobile-dialogs";
import { MobileMoreMenu, MobileNavDrawer, type MobileMoreAction } from "./mobile-drawer";
import type { MobileCanvasMode } from "./mobile-overview";
import type { ViewMode } from "./mobile-page-canvas";

type Translate = (key: string, values?: Record<string, string | number>) => string;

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
  onStartRevision(): void;
  onConfirmDiscard(): void;
  onDeliverDemo(): void;
  onDeliver(): void;
  onSwitchDesign?(): void;
  onRenameDesign?(): void;
  onRefresh(): void;
  onOpenLibrary?(): void;
}

export function MobileTopBar({
  theme,
  t,
  title,
  statusLabel,
  isReadOnly,
  reviewing,
  onClose,
  onEnterImmersive,
  onMore,
}: {
  theme: PluginTheme;
  t: Translate;
  title: string | null;
  statusLabel: string | null;
  isReadOnly: boolean;
  reviewing: boolean;
  onClose?(): void;
  onEnterImmersive?(): void;
  onMore?(): void;
}) {
  const { colors } = theme;
  const iconBtn = { width: 44, height: 44, alignItems: "center" as const, justifyContent: "center" as const, borderRadius: radius.md };
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        minHeight: 48,
        maxHeight: 52,
        paddingHorizontal: 6,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {onClose ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("back")} onPress={onClose} style={iconBtn}>
          <Icon name="ChevronLeft" size={19} color={colors.foreground} />
        </Pressable>
      ) : null}
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
          {title ?? t("panelTitle")}
        </Text>
        {statusLabel ? (
          <View style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
            <Text numberOfLines={1} style={{ color: isReadOnly ? colors.foregroundMuted : reviewing ? colors.statusWarning : toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
              {statusLabel}
            </Text>
          </View>
        ) : null}
      </View>
      {onEnterImmersive ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("mobileImmersiveEnter")} onPress={onEnterImmersive} style={iconBtn}>
          <Icon name="Maximize2" size={17} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
      {onMore ? (
        <Pressable accessibilityRole="button" accessibilityLabel={t("more")} onPress={onMore} style={iconBtn}>
          <Icon name="Ellipsis" size={19} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** Builds the categorized mobile overflow menu (View / Review / Manage). */
export function buildMobileMoreActions(params: BuildMobileMoreActionsParams): MobileMoreAction[] {
  const {
    t,
    mode,
    activeBoard,
    viewMode,
    grayscale,
    motionSlow,
    motionReduced,
    gateBusy,
    gateResult,
    hasManifest,
    isReadOnly,
    workflow,
    starter,
    actionBusy,
    publishing,
    refreshing,
  } = params;
  const actions: MobileMoreAction[] = [];
  const sectionView = t("mobileSectionView");
  const sectionReview = t("mobileSectionReview");
  const sectionManage = t("mobileSectionManage");
  const flags = deriveWorkflowMenuFlags({ workflow: workflow ?? null, isReadOnly, starter });
  const push = (
    section: string,
    key: string,
    label: string,
    icon: string,
    onPress: () => void,
    extra?: Omit<MobileMoreAction, "section" | "key" | "label" | "icon" | "onPress">,
  ) => actions.push({ key, section, label, icon, onPress, ...extra });

  const isInteractiveArtboard = mode?.kind === "artboard" && activeBoard?.kind !== "image";

  if (mode?.kind === "artboard") {
    if (isInteractiveArtboard) {
      push(sectionView, "view-phone", viewMode === "phone" ? `${t("menuViewPhone")} ✓` : t("menuViewPhone"), "Smartphone", () => params.onSwitchViewMode("phone"), {
        hint: activeBoard?.height != null ? t("mobileFixedWidthHint") : undefined,
      });
      push(sectionView, "view-desktop", viewMode === "desktop" ? `${t("menuViewDesktop")} ✓` : t("menuViewDesktop"), "Layers", () => params.onSwitchViewMode("desktop"));
      if (params.isViewModeLocked && params.onResetViewModeAuto) {
        push(sectionView, "view-auto", t("menuViewAuto"), "RotateCcw", params.onResetViewModeAuto);
      }
    }
    push(sectionView, "toggle-grayscale", grayscale ? t("menuGrayscaleOff") : t("menuGrayscaleOn"), "Contrast", params.onToggleGrayscale);
    if (isInteractiveArtboard) {
      push(sectionView, "toggle-motion-slow", motionSlow ? `${t("motionSlowRate")} · 0.25× ✓` : `${t("motionSlowRate")} · 0.25×`, "Play", params.onToggleMotionSlow);
      push(sectionView, "toggle-motion-reduced", motionReduced ? `${t("motionReduced")} ✓` : t("motionReduced"), "EyeOff", params.onToggleMotionReduced);
    }
  }

  push(sectionReview, "review-stream", t("streamTitle"), "MessageSquareText", params.onOpenComments);
  push(
    sectionReview,
    "run-gate",
    gateBusy ? t("gateRunning") : gateResult ? t("gateViewResult") : t("desktopGateShort"),
    gateResult ? "FileCheck2" : "ShieldCheck",
    gateResult ? params.onOpenGateResult : params.onRunGate,
    { hint: gateResult ? gateResult.summary || t("gateCleanSummary") : undefined, disabled: gateBusy || !hasManifest },
  );
  push(sectionReview, "history", t("menuHistory"), "History", params.onOpenHistory);
  if (flags.showConfirmDesignInMenu) {
    push(sectionReview, "confirm-design", t("actionConfirmDesign"), "Check", params.onConfirmApprove, { disabled: actionBusy !== null });
  }
  if (flags.showStartRevision) {
    push(sectionReview, "start-revision", t("menuStartRevision"), "PenLine", params.onStartRevision, { disabled: actionBusy !== null });
  }
  if (flags.showDiscardRevision) {
    push(sectionReview, "discard-revision", t("menuDiscardRevision"), "RotateCcw", params.onConfirmDiscard, { tone: "danger", disabled: actionBusy !== null });
  }

  const bottomBarIsShare = mode?.kind === "report" || isReadOnly || workflow?.state === "delivered";
  if (hasManifest && mode?.kind !== "report") {
    push(sectionManage, "publish-demo", t("demoCopyLink"), "Play", params.onDeliverDemo, { disabled: publishing });
  }
  if (!bottomBarIsShare) {
    push(sectionManage, "publish", t("menuPublish"), "Link", params.onDeliver, { disabled: publishing || !hasManifest });
  }
  if (params.onSwitchDesign) push(sectionManage, "switch-design", t("menuSwitchDesign"), "Layers", params.onSwitchDesign);
  if (params.onRenameDesign && !isReadOnly) push(sectionManage, "rename-design", t("renameDesign"), "Pencil", params.onRenameDesign);
  push(sectionManage, "refresh", t("menuRefresh"), "RefreshCw", params.onRefresh, { disabled: refreshing });
  if (params.onOpenLibrary) push(sectionManage, "library", t("menuOpenLibrary"), "Library", params.onOpenLibrary);
  return actions;
}

export function MobileImmersivePill({
  theme,
  t,
  pagePosition,
  pageIndex = 0,
  pageTotal = 1,
  onStepPage,
  isFitted,
  zoomLabel,
  onToggleFit,
  onExit,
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
  const { colors } = theme;
  const showInteractivePager = pageTotal > 1 && Boolean(onStepPage);
  const atFirstPage = pageIndex <= 0;
  const atLastPage = pageIndex >= pageTotal - 1;
  const tabMeta = { fontSize: fontSize.meta, fontWeight: "600" as const, fontVariant: ["tabular-nums" as const] };
  const pillBtn = { flexShrink: 0, minHeight: 32, borderRadius: 14, alignItems: "center" as const, justifyContent: "center" as const };
  const stepStyle = (side: "left" | "right", disabled: boolean) => ({ pressed }: { pressed: boolean }) => ({
    minWidth: 30,
    minHeight: 32,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    ...(side === "left"
      ? { borderTopLeftRadius: 14, borderBottomLeftRadius: 14 }
      : { borderTopRightRadius: 14, borderBottomRightRadius: 14 }),
    backgroundColor: pressed ? colors.surface2 : "transparent",
    opacity: disabled ? 0.35 : 1,
  });
  return (
    <View
      testID="mobile-immersive-pill"
      style={{
        pointerEvents: "box-none",
        position: "absolute",
        right: 14,
        bottom: 18,
        maxWidth: "92%",
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 22,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        opacity: 0.92,
      }}
    >
      {showInteractivePager ? (
        <View testID="mobile-capsule-pager" style={{ flexDirection: "row", alignItems: "center", borderRadius: 14, backgroundColor: colors.surface0 }}>
          <Pressable
            testID="mobile-capsule-prev"
            accessibilityRole="button"
            accessibilityLabel={t("mobileCapsulePrev")}
            accessibilityState={{ disabled: atFirstPage }}
            disabled={atFirstPage}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 2 }}
            onPress={() => onStepPage?.(-1)}
            style={stepStyle("left", atFirstPage)}
          >
            <Icon name="ChevronLeft" size={14} color={colors.foreground} />
          </Pressable>
          <SingleLineText style={{ ...tabMeta, paddingHorizontal: 3, color: colors.foregroundMuted }}>
            {pagePosition ?? `${pageIndex + 1}/${pageTotal}`}
          </SingleLineText>
          <Pressable
            testID="mobile-capsule-next"
            accessibilityRole="button"
            accessibilityLabel={t("mobileCapsuleNext")}
            accessibilityState={{ disabled: atLastPage }}
            disabled={atLastPage}
            hitSlop={{ top: 6, bottom: 6, left: 2, right: 6 }}
            onPress={() => onStepPage?.(1)}
            style={stepStyle("right", atLastPage)}
          >
            <Icon name="ChevronRight" size={14} color={colors.foreground} />
          </Pressable>
        </View>
      ) : pagePosition ? (
        <SingleLineText style={{ ...tabMeta, color: colors.foregroundMuted }}>{pagePosition}</SingleLineText>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={isFitted ? t("mobileZoomActual") : t("mobileZoomFit")}
        hitSlop={4}
        onPress={onToggleFit}
        style={({ pressed }) => ({ ...pillBtn, paddingHorizontal: space.sm, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}
      >
        <SingleLineText style={{ ...tabMeta, color: colors.foreground }}>{zoomLabel}</SingleLineText>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("mobileImmersiveExit")}
        hitSlop={4}
        onPress={onExit}
        style={({ pressed }) => ({ ...pillBtn, paddingHorizontal: 10, backgroundColor: colors.accent, flexDirection: "row", gap: space.xs, opacity: pressed ? 0.8 : 1 })}
      >
        <Icon name="Minimize2" size={13} color={colors.accentForeground} />
        <SingleLineText style={{ color: colors.accentForeground, fontSize: fontSize.meta, fontWeight: "600" }}>
          {t("mobileImmersiveExit")}
        </SingleLineText>
      </Pressable>
    </View>
  );
}

export function MobileInlineNotice({
  theme,
  t,
  notice,
  onDismiss,
}: {
  theme: PluginTheme;
  t: Translate;
  notice: { variant: "success" | "warning" | "error"; message: string } | null;
  onDismiss(): void;
}) {
  if (!notice) return null;
  const { colors } = theme;
  return (
    <View style={{ pointerEvents: "box-none", position: "absolute", left: space.md, right: space.md, bottom: 96, zIndex: 90 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("inlineNotice")}
        onPress={onDismiss}
        style={[
          {
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingHorizontal: space.md,
            paddingVertical: 10,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor:
              notice.variant === "error"
                ? colors.statusDanger
                : notice.variant === "warning"
                  ? colors.statusWarning
                  : colors.statusSuccess,
            backgroundColor: colors.surface2,
          },
          elevationStyle("md", theme),
        ]}
      >
        <Text style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
          {notice.message}
        </Text>
        <SingleLineText style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("close")}</SingleLineText>
      </Pressable>
    </View>
  );
}

/** Zero-prop mobile overlay orchestrator reading state and callbacks directly from CanvasSessionContext & CanvasUiContext. */
export function MobileCanvasOverlays() {
  const session = useCanvasSession();
  const uiCtx = useCanvasUi();
  const ui = uiCtx.mobile!;
  const {
    theme,
    t,
    displayedView: current,
    workflow,
    activeBaseline,
    activeBaselineRecord,
    workingVersion,
    openDecisionCount,
    blockingDecisions,
    isReadOnly,
    artboards,
    pendingComments,
    agentId,
    sendDisabledReason,
    gateBusy,
    gateResult,
  } = session;

  return (
    <>
      {ui.showChrome && current ? (
        <>
          <MobileNavDrawer
            open={ui.drawerOpen}
            theme={theme}
            t={t}
            view={current}
            active={ui.mode}
            openDecisions={openDecisionCount}
            onClose={ui.onCloseDrawer}
            onSelectOverview={ui.onSelectOverview}
            onSelectArtboard={ui.onSelectArtboard}
            onSelectReport={ui.onSelectReport}
          />
          <MobileMoreMenu
            open={ui.menuOpen}
            theme={theme}
            title={t("more")}
            closeLabel={t("close")}
            actions={ui.moreActions}
            onClose={ui.onCloseMenu}
          />
        </>
      ) : null}

      <MobileHistoryDialog
        open={ui.historyOpen}
        theme={theme}
        t={t}
        workflow={ui.historyWorkflow}
        activeBaseline={ui.historyWorkflow?.activeBaseline ?? null}
        comments={ui.historyComments}
        revisions={ui.historyRevisions}
        viewingVersion={ui.viewingVersion}
        onSelectVersion={ui.onSelectVersion}
        onClose={ui.onCloseHistory}
      />

      <MobileConfirmDialog
        theme={theme}
        t={t}
        confirm={uiCtx.confirm}
        workflow={workflow ?? undefined}
        activeBaseline={activeBaseline}
        activeBaselineRecord={activeBaselineRecord}
        confirmVersion={workingVersion}
        blocking={blockingDecisions}
        busy={uiCtx.confirmBusy}
        error={uiCtx.confirmError}
        onClose={uiCtx.cancelConfirm}
        onCancel={uiCtx.cancelConfirm}
        onResolveDecisions={ui.onResolveDecisions}
        onConfirm={(kind) => uiCtx.executeConfirm(kind)}
      />

      <MobileCommentDraftOverlay
        theme={theme}
        t={t}
        draft={ui.draft}
        saving={ui.savingDraft}
        error={ui.draftError}
        onPickStep={ui.onPickStep}
        onClose={ui.onCloseDraft}
        onCancel={ui.onCancelDraft}
        onChangeText={ui.onChangeDraftText}
        onSubmit={ui.onSubmitDraft}
      />

      <MobileCommentDialog
        theme={theme}
        t={t}
        comment={ui.openComment}
        readOnly={isReadOnly}
        busy={ui.commentBusy}
        error={ui.commentError}
        onUpdate={ui.onUpdateComment}
        onDelete={ui.onDeleteComment}
        onClose={ui.onCloseComment}
      />

      <MobileGateResultDialog
        open={ui.gateOpen}
        theme={theme}
        t={t}
        result={gateResult}
        artboards={artboards}
        busy={gateBusy}
        onRerun={ui.onRerunGate}
        onAttachReport={ui.onAttachGateReport}
        onOpenReport={ui.onOpenGateReport}
        onLocateArtboard={ui.onSelectArtboard}
        onClose={ui.onCloseGate}
      />

      <MobilePendingCommentsSheet
        open={ui.commentsOpen}
        theme={theme}
        t={t}
        pendingComments={pendingComments}
        allComments={current?.comments ?? []}
        artboards={artboards}
        activeBoard={ui.activeBoard}
        openTotal={ui.openTotal}
        agentId={agentId}
        sendDisabledReason={sendDisabledReason}
        isReadOnly={isReadOnly}
        sending={ui.sendingComments}
        error={ui.commentsError}
        onClose={ui.onCloseComments}
        onLocate={ui.onLocateComment}
        onAddAnother={ui.onAddAnotherComment}
        onSend={ui.onSendPendingComments}
      />
    </>
  );
}
