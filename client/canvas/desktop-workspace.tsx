import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { Anchor, Comment, CommentStatus } from "../../shared/canvas/design";
import { deleteManualArtboard, exportDesign, getArtboardSource, getReport, saveArtboardContent, saveTweaks, submitReview, updateManualArtboard, type ArtboardView, type DesignView } from "../../shared/canvas/rpc";
import { checkValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import { isRevisionSnapshotId } from "../../shared/canvas/view";
import {
  deriveBaselinePickerLabel,
  deriveInitialLanding,
  deriveSnapshotBannerText,
} from "../../shared/canvas/workflow-presenter";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import type { DesignLibraryEntryView } from "../../shared/report";
import { designTemplateSaveRpc } from "../../shared/report-rpc";
import { t as sharedT } from "../../shared/text";
import { fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { openExternalLink } from "../open-url";
import { useCommandRegistration, type CommandDescriptor } from "../platform/command-registry";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import { queryKeys, usePluginQueryClient } from "../queries/keys";
import { canvasUpdateDesignMetaRpc, invalidateCanvasMetaQueries, readCachedDashboard } from "./desktop-meta-rpc";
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
import type { ActiveCanvasMode } from "./canvas-interactions";
import {
  buildDesktopCommandItems,
  DesktopCommandPalette,
  type CommandPaletteItem,
} from "./desktop-command-palette";
import { DesktopDrawer } from "./desktop-drawer";
import {
  DesktopAddArtboardModal,
  DesktopEditContentModal,
  DesktopMetaLinksModal,
  DesktopModalFrame,
  type DesktopMetaLinksSavedPayload,
  type SaveArtboardContentPayload,
} from "./desktop-modals";
import { DesktopOverview } from "./desktop-overview";
import { DesktopReport } from "./desktop-report";
import { DesktopSidebar } from "./desktop-sidebar";
import { DesktopConfirmCard, DesktopTopbar } from "./desktop-topbar";
import { canPickFiles, downloadZipBase64 } from "./files";
import { loadDesktopModesChunk, peekDesktopModesChunk, type DesktopModesChunkModule } from "./load-desktop-modes-chunk";
import { WEB_SCROLL_Y } from "./shared-views";
import { describeError, type CallRpc } from "./types";
import { useDesignController } from "./use-design-controller";
import { invalidateDesignLibraryForHost, resolveCanvasHostId, useDesignSession } from "./use-design-session";
import { copyLinkToClipboard, formatShortTime, type WorkflowTranslate } from "./use-design-workflow";
import { useDesktopVersionActions } from "./use-desktop-versions";

type TranslateMessages = (key: string, values?: Record<string, string>) => string;
const EMPTY_COMMAND_ITEMS: CommandPaletteItem[] = [];
const ABS_FILL = { position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0 };
const BOARD_WIDTH_PRESETS = [390, 768, 1200, 1440] as const;

const rawUseRpc = typeof paseoClient.useRpc === "function" ? paseoClient.useRpc : null;
function useArtboardFallbackRpcs() {
  const upd = rawUseRpc ? rawUseRpc(updateManualArtboard) : null;
  const del = rawUseRpc ? rawUseRpc(deleteManualArtboard) : null;
  const saveContent = rawUseRpc ? rawUseRpc(saveArtboardContent) : null;
  const getSource = rawUseRpc ? rawUseRpc(getArtboardSource) : null;
  return useMemo(() => ({ upd, del, saveContent, getSource }), [upd, del, saveContent, getSource]);
}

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
  /** Reports effective read-only state changes (archived, snapshot, or historical version preview) to the canvas host. */
  onReadOnlyChange?(readOnly: boolean): void;
  /** Optional handle to the mounted canvas stage for transform-based focus, comment reveal, and design sync. */
  canvasHandleRef?: RefObject<{
    focusBoard?(artboardId: string): void;
    revealComment?(commentId: string): void;
    syncComments?(comments: readonly DesignView["comments"][number][]): void;
    syncDesign?(view: DesignView): void;
    setReadOnly?(ro: boolean): void;
    setMode?(mode: ActiveCanvasMode): void;
  } | null>;
  /**
   * Optional bridge ref populated by DesktopWorkspace so the imperative canvas host (`mountCanvas`)
   * can delegate top-level Escape (confirm/menus/palette) and Cmd/Ctrl+K without DOM sniffing.
   */
  workspaceBridgeRef?: MutableRefObject<{
    handleTopEscape(): boolean;
    toggleCommandPalette(): void;
    onActiveArtboardChange?(artboardId: string): void;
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
  onReadOnlyChange,
  canvasHandleRef,
  workspaceBridgeRef,
}: DesktopWorkspaceProps) {
  const effectiveDesignKey = designKey ?? entry.key;
  const resolvedHostId = resolveCanvasHostId(hostId);
  const paseo = paseoClient.usePaseo();
  const artboardFallbackRpcs = useArtboardFallbackRpcs();
  const effectiveCallRpc = useMemo<CallRpc>(() => ((contract, input) =>
    callRpc(contract, input).catch((err) => {
      if (String(err).includes("Unsupported RPC:")) {
        if (contract.name === updateManualArtboard.name && artboardFallbackRpcs.upd) {
          return artboardFallbackRpcs.upd(input as never) as never;
        }
        if (contract.name === deleteManualArtboard.name && artboardFallbackRpcs.del) {
          return artboardFallbackRpcs.del(input as never) as never;
        }
        if (contract.name === saveArtboardContent.name && artboardFallbackRpcs.saveContent) {
          return artboardFallbackRpcs.saveContent(input as never) as never;
        }
        if (contract.name === getArtboardSource.name && artboardFallbackRpcs.getSource) {
          return artboardFallbackRpcs.getSource(input as never) as never;
        }
      }
      throw err;
    })) as CallRpc, [artboardFallbackRpcs.del, artboardFallbackRpcs.getSource, artboardFallbackRpcs.saveContent, artboardFallbackRpcs.upd, callRpc]);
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

  const [mode, setMode] = useState<DesktopWorkspaceMode>(() =>
    initialArtboardId ? { kind: "board" } : initialReportId ? { kind: "report", id: initialReportId } : { kind: "overview" },
  );
  const [selectedArtboard, setSelectedArtboard] = useState<string | null>(() => initialArtboardId ?? null);
  const [boardFocusSeq, setBoardFocusSeq] = useState(0);
  const boardFocusSeqRef = useRef(boardFocusSeq);
  boardFocusSeqRef.current = boardFocusSeq;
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
  const savingTemplateRef = useRef(false);
  const [addArtboardOpen, setAddArtboardOpen] = useState(false);
  const [editContentTarget, setEditContentTarget] = useState<ArtboardView | null>(null);
  const [editBoardDraft, setEditBoardDraft] = useState<{ id: string; title: string; width: string } | null>(null);
  const [deleteBoardTarget, setDeleteBoardTarget] = useState<Pick<ArtboardView, "id" | "title"> | null>(null);
  const [metaLinksOpen, setMetaLinksOpen] = useState(false);
  const [metaLinksBusy, setMetaLinksBusy] = useState(false);
  const [metaOverride, setMetaOverride] = useState<DesktopMetaLinksSavedPayload | null>(null);
  const [archivedOverride, setArchivedOverride] = useState<boolean | null>(null);
  const [pendingCommentFocus, setPendingCommentFocus] = useState<string | null>(null);
  const [modesModule, setModesModule] = useState<DesktopModesChunkModule | null>(() => peekDesktopModesChunk());
  const [modesError, setModesError] = useState<string | null>(null);
  const [modesAttempt, setModesAttempt] = useState(0);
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
    setEditContentTarget(null);
    setEditBoardDraft(null);
    setDeleteBoardTarget(null);
    setMetaLinksOpen(false);
    setMetaLinksBusy(false);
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
  const baseReadOnly = entry.live === false || workspaceId.startsWith("pn:snap:");
  const isReadOnly = archivedOverride !== null
    ? (archivedOverride || baseReadOnly)
    : (readOnly ?? (Boolean(entry.archived) || baseReadOnly));
  const effectiveReadOnly = isReadOnly || Boolean(baselineVersion);
  useEffect(() => {
    onReadOnlyChange?.(effectiveReadOnly);
    canvasHandleRef?.current?.setReadOnly?.(effectiveReadOnly);
  }, [effectiveReadOnly, onReadOnlyChange, canvasHandleRef, canvasStatus?.state]);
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

  const openAddArtboard = useCallback(() => {
    closeLightbox();
    closeMenus();
    setAddArtboardOpen(true);
  }, [closeLightbox, closeMenus]);

  const hasLinkedTask = metaOverride
    ? metaOverride.taskIds.length > 0
    : Boolean(
        (entry.taskIds?.length ?? 0) > 0
        || entry.noteId
        || effectiveDesignKey.startsWith("note-"),
      );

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
    hasLinkedTask,
    onAddArtboard: openAddArtboard,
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

  const exitSnapshotPreview = useCallback(() => setBaselineVersion(null), []);
  const syncCanvasView = useCallback((nextView: DesignView) => {
    canvasHandleRef?.current?.syncDesign?.(nextView);
  }, [canvasHandleRef]);

  const desktopVersions = useDesktopVersionActions({
    hostId: resolvedHostId,
    workspaceId,
    slug: entry.slug,
    workflow,
    callRpc: effectiveCallRpc,
    t,
    session,
    toast,
    actionBusy,
    setActionBusy,
    setActionError,
    setNotice,
    refreshAfterMutation: controller.refreshAfterMutation,
    onExitSnapshotPreview: exitSnapshotPreview,
    onSyncView: syncCanvasView,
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
    if (confirm) { cancelConfirm(); return true; }
    if (deleteBoardTarget) { if (actionBusy !== "delete-artboard") setDeleteBoardTarget(null); return true; }
    if (editContentTarget) { if (actionBusy !== "save-artboard-content") setEditContentTarget(null); return true; }
    if (editBoardDraft) { if (actionBusy !== "update-artboard") setEditBoardDraft(null); return true; }
    if (addArtboardOpen) { if (actionBusy !== "add-artboard") setAddArtboardOpen(false); return true; }
    if (metaLinksOpen) { if (!metaLinksBusy) setMetaLinksOpen(false); return true; }
    if (baselineMenuOpen || moreOpen) { closeMenus(); return true; }
    if (commandPaletteOpen) { setCommandPaletteOpen(false); return true; }
    return false;
  }, [actionBusy, addArtboardOpen, baselineMenuOpen, cancelConfirm, closeMenus, commandPaletteOpen, confirm, deleteBoardTarget, editBoardDraft, editContentTarget, metaLinksBusy, metaLinksOpen, moreOpen]);

  const handleCanvasActiveArtboardChange = useCallback((artboardId: string) => {
    focusedSelectionRef.current = `${workspaceId}:${entry.slug}:${artboardId}:${boardFocusSeqRef.current}`;
    setSelectedArtboard((prev) => (prev === artboardId ? prev : artboardId));
  }, [entry.slug, workspaceId]);

  const toggleCommandPalette = useCallback(() => {
    closeMenus();
    setCommandPaletteOpen((v) => !v);
  }, [closeMenus]);

  if (workspaceBridgeRef) {
    workspaceBridgeRef.current = {
      handleTopEscape,
      toggleCommandPalette,
      onActiveArtboardChange: handleCanvasActiveArtboardChange,
    };
  }
  useEffect(() => {
    if (!workspaceBridgeRef) return;
    return () => {
      workspaceBridgeRef.current = null;
    };
  }, [workspaceBridgeRef]);

  const tweakInFlight = useRef(false);
  const pendingTweaks = useRef<TweakValues | null>(null);
  const flushTweaks = useCallback(() => {
    if (!entry.slug || tweakInFlight.current) return;
    tweakInFlight.current = true;
    const step = (): Promise<void> => {
      const nextValues = pendingTweaks.current;
      if (nextValues === null) return Promise.resolve();
      pendingTweaks.current = null;
      return callRpc(saveTweaks, { workspaceId, slug: entry.slug, values: nextValues })
        .then((result) => {
          session.setLiveData((prev) => (prev ? { ...prev, tweakValues: result.values } : prev), entry.slug);
          return step();
        })
        .catch((failure) => { setActionError(t("actionFailed", { error: describeError(failure) })); });
    };
    void step().finally(() => { tweakInFlight.current = false; });
  }, [callRpc, entry.slug, session.setLiveData, setActionError, t, workspaceId]);

  const saveTweakValues = useCallback((values: TweakValues) => {
    if (!entry.slug) return;
    pendingTweaks.current = values;
    flushTweaks();
  }, [entry.slug, flushTweaks]);

  const commitTweak = useCallback((tweak: Tweak, raw: TweakValue) => {
    const checked = checkValue(tweak, raw);
    if (checked === null) return;
    const next = prune(tweaks, { ...tweakDraft, [tweak.id]: checked });
    setTweakDraft(next);
    saveTweakValues(next);
  }, [saveTweakValues, tweakDraft, tweaks]);

  const runAction = useCallback((key: string, fn: () => Promise<unknown>) => {
    if (actionBusy) return;
    setActionBusy(key);
    setActionError(null);
    void fn()
      .catch((f) => setActionError(t("actionFailed", { error: describeError(f) })))
      .finally(() => setActionBusy(null));
  }, [actionBusy, setActionBusy, setActionError, t]);

  const sendPendingCommentsAction = () => {
    if (!entry.slug || !view?.manifest || !sendToAgent || pendingComments.length === 0) return;
    setNotice(null);
    runAction("send-comments", () =>
      controller.sendPendingComments(pendingComments).then((r) => { if (r) setNotice(t("sent", { count: r.sentCount })); }),
    );
  };

  const exportZipAction = () => {
    if (!manifest) return;
    runAction("export", () =>
      (callRpc(exportDesign, { workspaceId, slug: entry.slug }) as Promise<{ fileName: string; base64: string }>)
        .then((r) => { if (downloadZipBase64(r.fileName, r.base64)) toast?.show(t("designExported", { file: r.fileName }), { variant: "success" }); }),
    );
  };

  const runGateWithDrawer = useCallback((attachReport = false) => {
    closeLightbox(); setDrawerTab("gate"); setDrawerOpen(true); void controller.runGate(attachReport);
  }, [closeLightbox, controller.runGate]);

  const openShareUrl = useCallback((url: string) => {
    void openExternalLink(url).catch(() =>
      copyLinkToClipboard(url).then((ok) => toast?.show(t(ok ? "publishedCopiedToast" : "linkCopyFailed"), { variant: ok ? "success" : "error" })),
    );
  }, [t, toast]);

  const showCanvas = mode.kind === "board" && !baselineVersion;
  const needsModesChunk = mode.kind === "present" || mode.kind === "demo" || mode.kind === "compare";
  useEffect(() => {
    if (!needsModesChunk) return;
    const cached = peekDesktopModesChunk();
    if (cached) {
      setModesModule(prev => (prev === cached ? prev : cached));
      setModesError(null);
      return;
    }
    let live = true;
    setModesError(null);
    loadDesktopModesChunk(effectiveCallRpc).then(
      mod => {
        if (!live) return;
        setModesModule(mod);
        setModesError(null);
      },
      err => {
        if (!live) return;
        setModesError(describeError(err));
      },
    );
    return () => { live = false; };
  }, [effectiveCallRpc, modesAttempt, needsModesChunk]);
  const selectedReport = mode.kind === "report" ? view?.reports.find((r) => r.id === mode.id) ?? null : null;
  const preferEditMode = !effectiveReadOnly && (starter || !agentId);
  const [canvasInteractionMode, setCanvasInteractionMode] = useState<ActiveCanvasMode>(() =>
    effectiveReadOnly ? "preview" : preferEditMode ? "move" : "comment",
  );
  const autoEditAppliedRef = useRef<string | null>(null);

  useEffect(() => {
    autoEditAppliedRef.current = null;
    setCanvasInteractionMode(effectiveReadOnly ? "preview" : preferEditMode ? "move" : "comment");
  }, [workspaceId, entry.slug, effectiveDesignKey]);

  useEffect(() => {
    if (effectiveReadOnly) {
      setCanvasInteractionMode("preview");
      return;
    }
    const designSessionKey = `${workspaceId}:${entry.slug}:${effectiveDesignKey}`;
    const hostEl = hostRef.current as unknown as HTMLElement | null;
    if (hostEl && typeof hostEl === "object" && hostEl.dataset) {
      hostEl.dataset.defaultCanvasMode = preferEditMode ? "move" : "comment";
    }
    if (!preferEditMode || !showCanvas) return;
    if (autoEditAppliedRef.current === designSessionKey) return;
    setCanvasInteractionMode("move");
    canvasHandleRef?.current?.setMode?.("move");
    if (hostEl && typeof hostEl.dispatchEvent === "function" && typeof CustomEvent === "function") {
      hostEl.dispatchEvent(new CustomEvent("dc:set-mode", { detail: { mode: "move" } }));
    }
    if (canvasStatus?.state === "ready" || canvasHandleRef?.current) {
      autoEditAppliedRef.current = designSessionKey;
    }
  }, [
    canvasHandleRef,
    canvasStatus?.state,
    effectiveDesignKey,
    effectiveReadOnly,
    entry.slug,
    hostRef,
    preferEditMode,
    showCanvas,
    workspaceId,
  ]);

  useEffect(() => {
    const hostEl = hostRef.current as unknown as HTMLElement | null;
    if (!hostEl || typeof hostEl.addEventListener !== "function") return;
    const onModeChange = (event: Event) => {
      const next = (event as CustomEvent<{ mode?: ActiveCanvasMode }>).detail?.mode;
      if (next === "move" || next === "comment" || next === "preview") {
        setCanvasInteractionMode(next);
      }
    };
    hostEl.addEventListener("dc:mode-change", onModeChange);
    return () => {
      hostEl.removeEventListener("dc:mode-change", onModeChange);
    };
  }, [hostRef, showCanvas, canvasStatus?.state]);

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

  const openMetaLinks = useCallback(() => {
    closeLightbox();
    closeMenus();
    setMetaLinksOpen(true);
  }, [closeLightbox, closeMenus]);

  const toggleArchiveAction = () => {
    if (!entry.slug) return;
    const nextArchived = !effectiveArchived;
    runAction("archive", () =>
      callRpc(canvasUpdateDesignMetaRpc, { key: effectiveDesignKey, slug: entry.slug, archived: nextArchived })
        .then(() => { setArchivedOverride(nextArchived); return invalidateCanvasMetaQueries(queryClient, resolvedHostId); })
        .then(() => { toast?.show(t(nextArchived ? "archivedToast" : "unarchivedToast"), { variant: "success" }); }),
    );
  };

  const switchReviewDraftAction = (target: "in_review" | "drafting") => {
    if (!entry.slug || !workflow) return;
    const label = t(target === "in_review" ? "statusSwitchToInReview" : "statusBackToDraft");
    runAction(`state:${target}`, () =>
      (target === "in_review"
        ? callRpc(submitReview, { workspaceId, slug: entry.slug }).then((r) => session.updateWorkflow(r.workflow, entry.slug))
        : callRpc(canvasUpdateDesignMetaRpc, { key: effectiveDesignKey, slug: entry.slug, lifecycleState: "drafting" }).then(() =>
            session.updateWorkflow({ ...workflow, state: "drafting" }, entry.slug),
          )
      ).then(() => invalidateCanvasMetaQueries(queryClient, resolvedHostId))
        .then(() => { setNotice(label); toast?.show(label, { variant: "success" }); }),
    );
  };

  const activeArtboard = useMemo(
    () => (view?.artboards ?? []).find((b) => b.id === selectedArtboard) ?? view?.artboards[0] ?? null,
    [selectedArtboard, view?.artboards],
  );
  const openEditArtboard = useCallback((board: ArtboardView) => {
    closeLightbox();
    closeMenus();
    setEditBoardDraft({ id: board.id, title: board.title, width: String(board.width || 1440) });
  }, [closeLightbox, closeMenus]);

  const openEditArtboardContent = useCallback((board: ArtboardView) => {
    closeLightbox();
    closeMenus();
    setEditContentTarget(board);
  }, [closeLightbox, closeMenus]);

  const handleLoadArtboardSource = useCallback(async (artboardId: string) => {
    if (!entry.slug) return null;
    return effectiveCallRpc(getArtboardSource, {
      workspaceId,
      slug: entry.slug,
      artboardId,
    });
  }, [effectiveCallRpc, entry.slug, workspaceId]);

  const saveArtboardLockRef = useRef(false);
  const handleSaveArtboardContent = useCallback(async (input: SaveArtboardContentPayload) => {
    if (!entry.slug) return;
    if (saveArtboardLockRef.current) return;
    if (actionBusy) throw new Error(t("actionBusyHint"));
    saveArtboardLockRef.current = true;
    setActionBusy("save-artboard-content");
    setActionError(null);
    try {
      await effectiveCallRpc(saveArtboardContent, {
        workspaceId,
        slug: entry.slug,
        ...input,
      });
      const nextView = await session.refetch();
      if (nextView) canvasHandleRef?.current?.syncDesign?.(nextView);
      void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
      const okMsg = t("editContentSavedToast");
      setNotice(okMsg);
      toast?.show(okMsg, { variant: "success" });
      setEditContentTarget(null);
    } finally {
      saveArtboardLockRef.current = false;
      setActionBusy(null);
    }
  }, [actionBusy, canvasHandleRef, effectiveCallRpc, entry.slug, queryClient, resolvedHostId, session, setActionBusy, setActionError, setNotice, t, toast, workspaceId]);

  const metaInfo = useMemo(() => {
    if (metaOverride) {
      return {
        ...metaOverride,
        poolName: sanitizeDisplayTitle(metaOverride.poolName),
        taskLabels: metaOverride.taskLabels.map((l) => sanitizeDisplayTitle(l) ?? t("metaTasksLabel")),
      };
    }
    const rawIds = entry.taskIds?.length ? entry.taskIds : entry.noteId ? [entry.noteId] : [];
    const taskIds = [...new Set(rawIds.filter(Boolean))];
    const dash = readCachedDashboard(queryClient, resolvedHostId);
    const titleById = new Map<string, string>();
    for (const b of dash?.boards ?? []) {
      for (const it of b?.items ?? []) {
        if (it?.id && it.title) titleById.set(it.id, it.title);
      }
    }
    const tax = queryClient.getQueryData<{ pools?: Array<{ id: string; name: string }> }>(
      queryKeys.taxonomy(resolvedHostId),
    );
    const poolName =
      sanitizeDisplayTitle(entry.poolName)
      ?? (entry.poolId ? sanitizeDisplayTitle(tax?.pools?.find((p) => p.id === entry.poolId)?.name) : null);
    const taskLabels = taskIds.map((id, idx) =>
      sanitizeDisplayTitle(titleById.get(id))
      ?? (idx === 0 ? sanitizeDisplayTitle(entry.noteTitle) : null)
      ?? sanitizeDisplayTitle(id)
      ?? t("metaTasksLabel"),
    );
    return { poolId: entry.poolId ?? null, poolName, taskIds, taskLabels };
  }, [entry.noteId, entry.noteTitle, entry.poolId, entry.poolName, entry.taskIds, metaOverride, queryClient, resolvedHostId, t]);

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

  const moreItems: DesktopMoreItem[] = moreOpen
    ? (() => {
        const busy = actionBusy !== null;
        const mi = (key: string, label: string, icon: DesktopMoreItem["icon"], onPress: () => void, danger = false, disabled = busy): DesktopMoreItem =>
          ({ key, label, icon, danger, disabled, onPress });
        return [
          mi("refresh", t("menuRefresh"), "RefreshCw", () => void controller.refreshAfterMutation()),
          ...(!effectiveReadOnly && workflow?.state === "drafting" ? [mi("to-in-review", t("statusSwitchToInReview"), "CheckCircle2", () => void switchReviewDraftAction("in_review"))] : []),
          ...(!effectiveReadOnly && (workflow?.state === "in_review" || workflow?.state === "approved") ? [mi("back-to-draft", t("statusBackToDraft"), "RotateCcw", () => void switchReviewDraftAction("drafting"))] : []),
          ...(workflowMenuFlags.showConfirmDesignInMenu ? [mi("confirm-design", t("actionConfirmDesign"), "CheckCircle2", () => openConfirm("approve"))] : []),
          ...(manifest && canPickFiles ? [mi("export-zip", t("deliverExportZip"), "Download", () => void exportZipAction())] : []),
          ...(onRenameDesign && !isReadOnly ? [mi("rename", t("renameDesign"), "Pencil", onRenameDesign, false, false)] : []),
          ...(!effectiveReadOnly && activeArtboard && activeArtboard.kind !== "image" ? [mi("edit-artboard-content", t("editArtboardContent"), "Pencil", () => openEditArtboardContent(activeArtboard))] : []),
          ...(!effectiveReadOnly && activeArtboard ? [mi("edit-artboard", t("renameArtboard"), "Pencil", () => openEditArtboard(activeArtboard))] : []),
          ...(!effectiveReadOnly && activeArtboard && (view?.artboards.length ?? 0) > 1 ? [mi("delete-artboard", t("deleteArtboard"), "Archive", () => setDeleteBoardTarget({ id: activeArtboard.id, title: activeArtboard.title }), true)] : []),
          ...(!baseReadOnly ? [mi("edit-links", t("metaEditLinks"), "Link", openMetaLinks)] : []),
          ...(!baseReadOnly ? [mi("toggle-archive", effectiveArchived ? t("menuUnarchive") : t("menuArchive"), effectiveArchived ? "ArchiveRestore" : "Archive", () => void toggleArchiveAction())] : []),
          ...(workflowMenuFlags.showDiscardRevision ? [mi("discard-revision", t("menuDiscardRevision"), "RotateCcw", () => openConfirm("discard"), true)] : []),
        ];
      })()
    : [];

  const totalArtboards = displayedView?.artboards.length ?? 0;
  const reports = view?.reports ?? [];

  const canvasCommandCtx = {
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
    toggleDrawer: () => { closeLightbox(); setDrawerOpen((v) => !v); },
    publish: () => { closeLightbox(); void controller.publish(); },
  };
  const canvasCommandCtxRef = useRef(canvasCommandCtx);
  canvasCommandCtxRef.current = canvasCommandCtx;

  const canvasCommands = useMemo<readonly CommandDescriptor[]>(() => {
    const c = canvasCommandCtxRef;
    const cmd = (id: string, title: string, group: CommandDescriptor["group"], icon: string, execute: () => void, when?: () => boolean): CommandDescriptor =>
      ({ id, title, group, icon, scope: "canvas", ...(when ? { when } : {}), execute });
    return [
      cmd("mode-overview", t("modeOverviewShort"), "mode", "FileText", () => c.current.openOverview()),
      cmd("mode-present", t("modePresentShort"), "mode", "Presentation", () => c.current.openPresent()),
      cmd("mode-board", t("modeBoardShort"), "mode", "LayoutGrid", () => c.current.openBoard(null)),
      cmd("mode-demo", t("desktopDemoShort"), "mode", "Play", () => c.current.openDemo(c.current.selectedArtboard), () => c.current.hasDemo),
      cmd("act-gate", t("desktopGateShort"), "action", "ShieldCheck", () => c.current.runGate(), () => c.current.hasManifest),
      cmd("act-drawer", t("desktopDrawerToggle"), "action", "PanelRight", () => c.current.toggleDrawer(), () => c.current.hasManifest),
      cmd("act-share", t("desktopShare"), "action", "Share2", () => c.current.publish(), () => c.current.hasManifest),
      cmd("act-fullscreen", fullscreen ? t("desktopExitFullscreen") : t("desktopFullscreen"), "action", fullscreen ? "Minimize2" : "Maximize2", () => c.current.onToggleFullscreen?.(), () => Boolean(c.current.onToggleFullscreen)),
    ];
  }, [fullscreen, t]);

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

  const sessionContextValue: CanvasSessionContextValue = {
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
    publish: () => { closeLightbox(); void controller.publish(); },
    publishDemoLink: () => { closeLightbox(); void controller.publish({ preferDemo: true }); },
    refresh: () => void controller.refreshAfterMutation(),
    saveVersion: desktopVersions.saveVersion,
    forkVersion: desktopVersions.forkVersion,
    switchVersion: desktopVersions.switchVersion,
    setPrimaryVersion: desktopVersions.setPrimaryVersion,
    saveAsTemplate: !isReadOnly && effectiveDesignKey && entry.slug ? async () => {
      if (savingTemplateRef.current) return;
      savingTemplateRef.current = true;
      const slugPart = entry.slug.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "design";
      const keySuffix = effectiveDesignKey.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-4);
      const safeId = `${slugPart}${keySuffix ? `-${keySuffix}` : ""}-tpl`;
      const tplName = (manifest?.title ?? entry.title ?? entry.slug).slice(0, 80);
      try {
        await callRpc(designTemplateSaveRpc, {
          designId: `${effectiveDesignKey}/${entry.slug}`,
          templateId: safeId,
          name: tplName,
          ...(manifest?.description ? { description: manifest.description.slice(0, 300) } : {}),
          category: "custom",
        });
        await queryClient.invalidateQueries({ queryKey: queryKeys.designTemplates(resolvedHostId) });
        toast?.show?.(t("saveAsTemplateSuccess", { name: tplName }), { variant: "success" });
      } catch (err) {
        toast?.show?.(t("actionFailed", { error: err instanceof Error ? err.message : String(err) }), { variant: "error" });
      } finally {
        savingTemplateRef.current = false;
      }
    } : undefined,
  };

  const uiContextValue: CanvasUiContextValue = {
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
      toggleBaselineMenu: () => { setMoreOpen(false); setBaselineMenuOpen((v) => !v); },
      moreOpen,
      toggleMore: () => { setBaselineMenuOpen(false); setMoreOpen((v) => !v); },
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
      onResetTweaks: () => { setTweakDraft({}); saveTweakValues({}); },
      roundExpanded,
      onToggleRound: (roundId, nextExpanded) => setRoundExpanded((prev) => ({ ...prev, [roundId]: nextExpanded })),
      fullscreen,
      onToggleFullscreen,
      onClose,
      notice,
      publishedUrl: published?.url ?? null,
      publishedDemoUrl: published?.demoUrl ?? null,
      dismissNotice,
      copyUrl: (url, demo) => {
        void copyLinkToClipboard(url).then((ok) => {
          toast?.show(t(ok ? (demo ? "demoLinkCopiedToast" : "publishedCopiedToast") : "linkCopyFailed"), { variant: ok ? "success" : "error" });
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
        if (mode.kind === "demo") { setMode({ kind: "present" }); setDrawerOpen(true); }
        else setDrawerOpen((v) => !v);
      },
      share: () => { closeMenus(); closeLightbox(); void controller.publish(); },
      openOverview,
      openPresent,
      openBoard,
      openDemo,
      selectCatalogArtboard,
      openReport,
      openCompare,
      openAddArtboard,
      openMetaLinks: baseReadOnly ? undefined : openMetaLinks,
      metaInfo,
      locateComment: (commentId, artboardId) => { setPendingCommentFocus(commentId); openBoard(artboardId); },
      onSummaryCopied: () => toast?.show(t("drawerSummaryCopied"), { variant: "success" }),
      handleTopEscape,
    },
  };

  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const danger = colors.statusDanger ?? accentText;
  const isDemoMode = mode.kind === "demo" && Boolean(displayedView) && !baselineVersion;
  const wBtn = (
    label: string,
    onPress: () => void,
    style: object,
    children: ReactNode,
    opts?: { key?: string | number; testID?: string; disabled?: boolean },
  ) => (
    <Pressable key={opts?.key} testID={opts?.testID} accessibilityRole="button" accessibilityLabel={label} disabled={opts?.disabled} onPress={onPress} style={style}>
      {children}
    </Pressable>
  );
  const sl = (c: ReactNode, color: string, sz: number = fontSize.meta, w: "400" | "600" = "600", extra?: object) => (
    <SingleLineText style={{ color, fontSize: sz, fontWeight: w, ...extra }}>{c}</SingleLineText>
  );
  const iconBox = { width: 26, height: 26, borderRadius: radius.sm, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: colors.surface0 };

  const resolvedModes = modesModule ?? peekDesktopModesChunk();
  const DesktopDemoComp = resolvedModes?.DesktopDemo ?? null;
  const DesktopCompareComp = resolvedModes?.DesktopCompare ?? null;
  const DesktopPresentComp = resolvedModes?.DesktopPresent ?? null;
  const renderModesFallback = (onExitFallback?: () => void) => (
    <View style={{ flex: 1, minHeight: 0, alignItems: "center", justifyContent: "center", gap: 10, padding: space.xl, backgroundColor: colors.surface0 }}>
      <Text style={{ color: modesError ? danger : muted, fontSize: fontSize.small, maxWidth: 420, textAlign: "center" }}>
        {modesError ? t("error", { error: modesError }) : t("loading")}
      </Text>
      {modesError ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          {wBtn(t("retry"), () => setModesAttempt(v => v + 1), { flexShrink: 0, minHeight: 32, justifyContent: "center", paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }, sl(t("retry"), colors.foreground, fontSize.small))}
          {onExitFallback
            ? wBtn(t("close"), onExitFallback, { flexShrink: 0, minHeight: 32, justifyContent: "center", paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }, sl(t("close"), muted, fontSize.small))
            : null}
        </View>
      ) : null}
    </View>
  );

  return (
    <CanvasSessionProvider value={sessionContextValue}>
      <CanvasUiProvider value={uiContextValue}>
        <View style={{ flex: 1, minHeight: 0, position: "relative" as never, backgroundColor: colors.surface0 }}>
          <DesktopTopbar />

          {isDemoMode && displayedView ? (
            DesktopDemoComp ? (
              <DesktopDemoComp
                theme={theme}
                view={displayedView}
                t={t}
                initialArtboardId={selectedArtboard}
                busy={actionBusy === "publish-demo"}
                handleTopEscape={handleTopEscape}
                onCopyDemoLink={() => void controller.publish({ preferDemo: true })}
                onExit={() => setMode({ kind: "present" })}
              />
            ) : renderModesFallback(() => setMode({ kind: "overview" }))
          ) : null}

          <View style={{ flex: 1, minHeight: 0, flexDirection: "row", display: isDemoMode ? "none" : "flex" }}>
            <DesktopSidebar />

            <View style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative" as never }}>
              <View ref={hostRef as never} style={{ flex: 1, minHeight: 0, display: showCanvas ? "flex" : "none" }} />

              {showCanvas && !effectiveReadOnly && activeArtboard ? (
                <View testID="artboard-actions-bar" style={{ position: "absolute" as never, top: 12, left: 14, zIndex: 45, flexDirection: "row", alignItems: "center", gap: 4, padding: 3, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                  {sl(activeArtboard.title, muted, fontSize.meta, "600", { maxWidth: 160, paddingHorizontal: 6 })}
                  {activeArtboard.kind !== "image"
                    ? wBtn(
                        t("editArtboardContent"),
                        () => openEditArtboardContent(activeArtboard),
                        { flexDirection: "row", alignItems: "center", gap: 4, minHeight: 26, paddingHorizontal: 8, borderRadius: radius.sm, borderWidth: 1, borderColor: toneColor(theme, "accent", "line"), backgroundColor: toneColor(theme, "accent", "soft") },
                        <><Icon name="FileText" size={12} color={accentText} />{sl(t("editArtboardContent"), accentText)}</>,
                        { testID: "artboard-edit-content-btn", disabled: actionBusy !== null },
                      )
                    : null}
                  {wBtn(t("renameArtboard"), () => openEditArtboard(activeArtboard), iconBox, <Icon name="Pencil" size={13} color={colors.foreground} />, { testID: "artboard-edit-trigger", disabled: actionBusy !== null })}
                  {(view?.artboards.length ?? 0) > 1
                    ? wBtn(t("deleteArtboard"), () => setDeleteBoardTarget({ id: activeArtboard.id, title: activeArtboard.title }), iconBox, <Icon name="Trash2" size={13} color={danger} />, { testID: "artboard-delete-trigger", disabled: actionBusy !== null })
                    : null}
                </View>
              ) : null}

              {showCanvas && !effectiveReadOnly && canvasInteractionMode === "move" ? (
                <View
                  pointerEvents="none"
                  style={{ position: "absolute" as never, left: 0, right: 0, bottom: 58, zIndex: 44, alignItems: "center" }}
                >
                  <View
                    testID="canvas-edit-mode-hint"
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 12,
                      paddingVertical: 5,
                      borderRadius: radius.full,
                      borderWidth: 1,
                      borderColor: toneColor(theme, "accent", "line"),
                      backgroundColor: colors.surface1,
                    }}
                  >
                    <Icon name="Pencil" size={12} color={accentText} />
                    {sl(sharedT("vNext.canvasEditModeHint"), colors.foreground, fontSize.meta, "600")}
                  </View>
                </View>
              ) : null}

              {showCanvas && canvasStatus && canvasStatus.state !== "ready" && canvasStatus.state !== "idle" ? (
                <View style={{ ...ABS_FILL, alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: colors.surface0 }}>
                  <Text style={{ color: canvasStatus.state === "error" ? danger : muted, fontSize: fontSize.small, maxWidth: 420, textAlign: "center" }}>
                    {canvasStatus.state === "error" ? t("error", { error: canvasStatus.error ?? "" }) : t("loading")}
                  </Text>
                  {canvasStatus.state === "error" && onRetryCanvas
                    ? wBtn(t("retry"), onRetryCanvas, { flexShrink: 0, minHeight: 32, justifyContent: "center", paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }, sl(t("retry"), colors.foreground, fontSize.small))
                    : null}
                </View>
              ) : null}

              {!showCanvas ? (
                <View style={{ ...ABS_FILL, backgroundColor: colors.surface0 }}>
                  {baselineVersion ? (
                    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
                      <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 120, color: accentText, fontSize: fontSize.small, fontWeight: "600" }}>{snapshotBannerText}</Text>
                      <View style={{ flexShrink: 0, flexDirection: "row", gap: space.xxs, padding: space.xxs, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                        {(["overview", "present"] as const).map((kind) => {
                          const on = kind === "present" ? mode.kind === "present" : mode.kind !== "present";
                          const lbl = t(kind === "present" ? "desktopSnapshotViewPresent" : "desktopSnapshotViewOverview");
                          return wBtn(lbl, () => setMode({ kind }), { flexShrink: 0, minHeight: 24, paddingHorizontal: space.sm, justifyContent: "center", borderRadius: radius.sm, backgroundColor: on ? colors.surface2 : "transparent" }, sl(lbl, on ? colors.foreground : muted, fontSize.meta, on ? "600" : "400"), { key: kind });
                        })}
                      </View>
                      {wBtn(t("desktopBackToWorking"), () => setBaselineVersion(null), { flexShrink: 0, minHeight: 28, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }, sl(t("desktopBackToWorking"), colors.foreground))}
                    </View>
                  ) : null}

                  {mode.kind === "compare" && view ? (
                    DesktopCompareComp ? (
                      <DesktopCompareComp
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
                        onChangeBaseline={(nextVer) => setMode({ ...mode, baselineVersion: nextVer })}
                        onChangeRightVersion={(nextRight) => setMode({ ...mode, rightVersionId: nextRight })}
                        onExit={() => setMode({ kind: mode.returnTo })}
                      />
                    ) : renderModesFallback(() => setMode({ kind: mode.returnTo }))
                  ) : displayedView && mode.kind === "present" ? (
                    DesktopPresentComp ? (
                      <DesktopPresentComp
                        theme={theme}
                        view={displayedView}
                        t={t}
                        openByArtboard={baselineVersion ? new Map() : openByArtboard}
                        readOnly={isReadOnly || baselineVersion !== null}
                        focusArtboardId={selectedArtboard}
                        focusSeq={presentFocusSeq}
                        handleTopEscape={handleTopEscape}
                        onActiveArtboardChange={setSelectedArtboard}
                        onAnnotateArtboard={(id) => openBoard(id)}
                        onAddComment={addCommentForSlide}
                        onUpdateComment={updateCommentForSlide}
                        onDeleteComment={controller.deleteCommentInPlace}
                        registerLightboxClose={registerLightboxClose}
                        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
                      />
                    ) : renderModesFallback(() => setMode({ kind: "overview" }))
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
            onSubmit={(input) =>
              desktopVersions.addArtboard(input).then((res) => {
                if (!res) return;
                setAddArtboardOpen(false);
                if (res.nextView) canvasHandleRef?.current?.syncDesign?.(res.nextView);
                openBoard(res.artboard.id);
              })
            }
          />

          <DesktopEditContentModal
            theme={theme}
            t={t}
            open={editContentTarget !== null}
            busy={actionBusy === "save-artboard-content"}
            actionBusy={actionBusy}
            artboard={editContentTarget}
            loadSource={handleLoadArtboardSource}
            onClose={() => setEditContentTarget(null)}
            onSubmit={handleSaveArtboardContent}
          />

          {(() => {
            if (editBoardDraft) {
              const busy = actionBusy === "update-artboard";
              const parsedW = Number(editBoardDraft.width);
              const canSubmit = Boolean(editBoardDraft.title.trim()) && (!editBoardDraft.width.trim() || (Number.isFinite(parsedW) && parsedW >= 280 && parsedW <= 2560));
              const saveEdit = () => {
                if (!canSubmit || busy) return;
                void desktopVersions.updateArtboard(editBoardDraft.id, {
                  title: editBoardDraft.title.trim(),
                  ...(editBoardDraft.width.trim() && Number.isFinite(parsedW) ? { width: Math.round(parsedW) } : {}),
                }).then((r) => { if (r) setEditBoardDraft(null); });
              };
              const inp = { paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, color: colors.foreground };
              return (
                <DesktopModalFrame
                  theme={theme}
                  t={t}
                  frameTestID="desktop-edit-artboard-modal"
                  backdropTestID="edit-artboard-backdrop"
                  submitTestID="edit-artboard-submit"
                  width={400}
                  zIndex={135}
                  icon="Pencil"
                  title={t("renameArtboard")}
                  error={null}
                  busy={busy}
                  submitDisabled={!canSubmit}
                  submitLabel={t("save")}
                  footerLeft={totalArtboards > 1
                    ? wBtn(
                        t("deleteArtboard"),
                        () => { const d = editBoardDraft; setEditBoardDraft(null); setDeleteBoardTarget({ id: d.id, title: d.title }); },
                        { minHeight: 34, paddingHorizontal: space.md, justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 },
                        sl(t("deleteArtboard"), danger, fontSize.small),
                        { testID: "edit-artboard-delete-link", disabled: busy },
                      )
                    : undefined}
                  onClose={() => setEditBoardDraft(null)}
                  onSubmit={saveEdit}
                >
                  <TextInput testID="edit-artboard-title-input" accessibilityLabel={t("renameArtboard")} value={editBoardDraft.title} editable={!busy} autoFocus
                    onChangeText={(title) => setEditBoardDraft((p) => (p ? { ...p, title } : p))} onSubmitEditing={saveEdit}
                    style={{ ...inp, minHeight: 36, fontSize: fontSize.body }} />
                  <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("artboardWidthLabel")}</Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                    {BOARD_WIDTH_PRESETS.map((w) => {
                      const on = editBoardDraft.width === String(w);
                      return wBtn(
                        `${w}px`,
                        () => setEditBoardDraft((p) => (p ? { ...p, width: String(w) } : p)),
                        { minHeight: 28, paddingHorizontal: space.sm, justifyContent: "center", borderRadius: radius.full, borderWidth: 1, borderColor: on ? toneColor(theme, "accent", "line") : colors.border, backgroundColor: on ? toneColor(theme, "accent", "soft") : colors.surface0 },
                        sl(`${w}px`, on ? accentText : colors.foreground),
                        { key: w, testID: `edit-artboard-width-${w}`, disabled: busy },
                      );
                    })}
                    <TextInput testID="edit-artboard-width-input" accessibilityLabel={t("artboardWidthLabel")} value={editBoardDraft.width} editable={!busy} keyboardType="numeric"
                      onChangeText={(width) => setEditBoardDraft((p) => (p ? { ...p, width: width.replace(/[^0-9]/g, "") } : p))} onSubmitEditing={saveEdit}
                      style={{ ...inp, minWidth: 72, minHeight: 28, fontSize: fontSize.meta }} />
                  </View>
                </DesktopModalFrame>
              );
            }
            if (deleteBoardTarget) {
              const busy = actionBusy === "delete-artboard";
              return (
                <DesktopModalFrame
                  theme={theme}
                  t={t}
                  frameTestID="desktop-delete-artboard-modal"
                  backdropTestID="delete-artboard-backdrop"
                  submitTestID="delete-artboard-confirm-btn"
                  width={380}
                  zIndex={136}
                  icon="Trash2"
                  title={t("deleteArtboard")}
                  error={null}
                  busy={busy}
                  submitDisabled={false}
                  submitLabel={t("confirmDelete")}
                  submitTone="danger"
                  onClose={() => setDeleteBoardTarget(null)}
                  onSubmit={() => {
                    const targetId = deleteBoardTarget.id;
                    void desktopVersions.deleteArtboard(targetId).then((r) => {
                      if (!r) return;
                      setDeleteBoardTarget(null);
                      if (selectedArtboard === targetId) setSelectedArtboard(r.nextView?.artboards[0]?.id ?? null);
                    });
                  }}
                >
                  <Text style={{ color: muted, fontSize: fontSize.small, lineHeight: 19 }}>{t("deleteArtboardConfirm", { title: deleteBoardTarget.title })}</Text>
                </DesktopModalFrame>
              );
            }
            return null;
          })()}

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
            onBusyChange={setMetaLinksBusy}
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
