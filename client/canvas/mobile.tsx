import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, SafeAreaView, Text, View } from "react-native";
import { deriveVersionTree, type Comment } from "../../shared/canvas/design";
import { getReport } from "../../shared/canvas/rpc";
import { COMPARE_OPACITIES, groupRevisionRounds, isRevisionSnapshotId } from "../../shared/canvas/view";
import { fontSize, space } from "../kit";
import {
  CanvasSessionProvider,
  CanvasUiProvider,
  type CanvasSessionContextValue,
  type CanvasUiContextValue,
} from "./canvas-context";
import { useMobileCanvasActions } from "./mobile-actions";
import { MobileBottomBar } from "./mobile-bottom-bar";
import {
  buildMobileMoreActions,
  MobileCanvasOverlays,
  MobileImmersivePill,
  MobileInlineNotice,
  MobileTopBar,
} from "./mobile-chrome";
import {
  groupArtboardsByStage,
  MobileOverview,
} from "./mobile-overview";
import { PageCanvas } from "./mobile-page-canvas";
import {
  MobileAnnotateOffHint,
  MobileEmptyState,
  MobileHistoryBanner,
  MobileNotice,
  MobilePublishedBanner,
  MobileSkeleton,
} from "./mobile-parts";
import { MobileReport } from "./mobile-report";
import { useMobileCanvasViewport } from "./mobile-viewport";
import type { CallRpc } from "./types";
import { resolveCanvasHostId } from "./use-design-session";
import { useMobileDesign } from "./use-mobile-design";

/**
 * The design as a phone shows it: one compact top bar, switchable overview/artboard/report
 * body and a fixed three-slot bottom bar. Reading, annotating and workflow actions are all
 * available here; tweaks and element moves stay on the desktop and web canvas.
 */
