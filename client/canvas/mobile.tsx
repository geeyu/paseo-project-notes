import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, SafeAreaView, Text, View } from "react-native";
import { deriveVersionTree, type ArtboardLayout, type Comment, type DesignWorkflowFile } from "../../shared/canvas/design";
import {
  addManualArtboard,
  deleteManualArtboard,
  forkDesignVersion,
  getArtboardSource,
  getReport,
  saveArtboardContent,
  saveDesignVersion,
  setPrimaryDesignVersion,
  submitReview,
  switchDesignVersion,
  updateManualArtboard,
  type ArtboardView,
} from "../../shared/canvas/rpc";
import { COMPARE_OPACITIES, groupRevisionRounds, isRevisionSnapshotId } from "../../shared/canvas/view";
import { formatVersionNodeTag } from "../../shared/canvas/workflow-presenter";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import { designLibraryUpdateMetaRpc } from "../../shared/report-rpc";
import { fontSize, space } from "../kit";
import { queryKeys, usePluginQueryClient } from "../queries/keys";
import { readCachedDashboard } from "./desktop-meta-rpc";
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
import type { MobileEditContentInput, MobileMetaLinksSavedPayload } from "./mobile-dialogs";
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
import { describeError, type CallRpc } from "./types";
import { invalidateDesignLibraryForHost, resolveCanvasHostId } from "./use-design-session";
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
  /** Whether this design is currently archived (drives archive/unarchive overflow menu action). */
  isArchived?: boolean;
  /** Archives or unarchives the design from the overflow menu. */
  onToggleArchive?(): Promise<void> | void;
  /** Optional explicit design key for metadata updates when workspaceId is not a `pn:key:*` ref. */
  designKey?: string;
  /** Optional owning project id for in-canvas project/task link management. */
  poolId?: string | null;
  /** Optional linked task ids for in-canvas project/task link management. */
  taskIds?: readonly string[];
  /** Optional owning project name displayed as a pill in mobile overview. */
  poolName?: string | null;
  /** Optional linked task titles displayed as pills in mobile overview. */
  taskLabels?: readonly string[];
  /** Optional explicit flag indicating this design is linked to at least one task (for non-`note-*` keys). */
  hasLinkedTask?: boolean;
  /** Callback fired after in-canvas project/task links are saved so host state updates immediately. */
  onMetaLinksSaved?(payload: MobileMetaLinksSavedPayload): void;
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
  isArchived = false,
  onToggleArchive,
  designKey,
  poolId,
  taskIds,
  poolName,
  taskLabels,
  hasLinkedTask,
  onMetaLinksSaved,
  t,
  callRpc,
}: MobileCanvasPanelProps & { callRpc: CallRpc }) {
  const colors = theme.colors;
  const resolvedHostId = resolveCanvasHostId(hostId);
  const queryClient = usePluginQueryClient();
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
  const [addArtboardOpen, setAddArtboardOpen] = useState(false);
  const [editContentTarget, setEditContentTarget] = useState<ArtboardView | null>(null);
  const [editArtboardTarget, setEditArtboardTarget] = useState<ArtboardView | null>(null);
  const [deleteArtboardTarget, setDeleteArtboardTarget] = useState<Pick<ArtboardView, "id" | "title"> | null>(null);
  const [metaLinksOpen, setMetaLinksOpen] = useState(false);
  const [localMetaOverride, setLocalMetaOverride] = useState<MobileMetaLinksSavedPayload | null>(null);
  const [mobileWriteBusy, setMobileWriteBusy] = useState<string | null>(null);
  const mobileWriteLockRef = useRef(false);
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
    if (effectiveReadOnly) {
      setAnnotate(false);
      return;
    }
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
    setAddArtboardOpen(false);
    setEditContentTarget(null);
    setEditArtboardTarget(null);
    setDeleteArtboardTarget(null);
    setMetaLinksOpen(false);
    setLocalMetaOverride(null);
  }, [activeSlug]);

  const effectiveReadOnly = baseReadOnly || viewingVersion !== null;
  const effectiveReadOnlyRef = useRef(effectiveReadOnly);
  effectiveReadOnlyRef.current = effectiveReadOnly;
  useEffect(() => {
    if (effectiveReadOnly) {
      setAnnotate(false);
      actionsRef.current?.setDraft(null);
      actionsRef.current?.setDraftError(null);
    }
  }, [effectiveReadOnly]);
  const pendingComments = useMemo(
    () => (current?.comments ?? []).filter((c) => c.status === "pending").sort((a, b) => a.number - b.number),
    [current],
  );
  const openTotal = pendingComments.length;
  const compareBoard = activeBoard && activeBoard.kind !== "image"
    ? artboards.find((c) => c.kind === "image" && c.pairWith === activeBoard.id) ?? null
    : null;
  const boardComments = (current?.comments ?? []).filter((c) => c.anchor.artboardId === activeBoard?.id);
  const title = current?.manifest?.title ?? designs?.find((d) => d.slug === activeSlug)?.title ?? null;

  useEffect(() => { if (activeBoard?.kind === "image") setAnnotate(false); }, [activeBoard?.id, activeBoard?.kind]);
  useEffect(() => { if (mode?.kind !== "artboard") setImmersive(false); }, [mode?.kind]);

  const openOverview = useCallback(() => { setImmersive(false); setAnnotate(false); setMode({ kind: "overview" }); }, [setMode]);
  const openArtboard = useCallback((id: string) => { setAnnotate(false); setMode({ kind: "artboard", id }); }, [setMode]);
  const openReport = useCallback((id: string) => { setImmersive(false); setAnnotate(false); setMode({ kind: "report", id }); }, [setMode]);

  const orderedArtboards = useMemo(() => {
    if (!current) return [];
    const { groups, other } = groupArtboardsByStage(current.stages, current.artboards);
    return [...groups.flatMap((g) => g.artboards), ...other];
  }, [current]);

  const stepArtboard = useCallback((delta: -1 | 1) => {
    if (!activeBoard) return;
    const i = orderedArtboards.findIndex((b) => b.id === activeBoard.id);
    const next = i >= 0 ? orderedArtboards[i + delta] : null;
    if (next) openArtboard(next.id);
  }, [activeBoard, openArtboard, orderedArtboards]);

  const go = useCallback((index: number) => {
    const target = artboards[index];
    if (target) openArtboard(target.id);
  }, [artboards, openArtboard]);

  const actionsRef = useRef<ReturnType<typeof useMobileCanvasActions> | null>(null);

  const toggleImmersiveFromCanvas = useCallback(() => {
    const a = actionsRef.current;
    if (annotate || a?.draft || a?.openComment || drawerOpen || menuOpen || a?.commentsOpen || historyOpen || addArtboardOpen || editContentTarget !== null || editArtboardTarget !== null || deleteArtboardTarget !== null || metaLinksOpen || a?.gateOpen || a?.confirm) return;
    if (mode?.kind !== "artboard") return;
    setImmersive((prev) => !prev);
  }, [addArtboardOpen, annotate, deleteArtboardTarget, drawerOpen, editArtboardTarget, editContentTarget, historyOpen, menuOpen, metaLinksOpen, mode?.kind]);

  const viewport = useMobileCanvasViewport({
    activeSlug,
    viewingVersion,
    manifest: current?.manifest ?? null,
    artboards,
    activeBoard,
    annotate: annotate && !effectiveReadOnly,
    onNavigateIndex: go,
    onStepArtboard: stepArtboard,
    onTapStage: toggleImmersiveFromCanvas,
    onPickElement: ({ artboardId, anchor, canExpand, canShrink }) => {
      if (effectiveReadOnlyRef.current) return;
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
    isReadOnly: baseReadOnly,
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
    if (!activeBoard || activeBoard.kind === "image" || effectiveReadOnly) return;
    setAnnotate(true);
    actionsRef.current?.setCommentsOpen(false);
    actionsRef.current?.setCommentsError(null);
  }, [activeBoard, effectiveReadOnly]);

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
      isFitted ? t("mobileZoomFit")
        : Math.abs(currentScale - 1) < 0.02 ? t("mobileZoomActual")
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
              annotate={annotate && !effectiveReadOnly && artboard.kind !== "image"}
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

  const resolvedDesignKey = designKey || workspaceId.replace(/^pn:(?:key|snap):/, "");
  const mobileMeta = useMemo(() => {
    if (localMetaOverride) {
      const cleanPool = sanitizeDisplayTitle(localMetaOverride.poolName);
      const cleanTasks = localMetaOverride.taskLabels.map((l) => sanitizeDisplayTitle(l)).filter((l): l is string => Boolean(l));
      return {
        poolId: localMetaOverride.poolId,
        taskIds: localMetaOverride.taskIds,
        poolName: cleanPool,
        taskLabels: cleanTasks,
        hasLinkedTask: localMetaOverride.taskIds.length > 0,
      };
    }
    const explicitPoolId = poolId !== undefined ? poolId : undefined;
    const explicitTaskIds = taskIds !== undefined ? [...new Set(taskIds.filter(Boolean))] : undefined;
    const explicitPool = sanitizeDisplayTitle(poolName);
    const explicitTasks = (taskLabels ?? []).map((l) => sanitizeDisplayTitle(l)).filter((l): l is string => Boolean(l));
    if (explicitPool && explicitTasks.length > 0 && explicitPoolId !== undefined && explicitTaskIds !== undefined) {
      return {
        poolId: explicitPoolId,
        taskIds: explicitTaskIds,
        poolName: explicitPool,
        taskLabels: explicitTasks,
        hasLinkedTask: explicitTaskIds.length > 0 || explicitTasks.length > 0,
      };
    }
    const rawKey = workspaceId.replace(/^pn:(?:key|snap):/, "");
    let entry: { poolId?: string | null; poolName?: string; noteId?: string; noteTitle?: string | null; taskIds?: string[] } | null = null;
    for (const [, cached] of queryClient.getQueriesData<{ designs?: Array<{ key?: string; slug?: string; poolId?: string | null; poolName?: string; noteId?: string; noteTitle?: string | null; taskIds?: string[] }> }>({ queryKey: ["project-notes", "designs", resolvedHostId] })) {
      const hit = cached?.designs?.find((d) => d.key === rawKey && (!activeSlug || d.slug === activeSlug));
      if (hit) { entry = hit; break; }
    }
    if (!entry) {
      return {
        poolId: explicitPoolId ?? null,
        taskIds: explicitTaskIds ?? [],
        poolName: explicitPool,
        taskLabels: explicitTasks,
        hasLinkedTask: Boolean(hasLinkedTask) || (explicitTaskIds?.length ?? 0) > 0 || explicitTasks.length > 0,
      };
    }
    const tax = queryClient.getQueryData<{ pools?: Array<{ id: string; name: string }> }>(queryKeys.taxonomy(resolvedHostId));
    const resolvedPoolId = explicitPoolId !== undefined ? explicitPoolId : (entry.poolId ?? null);
    const resolvedPool = explicitPool ?? sanitizeDisplayTitle(entry.poolName) ?? (resolvedPoolId ? sanitizeDisplayTitle(tax?.pools?.find((p) => p.id === resolvedPoolId)?.name) : null);
    const rawIds = explicitTaskIds ?? (entry.taskIds?.length ? entry.taskIds : entry.noteId ? [entry.noteId] : []);
    const ids = [...new Set(rawIds.filter(Boolean))];
    const dash = readCachedDashboard(queryClient, resolvedHostId);
    const titleById = new Map<string, string>();
    for (const b of dash?.boards ?? []) for (const it of b?.items ?? []) if (it?.id && it.title) titleById.set(it.id, it.title);
    const cachedTasks = ids
      .map((id, idx) => sanitizeDisplayTitle(titleById.get(id)) ?? (idx === 0 ? sanitizeDisplayTitle(entry!.noteTitle) : null) ?? sanitizeDisplayTitle(id))
      .filter((l): l is string => Boolean(l));
    const resolvedTasks = explicitTasks.length > 0 ? explicitTasks : cachedTasks;
    return {
      poolId: resolvedPoolId,
      taskIds: ids,
      poolName: resolvedPool,
      taskLabels: resolvedTasks,
      hasLinkedTask: Boolean(hasLinkedTask) || resolvedTasks.length > 0 || ids.length > 0,
    };
  }, [activeSlug, hasLinkedTask, localMetaOverride, poolId, poolName, queryClient, resolvedHostId, taskIds, taskLabels, workspaceId]);

  function overviewView() {
    if (!current) return null;
    return (
      <MobileOverview
        theme={theme}
        view={current}
        readOnly={effectiveReadOnly}
        readOnlyReason={effectiveReadOnly ? sendDisabledReason : null}
        poolName={mobileMeta.poolName}
        taskLabels={mobileMeta.taskLabels}
        canEditLinks={!baseReadOnly}
        onEditLinks={!baseReadOnly ? () => setMetaLinksOpen(true) : undefined}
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
  const versionTree = useMemo(() => deriveVersionTree(historyWorkflow), [historyWorkflow]);
  const isDirty = Boolean(!viewingVersion && liveView?.isDirty);
  const findNode = (id: string) => versionTree.versions.find((n) => n.id === id || n.label === id);
  const currentVersionLabel = historyWorkflow?.versions?.length && versionTree.currentVersionId
    ? (() => { const n = findNode(versionTree.currentVersionId!); return n ? formatVersionNodeTag(n) : null; })()
    : null;
  const viewingVersionLabel = !viewingVersion
    ? null
    : (() => {
        const matchedNode = findNode(viewingVersion);
        if (matchedNode) return formatVersionNodeTag(matchedNode);
        if (isRevisionSnapshotId(viewingVersion)) {
          const matched = groupRevisionRounds(historyComments, historyRevisions).find((r) => r.snapshot?.id === viewingVersion);
          if (matched) return t("desktopHistoryRoundTitle", { round: matched.round });
        }
        return viewingVersion;
      })();

  const effectiveActionBusy = actions.actionBusy ?? mobileWriteBusy;
  const runMobileWrite = <T,>(key: string, fn: (targetSlug: string) => Promise<T>, onOk?: (out: T) => string | null): Promise<T | null> => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug || effectiveActionBusy || mobileWriteLockRef.current) return Promise.resolve(null);
    mobileWriteLockRef.current = true;
    setMobileWriteBusy(key);
    return fn(targetSlug)
      .then((out) => {
        void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
        if (activeSlugRef.current === targetSlug) {
          const msg = onOk?.(out);
          if (msg) { toast.show(msg, { variant: "success" }); notify("success", msg); }
        }
        return out;
      })
      .catch((failure) => {
        if (activeSlugRef.current === targetSlug) {
          const msg = t("actionFailed", { error: describeError(failure) });
          toast.error(msg);
          notify("error", msg);
        }
        return null;
      })
      .finally(() => {
        mobileWriteLockRef.current = false;
        setMobileWriteBusy(null);
      });
  };

  const runVer = <T extends { workflow?: DesignWorkflowFile }>(
    key: string,
    fn: (targetSlug: string) => Promise<T>,
    exitPreview: boolean,
    onOk?: (out: T) => string | null,
  ): Promise<boolean> =>
    runMobileWrite(
      key,
      (targetSlug) => fn(targetSlug).then((out) => {
        if (activeSlugRef.current !== targetSlug) return out;
        if (out?.workflow) session.updateWorkflow(out.workflow, targetSlug);
        if (exitPreview) setViewingVersion(null);
        return session.refetch().then(() => out);
      }),
      onOk,
    ).then((r) => r !== null);

  const handleSaveVersion = (note?: string) =>
    runVer(
      "save-version",
      (slug) => callRpc(saveDesignVersion, { workspaceId, slug, ...(note?.trim() ? { note: note.trim() } : {}) }),
      false,
      (o) => t("versionSavedToast", { label: o?.versionNode?.label ?? "" }),
    );
  const handleForkVersion = (fromVersionId: string, branch: string) =>
    branch.trim()
      ? runVer(
          "fork-version",
          (slug) => callRpc(forkDesignVersion, { workspaceId, slug, ...(fromVersionId ? { fromVersionId } : {}), branch: branch.trim() }),
          true,
          (o) => t("versionForkedToast", { label: o?.versionNode?.label ?? branch.trim() }),
        )
      : Promise.resolve(false);
  const handleSwitchVersion = (versionId: string) =>
    runVer(
      "switch-version",
      (slug) => callRpc(switchDesignVersion, { workspaceId, slug, versionId }),
      true,
      (o) => t("versionSwitchedToast", { label: o?.activeVersion?.label ?? versionId }),
    );
  const handleSetPrimaryVersion = (versionId: string) =>
    runVer(
      "set-primary-version",
      (slug) => callRpc(setPrimaryDesignVersion, { workspaceId, slug, versionId }),
      false,
    );
  const handleAddArtboard = (input: { title: string; layout: ArtboardLayout }) => {
    const clean = input.title.trim();
    const targetSlug = activeSlugRef.current;
    if (!clean || !targetSlug) return;
    void runMobileWrite(
      "add-artboard",
      (slug) => callRpc(addManualArtboard, { workspaceId, slug, title: clean, layout: input.layout })
        .then((res) => (activeSlugRef.current === slug ? session.refetch() : Promise.resolve()).then(() => res)),
      (res) => t("addArtboardCreatedToast", { title: res?.artboard?.title ?? clean }),
    ).then((out) => {
      if (!out || activeSlugRef.current !== targetSlug) return;
      setAddArtboardOpen(false);
      if (out.artboard?.id) openArtboard(out.artboard.id);
    });
  };
  const handleUpdateArtboard = (input: { artboardId: string; title: string; width?: number }) => {
    const clean = input.title.trim();
    const targetSlug = activeSlugRef.current;
    if (!clean || !targetSlug) return Promise.resolve(false);
    return runMobileWrite(
      "update-artboard",
      (slug) => callRpc(updateManualArtboard, {
        workspaceId,
        slug,
        artboardId: input.artboardId,
        title: clean,
        ...(typeof input.width === "number" && Number.isFinite(input.width) ? { width: Math.round(input.width) } : {}),
      }).then((res) => (activeSlugRef.current === slug ? session.refetch() : Promise.resolve()).then(() => res)),
      () => t("artboardUpdated"),
    ).then((out) => {
      if (!out || activeSlugRef.current !== targetSlug) return false;
      setEditArtboardTarget(null);
      return true;
    });
  };
  const handleDeleteArtboard = (artboardId: string) => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug) return Promise.resolve(false);
    const fallbackRemainingId = orderedArtboards.find((b) => b.id !== artboardId)?.id
      ?? artboards.find((b) => b.id !== artboardId)?.id
      ?? null;
    const deletingActive = mode?.kind === "artboard" && mode.id === artboardId;
    return runMobileWrite(
      "delete-artboard",
      (slug) => callRpc(deleteManualArtboard, { workspaceId, slug, artboardId })
        .then((res) =>
          (activeSlugRef.current === slug ? session.refetch() : Promise.resolve(null)).then((refetched) => ({
            res,
            nextBoards: refetched?.artboards ?? null,
          })),
        ),
      () => t("artboardDeleted"),
    ).then((out) => {
      if (!out || activeSlugRef.current !== targetSlug) return false;
      setDeleteArtboardTarget(null);
      if (deletingActive) {
        const nextId = out.res.remainingCount === 0
          ? null
          : (out.nextBoards?.find((b) => b.id !== artboardId)?.id ?? fallbackRemainingId);
        if (nextId) openArtboard(nextId);
        else openOverview();
      }
      return true;
    });
  };
  const handleSavedMetaLinks = (saved: MobileMetaLinksSavedPayload) => {
    setLocalMetaOverride(saved);
    onMetaLinksSaved?.(saved);
    const msg = t("metaLinksSaved");
    toast.show(msg, { variant: "success" });
    notify("success", msg);
  };
  const handleLoadArtboardSource = useCallback(async (artboardId: string) => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug) return null;
    return callRpc(getArtboardSource, { workspaceId, slug: targetSlug, artboardId });
  }, [activeSlugRef, callRpc, workspaceId]);

  const handleSaveArtboardContent = async (input: MobileEditContentInput): Promise<void> => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug) return;
    if (effectiveActionBusy || mobileWriteLockRef.current) {
      throw new Error(t("actionBusyHint"));
    }
    mobileWriteLockRef.current = true;
    setMobileWriteBusy("save-artboard-content");
    try {
      await callRpc(saveArtboardContent, { workspaceId, slug: targetSlug, ...input });
      void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
      if (activeSlugRef.current === targetSlug) {
        await session.refetch();
        const msg = t("editContentSavedToast");
        toast.show(msg, { variant: "success" });
        notify("success", msg);
        setEditContentTarget(null);
      }
    } finally {
      mobileWriteLockRef.current = false;
      setMobileWriteBusy(null);
    }
  };
  const handleSwitchReviewDraft = (target: "in_review" | "drafting") => {
    if (effectiveReadOnlyRef.current || !workflow) return;
    const resolvedDesignKey = designKey || workspaceId.replace(/^pn:(?:key|snap):/, "");
    const label = t(target === "in_review" ? "statusSwitchToInReview" : "statusBackToDraft");
    void runMobileWrite<boolean>(
      `state:${target}`,
      (slug) =>
        (target === "in_review"
          ? callRpc(submitReview, { workspaceId, slug }).then((r) => {
              if (activeSlugRef.current === slug) session.updateWorkflow(r.workflow, slug);
            })
          : callRpc(designLibraryUpdateMetaRpc, { key: resolvedDesignKey, slug, lifecycleState: "drafting" }).then(() => {
              if (activeSlugRef.current === slug) session.updateWorkflow({ ...workflow, state: "drafting" }, slug);
            })
        ).then(() => {
          void queryClient.invalidateQueries({ queryKey: ["project-notes", "designs", resolvedHostId] });
          return true;
        }),
      () => label,
    );
  };
  const handleToggleArchive = () => {
    if (!onToggleArchive) return;
    const next = !isArchived;
    void runMobileWrite("archive", () => Promise.resolve(onToggleArchive()), () => t(next ? "archivedToast" : "unarchivedToast"));
  };

  const act = () => actionsRef.current;
  const moreActions = menuOpen
    ? buildMobileMoreActions({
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
        isReadOnly: effectiveReadOnly,
        isBaseReadOnly: baseReadOnly,
        artboardCount: artboards.length,
        isArchived,
        workflow,
        starter,
        actionBusy: effectiveActionBusy,
        publishing: actions.publishing,
        refreshing,
        onSwitchViewMode: viewport.setViewMode,
        onResetViewModeAuto: viewport.resetViewModeAuto,
        onToggleGrayscale: () => viewport.setGrayscale((p) => !p),
        onToggleMotionSlow: () => { viewport.setMotionReduced(false); viewport.setMotionSlow((p) => !p); },
        onToggleMotionReduced: () => viewport.setMotionReduced((p) => !p),
        onOpenComments: () => { act()?.setCommentsError(null); act()?.setCommentsOpen(true); },
        onRunGate: () => void act()?.runMobileGate(false),
        onOpenGateResult: () => act()?.setGateOpen(true),
        onOpenHistory: () => setHistoryOpen(true),
        onConfirmApprove: () => { act()?.setConfirmError(null); act()?.setConfirm("approve"); },
        onSwitchToInReview: !effectiveReadOnly ? () => handleSwitchReviewDraft("in_review") : undefined,
        onBackToDraft: !effectiveReadOnly ? () => handleSwitchReviewDraft("drafting") : undefined,
        onConfirmDiscard: () => { act()?.setConfirmError(null); act()?.setConfirm("discard"); },
        onOpenAddArtboard: !effectiveReadOnly ? () => setAddArtboardOpen(true) : undefined,
        onOpenEditContent: !effectiveReadOnly && mode?.kind === "artboard" && activeBoard && activeBoard.kind !== "image" ? () => setEditContentTarget({ ...activeBoard }) : undefined,
        onOpenEditArtboard: !effectiveReadOnly && mode?.kind === "artboard" && activeBoard ? () => setEditArtboardTarget({ ...activeBoard }) : undefined,
        onOpenDeleteArtboard: !effectiveReadOnly && mode?.kind === "artboard" && activeBoard && artboards.length > 1 ? () => setDeleteArtboardTarget({ id: activeBoard.id, title: activeBoard.title }) : undefined,
        onOpenMetaLinks: !baseReadOnly ? () => setMetaLinksOpen(true) : undefined,
        onToggleArchive: onToggleArchive ? handleToggleArchive : undefined,
        onDeliverDemo: () => void act()?.publishTarget(true),
        onDeliver: () => void act()?.publishTarget(false),
        onSwitchDesign,
        onRenameDesign,
        onRefresh: () => void refresh(),
        onOpenLibrary,
      })
    : [];

  const sessionContextValue: CanvasSessionContextValue = {
    theme,
    t,
    hostId: resolvedHostId,
    workspaceId,
    slug: activeSlug,
    title: title ?? t("panelTitle"),
    callRpc,
    isReadOnly: effectiveReadOnly,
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
    actionBusy: effectiveActionBusy,
    actionError: ctrl.actionError,
    gateBusy: actions.gateBusy,
    gateResult: actions.gateResult,
    resolveDecision: actions.resolveDecisionRpc,
    reopenDecision: actions.reopenDecision,
    undoReconcile: actions.undoReconcile,
    saveVersion: handleSaveVersion,
    forkVersion: handleForkVersion,
    switchVersion: handleSwitchVersion,
    setPrimaryVersion: handleSetPrimaryVersion,
  };

  const clearDraft = () => {
    act()?.setDraft(null);
    act()?.setDraftError(null);
    if (activeBoard) viewport.postCommand(activeBoard, { type: "clear-selection" });
  };
  const uiContextValue: CanvasUiContextValue = {
    confirm: actions.confirm,
    confirmPresentation: ctrl.confirmPresentation,
    confirmBusy: actions.confirmBusy,
    confirmError: actions.confirmError,
    openConfirm: ctrl.openConfirm,
    cancelConfirm: ctrl.cancelConfirm,
    executeConfirm: (k) => void ctrl.executeConfirm(k),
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
      onSelectOverview: () => { setDrawerOpen(false); openOverview(); },
      onSelectArtboard: (id) => { setDrawerOpen(false); openArtboard(id); },
      onSelectReport: (id) => { setDrawerOpen(false); openReport(id); },
      onCloseMenu: () => setMenuOpen(false),
      onSelectVersion: (v) => { setViewingVersion(v); setAnnotate(false); },
      onCloseHistory: () => setHistoryOpen(false),
      onResolveDecisions: () => { ctrl.cancelConfirm(); openOverview(); },
      onPickStep: (delta) => { if (activeBoard) viewport.postCommand(activeBoard, { type: "pick-step", delta }); },
      onCloseDraft: () => { if (!act()?.savingDraft) clearDraft(); },
      onCancelDraft: clearDraft,
      onChangeDraftText: (text) => act()?.setDraft((p) => (p ? { ...p, text } : p)),
      onSubmitDraft: () => { if (effectiveReadOnlyRef.current) return; void act()?.submitDraft(); },
      onUpdateComment: (id, patch) => act()?.updateOpenComment(id, patch) ?? Promise.resolve(false),
      onDeleteComment: (id) => act()?.deleteOpenComment(id) ?? Promise.resolve(),
      onCloseComment: () => { if (!act()?.commentBusy) { act()?.setOpenComment(null); act()?.setCommentError(null); } },
      onRerunGate: () => void act()?.runMobileGate(false),
      onAttachGateReport: !effectiveReadOnly ? () => void act()?.runMobileGate(true) : undefined,
      onOpenGateReport: (reportId) => { act()?.setGateOpen(false); openReport(reportId); },
      onCloseGate: () => act()?.setGateOpen(false),
      onCloseComments: () => { if (!act()?.sendingComments) { act()?.setCommentsOpen(false); act()?.setCommentsError(null); } },
      onLocateComment: locateComment,
      onAddAnotherComment: addAnotherComment,
      onSendPendingComments: () => { if (effectiveReadOnlyRef.current) return; void act()?.sendPendingComments(); },
    },
  };

  function body() {
    const notice = (text: string) => <MobileNotice theme={theme} t={t} text={text} retry onRetry={() => void refresh()} />;
    if (listError) return notice(t("error", { error: listError }));
    if (designs === null) return <MobileSkeleton theme={theme} t={t} />;
    if (designs.length === 0) {
      return (
        <MobileEmptyState
          theme={theme} t={t} agentId={agentId} sendDisabledReason={sendDisabledReason} openAgent={openAgent}
          brief={actions.brief} onChangeBrief={actions.setBrief} sending={actions.sending} sent={actions.sent}
          sendError={actions.sendError} onSend={() => void actions.send()} onRefresh={() => void refresh()}
        />
      );
    }
    if (!activeSlug) return notice(t("emptyTitle"));
    if (designError) return notice(t("error", { error: designError }));
    if (!current) return <MobileSkeleton theme={theme} t={t} />;
    if (!current.manifest) return notice(t("error", { error: current.error ?? t("emptyTitle") }));
    if (mode?.kind === "overview") return overviewView();
    if (mode?.kind === "report") return reportView();
    if (mode?.kind === "artboard" && activeBoard) return pager();
    return <MobileSkeleton theme={theme} t={t} />;
  }

  const showBars = !isImmersive;
  return (
    <CanvasSessionProvider value={sessionContextValue}>
      <CanvasUiProvider value={uiContextValue}>
        <View style={{ flex: 1, backgroundColor: colors.surface0, position: "relative" }}>
          {showBars ? (
            <>
              <MobileTopBar
                theme={theme}
                t={t}
                title={title}
                statusLabel={ctrl.statusLabel}
                versionLabel={showChrome ? (viewingVersionLabel ?? currentVersionLabel) : null}
                isDirty={isDirty}
                isReadOnly={baseReadOnly}
                reviewing={workflow?.state === "in_review"}
                onClose={onClose}
                onOpenHistory={showChrome ? () => setHistoryOpen(true) : undefined}
                onEnterImmersive={mode?.kind === "artboard" && activeBoard ? () => { setAnnotate(false); setImmersive(true); } : undefined}
                onMore={showChrome && current ? () => setMenuOpen(true) : undefined}
              />
              {viewingVersion && viewingVersionLabel ? (
                <MobileHistoryBanner theme={theme} t={t} versionLabel={viewingVersionLabel} loading={baselineLoading} onReturn={() => setViewingVersion(null)} />
              ) : null}
              <MobilePublishedBanner
                theme={theme} t={t} published={actions.published} activeSlug={activeSlug}
                onOpenUrl={(url) => void actions.openUrl(url)} onCopyLink={(url) => void actions.copyLink(url)} onDismiss={() => actions.setPublished(null)}
              />
              {actions.publishError ? (
                <View testID="mobile-publish-error" style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.xs, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
                  <Text style={{ flex: 1, color: colors.statusDanger, fontSize: fontSize.small }}>{actions.publishError}</Text>
                  <Pressable testID="mobile-publish-error-dismiss" accessibilityRole="button" accessibilityLabel={t("close")} hitSlop={6} onPress={() => ctrl.setPublishError(null)} style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}>
                    <Icon name="X" size={16} color={colors.foregroundMuted} />
                  </Pressable>
                </View>
              ) : null}
            </>
          ) : null}
          {body()}
          {showBars && annotateOffHint ? <MobileAnnotateOffHint theme={theme} t={t} /> : null}
          {bottomBarVisible ? (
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
                onOpenComments={() => { actions.setCommentsError(null); actions.setCommentsOpen(true); }}
                onDeliver={() => void actions.publishTarget(false)}
                onAddArtboard={!effectiveReadOnly ? () => setAddArtboardOpen(true) : undefined}
                hasLinkedTask={workspaceId.startsWith("pn:key:note-") || workspaceId.startsWith("pn:snap:note-") || mobileMeta.hasLinkedTask}
                onAskAgentDraft={() => void actions.runAskAgentDraft()}
                onStartImplementation={() => void actions.runStartImplementation()}
                onOpenDevPage={actions.runOpenDevPage}
                onOpenArtboard={openArtboard}
              />
            </SafeAreaView>
          ) : null}

          <MobileCanvasOverlays
            isBaseReadOnly={baseReadOnly}
            isDirty={isDirty}
            addArtboardOpen={addArtboardOpen}
            addArtboardBusy={mobileWriteBusy === "add-artboard"}
            onCloseAddArtboard={() => setAddArtboardOpen(false)}
            onSubmitAddArtboard={handleAddArtboard}
            editContentOpen={editContentTarget !== null}
            editContentBusy={mobileWriteBusy === "save-artboard-content"}
            editContentBoard={editContentTarget}
            onLoadEditContentSource={handleLoadArtboardSource}
            onCloseEditContent={() => setEditContentTarget(null)}
            onSubmitEditContent={handleSaveArtboardContent}
            editArtboardBoard={editArtboardTarget}
            editArtboardBusy={mobileWriteBusy === "update-artboard"}
            canDeleteArtboard={artboards.length > 1}
            onEditArtboardFromDrawer={!effectiveReadOnly ? (board) => { setDrawerOpen(false); setEditArtboardTarget({ ...board }); } : undefined}
            onCloseEditArtboard={() => setEditArtboardTarget(null)}
            onSubmitEditArtboard={handleUpdateArtboard}
            onRequestDeleteArtboard={(board) => { setEditArtboardTarget(null); setDeleteArtboardTarget(board); }}
            deleteArtboardTarget={deleteArtboardTarget}
            deleteArtboardBusy={mobileWriteBusy === "delete-artboard"}
            onCloseDeleteArtboard={() => setDeleteArtboardTarget(null)}
            onConfirmDeleteArtboard={handleDeleteArtboard}
            metaLinksOpen={metaLinksOpen}
            designKey={resolvedDesignKey}
            currentPoolId={mobileMeta.poolId}
            currentTaskIds={mobileMeta.taskIds}
            onCloseMetaLinks={() => setMetaLinksOpen(false)}
            onSavedMetaLinks={handleSavedMetaLinks}
          />

          <MobileInlineNotice theme={theme} t={t} notice={inlineNotice} onDismiss={() => setInlineNotice(null)} />
        </View>
      </CanvasUiProvider>
    </CanvasSessionProvider>
  );
}
