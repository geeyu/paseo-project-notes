import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type {
  Anchor,
  Comment,
  CommentStatus,
  DesignBaseline,
  DesignDecision,
  DesignRevisionSnapshot,
  DesignWorkflowFile,
} from "../../shared/canvas/design";
import type { ArtboardView, DesignView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import {
  MOBILE_FONT as font,
  MobileCommentDialog,
  MobileCommentDraftOverlay,
  MobileConfirmDialog,
  MobileGateResultDialog,
  MobileHistoryDialog,
  MobilePendingCommentsSheet,
  type ConfirmKind,
} from "./mobile-dialogs";
import { MobileMoreMenu, MobileNavDrawer, type MobileMoreAction } from "./mobile-drawer";
import type { MobileCanvasMode } from "./mobile-overview";
import type { ViewMode } from "./mobile-page-canvas";
import { WEB_NOWRAP_TEXT } from "./shared-views";

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface BuildMobileMoreActionsParams {
  t: Translate;
  mode: MobileCanvasMode | null;
  activeBoard: ArtboardView | null;
  viewMode: ViewMode;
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

/** Builds the categorized mobile overflow menu (View / Review / Manage). */
export function buildMobileMoreActions(params: BuildMobileMoreActionsParams): MobileMoreAction[] {
  const { t, mode, activeBoard, viewMode, grayscale, motionSlow, motionReduced, gateBusy, gateResult, hasManifest, isReadOnly, workflow, starter, actionBusy, publishing, refreshing } = params;
  const actions: MobileMoreAction[] = [];
  const sectionView = t("mobileSectionView");
  const sectionReview = t("mobileSectionReview");
  const sectionManage = t("mobileSectionManage");

  const isInteractiveArtboard = mode?.kind === "artboard" && activeBoard?.kind !== "image";

  if (mode?.kind === "artboard") {
    if (isInteractiveArtboard) {
      actions.push({
        key: "view-phone",
        section: sectionView,
        label: viewMode === "phone" ? `${t("menuViewPhone")} ✓` : t("menuViewPhone"),
        hint: activeBoard?.height != null ? t("mobileFixedWidthHint") : undefined,
        icon: "Smartphone",
        onPress: () => params.onSwitchViewMode("phone"),
      });
      actions.push({
        key: "view-desktop",
        section: sectionView,
        label: viewMode === "desktop" ? `${t("menuViewDesktop")} ✓` : t("menuViewDesktop"),
        icon: "Layers",
        onPress: () => params.onSwitchViewMode("desktop"),
      });
    }
    actions.push({
      key: "toggle-grayscale",
      section: sectionView,
      label: grayscale ? t("menuGrayscaleOff") : t("menuGrayscaleOn"),
      icon: "Contrast",
      onPress: params.onToggleGrayscale,
    });
    if (isInteractiveArtboard) {
      actions.push({
        key: "toggle-motion-slow",
        section: sectionView,
        label: motionSlow ? `${t("motionSlowRate")} · 0.25× ✓` : `${t("motionSlowRate")} · 0.25×`,
        icon: "Play",
        onPress: params.onToggleMotionSlow,
      });
      actions.push({
        key: "toggle-motion-reduced",
        section: sectionView,
        label: motionReduced ? `${t("motionReduced")} ✓` : t("motionReduced"),
        icon: "EyeOff",
        onPress: params.onToggleMotionReduced,
      });
    }
  }

  actions.push({
    key: "review-stream",
    section: sectionReview,
    label: t("streamTitle"),
    icon: "MessageSquareText",
    onPress: params.onOpenComments,
  });
  actions.push({
    key: "run-gate",
    section: sectionReview,
    label: gateBusy ? t("gateRunning") : gateResult ? t("gateViewResult") : t("desktopGateShort"),
    hint: gateResult ? (gateResult.summary || t("gateCleanSummary")) : undefined,
    icon: gateResult ? "FileCheck2" : "ShieldCheck",
    disabled: gateBusy || !hasManifest,
    onPress: gateResult ? params.onOpenGateResult : params.onRunGate,
  });
  actions.push({
    key: "history",
    section: sectionReview,
    label: t("menuHistory"),
    icon: "History",
    onPress: params.onOpenHistory,
  });
  if (!isReadOnly && workflow?.state === "drafting" && starter) {
    actions.push({
      key: "confirm-design",
      section: sectionReview,
      label: t("actionConfirmDesign"),
      icon: "Check",
      disabled: actionBusy !== null,
      onPress: params.onConfirmApprove,
    });
  }
  if (!isReadOnly && (workflow?.state === "approved" || workflow?.state === "implementing" || workflow?.state === "delivered")) {
    actions.push({
      key: "start-revision",
      section: sectionReview,
      label: t("menuStartRevision"),
      icon: "PenLine",
      disabled: actionBusy !== null,
      onPress: params.onStartRevision,
    });
  }
  if (!isReadOnly && workflow?.state === "revising") {
    actions.push({
      key: "discard-revision",
      section: sectionReview,
      label: t("menuDiscardRevision"),
      icon: "RotateCcw",
      tone: "danger",
      disabled: actionBusy !== null,
      onPress: params.onConfirmDiscard,
    });
  }

  const bottomBarIsShare = mode?.kind === "report" || isReadOnly || workflow?.state === "delivered";
  if (hasManifest && mode?.kind !== "report") {
    actions.push({
      key: "publish-demo",
      section: sectionManage,
      label: t("demoCopyLink"),
      icon: "Play",
      disabled: publishing,
      onPress: params.onDeliverDemo,
    });
  }
  if (!bottomBarIsShare) {
    actions.push({
      key: "publish",
      section: sectionManage,
      label: t("menuPublish"),
      icon: "Link",
      disabled: publishing || !hasManifest,
      onPress: params.onDeliver,
    });
  }
  if (params.onSwitchDesign) {
    actions.push({ key: "switch-design", section: sectionManage, label: t("menuSwitchDesign"), icon: "Layers", onPress: params.onSwitchDesign });
  }
  if (params.onRenameDesign) {
    actions.push({ key: "rename-design", section: sectionManage, label: t("renameDesign"), icon: "Pencil", onPress: params.onRenameDesign });
  }
  actions.push({
    key: "refresh",
    section: sectionManage,
    label: t("menuRefresh"),
    icon: "RefreshCw",
    disabled: refreshing,
    onPress: params.onRefresh,
  });
  if (params.onOpenLibrary) {
    actions.push({ key: "library", section: sectionManage, label: t("menuOpenLibrary"), icon: "Library", onPress: params.onOpenLibrary });
  }
  return actions;
}

export function MobileImmersivePill({
  theme,
  t,
  pagePosition,
  isFitted,
  zoomLabel,
  onToggleFit,
  onExit,
}: {
  theme: PluginTheme;
  t: Translate;
  pagePosition: string | null;
  isFitted: boolean;
  zoomLabel: string;
  onToggleFit(): void;
  onExit(): void;
}) {
  const { colors } = theme;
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
      {pagePosition ? (
        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foregroundMuted, fontSize: font.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {pagePosition}
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={isFitted ? t("mobileZoomActual") : t("mobileZoomFit")}
        hitSlop={4}
        onPress={onToggleFit}
        style={({ pressed }) => ({
          flexShrink: 0,
          minHeight: 32,
          paddingHorizontal: 8,
          borderRadius: 14,
          backgroundColor: pressed ? colors.surface2 : colors.surface0,
          alignItems: "center",
          justifyContent: "center",
        })}
      >
        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: font.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {zoomLabel}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("mobileImmersiveExit")}
        hitSlop={4}
        onPress={onExit}
        style={({ pressed }) => ({
          flexShrink: 0,
          minHeight: 32,
          paddingHorizontal: 10,
          borderRadius: 14,
          backgroundColor: colors.accent,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          opacity: pressed ? 0.8 : 1,
        })}
      >
        <Icon name="Minimize2" size={13} color={colors.accentForeground} />
        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.accentForeground, fontSize: font.meta, fontWeight: "600" }}>
          {t("mobileImmersiveExit")}
        </Text>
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
    <View style={{ pointerEvents: "box-none", position: "absolute", left: 12, right: 12, bottom: 96, zIndex: 90, elevation: 12 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("inlineNotice")}
        onPress={onDismiss}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor:
            notice.variant === "error"
              ? colors.statusDanger
              : notice.variant === "warning"
                ? colors.statusWarning
                : colors.statusSuccess,
          backgroundColor: colors.surface2,
          shadowColor: "#000",
          shadowOpacity: 0.18,
          shadowRadius: 8,
          shadowOffset: { width: 0, height: 2 },
        }}
      >
        <Text style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: font.small, fontWeight: "600" }}>
          {notice.message}
        </Text>
        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foregroundMuted, fontSize: font.meta }}>
          {t("close")}
        </Text>
      </Pressable>
    </View>
  );
}