export interface MobileCanvasPanelProps {
  theme: PluginTheme;
  /** Host identifier for TanStack Query cache isolation (defaults to `"default"`). */
  hostId?: string;
  /** Synthetic workspace id resolved by the fused plugin server: pn:key:<key> or pn:snap:<key>. */
  workspaceId: string;
  /** The design the page opened on. */
  initialSlug: string | null;
  /** An attached report to open straight away (from a task detail's report row). */
  initialReportId?: string | null;
  /** An artboard to open straight away (from a task detail's stage pill). */
  initialArtboardId?: string | null;
  /** True for archived snapshots; defaults to the snapshot workspace prefix. */
  readOnly?: boolean;
  /** The agent of the design's newest launch; null for snapshots or archived tasks. */
  agentId: string | null;
  /** Why comments cannot be sent (a snapshot with no live agent); null when they can. */
  sendDisabledReason: string | null;
  /** Opens the chat of an agent (for a new design started from the empty state or a running development page). */
  openAgent?(agentId: string): void;
  /** Closes the container (the top-left button); without it the button returns to the overview. */
  onClose?(): void;
  /** RPC caller supplied by the host. */
  rpc: CallRpc;
  /** Starts an implementation page for a confirmed design (wired to the host canvas handoff). */
  onStartImplementation?(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
  /** Opens the design library from the overflow menu when the host supports it. */
  onOpenLibrary?(): void;
  /** Opens the nearby-designs switcher from the overflow menu when other designs exist. */
  onSwitchDesign?(): void;
  /** Renames the open design from the overflow menu. */
  onRenameDesign?(): void;
  t(key: string, values?: Record<string, string | number>): string;
}

export function MobileCanvasPanel(props: MobileCanvasPanelProps) {
  return <MobileCanvasPanelBody {...props} callRpc={props.rpc} />;
}

function MobileCanvasPanelBody({
  theme,
  hostId,
  workspaceId,
  initialSlug,
  initialReportId,
  initialArtboardId,
  readOnly,
  agentId,
  sendDisabledReason,
  openAgent,
  onClose,
  onStartImplementation,
  onOpenLibrary,
  onSwitchDesign,
  onRenameDesign,
  t,
  callRpc,
}: MobileCanvasPanelProps & { callRpc: CallRpc }) {
  const colors = theme.colors;
  const resolvedHostId = resolveCanvasHostId(hostId);
  const paseo = usePaseo();
  const toast = useToast();
  const [inlineNotice, setInlineNotice] = useState<{ variant: "success" | "warning" | "error"; message: string } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = useCallback((variant: "success" | "warning" | "error", message: string) => {
    setInlineNotice({ variant, message });
    clearTimeout(noticeTimer.current ?? undefined);
    noticeTimer.current = setTimeout(() => setInlineNotice(null), 3000);
  }, []);

  const [menuOpen, setMenuOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const [viewingVersion, setViewingVersion] = useState<string | null>(null);
  const [annotate, setAnnotate] = useState(false);
  const [annotateOffHint, setAnnotateOffHint] = useState(false);
  const annotateOffTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const baseReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");

  const {
    session,
    designs,
    listError,
    designError,
    refreshing,
    refresh,
    liveView,
    baselineLoading,
    activeSlug,
    activeSlugRef,
    current,
    artboards,
    workflow,
    starter,
    mode,
    setMode,
    activeBoard,
    reportMeta,
  } = useMobileDesign({
    hostId: resolvedHostId,
    callRpc,
    workspaceId,
    initialSlug,
    initialReportId,
    initialArtboardId,
    baselineVersion: viewingVersion,
    readOnly: baseReadOnly,
    onRemoteUpdate: () => notify("success", t("mobileUpdateArrived")),
    onBaselineError: (message) => {
      setViewingVersion(null);
      const text = t("desktopBaselineLoadFailed", { error: message });
      toast.error(text);
      notify("error", text);
    },
  });

  useEffect(() => () => clearTimeout(annotateOffTimer.current ?? undefined), []);
  useEffect(() => () => clearTimeout(noticeTimer.current ?? undefined), []);

  function toggleAnnotate() {
    clearTimeout(annotateOffTimer.current ?? undefined);
    annotateOffTimer.current = null;
    if (annotate) {
      setAnnotate(false);
      setAnnotateOffHint(true);
      annotateOffTimer.current = setTimeout(() => setAnnotateOffHint(false), 2500);
    } else {
      setImmersive(false);
      setAnnotate(true);
      setAnnotateOffHint(false);
    }
  }

  useEffect(() => {
    setImmersive(false);
    setViewingVersion(null);
    setAnnotate(false);
    setAnnotateOffHint(false);
    setDrawerOpen(false);
    setMenuOpen(false);
    setHistoryOpen(false);
  }, [activeSlug]);

  const isReadOnly = baseReadOnly || viewingVersion !== null;
  const openTotal = useMemo(() => (current?.comments ?? []).filter((comment) => comment.status === "pending").length, [current]);
  const pendingComments = useMemo(
    () =>
      (current?.comments ?? [])
        .filter((comment) => comment.status === "pending")
        .sort((a, b) => a.number - b.number),
    [current],
  );
  const compareBoard = useMemo(
    () =>
      activeBoard && activeBoard.kind !== "image"
        ? artboards.find((candidate) => candidate.kind === "image" && candidate.pairWith === activeBoard.id) ?? null
        : null,
    [activeBoard, artboards],
  );
  const boardComments = useMemo(
    () => (current?.comments ?? []).filter((comment) => comment.anchor.artboardId === activeBoard?.id),
    [current, activeBoard],
  );
  const summary = designs?.find((design) => design.slug === activeSlug) ?? null;
  const title = current?.manifest?.title ?? summary?.title ?? null;

  useEffect(() => {
    if (activeBoard?.kind === "image") setAnnotate(false);
  }, [activeBoard?.id, activeBoard?.kind]);

  useEffect(() => {
    if (mode?.kind !== "artboard") setImmersive(false);
  }, [mode?.kind]);

  const openOverview = useCallback(() => {
    setImmersive(false);
    setAnnotate(false);
    setMode({ kind: "overview" });
  }, [setMode]);

  const openArtboard = useCallback(
    (id: string) => {
      setAnnotate(false);
      setMode({ kind: "artboard", id });
    },
    [setMode],
  );

  const openReport = useCallback(
    (id: string) => {
      setImmersive(false);
      setAnnotate(false);
      setMode({ kind: "report", id });
    },
    [setMode],
  );

  const orderedArtboards = useMemo(() => {
    if (!current) return [];
    const { groups, other } = groupArtboardsByStage(current.stages, current.artboards);
    return [...groups.flatMap((group) => group.artboards), ...other];
  }, [current]);

  const stepArtboard = useCallback(
    (delta: -1 | 1) => {
      if (!activeBoard) return;
      const index = orderedArtboards.findIndex((board) => board.id === activeBoard.id);
      if (index < 0) return;
      const next = orderedArtboards[index + delta];
      if (next) openArtboard(next.id);
    },
    [activeBoard, openArtboard, orderedArtboards],
  );

  const go = useCallback(
    (index: number) => {
      const target = artboards[index];
      if (target) openArtboard(target.id);
    },
    [artboards, openArtboard],
  );

  const actionsRef = useRef<ReturnType<typeof useMobileCanvasActions> | null>(null);

  const toggleImmersiveFromCanvas = useCallback(() => {
    const a = actionsRef.current;
    if (annotate || a?.draft || a?.openComment || drawerOpen || menuOpen || a?.commentsOpen || historyOpen || a?.gateOpen || a?.confirm) return;
    if (mode?.kind !== "artboard") return;
    setImmersive((prev) => !prev);
  }, [annotate, drawerOpen, historyOpen, menuOpen, mode?.kind]);

  const viewport = useMobileCanvasViewport({
    activeSlug,
    viewingVersion,
    manifest: current?.manifest ?? null,
    artboards,
    activeBoard,
    annotate,
    onNavigateIndex: go,
    onStepArtboard: stepArtboard,
    onTapStage: toggleImmersiveFromCanvas,
    onPickElement: ({ artboardId, anchor, canExpand, canShrink }) => {
      actionsRef.current?.setDraft((previous) => ({
        text: previous && previous.anchor.artboardId === artboardId ? previous.text : "",
        anchor,
        canExpand,
        canShrink,
      }));
      actionsRef.current?.setDraftError(null);
    },
    onWarn: (message) => toast.show(message, { variant: "warning" }),
    t,
  });

  const actions = useMobileCanvasActions({
    hostId: resolvedHostId,
    callRpc,
    paseo,
    toast,
    notify,
    workspaceId,
    activeSlug,
    activeSlugRef,
    session,
    current,
    isReadOnly,
    activeBoard,
    pendingComments,
    agentId,
    sendDisabledReason,
    postCommand: viewport.postCommand,
    openAgent,
    onClose,
    onStartImplementation,
    t,
  });
  actionsRef.current = actions;
  const ctrl = actions.controller;

  const locateComment = useCallback(
    (comment: Comment) => {
      const target = artboards.find((candidate) => candidate.id === comment.anchor.artboardId);
      actionsRef.current?.setCommentsOpen(false);
      if (target) openArtboard(target.id);
    },
    [artboards, openArtboard],
  );

  const addAnotherComment = useCallback(() => {
    if (!activeBoard || activeBoard.kind === "image" || isReadOnly) return;
    setAnnotate(true);
    actionsRef.current?.setCommentsOpen(false);
    actionsRef.current?.setCommentsError(null);
  }, [activeBoard, isReadOnly]);

  const showChrome = Boolean(current?.manifest && !listError && !designError && designs && designs.length > 0);
  useEffect(() => {
    if (!showChrome || !current) setMenuOpen(false);
  }, [showChrome, current]);
  const isImmersive = immersive && mode?.kind === "artboard" && Boolean(activeBoard);
  const bottomBarVisible = !isImmersive && showChrome && Boolean(workflow);
  const activeOrder = activeBoard ? orderedArtboards.findIndex((artboard) => artboard.id === activeBoard.id) : -1;
  const pagePosition = activeBoard ? `${Math.max(0, activeOrder) + 1}/${Math.max(1, orderedArtboards.length)}` : null;

  function pager() {
    const artboard = activeBoard;
    const currentScale = artboard ? (viewport.pageScales.current[viewport.scaleKey(artboard)] ?? viewport.defaultScaleFor(artboard)) : 1;
    const currentFit = artboard ? viewport.fitFor(artboard) : 1;
    const isFitted = currentFit < 1 && Math.abs(currentScale - currentFit) < 0.02;
    const immersiveZoomLabel =
      currentFit < 1
        ? isFitted
          ? t("mobileZoomFit")
          : Math.abs(currentScale - 1) < 0.02
            ? t("mobileZoomActual")
            : `${Math.round(currentScale * 100)}%`
        : Math.abs(currentScale - 1) < 0.02
          ? t("mobileZoomActual")
          : `${Math.round(currentScale * 100)}%`;

    return (
      <View style={{ flex: 1 }}>
        <View
          style={{ flex: 1 }}
          onLayout={(event) => {
            const width = Math.round(event.nativeEvent.layout.width);
            const height = Math.round(event.nativeEvent.layout.height);
            if (width > 0 && width !== viewport.canvasWidth) viewport.setCanvasWidth(width);
            if (height > 0 && height !== viewport.canvasHeight) viewport.setCanvasHeight(height);
          }}
        >
          {artboard ? (
            <PageCanvas
              artboard={artboard}
              html={artboard.html === null ? null : viewport.documentFor(artboard)}
              viewport={{ width: viewport.viewWidth, height: viewport.viewHeight }}
              viewMode={viewport.viewMode}
              isViewModeLocked={viewport.isViewModeLocked}
              gesturing={viewport.gesturing}
              grayscale={viewport.grayscale}
              immersive={isImmersive}
              measuredHeight={viewport.heights[viewport.heightKey(artboard)]}
              zoom={viewport.pageScales.current[viewport.scaleKey(artboard)]}
              pan={viewport.pagePans.current[viewport.scaleKey(artboard)] ?? { x: 0, y: 0 }}
              annotate={annotate && artboard.kind !== "image"}
              pins={boardComments}
              compare={
                compareBoard?.image ? { source: compareBoard.image, opacity: COMPARE_OPACITIES[viewport.compareStep] ?? 0 } : null
              }
              onCycleCompare={
                compareBoard?.image
                  ? () => viewport.setCompareStep((step) => (step + 1) % COMPARE_OPACITIES.length)
                  : undefined
              }
              onOpenComment={actions.setOpenComment}
              fit={currentFit}
              minZoom={viewport.minZoomFor(artboard)}
              onScale={(scale, center) => viewport.sendScale(artboard, scale, center)}
              onZoomIn={() => viewport.zoomIn(artboard)}
              onZoomOut={() => viewport.zoomOut(artboard)}
              onZoomReset={() => viewport.zoomReset(artboard)}
              onToggleViewMode={artboard.kind !== "image" ? viewport.toggleViewMode : undefined}
              pageIndex={Math.max(0, activeOrder)}
              pageTotal={orderedArtboards.length}
              showPager={!bottomBarVisible}
              onTapStage={toggleImmersiveFromCanvas}
              onSwipeStage={stepArtboard}
              onRefresh={() => void refresh()}
              onMessage={(message) => viewport.handleMessage(artboard, message)}
              onFrame={(handle) => {
                if (handle) viewport.frames.current.set(artboard.id, handle);
                else viewport.frames.current.delete(artboard.id);
              }}
              controlRef={viewport.canvasControl}
              theme={theme}
              colors={colors}
              size={fontSize}
              labels={{
                pageMissing: t("pageMissing"),
                retry: t("retry"),
                annotateHint: t("annotateHint"),
                commentPin: (number) => t("commentPin", { number }),
                zoomFit: t("mobileZoomFit"),
                zoomActual: t("mobileZoomActual"),
                zoomReset: t("mobileZoomReset"),
                zoomIn: t("mobileZoomIn"),
                zoomOut: t("mobileZoomOut"),
                modePhone: t("mobileCapsulePhone"),
                modeDesktop: t("mobileCapsuleDesktop"),
                switchToPhone: t("mobileSwitchToPhone"),
                switchToDesktop: t("mobileSwitchToDesktop"),
                prevPage: t("mobileCapsulePrev"),
                nextPage: t("mobileCapsuleNext"),
                compareOff: t("mobileCompareOff"),
                compareLabel: (pct) => t("mobileCompareLabel", { pct }),
              }}
            />
          ) : null}
        </View>
        {isImmersive ? (
          <MobileImmersivePill
            theme={theme}
            t={t}
            pagePosition={pagePosition}
            pageIndex={Math.max(0, activeOrder)}
            pageTotal={orderedArtboards.length}
            onStepPage={stepArtboard}
            isFitted={isFitted}
            zoomLabel={immersiveZoomLabel}
            onToggleFit={() => viewport.canvasControl.current?.toggleFit()}
            onExit={() => setImmersive(false)}
          />
        ) : null}
      </View>
    );
  }

  function overviewView() {
    if (!current) return null;
    return (
      <MobileOverview
        theme={theme}
        view={current}
        readOnly={isReadOnly}
        readOnlyReason={isReadOnly ? sendDisabledReason : null}
        t={t}
        onOpenArtboard={openArtboard}
        onOpenStage={(stageId) => {
          const entry = groupArtboardsByStage(current.stages, current.artboards).groups.find((group) => group.stage.id === stageId);
          const first = entry?.artboards[0];
          if (first) openArtboard(first.id);
        }}
        onOpenReport={openReport}
        onOpenChanges={() => setHistoryOpen(true)}
        onResolveDecision={actions.resolveDecisionRpc}
        actionBusy={actions.actionBusy}
        onReopenDecision={actions.reopenDecision}
        onUndoReconcile={actions.undoReconcile}
      />
    );
  }

  function reportView() {
    if (!reportMeta || !activeSlug) {
      return <MobileNotice theme={theme} t={t} text={t("reportMissing")} retry onRetry={() => void refresh()} />;
    }
    return (
      <MobileReport
        key={`${reportMeta.id}:${reportMeta.updatedAt}`}
        theme={theme}
        meta={reportMeta}
        artboards={artboards}
        load={() => callRpc(getReport, { workspaceId, slug: activeSlug, reportId: reportMeta.id })}
        t={t}
      />
    );
  }

  const directoryTitle =
    mode?.kind === "report"
      ? t("directoryReport")
      : mode?.kind === "artboard" && pagePosition
        ? pagePosition
        : t("directoryOverview");
  const showCatalogWord = viewport.canvasWidth <= 0 || viewport.canvasWidth >= 440;
  const historyWorkflow = liveView?.workflow ?? workflow;
  const historyComments = liveView?.comments ?? current?.comments ?? [];
  const historyRevisions = liveView?.revisions ?? current?.revisions ?? [];
  const viewingVersionLabel = useMemo(() => {
    if (!viewingVersion) return null;
    const matchedNode = deriveVersionTree(historyWorkflow).versions.find(
      (node) => node.id === viewingVersion || node.label === viewingVersion,
    );
    if (matchedNode) return matchedNode.label;
    if (isRevisionSnapshotId(viewingVersion)) {
      const rounds = groupRevisionRounds(historyComments, historyRevisions);
      const matched = rounds.find((round) => round.snapshot?.id === viewingVersion);
      if (matched) return t("desktopHistoryRoundTitle", { round: matched.round });
    }
    return viewingVersion;
  }, [historyComments, historyRevisions, historyWorkflow, t, viewingVersion]);

  const moreActions = useMemo(
    () =>
      buildMobileMoreActions({
        t,
        mode,
        activeBoard,
        viewMode: viewport.viewMode,
        isViewModeLocked: viewport.isViewModeLocked,
        grayscale: viewport.grayscale,
        motionSlow: viewport.motionSlow,
        motionReduced: viewport.motionReduced,
        gateBusy: actions.gateBusy,
        gateResult: actions.gateResult,
        hasManifest: Boolean(current?.manifest),
        isReadOnly,
        workflow,
        starter,
        actionBusy: actions.actionBusy,
        publishing: actions.publishing,
        refreshing,
        onSwitchViewMode: viewport.setViewMode,
        onResetViewModeAuto: viewport.resetViewModeAuto,
        onToggleGrayscale: () => viewport.setGrayscale((prev) => !prev),
        onToggleMotionSlow: () => {
          viewport.setMotionReduced(false);
          viewport.setMotionSlow((prev) => !prev);
        },
        onToggleMotionReduced: () => viewport.setMotionReduced((prev) => !prev),
        onOpenComments: () => {
          actionsRef.current?.setCommentsError(null);
          actionsRef.current?.setCommentsOpen(true);
        },
        onRunGate: () => void actionsRef.current?.runMobileGate(false),
        onOpenGateResult: () => actionsRef.current?.setGateOpen(true),
        onOpenHistory: () => setHistoryOpen(true),
        onConfirmApprove: () => {
          actionsRef.current?.setConfirmError(null);
          actionsRef.current?.setConfirm("approve");
        },
        onStartRevision: () => void actionsRef.current?.runStartRevision(),
        onConfirmDiscard: () => {
          actionsRef.current?.setConfirmError(null);
          actionsRef.current?.setConfirm("discard");
        },
        onDeliverDemo: () => void actionsRef.current?.publishTarget(true),
        onDeliver: () => void actionsRef.current?.publishTarget(false),
        onSwitchDesign,
        onRenameDesign,
        onRefresh: () => void refresh(),
        onOpenLibrary,
      }),
    [
      t, mode, activeBoard, viewport.viewMode, viewport.isViewModeLocked, viewport.grayscale, viewport.motionSlow,
      viewport.motionReduced, viewport.setViewMode, viewport.resetViewModeAuto, viewport.setGrayscale,
      viewport.setMotionReduced, viewport.setMotionSlow, actions.gateBusy, actions.gateResult,
      actions.actionBusy, actions.publishing, current?.manifest,
      isReadOnly, workflow, starter, refreshing, onSwitchDesign, onRenameDesign,
      refresh, onOpenLibrary,
    ],
  );

  const resolvedTitle = title ?? t("panelTitle");

  const sessionContextValue = useMemo<CanvasSessionContextValue>(
    () => ({
      theme,
      t,
      hostId: resolvedHostId,
      workspaceId,
      slug: activeSlug,
      title: resolvedTitle,
      callRpc,
      isReadOnly,
      agentId,
      sendDisabledReason,
      view: liveView,
      displayedView: current,
      workflow: ctrl.workflow,
      manifest: ctrl.manifest,
      artboards,
      stages: current?.stages ?? [],
      reports: current?.reports ?? [],
      devAgents: ctrl.devAgents,
      starter,
      activeBaseline: ctrl.activeBaseline,
      activeBaselineRecord: ctrl.activeBaselineRecord,
      workingVersion: ctrl.workingVersion,
      availableBaselines: ctrl.availableBaselines,
      groups: ctrl.groups,
      other: ctrl.other,
      openDecisions: ctrl.decisionSummary.openDecisions,
      openDecisionCount: ctrl.decisionSummary.openCount,
      blockingDecisions: ctrl.decisionSummary.blockingDecisions,
      openByArtboard: ctrl.openByArtboard,
      openComments: ctrl.openComments,
      pendingComments,
      resolvedComments: ctrl.resolvedComments,
      revisionRounds: ctrl.revisionRounds,
      snapshotRounds: ctrl.snapshotRounds,
      needsSync: ctrl.needsSync,
      statusLabel: ctrl.statusLabel,
      statusTone: ctrl.statusTone,
      primaryAction: ctrl.primaryAction,
      sessionState: {
        isPending: session.isPending,
        isError: session.isError,
        error: session.error,
        isVersionPending: session.isVersionPending,
        isVersionError: session.isVersionError,
        versionError: session.versionError,
      },
      actionBusy: actions.actionBusy,
      actionError: ctrl.actionError,
      gateBusy: actions.gateBusy,
      gateResult: actions.gateResult,
      resolveDecision: actions.resolveDecisionRpc,
      reopenDecision: actions.reopenDecision,
      undoReconcile: actions.undoReconcile,
    }),
    [
      theme, t, resolvedHostId, workspaceId, activeSlug, resolvedTitle, callRpc, isReadOnly,
      agentId, sendDisabledReason, liveView, current, ctrl.workflow, ctrl.manifest, artboards,
      ctrl.devAgents, starter, ctrl.activeBaseline, ctrl.activeBaselineRecord, ctrl.workingVersion,
      ctrl.availableBaselines, ctrl.groups, ctrl.other, ctrl.decisionSummary.openDecisions,
      ctrl.decisionSummary.openCount, ctrl.decisionSummary.blockingDecisions, ctrl.openByArtboard,
      ctrl.openComments, pendingComments, ctrl.resolvedComments, ctrl.revisionRounds,
      ctrl.snapshotRounds, ctrl.needsSync, ctrl.statusLabel, ctrl.statusTone, ctrl.primaryAction,
      session.isPending, session.isError, session.error, session.isVersionPending,
      session.isVersionError, session.versionError, actions.actionBusy, ctrl.actionError,
      actions.gateBusy, actions.gateResult, actions.resolveDecisionRpc, actions.reopenDecision,
      actions.undoReconcile,
    ],
  );

  const uiContextValue = useMemo<CanvasUiContextValue>(
    () => ({
      confirm: actions.confirm,
      confirmPresentation: ctrl.confirmPresentation,
      confirmBusy: actions.confirmBusy,
      confirmError: actions.confirmError,
      openConfirm: ctrl.openConfirm,
      cancelConfirm: ctrl.cancelConfirm,
      executeConfirm: (kind) => void ctrl.executeConfirm(kind),
      mobile: {
        showChrome,
        mode,
        activeBoard,
        openTotal,
        drawerOpen,
        menuOpen,
        moreActions,
        historyOpen,
        historyWorkflow,
        historyComments,
        historyRevisions,
        viewingVersion,
        draft: actions.draft,
        savingDraft: actions.savingDraft,
        draftError: actions.draftError,
        openComment: actions.openComment,
        commentBusy: actions.commentBusy,
        commentError: actions.commentError,
        gateOpen: actions.gateOpen,
        commentsOpen: actions.commentsOpen,
        sendingComments: actions.sendingComments,
        commentsError: actions.commentsError,
        onCloseDrawer: () => setDrawerOpen(false),
        onSelectOverview: () => {
          setDrawerOpen(false);
          openOverview();
        },
        onSelectArtboard: (id) => {
          setDrawerOpen(false);
          openArtboard(id);
        },
        onSelectReport: (id) => {
          setDrawerOpen(false);
          openReport(id);
        },
        onCloseMenu: () => setMenuOpen(false),
        onSelectVersion: (version) => {
          setViewingVersion(version);
          setAnnotate(false);
        },
        onCloseHistory: () => setHistoryOpen(false),
        onResolveDecisions: () => {
          ctrl.cancelConfirm();
          openOverview();
        },
        onPickStep: (delta) => {
          if (activeBoard) viewport.postCommand(activeBoard, { type: "pick-step", delta });
        },
        onCloseDraft: () => {
          if (!actionsRef.current?.savingDraft) {
            actionsRef.current?.setDraft(null);
            actionsRef.current?.setDraftError(null);
            if (activeBoard) viewport.postCommand(activeBoard, { type: "clear-selection" });
          }
        },
        onCancelDraft: () => {
          actionsRef.current?.setDraft(null);
          actionsRef.current?.setDraftError(null);
          if (activeBoard) viewport.postCommand(activeBoard, { type: "clear-selection" });
        },
        onChangeDraftText: (text) => actionsRef.current?.setDraft((pending) => (pending ? { ...pending, text } : pending)),
        onSubmitDraft: () => void actionsRef.current?.submitDraft(),
        onUpdateComment: (id, patch) => actionsRef.current?.updateOpenComment(id, patch) ?? Promise.resolve(false),
        onDeleteComment: (id) => actionsRef.current?.deleteOpenComment(id) ?? Promise.resolve(),
        onCloseComment: () => {
          if (!actionsRef.current?.commentBusy) {
            actionsRef.current?.setOpenComment(null);
            actionsRef.current?.setCommentError(null);
          }
        },
        onRerunGate: () => void actionsRef.current?.runMobileGate(false),
        onAttachGateReport: !isReadOnly ? () => void actionsRef.current?.runMobileGate(true) : undefined,
        onOpenGateReport: (reportId) => {
          actionsRef.current?.setGateOpen(false);
          openReport(reportId);
        },
        onCloseGate: () => actionsRef.current?.setGateOpen(false),
        onCloseComments: () => {
          if (!actionsRef.current?.sendingComments) {
            actionsRef.current?.setCommentsOpen(false);
            actionsRef.current?.setCommentsError(null);
          }
        },
        onLocateComment: locateComment,
        onAddAnotherComment: addAnotherComment,
        onSendPendingComments: () => void actionsRef.current?.sendPendingComments(),
      },
    }),
    [
      actions.confirm, actions.confirmBusy, actions.confirmError,
      actions.draft, actions.savingDraft, actions.draftError,
      actions.openComment, actions.commentBusy, actions.commentError,
      actions.gateOpen, actions.commentsOpen, actions.sendingComments, actions.commentsError,
      ctrl.confirmPresentation, ctrl.openConfirm, ctrl.cancelConfirm, ctrl.executeConfirm,
      showChrome, mode, activeBoard, openTotal, drawerOpen, menuOpen, moreActions, historyOpen,
      historyWorkflow, historyComments, historyRevisions, viewingVersion, openOverview, openArtboard,
      openReport, viewport.postCommand, isReadOnly, locateComment, addAnotherComment,
    ],
  );

  function body() {
    if (listError) return <MobileNotice theme={theme} t={t} text={t("error", { error: listError })} retry onRetry={() => void refresh()} />;
    if (designs === null) return <MobileSkeleton theme={theme} t={t} />;
    if (designs.length === 0) {
      return (
        <MobileEmptyState
          theme={theme}
          t={t}
          agentId={agentId}
          sendDisabledReason={sendDisabledReason}
          openAgent={openAgent}
          brief={actions.brief}
          onChangeBrief={actions.setBrief}
          sending={actions.sending}
          sent={actions.sent}
          sendError={actions.sendError}
          onSend={() => void actions.send()}
          onRefresh={() => void refresh()}
        />
      );
    }
    if (!activeSlug) return <MobileNotice theme={theme} t={t} text={t("emptyTitle")} retry onRetry={() => void refresh()} />;
    if (designError) return <MobileNotice theme={theme} t={t} text={t("error", { error: designError })} retry onRetry={() => void refresh()} />;
    if (!current) return <MobileSkeleton theme={theme} t={t} />;
    if (!current.manifest) {
      return <MobileNotice theme={theme} t={t} text={t("error", { error: current.error ?? t("emptyTitle") })} retry onRetry={() => void refresh()} />;
    }
    if (mode?.kind === "overview") return overviewView();
    if (mode?.kind === "report") return reportView();
    if (mode?.kind === "artboard" && activeBoard) return pager();
    return <MobileSkeleton theme={theme} t={t} />;
  }

  return (
    <CanvasSessionProvider value={sessionContextValue}>
      <CanvasUiProvider value={uiContextValue}>
        <View style={{ flex: 1, backgroundColor: colors.surface0, position: "relative" }}>
          {!isImmersive ? (
            <MobileTopBar
              theme={theme}
              t={t}
              title={title}
              statusLabel={ctrl.statusLabel}
              isReadOnly={isReadOnly}
              reviewing={workflow?.state === "in_review"}
              onClose={onClose}
              onEnterImmersive={
                mode?.kind === "artboard" && activeBoard
                  ? () => {
                      setAnnotate(false);
                      setImmersive(true);
                    }
                  : undefined
              }
              onMore={showChrome && current ? () => setMenuOpen(true) : undefined}
            />
          ) : null}
          {!isImmersive && viewingVersion && viewingVersionLabel ? (
            <MobileHistoryBanner
              theme={theme}
              t={t}
              versionLabel={viewingVersionLabel}
              loading={baselineLoading}
              onReturn={() => setViewingVersion(null)}
            />
          ) : null}
          {!isImmersive ? (
            <MobilePublishedBanner
              theme={theme}
              t={t}
              published={actions.published}
              activeSlug={activeSlug}
              onOpenUrl={(url) => void actions.openUrl(url)}
              onCopyLink={(url) => void actions.copyLink(url)}
              onDismiss={() => actions.setPublished(null)}
            />
          ) : null}
          {!isImmersive && actions.publishError ? (
            <View
              testID="mobile-publish-error"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                paddingHorizontal: space.lg,
                paddingVertical: space.xs,
                borderBottomWidth: 1,
                borderBottomColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ flex: 1, color: colors.statusDanger, fontSize: fontSize.small }}>
                {actions.publishError}
              </Text>
              <Pressable
                testID="mobile-publish-error-dismiss"
                accessibilityRole="button"
                accessibilityLabel={t("close")}
                hitSlop={6}
                onPress={() => ctrl.setPublishError(null)}
                style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
              >
                <Icon name="X" size={16} color={colors.foregroundMuted} />
              </Pressable>
            </View>
          ) : null}
          {body()}
          {!isImmersive && annotateOffHint ? <MobileAnnotateOffHint theme={theme} t={t} /> : null}
          {!isImmersive && showChrome && workflow ? (
            <SafeAreaView style={{ backgroundColor: colors.surface0 }}>
              <MobileBottomBar
                orderedArtboards={orderedArtboards}
                activeOrder={activeOrder}
                directoryTitle={directoryTitle}
                showCatalogWord={showCatalogWord}
                pagePosition={pagePosition}
                annotate={annotate}
                publishing={actions.publishing}
                onOpenOverview={openOverview}
                onOpenDrawer={() => setDrawerOpen(true)}
                onToggleAnnotate={toggleAnnotate}
                onOpenComments={() => {
                  actions.setCommentsError(null);
                  actions.setCommentsOpen(true);
                }}
                onDeliver={() => void actions.publishTarget(false)}
                onAskAgentDraft={() => void actions.runAskAgentDraft()}
                onStartImplementation={() => void actions.runStartImplementation()}
                onOpenDevPage={actions.runOpenDevPage}
                onOpenArtboard={openArtboard}
              />
            </SafeAreaView>
          ) : null}

          <MobileCanvasOverlays />

          <MobileInlineNotice theme={theme} t={t} notice={inlineNotice} onDismiss={() => setInlineNotice(null)} />
        </View>
      </CanvasUiProvider>
    </CanvasSessionProvider>
  );
}
