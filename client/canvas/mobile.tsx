import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { copyText, HtmlFrame, type HtmlFrameHandle, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Linking, Pressable, SafeAreaView, Text, TextInput, View } from "react-native";
import {
  type Anchor,
  type ArtboardLayout,
  type Comment,
  type CommentStatus,
  effectiveArtboardLayout,
} from "../../shared/canvas/design";
import {
  type ArtboardView,
  addComment,
  approveDesign,
  type DesignSummary,
  type DesignView,
  discardRevision,
  getDesign,
  getDesignVersion,
  getReport,
  handoffDesign,
  listDesigns,
  markCommentsSent,
  publishDesign,
  resolveDecision,
  startRevision,
  syncRevisionToDev,
} from "../../shared/canvas/rpc";
import { commentsPrompt, newDesignPrompt } from "../../shared/canvas/prompts";
import { isStarterPlaceholderDesign, starterDraftPrompt } from "../../shared/canvas/view";
import { HOST_CAPS, PROTOCOL_MARK, RUNTIME_REV, type RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import type { CallRpc } from "../design-canvas-view";
import { ImageStage, type ImageStageHandle } from "./image-stage";
import { MobileMoreMenu, MobileNavDrawer, type MobileMoreAction } from "./mobile-drawer";
import {
  blockingOpenDecisions,
  groupArtboardsByStage,
  needsDevSyncOf,
  openDecisionsOf,
  type MobileCanvasMode,
} from "./mobile-overview";
import { MobileOverview } from "./mobile-overview";
import { MobileReport } from "./mobile-report";
import { fitScale, parseRuntimeMessage, previewHtml } from "./preview";

/** The phone's zoom pill drives the page through this handle, since only the page owns its fit. */
interface PageCanvasControl {
  toggleFit(): void;
}

/** How the phone viewer lays out an artboard: at its designed desktop width, or reflowed to the phone. */
type ViewMode = "desktop" | "phone";
type ConfirmKind = "approve" | "sync" | "discard";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The pin colours the desktop runtime uses, so a comment looks the same on both. */
const PIN_COLORS: Record<CommentStatus, string> = { pending: "#d97757", sent: "#3b82f6", resolved: "#16a34a" };
const STATUS_LABELS = { pending: "status_pending", sent: "status_sent", resolved: "status_resolved" } as const;
/** The comparison overlay cycles off, 50%, 30%, 70% and back off. */
const COMPARE_OPACITIES = [0, 0.5, 0.3, 0.7] as const;
const compareOpacity = (step: number): number => COMPARE_OPACITIES[step] ?? 0;

const space = { xs: 4, sm: 8, md: 12, lg: 16 } as const;
const font = { meta: 12, small: 13, body: 14, title: 16, lg: 20 } as const;
const radius = { sm: 6, md: 8, lg: 12, full: 999 } as const;

/**
 * The design as a phone shows it: one compact top bar, switchable overview/artboard/report
 * body and a fixed three-slot bottom bar. Reading, annotating and workflow actions are all
 * available here; tweaks and element moves stay on the desktop and web canvas.
 */
export interface MobileCanvasPanelProps {
  theme: PluginTheme;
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
  /** RPC caller supplied by surfaces outside a contributed plugin surface (e.g. the chat footer). */
  rpc?: CallRpc;
  /** Starts an implementation page for a confirmed design (wired to the host canvas handoff). */
  onStartImplementation?(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
  /** Opens the design library from the overflow menu when the host supports it. */
  onOpenLibrary?(): void;
  /** Opens the nearby-designs switcher from the overflow menu when other designs exist. */
  onSwitchDesign?(): void;
  /** Renames the open design from the overflow menu. */
  onRenameDesign?(): void;
  /** Opens the design library's storage & retention dialog from the overflow menu. */
  onOpenStorage?(): void;
  t(key: string, values?: Record<string, string | number>): string;
}

export function MobileCanvasPanel(props: MobileCanvasPanelProps) {
  if (props.rpc) return <MobileCanvasPanelBody {...props} callRpc={props.rpc} />;
  return <MobileCanvasPanelWithHostRpc {...props} />;
}

function MobileCanvasPanelWithHostRpc(props: MobileCanvasPanelProps) {
  const callListDesigns = useRpc(listDesigns);
  const callGetDesign = useRpc(getDesign);
  const callGetDesignVersion = useRpc(getDesignVersion);
  const callPublishDesign = useRpc(publishDesign);
  const callAddComment = useRpc(addComment);
  const callMarkCommentsSent = useRpc(markCommentsSent);
  const callHandoffDesign = useRpc(handoffDesign);
  const callApproveDesign = useRpc(approveDesign);
  const callStartRevision = useRpc(startRevision);
  const callDiscardRevision = useRpc(discardRevision);
  const callResolveDecision = useRpc(resolveDecision);
  const callSyncRevisionToDev = useRpc(syncRevisionToDev);
  const callGetReport = useRpc(getReport);
  const callRpc = useMemo<CallRpc>(() => {
    const calls = new Map<unknown, (input: never) => Promise<unknown>>([
      [listDesigns, callListDesigns],
      [getDesign, callGetDesign],
      [getDesignVersion, callGetDesignVersion],
      [publishDesign, callPublishDesign],
      [addComment, callAddComment],
      [markCommentsSent, callMarkCommentsSent],
      [handoffDesign, callHandoffDesign],
      [approveDesign, callApproveDesign],
      [startRevision, callStartRevision],
      [discardRevision, callDiscardRevision],
      [resolveDecision, callResolveDecision],
      [syncRevisionToDev, callSyncRevisionToDev],
      [getReport, callGetReport],
    ]);
    return ((contract: { name: string }, input: unknown) => {
      const handler = calls.get(contract);
      if (!handler) return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
      return handler(input as never);
    }) as CallRpc;
  }, [
    callListDesigns,
    callGetDesign,
    callGetDesignVersion,
    callPublishDesign,
    callAddComment,
    callMarkCommentsSent,
    callHandoffDesign,
    callApproveDesign,
    callStartRevision,
    callDiscardRevision,
    callResolveDecision,
    callSyncRevisionToDev,
    callGetReport,
  ]);
  return <MobileCanvasPanelBody {...props} callRpc={callRpc} />;
}

function MobileCanvasPanelBody({
  theme,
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
  onOpenStorage,
  t,
  callRpc,
}: MobileCanvasPanelProps & { callRpc: CallRpc }) {
  const colors = theme.colors;
  const size = font;
  const paseo = usePaseo();
  const toast = useToast();

  const [tabState, setTabState] = useState<{ slug: string | null }>({ slug: initialSlug });
  const [designs, setDesigns] = useState<DesignSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [view, setView] = useState<{ slug: string; view: DesignView } | null>(null);
  const [designError, setDesignError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [mode, setMode] = useState<MobileCanvasMode | null>(null);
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
  const [draft, setDraft] = useState<{ text: string; anchor: Anchor } | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  // The comment a pin was tapped for.
  const [openComment, setOpenComment] = useState<Comment | null>(null);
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
  // One frame per artboard on screen, to answer its handshake without rebuilding its page.
  const frames = useRef(new Map<string, HtmlFrameHandle>());
  // A reflowing page's measured height per view mode, readable in the same tick its `ready` reports it.
  const measuredHeights = useRef<Record<string, number>>({});
  const landedSlug = useRef<string | null>(null);

  // A task card or detail opened the design page on a specific design.
  useEffect(() => {
    if (initialSlug) setTabState({ slug: initialSlug });
  }, [initialSlug]);

  // What is on screen, for the cheap version check a refresh starts with.
  const loaded = useRef(view);
  loaded.current = view;
  const request = useRef(0);
  const activeSlugRef = useRef<string | null>(initialSlug);

  const loadDesigns = useCallback(async () => {
    setListError(null);
    try {
      const result = await callRpc(listDesigns, { workspaceId });
      setDesigns(result.designs);
      return result.designs;
    } catch (failure) {
      setListError(describe(failure));
      return null;
    }
  }, [callRpc, workspaceId]);

  const loadDesign = useCallback(
    async (slug: string) => {
      const token = ++request.current;
      setDesignError(null);
      try {
        const current = loaded.current;
        if (current?.slug === slug) {
          const { version } = await callRpc(getDesignVersion, { workspaceId, slug });
          if (token !== request.current || activeSlugRef.current !== slug) return;
          if (version === current.view.version) return;
        }
        const next = await callRpc(getDesign, { workspaceId, slug });
        if (token !== request.current || activeSlugRef.current !== slug) return;
        setView({ slug, view: next });
      } catch (failure) {
        if (token === request.current && activeSlugRef.current === slug) setDesignError(describe(failure));
      }
    },
    [callRpc, workspaceId],
  );

  useEffect(() => {
    void loadDesigns();
  }, [loadDesigns]);

  // The design on screen: the one the tab remembers, else the first one there is.
  const activeSlug = useMemo(() => {
    const wanted = tabState.slug;
    if (designs === null) return wanted;
    if (wanted && designs.some((design) => design.slug === wanted)) return wanted;
    return designs[0]?.slug ?? null;
  }, [tabState.slug, designs]);
  activeSlugRef.current = activeSlug;

  useEffect(() => {
    if (activeSlug !== tabState.slug) setTabState({ slug: activeSlug });
  }, [activeSlug, tabState.slug]);

  useEffect(() => {
    if (!activeSlug) {
      request.current++;
      setView(null);
      setDesignError(null);
      return;
    }
    void loadDesign(activeSlug);
  }, [activeSlug, loadDesign]);

  useEffect(() => () => clearTimeout(annotateOffTimer.current ?? undefined), []);

  function toggleAnnotate() {
    clearTimeout(annotateOffTimer.current ?? undefined);
    annotateOffTimer.current = null;
    if (annotate) {
      setAnnotate(false);
      setAnnotateOffHint(true);
      annotateOffTimer.current = setTimeout(() => setAnnotateOffHint(false), 2500);
    } else {
      setAnnotate(true);
      setAnnotateOffHint(false);
    }
  }

  // A different design starts fresh: landing, page state and transient modals reset.
  useEffect(() => {
    setHeights({});
    measuredHeights.current = {};
    setViewMode("desktop");
    pendingCenter.current.clear();
    pageScales.current = {};
    pagePans.current = {};
    setPublished(null);
    setPublishError(null);
    setAnnotate(false);
    setAnnotateOffHint(false);
    setDraft(null);
    setOpenComment(null);
    setCommentsOpen(false);
    setCommentsError(null);
    setCompareStep(0);
    setMode(null);
    setDrawerOpen(false);
    setMenuOpen(false);
    setHistoryOpen(false);
    setConfirm(null);
    setConfirmError(null);
    landedSlug.current = null;
  }, [activeSlug]);

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const list = await loadDesigns();
      const kept = tabState.slug && list?.some((design) => design.slug === tabState.slug) ? tabState.slug : null;
      const slug = kept ?? list?.[0]?.slug ?? null;
      // A design the list just revealed loads through the selection effect instead.
      if (slug && slug === activeSlug) await loadDesign(slug);
    } finally {
      setRefreshing(false);
    }
  }

  const current = view && view.slug === activeSlug ? view.view : null;
  const artboards = useMemo(() => (current?.manifest ? current.artboards : []), [current]);
  const stages = current?.stages ?? [];
  const reports = current?.reports ?? [];
  const workflow = current?.workflow;
  const isReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");
  const starter = isStarterPlaceholderDesign(current);
  const openByArtboard = useMemo(() => {
    const counts = new Map<string, number>();
    for (const comment of current?.comments ?? []) {
      if (comment.status === "pending") counts.set(comment.anchor.artboardId, (counts.get(comment.anchor.artboardId) ?? 0) + 1);
    }
    return counts;
  }, [current]);
  const openTotal = useMemo(() => (current?.comments ?? []).filter((comment) => comment.status === "pending").length, [current]);
  const pendingComments = useMemo(
    () =>
      (current?.comments ?? [])
        .filter((comment) => comment.status === "pending")
        .sort((a, b) => a.number - b.number),
    [current],
  );
  const activeBoard = mode?.kind === "artboard" ? artboards.find((artboard) => artboard.id === mode.id) ?? null : null;
  const reportMeta = mode?.kind === "report" ? reports.find((report) => report.id === mode.id) ?? null : null;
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

  // First load of a design lands on the requested artboard/report, else the overview when review, revisions, decisions or dev sync need attention.
  useEffect(() => {
    if (!current || !activeSlug) return;
    const landing = `${activeSlug}:${initialReportId ?? ""}:${initialArtboardId ?? ""}`;
    if (landedSlug.current === landing) return;
    landedSlug.current = landing;
    if (initialArtboardId && current.artboards.some((artboard) => artboard.id === initialArtboardId)) {
      setMode({ kind: "artboard", id: initialArtboardId });
      return;
    }
    if (initialReportId && current.reports.some((report) => report.id === initialReportId)) {
      setMode({ kind: "report", id: initialReportId });
      return;
    }
    const w = current.workflow;
    const attention =
      w.state === "in_review" ||
      w.state === "revising" ||
      w.decisions.some((decision) => decision.status === "open") ||
      needsDevSyncOf(w, current.devAgents ?? []);
    const first = current.artboards[0];
    if (attention || !first) setMode({ kind: "overview" });
    else setMode({ kind: "artboard", id: first.id });
  }, [current, activeSlug, initialReportId, initialArtboardId]);

  // Keep the mode valid as designs refresh.
  useEffect(() => {
    if (!current || !mode) return;
    if (mode.kind === "artboard" && !artboards.some((artboard) => artboard.id === mode.id)) {
      const first = artboards[0];
      setMode(first ? { kind: "artboard", id: first.id } : { kind: "overview" });
    } else if (mode.kind === "report" && !reports.some((report) => report.id === mode.id)) {
      setMode({ kind: "overview" });
    }
  }, [current, mode, artboards, reports]);

  // Each artboard picks its own comfortable initial view mode: flow reflows, diagram/fixed fit the screen.
  useEffect(() => {
    if (!activeBoard) return;
    const layout = effectiveArtboardLayout(activeBoard);
    setViewMode(layout === "flow" ? "phone" : "desktop");
    setCompareStep(0);
    setAnnotate(false);
    // Only an artboard change resets the mode; layout edits keep the reader's choice until remount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBoard?.id]);

  // A picture has no elements to pick.
  useEffect(() => {
    if (activeBoard?.kind === "image") setAnnotate(false);
  }, [activeBoard?.id, activeBoard?.kind]);

  const muted = { color: colors.foregroundMuted, fontSize: size.small };
  const errorText = { color: colors.statusDanger, fontSize: size.small };

  function openOverview() {
    setAnnotate(false);
    setMode({ kind: "overview" });
  }

  function openArtboard(id: string) {
    setAnnotate(false);
    setMode({ kind: "artboard", id });
  }

  function openReport(id: string) {
    setAnnotate(false);
    setMode({ kind: "report", id });
  }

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

  /** The scale that shows a whole artboard: fitting shrinks a page to the viewer, never enlarges it. */
  function fitFor(artboard: ArtboardView): number {
    const frame = frameSize(artboard);
    return fitScale(frame.width, frame.height, viewWidth, viewHeight);
  }

  const activeFit = activeBoard ? fitFor(activeBoard) : 1;
  const activeScale = activeBoard ? (pageScales.current[scaleKey(activeBoard)] ?? 1) : 1;
  const activeFitted = activeFit < 1 && Math.abs(activeScale - activeFit) < 0.005;
  const activePercent = Math.round(activeScale * 100);

  /** The natural starting scale for a freshly opened artboard/view mode. */
  function defaultScaleFor(artboard: ArtboardView): number {
    if (viewMode === "phone" && effectiveArtboardLayout(artboard) === "flow") return 1;
    return fitFor(artboard);
  }

  /** Sends one command to a page: every command carries the marker the runtime filters by. */
  function postCommand(artboard: ArtboardView, command: RuntimeCommand): void {
    frames.current.get(artboard.id)?.postMessage({ mark: PROTOCOL_MARK, ...command });
  }

  function sendScale(artboard: ArtboardView, scale: number, center = false): void {
    postCommand(artboard, { type: "page-zoom", scale, viewport: zoomViewport(artboard), ...(center ? { center: true } : {}) });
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
      return;
    }
    if (parsed.type === "page-scale") {
      // A pinch in flight only updates the readout; the scale it settles on is the one to keep.
      if (parsed.active === true) return;
      const key = scaleKey(artboard);
      const pan = parsed.pan ?? { x: 0, y: 0 };
      const previousPan = pagePans.current[key];
      // The page reports after every gesture, so only a changed view is worth a render.
      if (previousPan?.x === pan.x && previousPan?.y === pan.y && pageScales.current[key] === parsed.scale) return;
      pageScales.current = { ...pageScales.current, [key]: parsed.scale };
      pagePans.current = { ...pagePans.current, [key]: pan };
      setPageScaleTick((tick) => tick + 1);
      return;
    }
    if (parsed.type === "pick") {
      // A pick opens the comment sheet only while the annotate tool is on.
      if (!annotate) return;
      const picked = parsed.anchor ?? parsed.picked;
      setDraft({ text: "", anchor: { artboardId: artboard.id, ...picked } });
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

  // A viewer that changed size shows the page's stored zoom inside the new window.
  useEffect(() => {
    if (canvasWidth <= 0 || !activeBoard) return;
    postCommand(activeBoard, {
      type: "page-zoom",
      scale: pageScales.current[scaleKey(activeBoard)] ?? defaultScaleFor(activeBoard),
      viewport: zoomViewport(activeBoard),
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
    const fit = fitScale(width, Math.max(1, height), viewWidth, viewHeight);
    const natural = next === "phone" && effectiveArtboardLayout(activeBoard) === "flow" ? 1 : fit;
    pageScales.current = { ...pageScales.current, [`${activeBoard.id}:${next}`]: natural };
    setPageScaleTick((tick) => tick + 1);
  }

  // Annotate is a mode of each page, so the switch reaches the page on screen.
  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "annotate", on: annotate });
  }, [annotate, artboards]);

  /** The report's extra pages open in the browser; a phone without a handler keeps the link copyable. */
  async function openUrl(url: string) {
    try {
      await Linking.openURL(url);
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
      const report = await callRpc(publishDesign, { workspaceId, slug: wanted, title: wantedTitle });
      setPublished({
        slug: wanted,
        url: report.url,
        compareUrl: report.compareUrl ?? null,
        pdfUrl: report.pdfUrl ?? null,
      });
      await copyLink(report.url);
    } catch (failure) {
      const message = describe(failure);
      const text = /report-hub was not found/.test(message) ? t("hubUnavailable") : t("publishFailed", { error: message });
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
      await callRpc(addComment, { workspaceId, slug, body, anchor: pending.anchor });
      if (activeSlugRef.current !== slug) return;
      setDraft(null);
      // The new comment changed the design's version, so this reads the design back with its pins.
      await loadDesign(slug);
    } catch (failure) {
      if (activeSlugRef.current === slug) setDraftError(describe(failure));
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
      await paseo.agents.ref(agentId).send(newDesignPrompt(text, current?.directory ?? ""));
      setBrief("");
      setSent(true);
    } catch (failure) {
      setSendError(describe(failure));
    } finally {
      setSending(false);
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
      setCommentsError(sendDisabledReason ?? t("mobileNoAgent"));
      return;
    }
    setSendingComments(true);
    setCommentsError(null);
    try {
      await paseo.agents.ref(agentId).send(commentsPrompt(slug, current.manifest, batch, current.directory));
      await callRpc(markCommentsSent, { workspaceId, slug, ids: batch.map((comment) => comment.id) });
      if (activeSlugRef.current !== slug) return;
      await loadDesign(slug);
      setCommentsOpen(false);
      toast.show(t("sent", { count: batch.length }), { variant: "success" });
    } catch (failure) {
      if (activeSlugRef.current === slug) setCommentsError(describe(failure));
    } finally {
      setSendingComments(false);
    }
  }

  function requestId(kind: string): string {
    return `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  async function resolveDecisionRpc(decisionId: string, chosenOptionId: string | null): Promise<void> {
    if (!activeSlug || !workflow) return;
    const result = await callRpc(resolveDecision, {
      workspaceId,
      slug: activeSlug,
      decisionId,
      chosenOptionId,
    });
    applyWorkflow(activeSlug, result.workflow);
  }

  async function runApprove(acceptRecommended: boolean): Promise<void> {
    if (!activeSlug || !workflow || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const result = await callRpc(approveDesign, {
        workspaceId,
        slug: activeSlug,
        requestId: requestId("approve"),
        ...(acceptRecommended ? { acceptRecommendedDefaults: true } : {}),
      });
      applyWorkflow(activeSlug, result.workflow);
      setConfirm(null);
      toast.show(t("approvedToast", { version: result.baseline.version }), { variant: "success" });
    } catch (failure) {
      setConfirmError(describe(failure));
    } finally {
      setConfirmBusy(false);
    }
  }

  async function runStartRevision(): Promise<void> {
    if (!activeSlug || actionBusy) return;
    setActionBusy("revision");
    try {
      const result = await callRpc(startRevision, { workspaceId, slug: activeSlug });
      applyWorkflow(activeSlug, result.workflow);
      toast.show(t("revisionStartedToast", { version: result.workflow.workingVersion }), { variant: "success" });
    } catch (failure) {
      toast.error(t("actionFailed", { error: describe(failure) }));
    } finally {
      setActionBusy(null);
    }
  }

  async function runDiscardRevision(): Promise<void> {
    if (!activeSlug || !workflow || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const result = await callRpc(discardRevision, {
        workspaceId,
        slug: activeSlug,
        confirm: true,
        requestId: requestId("discard"),
      });
      applyWorkflow(activeSlug, result.workflow);
      setConfirm(null);
      toast.show(t("discardedToast"), { variant: "success" });
    } catch (failure) {
      setConfirmError(describe(failure));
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
      const result = await callRpc(syncRevisionToDev, {
        workspaceId,
        slug: activeSlug,
        baselineVersion,
        requestId: requestId("sync"),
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
      toast.show(t("syncedToast"), { variant: "success" });
    } catch (failure) {
      setConfirmError(describe(failure));
    } finally {
      setConfirmBusy(false);
    }
  }

  async function runAskAgentDraft(): Promise<void> {
    if (!activeSlug || !current?.manifest || actionBusy) return;
    if (!agentId || sendDisabledReason) {
      toast.show(t("starterNoAgent"), { variant: "warning" });
      return;
    }
    setActionBusy("draft");
    try {
      await paseo.agents.ref(agentId).send(starterDraftPrompt(current.manifest.title, activeSlug));
      toast.show(t("starterDraftSent"), { variant: "success" });
    } catch (failure) {
      toast.show(t("starterDraftFailed", { error: describe(failure) }), { variant: "error" });
    } finally {
      setActionBusy(null);
    }
  }

  async function runStartImplementation(): Promise<void> {
    if (!activeSlug || !current?.manifest || actionBusy) return;
    if (!onStartImplementation) {
      toast.error(t("startImplementationUnavailable"));
      return;
    }
    setActionBusy("start");
    try {
      const { prompt } = await callRpc(handoffDesign, { workspaceId, slug: activeSlug });
      await onStartImplementation({ slug: activeSlug, title: current.manifest.title, prompt });
      toast.show(t("implementationStartedToast"), { variant: "success" });
    } catch (failure) {
      toast.error(t("startImplementationFailed", { error: describe(failure) }));
    } finally {
      setActionBusy(null);
    }
  }

  function runOpenDevPage(): void {
    const first = devAgents[0];
    if (first && openAgent) openAgent(first.agentId);
    else toast.error(t("openDevPageFailed"));
  }

  function notice(text: string, retry = false) {
    return (
      <View style={{ padding: 24, gap: 12 }}>
        <Text style={muted}>{text}</Text>
        {retry ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t("retry")} onPress={() => void refresh()}>
            <Text style={{ color: colors.accent, fontSize: size.small }}>{t("retry")}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  function skeleton() {
    return (
      <View style={{ flex: 1, padding: 16, gap: 12 }}>
        <View style={{ height: 30, width: "55%", borderRadius: 8, backgroundColor: colors.surface1 }} />
        <View
          style={{
            flex: 1,
            borderRadius: 14,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            padding: 16,
            gap: 12,
          }}
        >
          <View style={{ height: 18, width: "70%", borderRadius: 6, backgroundColor: colors.surface2 }} />
          <View style={{ height: 12, width: "90%", borderRadius: 6, backgroundColor: colors.surface2 }} />
          <View style={{ height: 12, width: "64%", borderRadius: 6, backgroundColor: colors.surface2 }} />
          <View style={{ height: 96, borderRadius: 10, backgroundColor: colors.surface2, marginTop: 4 }} />
        </View>
        <View style={{ alignItems: "center", flexDirection: "row", gap: 8, paddingHorizontal: 4 }}>
          <ActivityIndicator size="small" color={colors.foregroundMuted} />
          <Text style={muted}>{t("loading")}</Text>
        </View>
      </View>
    );
  }

  function badge(count: number) {
    return (
      <View
        style={{
          minWidth: 22,
          height: 20,
          paddingHorizontal: 7,
          borderRadius: 10,
          alignItems: "center",
          justifyContent: "center",
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface2,
        }}
      >
        <Text style={{ color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>{count}</Text>
      </View>
    );
  }

  function documentFor(artboard: ArtboardView): string {
    const key = `${artboard.id}:${artboard.version}`;
    const cached = documents.current.get(key);
    if (cached !== undefined) return cached;
    const html = artboard.html === null ? "" : previewHtml(artboard.html);
    if (documents.current.size > 96) documents.current.clear();
    documents.current.set(key, html);
    return html;
  }

  function pager() {
    const index = Math.max(0, artboards.findIndex((item) => item.id === activeBoard?.id));
    const artboard = activeBoard;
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
              index={index}
              total={artboards.length}
              html={artboard.html === null ? null : documentFor(artboard)}
              open={openByArtboard.get(artboard.id) ?? 0}
              viewport={{ width: viewWidth, height: viewHeight }}
              viewMode={viewMode}
              measuredHeight={heights[heightKey(artboard)]}
              zoom={pageScales.current[scaleKey(artboard)]}
              pan={pagePans.current[scaleKey(artboard)] ?? { x: 0, y: 0 }}
              annotate={annotate && artboard.kind !== "image"}
              pins={boardComments}
              compare={
                compareBoard?.image ? { source: compareBoard.image, opacity: compareOpacity(compareStep) } : null
              }
              onOpenComment={setOpenComment}
              fit={fitFor(artboard)}
              onScale={(scale, center) => sendScale(artboard, scale, center)}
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
              }}
              badge={badge}
            />
          ) : null}
        </View>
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
      />
    );
  }

  function reportView() {
    if (!reportMeta || !activeSlug) return notice(t("reportMissing"), true);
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

  function emptyState() {
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24, gap: 12 }}>
        <Text style={{ color: colors.foreground, fontSize: size.lg, fontWeight: "600" }}>{t("emptyTitle")}</Text>
        <Text style={muted}>{t("mobileEmptyHint")}</Text>
        {agentId && !sendDisabledReason ? (
          <>
            {openAgent && agentId ? (
              <Pressable accessibilityRole="button" accessibilityLabel={t("openAgentChat")} onPress={() => openAgent(agentId)} style={{ alignSelf: "flex-start", paddingHorizontal: 12, minHeight: 44, justifyContent: "center", borderRadius: 10, borderWidth: 1, borderColor: colors.border }}>
                <Text style={{ color: colors.accent, fontSize: size.body }}>{t("openAgentChat")}</Text>
              </Pressable>
            ) : null}
            <TextInput
              value={brief}
              onChangeText={setBrief}
              multiline
              placeholder={t("briefPlaceholder")}
              placeholderTextColor={colors.foregroundMuted}
              accessibilityLabel={t("briefPlaceholder")}
              style={{
                minHeight: 88,
                paddingHorizontal: 12,
                paddingTop: 10,
                paddingBottom: 10,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                color: colors.foreground,
                fontSize: size.body,
                textAlignVertical: "top",
              }}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("startDesign")}
              disabled={!canSend}
              onPress={() => void send()}
              style={{
                alignSelf: "flex-start",
                paddingHorizontal: 14,
                minHeight: 44,
                borderRadius: 10,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: canSend ? colors.accent : colors.surface2,
              }}
            >
              <Text style={{ color: canSend ? colors.accentForeground : colors.foregroundMuted, fontSize: size.body }}>
                {sending ? t("sending") : t("startDesign")}
              </Text>
            </Pressable>
            {sent ? <Text style={muted}>{t("startedDesign")}</Text> : null}
            {sendError ? <Text style={errorText}>{t("error", { error: sendError })}</Text> : null}
          </>
        ) : (
          <Text style={muted}>{t("mobileNoAgent")}</Text>
        )}
        <Pressable accessibilityRole="button" onPress={() => void refresh()}>
          <Text style={{ color: colors.accent, fontSize: size.small }}>{t("refresh")}</Text>
        </Pressable>
      </ScrollView>
    );
  }

  const canSend = brief.trim() !== "" && agentId !== null && !sending;

  function statusLabel(): string | null {
    if (isReadOnly) return workflow?.activeBaseline ? `${t("statusArchived")} · ${workflow.activeBaseline}` : t("statusArchived");
    if (!workflow) return null;
    if (workflow.state === "drafting") return t("statusDraft");
    if (workflow.state === "in_review") return t("statusInReview");
    if (workflow.state === "revising") return t("statusRevising", { version: workflow.workingVersion });
    return t("statusApproved", { version: workflow.activeBaseline ?? workflow.workingVersion });
  }

  const orderedArtboards = useMemo(() => {
    if (!current) return [];
    const { groups, other } = groupArtboardsByStage(current.stages, current.artboards);
    return [...groups.flatMap((group) => group.artboards), ...other];
  }, [current]);
  const activeOrder = activeBoard ? orderedArtboards.findIndex((artboard) => artboard.id === activeBoard.id) : -1;
  const directoryLabel = (() => {
    if (!mode || mode.kind === "overview") return t("overviewLabel");
    if (mode.kind === "report") return t("report");
    if (!activeBoard) return t("overviewLabel");
    const group = current
      ? groupArtboardsByStage(current.stages, current.artboards).groups.find((entry) =>
          entry.artboards.some((artboard) => artboard.id === activeBoard.id),
        )
      : undefined;
    if (group) {
      const index = group.artboards.findIndex((artboard) => artboard.id === activeBoard.id);
      return `${group.stage.title} · ${index + 1}/${group.artboards.length}`;
    }
    const index = artboards.findIndex((artboard) => artboard.id === activeBoard.id);
    return `${activeBoard.title} · ${index + 1}/${artboards.length}`;
  })();

  const topBar = (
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
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("back")}
          onPress={onClose}
          style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.md }}
        >
          <Icon name="ChevronLeft" size={19} color={colors.foreground} />
        </Pressable>
      ) : null}
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: size.body, fontWeight: "600" }}>
          {title ?? t("panelTitle")}
        </Text>
        {statusLabel() ? (
          <View style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.full, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
            <Text numberOfLines={1} style={{ color: isReadOnly ? colors.foregroundMuted : workflow?.state === "in_review" ? colors.statusWarning : colors.accent, fontSize: size.meta, fontWeight: "600" }}>
              {statusLabel()}
            </Text>
          </View>
        ) : null}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("more")}
        onPress={() => setMenuOpen(true)}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.md }}
      >
        <Icon name="Ellipsis" size={19} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );

  function shareAction() {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("actionShare")}
        accessibilityState={{ disabled: publishing || !current?.manifest, busy: publishing }}
        disabled={publishing || !current?.manifest}
        onPress={() => void deliver()}
        style={({ pressed }) => ({
          flex: 1,
          minHeight: 44,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: colors.accent,
          backgroundColor: colors.surface1,
          opacity: publishing || !current?.manifest ? 0.45 : pressed ? 0.8 : 1,
        })}
      >
        {publishing ? (
          <ActivityIndicator size="small" color={colors.accent} />
        ) : (
          <Text numberOfLines={1} style={{ color: colors.accent, fontSize: size.small, fontWeight: "600" }}>{t("actionShare")}</Text>
        )}
      </Pressable>
    );
  }

  function bottomBar() {
    if (!current?.manifest || !workflow) return null;
    if (mode?.kind === "report") {
      return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.sm, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.surface0 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("actionBackOverview")}
            onPress={openOverview}
            style={({ pressed }) => ({ flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, borderRadius: radius.md, backgroundColor: colors.surface1, opacity: pressed ? 0.8 : 1 })}
          >
            <Icon name="ChevronLeft" size={16} color={colors.foreground} />
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>{t("actionBackOverview")}</Text>
          </Pressable>
          {shareAction()}
        </View>
      );
    }

    const hasPending = openTotal > 0;
    const middleDisabled = hasPending ? false : isReadOnly || !activeBoard || activeBoard.kind === "image";
    const middleLabel = hasPending ? t("pendingSlot", { count: openTotal }) : annotate ? t("annotateDone") : t("commentsSlot");
    const middleA11y = hasPending ? t("comments") : t("annotate");
    const onMiddle = () => {
      if (hasPending) {
        setCommentsError(null);
        setCommentsOpen(true);
      } else if (activeBoard && activeBoard.kind !== "image" && !isReadOnly) {
        toggleAnnotate();
      }
    };

    const primary = (() => {
      if (isReadOnly || !current?.manifest) {
        return { key: "share", label: t("actionShare"), disabled: publishing, onPress: () => void deliver() };
      }
      if (workflow.state === "drafting" && starter) {
        return {
          key: "ask-agent-draft",
          label: t("actionAskAgentDraft"),
          disabled: actionBusy !== null,
          onPress: () => void runAskAgentDraft(),
        };
      }
      if (workflow.state === "drafting" || workflow.state === "in_review") {
        return {
          key: "confirm-design",
          label: t("actionConfirmDesign"),
          disabled: actionBusy !== null,
          onPress: () => {
            setConfirmError(null);
            setConfirm("approve");
          },
        };
      }
      if (workflow.state === "revising") {
        return {
          key: "confirm-revision",
          label: t("actionConfirmRevision"),
          disabled: actionBusy !== null,
          onPress: () => {
            setConfirmError(null);
            setConfirm("approve");
          },
        };
      }
      if (devAgents.length === 0) {
        return {
          key: "start-implementation",
          label: t("actionStartImplementation"),
          disabled: actionBusy !== null,
          onPress: () => void runStartImplementation(),
        };
      }
      if (needsSync) {
        return {
          key: "sync-dev",
          label: t("actionSyncToDev"),
          disabled: actionBusy !== null,
          onPress: () => {
            setConfirmError(null);
            setConfirm("sync");
          },
        };
      }
      return { key: "open-dev", label: t("actionOpenDevPage"), disabled: false, onPress: runOpenDevPage };
    })();

    const atFirst = activeOrder <= 0;
    const atLast = activeOrder < 0 || activeOrder >= orderedArtboards.length - 1;
    return (
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.sm,
          paddingTop: space.sm,
          paddingBottom: space.sm,
          borderTopWidth: 1,
          borderTopColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        {mode?.kind === "artboard" && activeBoard ? (
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("artboardPrev")}
              accessibilityState={{ disabled: atFirst }}
              disabled={atFirst}
              onPress={() => { const target = orderedArtboards[activeOrder - 1]; if (target) openArtboard(target.id); }}
              style={{ width: 30, minHeight: 44, alignItems: "center", justifyContent: "center", opacity: atFirst ? 0.35 : 1 }}
            >
              <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "600" }}>{"<"}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("catalog")}
              onPress={() => setDrawerOpen(true)}
              style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 2, paddingHorizontal: 4, backgroundColor: pressed ? colors.surface2 : "transparent" })}
            >
              <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>{directoryLabel}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: size.meta }}>▴</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("artboardNext")}
              accessibilityState={{ disabled: atLast }}
              disabled={atLast}
              onPress={() => { const target = orderedArtboards[activeOrder + 1]; if (target) openArtboard(target.id); }}
              style={{ width: 30, minHeight: 44, alignItems: "center", justifyContent: "center", opacity: atLast ? 0.35 : 1 }}
            >
              <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "600" }}>{">"}</Text>
            </Pressable>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("catalog")}
            onPress={() => setDrawerOpen(true)}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              minHeight: 44,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
              paddingHorizontal: space.sm,
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface1,
            })}
          >
            <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>{directoryLabel}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: size.meta }}>▴</Text>
          </Pressable>
        )}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={middleA11y}
          accessibilityState={{ disabled: middleDisabled, selected: annotate && !hasPending }}
          disabled={middleDisabled}
          onPress={onMiddle}
          style={({ pressed }) => ({
            flex: 0.9,
            minWidth: 0,
            minHeight: 44,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 4,
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: annotate && !hasPending ? colors.accent : colors.border,
            backgroundColor: hasPending ? colors.surface2 : annotate && !hasPending ? colors.accent : pressed ? colors.surface2 : colors.surface1,
            opacity: middleDisabled ? 0.45 : 1,
          })}
        >
          <Icon
            name={hasPending ? "MessageSquareText" : "PenLine"}
            size={14}
            color={annotate && !hasPending ? colors.accentForeground : colors.foregroundMuted}
          />
          <Text numberOfLines={1} style={{ color: annotate && !hasPending ? colors.accentForeground : colors.foreground, fontSize: size.meta, fontWeight: "600" }}>
            {middleLabel}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={primary.label}
          accessibilityState={{ disabled: primary.disabled }}
          disabled={primary.disabled}
          onPress={primary.onPress}
          style={({ pressed }) => ({
            flex: 1.15,
            minWidth: 0,
            minHeight: 44,
            alignItems: "center",
            justifyContent: "center",
            paddingHorizontal: space.sm,
            borderRadius: radius.md,
            backgroundColor: colors.accent,
            opacity: primary.disabled ? 0.5 : pressed ? 0.8 : 1,
          })}
        >
          {(actionBusy === "start" && primary.key === "start-implementation") || (actionBusy === "draft" && primary.key === "ask-agent-draft") ? (
            <ActivityIndicator size="small" color={colors.accentForeground} />
          ) : (
            <Text numberOfLines={1} style={{ color: colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>{primary.label}</Text>
          )}
        </Pressable>
      </View>
    );
  }

  const moreActions = ((): MobileMoreAction[] => {
    const actions: MobileMoreAction[] = [];
    if (mode?.kind === "artboard") {
      actions.push({
        key: "view-phone",
        label: t("menuViewPhone"),
        icon: "PenLine",
        disabled: viewMode === "phone",
        onPress: () => switchViewMode("phone"),
      });
      actions.push({
        key: "view-desktop",
        label: t("menuViewDesktop"),
        icon: "Layers",
        disabled: viewMode === "desktop",
        onPress: () => switchViewMode("desktop"),
      });
    }
    if (onSwitchDesign) actions.push({ key: "switch-design", label: t("menuSwitchDesign"), icon: "Layers", onPress: onSwitchDesign });
    if (onRenameDesign) actions.push({ key: "rename-design", label: t("renameDesign"), icon: "Pencil", onPress: onRenameDesign });
    if (onOpenStorage) actions.push({ key: "open-storage", label: t("menuOpenStorage"), icon: "HardDrive", onPress: onOpenStorage });
    actions.push({ key: "history", label: t("menuHistory"), icon: "History", onPress: () => setHistoryOpen(true) });
    if (!isReadOnly && workflow?.state === "drafting" && starter) {
      actions.push({
        key: "confirm-design",
        label: t("actionConfirmDesign"),
        icon: "Check",
        disabled: actionBusy !== null,
        onPress: () => {
          setConfirmError(null);
          setConfirm("approve");
        },
      });
    }
    if (!isReadOnly && workflow?.state === "approved") {
      actions.push({ key: "start-revision", label: t("menuStartRevision"), icon: "PenLine", disabled: actionBusy !== null, onPress: () => void runStartRevision() });
    }
    if (!isReadOnly && workflow?.state === "revising") {
      actions.push({
        key: "discard-revision",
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
    actions.push({ key: "publish", label: t("menuPublish"), icon: "Link", disabled: publishing || !current?.manifest, onPress: () => void deliver() });
    actions.push({ key: "refresh", label: t("menuRefresh"), icon: "RefreshCw", disabled: refreshing, onPress: () => void refresh() });
    if (onOpenLibrary) actions.push({ key: "library", label: t("menuOpenLibrary"), icon: "Library", onPress: onOpenLibrary });
    return actions;
  })();

  const blocking = workflow ? blockingOpenDecisions(workflow) : [];
  const activeBaseline = workflow?.activeBaseline ?? null;
  const activeBaselineRecord = activeBaseline ? workflow?.baselines.find((baseline) => baseline.version === activeBaseline) ?? null : null;
  const confirmVersion = workflow?.state === "revising" ? workflow.workingVersion : workflow?.workingVersion ?? "v1.0";

  function confirmDialog() {
    if (!confirm || !workflow) return null;
    const title =
      confirm === "sync"
        ? t("syncTitle", { version: activeBaseline ?? confirmVersion })
        : confirm === "discard"
          ? t("discardTitle")
          : workflow.state === "revising"
            ? t("confirmRevisionTitle", { version: confirmVersion })
            : t("confirmDesignTitle", { version: confirmVersion });
    return (
      <Modal
        title={title}
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !confirmBusy) {
            setConfirm(null);
            setConfirmError(null);
          }
        }}
      >
        <Modal.Content contentContainerStyle={{ gap: space.md }}>
          {confirm === "approve" ? (
            <>
              <Text style={{ color: colors.foreground, fontSize: size.body, lineHeight: 20 }}>{t("confirmDesignBody")}</Text>
              {blocking.length > 0 ? (
                <View style={{ gap: 6, padding: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.statusWarning, backgroundColor: colors.surface1 }}>
                  <Text style={{ color: colors.statusWarning, fontSize: size.small, fontWeight: "600" }}>
                    {t("blockingDecisionsTitle", { count: blocking.length })}
                  </Text>
                  {blocking.map((decision) => (
                    <Text key={decision.id} style={{ color: colors.foreground, fontSize: size.small }}>{`${decision.id} · ${decision.title}`}</Text>
                  ))}
                  <Text style={{ color: colors.foregroundMuted, fontSize: size.meta }}>{t("blockingDecisionsHint")}</Text>
                </View>
              ) : null}
            </>
          ) : null}
          {confirm === "sync" ? (
            <>
              <Text style={{ color: colors.foreground, fontSize: size.body, lineHeight: 20 }}>{t("syncBody")}</Text>
              <View style={{ gap: 4, padding: space.sm, borderRadius: radius.md, backgroundColor: colors.surface1 }}>
                {(activeBaselineRecord?.changes ?? []).length === 0 ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>{t("syncNoChanges")}</Text>
                ) : (
                  (activeBaselineRecord?.changes ?? []).map((change, index) => (
                    <Text key={index} style={{ color: colors.foreground, fontSize: size.meta, lineHeight: 18 }}>
                      {`[${t(`change${change.kind === "added" ? "Added" : change.kind === "deprecated" ? "Deprecated" : "Modified"}`)}] ${change.summary}`}
                    </Text>
                  ))
                )}
              </View>
            </>
          ) : null}
          {confirm === "discard" ? (
            <Text style={{ color: colors.foreground, fontSize: size.body, lineHeight: 20 }}>
              {t("discardBody", { version: activeBaseline ?? "-" })}
            </Text>
          ) : null}
          {confirmError ? <Text style={errorText}>{t("approveFailed", { error: confirmError })}</Text> : null}
          <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap", justifyContent: "flex-end" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cancel")}
              disabled={confirmBusy}
              onPress={() => {
                setConfirm(null);
                setConfirmError(null);
              }}
              style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>{t("cancel")}</Text>
            </Pressable>
            {confirm === "approve" && blocking.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("goResolveDecisions")}
                disabled={confirmBusy}
                onPress={() => {
                  setConfirm(null);
                  setConfirmError(null);
                  openOverview();
                }}
                style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border }}
              >
                <Text style={{ color: colors.foreground, fontSize: size.small }}>{t("goResolveDecisions")}</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                confirm === "approve"
                  ? blocking.length > 0
                    ? t("acceptRecommendedAndConfirm")
                    : t("confirm")
                  : confirm === "sync"
                    ? t("syncConfirm")
                    : t("discardConfirm")
              }
              disabled={confirmBusy}
              onPress={() => {
                if (confirm === "approve") void runApprove(blocking.length > 0);
                else if (confirm === "sync") void runSyncToDev();
                else void runDiscardRevision();
              }}
              style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: confirm === "discard" ? colors.statusDanger : colors.accent, opacity: confirmBusy ? 0.5 : 1 }}
            >
              {confirmBusy ? (
                <ActivityIndicator size="small" color={colors.accentForeground} />
              ) : (
                <Text style={{ color: colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>
                  {confirm === "approve"
                    ? blocking.length > 0
                      ? t("acceptRecommendedAndConfirm")
                      : t("confirm")
                    : confirm === "sync"
                      ? t("syncConfirm")
                      : t("discardConfirm")}
                </Text>
              )}
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    );
  }

  function historyDialog() {
    const baselines = workflow?.baselines ?? [];
    return (
      <Modal title={t("historyTitle")} open={historyOpen} onOpenChange={(open) => { if (!open) setHistoryOpen(false); }}>
        <Modal.Content scrollable={false} contentContainerStyle={{ gap: space.sm }}>
          <ScrollView style={{ maxHeight: 360 }} contentContainerStyle={{ gap: space.sm }}>
            {baselines.length === 0 ? (
              <Text style={muted}>{t("historyEmpty")}</Text>
            ) : (
              [...baselines].reverse().map((baseline) => (
                <View key={baseline.version} style={{ gap: 2, padding: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>{baseline.version}</Text>
                    {baseline.version === activeBaseline ? (
                      <Text style={{ color: colors.accent, fontSize: size.meta, fontWeight: "600" }}>{t("historyCurrent")}</Text>
                    ) : null}
                  </View>
                  <Text style={muted}>{new Date(baseline.approvedAt).toLocaleString()}</Text>
                  {baseline.note ? <Text style={{ color: colors.foreground, fontSize: size.small, lineHeight: 18 }}>{baseline.note}</Text> : null}
                  {baseline.changes.length > 0 ? (
                    <Text style={muted}>{baseline.changes.map((change) => change.summary).join("; ")}</Text>
                  ) : null}
                  {baseline.syncedAgentIds.length > 0 ? (
                    <Text style={muted}>{t("historySynced", { count: baseline.syncedAgentIds.length })}</Text>
                  ) : null}
                </View>
              ))
            )}
          </ScrollView>
        </Modal.Content>
      </Modal>
    );
  }

  const showChrome = Boolean(current?.manifest && !listError && !designError && designs && designs.length > 0);

  function body() {
    if (listError) return notice(t("error", { error: listError }), true);
    if (designs === null) return skeleton();
    if (designs.length === 0) return emptyState();
    if (!activeSlug) return notice(t("emptyTitle"), true);
    if (designError) return notice(t("error", { error: designError }), true);
    if (!current) return skeleton();
    if (!current.manifest) return notice(t("error", { error: current.error ?? t("emptyTitle") }), true);
    if (mode?.kind === "overview") return overviewView();
    if (mode?.kind === "report") return reportView();
    if (mode?.kind === "artboard" && activeBoard) return pager();
    return skeleton();
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {topBar}
      {published && published.slug === activeSlug ? (
        <View
          style={{
            gap: 6,
            paddingHorizontal: 16,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: size.small }}>
              {t("published", { url: published.url })}
            </Text>
            <Pressable accessibilityRole="button" accessibilityLabel={t("copyReportLink")} onPress={() => void copyLink(published.url)} style={{ minHeight: 44, justifyContent: "center" }}>
              <Text style={{ color: colors.accent, fontSize: size.small }}>{t("copyReportLink")}</Text>
            </Pressable>
          </View>
          {/* The hub's newer fields; a report from before them shows the report link alone. */}
          <View style={{ flexDirection: "row", gap: 16 }}>
            {[
              { label: t("report"), url: published.url },
              ...(published.compareUrl ? [{ label: t("implementationCompare"), url: published.compareUrl }] : []),
              ...(published.pdfUrl ? [{ label: t("pdf"), url: published.pdfUrl }] : []),
            ].map((item) => (
              <Pressable key={item.url} accessibilityRole="link" accessibilityLabel={item.label} onPress={() => void openUrl(item.url)} style={{ minHeight: 36, justifyContent: "center" }}>
                <Text style={{ color: colors.accent, fontSize: size.small }}>{item.label}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
      {publishError ? (
        <Text style={{ paddingHorizontal: 16, paddingVertical: 8, color: colors.statusDanger, fontSize: size.small }}>
          {publishError}
        </Text>
      ) : null}
      {body()}
      {annotateOffHint ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 16,
            right: 16,
            bottom: 84,
            alignItems: "center",
          }}
        >
          <View
            style={{
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: 14,
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: size.small }}>{t("annotateOffHint")}</Text>
          </View>
        </View>
      ) : null}
      {showChrome ? bottomBar() : null}
      <SafeAreaView style={{ backgroundColor: colors.surface0 }} />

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
          <MobileMoreMenu open={menuOpen} theme={theme} title={t("more")} actions={moreActions} onClose={() => setMenuOpen(false)} />
        </>
      ) : null}
      {historyDialog()}
      {confirmDialog()}

      <Modal
        title={t("newComment")}
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !savingDraft) {
            setDraft(null);
            setDraftError(null);
          }
        }}
      >
        <Modal.Content contentContainerStyle={{ gap: 10 }}>
          {draft ? (
            <Text numberOfLines={1} style={muted}>
              {draft.anchor.dcId || draft.anchor.text || draft.anchor.path}
            </Text>
          ) : null}
          <TextInput
            value={draft?.text ?? ""}
            onChangeText={(text) => setDraft((pending) => (pending ? { ...pending, text } : pending))}
            multiline
            autoFocus
            placeholder={t("commentPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            accessibilityLabel={t("commentPlaceholder")}
            style={{
              minHeight: 96,
              paddingHorizontal: 12,
              paddingTop: 10,
              paddingBottom: 10,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              color: colors.foreground,
              fontSize: size.body,
              textAlignVertical: "top",
            }}
          />
          {draftError ? <Text style={errorText}>{t("commentFailed", { error: draftError })}</Text> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 18 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cancel")}
              disabled={savingDraft}
              onPress={() => {
                setDraft(null);
                setDraftError(null);
              }}
              style={{ minHeight: 44, justifyContent: "center" }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: size.body }}>{t("cancel")}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("addComment")}
              disabled={savingDraft || (draft?.text.trim() ?? "") === ""}
              onPress={() => void submitDraft()}
              style={{ minHeight: 44, justifyContent: "center" }}
            >
              <Text
                style={{
                  color: savingDraft || (draft?.text.trim() ?? "") === "" ? colors.foregroundMuted : colors.accent,
                  fontSize: size.body,
                  fontWeight: "600",
                }}
              >
                {savingDraft ? t("loading") : t("addComment")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
      <Modal title={openComment ? `#${openComment.number}` : t("comments")} open={openComment !== null} onOpenChange={(open) => !open && setOpenComment(null)}>
        <Modal.Content contentContainerStyle={{ gap: 8 }}>
          {openComment ? (
            <>
              <Text style={muted}>{t(STATUS_LABELS[openComment.status])}</Text>
              <Text style={{ color: colors.foreground, fontSize: size.body }}>{openComment.body}</Text>
            </>
          ) : null}
        </Modal.Content>
      </Modal>
      <Modal
        title={t("comments")}
        open={commentsOpen}
        onOpenChange={(open) => {
          if (!open && !sendingComments) {
            setCommentsOpen(false);
            setCommentsError(null);
          }
        }}
      >
        <Modal.Content scrollable={false} contentContainerStyle={{ gap: 10 }}>
          {pendingComments.length === 0 ? (
            <Text style={muted}>{t("sendNoneHint")}</Text>
          ) : (
            <ScrollView style={{ maxHeight: 300 }} contentContainerStyle={{ gap: 8 }}>
              {pendingComments.map((comment) => {
                const board = artboards.find((candidate) => candidate.id === comment.anchor.artboardId) ?? null;
                const element = comment.anchor.dcId || comment.anchor.text || comment.anchor.path;
                return (
                  <Pressable
                    key={comment.id}
                    accessibilityRole="button"
                    accessibilityLabel={`#${comment.number}`}
                    onPress={() => locateComment(comment)}
                    style={{
                      paddingVertical: 8,
                      paddingHorizontal: 10,
                      borderRadius: 10,
                      gap: 2,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: PIN_COLORS.pending }} />
                      <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>
                        {`#${comment.number}`}
                      </Text>
                      {board ? (
                        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: size.small }}>
                          {board.title}
                        </Text>
                      ) : null}
                      <View style={{ flex: 1 }} />
                      <Text style={{ color: colors.accent, fontSize: size.small }}>{t("locate")}</Text>
                    </View>
                    <Text numberOfLines={1} style={muted}>
                      {element}
                    </Text>
                    <Text style={{ color: colors.foreground, fontSize: size.body }}>{comment.body}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          )}
          {commentsError ? <Text style={errorText}>{t("error", { error: commentsError })}</Text> : null}
          {openTotal > 0 && (agentId === null || sendDisabledReason) ? <Text style={muted}>{sendDisabledReason ?? t("mobileNoAgent")}</Text> : null}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("addAnotherComment")}
              disabled={activeBoard?.kind === "image" || sendingComments || isReadOnly}
              onPress={addAnotherComment}
              style={{ minHeight: 44, justifyContent: "center" }}
            >
              <Text
                style={{
                  color:
                    activeBoard?.kind === "image" || sendingComments || isReadOnly ? colors.foregroundMuted : colors.accent,
                  fontSize: size.small,
                }}
              >
                {t("addAnotherComment")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("send")}
              disabled={openTotal === 0 || agentId === null || Boolean(sendDisabledReason) || sendingComments}
              onPress={() => void sendPendingComments()}
              style={{
                minHeight: 44,
                paddingHorizontal: 16,
                borderRadius: 10,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor:
                  openTotal > 0 && agentId !== null && !sendDisabledReason && !sendingComments ? colors.accent : colors.surface2,
              }}
            >
              <Text
                style={{
                  color:
                    openTotal > 0 && agentId !== null && !sendDisabledReason && !sendingComments
                      ? colors.accentForeground
                      : colors.foregroundMuted,
                  fontSize: size.small,
                  fontWeight: "600",
                }}
              >
                {sendingComments ? t("sending") : t("send")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

interface PageCanvasProps {
  artboard: ArtboardView;
  index: number;
  total: number;
  html: string | null;
  open: number;
  /** The visible area under the top bar, in screen pixels: the page pans and fits inside it. */
  viewport: { width: number; height: number };
  viewMode: ViewMode;
  measuredHeight: number | undefined;
  /** The page's own scale, as it last reported it; undefined until it first says. */
  zoom: number | undefined;
  /** The page's own translate inside the frame, so pins and the overlay ride along with it. */
  pan: { x: number; y: number };
  /** A tap names an element for a comment instead of following the page. */
  annotate: boolean;
  /** Comments anchored to this artboard, drawn as numbered pins. */
  pins: Comment[];
  /** The paired screenshot laid over the page, at its opacity; null when the artboard has none. */
  compare: { source: string; opacity: number } | null;
  onOpenComment(comment: Comment): void;
  /** The scale that shows the whole artboard; the readout falls back to 100% before the page reports. */
  fit: number;
  /** The bar asks for a scale; `center` puts the content in the middle of the viewer. */
  onScale(scale: number, center?: boolean): void;
  /** The page's fit control, since only the page owns its picture stage. */
  controlRef?: { current: PageCanvasControl | null };
  onRefresh(): void;
  onMessage(message: unknown): void;
  onFrame(handle: HtmlFrameHandle | null): void;
  colors: PluginTheme["colors"];
  size: { meta: number; small: number; body: number; title: number; lg: number };
  labels: {
    pageMissing: string;
    retry: string;
    annotateHint: string;
    commentPin(number: number): string;
  };
  badge(count: number): ReactNode;
}

/**
 * One artboard filling the viewer at its designed size: the page moves itself with one finger and
 * zooms with two, so this only sizes the frame, clips it to the visible area and reports the zoom
 * the page settled on. Pins and the paired screenshot ride along with the page transform.
 */
function PageCanvas({
  artboard,
  index,
  total,
  html,
  open,
  viewport,
  viewMode,
  measuredHeight,
  zoom,
  pan,
  annotate,
  pins,
  compare,
  onOpenComment,
  fit,
  onScale,
  controlRef,
  onRefresh,
  onMessage,
  onFrame,
  colors,
  size,
  labels,
  badge,
}: PageCanvasProps) {
  const image = artboard.kind === "image" ? artboard.image : null;
  const imageRef = useRef<ImageStageHandle | null>(null);
  const fixed = artboard.height != null;
  // A fixed artboard keeps its designed size; a reflowing one uses the desktop width in desktop view
  // and the viewer's width in phone view, so the user can read the layout that was actually designed.
  const frameWidth = Math.max(1, fixed || viewMode === "desktop" ? artboard.width : viewport.width);
  const frameHeight = Math.max(1, fixed ? (artboard.height ?? 1) : (measuredHeight ?? viewport.height));
  // Center horizontally when narrower; always start at the top so a short page never floats mid-screen.
  const offsetX = frameWidth < viewport.width ? (viewport.width - frameWidth) / 2 : 0;
  const offsetY = 0;
  const scale = zoom ?? 1;
  // Fitting only ever shrinks, so a page at 100% toggles to it and a page showing it reads as fitted.
  const fitted = fit < 1 && Math.abs(scale - fit) < 0.005;
  const pill = { minHeight: 26, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 13, backgroundColor: colors.surface1 };
  const pillText = { color: colors.foregroundMuted, fontSize: size.meta };

  useEffect(() => {
    if (!controlRef) return;
    controlRef.current = {
      toggleFit: () => {
        if (image) imageRef.current?.zoomTo(fitted ? 1 : fit, !fitted);
        else onScale(fitted ? 1 : fit, !fitted);
      },
    };
    return () => {
      controlRef.current = null;
    };
  }, [controlRef, image, fitted, fit, onScale]);

  return (
    <View style={{ flex: 1, overflow: "hidden", backgroundColor: colors.surface0 }}>
      {image ? (
        <ImageStage
          key={artboard.id}
          ref={imageRef}
          source={image}
          label={artboard.title}
          frame={{ width: frameWidth, height: frameHeight }}
          viewport={viewport}
          initialScale={zoom ?? 1}
          onScale={onScale}
        />
      ) : html ? (
        <View
          style={{
            position: "absolute",
            left: offsetX,
            top: offsetY,
            width: frameWidth,
            ...(fixed ? { height: frameHeight } : null),
          }}
        >
          <HtmlFrame
            key={`${artboard.id}:${artboard.version}:${viewMode}`}
            ref={onFrame}
            html={html}
            autoHeight={fixed ? false : { min: 160, max: 6000 }}
            height={fixed ? (artboard.height ?? undefined) : measuredHeight}
            scrollEnabled={false}
            onMessage={onMessage}
          />
          {/* The page moves its own body; this layer repeats that transform for pins and the overlay. */}
          <View
            pointerEvents="box-none"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: frameWidth,
              height: frameHeight,
              transformOrigin: "left top",
              transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale }],
            }}
          >
            {compare ? (
              <View
                testID="compare-overlay"
                pointerEvents="none"
                accessible={false}
                style={{
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: frameWidth,
                  height: frameHeight,
                  opacity: compare.opacity,
                }}
              >
                <Image source={{ uri: compare.source }} resizeMode="stretch" style={{ width: frameWidth, height: frameHeight }} />
              </View>
            ) : null}
            {pins.map((comment) => {
              const dot = 24 / scale;
              const box = comment.anchor.rect;
              return (
                <Pressable
                  key={comment.id}
                  accessibilityRole="button"
                  accessibilityLabel={labels.commentPin(comment.number)}
                  onPress={() => onOpenComment(comment)}
                  style={{
                    position: "absolute",
                    left: box.x + box.width - dot / 2,
                    top: box.y - dot / 2,
                    width: dot,
                    height: dot,
                    borderRadius: dot / 2,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: PIN_COLORS[comment.status],
                    borderWidth: 1.5 / scale,
                    borderColor: colors.surface0,
                    opacity: comment.status === "resolved" ? 0.55 : 1,
                  }}
                >
                  <Text style={{ color: "#ffffff", fontSize: 12 / scale, fontWeight: "600" }}>{comment.number}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : (
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>{labels.pageMissing}</Text>
          {artboard.error ? <Text style={{ color: colors.statusDanger, fontSize: size.small }}>{artboard.error}</Text> : null}
          <Pressable accessibilityRole="button" onPress={onRefresh} style={{ minHeight: 44, justifyContent: "center" }}>
            <Text style={{ color: colors.accent, fontSize: size.small }}>{labels.retry}</Text>
          </Pressable>
        </View>
      )}
      {/* A light floating label: where this artboard sits and its title. */}
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 10,
          paddingTop: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            flexShrink: 1,
            minWidth: 0,
            ...pill,
          }}
        >
          <Text style={pillText}>{`${index + 1}/${total}`}</Text>
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>
              {artboard.title}
            </Text>
            {artboard.note ? (
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: size.meta }}>
                {artboard.note}
              </Text>
            ) : null}
          </View>
          {open > 0 ? badge(open) : null}
        </View>
      </View>
      {annotate ? (
        <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, bottom: 12, alignItems: "center" }}>
          <View style={{ ...pill, paddingHorizontal: 10 }}>
            <Text style={pillText}>{labels.annotateHint}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
