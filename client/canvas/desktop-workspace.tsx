import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import type { Anchor, Comment, CommentStatus } from "../../shared/canvas/design";
import { exportDesign, getReport, saveTweaks, type DesignView } from "../../shared/canvas/rpc";
import { checkValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import { isRevisionSnapshotId } from "../../shared/canvas/view";
import {
  deriveBaselinePickerLabel,
  deriveInitialLanding,
  deriveSnapshotBannerText,
} from "../../shared/canvas/workflow-presenter";
import type { DesignLibraryEntryView } from "../../shared/report";
import { fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { openExternalLink } from "../open-url";
import { useCommandRegistration, type CommandDescriptor } from "../platform/command-registry";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { usePluginQueryClient } from "../queries/keys";
import { canvasUpdateDesignMetaRpc, invalidateCanvasMetaQueries } from "./desktop-meta-rpc";
import {
  CanvasSessionProvider,
  CanvasUiProvider,
  type CanvasSessionContextValue,
  type CanvasUiContextValue,
  type DesktopCommentFilter,
  type DesktopDrawerTab,
  type DesktopMoreItem,
  type DesktopWorkspaceMode,
} from "./canvas-context";
import {
  buildDesktopCommandItems,
  DesktopCommandPalette,
  type CommandPaletteItem,
} from "./desktop-command-palette";
import { DesktopCompare } from "./desktop-compare";
import { DesktopDemo } from "./desktop-demo";
import { DesktopDrawer } from "./desktop-drawer";
import {
  DesktopAddArtboardModal,
  DesktopMetaLinksModal,
  type DesktopMetaLinksSavedPayload,
} from "./desktop-modals";
import { DesktopOverview } from "./desktop-overview";
import { DesktopPresent } from "./desktop-present";
import { DesktopReport } from "./desktop-report";
import { DesktopSidebar } from "./desktop-sidebar";
import { DesktopConfirmCard, DesktopTopbar } from "./desktop-topbar";
import { canPickFiles, downloadZipBase64 } from "./files";
import { WEB_SCROLL_Y } from "./shared-views";
import { describeError, type CallRpc } from "./types";
import { useDesignController } from "./use-design-controller";
import { resolveCanvasHostId, useDesignSession } from "./use-design-session";
import { copyLinkToClipboard, formatShortTime, type WorkflowTranslate } from "./use-design-workflow";
import { useDesktopVersionActions } from "./use-desktop-versions";

type TranslateMessages = (key: string, values?: Record<string, string>) => string;
const EMPTY_COMMAND_ITEMS: CommandPaletteItem[] = [];

export interface DesktopWorkspaceProps {
  theme: PluginTheme;
  hostId?: string;
  workspaceId: string;
  /** Explicit design library key override (defaults to `entry.key`). */
  designKey?: string;
  entry: DesignLibraryEntryView;
  callRpc: CallRpc;
  translate: TranslateMessages;
  /** The canvas host node; mountCanvas owns what lives inside it. */
  hostRef: RefObject<View | null>;
  /** True for archived snapshots; defaults to the snapshot workspace prefix. */
  readOnly?: boolean;
  agentId: string | null;
  sendDisabledReason: string | null;
  openAgent?(agentId: string): void;
  onClose?(): void;
  initialReportId?: string | null;
  initialArtboardId?: string | null;
  onStartImplementation?(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
  onRenameDesign?(): void;
  /** Whether the surrounding desktop modal is expanded fullscreen. */
  fullscreen?: boolean;
  /** Toggles fullscreen mode on the surrounding desktop design modal. */
  onToggleFullscreen?(): void;
  /** Sends a prompt to the linked design agent (used by the review panel to send pending comments). */
  sendToAgent?(text: string): Promise<void>;
  /** State of the lazily loaded desktop canvas chunk. */
  canvasStatus?: { state: "idle" | "loading" | "ready" | "error"; error?: string };
  onRetryCanvas?(): void;
  /** Reports whether the 2D whiteboard stage is actively visible so the host mounts/destroys its iframes on demand. */
  onCanvasActiveChange?(active: boolean): void;
  /** Optional handle to the mounted canvas stage for transform-based focus, comment reveal, and design sync. */
  canvasHandleRef?: RefObject<{
    focusBoard?(artboardId: string): void;
    revealComment?(commentId: string): void;
    syncComments?(comments: readonly DesignView["comments"][number][]): void;
    syncDesign?(view: DesignView): void;
  } | null>;
  /**
   * Optional bridge ref populated by DesktopWorkspace so the imperative canvas host (`mountCanvas`)
   * can delegate top-level Escape (confirm/menus/palette) and Cmd/Ctrl+K without DOM sniffing.
   */
  workspaceBridgeRef?: MutableRefObject<{
    handleTopEscape(): boolean;
    toggleCommandPalette(): void;
  } | null>;
}

/** Desktop three-column design workbench: catalogue, dual-mode stage and on-demand drawer over the live canvas. */
export function DesktopWorkspace({
  theme,
  hostId,
  workspaceId,
  designKey,
  entry,
  callRpc,
  translate,
  hostRef,
  readOnly,
  agentId,
  sendDisabledReason,
  openAgent,
  onClose,
  initialReportId,
  initialArtboardId,
  onStartImplementation,
  onRenameDesign,
  fullscreen = false,
  onToggleFullscreen,
  sendToAgent,
  canvasStatus,
  onRetryCanvas,
  onCanvasActiveChange,
  canvasHandleRef,
  workspaceBridgeRef,
}: DesktopWorkspaceProps) {
  const effectiveDesignKey = designKey ?? entry.key;
  const resolvedHostId = resolveCanvasHostId(hostId);
  const paseo = usePaseo();
  const queryClient = usePluginQueryClient();
  const toast = useToast();
  const t = useCallback<WorkflowTranslate>(
    (key, values) =>
      translate(
        key,
        values ? Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])) : undefined,
      ),
    [translate],
  );

  const [mode, setMode] = useState<DesktopWorkspaceMode>({ kind: "overview" });
  const [selectedArtboard, setSelectedArtboard] = useState<string | null>(null);
  const [boardFocusSeq, setBoardFocusSeq] = useState(0);
  const [presentFocusSeq, setPresentFocusSeq] = useState(0);
  const [baselineVersion, setBaselineVersion] = useState<string | null>(null);
  const [baselineMenuOpen, setBaselineMenuOpen] = useState(false);
  const [leftOpen, setLeftOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DesktopDrawerTab>("comments");
  const [moreOpen, setMoreOpen] = useState(false);
  const [commentFilter, setCommentFilter] = useState<DesktopCommentFilter>("pending");
  const [roundExpanded, setRoundExpanded] = useState<Record<string, boolean>>({});
  const [tweakDraft, setTweakDraft] = useState<TweakValues>({});
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [addArtboardOpen, setAddArtboardOpen] = useState(false);
  const [metaLinksOpen, setMetaLinksOpen] = useState(false);
  const [metaOverride, setMetaOverride] = useState<DesktopMetaLinksSavedPayload | null>(null);
  const [archivedOverride, setArchivedOverride] = useState<boolean | null>(null);
  const [pendingCommentFocus, setPendingCommentFocus] = useState<string | null>(null);
  const landed = useRef<string | null>(null);
  const focusedSelectionRef = useRef<string | null>(null);
  const lightboxCloseRef = useRef<(() => void) | null>(null);
  const closeLightbox = useCallback(() => {
    lightboxCloseRef.current?.();
  }, []);
  const registerLightboxClose = useCallback((close: (() => void) | null) => {
    lightboxCloseRef.current = close;
  }, []);

  useEffect(() => {
    setCommandPaletteOpen(false);
    setAddArtboardOpen(false);
    setMetaLinksOpen(false);
    setMetaOverride(null);
    setArchivedOverride(null);
    setBaselineVersion(null);
    setBaselineMenuOpen(false);
    setMoreOpen(false);
  }, [workspaceId, entry.slug, effectiveDesignKey]);

  const closeMenus = useCallback(() => {
    setBaselineMenuOpen(false);
    setMoreOpen(false);
  }, []);

  const effectiveArchived = archivedOverride ?? Boolean(entry.archived);
  const isReadOnly = archivedOverride !== null
    ? (archivedOverride || workspaceId.startsWith("pn:snap:"))
    : (readOnly ?? workspaceId.startsWith("pn:snap:"));
  const session = useDesignSession({
    hostId: resolvedHostId,
    workspaceId,
    slug: entry.slug,
    callRpc,
    enabled: Boolean(entry.slug),
    version: baselineVersion,
    poll: !isReadOnly && !baselineVersion && mode.kind !== "report",
  });

  const view = session.view;
  const displayedView = session.displayedView;

  const controller = useDesignController({
    hostId: resolvedHostId,
    workspaceId,
    slug: entry.slug,
    callRpc,
    paseo,
    t,
    session,
    sourceView: view,
    isReadOnly,
    agentId,
    draftAgentId: entry.agentId ?? null,
    sendDisabledReason,
    toast,
    sendToAgent,
    onStartImplementation,
    openAgent,
    onClose,
    onCommentsSynced(nextComments) {
      canvasHandleRef?.current?.syncComments?.(nextComments);
    },
  });

  const {
    workflow,
    manifest,
    starter,
    activeBaseline,
    activeBaselineRecord,
    workingVersion,
    groups,
    other,
    decisionSummary,
    needsSync,
    statusLabel,
    statusTone,
    workflowMenuFlags,
    primaryAction,
    openByArtboard,
    openComments,
    pendingComments,
    resolvedComments,
    revisionRounds,
    snapshotRounds,
    confirm,
    confirmBusy,
    confirmError,
    confirmPresentation,
    openConfirm,
    cancelConfirm,
    executeConfirm,
    actionBusy,
    setActionBusy,
    actionError,
    setActionError,
    notice,
    setNotice,
    published,
    dismissNotice,
    gateBusy,
    gateResult,
  } = controller;

  const desktopVersions = useDesktopVersionActions({
    hostId: resolvedHostId,
    workspaceId,
    slug: entry.slug,
    workflow,
    callRpc,
    t,
    session,
    toast,
    actionBusy,
    setActionBusy,
    setActionError,
    setNotice,
    refreshAfterMutation: controller.refreshAfterMutation,
  });
  const {
    versionNodes,
    currentVersionId,
    primaryVersionId,
    availableBaselines,
  } = desktopVersions;

  const activeRevisionRound = useMemo(
    () =>
      baselineVersion && isRevisionSnapshotId(baselineVersion)
        ? revisionRounds.find((round) => round.snapshot?.id === baselineVersion) ?? null
        : null,
    [baselineVersion, revisionRounds],
  );

  const shownComments = useMemo(() => {
    const all = view?.comments ?? [];
    if (commentFilter === "resolved") return resolvedComments;
    const list =
      commentFilter === "pending"
        ? openComments
        : commentFilter === "current" && selectedArtboard
          ? all.filter((c) => c.anchor.artboardId === selectedArtboard)
          : all;
    return [...list].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  }, [commentFilter, openComments, resolvedComments, selectedArtboard, view?.comments]);

  const tweaks = useMemo<Tweak[]>(() => manifest?.tweaks ?? [], [manifest?.tweaks]);
  const drawerTabs = useMemo<DesktopDrawerTab[]>(
    () =>
      tweaks.length > 0
        ? ["comments", "decisions", "gate", "baselines", "tweaks"]
        : ["comments", "decisions", "gate", "baselines"],
    [tweaks.length],
  );
  useEffect(() => {
    if (drawerTab === "tweaks" && tweaks.length === 0) setDrawerTab("comments");
  }, [drawerTab, tweaks.length]);

  const changedTweaks = useMemo(() => Object.keys(prune(tweaks, tweakDraft)).length, [tweaks, tweakDraft]);
  useEffect(() => {
    setTweakDraft(view?.tweakValues ?? {});
  }, [view?.version, view?.tweakValues]);

  // First load lands on requested artboard/report, else overview when review/revision/decisions need attention.
  useEffect(() => {
    if (!view?.manifest || !entry.slug) return;
    const landingKey = `${entry.slug}:${initialReportId ?? ""}:${initialArtboardId ?? ""}`;
    if (landed.current === landingKey) return;
    landed.current = landingKey;
    const target = deriveInitialLanding({
      artboards: view.artboards,
      reports: view.reports,
      workflow: view.workflow,
      devAgents: view.devAgents ?? [],
      initialArtboardId,
      initialReportId,
      defaultTarget: "board",
    });
    if (target.kind === "artboard") {
      setSelectedArtboard(target.id);
      setBoardFocusSeq((seq) => seq + 1);
      setMode({ kind: "board" });
    } else if (target.kind === "report") {
      setMode({ kind: "report", id: target.id });
    } else if (target.kind === "overview") {
      setMode({ kind: "overview" });
    } else {
      setMode({ kind: "board" });
    }
  }, [view, entry.slug, initialReportId, initialArtboardId]);

  useEffect(() => {
    if (mode.kind !== "board" || baselineVersion) {
      focusedSelectionRef.current = null;
      return;
    }
    const handle = canvasHandleRef?.current;
    if (!handle) {
      focusedSelectionRef.current = null;
      return;
    }
    if (pendingCommentFocus) {
      handle.revealComment?.(pendingCommentFocus);
      setPendingCommentFocus(null);
      return;
    }
    if (!selectedArtboard) {
      focusedSelectionRef.current = null;
      return;
    }
    const focusKey = `${workspaceId}:${entry.slug}:${selectedArtboard}:${boardFocusSeq}`;
    if (focusedSelectionRef.current === focusKey) return;
    focusedSelectionRef.current = focusKey;
    handle.focusBoard?.(selectedArtboard);
  }, [
    mode.kind,
    baselineVersion,
    selectedArtboard,
    boardFocusSeq,
    pendingCommentFocus,
    canvasHandleRef,
    canvasStatus?.state,
    workspaceId,
    entry.slug,
  ]);

  useEffect(() => {
    if (!view) return;
    if (mode.kind === "report" && !view.reports.some((r) => r.id === mode.id)) setMode({ kind: "overview" });
    if (selectedArtboard && !view.artboards.some((a) => a.id === selectedArtboard)) setSelectedArtboard(null);
  }, [view, mode, selectedArtboard]);

  // Unified LIFO keyboard layers: Cmd/Ctrl+K command palette + Compare Escape exit.
  useKeyScope(
    KEY_SCOPE_PRIORITY.PANEL,
    (event) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        if (confirm) return false;
        event.preventDefault();
        event.stopPropagation();
        closeMenus();
        setCommandPaletteOpen((v) => !v);
        return true;
      }
      return false;
    },
    true,
  );

  useKeyScope(
    KEY_SCOPE_PRIORITY.PRESENT,
    (event) => {
      if (event.key !== "Escape" || mode.kind !== "compare") return false;
      event.preventDefault();
      event.stopPropagation();
      setMode({ kind: mode.returnTo });
      return true;
    },
    mode.kind === "compare",
  );

  const handleTopEscape = useCallback((): boolean => {
    if (confirm) {
      cancelConfirm();
      return true;
    }
    if (addArtboardOpen) {
      setAddArtboardOpen(false);
      return true;
    }
    if (metaLinksOpen) {
      setMetaLinksOpen(false);
      return true;
    }
    if (baselineMenuOpen || moreOpen) {
      closeMenus();
      return true;
    }
    if (commandPaletteOpen) {
      setCommandPaletteOpen(false);
      return true;
    }
    return false;
  }, [addArtboardOpen, baselineMenuOpen, cancelConfirm, closeMenus, commandPaletteOpen, confirm, metaLinksOpen, moreOpen]);

  const toggleCommandPalette = useCallback(() => {
    closeMenus();
    setCommandPaletteOpen((v) => !v);
  }, [closeMenus]);

  if (workspaceBridgeRef) {
    workspaceBridgeRef.current = { handleTopEscape, toggleCommandPalette };
  }
  useEffect(() => {
    if (!workspaceBridgeRef) return;
    return () => {
      workspaceBridgeRef.current = null;
    };
  }, [workspaceBridgeRef]);

  const tweakInFlight = useRef(false);
  const pendingTweaks = useRef<TweakValues | null>(null);
  const flushTweaks = useCallback(async () => {
    if (!entry.slug || tweakInFlight.current) return;
    tweakInFlight.current = true;
    try {
      while (pendingTweaks.current !== null) {
        const nextValues = pendingTweaks.current;
        pendingTweaks.current = null;
        try {
          const result = await callRpc(saveTweaks, { workspaceId, slug: entry.slug, values: nextValues });
          session.setLiveData((prev) => (prev ? { ...prev, tweakValues: result.values } : prev), entry.slug);
        } catch (failure) {
          setActionError(t("actionFailed", { error: describeError(failure) }));
          break;
        }
      }
    } finally {
      tweakInFlight.current = false;
    }
  }, [callRpc, entry.slug, session.setLiveData, setActionError, t, workspaceId]);

  const saveTweakValues = useCallback(
    (values: TweakValues) => {
      if (!entry.slug) return;
      pendingTweaks.current = values;
      void flushTweaks();
    },
    [entry.slug, flushTweaks],
  );

  const commitTweak = useCallback(
    (tweak: Tweak, raw: TweakValue) => {
      const checked = checkValue(tweak, raw);
      if (checked === null) return;
      const next = prune(tweaks, { ...tweakDraft, [tweak.id]: checked });
      setTweakDraft(next);
      saveTweakValues(next);
    },
    [saveTweakValues, tweakDraft, tweaks],
  );

  const sendPendingCommentsAction = useCallback(async () => {
    if (!entry.slug || !view?.manifest || !sendToAgent || pendingComments.length === 0 || actionBusy) return;
    setActionBusy("send-comments");
    setActionError(null);
    setNotice(null);
    try {
      const res = await controller.sendPendingComments(pendingComments);
      if (res) setNotice(t("sent", { count: res.sentCount }));
    } catch (failure) {
      setActionError(t("actionFailed", { error: describeError(failure) }));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, controller.sendPendingComments, entry.slug, pendingComments, sendToAgent, setActionBusy, setActionError, setNotice, t, view?.manifest]);

  const exportZipAction = useCallback(async () => {
    if (!manifest || actionBusy) return;
    setActionError(null);
    setActionBusy("export");
    try {
      const result = (await callRpc(exportDesign, { workspaceId, slug: entry.slug })) as {
        fileName: string;
        base64: string;
      };
      if (downloadZipBase64(result.fileName, result.base64)) {
        toast?.show(t("designExported", { file: result.fileName }), { variant: "success" });
      }
    } catch (error) {
      setActionError(t("actionFailed", { error: describeError(error) }));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, callRpc, entry.slug, manifest, setActionBusy, setActionError, t, toast, workspaceId]);

  const runGateWithDrawer = useCallback(
    (attachReport = false) => {
      closeLightbox();
      setDrawerTab("gate");
      setDrawerOpen(true);
      void controller.runGate(attachReport);
    },
    [closeLightbox, controller.runGate],
  );

  const openShareUrl = useCallback(async (url: string) => {
    try {
      await openExternalLink(url);
    } catch {
      const ok = await copyLinkToClipboard(url);
      if (ok) toast?.show(t("publishedCopiedToast"), { variant: "success" });
      else toast?.show(t("linkCopyFailed"), { variant: "error" });
    }
  }, [t, toast]);

  const showCanvas = mode.kind === "board" && !baselineVersion;
  const selectedReport = mode.kind === "report" ? view?.reports.find((r) => r.id === mode.id) ?? null : null;

  useEffect(() => {
    onCanvasActiveChange?.(showCanvas);
    return () => {
      onCanvasActiveChange?.(false);
    };
  }, [showCanvas, onCanvasActiveChange]);

  useEffect(() => {
    if (showCanvas && view && canvasStatus?.state === "ready") {
      canvasHandleRef?.current?.syncDesign?.(view);
    }
  }, [showCanvas, view, canvasStatus?.state, canvasHandleRef]);

  const openBoard = useCallback((artboardId: string | null = null) => {
    closeLightbox();
    setBaselineVersion(null);
    setSelectedArtboard(artboardId);
    if (artboardId) setBoardFocusSeq((seq) => seq + 1);
    setMode({ kind: "board" });
  }, [closeLightbox]);

  const openPresent = useCallback(
    (artboardId: string | null = null) => {
      closeLightbox();
      setBaselineVersion(null);
      setSelectedArtboard(artboardId ?? selectedArtboard ?? displayedView?.artboards[0]?.id ?? null);
      if (artboardId) setPresentFocusSeq((seq) => seq + 1);
      setMode({ kind: "present" });
    },
    [closeLightbox, displayedView?.artboards, selectedArtboard],
  );

  const openDemo = useCallback((artboardId: string | null = null) => {
    closeLightbox();
    setBaselineVersion(null);
    setDrawerOpen(false);
    if (artboardId) setSelectedArtboard(artboardId);
    setMode({ kind: "demo" });
  }, [closeLightbox]);

  const openCompare = useCallback(
    (version: string, rightVersionId?: string) => {
      closeLightbox();
      const returnTo: "overview" | "present" | "board" =
        mode.kind === "compare"
          ? mode.returnTo
          : mode.kind === "present" || mode.kind === "board"
            ? mode.kind
            : "overview";
      setBaselineVersion(null);
      setBaselineMenuOpen(false);
      setMoreOpen(false);
      setMode({
        kind: "compare",
        baselineVersion: version,
        ...(rightVersionId ? { rightVersionId } : {}),
        returnTo,
      });
    },
    [closeLightbox, mode],
  );

  const openAddArtboard = useCallback(() => {
    closeLightbox();
    closeMenus();
    setAddArtboardOpen(true);
  }, [closeLightbox, closeMenus]);

  const openMetaLinks = useCallback(() => {
    closeLightbox();
    closeMenus();
    setMetaLinksOpen(true);
  }, [closeLightbox, closeMenus]);

  const toggleArchiveAction = useCallback(async () => {
    if (actionBusy || !entry.slug) return;
    const nextArchived = !effectiveArchived;
    setActionBusy("archive");
    setActionError(null);
    try {
      await callRpc(canvasUpdateDesignMetaRpc, {
        key: effectiveDesignKey,
        slug: entry.slug,
        archived: nextArchived,
      });
      setArchivedOverride(nextArchived);
      await invalidateCanvasMetaQueries(queryClient, resolvedHostId);
      toast?.show(t(nextArchived ? "archivedToast" : "unarchivedToast"), { variant: "success" });
    } catch (failure) {
      setActionError(t("actionFailed", { error: describeError(failure) }));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, callRpc, effectiveArchived, effectiveDesignKey, entry.slug, queryClient, resolvedHostId, setActionBusy, setActionError, t, toast]);

  const metaInfo = useMemo(() => {
    if (metaOverride) return metaOverride;
    const rawIds = entry.taskIds?.length ? entry.taskIds : entry.noteId ? [entry.noteId] : [];
    const taskIds = [...new Set(rawIds.filter(Boolean))];
    const taskLabels = taskIds.map((id, idx) => (idx === 0 && entry.noteTitle ? entry.noteTitle : id));
    return {
      poolId: entry.poolId ?? null,
      poolName: entry.poolName ?? null,
      taskIds,
      taskLabels,
    };
  }, [entry.noteId, entry.noteTitle, entry.poolId, entry.poolName, entry.taskIds, metaOverride]);

  const selectCatalogArtboard = useCallback(
    (artboardId: string) => {
      closeLightbox();
      if (mode.kind === "present" && !baselineVersion) {
        setSelectedArtboard(artboardId);
        setPresentFocusSeq((seq) => seq + 1);
        return;
      }
      openBoard(artboardId);
    },
    [baselineVersion, closeLightbox, mode.kind, openBoard],
  );

  const openOverview = useCallback(() => {
    closeLightbox();
    setBaselineVersion(null);
    setMode({ kind: "overview" });
  }, [closeLightbox]);

  const openReport = useCallback((reportId: string) => {
    closeLightbox();
    setBaselineVersion(null);
    setMode({ kind: "report", id: reportId });
  }, [closeLightbox]);

  const addCommentForSlide = useCallback(
    (_artboardId: string, body: string, anchor: Anchor): Promise<Comment> =>
      controller.addCommentInPlace(body, anchor),
    [controller.addCommentInPlace],
  );

  const updateCommentForSlide = useCallback(
    (id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment> =>
      controller.updateCommentInPlace(id, patch),
    [controller.updateCommentInPlace],
  );

  const baselineLabel = useMemo(
    () => deriveBaselinePickerLabel(workflow, baselineVersion, activeRevisionRound, t),
    [activeRevisionRound, baselineVersion, t, workflow],
  );

  const snapshotBannerText = useMemo(
    () =>
      baselineVersion
        ? deriveSnapshotBannerText(baselineVersion, activeRevisionRound, formatShortTime, t)
        : "",
    [activeRevisionRound, baselineVersion, t],
  );

  const moreItems = useMemo<DesktopMoreItem[]>(
    () => [
      {
        key: "refresh",
        label: t("menuRefresh"),
        icon: "RefreshCw",
        danger: false,
        disabled: actionBusy !== null,
        onPress: () => void controller.refreshAfterMutation(),
      },
      ...(workflowMenuFlags.showConfirmDesignInMenu
        ? [
            {
              key: "confirm-design",
              label: t("actionConfirmDesign"),
              icon: "CheckCircle2" as const,
              danger: false,
              disabled: actionBusy !== null,
              onPress: () => openConfirm("approve"),
            },
          ]
        : []),
      ...(manifest && canPickFiles
        ? [
            {
              key: "export-zip",
              label: t("deliverExportZip"),
              icon: "Download" as const,
              danger: false,
              disabled: actionBusy !== null,
              onPress: () => void exportZipAction(),
            },
          ]
        : []),
      ...(onRenameDesign
        ? [
            {
              key: "rename",
              label: t("renameDesign"),
              icon: "Pencil" as const,
              danger: false,
              disabled: false,
              onPress: onRenameDesign,
            },
          ]
        : []),
      {
        key: "edit-links",
        label: t("metaEditLinks"),
        icon: "Link" as const,
        danger: false,
        disabled: actionBusy !== null,
        onPress: openMetaLinks,
      },
      {
        key: "toggle-archive",
        label: effectiveArchived ? t("menuUnarchive") : t("menuArchive"),
        icon: effectiveArchived ? ("ArchiveRestore" as const) : ("Archive" as const),
        danger: false,
        disabled: actionBusy !== null,
        onPress: () => void toggleArchiveAction(),
      },
      ...(workflowMenuFlags.showStartRevision
        ? [
            {
              key: "start-revision",
              label: t("desktopStartRevision"),
              icon: "GitBranch" as const,
              danger: false,
              disabled: actionBusy !== null,
              onPress: () => void controller.startRevision(),
            },
          ]
        : []),
      ...(workflowMenuFlags.showDiscardRevision
        ? [
            {
              key: "discard-revision",
              label: t("menuDiscardRevision"),
              icon: "RotateCcw" as const,
              danger: true,
              disabled: actionBusy !== null,
              onPress: () => openConfirm("discard"),
            },
          ]
        : []),
    ],
    [
      actionBusy,
      controller.refreshAfterMutation,
      controller.startRevision,
      effectiveArchived,
      exportZipAction,
      manifest,
      onRenameDesign,
      openConfirm,
      openMetaLinks,
      t,
      toggleArchiveAction,
      workflowMenuFlags.showConfirmDesignInMenu,
      workflowMenuFlags.showDiscardRevision,
      workflowMenuFlags.showStartRevision,
    ],
  );

  const totalArtboards = displayedView?.artboards.length ?? 0;
  const reports = view?.reports ?? [];

  const canvasCommandCtxRef = useRef({
    t,
    hasManifest: Boolean(manifest),
    hasDemo: Boolean(displayedView && totalArtboards > 0),
    fullscreen,
    selectedArtboard,
    onToggleFullscreen,
    openOverview,
    openPresent,
    openBoard,
    openDemo,
    runGate: () => runGateWithDrawer(false),
    toggleDrawer: () => {
      closeLightbox();
      setDrawerOpen((v) => !v);
    },
    publish: () => {
      closeLightbox();
      void controller.publish();
    },
  });
  canvasCommandCtxRef.current = {
    t,
    hasManifest: Boolean(manifest),
    hasDemo: Boolean(displayedView && totalArtboards > 0),
    fullscreen,
    selectedArtboard,
    onToggleFullscreen,
    openOverview,
    openPresent,
    openBoard,
    openDemo,
    runGate: () => runGateWithDrawer(false),
    toggleDrawer: () => {
      closeLightbox();
      setDrawerOpen((v) => !v);
    },
    publish: () => {
      closeLightbox();
      void controller.publish();
    },
  };

  const canvasCommands = useMemo<readonly CommandDescriptor[]>(() => [
    {
      id: "mode-overview",
      title: t("modeOverviewShort"),
      group: "mode",
      icon: "FileText",
      scope: "canvas",
      execute: () => canvasCommandCtxRef.current.openOverview(),
    },
    {
      id: "mode-present",
      title: t("modePresentShort"),
      group: "mode",
      icon: "Presentation",
      scope: "canvas",
      execute: () => canvasCommandCtxRef.current.openPresent(),
    },
    {
      id: "mode-board",
      title: t("modeBoardShort"),
      group: "mode",
      icon: "LayoutGrid",
      scope: "canvas",
      execute: () => canvasCommandCtxRef.current.openBoard(null),
    },
    {
      id: "mode-demo",
      title: t("desktopDemoShort"),
      group: "mode",
      icon: "Play",
      scope: "canvas",
      when: () => canvasCommandCtxRef.current.hasDemo,
      execute: () => canvasCommandCtxRef.current.openDemo(canvasCommandCtxRef.current.selectedArtboard),
    },
    {
      id: "act-gate",
      title: t("desktopGateShort"),
      group: "action",
      icon: "ShieldCheck",
      scope: "canvas",
      when: () => canvasCommandCtxRef.current.hasManifest,
      execute: () => canvasCommandCtxRef.current.runGate(),
    },
    {
      id: "act-drawer",
      title: t("desktopDrawerToggle"),
      group: "action",
      icon: "PanelRight",
      scope: "canvas",
      when: () => canvasCommandCtxRef.current.hasManifest,
      execute: () => canvasCommandCtxRef.current.toggleDrawer(),
    },
    {
      id: "act-share",
      title: t("desktopShare"),
      group: "action",
      icon: "Share2",
      scope: "canvas",
      when: () => canvasCommandCtxRef.current.hasManifest,
      execute: () => canvasCommandCtxRef.current.publish(),
    },
    {
      id: "act-fullscreen",
      title: fullscreen ? t("desktopExitFullscreen") : t("desktopFullscreen"),
      group: "action",
      icon: fullscreen ? "Minimize2" : "Maximize2",
      scope: "canvas",
      when: () => Boolean(canvasCommandCtxRef.current.onToggleFullscreen),
      execute: () => canvasCommandCtxRef.current.onToggleFullscreen?.(),
    },
  ], [fullscreen, t]);

  useCommandRegistration(canvasCommands);

  const commandItems = useMemo(
    () =>
      commandPaletteOpen
        ? buildDesktopCommandItems({
            t,
            view,
            displayedView,
            workflow,
            manifest,
            totalArtboards,
            selectedArtboard,
            availableBaselines,
            openByArtboard,
            reports,
            primary: primaryAction,
            fullscreen,
            onToggleFullscreen,
            openOverview,
            openPresent,
            openBoard,
            openDemo,
            openCompare,
            selectCatalogArtboard,
            openReport,
            openDecisionsDrawer: () => {
              closeLightbox();
              setDrawerTab("decisions");
              setDrawerOpen(true);
            },
            locateCommentInDrawer: (commentId, artboardId) => {
              closeLightbox();
              setPendingCommentFocus(commentId);
              openBoard(artboardId);
              setDrawerTab("comments");
              setDrawerOpen(true);
            },
            runGate: () => runGateWithDrawer(false),
            toggleDrawer: () => {
              closeLightbox();
              setDrawerOpen((v) => !v);
            },
            publish: () => {
              closeLightbox();
              void controller.publish();
            },
          }).map((item) => ({
            ...item,
            onSelect: () => {
              closeLightbox();
              item.onSelect();
            },
          }))
        : EMPTY_COMMAND_ITEMS,
    [
      availableBaselines,
      closeLightbox,
      commandPaletteOpen,
      controller.publish,
      displayedView,
      fullscreen,
      manifest,
      onToggleFullscreen,
      openBoard,
      openByArtboard,
      openCompare,
      openDemo,
      openOverview,
      openPresent,
      openReport,
      primaryAction,
      reports,
      runGateWithDrawer,
      selectCatalogArtboard,
      selectedArtboard,
      t,
      totalArtboards,
      view,
      workflow,
    ],
  );

  const sessionContextValue = useMemo<CanvasSessionContextValue>(
    () => ({
      theme,
      t,
      hostId: resolvedHostId,
      workspaceId,
      slug: entry.slug,
      title: manifest?.title ?? entry.title ?? t("panelTitle"),
      callRpc,
      isReadOnly,
      agentId,
      sendDisabledReason,
      view,
      displayedView,
      workflow,
      manifest,
      artboards: displayedView?.artboards ?? [],
      stages: view?.stages ?? [],
      reports,
      devAgents: view?.devAgents ?? [],
      starter,
      activeBaseline,
      activeBaselineRecord,
      workingVersion,
      availableBaselines,
      versionNodes,
      currentVersionId,
      primaryVersionId,
      groups,
      other,
      openDecisions: decisionSummary.openDecisions,
      openDecisionCount: decisionSummary.openCount,
      blockingDecisions: decisionSummary.blockingDecisions,
      openByArtboard,
      openComments,
      pendingComments,
      resolvedComments,
      revisionRounds,
      snapshotRounds,
      needsSync,
      statusLabel,
      statusTone,
      primaryAction,
      sessionState: {
        isPending: session.isPending,
        isError: session.isError,
        error: session.error,
        isVersionPending: session.isVersionPending,
        isVersionError: session.isVersionError,
        versionError: session.versionError,
      },
      actionBusy,
      actionError,
      gateBusy,
      gateResult,
      resolveDecision: controller.resolveDecision,
      reopenDecision: controller.reopenDecision,
      undoReconcile: controller.undoReconcile,
      addComment: addCommentForSlide,
      updateComment: updateCommentForSlide,
      deleteComment: controller.deleteCommentInPlace,
      mutateComment: (id, action) => void controller.mutateComment(id, action),
      sendPendingComments: () => void sendPendingCommentsAction(),
      runGate: runGateWithDrawer,
      publish: () => {
        closeLightbox();
        void controller.publish();
      },
      publishDemoLink: () => {
        closeLightbox();
        void controller.publish({ preferDemo: true });
      },
      refresh: () => void controller.refreshAfterMutation(),
      saveVersion: desktopVersions.saveVersion,
      forkVersion: desktopVersions.forkVersion,
      switchVersion: desktopVersions.switchVersion,
      setPrimaryVersion: desktopVersions.setPrimaryVersion,
    }),
    [
      actionBusy,
      actionError,
      activeBaseline,
      activeBaselineRecord,
      addCommentForSlide,
      agentId,
      availableBaselines,
      callRpc,
      closeLightbox,
      controller.deleteCommentInPlace,
      controller.mutateComment,
      controller.publish,
      controller.refreshAfterMutation,
      controller.reopenDecision,
      controller.resolveDecision,
      controller.undoReconcile,
      currentVersionId,
      decisionSummary.blockingDecisions,
      decisionSummary.openCount,
      decisionSummary.openDecisions,
      desktopVersions.forkVersion,
      desktopVersions.saveVersion,
      desktopVersions.setPrimaryVersion,
      desktopVersions.switchVersion,
      displayedView,
      entry.slug,
      entry.title,
      gateBusy,
      gateResult,
      groups,
      isReadOnly,
      manifest,
      needsSync,
      openByArtboard,
      openComments,
      other,
      pendingComments,
      primaryAction,
      primaryVersionId,
      reports,
      resolvedComments,
      resolvedHostId,
      revisionRounds,
      runGateWithDrawer,
      sendDisabledReason,
      sendPendingCommentsAction,
      session.error,
      session.isError,
      session.isPending,
      session.isVersionError,
      session.isVersionPending,
      session.versionError,
      snapshotRounds,
      starter,
      statusLabel,
      statusTone,
      t,
      theme,
      updateCommentForSlide,
      versionNodes,
      view,
      workflow,
      workingVersion,
      workspaceId,
    ],
  );

  const uiContextValue = useMemo<CanvasUiContextValue>(
    () => ({
      confirm,
      confirmPresentation,
      confirmBusy,
      confirmError,
      openConfirm,
      cancelConfirm,
      executeConfirm: (kind) => void executeConfirm(kind),
      desktop: {
        mode,
        setMode,
        leftOpen,
        toggleLeft: () => setLeftOpen((v) => !v),
        drawerOpen,
        setDrawerOpen,
        drawerTabs,
        drawerTab,
        setDrawerTab,
        baselineVersion,
        setBaselineVersion,
        baselineLabel,
        baselineMenuOpen,
        toggleBaselineMenu: () => {
          setMoreOpen(false);
          setBaselineMenuOpen((v) => !v);
        },
        moreOpen,
        toggleMore: () => {
          setBaselineMenuOpen(false);
          setMoreOpen((v) => !v);
        },
        moreItems,
        activeRevisionRound,
        selectedArtboard,
        setSelectedArtboard,
        presentFocusSeq,
        commentFilter,
        setCommentFilter,
        shownComments,
        canSendPending: !isReadOnly && Boolean(sendToAgent) && !sendDisabledReason,
        tweaks,
        tweakDraft,
        changedTweaks,
        onChangeTweakDraft: (id, value) => setTweakDraft((prev) => ({ ...prev, [id]: value })),
        onCommitTweak: commitTweak,
        onResetTweaks: () => {
          setTweakDraft({});
          saveTweakValues({});
        },
        roundExpanded,
        onToggleRound: (roundId, nextExpanded) =>
          setRoundExpanded((prev) => ({ ...prev, [roundId]: nextExpanded })),
        fullscreen,
        onToggleFullscreen,
        onClose,
        notice,
        publishedUrl: published?.url ?? null,
        publishedDemoUrl: published?.demoUrl ?? null,
        dismissNotice,
        copyUrl: (url, demo) => {
          void copyLinkToClipboard(url).then((ok) => {
            if (ok) toast?.show(demo ? t("demoLinkCopiedToast") : t("publishedCopiedToast"), { variant: "success" });
            else toast?.show(t("linkCopyFailed"), { variant: "error" });
          });
        },
        openShareUrl: (url) => void openShareUrl(url),
        commandPaletteOpen,
        openCommandPalette: () => setCommandPaletteOpen(true),
        closeCommandPalette: () => setCommandPaletteOpen(false),
        closeMenus,
        toggleGate: () => {
          closeMenus();
          closeLightbox();
          if (mode.kind === "demo") setMode({ kind: "present" });
          if (drawerOpen && drawerTab === "gate" && mode.kind !== "demo") setDrawerOpen(false);
          else {
            setDrawerTab("gate");
            setDrawerOpen(true);
            if (!gateResult) void controller.runGate(false);
          }
        },
        toggleDrawer: () => {
          closeMenus();
          closeLightbox();
          if (mode.kind === "demo") {
            setMode({ kind: "present" });
            setDrawerOpen(true);
          } else {
            setDrawerOpen((v) => !v);
          }
        },
        share: () => {
          closeMenus();
          closeLightbox();
          void controller.publish();
        },
        openOverview,
        openPresent,
        openBoard,
        openDemo,
        selectCatalogArtboard,
        openReport,
        openCompare,
        openAddArtboard,
        openMetaLinks,
        metaInfo,
        locateComment: (commentId, artboardId) => {
          setPendingCommentFocus(commentId);
          openBoard(artboardId);
        },
        onSummaryCopied: () => toast?.show(t("drawerSummaryCopied"), { variant: "success" }),
        handleTopEscape,
      },
    }),
    [
      activeRevisionRound,
      baselineLabel,
      baselineMenuOpen,
      baselineVersion,
      cancelConfirm,
      changedTweaks,
      closeLightbox,
      closeMenus,
      commandPaletteOpen,
      commentFilter,
      commitTweak,
      confirm,
      confirmBusy,
      confirmError,
      confirmPresentation,
      controller.publish,
      controller.runGate,
      dismissNotice,
      drawerOpen,
      drawerTab,
      drawerTabs,
      executeConfirm,
      fullscreen,
      gateResult,
      handleTopEscape,
      isReadOnly,
      leftOpen,
      metaInfo,
      mode,
      moreItems,
      moreOpen,
      notice,
      onClose,
      onToggleFullscreen,
      openAddArtboard,
      openBoard,
      openCompare,
      openConfirm,
      openDemo,
      openMetaLinks,
      openOverview,
      openPresent,
      openReport,
      openShareUrl,
      presentFocusSeq,
      published?.demoUrl,
      published?.url,
      roundExpanded,
      saveTweakValues,
      selectCatalogArtboard,
      selectedArtboard,
      sendDisabledReason,
      sendToAgent,
      shownComments,
      t,
      toast,
      tweakDraft,
      tweaks,
    ],
  );

  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const danger = colors.statusDanger ?? accentText;
  const isDemoMode = mode.kind === "demo" && Boolean(displayedView) && !baselineVersion;

  return (
    <CanvasSessionProvider value={sessionContextValue}>
      <CanvasUiProvider value={uiContextValue}>
        <View style={{ flex: 1, minHeight: 0, position: "relative" as never, backgroundColor: colors.surface0 }}>
          <DesktopTopbar />

          {isDemoMode && displayedView ? (
            <DesktopDemo
              theme={theme}
              view={displayedView}
              t={t}
              initialArtboardId={selectedArtboard}
              busy={actionBusy === "publish-demo"}
              onCopyDemoLink={() => void controller.publish({ preferDemo: true })}
              onExit={() => setMode({ kind: "present" })}
            />
          ) : null}

          <View style={{ flex: 1, minHeight: 0, flexDirection: "row", display: isDemoMode ? "none" : "flex" }}>
            <DesktopSidebar />

            <View style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative" as never }}>
              <View ref={hostRef as never} style={{ flex: 1, minHeight: 0, display: showCanvas ? "flex" : "none" }} />

              {showCanvas && canvasStatus && canvasStatus.state !== "ready" && canvasStatus.state !== "idle" ? (
                <View
                  style={{
                    position: "absolute" as never,
                    top: 0,
                    right: 0,
                    bottom: 0,
                    left: 0,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 10,
                    backgroundColor: colors.surface0,
                  }}
                >
                  <Text
                    style={{
                      color: canvasStatus.state === "error" ? danger : muted,
                      fontSize: fontSize.small,
                      maxWidth: 420,
                      textAlign: "center",
                    }}
                  >
                    {canvasStatus.state === "error" ? t("error", { error: canvasStatus.error ?? "" }) : t("loading")}
                  </Text>
                  {canvasStatus.state === "error" && onRetryCanvas ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("retry")}
                      onPress={onRetryCanvas}
                      style={{
                        flexShrink: 0,
                        minHeight: 32,
                        justifyContent: "center",
                        paddingHorizontal: space.md,
                        borderRadius: radius.md,
                        borderWidth: 1,
                        borderColor: colors.border,
                        backgroundColor: colors.surface1,
                      }}
                    >
                      <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                        {t("retry")}
                      </SingleLineText>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}

              {!showCanvas ? (
                <View style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0 }}>
                  {baselineVersion ? (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: space.sm,
                        paddingHorizontal: space.lg,
                        paddingVertical: 7,
                        borderBottomWidth: 1,
                        borderBottomColor: colors.border,
                        backgroundColor: colors.surface1,
                      }}
                    >
                      <Text
                        numberOfLines={1}
                        style={{ flex: 1, flexShrink: 1, minWidth: 120, color: accentText, fontSize: fontSize.small, fontWeight: "600" }}
                      >
                        {snapshotBannerText}
                      </Text>
                      <View
                        style={{
                          flexShrink: 0,
                          flexDirection: "row",
                          gap: space.xxs,
                          padding: space.xxs,
                          borderRadius: radius.md,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("desktopSnapshotViewOverview")}
                          onPress={() => setMode({ kind: "overview" })}
                          style={{
                            flexShrink: 0,
                            minHeight: 24,
                            paddingHorizontal: space.sm,
                            justifyContent: "center",
                            borderRadius: radius.sm,
                            backgroundColor: mode.kind !== "present" ? colors.surface2 : "transparent",
                          }}
                        >
                          <SingleLineText
                            style={{
                              color: mode.kind !== "present" ? colors.foreground : muted,
                              fontSize: fontSize.meta,
                              fontWeight: mode.kind !== "present" ? "600" : "400",
                            }}
                          >
                            {t("desktopSnapshotViewOverview")}
                          </SingleLineText>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("desktopSnapshotViewPresent")}
                          onPress={() => setMode({ kind: "present" })}
                          style={{
                            flexShrink: 0,
                            minHeight: 24,
                            paddingHorizontal: space.sm,
                            justifyContent: "center",
                            borderRadius: radius.sm,
                            backgroundColor: mode.kind === "present" ? colors.surface2 : "transparent",
                          }}
                        >
                          <SingleLineText
                            style={{
                              color: mode.kind === "present" ? colors.foreground : muted,
                              fontSize: fontSize.meta,
                              fontWeight: mode.kind === "present" ? "600" : "400",
                            }}
                          >
                            {t("desktopSnapshotViewPresent")}
                          </SingleLineText>
                        </Pressable>
                      </View>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("desktopBackToWorking")}
                        onPress={() => setBaselineVersion(null)}
                        style={{
                          flexShrink: 0,
                          minHeight: 28,
                          justifyContent: "center",
                          paddingHorizontal: space.sm,
                          borderRadius: radius.md,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                          {t("desktopBackToWorking")}
                        </SingleLineText>
                      </Pressable>
                    </View>
                  ) : null}

                  {mode.kind === "compare" && view ? (
                    <DesktopCompare
                      theme={theme}
                      t={t}
                      hostId={resolvedHostId}
                      workspaceId={workspaceId}
                      slug={entry.slug}
                      baselineVersion={mode.baselineVersion}
                      rightVersionId={mode.rightVersionId}
                      availableBaselines={availableBaselines}
                      versionNodes={versionNodes}
                      workingView={view}
                      initialArtboardId={selectedArtboard}
                      callRpc={callRpc}
                      onChangeBaseline={(nextVer) =>
                        setMode({
                          kind: "compare",
                          baselineVersion: nextVer,
                          ...(mode.rightVersionId ? { rightVersionId: mode.rightVersionId } : {}),
                          returnTo: mode.returnTo,
                        })
                      }
                      onChangeRightVersion={(nextRight) =>
                        setMode({
                          kind: "compare",
                          baselineVersion: mode.baselineVersion,
                          rightVersionId: nextRight,
                          returnTo: mode.returnTo,
                        })
                      }
                      onExit={() => setMode({ kind: mode.returnTo })}
                    />
                  ) : displayedView && mode.kind === "present" ? (
                    <DesktopPresent
                      theme={theme}
                      view={displayedView}
                      t={t}
                      openByArtboard={baselineVersion ? new Map() : openByArtboard}
                      readOnly={isReadOnly || baselineVersion !== null}
                      focusArtboardId={selectedArtboard}
                      focusSeq={presentFocusSeq}
                      onActiveArtboardChange={setSelectedArtboard}
                      onAnnotateArtboard={(id) => openBoard(id)}
                      onAddComment={addCommentForSlide}
                      onUpdateComment={updateCommentForSlide}
                      onDeleteComment={controller.deleteCommentInPlace}
                      registerLightboxClose={registerLightboxClose}
                      onOpenCommandPalette={() => setCommandPaletteOpen(true)}
                    />
                  ) : (
                    <View style={{ flex: 1, minHeight: 0, alignItems: "center" }}>
                      <View style={{ width: "100%", maxWidth: 1040, flex: 1, minHeight: 0, ...WEB_SCROLL_Y }}>
                        {!displayedView ? (
                          <View style={{ padding: space.xl }}>
                            <Text style={{ color: session.isVersionError ? danger : muted, fontSize: fontSize.small }}>
                              {session.isVersionError
                                ? t("desktopBaselineLoadFailed", { error: describeError(session.versionError) })
                                : session.isError
                                  ? t("error", { error: describeError(session.error) })
                                  : session.isPending || session.isVersionPending
                                    ? t("loading")
                                    : t("desktopNoDesign")}
                            </Text>
                          </View>
                        ) : view && mode.kind === "report" && selectedReport && !baselineVersion ? (
                          <DesktopReport
                            theme={theme}
                            meta={selectedReport}
                            artboards={view.artboards}
                            load={() => callRpc(getReport, { workspaceId, slug: entry.slug, reportId: selectedReport.id })}
                            t={t}
                          />
                        ) : (
                          <DesktopOverview />
                        )}
                      </View>
                    </View>
                  )}
                </View>
              ) : null}
            </View>

            {drawerOpen ? <DesktopDrawer /> : null}
          </View>

          <DesktopConfirmCard />

          <DesktopAddArtboardModal
            theme={theme}
            t={t}
            open={addArtboardOpen}
            busy={actionBusy === "add-artboard"}
            onClose={() => setAddArtboardOpen(false)}
            onSubmit={async (input) => {
              const res = await desktopVersions.addArtboard(input);
              if (res) {
                setAddArtboardOpen(false);
                if (res.nextView) canvasHandleRef?.current?.syncDesign?.(res.nextView);
                openBoard(res.artboard.id);
              }
            }}
          />

          <DesktopMetaLinksModal
            theme={theme}
            t={t}
            hostId={resolvedHostId}
            designKey={effectiveDesignKey}
            slug={entry.slug}
            open={metaLinksOpen}
            currentPoolId={metaInfo.poolId}
            currentTaskIds={metaInfo.taskIds}
            callRpc={callRpc}
            onClose={() => setMetaLinksOpen(false)}
            onSaved={(saved) => setMetaOverride(saved)}
          />

          {commandPaletteOpen ? (
            <DesktopCommandPalette
              theme={theme}
              t={t}
              items={commandItems}
              onClose={() => setCommandPaletteOpen(false)}
            />
          ) : null}
        </View>
      </CanvasUiProvider>
    </CanvasSessionProvider>
  );
}
