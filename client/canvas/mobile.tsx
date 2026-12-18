import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { copyText, HtmlFrame, type HtmlFrameHandle, Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Linking, Pressable, SafeAreaView, Text, TextInput, View } from "react-native";
import { type Anchor, type Comment, type CommentStatus } from "../../shared/canvas/design";
import {
  type ArtboardView,
  addComment,
  type DesignSummary,
  type DesignView,
  getDesign,
  getDesignVersion,
  listDesigns,
  markCommentsSent,
  publishDesign,
} from "../../shared/canvas/rpc";
import { commentsPrompt, newDesignPrompt } from "../../shared/canvas/prompts";
import { HOST_CAPS, PROTOCOL_MARK, RUNTIME_REV, type RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import { ImageStage, type ImageStageHandle } from "./image-stage";
import { fitScale, parseRuntimeMessage, previewHtml } from "./preview";

/** The phone's zoom pill drives the page through this handle, since only the page owns its fit. */
interface PageCanvasControl {
  toggleFit(): void;
}

/** How the phone viewer lays out an artboard: at its designed desktop width, or reflowed to the phone. */
type ViewMode = "desktop" | "phone";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The pin colours the desktop runtime uses, so a comment looks the same on both. */
const PIN_COLORS: Record<CommentStatus, string> = { pending: "#d97757", sent: "#3b82f6", resolved: "#16a34a" };
const STATUS_LABELS = { pending: "status_pending", sent: "status_sent", resolved: "status_resolved" } as const;
/** The comparison overlay cycles off, 50%, 30%, 70% and back off. */
const COMPARE_OPACITIES = [0, 0.5, 0.3, 0.7] as const;
const compareOpacity = (step: number): number => COMPARE_OPACITIES[step] ?? 0;

/**
 * The design as a phone shows it: a full-bleed viewer, one artboard at a time, panned and zoomed
 * like any picture and tappable through the prototype. Reading only — comments and tweaks stay on
 * the desktop and web canvas.
 */
export interface MobileCanvasPanelProps {
  theme: PluginTheme;
  /** Synthetic workspace id resolved by the fused plugin server: pn:key:<key> or pn:snap:<key>. */
  workspaceId: string;
  /** The design the page opened on. */
  initialSlug: string | null;
  /** The agent of the design's newest launch; null for snapshots or archived tasks. */
  agentId: string | null;
  /** Why comments cannot be sent (a snapshot with no live agent); null when they can. */
  sendDisabledReason: string | null;
  /** Opens the chat of an agent (for a new design started from the empty state). */
  openAgent?(agentId: string): void;
  /** Shows a close button in the toolbar (dialog without its own header). */
  onClose?(): void;
  /** Native dialog already has the host Modal header: hide the toolbar and move its actions into the bottom bar. */
  hideTopBar?: boolean;
  t(key: string, values?: Record<string, string | number>): string;
}

export function MobileCanvasPanel({ theme, workspaceId, initialSlug, agentId, sendDisabledReason, openAgent, t, onClose, hideTopBar = false }: MobileCanvasPanelProps) {
  const colors = theme.colors;
  const size = { sm: 13, base: 16, lg: 20 };
  const paseo = usePaseo();
  const toast = useToast();

  const [tabState, setTabState] = useState<{ slug: string | null }>({ slug: initialSlug });
  const callListDesigns = useRpc(listDesigns);
  const callGetDesign = useRpc(getDesign);
  const callGetDesignVersion = useRpc(getDesignVersion);
  const callPublishDesign = useRpc(publishDesign);
  const callAddComment = useRpc(addComment);
  const callMarkCommentsSent = useRpc(markCommentsSent);

  const [designs, setDesigns] = useState<DesignSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [view, setView] = useState<{ slug: string; view: DesignView } | null>(null);
  const [designError, setDesignError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  // The viewer's visible area: the page pans inside it and fitting measures against it.
  const [canvasWidth, setCanvasWidth] = useState(0);
  const [canvasHeight, setCanvasHeight] = useState(0);
  const [visible, setVisible] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  // Desktop is the default: the user judges the designed layout, then can switch to the phone view.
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
  // The pending-comment sheet the bar opens, and its send.
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [sendingComments, setSendingComments] = useState(false);
  const [commentsError, setCommentsError] = useState<string | null>(null);
  // The page's fit toggle, reached from the floating bar.
  const canvasControl = useRef<PageCanvasControl | null>(null);
  // The comparison overlay's position in the cycle: off, 50%, 30%, 70%.
  const [compareStep, setCompareStep] = useState(0);
  // Each page's zoom as the page itself reports it, so a remount keeps the view the reader had.
  const pageScales = useRef<Record<string, number>>({});
  // The page's own translate, so pins and the overlay can ride along with it.
  const pagePans = useRef<Record<string, { x: number; y: number }>>({});
  const [, setPageScaleTick] = useState(0);
  // Artboard documents are large (their assets are inlined) and only change with the page's version.
  const documents = useRef(new Map<string, string>());
  // One frame per artboard on screen, to answer its handshake without rebuilding its page.
  const frames = useRef(new Map<string, HtmlFrameHandle>());
  // A reflowing page's measured height per view mode, readable in the same tick its `ready` reports it.
  const measuredHeights = useRef<Record<string, number>>({});

  // A task card or detail opened the design page on a specific design.
  useEffect(() => {
    if (initialSlug) setTabState({ slug: initialSlug });
  }, [initialSlug]);

  // What is on screen, for the cheap version check a refresh starts with.
  const loaded = useRef(view);
  loaded.current = view;
  const request = useRef(0);

  const loadDesigns = useCallback(async () => {
    setListError(null);
    try {
      const result = await callListDesigns({ workspaceId });
      setDesigns(result.designs);
      return result.designs;
    } catch (failure) {
      setListError(describe(failure));
      return null;
    }
  }, [callListDesigns, workspaceId]);

  const loadDesign = useCallback(
    async (slug: string) => {
      const token = ++request.current;
      setDesignError(null);
      try {
        const current = loaded.current;
        if (current?.slug === slug) {
          // Ask the cheap version first, so an unchanged design does not resend every page.
          const { version } = await callGetDesignVersion({ workspaceId, slug });
          if (token === request.current && version === current.view.version) return;
        }
        const next = await callGetDesign({ workspaceId, slug });
        if (token !== request.current) return;
        setView({ slug, view: next });
      } catch (failure) {
        if (token === request.current) setDesignError(describe(failure));
      }
    },
    [callGetDesign, callGetDesignVersion, workspaceId],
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

  useEffect(() => {
    if (activeSlug !== tabState.slug) setTabState({ slug: activeSlug });
  }, [activeSlug, tabState.slug, setTabState]);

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

  // A different design starts at its first artboard; a refresh of the same design keeps its page.
  useEffect(() => {
    setVisible(0);
    setHeights({});
    measuredHeights.current = {};
    setViewMode("desktop");
    pendingCenter.current.clear();
    pageScales.current = {};
    pagePans.current = {};
    setPublished(null);
    setPublishError(null);
    setPickerOpen(false);
    setAnnotate(false);
    setAnnotateOffHint(false);
    setDraft(null);
    setOpenComment(null);
    setCommentsOpen(false);
    setCommentsError(null);
    setCompareStep(0);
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
  const activeBoard = artboards[Math.min(Math.max(visible, 0), Math.max(0, artboards.length - 1))] ?? null;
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
  // A page index past the last artboard, left by a refresh that removed some, falls back to the last.
  useEffect(() => {
    setVisible((at) => (at < artboards.length ? at : Math.max(0, artboards.length - 1)));
  }, [artboards.length]);
  const summary = designs?.find((design) => design.slug === activeSlug) ?? null;
  const title = current?.manifest?.title ?? summary?.title ?? null;
  const canSwitch = (designs?.length ?? 0) > 1;
  const canSend = brief.trim() !== "" && agentId !== null && !sending;
  const canDeliver = Boolean(current?.manifest) && !publishing;

  const muted = { color: colors.foregroundMuted, fontSize: size.sm };
  const errorText = { color: colors.statusDanger, fontSize: size.sm };

  const go = useCallback(
    (index: number) => {
      if (index < 0 || index >= artboards.length) return;
      setVisible(index);
    },
    [artboards.length],
  );

  // The viewer's visible area, the whole block under the chips: a page pans and fits against it.
  const viewWidth = Math.max(1, canvasWidth);
  const viewHeight = Math.max(1, canvasHeight);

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

  // The floating bar reads the active page's own zoom the same way the page's fit pill did.
  const activeFit = activeBoard ? fitFor(activeBoard) : 1;
  const activeScale = activeBoard ? (pageScales.current[activeBoard.id] ?? 1) : 1;
  const activeFitted = activeFit < 1 && Math.abs(activeScale - activeFit) < 0.005;
  const activePercent = Math.round(activeScale * 100);

  /** Sends one command to a page: every command carries the marker the runtime filters by. */
  function postCommand(artboard: ArtboardView, command: RuntimeCommand): void {
    frames.current.get(artboard.id)?.postMessage({ mark: PROTOCOL_MARK, ...command });
  }

  function sendScale(artboard: ArtboardView, scale: number, center = false): void {
    postCommand(artboard, { type: "page-zoom", scale, viewport: zoomViewport(artboard), ...(center ? { center: true } : {}) });
    pageScales.current = { ...pageScales.current, [artboard.id]: scale };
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
      const center = pendingCenter.current.has(artboard.id);
      pendingCenter.current.delete(artboard.id);
      sendScale(artboard, pageScales.current[artboard.id] ?? 1, center);
      postCommand(artboard, { type: "annotate", on: annotate });
      return;
    }
    if (parsed.type === "page-scale") {
      // A pinch in flight only updates the readout; the scale it settles on is the one to keep.
      if (parsed.active === true) return;
      const pan = parsed.pan ?? { x: 0, y: 0 };
      const previousPan = pagePans.current[artboard.id];
      // The page reports after every gesture, so only a changed view is worth a render.
      if (previousPan?.x === pan.x && previousPan?.y === pan.y && pageScales.current[artboard.id] === parsed.scale) return;
      pageScales.current = { ...pageScales.current, [artboard.id]: parsed.scale };
      pagePans.current = { ...pagePans.current, [artboard.id]: pan };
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

  // A viewer that changed size shows the page's stored zoom inside the new window; each frame asks
  // for its own scale when it is ready.
  useEffect(() => {
    if (canvasWidth <= 0) return;
    for (const artboard of artboards) {
      postCommand(artboard, {
        type: "page-zoom",
        scale: pageScales.current[artboard.id] ?? 1,
        viewport: zoomViewport(artboard),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canvasWidth, canvasHeight, heights, activeSlug, viewMode]);

  /** Switches the layout between the designed desktop view and the phone view, fitting the page again. */
  function switchViewMode(mode: ViewMode): void {
    if (mode === viewMode) return;
    setViewMode(mode);
    for (const artboard of artboards) pendingCenter.current.add(artboard.id);
    // The frames relayout on the next render and ask for their scale when they report ready; keep the
    // stored scale in step with the new frame width so text is legible instead of clipped.
    for (const artboard of artboards) {
      const width = artboard.height != null ? artboard.width : mode === "desktop" ? artboard.width : viewWidth;
      const height = artboard.height ?? measuredHeights.current[`${artboard.id}:${mode}`] ?? viewHeight;
      const fit = fitScale(width, Math.max(1, height), viewWidth, viewHeight);
      pageScales.current = { ...pageScales.current, [artboard.id]: fit };
    }
    setPageScaleTick((tick) => tick + 1);
  }

  // Annotate is a mode of each page, so the switch reaches every artboard on screen.
  useEffect(() => {
    for (const artboard of artboards) postCommand(artboard, { type: "annotate", on: annotate });
  }, [annotate, artboards]);

  // A picture has no elements to pick, and each artboard starts with the comparison off.
  useEffect(() => {
    if (activeBoard?.kind === "image") setAnnotate(false);
    setCompareStep(0);
  }, [activeBoard?.id, activeBoard?.kind]);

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
      const report = await callPublishDesign({ workspaceId, slug: wanted, title: wantedTitle });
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

  async function submitDraft() {
    const pending = draft;
    if (!pending || !activeSlug || savingDraft) return;
    const body = pending.text.trim();
    if (!body) return;
    setSavingDraft(true);
    setDraftError(null);
    try {
      await callAddComment({ workspaceId, slug: activeSlug, body, anchor: pending.anchor });
      setDraft(null);
      // The new comment changed the design's version, so this reads the design back with its pins.
      await loadDesign(activeSlug);
    } catch (failure) {
      setDraftError(describe(failure));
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
    const index = artboards.findIndex((candidate) => candidate.id === comment.anchor.artboardId);
    setCommentsOpen(false);
    if (index >= 0) go(index);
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
    if (!agentId || sendDisabledReason) {
      setCommentsError(sendDisabledReason ?? t("mobileNoAgent"));
      return;
    }
    setSendingComments(true);
    setCommentsError(null);
    try {
      await paseo.agents.ref(agentId).send(commentsPrompt(activeSlug, current.manifest, batch, current.directory));
      await callMarkCommentsSent({ workspaceId, slug: activeSlug, ids: batch.map((comment) => comment.id) });
      await loadDesign(activeSlug);
      setCommentsOpen(false);
      toast.show(t("sent", { count: batch.length }), { variant: "success" });
    } catch (failure) {
      setCommentsError(describe(failure));
    } finally {
      setSendingComments(false);
    }
  }

  function notice(text: string, retry = false) {
    return (
      <View style={{ padding: 24, gap: 12 }}>
        <Text style={muted}>{text}</Text>
        {retry ? (
          <Pressable accessibilityRole="button" onPress={() => void refresh()}>
            <Text style={{ color: colors.accent, fontSize: size.sm }}>{t("retry")}</Text>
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
        <Text style={{ color: colors.foreground, fontSize: size.sm - 2, fontWeight: "600" }}>{count}</Text>
      </View>
    );
  }

  function chip(artboard: ArtboardView, index: number) {
    const on = index === visible;
    return (
      <Pressable
        key={artboard.id}
        accessibilityRole="button"
        accessibilityState={{ selected: on }}
        accessibilityLabel={t("showArtboard", { title: artboard.title })}
        onPress={() => go(index)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          height: 38,
          paddingHorizontal: 10,
          borderRadius: 19,
          borderWidth: 1,
          borderColor: on ? colors.accent : colors.border,
          backgroundColor: on ? colors.surface2 : colors.surface1,
        }}
      >
        <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: size.sm }}>{index + 1}</Text>
        <Text
          numberOfLines={1}
          style={{
            maxWidth: 150,
            color: on ? colors.foreground : colors.foregroundMuted,
            fontSize: size.sm,
            fontWeight: on ? "600" : "400",
          }}
        >
          {artboard.pairWith ? `${artboard.title} ${t("paired")}` : artboard.title}
        </Text>
      </Pressable>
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

  function reviewBar() {
    const hasPending = openTotal > 0;
    const canSend = hasPending && agentId !== null && !sendDisabledReason;
    return (
      <View pointerEvents="box-none" style={{ position: "absolute", left: 8, right: 8, bottom: 6 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            height: 40,
            paddingHorizontal: 4,
            borderRadius: 20,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          {hasPending ? <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("comments")}
            onPress={() => {
              setCommentsError(null);
              setCommentsOpen(true);
            }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: 36,
              paddingHorizontal: 10,
              borderRadius: 18,
              flexShrink: 1,
              minWidth: 0,
              backgroundColor: hasPending ? colors.surface2 : "transparent",
            }}
          >
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 3.5,
                backgroundColor: hasPending ? PIN_COLORS.pending : colors.border,
              }}
            />
            <Text
              numberOfLines={1}
              style={{ color: hasPending ? colors.foreground : colors.foregroundMuted, fontSize: size.sm }}
            >
              {t("draftCount", { count: openTotal })}
            </Text>
          </Pressable> : null}
          <View style={{ flex: 1 }} />
          {activeBoard && activeBoard.kind !== "image" && activeBoard.height == null ? (
            <View
              style={{
                flexDirection: "row",
                height: 36,
                padding: 2,
                borderRadius: 18,
                backgroundColor: colors.surface2,
              }}
            >
              {(["desktop", "phone"] as const).map((mode) => {
                const on = viewMode === mode;
                const label = t(mode === "desktop" ? "viewDesktop" : "viewPhone");
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    accessibilityLabel={label}
                    accessibilityState={{ selected: on }}
                    onPress={() => switchViewMode(mode)}
                    style={{
                      height: 32,
                      paddingHorizontal: 9,
                      borderRadius: 16,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: on ? colors.surface1 : "transparent",
                    }}
                  >
                    <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: size.sm, fontWeight: on ? "600" : "400" }}>
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("zoomFit")}
            accessibilityState={{ selected: activeFitted }}
            disabled={!activeBoard}
            onPress={() => canvasControl.current?.toggleFit()}
            style={{
              height: 36,
              paddingHorizontal: 10,
              borderRadius: 18,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: colors.surface2,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: size.sm }}>
              {activeFitted ? t("zoomFit") : `${activePercent}%`}
            </Text>
          </Pressable>
          {hideTopBar && activeBoard && activeBoard.kind !== "image" ? <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("annotate")}
            accessibilityState={{ selected: annotate }}
            onPress={toggleAnnotate}
            style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center", borderRadius: 18, borderWidth: 1, borderColor: annotate ? colors.accent : colors.border, backgroundColor: annotate ? colors.accent : colors.surface2 }}
          >
            <Icon name="PenLine" size={16} color={annotate ? colors.accentForeground : colors.foregroundMuted} />
          </Pressable> : null}
          {hideTopBar ? <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("deliver")}
            disabled={!canDeliver}
            onPress={() => void deliver()}
            style={{ height: 36, paddingHorizontal: 10, borderRadius: 18, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: canDeliver ? colors.accent : colors.border, backgroundColor: canDeliver ? colors.accent : colors.surface2 }}
          >
            {publishing ? <ActivityIndicator size="small" color={colors.foregroundMuted} /> : <Text style={{ color: canDeliver ? colors.accentForeground : colors.foregroundMuted, fontSize: size.sm }}>{t("deliver")}</Text>}
          </Pressable> : null}
          {hideTopBar ? <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("refresh")}
            disabled={refreshing}
            onPress={() => void refresh()}
            style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
          >
            <Icon name={refreshing ? "Loader" : "RefreshCw"} size={17} color={colors.foregroundMuted} />
          </Pressable> : null}
          {hideTopBar && onClose ? <Pressable accessibilityRole="button" accessibilityLabel={t("close")} onPress={onClose} style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}>
            <Icon name="X" size={17} color={colors.foregroundMuted} />
          </Pressable> : null}
          {hasPending ? <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("sendComments", { count: openTotal })}
            disabled={!canSend}
            onPress={() => {
              setCommentsError(null);
              setCommentsOpen(true);
            }}
            style={{
              height: 36,
              paddingHorizontal: 12,
              borderRadius: 18,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: canSend ? colors.accent : colors.surface2,
            }}
          >
            {sendingComments ? (
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            ) : (
              <>
                <Icon name="Send" size={15} color={canSend ? colors.accentForeground : colors.foregroundMuted} />
                <Text style={{ marginLeft: 4, color: canSend ? colors.accentForeground : colors.foregroundMuted, fontSize: size.sm }}>
                  {t("send")}
                </Text>
              </>
            )}
          </Pressable> : null}
        </View>
      </View>
    );
  }

  function pager() {
    const index = Math.max(0, Math.min(artboards.length - 1, visible));
    const artboard = artboards[index];
    return (
      <View style={{ flex: 1 }}>
        {artboards.length > 1 ? <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={{ paddingHorizontal: 10, gap: 6, paddingVertical: 4 }}
        >
          {artboards.map((item, at) => chip(item, at))}
        </ScrollView> : null}
        {/* Everything under the chips is the picture: the page gets it whole and moves inside it. */}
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
              measuredHeight={heights[`${artboard.id}:${viewMode}`]}
              zoom={pageScales.current[artboard.id]}
              pan={pagePans.current[artboard.id] ?? { x: 0, y: 0 }}
              annotate={annotate}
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
          {reviewBar()}
        </View>
      </View>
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
                <Text style={{ color: colors.accent, fontSize: size.base }}>{t("openAgentChat")}</Text>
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
                fontSize: size.base,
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
                height: 36,
                borderRadius: 10,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: canSend ? colors.accent : colors.surface2,
              }}
            >
              <Text style={{ color: canSend ? colors.accentForeground : colors.foregroundMuted, fontSize: size.base }}>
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
          <Text style={{ color: colors.accent, fontSize: size.sm }}>{t("refresh")}</Text>
        </Pressable>
      </ScrollView>
    );
  }

  function body() {
    if (listError) return notice(t("error", { error: listError }), true);
    if (designs === null) return skeleton();
    if (designs.length === 0) return emptyState();
    if (!activeSlug) return notice(t("emptyTitle"), true);
    if (designError) return notice(t("error", { error: designError }), true);
    if (!current) return skeleton();
    if (!current.manifest) return notice(t("error", { error: current.error ?? t("emptyTitle") }), true);
    return pager();
  }

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {hideTopBar ? null : <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 12,
          paddingVertical: 4,
          minHeight: 44,
          borderBottomWidth: 1,
          borderColor: colors.border,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("designPicker")}
          disabled={!canSwitch}
          onPress={() => setPickerOpen(true)}
          style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}
        >
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: size.sm, fontWeight: "600" }}>
            {title ?? t("panelTitle")}
          </Text>
          {canSwitch ? <Icon name="ChevronDown" size={15} color={colors.foregroundMuted} /> : null}
        </Pressable>
        <View style={{ flex: 1 }} />
        {activeBoard && activeBoard.kind !== "image" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("annotate")}
            accessibilityState={{ selected: annotate }}
            onPress={toggleAnnotate}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              height: 36,
              paddingHorizontal: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: annotate ? colors.accent : colors.border,
              backgroundColor: annotate ? colors.accent : colors.surface2,
            }}
          >
            <Icon name="PenLine" size={14} color={annotate ? colors.accentForeground : colors.foregroundMuted} />
            <Text style={{ color: annotate ? colors.accentForeground : colors.foregroundMuted, fontSize: size.sm }}>
              {t("annotate")}
            </Text>
          </Pressable>
        ) : null}
        {compareBoard ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("compare")}
            accessibilityState={{ selected: compareStep > 0 }}
            onPress={() => setCompareStep((step) => (step + 1) % COMPARE_OPACITIES.length)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              height: 44,
              paddingHorizontal: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: compareStep > 0 ? colors.accent : colors.border,
              backgroundColor: compareStep > 0 ? colors.surface2 : colors.surface1,
            }}
          >
            <Icon name="Layers" size={14} color={compareStep > 0 ? colors.foreground : colors.foregroundMuted} />
            <Text style={{ color: compareStep > 0 ? colors.foreground : colors.foregroundMuted, fontSize: size.sm }}>
              {compareStep === 0 ? t("compare") : `${t("compare")} ${Math.round(compareOpacity(compareStep) * 100)}%`}
            </Text>
          </Pressable>
        ) : null}
        {openTotal > 0 ? badge(openTotal) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("deliver")}
          disabled={!canDeliver}
          onPress={() => void deliver()}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            height: 32,
            paddingHorizontal: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: canDeliver ? colors.accent : colors.border,
            backgroundColor: canDeliver ? colors.accent : colors.surface2,
          }}
        >
          {publishing ? <ActivityIndicator size="small" color={colors.foregroundMuted} /> : null}
          <Text style={{ color: canDeliver ? colors.accentForeground : colors.foregroundMuted, fontSize: size.sm }}>
            {publishing ? t("delivering") : t("deliver")}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("refresh")}
          disabled={refreshing}
          onPress={() => void refresh()}
          style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name={refreshing ? "Loader" : "RefreshCw"} size={18} color={colors.foregroundMuted} />
        </Pressable>
        {onClose ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t("close")} onPress={onClose} style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}>
            <Icon name="X" size={18} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>}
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
            <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: size.sm }}>
              {t("published", { url: published.url })}
            </Text>
            <Pressable accessibilityRole="button" onPress={() => void copyLink(published.url)}>
              <Text style={{ color: colors.accent, fontSize: size.sm }}>{t("copyReportLink")}</Text>
            </Pressable>
          </View>
          {/* The hub's newer fields; a report from before them shows the report link alone. */}
          <View style={{ flexDirection: "row", gap: 16 }}>
            {[
              { label: t("report"), url: published.url },
              ...(published.compareUrl ? [{ label: t("implementationCompare"), url: published.compareUrl }] : []),
              ...(published.pdfUrl ? [{ label: t("pdf"), url: published.pdfUrl }] : []),
            ].map((item) => (
              <Pressable key={item.url} accessibilityRole="link" onPress={() => void openUrl(item.url)}>
                <Text style={{ color: colors.accent, fontSize: size.sm }}>{item.label}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}
      {publishError ? (
        <Text style={{ paddingHorizontal: 16, paddingVertical: 8, color: colors.statusDanger, fontSize: size.sm }}>
          {publishError}
        </Text>
      ) : null}
      {body()}
      <SafeAreaView style={{ backgroundColor: colors.surface0 }} />
      <Modal title={t("designPicker")} open={pickerOpen} onOpenChange={setPickerOpen}>
        <Modal.Content contentContainerStyle={{ gap: 4 }}>
          {(designs ?? []).map((design) => {
            const on = design.slug === activeSlug;
            const meta = [t("artboards", { count: design.artboards }), design.error].filter(Boolean);
            return (
              <Pressable
                key={design.slug}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                onPress={() => {
                  setPickerOpen(false);
                  setTabState({ slug: design.slug });
                }}
                style={{ paddingVertical: 10, paddingHorizontal: 8, borderRadius: 10, gap: 2, backgroundColor: on ? colors.surface2 : "transparent" }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: size.base, fontWeight: "500" }}>
                    {design.title}
                  </Text>
                  {design.openComments > 0 ? badge(design.openComments) : null}
                  {on ? <Icon name="Check" size={15} color={colors.foreground} /> : null}
                </View>
                <Text numberOfLines={1} style={muted}>
                  {meta.join(" · ")}
                </Text>
              </Pressable>
            );
          })}
        </Modal.Content>
      </Modal>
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
              fontSize: size.base,
              textAlignVertical: "top",
            }}
          />
          {draftError ? <Text style={errorText}>{t("commentFailed", { error: draftError })}</Text> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 18 }}>
            <Pressable
              accessibilityRole="button"
              disabled={savingDraft}
              onPress={() => {
                setDraft(null);
                setDraftError(null);
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: size.base }}>{t("cancel")}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={savingDraft || (draft?.text.trim() ?? "") === ""}
              onPress={() => void submitDraft()}
            >
              <Text
                style={{
                  color: savingDraft || (draft?.text.trim() ?? "") === "" ? colors.foregroundMuted : colors.accent,
                  fontSize: size.base,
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
              <Text style={{ color: colors.foreground, fontSize: size.base }}>{openComment.body}</Text>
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
                      <Text style={{ color: colors.foreground, fontSize: size.sm, fontWeight: "600" }}>
                        {`#${comment.number}`}
                      </Text>
                      {board ? (
                        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: size.sm }}>
                          {board.title}
                        </Text>
                      ) : null}
                      <View style={{ flex: 1 }} />
                      <Text style={{ color: colors.accent, fontSize: size.sm }}>{t("locate")}</Text>
                    </View>
                    <Text numberOfLines={1} style={muted}>
                      {element}
                    </Text>
                    <Text style={{ color: colors.foreground, fontSize: size.base }}>{comment.body}</Text>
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
              disabled={activeBoard?.kind === "image" || sendingComments}
              onPress={addAnotherComment}
            >
              <Text
                style={{
                  color:
                    activeBoard?.kind === "image" || sendingComments ? colors.foregroundMuted : colors.accent,
                  fontSize: size.sm,
                }}
              >
                {t("addAnotherComment")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={openTotal === 0 || agentId === null || Boolean(sendDisabledReason) || sendingComments}
              onPress={() => void sendPendingComments()}
              style={{
                height: 44,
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
                  fontSize: size.sm,
                  fontWeight: "600",
                }}
              >
                {sendingComments ? t("sending") : t("send")}
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
      {annotateOffHint ? (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 16,
            right: 16,
            bottom: 72,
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
            <Text style={{ color: colors.foreground, fontSize: size.sm }}>{t("annotateOffHint")}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}

interface PageCanvasProps {
  artboard: ArtboardView;
  index: number;
  total: number;
  html: string | null;
  open: number;
  /** The visible area under the chips, in screen pixels: the page pans and fits inside it. */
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
  /** The bar's fit toggle, since only the page owns its picture stage. */
  controlRef?: { current: PageCanvasControl | null };
  onRefresh(): void;
  onMessage(message: unknown): void;
  onFrame(handle: HtmlFrameHandle | null): void;
  colors: PluginTheme["colors"];
  size: { sm: number; base: number; lg: number };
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
 * the page settled on. The few controls float over the page in pills instead of boxing it in.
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
  const pillText = { color: colors.foregroundMuted, fontSize: size.sm - 1 };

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
          <Text style={{ color: colors.foregroundMuted, fontSize: size.sm }}>{labels.pageMissing}</Text>
          {artboard.error ? <Text style={{ color: colors.statusDanger, fontSize: size.sm }}>{artboard.error}</Text> : null}
          <Pressable accessibilityRole="button" onPress={onRefresh}>
            <Text style={{ color: colors.accent, fontSize: size.sm }}>{labels.retry}</Text>
          </Pressable>
        </View>
      )}
      {/* The page under these strips gets every touch the pills do not take. */}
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
            <Text
              numberOfLines={1}
              style={{ color: colors.foreground, fontSize: size.sm, fontWeight: "600" }}
            >
              {artboard.title}
            </Text>
            {artboard.note ? (
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: size.sm - 2 }}>
                {artboard.note}
              </Text>
            ) : null}
          </View>
          {open > 0 ? badge(open) : null}
        </View>
        <View style={{ flex: 1 }} />
        <View style={{ ...pill }}>
          <Text style={pillText}>{`${artboard.width}${artboard.height ? `×${artboard.height}` : ""}`}</Text>
        </View>
      </View>
      {annotate ? (
        <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, bottom: 64, alignItems: "center" }}>
          <View style={{ ...pill, paddingHorizontal: 10 }}>
            <Text style={pillText}>{labels.annotateHint}</Text>
          </View>
        </View>
      ) : null}
    </View>
  );
}
