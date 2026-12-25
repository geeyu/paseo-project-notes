import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import type { Anchor, Comment, CommentStatus, DesignWorkflowFile } from "../../shared/canvas/design";
import { commentsPrompt } from "../../shared/canvas/prompts";
import {
  addComment, deleteComment, exportDesign, getDesign, getDesignVersion, getReport,
  markCommentsSent, runDesignGate, saveTweaks, updateComment,
  type DesignView, type RunDesignGateOutput,
} from "../../shared/canvas/rpc";
import { checkValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import {
  blockingOpenDecisions, groupArtboardsByStage, groupRevisionRounds, isRevisionSnapshotId,
  isStarterPlaceholderDesign, needsDevSyncOf, openDecisionsOf,
} from "../../shared/canvas/view";
import type { DesignLibraryEntryView } from "../../shared/report";
import { toneColor } from "../kit";
import { openExternalLink } from "../open-url";
import { DesktopCommandPalette, type CommandPaletteItem } from "./desktop-command-palette";
import { DesktopCompare } from "./desktop-compare";
import { DesktopDemo } from "./desktop-demo";
import { DesktopDrawer, type DesktopCommentFilter, type DesktopDrawerTab } from "./desktop-drawer";
import { DesktopOverview } from "./desktop-overview";
import { DesktopPresent } from "./desktop-present";
import { DesktopReport, FONT } from "./desktop-report";
import { DesktopSidebar } from "./desktop-sidebar";
import { DesktopConfirmCard, DesktopTopbar, type DesktopMoreItem } from "./desktop-topbar";
import { canPickFiles, downloadZipBase64 } from "./files";
import { describeError, type CallRpc } from "./types";
import {
  approveAndHandoffDesign, copyLinkToClipboard, discardRevisionRpc, formatShortTime,
  formatWorkflowStatusLabel, publishDesignRpc, reopenDesignDecision, resolveDecisionRpc,
  sendStarterDraftRequest, startDesignImplementation, startRevisionRpc, syncDesignToDev,
  undoDesignReconcile, type WorkflowTranslate,
} from "./use-design-workflow";

type TranslateMessages = (key: string, values?: Record<string, string>) => string;
type Mode =
  | { kind: "overview" }
  | { kind: "present" }
  | { kind: "board" }
  | { kind: "demo" }
  | { kind: "compare"; baselineVersion: string; returnTo: "overview" | "present" | "board" }
  | { kind: "report"; id: string };
type ConfirmKind = "approve" | "sync" | "discard";

export interface DesktopWorkspaceProps {
  theme: PluginTheme;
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
  theme, workspaceId, entry, callRpc, translate, hostRef, readOnly, agentId, sendDisabledReason,
  openAgent, onClose, initialReportId, initialArtboardId, onStartImplementation, onRenameDesign,
  fullscreen = false, onToggleFullscreen, sendToAgent, canvasStatus, onRetryCanvas,
  onCanvasActiveChange, canvasHandleRef,
}: DesktopWorkspaceProps) {
  const colors = theme.colors;
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const toast = useToast();
  const t = useCallback<WorkflowTranslate>(
    (key, values) => translate(key, values ? Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])) : undefined),
    [translate],
  );
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const danger = colors.statusDanger ?? accentText;

  const [mode, setMode] = useState<Mode>({ kind: "overview" });
  const [selectedArtboard, setSelectedArtboard] = useState<string | null>(null);
  const [boardFocusSeq, setBoardFocusSeq] = useState(0);
  const [presentFocusSeq, setPresentFocusSeq] = useState(0);
  const [baselineVersion, setBaselineVersion] = useState<string | null>(null);
  const [baselineMenuOpen, setBaselineMenuOpen] = useState(false);
  const [leftOpen, setLeftOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DesktopDrawerTab>("comments");
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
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

  useEffect(() => {
    setCommandPaletteOpen(false);
    setGateResult(null);
  }, [workspaceId, entry.slug]);

  // Strict Escape layering (capture tier): headerMenu -> commandPalette -> confirmCard.
  useEffect(() => {
    if (!baselineMenuOpen && !moreOpen && !commandPaletteOpen && !confirm) return;
    const target =
      typeof document !== "undefined" && typeof document.addEventListener === "function"
        ? document
        : typeof window !== "undefined" && typeof window.addEventListener === "function"
          ? window
          : null;
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      if (baselineMenuOpen || moreOpen) {
        setBaselineMenuOpen(false);
        setMoreOpen(false);
      } else if (commandPaletteOpen) {
        setCommandPaletteOpen(false);
      } else if (confirm) {
        setConfirm(null);
        setActionError(null);
      }
    };
    target.addEventListener("keydown", onKeyDown as EventListener, true);
    return () => target.removeEventListener("keydown", onKeyDown as EventListener, true);
  }, [baselineMenuOpen, moreOpen, commandPaletteOpen, confirm]);

  // Strict Escape layering (bubble tier): lightbox -> stageEscape (presentPopover / annotate) -> compare -> drawer, plus Cmd/Ctrl+K trigger.
  useEffect(() => {
    const target =
      typeof document !== "undefined" && typeof document.addEventListener === "function"
        ? document
        : typeof window !== "undefined" && typeof window.addEventListener === "function"
          ? window
          : null;
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        event.stopPropagation();
        setBaselineMenuOpen(false);
        setMoreOpen(false);
        setCommandPaletteOpen((v) => !v);
        return;
      }
      if (event.key !== "Escape") return;
      if (lightboxCloseRef.current) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        lightboxCloseRef.current();
        return;
      }
      if (stageEscapeRef.current?.()) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        return;
      }
      if (mode.kind === "compare") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        setMode({ kind: mode.returnTo });
        return;
      }
      if (drawerOpen) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        setDrawerOpen(false);
      }
    };
    target.addEventListener("keydown", onKeyDown as EventListener, false);
    return () => target.removeEventListener("keydown", onKeyDown as EventListener, false);
  }, [drawerOpen, mode]);

  const isReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");
  const loadDesign = useCallback(
    (version?: string) => callRpc(getDesign, { workspaceId, slug: entry.slug, ...(version ? { baselineVersion: version } : {}) }) as Promise<DesignView>,
    [callRpc, workspaceId, entry.slug],
  );
  const loadVersion = useCallback(
    () => callRpc(getDesignVersion, { workspaceId, slug: entry.slug }) as Promise<{ version: string }>,
    [callRpc, workspaceId, entry.slug],
  );
  const designKey = useMemo(() => ["project-notes", "canvas-design", workspaceId, entry.slug] as const, [workspaceId, entry.slug]);
  const query = useQuery({ queryKey: designKey, queryFn: () => loadDesign(), enabled: Boolean(entry.slug), gcTime: 3 * 60 * 1000, retry: false, refetchOnWindowFocus: false });
  const versionQuery = useQuery({
    queryKey: [...designKey, "version"], queryFn: loadVersion,
    enabled: Boolean(entry.slug) && !isReadOnly, retry: false, refetchInterval: isReadOnly ? false : 4000, refetchOnWindowFocus: false,
  });
  const appliedVersion = useRef<string | null>(null);
  useEffect(() => {
    if (!entry.slug) return;
    const remote = versionQuery.data?.version;
    if (!remote) return;
    const token = `${workspaceId}:${entry.slug}:${remote}`;
    if (query.data?.version === remote) { appliedVersion.current = token; return; }
    if (query.isPending || query.isFetching) return;
    if (appliedVersion.current === token && !query.isError) return;
    appliedVersion.current = token;
    void query.refetch().then(result => { if (result.isError && appliedVersion.current === token) appliedVersion.current = null; });
  }, [workspaceId, entry.slug, versionQuery.data?.version, versionQuery.dataUpdatedAt, query.data?.version, query.isPending, query.isFetching, query.isError, query.refetch]);

  const baselineQuery = useQuery({
    queryKey: [...designKey, "baseline", baselineVersion], queryFn: () => loadDesign(baselineVersion ?? undefined),
    enabled: Boolean(entry.slug && baselineVersion), retry: false, staleTime: 5 * 60 * 1000, gcTime: 3 * 60 * 1000, refetchOnWindowFocus: false,
  });

  const view = query.data ?? null;
  const displayedView = baselineVersion ? baselineQuery.data ?? null : view;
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

  const refreshCaches = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library"] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design"] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
    void queryClient.invalidateQueries({ queryKey: designKey });
  }, [queryClient, designKey]);

  const updateCachedWorkflow = useCallback((slug: string, workflowNext: DesignWorkflowFile) => {
    queryClient.setQueryData<DesignView>([...designKey], prev => prev && prev.slug === slug ? { ...prev, workflow: workflowNext } : prev);
  }, [queryClient, designKey]);

  const runAction = useCallback(async (key: string, work: () => Promise<void>) => {
    if (actionBusy) return;
    setActionBusy(key); setActionError(null); setNotice(null); setPublishedUrl(null);
    try { await work(); refreshCaches(); }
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
      await query.refetch();
    });
  }, [callRpc, entry.slug, query, workspaceId, runAction]);

  const undoReconcileAction = useCallback(async () => {
    if (!entry.slug) return;
    await runAction("undo-reconcile", async () => {
      const res = await undoDesignReconcile(callRpc, workspaceId, entry.slug);
      await query.refetch();
      toast?.show(t("overviewUndoSuccess", { state: res.restoredState }), { variant: "success" });
    });
  }, [callRpc, entry.slug, query, workspaceId, runAction, toast, t]);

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
      queryClient.setQueryData<DesignView>([...designKey], prev => prev && prev.slug === entry.slug
        ? { ...prev, workflow: result.workflow, devAgents: prev.devAgents.map(a => a.agentId === result.syncedAgentId ? { ...a, syncedVersion: activeBaseline } : a) }
        : prev);
      setConfirm(null);
      setNotice(t("syncedToast"));
      if (onClose) onClose();
    });
  }, [activeBaseline, agentId, callRpc, designKey, entry.slug, onClose, queryClient, runAction, t, workspaceId]);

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
      setConfirm(null);
      setNotice(t("discardedToast"));
    });
  }, [callRpc, entry.slug, runAction, t, updateCachedWorkflow, workspaceId]);

  const openShareUrl = useCallback(async (url: string) => {
    try { await openExternalLink(url); } catch { await copyLinkToClipboard(url); }
  }, []);

  const publishAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    await runAction("publish", async () => {
      const result = await publishDesignRpc(callRpc, { workspaceId, slug: entry.slug, title: manifest.title });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      const copied = await copyLinkToClipboard(result.url);
      setPublishedUrl(result.url);
      setPublishedDemoUrl(result.demoUrl ?? null);
      setNotice(copied ? t("publishedCopied", { url: result.url }) : t("published", { url: result.url }));
      toast?.show(copied ? t("publishedCopiedToast") : t("published", { url: result.url }), { variant: "success" });
    });
  }, [callRpc, entry.slug, manifest, queryClient, runAction, t, toast, workspaceId]);

  const publishDemoLinkAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    await runAction("publish-demo", async () => {
      const result = await publishDesignRpc(callRpc, { workspaceId, slug: entry.slug, title: manifest.title });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      const demoLink = result.demoUrl ?? result.url;
      const copied = await copyLinkToClipboard(demoLink);
      setPublishedUrl(result.url);
      setPublishedDemoUrl(demoLink);
      setNotice(copied ? t("demoLinkCopied", { url: demoLink }) : t("published", { url: demoLink }));
      toast?.show(copied ? t("demoLinkCopiedToast") : t("published", { url: demoLink }), { variant: "success" });
    });
  }, [callRpc, entry.slug, manifest, queryClient, runAction, t, toast, workspaceId]);

  const runGateAction = useCallback(async (attachReport = false) => {
    if (!entry.slug || !manifest) return;
    setDrawerTab("gate");
    setDrawerOpen(true);
    await runAction(attachReport ? "gate-attach" : "gate", async () => {
      const result = await callRpc(runDesignGate, { workspaceId, slug: entry.slug, includeExternalUiGate: true, attachReport }) as RunDesignGateOutput;
      setGateResult(result);
      if (attachReport && result.reportId) {
        await query.refetch();
        toast?.show(t("gateReportAttached"), { variant: "success" });
      }
    });
  }, [callRpc, entry.slug, manifest, query, runAction, t, toast, workspaceId]);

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
    let nextComments: DesignView["comments"] | null = null;
    queryClient.setQueryData<DesignView>([...designKey], prev => {
      if (!prev) return prev;
      nextComments = transform(prev.comments);
      return { ...prev, comments: nextComments };
    });
    if (nextComments) canvasHandleRef?.current?.syncComments?.(nextComments);
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library"] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design"] });
  }, [canvasHandleRef, designKey, queryClient]);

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
    });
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
          queryClient.setQueryData<DesignView>([...designKey], prev => prev ? { ...prev, tweakValues: result.values } : prev);
        } catch (failure) {
          setActionError(t("actionFailed", { error: describeError(failure) }));
          break;
        }
      }
      refreshCaches();
    } finally { tweakInFlight.current = false; }
  }, [callRpc, designKey, entry.slug, queryClient, refreshCaches, t, workspaceId]);

  const saveTweakValues = useCallback((values: TweakValues) => {
    if (!entry.slug) return;
    pendingTweaks.current = values;
    void flushTweaks();
  }, [entry.slug, flushTweaks]);

  const commitTweak = useCallback((tweak: Tweak, raw: TweakValue) => {
    const checked = checkValue(tweak, raw);
    if (checked === null) return;
    const next = prune(tweaks, { ...tweakDraft, [tweak.id]: checked });
    setTweakDraft(next);
    saveTweakValues(next);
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
    });
  }, [callRpc, entry.slug, pendingComments, runAction, sendToAgent, syncCommentCache, t, view, workspaceId]);

  const askAgentDraft = useCallback(async () => {
    if (!entry.slug || !manifest || actionBusy) return;
    if (!entry.agentId) { setNotice(null); setActionError(t("starterNoAgent")); return; }
    setActionBusy("draft"); setActionError(null); setNotice(null); setPublishedUrl(null);
    try {
      await sendStarterDraftRequest({ paseo, agentId: entry.agentId, title: manifest.title, slug: entry.slug });
      setNotice(t("starterDraftSent"));
    } catch (failure) {
      setActionError(t("starterDraftFailed", { error: describeError(failure) }));
    } finally { setActionBusy(null); }
  }, [actionBusy, entry.agentId, entry.slug, manifest, paseo, t]);

  const openDevPage = () => {
    const first = view?.devAgents[0];
    if (first && openAgent) openAgent(first.agentId);
    else setActionError(t("openDevPageFailed"));
  };

  const showCanvas = mode.kind === "board" && !baselineVersion;
  const selectedReport = mode.kind === "report" ? view?.reports.find(r => r.id === mode.id) ?? null : null;

  useEffect(() => {
    onCanvasActiveChange?.(showCanvas);
    return () => { onCanvasActiveChange?.(false); };
  }, [showCanvas, onCanvasActiveChange]);

  useEffect(() => {
    if (!showCanvas || !view || canvasStatus?.state !== "ready") return;
    canvasHandleRef?.current?.syncDesign?.(view);
  }, [showCanvas, view, canvasStatus?.state, canvasHandleRef]);

  const openBoard = (artboardId: string | null = null) => {
    setBaselineVersion(null); setSelectedArtboard(artboardId);
    if (artboardId) setBoardFocusSeq(seq => seq + 1);
    setMode({ kind: "board" });
  };
  const openPresent = (artboardId: string | null = null) => {
    setBaselineVersion(null);
    setSelectedArtboard(artboardId ?? selectedArtboard ?? displayedView?.artboards[0]?.id ?? null);
    if (artboardId) setPresentFocusSeq(seq => seq + 1);
    setMode({ kind: "present" });
  };
  const openDemo = (artboardId: string | null = null) => {
    setBaselineVersion(null); setDrawerOpen(false);
    if (artboardId) setSelectedArtboard(artboardId);
    setMode({ kind: "demo" });
  };
  const openCompare = (version: string) => {
    const returnTo: "overview" | "present" | "board" =
      mode.kind === "compare" ? mode.returnTo : mode.kind === "present" || mode.kind === "board" ? mode.kind : "overview";
    setBaselineVersion(null);
    setBaselineMenuOpen(false);
    setMoreOpen(false);
    setMode({ kind: "compare", baselineVersion: version, returnTo });
  };
  const selectCatalogArtboard = (artboardId: string) => {
    if (mode.kind === "present" && !baselineVersion) { setSelectedArtboard(artboardId); setPresentFocusSeq(seq => seq + 1); return; }
    openBoard(artboardId);
  };
  const openOverview = () => { setBaselineVersion(null); setMode({ kind: "overview" }); };
  const openReport = (reportId: string) => { setBaselineVersion(null); setMode({ kind: "report", id: reportId }); };

  const primary = (() => {
    if (isReadOnly || !manifest) return { key: "share", label: t("actionShare"), disabled: actionBusy !== null, onPress: () => void publishAction() };
    if (workflow?.state === "drafting" && starter) return { key: "ask-agent-draft", label: t("actionAskAgentDraft"), disabled: actionBusy !== null, onPress: () => void askAgentDraft() };
    if (workflow?.state === "drafting" || workflow?.state === "in_review") return { key: "confirm-design", label: t("actionConfirmDesign"), disabled: actionBusy !== null, onPress: () => { setActionError(null); setConfirm("approve"); } };
    if (workflow?.state === "revising") return { key: "confirm-revision", label: t("actionConfirmRevision"), disabled: actionBusy !== null, onPress: () => { setActionError(null); setConfirm("approve"); } };
    if (workflow?.state === "delivered") return { key: "share", label: t("actionShare"), disabled: actionBusy !== null, onPress: () => void publishAction() };
    if ((view?.devAgents.length ?? 0) === 0) return { key: "start-implementation", label: t("actionStartImplementation"), disabled: actionBusy !== null, onPress: () => void startImplementationAction() };
    if (needsSync) return { key: "sync-dev", label: t("actionSyncToDev"), disabled: actionBusy !== null, onPress: () => { setActionError(null); setConfirm("sync"); } };
    return { key: "open-dev", label: t("actionOpenDevPage"), disabled: false, onPress: openDevPage };
  })();

  const statusLabel = formatWorkflowStatusLabel(workflow, isReadOnly, t);
  const baselineLabel = (() => {
    if (baselineVersion) {
      return isRevisionSnapshotId(baselineVersion)
        ? t("desktopViewingRevision", { round: activeRevisionRound?.round ?? 1 })
        : t("desktopViewingBaseline", { version: baselineVersion });
    }
    if (!workflow) return "";
    if (workflow.state === "approved" || workflow.state === "implementing" || workflow.state === "delivered") return t("desktopCurrentBaseline", { version: workflow.activeBaseline ?? workflow.workingVersion });
    if (workflow.state === "revising") return t("desktopWorkingRevision", { version: workflow.workingVersion });
    if (workflow.state === "in_review") return t("desktopWorkingReview", { version: workflow.workingVersion });
    return t("desktopWorkingDraft", { version: workflow.workingVersion });
  })();
  const confirmTitle = confirm === "sync" ? t("syncTitle", { version: activeBaseline ?? workingVersion })
    : confirm === "discard" ? t("discardTitle")
      : workflow?.state === "revising" ? t("confirmRevisionTitle", { version: workingVersion }) : t("confirmDesignTitle", { version: workingVersion });

  const statusTone = isReadOnly ? "neutral" : workflow?.state === "in_review" ? "warning" : workflow?.state === "approved" || workflow?.state === "delivered" ? "success" : "accent";
  const totalArtboards = displayedView?.artboards.length ?? 0;
  const reports = view?.reports ?? [];

  const exportZipAction = async () => {
    if (!manifest || actionBusy) return;
    setActionError(null); setActionBusy("export");
    try {
      const result = await callRpc(exportDesign, { workspaceId, slug: entry.slug }) as { fileName: string; base64: string };
      if (downloadZipBase64(result.fileName, result.base64)) toast?.show(t("designExported", { file: result.fileName }), { variant: "success" });
    } catch (error) { setActionError(t("actionFailed", { error: describeError(error) })); }
    finally { setActionBusy(null); }
  };

  const moreItems: DesktopMoreItem[] = [
    { key: "refresh", label: t("menuRefresh"), icon: "RefreshCw", danger: false, disabled: actionBusy !== null, onPress: () => { refreshCaches(); void query.refetch(); } },
    ...(!isReadOnly && workflow?.state === "drafting" && starter
      ? [{ key: "confirm-design", label: t("actionConfirmDesign"), icon: "CheckCircle2" as const, danger: false, disabled: actionBusy !== null, onPress: () => { setActionError(null); setConfirm("approve"); } }] : []),
    ...(manifest && canPickFiles ? [{ key: "export-zip", label: t("deliverExportZip"), icon: "Download" as const, danger: false, disabled: actionBusy !== null, onPress: () => void exportZipAction() }] : []),
    ...(onRenameDesign ? [{ key: "rename", label: t("renameDesign"), icon: "Pencil" as const, danger: false, disabled: false, onPress: onRenameDesign }] : []),
    ...(!isReadOnly && (workflow?.state === "approved" || workflow?.state === "implementing" || workflow?.state === "delivered")
      ? [{ key: "start-revision", label: t("desktopStartRevision"), icon: "GitBranch" as const, danger: false, disabled: actionBusy !== null, onPress: () => void startRevisionAction() }] : []),
    ...(!isReadOnly && workflow?.state === "revising"
      ? [{ key: "discard-revision", label: t("menuDiscardRevision"), icon: "RotateCcw" as const, danger: true, disabled: actionBusy !== null, onPress: () => { setActionError(null); setConfirm("discard"); } }] : []),
  ];

  const availableBaselines = useMemo(
    () => [...(workflow?.baselines ?? [])].reverse().map((b) => b.version),
    [workflow?.baselines],
  );

  const registerLightboxClose = useCallback((closer: (() => void) | null) => {
    lightboxCloseRef.current = closer;
  }, []);

  const registerStageEscape = useCallback((handler: (() => boolean) | null) => {
    stageEscapeRef.current = handler;
  }, []);

  const commandItems: CommandPaletteItem[] = useMemo(() => {
    const list: CommandPaletteItem[] = [
      { id: "mode-overview", group: "mode", title: t("modeOverviewShort"), subtitle: t("catalogOverview"), icon: "FileText", onSelect: openOverview },
      { id: "mode-present", group: "mode", title: t("modePresentShort"), subtitle: t("desktopPresentMode"), icon: "Presentation", onSelect: () => openPresent() },
      { id: "mode-board", group: "mode", title: t("modeBoardShort"), subtitle: t("desktopAllArtboards"), icon: "LayoutGrid", onSelect: () => openBoard(null) },
    ];
    if (displayedView && totalArtboards > 0) {
      list.push({ id: "mode-demo", group: "mode", title: t("desktopDemoShort"), subtitle: t("demoModeLabel"), icon: "Play", onSelect: () => openDemo(selectedArtboard) });
    }
    for (const ver of availableBaselines) {
      list.push({
        id: `compare-${ver}`,
        group: "mode",
        title: t("compareSelectBaseline", { version: ver }),
        subtitle: t("compareTitle"),
        badge: ver,
        icon: "GitCompare",
        onSelect: () => openCompare(ver),
      });
    }
    for (const board of view?.artboards ?? []) {
      const stage = view?.stages.find((s) => s.id === board.stageId);
      const openCount = openByArtboard.get(board.id) ?? 0;
      list.push({
        id: `board-${board.id}`,
        group: "artboard",
        title: board.title,
        ...(stage ? { subtitle: stage.title } : {}),
        ...(openCount > 0 ? { badge: t("desktopCommentBadge", { count: openCount }) } : {}),
        keywords: `${board.id} ${board.file}`,
        icon: "Frame",
        onSelect: () => selectCatalogArtboard(board.id),
      });
    }
    for (const report of reports) {
      list.push({
        id: `report-${report.id}`,
        group: "report",
        title: report.title,
        badge: t("directoryReport"),
        icon: "FileCheck2",
        onSelect: () => openReport(report.id),
      });
    }
    for (const decision of workflow?.decisions ?? []) {
      list.push({
        id: `decision-${decision.id}`,
        group: "decision",
        title: decision.title,
        subtitle: decision.context,
        badge: decision.status === "open" ? t("overviewDecisionOpen") : t("overviewDecisionResolved"),
        keywords: decision.id,
        icon: "CheckSquare",
        onSelect: () => {
          setDrawerTab("decisions");
          setDrawerOpen(true);
        },
      });
    }
    for (const comment of view?.comments ?? []) {
      const boardTitle = view?.artboards.find((a) => a.id === comment.anchor.artboardId)?.title ?? comment.anchor.artboardId;
      list.push({
        id: `comment-${comment.id}`,
        group: "comment",
        title: `#${comment.number ?? "?"} ${comment.body}`,
        subtitle: boardTitle,
        badge: comment.status === "resolved" ? t("status_resolved") : t("status_pending"),
        icon: "MessageSquare",
        onSelect: () => {
          setPendingCommentFocus(comment.id);
          openBoard(comment.anchor.artboardId);
          setDrawerTab("comments");
          setDrawerOpen(true);
        },
      });
    }
    if (manifest) {
      list.push(
        {
          id: "act-gate",
          group: "action",
          title: t("desktopGateShort"),
          subtitle: t("gateReportTitle"),
          icon: "ShieldCheck",
          onSelect: () => void runGateAction(false),
        },
        {
          id: "act-drawer",
          group: "action",
          title: t("desktopDrawerToggle"),
          icon: "PanelRight",
          onSelect: () => setDrawerOpen((v) => !v),
        },
        {
          id: "act-share",
          group: "action",
          title: t("desktopShare"),
          icon: "Share2",
          onSelect: () => void publishAction(),
        },
      );
    }
    if (workflow && !primary.disabled) {
      list.push({
        id: `act-primary-${primary.key}`,
        group: "action",
        title: primary.label,
        icon: "Sparkles",
        onSelect: () => primary.onPress(),
      });
    }
    if (onToggleFullscreen) {
      list.push({
        id: "act-fullscreen",
        group: "action",
        title: fullscreen ? t("desktopExitFullscreen") : t("desktopFullscreen"),
        icon: fullscreen ? "Minimize2" : "Maximize2",
        onSelect: onToggleFullscreen,
      });
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    availableBaselines,
    displayedView,
    fullscreen,
    manifest,
    onToggleFullscreen,
    openByArtboard,
    primary.disabled,
    primary.key,
    primary.label,
    reports,
    selectedArtboard,
    t,
    totalArtboards,
    view?.artboards,
    view?.comments,
    view?.stages,
    workflow,
  ]);

  const closeMenus = () => { setBaselineMenuOpen(false); setMoreOpen(false); };
  const webScrollY = { overflowY: "auto", overflowX: "hidden" } as object;

  return (
    <View style={{ flex: 1, minHeight: 0, position: "relative" as never, backgroundColor: colors.surface0 }}>
      <DesktopTopbar
        theme={theme} t={t} title={manifest?.title ?? entry.title ?? t("panelTitle")} statusLabel={statusLabel} statusTone={statusTone}
        workflow={workflow} hasManifest={Boolean(manifest)} hasArtboards={Boolean(displayedView && totalArtboards > 0)} isReadOnly={isReadOnly}
        modeKind={mode.kind} baselineVersion={baselineVersion} baselineLabel={baselineLabel} baselineMenuOpen={baselineMenuOpen}
        snapshotRounds={snapshotRounds} drawerOpen={drawerOpen} drawerGateActive={drawerOpen && drawerTab === "gate"}
        openCommentsCount={openComments.length} moreOpen={moreOpen} moreItems={moreItems}
        primary={primary} actionBusy={actionBusy} actionError={actionError} notice={notice} publishedUrl={publishedUrl} publishedDemoUrl={publishedDemoUrl}
        gateResult={gateResult} fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} onClose={onClose}
        onCloseMenus={closeMenus}
        onToggleBaselineMenu={() => { setMoreOpen(false); setBaselineMenuOpen(v => !v); }}
        onSelectBaseline={(version, openInPresent) => { setBaselineVersion(version); if (openInPresent) setMode({ kind: "present" }); else if (mode.kind === "compare") setMode({ kind: mode.returnTo }); setBaselineMenuOpen(false); }}
        onCompareBaseline={version => openCompare(version)}
        onSelectMode={next => {
          if (next === "overview") openOverview();
          else if (next === "present") openPresent();
          else if (next === "board") openBoard(selectedArtboard);
          else openDemo(selectedArtboard);
        }}
        onOpenCommandPalette={() => setCommandPaletteOpen(true)}
        onToggleGate={() => {
          closeMenus();
          if (mode.kind === "demo") setMode({ kind: "present" });
          if (drawerOpen && drawerTab === "gate" && mode.kind !== "demo") {
            setDrawerOpen(false);
          } else {
            setDrawerTab("gate");
            setDrawerOpen(true);
            if (!gateResult) void runGateAction(false);
          }
        }}
        onToggleDrawer={() => {
          closeMenus();
          if (mode.kind === "demo") {
            setMode({ kind: "present" });
            setDrawerOpen(true);
          } else {
            setDrawerOpen(v => !v);
          }
        }}
        onShare={() => { closeMenus(); void publishAction(); }}
        onToggleMore={() => { setBaselineMenuOpen(false); setMoreOpen(v => !v); }}
        onCopyUrl={(url, demo) => { void copyLinkToClipboard(url).then(ok => { if (ok) toast?.show(demo ? t("demoLinkCopiedToast") : t("publishedCopiedToast"), { variant: "success" }); }); }}
        onOpenShareUrl={url => void openShareUrl(url)}
        onDismissNotice={() => { setNotice(null); setPublishedUrl(null); setPublishedDemoUrl(null); setActionError(null); }}
      />

      {mode.kind === "demo" && displayedView && !baselineVersion ? (
        <DesktopDemo
          theme={theme} view={displayedView} t={t} initialArtboardId={selectedArtboard}
          busy={actionBusy === "publish-demo"} onCopyDemoLink={() => void publishDemoLinkAction()} onExit={() => setMode({ kind: "present" })}
        />
      ) : (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          <DesktopSidebar
            theme={theme} t={t} leftOpen={leftOpen} modeKind={mode.kind} activeReportId={mode.kind === "report" ? mode.id : null}
            baselineVersion={baselineVersion} selectedArtboard={selectedArtboard} totalArtboards={totalArtboards}
            displayedArtboards={displayedView?.artboards ?? []} groups={groups} other={other} reports={reports} workflow={workflow}
            openDecisionCount={openDecisionList.length} openByArtboard={openByArtboard}
            onToggleLeft={() => setLeftOpen(v => !v)} onOpenOverview={openOverview} onOpenPresent={() => openPresent()}
            onOpenAllBoards={() => openBoard(null)} onSelectArtboard={selectCatalogArtboard} onOpenReport={openReport}
          />

          <View style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative" as never }}>
            {showCanvas ? <View ref={hostRef as never} style={{ flex: 1, minHeight: 0 }} /> : null}
            {showCanvas && canvasStatus && canvasStatus.state !== "ready" && canvasStatus.state !== "idle" ? (
              <View style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: colors.surface0 }}>
                <Text style={{ color: canvasStatus.state === "error" ? danger : muted, fontSize: FONT.small, maxWidth: 420, textAlign: "center" }}>
                  {canvasStatus.state === "error" ? t("error", { error: canvasStatus.error ?? "" }) : t("loading")}
                </Text>
                {canvasStatus.state === "error" && onRetryCanvas ? (
                  <Pressable accessibilityRole="button" accessibilityLabel={t("retry")} onPress={onRetryCanvas}
                    style={{ minHeight: 32, justifyContent: "center", paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                    <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{t("retry")}</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {!showCanvas ? (
              <View style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0 }}>
                {baselineVersion ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
                    <Text numberOfLines={1} style={{ flex: 1, color: accentText, fontSize: FONT.small, fontWeight: "600" }}>
                      {isRevisionSnapshotId(baselineVersion) && activeRevisionRound
                        ? t("desktopRevisionBanner", { round: activeRevisionRound.round, time: formatShortTime(activeRevisionRound.at) })
                        : t("desktopBaselineBanner", { version: baselineVersion })}
                    </Text>
                    <View style={{ flexDirection: "row", gap: 2, padding: 2, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                      <Pressable accessibilityRole="button" accessibilityLabel={t("desktopSnapshotViewOverview")} onPress={() => setMode({ kind: "overview" })}
                        style={{ minHeight: 24, paddingHorizontal: 8, justifyContent: "center", borderRadius: 5, backgroundColor: mode.kind !== "present" ? colors.surface2 : "transparent" }}>
                        <Text style={{ color: mode.kind !== "present" ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: mode.kind !== "present" ? "600" : "400" }}>{t("desktopSnapshotViewOverview")}</Text>
                      </Pressable>
                      <Pressable accessibilityRole="button" accessibilityLabel={t("desktopSnapshotViewPresent")} onPress={() => setMode({ kind: "present" })}
                        style={{ minHeight: 24, paddingHorizontal: 8, justifyContent: "center", borderRadius: 5, backgroundColor: mode.kind === "present" ? colors.surface2 : "transparent" }}>
                        <Text style={{ color: mode.kind === "present" ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: mode.kind === "present" ? "600" : "400" }}>{t("desktopSnapshotViewPresent")}</Text>
                      </Pressable>
                    </View>
                    <Pressable accessibilityRole="button" accessibilityLabel={t("desktopBackToWorking")} onPress={() => setBaselineVersion(null)}
                      style={{ minHeight: 28, justifyContent: "center", paddingHorizontal: 8, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                      <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopBackToWorking")}</Text>
                    </Pressable>
                  </View>
                ) : null}
                {mode.kind === "compare" && view ? (
                  <DesktopCompare
                    theme={theme}
                    t={t}
                    workspaceId={workspaceId}
                    slug={entry.slug}
                    baselineVersion={mode.baselineVersion}
                    availableBaselines={availableBaselines}
                    workingView={view}
                    initialArtboardId={selectedArtboard}
                    callRpc={callRpc}
                    onChangeBaseline={(nextVer) => setMode({ kind: "compare", baselineVersion: nextVer, returnTo: mode.returnTo })}
                    onExit={() => setMode({ kind: mode.returnTo })}
                  />
                ) : displayedView && mode.kind === "present" ? (
                  <DesktopPresent
                    theme={theme} view={displayedView} t={t} openByArtboard={baselineVersion ? new Map() : openByArtboard}
                    readOnly={isReadOnly || baselineVersion !== null} focusArtboardId={selectedArtboard} focusSeq={presentFocusSeq}
                    onActiveArtboardChange={setSelectedArtboard} onAnnotateArtboard={id => openBoard(id)}
                    onAddComment={addCommentInPlace} onUpdateComment={updateCommentInPlace} onDeleteComment={deleteCommentInPlace}
                    registerLightboxClose={registerLightboxClose}
                    registerStageEscape={registerStageEscape}
                    onOpenCommandPalette={() => setCommandPaletteOpen(true)}
                  />
                ) : (
                  <View style={{ flex: 1, minHeight: 0, alignItems: "center" }}>
                    <View style={{ width: "100%", maxWidth: 1040, flex: 1, minHeight: 0, ...webScrollY }}>
                      {!displayedView ? (
                        <View style={{ padding: 24 }}>
                          <Text style={{ color: baselineQuery.isError ? danger : muted, fontSize: FONT.small }}>
                            {baselineQuery.isError ? t("desktopBaselineLoadFailed", { error: describeError(baselineQuery.error) })
                              : query.isError ? t("error", { error: describeError(query.error) })
                                : query.isPending || baselineQuery.isPending ? t("loading") : t("desktopNoDesign")}
                          </Text>
                        </View>
                      ) : view && mode.kind === "report" && selectedReport && !baselineVersion ? (
                        <DesktopReport theme={theme} meta={selectedReport} artboards={view.artboards}
                          load={() => callRpc(getReport, { workspaceId, slug: entry.slug, reportId: selectedReport.id })} t={t} />
                      ) : (
                        <DesktopOverview
                          theme={theme} view={displayedView} readOnly={isReadOnly || baselineVersion !== null}
                          readOnlyReason={isReadOnly ? sendDisabledReason : null} actionBusy={actionBusy} t={t}
                          onOpenPresent={() => openPresent()} onOpenArtboard={id => openBoard(id)}
                          onOpenStage={stageId => {
                            const first = groupArtboardsByStage(displayedView.stages, displayedView.artboards).groups.find(g => g.stage.id === stageId)?.artboards[0];
                            openBoard(first?.id ?? null);
                          }}
                          onOpenReport={openReport} onResolveDecision={resolveDecisionAction}
                          onReopenDecision={reopenDecisionAction} onUndoReconcile={undoReconcileAction}
                        />
                      )}
                    </View>
                  </View>
                )}
              </View>
            ) : null}
            {confirm ? (
              <DesktopConfirmCard
                theme={theme} t={t} confirm={confirm} confirmTitle={confirmTitle} activeBaseline={activeBaseline}
                activeBaselineRecord={activeBaselineRecord} blockingDecisions={blockingDecisions}
                actionBusy={actionBusy} actionError={actionError}
                onCancel={() => { setConfirm(null); setActionError(null); }}
                onResolveDecisions={() => { setConfirm(null); setActionError(null); openOverview(); }}
                onConfirm={() => {
                  if (confirm === "approve") void approveAction(blockingDecisions.length > 0);
                  else if (confirm === "sync") void syncToDevAction();
                  else void discardRevisionAction();
                }}
              />
            ) : null}
          </View>

          {drawerOpen ? (
            <DesktopDrawer
              theme={theme} t={t} view={view} workflow={workflow} isReadOnly={isReadOnly} baselineVersion={baselineVersion}
              activeBaseline={activeBaseline} selectedArtboard={selectedArtboard} drawerTabs={drawerTabs} drawerTab={drawerTab}
              commentFilter={commentFilter} openComments={openComments} resolvedComments={resolvedComments}
              shownComments={shownComments} pendingComments={pendingComments} openDecisionCount={openDecisionList.length}
              tweaks={tweaks} tweakDraft={tweakDraft} changedTweaks={changedTweaks} revisionRounds={revisionRounds}
              snapshotRounds={snapshotRounds} roundExpanded={roundExpanded} actionBusy={actionBusy}
              canSendPending={!isReadOnly && Boolean(sendToAgent) && !sendDisabledReason}
              gateResult={gateResult}
              onSelectTab={setDrawerTab} onClose={() => setDrawerOpen(false)} onSelectCommentFilter={setCommentFilter}
              onLocateComment={(commentId, artboardId) => { setPendingCommentFocus(commentId); openBoard(artboardId); }}
              onMutateComment={(id, action) => void mutateComment(id, action)}
              onSendPendingComments={() => void sendPendingComments()}
              onSummaryCopied={() => toast?.show(t("drawerSummaryCopied"), { variant: "success" })}
              onRunGate={() => void runGateAction(false)}
              onAttachGateReport={() => void runGateAction(true)}
              onOpenGateReport={reportId => openReport(reportId)}
              onJumpToArtboard={artboardId => openBoard(artboardId)}
              onResolveDecision={resolveDecisionAction} onReopenDecision={reopenDecisionAction}
              onChangeTweakDraft={(id, value) => setTweakDraft(prev => ({ ...prev, [id]: value }))}
              onCommitTweak={commitTweak}
              onResetTweaks={() => { setTweakDraft({}); saveTweakValues({}); }}
              onViewBaseline={version => { setBaselineVersion(version); setMode({ kind: "overview" }); }}
              onCompareBaseline={version => openCompare(version)}
              onViewRevisionSnapshot={snapshotId => { setBaselineVersion(snapshotId); setMode({ kind: "present" }); }}
              onToggleRound={(roundId, nextExpanded) => setRoundExpanded(prev => ({ ...prev, [roundId]: nextExpanded }))}
            />
          ) : null}
        </View>
      )}

      {commandPaletteOpen ? (
        <DesktopCommandPalette
          theme={theme}
          t={t}
          items={commandItems}
          onClose={() => setCommandPaletteOpen(false)}
        />
      ) : null}
    </View>
  );
}
