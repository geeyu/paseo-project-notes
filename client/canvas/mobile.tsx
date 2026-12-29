import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { copyText, HtmlFrameHandle, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { openExternalLink } from "../open-url";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, SafeAreaView, Text, View } from "react-native";
import {
  type Anchor,
  type Comment,
  type CommentStatus,
  effectiveArtboardLayout,
} from "../../shared/canvas/design";
import {
  type ArtboardView,
  addComment,
  deleteComment,
  type DesignView,
  getReport,
  markCommentsSent,
  runDesignGate,
  type RunDesignGateOutput,
  updateComment,
} from "../../shared/canvas/rpc";
import { commentsPrompt, newDesignPrompt } from "../../shared/canvas/prompts";
import { COMPARE_OPACITIES, groupRevisionRounds, isRevisionSnapshotId } from "../../shared/canvas/view";
import { HOST_CAPS, PROTOCOL_MARK, RUNTIME_REV, type RuntimeCommand } from "../../shared/canvas/runtime-protocol";

import { MobileMoreMenu, MobileNavDrawer, type MobileMoreAction } from "./mobile-drawer";
import {
  blockingOpenDecisions,
  groupArtboardsByStage,
  needsDevSyncOf,
  openDecisionsOf,
} from "./mobile-overview";
import { MobileOverview } from "./mobile-overview";
import { MobileReport } from "./mobile-report";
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
import { MobileBottomBar } from "./mobile-bottom-bar";
import {
  MobileAnnotateOffHint,
  MobileEmptyState,
  MobileHistoryBanner,
  MobileNotice,
  MobilePublishedBanner,
  MobileSkeleton,
  MobileTopBar,
} from "./mobile-parts";
import { PageCanvas, type PageCanvasControl, type ViewMode } from "./mobile-page-canvas";
import { fitScale, fitWidthScale, parseRuntimeMessage, previewHtml } from "./preview";
import { describeError, type CallRpc } from "./types";
import {
  approveAndHandoffDesign,
  discardRevisionRpc,
  formatWorkflowStatusLabel,
  publishDesignRpc,
  reopenDesignDecision,
  resolveDecisionRpc as resolveDecisionRequest,
  sendAgentQueued,
  sendStarterDraftRequest,
  startDesignImplementation,
  startRevisionRpc,
  syncDesignToDev,
  undoDesignReconcile,
} from "./use-design-workflow";
import { useMobileDesign } from "./use-mobile-design";

