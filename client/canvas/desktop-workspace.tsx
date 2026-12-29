import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { View } from "react-native";
import type { Anchor, Comment, CommentStatus, DesignWorkflowFile } from "../../shared/canvas/design";
import { commentsPrompt } from "../../shared/canvas/prompts";
import {
  addComment, deleteComment, exportDesign,
  markCommentsSent, runDesignGate, saveTweaks, updateComment,
  type DesignView, type RunDesignGateOutput,
} from "../../shared/canvas/rpc";
import { checkValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import {
  blockingOpenDecisions, groupArtboardsByStage, groupRevisionRounds, isRevisionSnapshotId,
  isStarterPlaceholderDesign, needsDevSyncOf, openDecisionsOf,
} from "../../shared/canvas/view";
import type { DesignLibraryEntryView } from "../../shared/report";
import { openExternalLink } from "../open-url";
import type { DesktopCommentFilter, DesktopDrawerTab } from "./desktop-drawer";
import type { CommandPaletteItem } from "./desktop-command-palette";
import {
  DesktopWorkspacePanes,
  buildDesktopCommandItems,
  resolveDesktopChromeMeta,
  useWorkspaceKeyboardLayers,
  type DesktopConfirmKind,
  type DesktopWorkspaceMode,
} from "./desktop-workspace-panes";
import { downloadZipBase64 } from "./files";
import { describeError, type CallRpc } from "./types";
import {
  approveAndHandoffDesign, copyLinkToClipboard, discardRevisionRpc,
  formatWorkflowStatusLabel, publishDesignRpc, reopenDesignDecision, resolveDecisionRpc,
  sendStarterDraftRequest, startDesignImplementation, startRevisionRpc, syncDesignToDev,
  undoDesignReconcile, type WorkflowTranslate,
} from "./use-design-workflow";
import {
  invalidateDesignLibraryForHost,
  invalidateDesignReportsForHost,
  resolveCanvasHostId,
  useDesignSession,
} from "./use-design-session";

type TranslateMessages = (key: string, values?: Record<string, string>) => string;
const EMPTY_COMMAND_ITEMS: CommandPaletteItem[] = [];

export interface DesktopWorkspaceProps {
  theme: PluginTheme;
  hostId?: string;
  workspaceId: string;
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
}

/** Desktop three-column design workbench: catalogue, dual-mode stage and on-demand drawer over the live canvas. */
export function DesktopWorkspace({
  theme, hostId, workspaceId, entry, callRpc, translate, hostRef, readOnly, agentId, sendDisabledReason,
  openAgent, onClose, initialReportId, initialArtboardId, onStartImplementation, onRenameDesign,
  fullscreen = false, onToggleFullscreen, sendToAgent, canvasStatus, onRetryCanvas,
  onCanvasActiveChange, canvasHandleRef,
}: DesktopWorkspaceProps) {
  const resolvedHostId = resolveCanvasHostId(hostId);
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const toast = useToast();
  const t = useCallback<WorkflowTranslate>(
    (key, values) => translate(key, values ? Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])) : undefined),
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
  const [confirm, setConfirm] = useState<DesktopConfirmKind | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [commentFilter, setCommentFilter] = useState<DesktopCommentFilter>("pending");
  const [roundExpanded, setRoundExpanded] = useState<Record<string, boolean>>({});
  const [tweakDraft, setTweakDraft] = useState<TweakValues>({});
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null);
  const [publishedDemoUrl, setPublishedDemoUrl] = useState<string | null>(null);
  const [gateResult, setGateResult] = useState<RunDesignGateOutput | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const lightboxCloseRef = useRef<(() => void) | null>(null);
  const stageEscapeRef = useRef<(() => boolean) | null>(null);
  const landed = useRef<string | null>(null);
  const [pendingCommentFocus, setPendingCommentFocus] = useState<string | null>(null);
  const focusedSelectionRef = useRef<string | null>(null);

  useEffect(() => { setCommandPaletteOpen(false); setGateResult(null); }, [workspaceId, entry.slug]);

  const closeMenus = useCallback(() => { setBaselineMenuOpen(false); setMoreOpen(false); }, []);
  const cancelConfirm = useCallback(() => { setConfirm(null); setActionError(null); }, []);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  useWorkspaceKeyboardLayers({
    baselineMenuOpen, moreOpen, commandPaletteOpen, confirm, drawerOpen, mode,
    lightboxCloseRef, stageEscapeRef, onCloseMenus: closeMenus,
    onSetCommandPaletteOpen: setCommandPaletteOpen, onCancelConfirm: cancelConfirm,
    onSetMode: setMode, onCloseDrawer: closeDrawer,
  });

  const isReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");
  const session = useDesignSession({
    hostId: resolvedHostId, workspaceId, slug: entry.slug, callRpc,
    enabled: Boolean(entry.slug), version: baselineVersion, poll: !isReadOnly && !baselineVersion && mode.kind !== "report",
  });

  const view = session.view;
  const displayedView = session.displayedView;
  const workflow = view?.workflow ?? null;
  const manifest = view?.manifest ?? null;
  const starter = isStarterPlaceholderDesign(view);
  const { groups, other } = useMemo(() => workflow ? groupArtboardsByStage(view?.stages ?? [], view?.artboards ?? []) : { groups: [], other: [] }, [view?.stages, view?.artboards, workflow]);
  const openDecisionList = workflow ? openDecisionsOf(workflow) : [];
  const blockingDecisions = workflow ? blockingOpenDecisions(workflow) : [];
  const needsSync = workflow ? needsDevSyncOf(workflow, view?.devAgents ?? []) : false;
  const activeBaseline = workflow?.activeBaseline ?? null;
  const activeBaselineRecord = activeBaseline ? workflow?.baselines.find(b => b.version === activeBaseline) ?? null : null;
  const workingVersion = workflow?.workingVersion ?? "v1.0";

  const openByArtboard = useMemo(() => {
    const counts = new Map<string, number>();
    for (const comment of view?.comments ?? []) {
      if (comment.status === "resolved") continue;
      counts.set(comment.anchor.artboardId, (counts.get(comment.anchor.artboardId) ?? 0) + 1);
    }
    return counts;
  }, [view?.comments]);
  const openComments = useMemo(() => (view?.comments ?? []).filter(c => c.status !== "resolved"), [view?.comments]);
  const resolvedComments = useMemo(
    () => (view?.comments ?? []).filter(c => c.status === "resolved").sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt) || (b.number ?? 0) - (a.number ?? 0)),
    [view?.comments],
  );
  const revisionRounds = useMemo(() => groupRevisionRounds(view?.comments ?? [], view?.revisions ?? []), [view?.comments, view?.revisions]);
  const snapshotRounds = useMemo(() => revisionRounds.filter(round => round.snapshot !== null), [revisionRounds]);
  const activeRevisionRound = useMemo(
    () => (baselineVersion && isRevisionSnapshotId(baselineVersion) ? revisionRounds.find(round => round.snapshot?.id === baselineVersion) ?? null : null),
    [baselineVersion, revisionRounds],
  );
  const pendingComments = useMemo(() => (view?.comments ?? []).filter(c => c.status === "pending").sort((a, b) => (a.number ?? 0) - (b.number ?? 0)), [view?.comments]);
  const shownComments = useMemo(() => {
    const all = view?.comments ?? [];
    if (commentFilter === "resolved") return resolvedComments;
    const list = commentFilter === "pending" ? openComments
      : commentFilter === "current" && selectedArtboard ? all.filter(c => c.anchor.artboardId === selectedArtboard) : all;
    return [...list].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  }, [commentFilter, openComments, resolvedComments, selectedArtboard, view?.comments]);

  const tweaks = useMemo<Tweak[]>(() => manifest?.tweaks ?? [], [manifest?.tweaks]);
  const drawerTabs = useMemo<DesktopDrawerTab[]>(
    () => (tweaks.length > 0 ? ["comments", "decisions", "gate", "baselines", "tweaks"] : ["comments", "decisions", "gate", "baselines"]),
    [tweaks.length],
  );
  useEffect(() => { if (drawerTab === "tweaks" && tweaks.length === 0) setDrawerTab("comments"); }, [drawerTab, tweaks.length]);
  const changedTweaks = useMemo(() => Object.keys(prune(tweaks, tweakDraft)).length, [tweaks, tweakDraft]);
  useEffect(() => { setTweakDraft(view?.tweakValues ?? {}); }, [view?.version, view?.tweakValues]);

  // First load lands on the requested artboard or report, else on overview when review/revision/decisions need attention.
  useEffect(() => {
    if (!view?.manifest || !entry.slug) return;
    const landing = `${entry.slug}:${initialReportId ?? ""}:${initialArtboardId ?? ""}`;
    if (landed.current === landing) return;
    landed.current = landing;
    if (initialArtboardId && view.artboards.some(a => a.id === initialArtboardId)) {
      setSelectedArtboard(initialArtboardId); setBoardFocusSeq(seq => seq + 1); setMode({ kind: "board" }); return;
    }
    if (initialReportId && view.reports.some(r => r.id === initialReportId)) { setMode({ kind: "report", id: initialReportId }); return; }
    const w = view.workflow;
    const attention = w.state === "in_review" || w.state === "revising" || w.decisions.some(d => d.status === "open") || needsDevSyncOf(w, view.devAgents ?? []);
    setMode(attention ? { kind: "overview" } : { kind: "board" });
  }, [view, entry.slug, initialReportId, initialArtboardId]);

  useEffect(() => {
    if (mode.kind !== "board" || baselineVersion) { focusedSelectionRef.current = null; return; }
    const handle = canvasHandleRef?.current;
    if (!handle) { focusedSelectionRef.current = null; return; }
    if (pendingCommentFocus) { handle.revealComment?.(pendingCommentFocus); setPendingCommentFocus(null); return; }
    if (!selectedArtboard) { focusedSelectionRef.current = null; return; }
    const focusKey = `${workspaceId}:${entry.slug}:${selectedArtboard}:${boardFocusSeq}`;
    if (focusedSelectionRef.current === focusKey) return;
    focusedSelectionRef.current = focusKey;
    handle.focusBoard?.(selectedArtboard);
  }, [mode.kind, baselineVersion, selectedArtboard, boardFocusSeq, pendingCommentFocus, canvasHandleRef, canvasStatus?.state, workspaceId, entry.slug]);

  useEffect(() => {
    if (!view) return;
    if (mode.kind === "report" && !view.reports.some(r => r.id === mode.id)) setMode({ kind: "overview" });
    if (selectedArtboard && !view.artboards.some(a => a.id === selectedArtboard)) setSelectedArtboard(null);
  }, [view, mode, selectedArtboard]);

  const refreshCaches = useCallback(
    (opts?: { includeReports?: boolean }) =>
      session.invalidate({ includeLibrary: true, includeReports: opts?.includeReports === true }),
    [session.invalidate],
  );
  const updateCachedWorkflow = useCallback((slug: string, workflowNext: DesignWorkflowFile) => { session.updateWorkflow(workflowNext, slug); }, [session.updateWorkflow]);

  const runAction = useCallback(async (key: string, work: () => Promise<void>, opts?: { skipRefresh?: boolean }) => {
    if (actionBusy) return;
    setActionBusy(key); setActionError(null); setNotice(null); setPublishedUrl(null);
    try {
      await work();
      if (!opts?.skipRefresh) await refreshCaches();
    }
    catch (failure) { setActionError(t("actionFailed", { error: describeError(failure) })); }
    finally { setActionBusy(null); }
  }, [actionBusy, refreshCaches, t]);

  const resolveDecisionAction = useCallback(async (decisionId: string, chosenOptionId: string | null) => {
    if (!entry.slug) return;
    await runAction(`decision:${decisionId}`, async () => {
      updateCachedWorkflow(entry.slug, await resolveDecisionRpc(callRpc, { workspaceId, slug: entry.slug, decisionId, chosenOptionId }));
    });
  }, [callRpc, entry.slug, updateCachedWorkflow, workspaceId, runAction]);

  const reopenDecisionAction = useCallback(async (decisionId: string) => {
    if (!entry.slug) return;
    await runAction(`reopen:${decisionId}`, async () => {
      await reopenDesignDecision(callRpc, workspaceId, entry.slug, decisionId);
    });
  }, [callRpc, entry.slug, workspaceId, runAction]);

  const undoReconcileAction = useCallback(async () => {
    if (!entry.slug) return;
    await runAction("undo-reconcile", async () => {
      const res = await undoDesignReconcile(callRpc, workspaceId, entry.slug);
      toast?.show(t("overviewUndoSuccess", { state: res.restoredState }), { variant: "success" });
    });
  }, [callRpc, entry.slug, workspaceId, runAction, toast, t]);

  const approveAction = useCallback(async (acceptRecommended: boolean) => {
    if (!entry.slug) return;
    await runAction("approve", async () => {
      const outcome = await approveAndHandoffDesign({
        callRpc, paseo, workspaceId, slug: entry.slug, title: manifest?.title ?? entry.slug,
        acceptRecommended, agentId, onStartImplementation,
        onApproved(result) {
          updateCachedWorkflow(entry.slug, result.workflow);
          setConfirm(null);
          setNotice(t("approvedToast", { version: result.baseline.version }));
        },
      });
      if (outcome.handoffVia) {
        setNotice(t("implementationChatStartedToast"));
        if (outcome.handoffVia === "chat") { if (onClose) onClose(); else if (openAgent && agentId) openAgent(agentId); }
      }
    });
  }, [agentId, callRpc, entry.slug, manifest?.title, onClose, onStartImplementation, openAgent, paseo, updateCachedWorkflow, workspaceId, runAction, t]);

  const syncToDevAction = useCallback(async () => {
    if (!entry.slug || !activeBaseline) return;
    await runAction("sync", async () => {
      const result = await syncDesignToDev({ callRpc, workspaceId, slug: entry.slug, baselineVersion: activeBaseline, agentId });
      session.setLiveData(prev => prev && prev.slug === entry.slug
        ? { ...prev, workflow: result.workflow, devAgents: prev.devAgents.map(a => a.agentId === result.syncedAgentId ? { ...a, syncedVersion: activeBaseline } : a) }
        : prev, entry.slug);
      setConfirm(null); setNotice(t("syncedToast"));
      if (onClose) onClose();
    });
  }, [activeBaseline, agentId, callRpc, entry.slug, onClose, runAction, session.setLiveData, t, workspaceId]);

  const startRevisionAction = useCallback(async () => {
    if (!entry.slug) return;
    await runAction("start-revision", async () => {
      const workflowNext = await startRevisionRpc(callRpc, { workspaceId, slug: entry.slug });
      updateCachedWorkflow(entry.slug, workflowNext);
      setNotice(t("revisionStartedToast", { version: workflowNext.workingVersion }));
    });
  }, [callRpc, entry.slug, runAction, t, updateCachedWorkflow, workspaceId]);

  const discardRevisionAction = useCallback(async () => {
    if (!entry.slug) return;
    await runAction("discard", async () => {
      updateCachedWorkflow(entry.slug, await discardRevisionRpc(callRpc, { workspaceId, slug: entry.slug }));
      setConfirm(null); setNotice(t("discardedToast"));
    });
  }, [callRpc, entry.slug, runAction, t, updateCachedWorkflow, workspaceId]);

  const openShareUrl = useCallback(async (url: string) => {
    try { await openExternalLink(url); } catch { await copyLinkToClipboard(url); }
  }, []);

  const publishAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    await runAction("publish", async () => {
      const result = await publishDesignRpc(callRpc, { workspaceId, slug: entry.slug, title: manifest.title });
      void invalidateDesignReportsForHost(queryClient, resolvedHostId);
      const copied = await copyLinkToClipboard(result.url);
      setPublishedUrl(result.url); setPublishedDemoUrl(result.demoUrl ?? null);
      setNotice(copied ? t("publishedCopied", { url: result.url }) : t("published", { url: result.url }));
      toast?.show(copied ? t("publishedCopiedToast") : t("published", { url: result.url }), { variant: "success" });
    });
  }, [callRpc, entry.slug, manifest, queryClient, resolvedHostId, runAction, t, toast, workspaceId]);

  const publishDemoLinkAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    await runAction("publish-demo", async () => {
      const result = await publishDesignRpc(callRpc, { workspaceId, slug: entry.slug, title: manifest.title });
      void invalidateDesignReportsForHost(queryClient, resolvedHostId);
      const demoLink = result.demoUrl ?? result.url;
      const copied = await copyLinkToClipboard(demoLink);
      setPublishedUrl(result.url); setPublishedDemoUrl(demoLink);
      setNotice(copied ? t("demoLinkCopied", { url: demoLink }) : t("published", { url: demoLink }));
      toast?.show(copied ? t("demoLinkCopiedToast") : t("published", { url: demoLink }), { variant: "success" });
    });
  }, [callRpc, entry.slug, manifest, queryClient, resolvedHostId, runAction, t, toast, workspaceId]);

  const runGateAction = useCallback(async (attachReport = false) => {
    if (!entry.slug || !manifest) return;
    setDrawerTab("gate"); setDrawerOpen(true);
    await runAction(attachReport ? "gate-attach" : "gate", async () => {
      const result = await callRpc(runDesignGate, { workspaceId, slug: entry.slug, includeExternalUiGate: true, attachReport }) as RunDesignGateOutput;
      setGateResult(result);
      if (attachReport && result.reportId) {
        toast?.show(t("gateReportAttached"), { variant: "success" });
      }
    });
  }, [callRpc, entry.slug, manifest, runAction, t, toast, workspaceId]);

  const startImplementationAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    if (!onStartImplementation) { setActionError(t("startImplementationUnavailable")); return; }
    await runAction("start", async () => {
      const via = await startDesignImplementation({ callRpc, workspaceId, slug: entry.slug, title: manifest.title, onStartImplementation });
      setNotice(t(via === "chat" ? "implementationChatStartedToast" : "implementationStartedToast"));
      if (via === "chat") { if (onClose) onClose(); else if (openAgent && agentId) openAgent(agentId); }
    });
  }, [agentId, callRpc, entry.slug, manifest, onClose, onStartImplementation, openAgent, runAction, t, workspaceId]);

  const syncCommentCache = useCallback((transform: (list: DesignView["comments"]) => DesignView["comments"]) => {
    const nextComments = session.updateComments(transform);
    if (nextComments) canvasHandleRef?.current?.syncComments?.(nextComments);
    void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
  }, [canvasHandleRef, queryClient, resolvedHostId, session.updateComments]);

  const addCommentInPlace = useCallback(async (_artboardId: string, body: string, anchor: Anchor): Promise<Comment> => {
    const result = await callRpc(addComment, { workspaceId, slug: entry.slug, body, anchor }) as { comment: Comment };
    syncCommentCache(list => [...list, result.comment]);
    return result.comment;
  }, [callRpc, entry.slug, syncCommentCache, workspaceId]);

  const updateCommentInPlace = useCallback(async (id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment> => {
    const result = await callRpc(updateComment, { workspaceId, slug: entry.slug, id, ...patch }) as { comment: Comment };
    syncCommentCache(list => list.map(c => (c.id === result.comment.id ? result.comment : c)));
    return result.comment;
  }, [callRpc, entry.slug, syncCommentCache, workspaceId]);

  const deleteCommentInPlace = useCallback(async (id: string): Promise<void> => {
    await callRpc(deleteComment, { workspaceId, slug: entry.slug, id });
    syncCommentCache(list => list.filter(c => c.id !== id));
  }, [callRpc, entry.slug, syncCommentCache, workspaceId]);

  const mutateComment = useCallback(async (id: string, action: "resolve" | "reopen" | "delete") => {
    if (!entry.slug) return;
    await runAction(`comment:${id}`, async () => {
      if (action === "delete") {
        await callRpc(deleteComment, { workspaceId, slug: entry.slug, id });
        syncCommentCache(list => list.filter(c => c.id !== id));
      } else {
        const result = await callRpc(updateComment, { workspaceId, slug: entry.slug, id, status: action === "resolve" ? "resolved" : "pending" });
        syncCommentCache(list => list.map(c => (c.id === result.comment.id ? result.comment : c)));
      }
    }, { skipRefresh: true });
  }, [callRpc, entry.slug, runAction, syncCommentCache, workspaceId]);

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
          session.setLiveData(prev => prev ? { ...prev, tweakValues: result.values } : prev, entry.slug);
        } catch (failure) { setActionError(t("actionFailed", { error: describeError(failure) })); break; }
      }
    } finally { tweakInFlight.current = false; }
  }, [callRpc, entry.slug, session.setLiveData, t, workspaceId]);

  const saveTweakValues = useCallback((values: TweakValues) => {
    if (!entry.slug) return;
    pendingTweaks.current = values;
    void flushTweaks();
  }, [entry.slug, flushTweaks]);

  const commitTweak = useCallback((tweak: Tweak, raw: TweakValue) => {
    const checked = checkValue(tweak, raw);
    if (checked === null) return;
    const next = prune(tweaks, { ...tweakDraft, [tweak.id]: checked });
    setTweakDraft(next); saveTweakValues(next);
  }, [saveTweakValues, tweakDraft, tweaks]);

  const sendPendingComments = useCallback(async () => {
    if (!entry.slug || !view?.manifest || !sendToAgent || pendingComments.length === 0) return;
    await runAction("send-comments", async () => {
      const sentIds = pendingComments.map(c => c.id);
      await sendToAgent(commentsPrompt(entry.slug, view.manifest!, pendingComments, view.directory));
      await callRpc(markCommentsSent, { workspaceId, slug: entry.slug, ids: sentIds });
      const sentSet = new Set(sentIds);
      syncCommentCache(list => list.map(c => (sentSet.has(c.id) ? { ...c, status: "sent" as const } : c)));
      setNotice(t("sent", { count: sentIds.length }));
    }, { skipRefresh: true });
  }, [callRpc, entry.slug, pendingComments, runAction, sendToAgent, syncCommentCache, t, view, workspaceId]);

  const askAgentDraft = useCallback(async () => {
    if (!entry.slug || !manifest || actionBusy) return;
    if (!entry.agentId) { setNotice(null); setActionError(t("starterNoAgent")); return; }
    setActionBusy("draft"); setActionError(null); setNotice(null); setPublishedUrl(null);
    try {
      await sendStarterDraftRequest({ paseo, agentId: entry.agentId, title: manifest.title, slug: entry.slug });
      setNotice(t("starterDraftSent"));
    } catch (failure) { setActionError(t("starterDraftFailed", { error: describeError(failure) })); }
    finally { setActionBusy(null); }
  }, [actionBusy, entry.agentId, entry.slug, manifest, paseo, t]);

  const openDevPage = () => {
    const first = view?.devAgents[0];
    if (first && openAgent) openAgent(first.agentId);
    else setActionError(t("openDevPageFailed"));
  };

  const showCanvas = mode.kind === "board" && !baselineVersion;
  const selectedReport = mode.kind === "report" ? view?.reports.find(r => r.id === mode.id) ?? null : null;

  useEffect(() => { onCanvasActiveChange?.(showCanvas); return () => { onCanvasActiveChange?.(false); }; }, [showCanvas, onCanvasActiveChange]);
  useEffect(() => { if (showCanvas && view && canvasStatus?.state === "ready") canvasHandleRef?.current?.syncDesign?.(view); }, [showCanvas, view, canvasStatus?.state, canvasHandleRef]);

  const openBoard = (artboardId: string | null = null) => { setBaselineVersion(null); setSelectedArtboard(artboardId); if (artboardId) setBoardFocusSeq(seq => seq + 1); setMode({ kind: "board" }); };
  const openPresent = (artboardId: string | null = null) => { setBaselineVersion(null); setSelectedArtboard(artboardId ?? selectedArtboard ?? displayedView?.artboards[0]?.id ?? null); if (artboardId) setPresentFocusSeq(seq => seq + 1); setMode({ kind: "present" }); };
  const openDemo = (artboardId: string | null = null) => { setBaselineVersion(null); setDrawerOpen(false); if (artboardId) setSelectedArtboard(artboardId); setMode({ kind: "demo" }); };
  const openCompare = (version: string) => {
    const returnTo: "overview" | "present" | "board" = mode.kind === "compare" ? mode.returnTo : mode.kind === "present" || mode.kind === "board" ? mode.kind : "overview";
    setBaselineVersion(null); setBaselineMenuOpen(false); setMoreOpen(false);
    setMode({ kind: "compare", baselineVersion: version, returnTo });
  };
  const selectCatalogArtboard = (artboardId: string) => {
    if (mode.kind === "present" && !baselineVersion) { setSelectedArtboard(artboardId); setPresentFocusSeq(seq => seq + 1); return; }
    openBoard(artboardId);
  };
  const openOverview = () => { setBaselineVersion(null); setMode({ kind: "overview" }); };
  const openReport = (reportId: string) => { setBaselineVersion(null); setMode({ kind: "report", id: reportId }); };

  const exportZipAction = async () => {
    if (!manifest || actionBusy) return;
    setActionError(null); setActionBusy("export");
    try {
      const result = await callRpc(exportDesign, { workspaceId, slug: entry.slug }) as { fileName: string; base64: string };
      if (downloadZipBase64(result.fileName, result.base64)) toast?.show(t("designExported", { file: result.fileName }), { variant: "success" });
    } catch (error) { setActionError(t("actionFailed", { error: describeError(error) })); }
    finally { setActionBusy(null); }
  };

  const statusLabel = formatWorkflowStatusLabel(workflow, isReadOnly, t);
  const totalArtboards = displayedView?.artboards.length ?? 0;
  const reports = view?.reports ?? [];
  const { primary, baselineLabel, confirmTitle, statusTone, moreItems } = resolveDesktopChromeMeta({
    t, isReadOnly, manifest, workflow, starter, view, needsSync, baselineVersion,
    activeRevisionRound, confirm, activeBaseline, workingVersion, actionBusy, onRenameDesign,
    onPublish: () => void publishAction(), onAskAgentDraft: () => void askAgentDraft(),
    onOpenConfirm: kind => { setActionError(null); setConfirm(kind); },
    onStartImplementation: () => void startImplementationAction(), onOpenDevPage: openDevPage,
    onRefresh: () => { void refreshCaches(); },
    onExportZip: () => void exportZipAction(), onStartRevision: () => void startRevisionAction(),
  });

  const availableBaselines = useMemo(() => [...(workflow?.baselines ?? [])].reverse().map(b => b.version), [workflow?.baselines]);
  const registerLightboxClose = useCallback((closer: (() => void) | null) => { lightboxCloseRef.current = closer; }, []);
  const registerStageEscape = useCallback((handler: (() => boolean) | null) => { stageEscapeRef.current = handler; }, []);

  const commandItems = useMemo(
    () => (
      commandPaletteOpen
        ? buildDesktopCommandItems({
            t, view, displayedView, workflow, manifest, totalArtboards, selectedArtboard,
            availableBaselines, openByArtboard, reports, primary, fullscreen, onToggleFullscreen,
            openOverview, openPresent, openBoard, openDemo, openCompare, selectCatalogArtboard, openReport,
            openDecisionsDrawer: () => { setDrawerTab("decisions"); setDrawerOpen(true); },
            locateCommentInDrawer: (commentId, artboardId) => { setPendingCommentFocus(commentId); openBoard(artboardId); setDrawerTab("comments"); setDrawerOpen(true); },
            runGate: () => void runGateAction(false), toggleDrawer: () => setDrawerOpen(v => !v), publish: () => void publishAction(),
          })
        : EMPTY_COMMAND_ITEMS
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [commandPaletteOpen, availableBaselines, displayedView, fullscreen, manifest, onToggleFullscreen, openByArtboard, primary.disabled, primary.key, primary.label, reports, selectedArtboard, t, totalArtboards, view?.artboards, view?.comments, view?.stages, workflow],
  );

  return (
    <DesktopWorkspacePanes
      theme={theme} t={t} resolvedHostId={resolvedHostId} workspaceId={workspaceId} slug={entry.slug}
      title={manifest?.title ?? entry.title ?? t("panelTitle")} statusLabel={statusLabel} statusTone={statusTone}
      hasManifest={Boolean(manifest)} baselineLabel={baselineLabel} baselineMenuOpen={baselineMenuOpen}
      moreOpen={moreOpen} moreItems={moreItems} primary={primary} notice={notice} publishedUrl={publishedUrl}
      publishedDemoUrl={publishedDemoUrl} fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} onClose={onClose}
      callRpc={callRpc} hostRef={hostRef} mode={mode} showCanvas={showCanvas} isReadOnly={isReadOnly}
      sendDisabledReason={sendDisabledReason} view={view} displayedView={displayedView} workflow={workflow}
      sessionState={{ isVersionError: session.isVersionError, versionError: session.versionError, isError: session.isError, error: session.error, isPending: session.isPending, isVersionPending: session.isVersionPending }}
      canvasStatus={canvasStatus} onRetryCanvas={onRetryCanvas} leftOpen={leftOpen} drawerOpen={drawerOpen}
      drawerTabs={drawerTabs} drawerTab={drawerTab} baselineVersion={baselineVersion} activeBaseline={activeBaseline}
      activeBaselineRecord={activeBaselineRecord} availableBaselines={availableBaselines} activeRevisionRound={activeRevisionRound}
      selectedArtboard={selectedArtboard} presentFocusSeq={presentFocusSeq} selectedReport={selectedReport}
      totalArtboards={totalArtboards} groups={groups} other={other} reports={reports}
      openDecisionCount={openDecisionList.length} blockingDecisions={blockingDecisions} openByArtboard={openByArtboard}
      commentFilter={commentFilter} openComments={openComments} resolvedComments={resolvedComments}
      shownComments={shownComments} pendingComments={pendingComments} tweaks={tweaks} tweakDraft={tweakDraft}
      changedTweaks={changedTweaks} revisionRounds={revisionRounds} snapshotRounds={snapshotRounds}
      roundExpanded={roundExpanded} confirm={confirm} confirmTitle={confirmTitle} actionBusy={actionBusy}
      actionError={actionError} canSendPending={!isReadOnly && Boolean(sendToAgent) && !sendDisabledReason}
      gateResult={gateResult} commandPaletteOpen={commandPaletteOpen} commandItems={commandItems}
      onCloseMenus={closeMenus}
      onToggleBaselineMenu={() => { setMoreOpen(false); setBaselineMenuOpen(v => !v); }}
      onToggleMore={() => { setBaselineMenuOpen(false); setMoreOpen(v => !v); }}
      onToggleGate={() => {
        closeMenus();
        if (mode.kind === "demo") setMode({ kind: "present" });
        if (drawerOpen && drawerTab === "gate" && mode.kind !== "demo") setDrawerOpen(false);
        else { setDrawerTab("gate"); setDrawerOpen(true); if (!gateResult) void runGateAction(false); }
      }}
      onToggleDrawer={() => {
        closeMenus();
        if (mode.kind === "demo") { setMode({ kind: "present" }); setDrawerOpen(true); }
        else setDrawerOpen(v => !v);
      }}
      onShare={() => { closeMenus(); void publishAction(); }}
      onCopyUrl={(url, demo) => { void copyLinkToClipboard(url).then(ok => { if (ok) toast?.show(demo ? t("demoLinkCopiedToast") : t("publishedCopiedToast"), { variant: "success" }); }); }}
      onOpenShareUrl={url => void openShareUrl(url)}
      onDismissNotice={() => { setNotice(null); setPublishedUrl(null); setPublishedDemoUrl(null); setActionError(null); }}
      onToggleLeft={() => setLeftOpen(v => !v)} onSetMode={setMode} onSetBaselineVersion={setBaselineVersion}
      onSetSelectedArtboard={setSelectedArtboard} onOpenOverview={openOverview} onOpenPresent={openPresent}
      onOpenBoard={openBoard} onOpenDemo={openDemo} onSelectCatalogArtboard={selectCatalogArtboard}
      onOpenReport={openReport} onOpenCompare={openCompare} onPublishDemoLink={() => void publishDemoLinkAction()}
      onAddComment={addCommentInPlace} onUpdateComment={updateCommentInPlace} onDeleteComment={deleteCommentInPlace}
      onResolveDecision={resolveDecisionAction} onReopenDecision={reopenDecisionAction} onUndoReconcile={undoReconcileAction}
      registerLightboxClose={registerLightboxClose} registerStageEscape={registerStageEscape}
      onOpenCommandPalette={() => setCommandPaletteOpen(true)} onCloseCommandPalette={() => setCommandPaletteOpen(false)}
      onCancelConfirm={cancelConfirm}
      onConfirmAction={() => {
        if (confirm === "approve") void approveAction(blockingDecisions.length > 0);
        else if (confirm === "sync") void syncToDevAction();
        else void discardRevisionAction();
      }}
      onSelectDrawerTab={setDrawerTab} onCloseDrawer={closeDrawer} onSelectCommentFilter={setCommentFilter}
      onLocateComment={(commentId, artboardId) => { setPendingCommentFocus(commentId); openBoard(artboardId); }}
      onMutateComment={(id, action) => void mutateComment(id, action)}
      onSendPendingComments={() => void sendPendingComments()}
      onSummaryCopied={() => toast?.show(t("drawerSummaryCopied"), { variant: "success" })}
      onRunGate={attachReport => void runGateAction(attachReport)}
      onChangeTweakDraft={(id, value) => setTweakDraft(prev => ({ ...prev, [id]: value }))}
      onCommitTweak={commitTweak} onResetTweaks={() => { setTweakDraft({}); saveTweakValues({}); }}
      onToggleRound={(roundId, nextExpanded) => setRoundExpanded(prev => ({ ...prev, [roundId]: nextExpanded }))}
    />
  );
}