export interface MobileCanvasOverlaysProps {
  theme: PluginTheme;
  t: Translate;
  showChrome: boolean;
  current: DesignView | null;
  mode: MobileCanvasMode | null;
  openDecisionCount: number;
  drawerOpen: boolean;
  menuOpen: boolean;
  moreActions: MobileMoreAction[];
  historyOpen: boolean;
  historyWorkflow: DesignWorkflowFile | undefined;
  historyComments: readonly Comment[];
  historyRevisions: readonly DesignRevisionSnapshot[];
  viewingVersion: string | null;
  confirm: ConfirmKind | null;
  workflow: DesignWorkflowFile | undefined;
  activeBaseline: string | null;
  activeBaselineRecord: DesignBaseline | null;
  confirmVersion: string;
  blocking: DesignDecision[];
  confirmBusy: boolean;
  confirmError: string | null;
  draft: { text: string; anchor: Anchor; canExpand?: boolean; canShrink?: boolean } | null;
  savingDraft: boolean;
  draftError: string | null;
  openComment: Comment | null;
  isReadOnly: boolean;
  commentBusy: boolean;
  commentError: string | null;
  gateOpen: boolean;
  gateResult: RunDesignGateOutput | null;
  artboards: ArtboardView[];
  gateBusy: boolean;
  commentsOpen: boolean;
  pendingComments: Comment[];
  activeBoard: ArtboardView | null;
  openTotal: number;
  agentId: string | null;
  sendDisabledReason: string | null;
  sendingComments: boolean;
  commentsError: string | null;
  onCloseDrawer(): void;
  onSelectOverview(): void;
  onSelectArtboard(id: string): void;
  onSelectReport(id: string): void;
  onCloseMenu(): void;
  onSelectVersion(version: string | null): void;
  onCloseHistory(): void;
  onCloseConfirm(): void;
  onCancelConfirm(): void;
  onResolveDecisions(): void;
  onConfirmAction(kind: ConfirmKind): void;
  onPickStep(delta: 1 | -1): void;
  onCloseDraft(): void;
  onCancelDraft(): void;
  onChangeDraftText(text: string): void;
  onSubmitDraft(): void;
  onUpdateComment(id: string, patch: { body?: string; status?: CommentStatus }): Promise<boolean>;
  onDeleteComment(id: string): Promise<void>;
  onCloseComment(): void;
  onRerunGate(): void;
  onAttachGateReport?(): void;
  onOpenGateReport(reportId: string): void;
  onCloseGate(): void;
  onCloseComments(): void;
  onLocateComment(comment: Comment): void;
  onAddAnotherComment(): void;
  onSendPendingComments(): void;
}