const WEB_NOWRAP_TEXT = Platform?.OS === "web" ? ({ whiteSpace: "nowrap" } as object) : {};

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
  const size = font;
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
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  // The viewer's visible area: the page pans inside it and fitting measures against it.
  const [canvasWidth, setCanvasWidth] = useState(0);
  const [canvasHeight, setCanvasHeight] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [viewMode, setViewMode] = useState<ViewMode>("desktop");
  const [grayscale, setGrayscale] = useState(false);
  const [immersive, setImmersive] = useState(false);
  const [viewingVersion, setViewingVersion] = useState<string | null>(null);
  const pendingCenter = useRef<Set<string>>(new Set());
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState<{ slug: string; url: string; compareUrl: string | null; pdfUrl: string | null } | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [brief, setBrief] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  // Annotate mode and the comment being written: a pick on a page opens the sheet with its anchor.
  const [annotate, setAnnotate] = useState(false);
  const [annotateOffHint, setAnnotateOffHint] = useState(false);
  const annotateOffTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [draft, setDraft] = useState<{ text: string; anchor: Anchor; canExpand?: boolean; canShrink?: boolean } | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  // The comment a pin was tapped for.
  const [openComment, setOpenComment] = useState<Comment | null>(null);
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  // The pending-comment sheet the bottom bar opens, and its send.
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [sendingComments, setSendingComments] = useState(false);
  const [commentsError, setCommentsError] = useState<string | null>(null);
  // The page's fit toggle, reached from the page's controls.
  const canvasControl = useRef<PageCanvasControl | null>(null);
  // The comparison overlay's position in the cycle: off, 50%, 30%, 70%.
  const [compareStep, setCompareStep] = useState(0);
  // Each page's zoom/pan as the page itself reports it, keyed by artboard and view mode.
  const pageScales = useRef<Record<string, number>>({});
  const pagePans = useRef<Record<string, { x: number; y: number }>>({});
  const [, setPageScaleTick] = useState(0);
  // Artboard documents are large (their assets are inlined) and only change with the page's version.
  const documents = useRef(new Map<string, string>());
  // Cross-artboard shared prototype state hosted in memory for mobile preview navigation.
  const sharedDemoState = useRef<Record<string, unknown>>({});
  const [motionSlow, setMotionSlow] = useState(false);
  const [motionReduced, setMotionReduced] = useState(false);
  const [gateBusy, setGateBusy] = useState(false);
  const [gateResult, setGateResult] = useState<RunDesignGateOutput | null>(null);
  const [gateOpen, setGateOpen] = useState(false);
  // One frame per artboard on screen, to answer its handshake without rebuilding its page.
  const frames = useRef(new Map<string, HtmlFrameHandle>());
  // A reflowing page's measured height per view mode, readable in the same tick its `ready` reports it.
  const measuredHeights = useRef<Record<string, number>>({});

  const baseReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");

  const {
    designs, listError, setView, designError, refreshing, refresh, loadDesign,
    liveView, baselineLoading,
    activeSlug, activeSlugRef, current, artboards, workflow, starter,
    mode, setMode, activeBoard, reportMeta,
  } = useMobileDesign({
    hostId,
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
  useEffect(() => () => { clearTimeout(noticeTimer.current ?? undefined); }, []);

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

  // A different design starts fresh: page state, cached documents, demo state and transient modals reset.
  useEffect(() => {
    documents.current.clear();
    sharedDemoState.current = {};
    setHeights({});
    measuredHeights.current = {};
    setViewMode("desktop");
    setImmersive(false);
    setViewingVersion(null);
    pendingCenter.current.clear();
    pageScales.current = {};
    pagePans.current = {};
    setPublished(null);
    setPublishError(null);
    setAnnotate(false);
    setAnnotateOffHint(false);
    setDraft(null);
    setOpenComment(null);
    setCommentError(null);
    setCommentsOpen(false);
    setCommentsError(null);
    setCompareStep(0);
    setDrawerOpen(false);
    setMenuOpen(false);
    setHistoryOpen(false);
    setConfirm(null);
    setConfirmError(null);
    setGateResult(null);
    setGateOpen(false);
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
  // The screenshot taken of the screen on show, if one was paired with it.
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
  const devAgents = current?.devAgents ?? [];
  const needsSync = workflow ? needsDevSyncOf(workflow, devAgents) : false;
  const openDecisionCount = workflow ? openDecisionsOf(workflow).length : 0;

  // Each artboard picks its own comfortable initial view mode: flow reflows, diagram/fixed fit the screen.
  useEffect(() => {
    if (!activeBoard) return;
    const layout = effectiveArtboardLayout(activeBoard);
    setViewMode(layout === "flow" ? "phone" : "desktop");
    setCompareStep(0);
    // Only an artboard change resets the mode; layout edits keep the reader's choice until remount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBoard?.id]);

  // A picture has no elements to pick.
  useEffect(() => {
    if (activeBoard?.kind === "image") setAnnotate(false);
  }, [activeBoard?.id, activeBoard?.kind]);

  // Immersive mode only applies while actively viewing an artboard.
  useEffect(() => {
    if (mode?.kind !== "artboard") setImmersive(false);
  }, [mode?.kind]);


  function openOverview() {
    setImmersive(false);
    setAnnotate(false);
    setMode({ kind: "overview" });
  }

  function openArtboard(id: string) {
    setAnnotate(false);
    setMode({ kind: "artboard", id });
  }

  function openReport(id: string) {
    setImmersive(false);
    setAnnotate(false);
    setMode({ kind: "report", id });
  }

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
    [activeBoard, orderedArtboards],
  );

  const toggleImmersiveFromCanvas = useCallback(() => {
    if (annotate || draft || openComment || drawerOpen || menuOpen || commentsOpen || historyOpen || gateOpen || confirm) return;
    if (mode?.kind !== "artboard") return;
    setImmersive((prev) => !prev);
  }, [annotate, commentsOpen, confirm, draft, drawerOpen, gateOpen, historyOpen, menuOpen, mode?.kind, openComment]);

  const go = useCallback(
    (index: number) => {
      const target = artboards[index];
      if (target) openArtboard(target.id);
    },
    [artboards],
  );

  // The viewer's visible area under the top bar: a page pans and fits against it.
  const viewWidth = Math.max(1, canvasWidth);
  const viewHeight = Math.max(1, canvasHeight);

  const scaleKey = (artboard: ArtboardView): string => `${artboard.id}:${viewMode}`;

  function heightKey(artboard: ArtboardView): string {
    return `${artboard.id}:${viewMode}`;
  }

  /**
   * The page's frame: a fixed-height artboard keeps its designed size; a reflowing one is laid out at
   * the artboard's desktop width in desktop view and at the viewer's width (~390px) in phone view.
   */
  function frameSize(artboard: ArtboardView): { width: number; height: number } {
    if (artboard.height != null) return { width: Math.max(1, artboard.width), height: Math.max(1, artboard.height) };
    if (viewMode === "desktop") {
      return { width: Math.max(1, artboard.width), height: Math.max(1, measuredHeights.current[heightKey(artboard)] ?? viewHeight) };
    }
    return { width: viewWidth, height: Math.max(1, measuredHeights.current[heightKey(artboard)] ?? viewHeight) };
  }

  /** The visible window onto a page, in the frame's pixels: the frame clipped to the viewer. */
  function zoomViewport(artboard: ArtboardView): { width: number; height: number } {
    const frame = frameSize(artboard);
    return {
      width: Math.max(1, Math.min(frame.width, viewWidth)),
      height: Math.max(1, Math.min(frame.height, viewHeight)),
    };
  }

  /**
   * The scale that fits an artboard comfortably on a phone:
   * - Non-fixed height artboards (e.g. 1440×2600 diagrams/pages) fit to viewport width so they fill 390px horizontally.
   * - Fixed-height artboards fit cleanly inside both width and height without clipping.
   */
  function fitFor(artboard: ArtboardView): number {
    const frame = frameSize(artboard);
    if (artboard.height == null) return fitWidthScale(frame.width, viewWidth);
    return fitScale(frame.width, frame.height, viewWidth, viewHeight);
  }


  /** The natural starting scale for a freshly opened artboard/view mode. */
  function defaultScaleFor(artboard: ArtboardView): number {
    if (viewMode === "phone" && effectiveArtboardLayout(artboard) === "flow") return 1;
    return fitFor(artboard);
  }

  /** Sends one command to a page: every command carries the marker the runtime filters by. */
  function postCommand(artboard: ArtboardView, command: RuntimeCommand): void {
    frames.current.get(artboard.id)?.postMessage({ mark: PROTOCOL_MARK, ...command });
  }

  function isPhoneFlow(artboard: ArtboardView): boolean {
    return artboard.height == null && viewMode === "phone";
  }

  function sendScale(artboard: ArtboardView, scale: number, center = false): void {
    postCommand(artboard, {
      type: "page-zoom",
      scale,
      viewport: zoomViewport(artboard),
      nativeScroll: isPhoneFlow(artboard),
      ...(center ? { center: true } : {}),
    });
    pageScales.current = { ...pageScales.current, [scaleKey(artboard)]: scale };
    setPageScaleTick((tick) => tick + 1);
  }

  function handleMessage(artboard: ArtboardView, message: unknown): void {
    const parsed = parseRuntimeMessage(message);
    if (!parsed) return;
    if (parsed.type === "hello") {
      postCommand(artboard, { type: "welcome", rev: RUNTIME_REV, caps: HOST_CAPS.filter((cap) => cap === "page-zoom") });
      return;
    }
    // A reflowing page's measured height decides the window its content is centered in, so record it
    // before the scale that uses it; its layout reads the same height from state.
    if ((parsed.type === "ready" || parsed.type === "size") && artboard.height == null) {
      const height = Math.ceil(parsed.height);
      const key = heightKey(artboard);
      measuredHeights.current[key] = height;
      setHeights((previous) => (previous[key] === height ? previous : { ...previous, [key]: height }));
    }
    // The page scales itself; this host only says which scale and which window to keep inside.
    if (parsed.type === "ready") {
      const key = scaleKey(artboard);
      const stored = pageScales.current[key];
      const center = pendingCenter.current.has(artboard.id) || stored === undefined;
      pendingCenter.current.delete(artboard.id);
      sendScale(artboard, stored ?? defaultScaleFor(artboard), center);
      postCommand(artboard, { type: "annotate", on: annotate });
      postCommand(artboard, { type: "motion", speed: motionSlow ? 0.25 : 1, reduced: motionReduced });
      if (Object.keys(sharedDemoState.current).length > 0) {
        postCommand(artboard, { type: "dc-state-sync", state: sharedDemoState.current });
      }
      return;
    }
    if (parsed.type === "page-scale") {
      const key = scaleKey(artboard);
      const wasNative = Math.abs((pageScales.current[key] ?? 1) - 1) < 0.02;
      const isNowNative = Math.abs(parsed.scale - 1) < 0.02;
      // Ignore noisy mid-pinch updates unless crossing the 100% native-scroll boundary.
      if (parsed.active === true && wasNative === isNowNative) return;
      const pan = parsed.pan ?? { x: 0, y: 0 };
      const previousPan = pagePans.current[key];
      // The page reports after every gesture, so only a changed view is worth a render.
      if (previousPan?.x === pan.x && previousPan?.y === pan.y && pageScales.current[key] === parsed.scale) return;
      pageScales.current = { ...pageScales.current, [key]: parsed.scale };
      pagePans.current = { ...pagePans.current, [key]: pan };
      setPageScaleTick((tick) => tick + 1);
      return;
    }
    if (parsed.type === "dc-state-update") {
      sharedDemoState.current = { ...parsed.state };
      for (const board of artboards) {
        if (board.id !== artboard.id) postCommand(board, { type: "dc-state-sync", state: sharedDemoState.current });
      }
      return;
    }
    if (parsed.type === "tap") {
      toggleImmersiveFromCanvas();
      return;
    }
    if (parsed.type === "swipe") {
      stepArtboard(parsed.delta);
      return;
    }
    if (parsed.type === "pick") {
      // A pick opens the comment sheet only while the annotate tool is on.
      if (!annotate) return;
      const picked = parsed.anchor ?? parsed.picked;
      setDraft((previous) => ({
        text: previous && previous.anchor.artboardId === artboard.id ? previous.text : "",
        anchor: { artboardId: artboard.id, ...picked },
        canExpand: parsed.canExpand,
        canShrink: parsed.canShrink,
      }));
      setDraftError(null);
      return;
    }
    if (parsed.type !== "navigate") return;
    if (parsed.file !== undefined) {
      const index = artboards.findIndex((candidate) => candidate.file === parsed.file);
      if (index >= 0) go(index);
      else toast.show(t("noSuchPage", { file: parsed.file }), { variant: "warning" });
      return;
    }
    const index = artboards.findIndex((candidate) => candidate.id === parsed.artboard);
    if (index >= 0) go(index);
    else toast.show(t("noSuchArtboard", { id: parsed.artboard ?? "" }), { variant: "warning" });
  }

  // A viewer that changed size or measured height updates the viewport without snapping user pan back to (0, 0).
  useEffect(() => {
    if (canvasWidth <= 0 || !activeBoard) return;
    const key = scaleKey(activeBoard);
    const hasStored = pageScales.current[key] !== undefined;
    const needsCenter = pendingCenter.current.has(activeBoard.id) || !hasStored;
    postCommand(activeBoard, {
      type: "page-zoom",
      scale: pageScales.current[key] ?? defaultScaleFor(activeBoard),
      viewport: zoomViewport(activeBoard),
      nativeScroll: isPhoneFlow(activeBoard),
      ...(needsCenter ? { center: true } : { preservePan: true }),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasWidth, canvasHeight, heights, activeBoard?.id, viewMode]);

  /** Switches the layout between the designed desktop view and the phone view, fitting the page again. */
  function switchViewMode(next: ViewMode): void {
    if (!activeBoard || next === viewMode) return;
    setViewMode(next);
    pendingCenter.current.add(activeBoard.id);
    const width = activeBoard.height != null ? activeBoard.width : next === "desktop" ? activeBoard.width : viewWidth;
    const height = activeBoard.height ?? measuredHeights.current[`${activeBoard.id}:${next}`] ?? viewHeight;
    const fit = activeBoard.height == null ? fitWidthScale(width, viewWidth) : fitScale(width, Math.max(1, height), viewWidth, viewHeight);
    const natural = next === "phone" && effectiveArtboardLayout(activeBoard) === "flow" ? 1 : fit;
    pageScales.current = { ...pageScales.current, [`${activeBoard.id}:${next}`]: natural };
    setPageScaleTick((tick) => tick + 1);
  }

  // Annotate is a mode of each page, so the switch reaches the page on screen.
  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "annotate", on: annotate });
  }, [annotate, artboards]);

  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "motion", speed: motionSlow ? 0.25 : 1, reduced: motionReduced });
  }, [motionSlow, motionReduced, artboards]);

  async function runMobileGate(attachReport = false) {
    if (!activeSlug || gateBusy || !current?.manifest) return;
    const slug = activeSlug;
    setGateBusy(true);
    try {
      const result = await callRpc(runDesignGate, {
        workspaceId,
        slug,
        includeExternalUiGate: true,
        attachReport,
      }) as RunDesignGateOutput;
      if (activeSlugRef.current !== slug) return;
      setGateResult(result);
      if (attachReport && result.reportId) {
        await loadDesign(slug, { force: true });
        const attachedMsg = t("gateReportAttached");
        toast.show(attachedMsg, { variant: "success" });
        notify("success", attachedMsg);
      } else {
        toast.show(result.summary || t("gateCleanSummary"), { variant: result.passed ? "success" : "warning" });
        if (!result.passed || result.issues.length > 0) {
          setGateOpen(true);
        }
      }
    } catch (failure) {
      if (activeSlugRef.current === slug) toast.error(describeError(failure));
    } finally {
      setGateBusy(false);
    }
  }

  async function deliverDemo() {
    if (!activeSlug || publishing || !current?.manifest) return;
    const wanted = activeSlug;
    const wantedTitle = current.manifest.title;
    setPublishing(true);
    setPublishError(null);
    try {
      const report = await publishDesignRpc(callRpc, { workspaceId, slug: wanted, title: wantedTitle });
      const target = report.demoUrl ?? report.url;
      setPublished({ slug: wanted, url: target, compareUrl: report.compareUrl ?? null, pdfUrl: report.pdfUrl ?? null });
      await copyLink(target);
    } catch (failure) {
      const message = describeError(failure);
      const text = /not found|unavailable/i.test(message) ? t("hubUnavailable") : t("publishFailed", { error: message });
      setPublishError(text);
      toast.error(text);
    } finally {
      setPublishing(false);
    }
  }

  /** Opens report share links via Paseo's unified link policy; falls back to copying if opening fails. */
  async function openUrl(url: string) {
    try {
      await openExternalLink(url);
    } catch {
      await copyLink(url);
    }
  }

  async function copyLink(url: string) {
    try {
      await copyText(url);
      toast.show(t("linkCopied"), { variant: "success" });
    } catch {
      toast.error(t("linkCopyFailed"));
    }
  }

  async function deliver() {
    if (!activeSlug || publishing || !current?.manifest) return;
    const wanted = activeSlug;
    const wantedTitle = current.manifest.title;
    setPublishing(true);
    setPublishError(null);
    try {
      const report = await publishDesignRpc(callRpc, { workspaceId, slug: wanted, title: wantedTitle });
      setPublished({
        slug: wanted,
        url: report.url,
        compareUrl: report.compareUrl ?? null,
        pdfUrl: report.pdfUrl ?? null,
      });
      await copyLink(report.url);
    } catch (failure) {
      const message = describeError(failure);
      const text = /not found|unavailable/i.test(message) ? t("hubUnavailable") : t("publishFailed", { error: message });
      setPublishError(text);
      toast.error(text);
    } finally {
      setPublishing(false);
    }
  }

  function applyWorkflow(slug: string, next: DesignView["workflow"]): void {
    setView((previous) =>
      previous && previous.slug === slug ? { ...previous, view: { ...previous.view, workflow: next } } : previous,
    );
  }

  async function submitDraft() {
    const pending = draft;
    if (!pending || !activeSlug || savingDraft) return;
    const slug = activeSlug;
    const body = pending.text.trim();
    if (!body) return;
    setSavingDraft(true);
    setDraftError(null);
    try {
      const { comment } = await callRpc(addComment, { workspaceId, slug, body, anchor: pending.anchor });
      if (activeSlugRef.current !== slug) return;
      setDraft(null);
      if (activeBoard) postCommand(activeBoard, { type: "clear-selection" });
      // Append the new comment in place without reloading the design or disturbing the active artboard frame.
      setView((previous) =>
        previous && previous.slug === slug
          ? { ...previous, view: { ...previous.view, comments: [...previous.view.comments, comment] } }
          : previous,
      );
    } catch (failure) {
      if (activeSlugRef.current === slug) setDraftError(describeError(failure));
    } finally {
      setSavingDraft(false);
    }
  }

  async function send() {
    const text = brief.trim();
    if (!text || !agentId || sending) return;
    setSending(true);
    setSendError(null);
    try {
      // The design agent already has the canvas tools; the folder is resolved from the task labels on the server.
      await sendAgentQueued(paseo, agentId, newDesignPrompt(text, current?.directory ?? ""));
      setBrief("");
      setSent(true);
    } catch (failure) {
      setSendError(describeError(failure));
    } finally {
      setSending(false);
    }
  }

  async function updateOpenComment(id: string, patch: { body?: string; status?: CommentStatus }): Promise<boolean> {
    if (!activeSlug || commentBusy) return false;
    const slug = activeSlug;
    setCommentBusy(true);
    setCommentError(null);
    try {
      const { comment } = await callRpc(updateComment, { workspaceId, slug, id, ...patch });
      if (activeSlugRef.current !== slug) return false;
      setView((previous) =>
        previous && previous.slug === slug
          ? {
              ...previous,
              view: {
                ...previous.view,
                comments: previous.view.comments.map((item) => (item.id === comment.id ? comment : item)),
              },
            }
          : previous,
      );
      setOpenComment(comment);
      return true;
    } catch (failure) {
      if (activeSlugRef.current === slug) setCommentError(t("actionFailed", { error: describeError(failure) }));
      return false;
    } finally {
      setCommentBusy(false);
    }
  }

  async function deleteOpenComment(id: string) {
    if (!activeSlug || commentBusy) return;
    const slug = activeSlug;
    setCommentBusy(true);
    setCommentError(null);
    try {
      await callRpc(deleteComment, { workspaceId, slug, id });
      if (activeSlugRef.current !== slug) return;
      setView((previous) =>
        previous && previous.slug === slug
          ? {
              ...previous,
              view: {
                ...previous.view,
                comments: previous.view.comments.filter((item) => item.id !== id),
              },
            }
          : previous,
      );
      setOpenComment(null);
    } catch (failure) {
      if (activeSlugRef.current === slug) setCommentError(t("actionFailed", { error: describeError(failure) }));
    } finally {
      setCommentBusy(false);
    }
  }

  /** Opens the pending sheet; located comments jump to their artboard, and the sheet closes. */
  function locateComment(comment: Comment) {
    const target = artboards.find((candidate) => candidate.id === comment.anchor.artboardId);
    setCommentsOpen(false);
    if (target) openArtboard(target.id);
  }

  /** Adding another comment closes the sheet and turns on picking, so the next tap anchors it. */
  function addAnotherComment() {
    if (!activeBoard || activeBoard.kind === "image") return;
    setAnnotate(true);
    setCommentsOpen(false);
    setCommentsError(null);
  }

  /** Hands every pending comment to the agent, then records them as sent. */
  async function sendPendingComments() {
    const batch = pendingComments;
    if (!batch.length || !activeSlug || !current || sendingComments) return;
    const slug = activeSlug;
    if (!agentId || sendDisabledReason) {
      const message = sendDisabledReason ?? t("mobileNoAgent");
      setCommentsError(message);
      notify("warning", message);
      return;
    }
    setSendingComments(true);
    setCommentsError(null);
    try {
      await sendAgentQueued(paseo, agentId, commentsPrompt(slug, current.manifest, batch, current.directory));
      const sentIds = batch.map((comment) => comment.id);
      await callRpc(markCommentsSent, { workspaceId, slug, ids: sentIds });
      if (activeSlugRef.current !== slug) return;
      const sentSet = new Set(sentIds);
      setView((previous) =>
        previous && previous.slug === slug
          ? {
              ...previous,
              view: {
                ...previous.view,
                comments: previous.view.comments.map((comment) =>
                  sentSet.has(comment.id) ? { ...comment, status: "sent" as const } : comment,
                ),
              },
            }
          : previous,
      );
      setCommentsOpen(false);
      const message = t("sent", { count: batch.length });
      toast.show(message, { variant: "success" });
      notify("success", message);
    } catch (failure) {
      if (activeSlugRef.current === slug) {
        const message = describeError(failure);
        setCommentsError(message);
        notify("error", message);
      }
    } finally {
      setSendingComments(false);
    }
  }

  async function resolveDecisionRpc(decisionId: string, chosenOptionId: string | null): Promise<void> {
    if (!activeSlug || !workflow) return;
    const workflowNext = await resolveDecisionRequest(callRpc, {
      workspaceId,
      slug: activeSlug,
      decisionId,
      chosenOptionId,
    });
    applyWorkflow(activeSlug, workflowNext);
  }

  async function runApprove(acceptRecommended: boolean): Promise<void> {
    if (!activeSlug || !workflow || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const outcome = await approveAndHandoffDesign({
        callRpc,
        paseo,
        workspaceId,
        slug: activeSlug,
        title: current?.manifest?.title ?? activeSlug,
        acceptRecommended,
        agentId,
        onApproved(result) {
          applyWorkflow(activeSlug, result.workflow);
          setConfirm(null);
          const message = t("approvedToast", { version: result.baseline.version });
          toast.show(message, { variant: "success" });
          notify("success", message);
        },
        onStartImplementation,
      });
      if (outcome.handoffVia) {
        const sentMsg = t("implementationChatStartedToast");
        toast.show(sentMsg, { variant: "success" });
        notify("success", sentMsg);
        if (outcome.handoffVia === "chat") {
          if (onClose) onClose();
          else if (openAgent && agentId) openAgent(agentId);
        }
      }
    } catch (failure) {
      const message = describeError(failure);
      setConfirmError(message);
      toast.error(t("actionFailed", { error: message }));
      notify("error", t("actionFailed", { error: message }));
    } finally {
      setConfirmBusy(false);
    }
  }

  async function runStartRevision(): Promise<void> {
    if (!activeSlug || actionBusy) return;
    setActionBusy("revision");
    try {
      const next = await startRevisionRpc(callRpc, { workspaceId, slug: activeSlug });
      applyWorkflow(activeSlug, next);
      const message = t("revisionStartedToast", { version: next.workingVersion });
      toast.show(message, { variant: "success" });
      notify("success", message);
    } catch (failure) {
      const message = t("actionFailed", { error: describeError(failure) });
      toast.error(message);
      notify("error", message);
    } finally {
      setActionBusy(null);
    }
  }

  async function runDiscardRevision(): Promise<void> {
    if (!activeSlug || !workflow || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const next = await discardRevisionRpc(callRpc, { workspaceId, slug: activeSlug });
      applyWorkflow(activeSlug, next);
      setConfirm(null);
      const message = t("discardedToast");
      toast.show(message, { variant: "success" });
      notify("success", message);
    } catch (failure) {
      const message = describeError(failure);
      setConfirmError(message);
      const full = t("actionFailed", { error: message });
      toast.error(full);
      notify("error", full);
    } finally {
      setConfirmBusy(false);
    }
  }

  async function runSyncToDev(): Promise<void> {
    if (!activeSlug || !workflow || confirmBusy) return;
    const baselineVersion = workflow.activeBaseline;
    if (!baselineVersion) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const result = await syncDesignToDev({
        callRpc,
        workspaceId,
        slug: activeSlug,
        baselineVersion,
        agentId,
      });
      setView((previous) =>
        previous && previous.slug === activeSlug
          ? {
              ...previous,
              view: {
                ...previous.view,
                workflow: result.workflow,
                devAgents: previous.view.devAgents.map((agent) =>
                  agent.agentId === result.syncedAgentId ? { ...agent, syncedVersion: baselineVersion } : agent,
                ),
              },
            }
          : previous,
      );
      setConfirm(null);
      const message = t("syncedToast");
      toast.show(message, { variant: "success" });
      notify("success", message);
      if (onClose) onClose();
    } catch (failure) {
      const message = describeError(failure);
      setConfirmError(message);
      const full = t("actionFailed", { error: message });
      toast.error(full);
      notify("error", full);
    } finally {
      setConfirmBusy(false);
    }
  }

  async function runAskAgentDraft(): Promise<void> {
    if (!activeSlug || !current?.manifest || actionBusy) return;
    if (!agentId || sendDisabledReason) {
      toast.show(t("starterNoAgent"), { variant: "warning" });
      notify("warning", t("starterNoAgent"));
      return;
    }
    setActionBusy("draft");
    try {
      await sendStarterDraftRequest({ paseo, agentId, title: current.manifest.title, slug: activeSlug });
      toast.show(t("starterDraftSent"), { variant: "success" });
      notify("success", t("starterDraftSent"));
    } catch (failure) {
      const message = t("starterDraftFailed", { error: describeError(failure) });
      toast.show(message, { variant: "error" });
      notify("error", message);
    } finally {
      setActionBusy(null);
    }
  }

  async function runStartImplementation(): Promise<void> {
    if (!activeSlug || !current?.manifest || actionBusy) return;
    if (!onStartImplementation) {
      toast.error(t("startImplementationUnavailable"));
      notify("error", t("startImplementationUnavailable"));
      return;
    }
    setActionBusy("start");
    try {
      const via = await startDesignImplementation({
        callRpc,
        workspaceId,
        slug: activeSlug,
        title: current.manifest.title,
        onStartImplementation,
      });
      if (via === "chat") {
        toast.show(t("implementationChatStartedToast"), { variant: "success" });
        notify("success", t("implementationChatStartedToast"));
        if (onClose) onClose();
        else if (openAgent && agentId) openAgent(agentId);
      } else {
        toast.show(t("implementationStartedToast"), { variant: "success" });
        notify("success", t("implementationStartedToast"));
      }
    } catch (failure) {
      const message = t("startImplementationFailed", { error: describeError(failure) });
      toast.error(message);
      notify("error", message);
    } finally {
      setActionBusy(null);
    }
  }

  function runOpenDevPage(): void {
    const first = devAgents[0];
    if (first && openAgent) openAgent(first.agentId);
    else toast.error(t("openDevPageFailed"));
  }

  function documentFor(artboard: ArtboardView): string {
    const key = `${activeSlug ?? ""}:${viewingVersion ?? "live"}:${artboard.id}:${artboard.version}:${grayscale ? "gray" : "color"}`;
    const cached = documents.current.get(key);
    if (cached !== undefined) return cached;
    let html = artboard.html === null ? "" : previewHtml(artboard.html);
    if (grayscale && html) {
      const grayStyle = "<style data-dc-grayscale=\"1\">html{filter:grayscale(100%)!important;}</style>";
      html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${grayStyle}</head>`) : `${grayStyle}${html}`;
    }
    if (documents.current.size > 96) documents.current.clear();
    documents.current.set(key, html);
    return html;
  }

  const isImmersive = immersive && mode?.kind === "artboard" && Boolean(activeBoard);
  const activeOrder = activeBoard ? orderedArtboards.findIndex((artboard) => artboard.id === activeBoard.id) : -1;
  const pagePosition = activeBoard ? `${Math.max(0, activeOrder) + 1}/${Math.max(1, orderedArtboards.length)}` : null;

  function pager() {
    const artboard = activeBoard;
    const currentScale = artboard ? (pageScales.current[scaleKey(artboard)] ?? defaultScaleFor(artboard)) : 1;
    const currentFit = artboard ? fitFor(artboard) : 1;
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
            if (width > 0 && width !== canvasWidth) setCanvasWidth(width);
            if (height > 0 && height !== canvasHeight) setCanvasHeight(height);
          }}
        >
          {artboard ? (
            <PageCanvas
              artboard={artboard}
              html={artboard.html === null ? null : documentFor(artboard)}
              viewport={{ width: viewWidth, height: viewHeight }}
              viewMode={viewMode}
              grayscale={grayscale}
              immersive={isImmersive}
              measuredHeight={heights[heightKey(artboard)]}
              zoom={pageScales.current[scaleKey(artboard)]}
              pan={pagePans.current[scaleKey(artboard)] ?? { x: 0, y: 0 }}
              annotate={annotate && artboard.kind !== "image"}
              pins={boardComments}
              compare={
                compareBoard?.image ? { source: compareBoard.image, opacity: COMPARE_OPACITIES[compareStep] ?? 0 } : null
              }
              onCycleCompare={
                compareBoard?.image
                  ? () => setCompareStep((step) => (step + 1) % COMPARE_OPACITIES.length)
                  : undefined
              }
              onOpenComment={setOpenComment}
              fit={currentFit}
              onScale={(scale, center) => sendScale(artboard, scale, center)}
              onTapStage={toggleImmersiveFromCanvas}
              onSwipeStage={stepArtboard}
              onRefresh={() => void refresh()}
              onMessage={(message) => handleMessage(artboard, message)}
              onFrame={(handle) => {
                if (handle) frames.current.set(artboard.id, handle);
                else frames.current.delete(artboard.id);
              }}
              controlRef={canvasControl}
              colors={colors}
              size={size}
              labels={{
                pageMissing: t("pageMissing"),
                retry: t("retry"),
                annotateHint: t("annotateHint"),
                commentPin: (number) => t("commentPin", { number }),
                zoomFit: t("mobileZoomFit"),
                zoomActual: t("mobileZoomActual"),
                zoomReset: t("mobileZoomReset"),
                compareOff: t("mobileCompareOff"),
                compareLabel: (pct) => t("mobileCompareLabel", { pct }),
              }}
            />
          ) : null}
        </View>
        {isImmersive ? (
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
              <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foregroundMuted, fontSize: size.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                {pagePosition}
              </Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={isFitted ? t("mobileZoomActual") : t("mobileZoomFit")}
              hitSlop={4}
              onPress={() => canvasControl.current?.toggleFit()}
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
              <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: size.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                {immersiveZoomLabel}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("mobileImmersiveExit")}
              hitSlop={4}
              onPress={() => setImmersive(false)}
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
              <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.accentForeground, fontSize: size.meta, fontWeight: "600" }}>
                {t("mobileImmersiveExit")}
              </Text>
            </Pressable>
          </View>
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
        onResolveDecision={resolveDecisionRpc}
        actionBusy={actionBusy}
        onReopenDecision={async (decisionId) => {
          if (!activeSlug || actionBusy) return;
          setActionBusy(`reopen:${decisionId}`);
          try {
            await reopenDesignDecision(callRpc, workspaceId, activeSlug, decisionId);
            await refresh();
          } catch (failure) {
            const message = t("actionFailed", { error: describeError(failure) });
            toast.error(message);
            notify("error", message);
          } finally {
            setActionBusy(null);
          }
        }}
        onUndoReconcile={async () => {
          if (!activeSlug || actionBusy) return;
          setActionBusy("undo-reconcile");
          try {
            const res = await undoDesignReconcile(callRpc, workspaceId, activeSlug);
            await refresh();
            toast.show(t("overviewUndoSuccess", { state: res.restoredState }), { variant: "success" });
          } catch (failure) {
            const message = t("actionFailed", { error: describeError(failure) });
            toast.error(message);
            notify("error", message);
          } finally {
            setActionBusy(null);
          }
        }}
      />
    );
  }

  function reportView() {
    if (!reportMeta || !activeSlug) return <MobileNotice theme={theme} t={t} text={t("reportMissing")} retry onRetry={() => void refresh()} />;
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

  const statusLabel = formatWorkflowStatusLabel(workflow, isReadOnly, t);
  const directoryTitle = mode?.kind === "report" ? t("directoryReport") : mode?.kind === "artboard" && pagePosition ? pagePosition : t("directoryOverview");
  const showCatalogWord = canvasWidth <= 0 || canvasWidth >= 440;

  const historyWorkflow = liveView?.workflow ?? workflow;
  const historyComments = liveView?.comments ?? current?.comments ?? [];
  const historyRevisions = liveView?.revisions ?? current?.revisions ?? [];
  const viewingVersionLabel = useMemo(() => {
    if (!viewingVersion) return null;
    if (isRevisionSnapshotId(viewingVersion)) {
      const rounds = groupRevisionRounds(historyComments, historyRevisions);
      const matched = rounds.find((round) => round.snapshot?.id === viewingVersion);
      if (matched) return t("desktopHistoryRoundTitle", { round: matched.round });
    }
    return viewingVersion;
  }, [historyComments, historyRevisions, t, viewingVersion]);

  const topBar = (
    <MobileTopBar
      theme={theme}
      t={t}
      title={title}
      statusLabel={statusLabel}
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
      onMore={() => setMenuOpen(true)}
    />
  );

  const moreActions = ((): MobileMoreAction[] => {
    const actions: MobileMoreAction[] = [];
    const sectionView = t("mobileSectionView");
    const sectionReview = t("mobileSectionReview");
    const sectionManage = t("mobileSectionManage");

    if (mode?.kind === "artboard") {
      actions.push({
        key: "view-phone",
        section: sectionView,
        label: t("menuViewPhone"),
        hint: activeBoard?.height != null ? t("mobileFixedWidthHint") : undefined,
        icon: "Smartphone",
        disabled: viewMode === "phone",
        onPress: () => switchViewMode("phone"),
      });
      actions.push({
        key: "view-desktop",
        section: sectionView,
        label: t("menuViewDesktop"),
        icon: "Layers",
        disabled: viewMode === "desktop",
        onPress: () => switchViewMode("desktop"),
      });
      actions.push({
        key: "toggle-grayscale",
        section: sectionView,
        label: grayscale ? t("menuGrayscaleOff") : t("menuGrayscaleOn"),
        icon: "Contrast",
        onPress: () => setGrayscale((prev) => !prev),
      });
      actions.push({
        key: "toggle-motion-slow",
        section: sectionView,
        label: motionSlow ? `${t("motionReplay")} · 1×` : `${t("motionReplay")} · 0.25×`,
        icon: "Play",
        onPress: () => {
          setMotionReduced(false);
          setMotionSlow((prev) => !prev);
        },
      });
      actions.push({
        key: "toggle-motion-reduced",
        section: sectionView,
        label: motionReduced ? `${t("motionReduced")} ✓` : t("motionReduced"),
        icon: "EyeOff",
        onPress: () => setMotionReduced((prev) => !prev),
      });
    }

    actions.push({
      key: "review-stream",
      section: sectionReview,
      label: t("streamTitle"),
      icon: "MessageSquareText",
      onPress: () => {
        setCommentsError(null);
        setCommentsOpen(true);
      },
    });
    actions.push({
      key: "run-gate",
      section: sectionReview,
      label: gateBusy ? t("gateRunning") : t("desktopGateShort"),
      icon: "ShieldCheck",
      disabled: gateBusy || !current?.manifest,
      onPress: () => void runMobileGate(false),
    });
    if (gateResult) {
      actions.push({
        key: "view-gate-result",
        section: sectionReview,
        label: t("gateViewResult"),
        hint: gateResult.summary || t("gateCleanSummary"),
        icon: "FileCheck2",
        onPress: () => setGateOpen(true),
      });
    }
    actions.push({
      key: "history",
      section: sectionReview,
      label: t("menuHistory"),
      icon: "History",
      onPress: () => setHistoryOpen(true),
    });
    if (!isReadOnly && workflow?.state === "drafting" && starter) {
      actions.push({
        key: "confirm-design",
        section: sectionReview,
        label: t("actionConfirmDesign"),
        icon: "Check",
        disabled: actionBusy !== null,
        onPress: () => {
          setConfirmError(null);
          setConfirm("approve");
        },
      });
    }
    if (!isReadOnly && (workflow?.state === "approved" || workflow?.state === "implementing" || workflow?.state === "delivered")) {
      actions.push({
        key: "start-revision",
        section: sectionReview,
        label: t("menuStartRevision"),
        icon: "PenLine",
        disabled: actionBusy !== null,
        onPress: () => void runStartRevision(),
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
        onPress: () => {
          setConfirmError(null);
          setConfirm("discard");
        },
      });
    }

    actions.push({
      key: "publish-demo",
      section: sectionManage,
      label: t("demoCopyLink"),
      icon: "Play",
      disabled: publishing || !current?.manifest,
      onPress: () => void deliverDemo(),
    });
    actions.push({
      key: "publish",
      section: sectionManage,
      label: t("menuPublish"),
      icon: "Link",
      disabled: publishing || !current?.manifest,
      onPress: () => void deliver(),
    });
    if (onSwitchDesign) {
      actions.push({ key: "switch-design", section: sectionManage, label: t("menuSwitchDesign"), icon: "Layers", onPress: onSwitchDesign });
    }
    if (onRenameDesign) {
      actions.push({ key: "rename-design", section: sectionManage, label: t("renameDesign"), icon: "Pencil", onPress: onRenameDesign });
    }
    actions.push({
      key: "refresh",
      section: sectionManage,
      label: t("menuRefresh"),
      icon: "RefreshCw",
      disabled: refreshing,
      onPress: () => void refresh(),
    });
    if (onOpenLibrary) {
      actions.push({ key: "library", section: sectionManage, label: t("menuOpenLibrary"), icon: "Library", onPress: onOpenLibrary });
    }
    return actions;
  })();

  const blocking = workflow ? blockingOpenDecisions(workflow) : [];
  const activeBaseline = workflow?.activeBaseline ?? null;
  const activeBaselineRecord = activeBaseline ? workflow?.baselines.find((baseline) => baseline.version === activeBaseline) ?? null : null;
  const confirmVersion = workflow?.state === "revising" ? workflow.workingVersion : workflow?.workingVersion ?? "v1.0";

  const showChrome = Boolean(current?.manifest && !listError && !designError && designs && designs.length > 0);

  function body() {
    if (listError) return <MobileNotice theme={theme} t={t} text={t("error", { error: listError })} retry onRetry={() => void refresh()} />;
    if (designs === null) return <MobileSkeleton theme={theme} t={t} />;
    if (designs.length === 0) return <MobileEmptyState theme={theme} t={t} agentId={agentId} sendDisabledReason={sendDisabledReason} openAgent={openAgent} brief={brief} onChangeBrief={setBrief} sending={sending} sent={sent} sendError={sendError} onSend={() => void send()} onRefresh={() => void refresh()} />;
    if (!activeSlug) return <MobileNotice theme={theme} t={t} text={t("emptyTitle")} retry onRetry={() => void refresh()} />;
    if (designError) return <MobileNotice theme={theme} t={t} text={t("error", { error: designError })} retry onRetry={() => void refresh()} />;
    if (!current) return <MobileSkeleton theme={theme} t={t} />;
    if (!current.manifest) return <MobileNotice theme={theme} t={t} text={t("error", { error: current.error ?? t("emptyTitle") })} retry onRetry={() => void refresh()} />;
    if (mode?.kind === "overview") return overviewView();
    if (mode?.kind === "report") return reportView();
    if (mode?.kind === "artboard" && activeBoard) return pager();
    return <MobileSkeleton theme={theme} t={t} />;
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0, position: "relative" }}>
      {!isImmersive ? topBar : null}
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
          published={published}
          activeSlug={activeSlug}
          onOpenUrl={(url) => void openUrl(url)}
          onCopyLink={(url) => void copyLink(url)}
          onDismiss={() => setPublished(null)}
        />
      ) : null}
      {!isImmersive && publishError ? (
        <Text style={{ paddingHorizontal: 16, paddingVertical: 8, color: colors.statusDanger, fontSize: size.small }}>
          {publishError}
        </Text>
      ) : null}
      {body()}
      {!isImmersive && annotateOffHint ? <MobileAnnotateOffHint theme={theme} t={t} /> : null}
      {!isImmersive && showChrome && workflow ? (
        <SafeAreaView style={{ backgroundColor: colors.surface0 }}>
          <MobileBottomBar
            theme={theme}
            t={t}
            current={current}
            workflow={workflow}
            mode={mode}
            activeBoard={activeBoard}
            orderedArtboards={orderedArtboards}
            activeOrder={activeOrder}
            directoryTitle={directoryTitle}
            showCatalogWord={showCatalogWord}
            pagePosition={pagePosition}
            openTotal={openTotal}
            annotate={annotate}
            isReadOnly={isReadOnly}
            agentId={agentId}
            sendDisabledReason={sendDisabledReason}
            starter={starter}
            devAgents={devAgents}
            needsSync={needsSync}
            publishing={publishing}
            actionBusy={actionBusy}
            sendingComments={sendingComments}
            onOpenOverview={openOverview}
            onOpenDrawer={() => setDrawerOpen(true)}
            onToggleAnnotate={toggleAnnotate}
            onOpenComments={() => {
              setCommentsError(null);
              setCommentsOpen(true);
            }}
            onSendPendingComments={() => void sendPendingComments()}
            onDeliver={() => void deliver()}
            onAskAgentDraft={() => void runAskAgentDraft()}
            onConfirm={(kind) => {
              setConfirmError(null);
              setConfirm(kind);
            }}
            onStartImplementation={() => void runStartImplementation()}
            onOpenDevPage={runOpenDevPage}
            onOpenArtboard={openArtboard}
            onQuickAnnotate={(id) => {
              setImmersive(false);
              setMode({ kind: "artboard", id });
              setAnnotate(true);
              setAnnotateOffHint(false);
            }}
          />
        </SafeAreaView>
      ) : null}

      {showChrome && current ? (
        <>
          <MobileNavDrawer
            open={drawerOpen}
            theme={theme}
            t={t}
            view={current}
            active={mode}
            openDecisions={openDecisionCount}
            onClose={() => setDrawerOpen(false)}
            onSelectOverview={() => {
              setDrawerOpen(false);
              openOverview();
            }}
            onSelectArtboard={(id) => {
              setDrawerOpen(false);
              openArtboard(id);
            }}
            onSelectReport={(id) => {
              setDrawerOpen(false);
              openReport(id);
            }}
          />
          <MobileMoreMenu open={menuOpen} theme={theme} title={t("more")} closeLabel={t("close")} actions={moreActions} onClose={() => setMenuOpen(false)} />
        </>
      ) : null}
      <MobileHistoryDialog
        open={historyOpen}
        theme={theme}
        t={t}
        workflow={historyWorkflow}
        activeBaseline={historyWorkflow?.activeBaseline ?? null}
        comments={historyComments}
        revisions={historyRevisions}
        viewingVersion={viewingVersion}
        onSelectVersion={(version) => {
          setViewingVersion(version);
          setAnnotate(false);
        }}
        onClose={() => setHistoryOpen(false)}
      />
      <MobileConfirmDialog
        theme={theme}
        t={t}
        confirm={confirm}
        workflow={workflow}
        activeBaseline={activeBaseline}
        activeBaselineRecord={activeBaselineRecord}
        confirmVersion={confirmVersion}
        blocking={blocking}
        busy={confirmBusy}
        error={confirmError}
        onClose={() => {
          if (!confirmBusy) {
            setConfirm(null);
            setConfirmError(null);
          }
        }}
        onCancel={() => {
          setConfirm(null);
          setConfirmError(null);
        }}
        onResolveDecisions={() => {
          setConfirm(null);
          setConfirmError(null);
          openOverview();
        }}
        onConfirm={(kind) => {
          if (kind === "approve") void runApprove(blocking.length > 0);
          else if (kind === "sync") void runSyncToDev();
          else void runDiscardRevision();
        }}
      />

      <MobileCommentDraftOverlay
        theme={theme}
        t={t}
        draft={draft}
        saving={savingDraft}
        error={draftError}
        onPickStep={(delta) => {
          if (activeBoard) postCommand(activeBoard, { type: "pick-step", delta });
        }}
        onClose={() => {
          if (!savingDraft) {
            setDraft(null);
            setDraftError(null);
            if (activeBoard) postCommand(activeBoard, { type: "clear-selection" });
          }
        }}
        onCancel={() => {
          setDraft(null);
          setDraftError(null);
          if (activeBoard) postCommand(activeBoard, { type: "clear-selection" });
        }}
        onChangeText={(text) => setDraft((pending) => (pending ? { ...pending, text } : pending))}
        onSubmit={() => void submitDraft()}
      />
      <MobileCommentDialog
        theme={theme}
        t={t}
        comment={openComment}
        readOnly={isReadOnly}
        busy={commentBusy}
        error={commentError}
        onUpdate={updateOpenComment}
        onDelete={deleteOpenComment}
        onClose={() => {
          if (!commentBusy) {
            setOpenComment(null);
            setCommentError(null);
          }
        }}
      />
      <MobileGateResultDialog
        open={gateOpen}
        theme={theme}
        t={t}
        result={gateResult}
        artboards={artboards}
        busy={gateBusy}
        onRerun={() => void runMobileGate(false)}
        onAttachReport={!isReadOnly ? () => void runMobileGate(true) : undefined}
        onOpenReport={(reportId) => {
          setGateOpen(false);
          openReport(reportId);
        }}
        onLocateArtboard={(id) => openArtboard(id)}
        onClose={() => setGateOpen(false)}
      />
      <MobilePendingCommentsSheet
        open={commentsOpen}
        theme={theme}
        t={t}
        pendingComments={pendingComments}
        allComments={current?.comments ?? []}
        artboards={artboards}
        activeBoard={activeBoard}
        openTotal={openTotal}
        agentId={agentId}
        sendDisabledReason={sendDisabledReason}
        isReadOnly={isReadOnly}
        sending={sendingComments}
        error={commentsError}
        onClose={() => {
          if (!sendingComments) {
            setCommentsOpen(false);
            setCommentsError(null);
          }
        }}
        onLocate={locateComment}
        onAddAnother={addAnotherComment}
        onSend={() => void sendPendingComments()}
      />
      {inlineNotice ? (
        <View style={{ pointerEvents: "box-none", position: "absolute", left: 12, right: 12, bottom: 96, zIndex: 90, elevation: 12 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("inlineNotice")} onPress={() => setInlineNotice(null)}
            style={{
              flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10,
              borderWidth: 1, borderColor: inlineNotice.variant === "error" ? colors.statusDanger : inlineNotice.variant === "warning" ? colors.statusWarning : colors.statusSuccess,
              backgroundColor: colors.surface2, shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 8, shadowOffset: { width: 0, height: 2 },
            }}>
            <Text style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>{inlineNotice.message}</Text>
            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foregroundMuted, fontSize: size.meta }}>{t("close")}</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