export function MobileCanvasOverlays(props: MobileCanvasOverlaysProps) {
  const { theme, t } = props;
  return (
    <>
      {props.showChrome && props.current ? (
        <>
          <MobileNavDrawer
            open={props.drawerOpen}
            theme={theme}
            t={t}
            view={props.current}
            active={props.mode}
            openDecisions={props.openDecisionCount}
            onClose={props.onCloseDrawer}
            onSelectOverview={props.onSelectOverview}
            onSelectArtboard={props.onSelectArtboard}
            onSelectReport={props.onSelectReport}
          />
          <MobileMoreMenu
            open={props.menuOpen}
            theme={theme}
            title={t("more")}
            closeLabel={t("close")}
            actions={props.moreActions}
            onClose={props.onCloseMenu}
          />
        </>
      ) : null}

      <MobileHistoryDialog
        open={props.historyOpen}
        theme={theme}
        t={t}
        workflow={props.historyWorkflow}
        activeBaseline={props.historyWorkflow?.activeBaseline ?? null}
        comments={props.historyComments}
        revisions={props.historyRevisions}
        viewingVersion={props.viewingVersion}
        onSelectVersion={props.onSelectVersion}
        onClose={props.onCloseHistory}
      />

      <MobileConfirmDialog
        theme={theme}
        t={t}
        confirm={props.confirm}
        workflow={props.workflow}
        activeBaseline={props.activeBaseline}
        activeBaselineRecord={props.activeBaselineRecord}
        confirmVersion={props.confirmVersion}
        blocking={props.blocking}
        busy={props.confirmBusy}
        error={props.confirmError}
        onClose={props.onCloseConfirm}
        onCancel={props.onCancelConfirm}
        onResolveDecisions={props.onResolveDecisions}
        onConfirm={props.onConfirmAction}
      />

      <MobileCommentDraftOverlay
        theme={theme}
        t={t}
        draft={props.draft}
        saving={props.savingDraft}
        error={props.draftError}
        onPickStep={props.onPickStep}
        onClose={props.onCloseDraft}
        onCancel={props.onCancelDraft}
        onChangeText={props.onChangeDraftText}
        onSubmit={props.onSubmitDraft}
      />

      <MobileCommentDialog
        theme={theme}
        t={t}
        comment={props.openComment}
        readOnly={props.isReadOnly}
        busy={props.commentBusy}
        error={props.commentError}
        onUpdate={props.onUpdateComment}
        onDelete={props.onDeleteComment}
        onClose={props.onCloseComment}
      />

      <MobileGateResultDialog
        open={props.gateOpen}
        theme={theme}
        t={t}
        result={props.gateResult}
        artboards={props.artboards}
        busy={props.gateBusy}
        onRerun={props.onRerunGate}
        onAttachReport={props.onAttachGateReport}
        onOpenReport={props.onOpenGateReport}
        onLocateArtboard={props.onSelectArtboard}
        onClose={props.onCloseGate}
      />

      <MobilePendingCommentsSheet
        open={props.commentsOpen}
        theme={theme}
        t={t}
        pendingComments={props.pendingComments}
        allComments={props.current?.comments ?? []}
        artboards={props.artboards}
        activeBoard={props.activeBoard}
        openTotal={props.openTotal}
        agentId={props.agentId}
        sendDisabledReason={props.sendDisabledReason}
        isReadOnly={props.isReadOnly}
        sending={props.sendingComments}
        error={props.commentsError}
        onClose={props.onCloseComments}
        onLocate={props.onLocateComment}
        onAddAnother={props.onAddAnotherComment}
        onSend={props.onSendPendingComments}
      />
    </>
  );
}
