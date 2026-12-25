import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, TextInput, View } from "react-native";
import type { Anchor, AttachedReportMeta, Comment, CommentStatus, DesignWorkflowFile } from "../../shared/canvas/design";
import { addComment, deleteComment, exportDesign, getDesign, getDesignVersion, getReport, markCommentsSent, runDesignGate, saveTweaks, updateComment, type DesignView, type RunDesignGateOutput } from "../../shared/canvas/rpc";
import { commentsPrompt } from "../../shared/canvas/prompts";
import { checkValue, effectiveValue, formatValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import {
  blockingOpenDecisions,
  changeMarkKey,
  groupArtboardsByStage,
  groupRevisionRounds,
  isRevisionSnapshotId,
  isStarterPlaceholderDesign,
  needsDevSyncOf,
  openDecisionsOf,
  pendingChangeOf,
  starterDraftPrompt,
} from "../../shared/canvas/view";
import type { DesignLibraryEntryView } from "../../shared/report";
import { DesktopDemo } from "./desktop-demo";
import { DesktopDecisionCard, DesktopOverview } from "./desktop-overview";
import { DesktopPresent } from "./desktop-present";
import { DesktopReport, FONT } from "./desktop-report";
import { describeError, type CallRpc } from "./types";
import { toneColor } from "../kit";
import { canPickFiles, downloadZipBase64 } from "./files";
import { openExternalLink } from "../open-url";
import { approveDesignRpc, discardRevisionRpc, handoffDesignRpc, publishDesignRpc, resolveDecisionRpc, startRevisionRpc, syncRevisionToDevRpc } from "./workflow-actions";
import { reopenDecisionRpc, undoReconcileDesignRpc } from "../../shared/reconcile";

type Translate = (key: string, values?: Record<string, string | number>) => string;
type TranslateMessages = (key: string, values?: Record<string, string>) => string;
type Mode = { kind: "overview" } | { kind: "present" } | { kind: "board" } | { kind: "demo" } | { kind: "report"; id: string };
type DrawerTab = "comments" | "decisions" | "baselines" | "tweaks";
type ConfirmKind = "approve" | "sync" | "discard";

const QUEUE_UNSUPPORTED_RE =
  /activeTurnBehavior|sourceAgentId|nonAgentMessageQueue|queue a message|Update the Paseo host|unrecognized|unknown\s+(?:key|option|field|param)|invalid\s+(?:option|argument|param)|unsupported|too many arguments|expected\s+1\s+argument/i;

async function sendAgentQueued(
  paseo: { agents: { ref(id: string): { send(text: string, options?: { activeTurnBehavior?: "queue" | "interrupt" | "steer" }): Promise<void> } } },
  agentId: string,
  text: string,
): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  try {
    await ref.send(text, { activeTurnBehavior: "queue" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (!QUEUE_UNSUPPORTED_RE.test(message)) throw error;
    await ref.send(text);
  }
}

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

/** Splits a leading two-digit chapter index (e.g. `01 业务流程图`) so sidebar numbers align cleanly in a tabular column. */
function splitChapterNumber(title: string): { num: string | null; label: string } {
  const trimmed = title.trim();
  const match = /^(\d{2})[\s.、·:-]+(.+)$/.exec(trimmed);
  return match ? { num: match[1]!, label: match[2]!.trim() } : { num: null, label: trimmed };
}

function formatShortTime(ts: number | null | undefined): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Reserves space for macOS traffic-light window controls when fullscreen inside windowed Paseo Desktop. */
function needsMacTrafficLightPadding(fullscreen: boolean): boolean {
  if (!fullscreen || typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (!(window as { paseoDesktop?: unknown }).paseoDesktop) return false;
  if (!/Mac/i.test(navigator.platform || navigator.userAgent)) return false;
  const nativeFull = Boolean(typeof document !== "undefined" && document.fullscreenElement)
    || (typeof window.screen !== "undefined" && window.innerWidth === window.screen.width && window.innerHeight === window.screen.height);
  return !nativeFull;
}

/** Desktop three-column design workbench: catalogue, dual-mode stage and on-demand drawer over the live canvas. */
export function DesktopWorkspace({
  theme,
  workspaceId,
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
}: DesktopWorkspaceProps) {
  const colors = theme.colors;
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const toast = useToast();
  const t = useCallback<Translate>((key, values) => translate(key, values ? Object.fromEntries(Object.entries(values).map(([name, value]) => [name, String(value)])) : undefined), [translate]);
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const warning = colors.statusWarning ?? accentText;
  const success = colors.statusSuccess ?? accentText;
  const danger = colors.statusDanger ?? accentText;

  const [mode, setMode] = useState<Mode>({ kind: "overview" });
  const [selectedArtboard, setSelectedArtboard] = useState<string | null>(null);
  const [boardFocusSeq, setBoardFocusSeq] = useState(0);
  const [presentFocusSeq, setPresentFocusSeq] = useState(0);
  const [baselineVersion, setBaselineVersion] = useState<string | null>(null);
  const [baselineMenuOpen, setBaselineMenuOpen] = useState(false);
  const [leftOpen, setLeftOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("comments");
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [commentFilter, setCommentFilter] = useState<"pending" | "resolved" | "current" | "all">("pending");
  const [roundExpanded, setRoundExpanded] = useState<Record<string, boolean>>({});
  const [tweakDraft, setTweakDraft] = useState<TweakValues>({});
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [publishedUrl, setPublishedUrl] = useState<string | null>(null);
  const [publishedDemoUrl, setPublishedDemoUrl] = useState<string | null>(null);
  const [gateResult, setGateResult] = useState<RunDesignGateOutput | null>(null);
  const [gateOpen, setGateOpen] = useState(false);
  const landed = useRef<string | null>(null);

  const [pendingCommentFocus, setPendingCommentFocus] = useState<string | null>(null);
  const focusedSelectionRef = useRef<string | null>(null);
  // Escape closes open header menus before reaching the outer dialog.
  useEffect(() => {
    if (!baselineMenuOpen && !moreOpen) return;
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      setBaselineMenuOpen(false);
      setMoreOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [baselineMenuOpen, moreOpen]);

  // Escape closes only the confirmation card, never the surrounding design dialog.
  useEffect(() => {
    if (!confirm) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      setConfirm(null);
      setActionError(null);
    };
    const target = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window
      : typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : null;
    if (!target) return;
    target.addEventListener("keydown", onKeyDown as EventListener, true);
    return () => target.removeEventListener("keydown", onKeyDown as EventListener, true);
  }, [confirm]);

  // Escape closes open gate bar or review drawer in bubble phase (after inner canvas/present handlers, before modal shell).
  useEffect(() => {
    if (!gateOpen && !drawerOpen) return;
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      if (gateOpen) setGateOpen(false);
      else if (drawerOpen) setDrawerOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, false);
    return () => document.removeEventListener("keydown", onKeyDown, false);
  }, [gateOpen, drawerOpen]);

  const isReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");
  const loadDesign = useCallback((version?: string) => callRpc(getDesign, { workspaceId, slug: entry.slug, ...(version ? { baselineVersion: version } : {}) }) as Promise<DesignView>, [callRpc, workspaceId, entry.slug]);
  const loadVersion = useCallback(() => callRpc(getDesignVersion, { workspaceId, slug: entry.slug }) as Promise<{ version: string }>, [callRpc, workspaceId, entry.slug]);
  const designKey = useMemo(() => ["project-notes", "canvas-design", workspaceId, entry.slug] as const, [workspaceId, entry.slug]);
  const query = useQuery({
    queryKey: designKey,
    queryFn: () => loadDesign(),
    enabled: Boolean(entry.slug),
    gcTime: 3 * 60 * 1000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  // Poll only the cheap version hash; disabled for read-only snapshots.
  const versionQuery = useQuery({
    queryKey: [...designKey, "version"],
    queryFn: loadVersion,
    enabled: Boolean(entry.slug) && !isReadOnly,
    retry: false,
    refetchInterval: isReadOnly ? false : 4000,
    refetchOnWindowFocus: false,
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
    void query.refetch().then(result => {
      if (result.isError && appliedVersion.current === token) appliedVersion.current = null;
    });
  }, [workspaceId, entry.slug, versionQuery.data?.version, versionQuery.dataUpdatedAt, query.data?.version, query.isPending, query.isFetching, query.isError, query.refetch]);
  const baselineQuery = useQuery({
    queryKey: [...designKey, "baseline", baselineVersion],
    queryFn: () => loadDesign(baselineVersion ?? undefined),
    enabled: Boolean(entry.slug && baselineVersion),
    retry: false,
    staleTime: 5 * 60 * 1000,
    gcTime: 3 * 60 * 1000,
    refetchOnWindowFocus: false,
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
  const activeBaselineRecord = activeBaseline ? workflow?.baselines.find(baseline => baseline.version === activeBaseline) ?? null : null;
  const workingVersion = workflow?.workingVersion ?? "v1.0";
  const openByArtboard = useMemo(() => {
    const counts = new Map<string, number>();
    for (const comment of view?.comments ?? []) {
      if (comment.status === "resolved") continue;
      counts.set(comment.anchor.artboardId, (counts.get(comment.anchor.artboardId) ?? 0) + 1);
    }
    return counts;
  }, [view?.comments]);
  const openComments = useMemo(() => (view?.comments ?? []).filter(comment => comment.status !== "resolved"), [view?.comments]);
  const resolvedComments = useMemo(
    () => (view?.comments ?? [])
      .filter(comment => comment.status === "resolved")
      .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt) || (b.number ?? 0) - (a.number ?? 0)),
    [view?.comments],
  );
  const revisionRounds = useMemo(
    () => groupRevisionRounds(view?.comments ?? [], view?.revisions ?? []),
    [view?.comments, view?.revisions],
  );
  const snapshotRounds = useMemo(
    () => revisionRounds.filter(round => round.snapshot !== null),
    [revisionRounds],
  );
  const activeRevisionRound = useMemo(
    () => (baselineVersion && isRevisionSnapshotId(baselineVersion)
      ? revisionRounds.find(round => round.snapshot?.id === baselineVersion) ?? null
      : null),
    [baselineVersion, revisionRounds],
  );
  const pendingComments = useMemo(() => (view?.comments ?? []).filter(comment => comment.status === "pending").sort((a, b) => (a.number ?? 0) - (b.number ?? 0)), [view?.comments]);
  const shownComments = useMemo(() => {
    const all = view?.comments ?? [];
    if (commentFilter === "resolved") return resolvedComments;
    const list = commentFilter === "pending"
      ? openComments
      : commentFilter === "current" && selectedArtboard
        ? all.filter(comment => comment.anchor.artboardId === selectedArtboard)
        : all;
    return [...list].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
  }, [commentFilter, openComments, resolvedComments, selectedArtboard, view?.comments]);

  const formatAnchorChip = useCallback((anchor: { dcId?: string; tag: string; text: string; rect: { width: number; height: number } }) => {
    const clip = (s: string, max: number) => {
      const flat = s.replace(/\s+/g, " ").trim();
      return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    };
    if (anchor.tag === "region") {
      const snippet = clip(anchor.text, 24);
      return snippet ? `${t("commentRegion")} · ${snippet}` : `${t("commentRegion")} ${Math.round(anchor.rect.width)}×${Math.round(anchor.rect.height)}`;
    }
    if (anchor.dcId) {
      const snippet = clip(anchor.text, 20);
      return snippet ? `${anchor.dcId} · ${snippet}` : anchor.dcId;
    }
    const snippet = clip(anchor.text, 26);
    return snippet ? `<${anchor.tag}> ${snippet}` : `<${anchor.tag}>`;
  }, [t]);
  const tweaks = useMemo<Tweak[]>(() => manifest?.tweaks ?? [], [manifest?.tweaks]);
  const drawerTabs = useMemo<DrawerTab[]>(
    () => (tweaks.length > 0 ? ["comments", "decisions", "baselines", "tweaks"] : ["comments", "decisions", "baselines"]),
    [tweaks.length],
  );
  useEffect(() => {
    if (drawerTab === "tweaks" && tweaks.length === 0) setDrawerTab("comments");
  }, [drawerTab, tweaks.length]);
  const changedTweaks = useMemo(() => Object.keys(prune(tweaks, tweakDraft)).length, [tweaks, tweakDraft]);
  useEffect(() => { setTweakDraft(view?.tweakValues ?? {}); }, [view?.version, view?.tweakValues]);

  // First load lands on the requested artboard or report, else on the overview when review/revision/decisions need attention.
  useEffect(() => {
    if (!view?.manifest || !entry.slug) return;
    const landing = `${entry.slug}:${initialReportId ?? ""}:${initialArtboardId ?? ""}`;
    if (landed.current === landing) return;
    landed.current = landing;
    if (initialArtboardId && view.artboards.some(artboard => artboard.id === initialArtboardId)) {
      setSelectedArtboard(initialArtboardId);
      setBoardFocusSeq(seq => seq + 1);
      setMode({ kind: "board" });
      return;
    }
    if (initialReportId && view.reports.some(report => report.id === initialReportId)) {
      setMode({ kind: "report", id: initialReportId });
      return;
    }
    const w = view.workflow;
    const attention = w.state === "in_review" || w.state === "revising" || w.decisions.some(decision => decision.status === "open") || needsDevSyncOf(w, view.devAgents ?? []);
    setMode(attention ? { kind: "overview" } : { kind: "board" });
  }, [view, entry.slug, initialReportId, initialArtboardId]);

  // Bring the selected artboard or located comment into view through the canvas transform, never DOM scrollIntoView.
  // Never re-focus on background version bumps (e.g. submitting a comment), which would yank the user's viewport.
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
  }, [mode.kind, baselineVersion, selectedArtboard, boardFocusSeq, pendingCommentFocus, canvasHandleRef, canvasStatus?.state, workspaceId, entry.slug]);

  // Keep the current report/artboard valid while the design reloads.
  useEffect(() => {
    if (!view) return;
    if (mode.kind === "report" && !view.reports.some(report => report.id === mode.id)) setMode({ kind: "overview" });
    if (selectedArtboard && !view.artboards.some(artboard => artboard.id === selectedArtboard)) setSelectedArtboard(null);
  }, [view, mode, selectedArtboard]);

  const refreshCaches = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library"] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design"] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
    void queryClient.invalidateQueries({ queryKey: designKey });
  }, [queryClient, designKey]);

  const updateCachedWorkflow = useCallback((slug: string, workflowNext: DesignWorkflowFile) => {
    queryClient.setQueryData<DesignView>([...designKey], previous => previous && previous.slug === slug ? { ...previous, workflow: workflowNext } : previous);
  }, [queryClient, designKey]);

  const runAction = useCallback(async (key: string, work: () => Promise<void>) => {
    if (actionBusy) return;
    setActionBusy(key);
    setActionError(null);
    setNotice(null);
    setPublishedUrl(null);
    try {
      await work();
      refreshCaches();
    } catch (failure) {
      setActionError(t("actionFailed", { error: describeError(failure) }));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, refreshCaches, t]);

  const resolveDecisionAction = useCallback(async (decisionId: string, chosenOptionId: string | null) => {
    if (!entry.slug) return;
    await runAction(`decision:${decisionId}`, async () => {
      const workflowNext = await resolveDecisionRpc(callRpc, { workspaceId, slug: entry.slug, decisionId, chosenOptionId });
      updateCachedWorkflow(entry.slug, workflowNext);
    });
  }, [callRpc, entry.slug, updateCachedWorkflow, workspaceId, runAction]);

  const reopenDecisionAction = useCallback(async (decisionId: string) => {
    if (!entry.slug) return;
    await runAction(`reopen:${decisionId}`, async () => {
      await callRpc(reopenDecisionRpc, { workspaceId, slug: entry.slug, decisionId });
      await query.refetch();
    });
  }, [callRpc, entry.slug, query, workspaceId, runAction]);

  const undoReconcileAction = useCallback(async () => {
    if (!entry.slug) return;
    await runAction("undo-reconcile", async () => {
      const res = await callRpc(undoReconcileDesignRpc, { workspaceId, slug: entry.slug, reopenDecisions: true }) as { restoredState: string };
      await query.refetch();
      toast?.show(t("overviewUndoSuccess", { state: res.restoredState }), { variant: "success" });
    });
  }, [callRpc, entry.slug, query, workspaceId, runAction, toast, t]);

  const approveAction = useCallback(async (acceptRecommended: boolean) => {
    if (!entry.slug) return;
    await runAction("approve", async () => {
      const chatAgentId = agentId;
      const result = await approveDesignRpc(callRpc, {
        workspaceId,
        slug: entry.slug,
        acceptRecommendedDefaults: acceptRecommended,
        ...(chatAgentId ? { syncedAgentId: chatAgentId } : {}),
      });
      updateCachedWorkflow(entry.slug, result.workflow);
      setConfirm(null);
      setNotice(t("approvedToast", { version: result.baseline.version }));
      if (chatAgentId) {
        const prompt = await handoffDesignRpc(callRpc, { workspaceId, slug: entry.slug });
        const via = onStartImplementation
          ? await onStartImplementation({ slug: entry.slug, title: manifest?.title ?? entry.slug, prompt })
          : (await sendAgentQueued(paseo, chatAgentId, prompt), "chat" as const);
        setNotice(t("implementationChatStartedToast"));
        if (via === "chat") {
          if (onClose) onClose();
          else if (openAgent) openAgent(chatAgentId);
        }
      }
    });
  }, [agentId, callRpc, entry.slug, manifest?.title, onClose, onStartImplementation, openAgent, paseo, updateCachedWorkflow, workspaceId, runAction, t]);

  const syncToDevAction = useCallback(async () => {
    if (!entry.slug || !activeBaseline) return;
    await runAction("sync", async () => {
      const result = await syncRevisionToDevRpc(callRpc, {
        workspaceId,
        slug: entry.slug,
        baselineVersion: activeBaseline,
        ...(agentId ? { targetAgentId: agentId } : {}),
      });
      queryClient.setQueryData<DesignView>([...designKey], previous => previous && previous.slug === entry.slug ? {
        ...previous,
        workflow: result.workflow,
        devAgents: previous.devAgents.map(agent => agent.agentId === result.syncedAgentId ? { ...agent, syncedVersion: activeBaseline } : agent),
      } : previous);
      setConfirm(null);
      setNotice(t("syncedToast"));
      if (onClose) onClose();
    });
  }, [activeBaseline, agentId, callRpc, designKey, entry.slug, onClose, queryClient, runAction, t, updateCachedWorkflow, workspaceId]);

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
      const workflowNext = await discardRevisionRpc(callRpc, { workspaceId, slug: entry.slug });
      updateCachedWorkflow(entry.slug, workflowNext);
      setConfirm(null);
      setNotice(t("discardedToast"));
    });
  }, [callRpc, entry.slug, runAction, t, updateCachedWorkflow, workspaceId]);

  const copyUrl = useCallback(async (url: string): Promise<boolean> => {
    try {
      if (typeof copyText === "function") {
        await copyText(url);
        return true;
      }
    } catch { /* fall through to browser clipboard */ }
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        return true;
      }
    } catch { /* clipboard unavailable */ }
    return false;
  }, []);

  const openShareUrl = useCallback(async (url: string) => {
    try {
      await openExternalLink(url);
    } catch {
      await copyUrl(url);
    }
  }, [copyUrl]);

  const publishAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    await runAction("publish", async () => {
      const result = await publishDesignRpc(callRpc, { workspaceId, slug: entry.slug, title: manifest.title });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      const copied = await copyUrl(result.url);
      setPublishedUrl(result.url);
      setPublishedDemoUrl(result.demoUrl ?? null);
      setNotice(copied ? t("publishedCopied", { url: result.url }) : t("published", { url: result.url }));
      toast?.show(copied ? t("publishedCopiedToast") : t("published", { url: result.url }), { variant: "success" });
    });
  }, [callRpc, copyUrl, entry.slug, manifest, queryClient, runAction, t, toast, workspaceId]);

  const publishDemoLinkAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    await runAction("publish-demo", async () => {
      const result = await publishDesignRpc(callRpc, { workspaceId, slug: entry.slug, title: manifest.title });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "report", "exports"] });
      const demoLink = result.demoUrl ?? result.url;
      const copied = await copyUrl(demoLink);
      setPublishedUrl(result.url);
      setPublishedDemoUrl(demoLink);
      setNotice(copied ? t("demoLinkCopied", { url: demoLink }) : t("published", { url: demoLink }));
      toast?.show(copied ? t("demoLinkCopiedToast") : t("published", { url: demoLink }), { variant: "success" });
    });
  }, [callRpc, copyUrl, entry.slug, manifest, queryClient, runAction, t, toast, workspaceId]);

  const runGateAction = useCallback(async (attachReport = false) => {
    if (!entry.slug || !manifest) return;
    await runAction(attachReport ? "gate-attach" : "gate", async () => {
      const result = await callRpc(runDesignGate, {
        workspaceId,
        slug: entry.slug,
        includeExternalUiGate: true,
        attachReport,
      }) as RunDesignGateOutput;
      setGateResult(result);
      setGateOpen(true);
      if (attachReport && result.reportId) {
        await query.refetch();
        toast?.show(t("gateReportAttached"), { variant: "success" });
      }
    });
  }, [callRpc, entry.slug, manifest, query, runAction, t, toast, workspaceId]);

  const startImplementationAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    if (!onStartImplementation) {
      setActionError(t("startImplementationUnavailable"));
      return;
    }
    await runAction("start", async () => {
      const prompt = await handoffDesignRpc(callRpc, { workspaceId, slug: entry.slug });
      const via = await onStartImplementation({ slug: entry.slug, title: manifest.title, prompt });
      setNotice(t(via === "chat" ? "implementationChatStartedToast" : "implementationStartedToast"));
      if (via === "chat") {
        if (onClose) onClose();
        else if (openAgent && agentId) openAgent(agentId);
      }
    });
  }, [agentId, callRpc, entry.slug, manifest, onClose, onStartImplementation, openAgent, runAction, t, workspaceId]);

  const addCommentInPlace = useCallback(async (_artboardId: string, body: string, anchor: Anchor): Promise<Comment> => {
    const result = await callRpc(addComment, { workspaceId, slug: entry.slug, body, anchor }) as { comment: Comment };
    let nextComments: DesignView["comments"] | null = null;
    queryClient.setQueryData<DesignView>([...designKey], previous => {
      if (!previous) return previous;
      nextComments = [...previous.comments, result.comment];
      return { ...previous, comments: nextComments };
    });
    if (nextComments) canvasHandleRef?.current?.syncComments?.(nextComments);
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library"] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design"] });
    return result.comment;
  }, [callRpc, canvasHandleRef, designKey, entry.slug, queryClient, workspaceId]);

  const updateCommentInPlace = useCallback(async (id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment> => {
    const result = await callRpc(updateComment, { workspaceId, slug: entry.slug, id, ...patch }) as { comment: Comment };
    let nextComments: DesignView["comments"] | null = null;
    queryClient.setQueryData<DesignView>([...designKey], previous => {
      if (!previous) return previous;
      nextComments = previous.comments.map(comment => (comment.id === result.comment.id ? result.comment : comment));
      return { ...previous, comments: nextComments };
    });
    if (nextComments) canvasHandleRef?.current?.syncComments?.(nextComments);
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library"] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design"] });
    return result.comment;
  }, [callRpc, canvasHandleRef, designKey, entry.slug, queryClient, workspaceId]);

  const deleteCommentInPlace = useCallback(async (id: string): Promise<void> => {
    await callRpc(deleteComment, { workspaceId, slug: entry.slug, id });
    let nextComments: DesignView["comments"] | null = null;
    queryClient.setQueryData<DesignView>([...designKey], previous => {
      if (!previous) return previous;
      nextComments = previous.comments.filter(comment => comment.id !== id);
      return { ...previous, comments: nextComments };
    });
    if (nextComments) canvasHandleRef?.current?.syncComments?.(nextComments);
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design-library"] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "design"] });
  }, [callRpc, canvasHandleRef, designKey, entry.slug, queryClient, workspaceId]);

  const mutateComment = useCallback(async (id: string, action: "resolve" | "reopen" | "delete") => {
    if (!entry.slug) return;
    await runAction(`comment:${id}`, async () => {
      let nextComments: DesignView["comments"] | null = null;
      if (action === "delete") {
        await callRpc(deleteComment, { workspaceId, slug: entry.slug, id });
        queryClient.setQueryData<DesignView>([...designKey], previous => {
          if (!previous) return previous;
          nextComments = previous.comments.filter(comment => comment.id !== id);
          return { ...previous, comments: nextComments };
        });
      } else {
        const result = await callRpc(updateComment, { workspaceId, slug: entry.slug, id, status: action === "resolve" ? "resolved" : "pending" });
        queryClient.setQueryData<DesignView>([...designKey], previous => {
          if (!previous) return previous;
          nextComments = previous.comments.map(comment => (comment.id === result.comment.id ? result.comment : comment));
          return { ...previous, comments: nextComments };
        });
      }
      if (nextComments) canvasHandleRef?.current?.syncComments?.(nextComments);
    });
  }, [callRpc, canvasHandleRef, designKey, entry.slug, queryClient, runAction, workspaceId]);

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
          queryClient.setQueryData<DesignView>([...designKey], previous => previous ? { ...previous, tweakValues: result.values } : previous);
        } catch (failure) {
          setActionError(t("actionFailed", { error: describeError(failure) }));
          break;
        }
      }
      refreshCaches();
    } finally {
      tweakInFlight.current = false;
    }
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
      const sentIds = pendingComments.map(comment => comment.id);
      await sendToAgent(commentsPrompt(entry.slug, view.manifest!, pendingComments, view.directory));
      await callRpc(markCommentsSent, { workspaceId, slug: entry.slug, ids: sentIds });
      const sentSet = new Set(sentIds);
      let nextComments: DesignView["comments"] | null = null;
      queryClient.setQueryData<DesignView>([...designKey], previous => {
        if (!previous) return previous;
        nextComments = previous.comments.map(comment => (sentSet.has(comment.id) ? { ...comment, status: "sent" as const } : comment));
        return { ...previous, comments: nextComments };
      });
      if (nextComments) canvasHandleRef?.current?.syncComments?.(nextComments);
      setNotice(t("sent", { count: sentIds.length }));
    });
  }, [callRpc, canvasHandleRef, designKey, entry.slug, pendingComments, queryClient, runAction, sendToAgent, t, view, workspaceId]);

  const askAgentDraft = useCallback(async () => {
    if (!entry.slug || !manifest || actionBusy) return;
    if (!entry.agentId) {
      setNotice(null);
      setActionError(t("starterNoAgent"));
      return;
    }
    setActionBusy("draft");
    setActionError(null);
    setNotice(null);
    setPublishedUrl(null);
    try {
      await sendAgentQueued(paseo, entry.agentId, starterDraftPrompt(manifest.title, entry.slug));
      setNotice(t("starterDraftSent"));
    } catch (failure) {
      setActionError(t("starterDraftFailed", { error: describeError(failure) }));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, entry.agentId, entry.slug, manifest, paseo, t]);

  const openDevPage = () => {
    const first = view?.devAgents[0];
    if (first && openAgent) openAgent(first.agentId);
    else setActionError(t("openDevPageFailed"));
  };

  const showCanvas = mode.kind === "board" && !baselineVersion;
  const selectedReport = mode.kind === "report" ? view?.reports.find(report => report.id === mode.id) ?? null : null;

  // Mount the 2D canvas (and its N artboard iframes) only while the whiteboard stage is actually active;
  // leaving for overview/present/report or a historical snapshot destroys it immediately to free Renderer RAM.
  useEffect(() => {
    onCanvasActiveChange?.(showCanvas);
    return () => { onCanvasActiveChange?.(false); };
  }, [showCanvas, onCanvasActiveChange]);

  // Push updated DesignView snapshots from our single 4s version poll into the mounted whiteboard handle.
  useEffect(() => {
    if (!showCanvas || !view || canvasStatus?.state !== "ready") return;
    canvasHandleRef?.current?.syncDesign?.(view);
  }, [showCanvas, view, canvasStatus?.state, canvasHandleRef]);

  const openBoard = (artboardId: string | null = null) => {
    setBaselineVersion(null);
    setSelectedArtboard(artboardId);
    if (artboardId) setBoardFocusSeq(seq => seq + 1);
    setMode({ kind: "board" });
  };
  const openPresent = (artboardId: string | null = null) => {
    setBaselineVersion(null);
    const firstId = artboardId ?? selectedArtboard ?? displayedView?.artboards[0]?.id ?? null;
    setSelectedArtboard(firstId);
    if (artboardId) setPresentFocusSeq(seq => seq + 1);
    setMode({ kind: "present" });
  };
  const openDemo = (artboardId: string | null = null) => {
    setBaselineVersion(null);
    setDrawerOpen(false);
    setGateOpen(false);
    if (artboardId) setSelectedArtboard(artboardId);
    setMode({ kind: "demo" });
  };
  const selectCatalogArtboard = (artboardId: string) => {
    if (mode.kind === "present" && !baselineVersion) {
      setSelectedArtboard(artboardId);
      setPresentFocusSeq(seq => seq + 1);
      return;
    }
    openBoard(artboardId);
  };
  const openOverview = () => {
    setBaselineVersion(null);
    setMode({ kind: "overview" });
  };
  const openReport = (reportId: string) => {
    setBaselineVersion(null);
    setMode({ kind: "report", id: reportId });
  };

  const primary = (() => {
    if (isReadOnly || !manifest) return { key: "share", label: t("actionShare"), disabled: actionBusy !== null, onPress: () => void publishAction() };
    if (workflow?.state === "drafting" && starter) {
      return { key: "ask-agent-draft", label: t("actionAskAgentDraft"), disabled: actionBusy !== null, onPress: () => void askAgentDraft() };
    }
    if (workflow?.state === "drafting" || workflow?.state === "in_review") {
      return { key: "confirm-design", label: t("actionConfirmDesign"), disabled: actionBusy !== null, onPress: () => { setActionError(null); setConfirm("approve"); } };
    }
    if (workflow?.state === "revising") {
      return { key: "confirm-revision", label: t("actionConfirmRevision"), disabled: actionBusy !== null, onPress: () => { setActionError(null); setConfirm("approve"); } };
    }
    if (workflow?.state === "delivered") {
      return { key: "share", label: t("actionShare"), disabled: actionBusy !== null, onPress: () => void publishAction() };
    }
    if ((view?.devAgents.length ?? 0) === 0) {
      return { key: "start-implementation", label: t("actionStartImplementation"), disabled: actionBusy !== null, onPress: () => void startImplementationAction() };
    }
    if (needsSync) {
      return { key: "sync-dev", label: t("actionSyncToDev"), disabled: actionBusy !== null, onPress: () => { setActionError(null); setConfirm("sync"); } };
    }
    return { key: "open-dev", label: t("actionOpenDevPage"), disabled: false, onPress: openDevPage };
  })();

  const statusLabel = (() => {
    if (isReadOnly) return activeBaseline ? `${t("statusArchived")} · ${activeBaseline}` : t("statusArchived");
    if (!workflow) return null;
    if (workflow.state === "drafting") return t("statusDraft");
    if (workflow.state === "in_review") return t("statusInReview");
    if (workflow.state === "revising") return t("statusRevising", { version: workflow.workingVersion });
    if (workflow.state === "delivered") return t("statusDelivered", { version: workflow.activeBaseline ?? workflow.workingVersion });
    if (workflow.state === "implementing") return t("statusImplementing", { version: workflow.activeBaseline ?? workflow.workingVersion });
    return t("statusApproved", { version: workflow.activeBaseline ?? workflow.workingVersion });
  })();

  const baselineLabel = (() => {
    if (baselineVersion) {
      if (isRevisionSnapshotId(baselineVersion)) {
        return t("desktopViewingRevision", { round: activeRevisionRound?.round ?? 1 });
      }
      return t("desktopViewingBaseline", { version: baselineVersion });
    }
    if (!workflow) return "";
    if (workflow.state === "approved" || workflow.state === "implementing" || workflow.state === "delivered") {
      return t("desktopCurrentBaseline", { version: workflow.activeBaseline ?? workflow.workingVersion });
    }
    if (workflow.state === "revising") return t("desktopWorkingRevision", { version: workflow.workingVersion });
    if (workflow.state === "in_review") return t("desktopWorkingReview", { version: workflow.workingVersion });
    return t("desktopWorkingDraft", { version: workflow.workingVersion });
  })();

  const confirmTitle = confirm === "sync" ? t("syncTitle", { version: activeBaseline ?? workingVersion })
    : confirm === "discard" ? t("discardTitle")
      : workflow?.state === "revising" ? t("confirmRevisionTitle", { version: workingVersion })
        : t("confirmDesignTitle", { version: workingVersion });

  const reportKindLabel = (kind: AttachedReportMeta["kind"]) => kind === "research" ? t("reportKind_research")
    : kind === "review" ? t("reportKind_review")
      : kind === "verify" ? t("reportKind_verify")
        : t("reportKind_note");

  const confirmCard = confirm ? (
    <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", zIndex: 20, backgroundColor: "rgba(0,0,0,0.45)" }}>
      <Pressable testID="confirm-backdrop" accessibilityRole="button" accessibilityLabel={t("cancel")}
        onPress={() => { setConfirm(null); setActionError(null); }}
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }} />
      <View style={{ width: 420, maxWidth: "92%", padding: 16, gap: 10, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text style={{ color: colors.foreground, fontSize: FONT.title, fontWeight: "600" }}>{confirmTitle}</Text>
        {confirm === "approve" ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 19 }}>{t("confirmDesignBody")}</Text>
          {blockingDecisions.length > 0 ? <View style={{ gap: 4, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: warning, backgroundColor: colors.surface0 }}>
            <Text style={{ color: warning, fontSize: FONT.small, fontWeight: "600" }}>{t("blockingDecisionsTitle", { count: blockingDecisions.length })}</Text>
            {blockingDecisions.map(decision => <Text key={decision.id} style={{ color: colors.foreground, fontSize: FONT.small }}>{`${decision.id} · ${decision.title}`}</Text>)}
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta }}>{t("blockingDecisionsHint")}</Text>
          </View> : null}
        </> : null}
        {confirm === "sync" ? <>
          <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 19 }}>{t("syncBody")}</Text>
          <View style={{ gap: 4, padding: 8, borderRadius: 8, backgroundColor: colors.surface0 }}>
            {(activeBaselineRecord?.changes ?? []).length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("syncNoChanges")}</Text>
              : (activeBaselineRecord?.changes ?? []).map((change, index) => <Text key={index} style={{ color: colors.foreground, fontSize: FONT.meta }}>{`${change.summary}`}</Text>)}
          </View>
        </> : null}
        {confirm === "discard" ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 19 }}>{t("discardBody", { version: activeBaseline ?? "-" })}</Text> : null}
        {actionError ? <Text style={{ color: danger, fontSize: FONT.meta }}>{actionError}</Text> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: 8 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} disabled={actionBusy !== null}
            onPress={() => { setConfirm(null); setActionError(null); }}
            style={{ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("cancel")}</Text>
          </Pressable>
          {confirm === "approve" && blockingDecisions.length > 0 ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t("goResolveDecisions")} disabled={actionBusy !== null}
              onPress={() => { setConfirm(null); setActionError(null); openOverview(); }}
              style={{ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
              <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "500" }}>{t("goResolveDecisions")}</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button"
            accessibilityLabel={confirm === "approve" ? blockingDecisions.length > 0 ? t("acceptRecommendedAndConfirm") : t("confirm") : confirm === "sync" ? t("syncConfirm") : t("discardConfirm")}
            disabled={actionBusy !== null}
            onPress={() => {
              if (confirm === "approve") void approveAction(blockingDecisions.length > 0);
              else if (confirm === "sync") void syncToDevAction();
              else void discardRevisionAction();
            }}
            style={{ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, backgroundColor: confirm === "discard" ? danger : colors.accent, opacity: actionBusy ? 0.5 : 1 }}>
            <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>
              {confirm === "approve" ? blockingDecisions.length > 0 ? t("acceptRecommendedAndConfirm") : t("confirm") : confirm === "sync" ? t("syncConfirm") : t("discardConfirm")}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  ) : null;

  const navRow = (
    key: string,
    label: string,
    active: boolean,
    onPress: () => void,
    options?: {
      displayLabel?: string;
      leading?: ReactNode;
      trailing?: ReactNode;
      compact?: boolean;
    },
  ) => (
    <Pressable key={key} accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={({ pressed }) => ({
        position: "relative" as never,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: options?.compact ? 30 : 34,
        paddingHorizontal: 10,
        paddingVertical: options?.compact ? 4 : 6,
        borderRadius: 8,
        backgroundColor: active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
      })}>
      {active ? <View style={{ position: "absolute" as never, left: 2, width: 3, height: 14, borderRadius: 2, backgroundColor: accentMark }} /> : null}
      {options?.leading}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: active ? colors.foreground : colors.foreground, fontSize: FONT.small, fontWeight: active ? "600" : "400" }}>
        {options?.displayLabel ?? label}
      </Text>
      {options?.trailing}
    </Pressable>
  );
  const chapterIndex = (num: string, active: boolean) => (
    <Text style={{ width: 18, color: active ? accentText : muted, fontSize: FONT.meta, fontWeight: active ? "700" : "600", fontVariant: ["tabular-nums"] }}>
      {num}
    </Text>
  );
  const countBadge = (count: number, tone: "warning" | "neutral" = "neutral") => count > 0
    ? <View style={{ minWidth: 20, height: 18, paddingHorizontal: 6, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: tone === "warning" ? toneColor(theme, "warning", "soft") : colors.surface2 }}>
      <Text style={{ color: tone === "warning" ? toneColor(theme, "warning", "text") : muted, fontSize: FONT.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{count}</Text>
    </View>
    : null;
  const commentBadge = (count: number) => count > 0
    ? <View style={{ height: 18, paddingHorizontal: 5, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, "warning", "soft") }}>
      <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopCommentBadge", { count })}</Text>
    </View>
    : null;
  const markBadge = (kind: "added" | "modified" | "deprecated") => {
    const tone = kind === "added" ? "success" : kind === "deprecated" ? "danger" : "info";
    return <View key={kind} style={{ height: 18, paddingHorizontal: 5, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, tone, "soft"), borderWidth: 1, borderColor: toneColor(theme, tone, "line") }}>
      <Text style={{ color: toneColor(theme, tone, "text"), fontSize: FONT.meta, fontWeight: "600" }}>{t(changeMarkKey(kind))}</Text>
    </View>;
  };

  const statusTone = isReadOnly ? "neutral" : workflow?.state === "in_review" ? "warning" : workflow?.state === "approved" || workflow?.state === "delivered" ? "success" : "accent";
  const totalArtboards = displayedView?.artboards.length ?? 0;
  const reports = view?.reports ?? [];
  const topBarPadding = needsMacTrafficLightPadding(fullscreen) ? { paddingLeft: 80, paddingRight: 14 } : { paddingHorizontal: 14 };

  const exportZipAction = async () => {
    if (!manifest || actionBusy) return;
    setActionError(null);
    setActionBusy("export");
    try {
      const result = await callRpc(exportDesign, { workspaceId, slug: entry.slug }) as { fileName: string; base64: string };
      if (downloadZipBase64(result.fileName, result.base64)) {
        toast?.show(t("designExported", { file: result.fileName }), { variant: "success" });
      }
    } catch (error) {
      setActionError(t("actionFailed", { error: describeError(error) }));
    } finally {
      setActionBusy(null);
    }
  };

  const moreItems = [
    {
      key: "refresh",
      label: t("menuRefresh"),
      icon: "RefreshCw" as const,
      danger: false,
      disabled: actionBusy !== null,
      onPress: () => { refreshCaches(); void query.refetch(); },
    },
    ...(manifest && canPickFiles ? [{
      key: "export-zip",
      label: t("deliverExportZip"),
      icon: "Download" as const,
      danger: false,
      disabled: actionBusy !== null,
      onPress: () => { void exportZipAction(); },
    }] : []),
    ...(onRenameDesign ? [{
      key: "rename",
      label: t("renameDesign"),
      icon: "Pencil" as const,
      danger: false,
      disabled: false,
      onPress: onRenameDesign,
    }] : []),
    ...(!isReadOnly && (workflow?.state === "approved" || workflow?.state === "implementing" || workflow?.state === "delivered") ? [{
      key: "start-revision",
      label: t("desktopStartRevision"),
      icon: "GitBranch" as const,
      danger: false,
      disabled: actionBusy !== null,
      onPress: () => { void startRevisionAction(); },
    }] : []),
    ...(!isReadOnly && workflow?.state === "revising" ? [{
      key: "discard-revision",
      label: t("menuDiscardRevision"),
      icon: "RotateCcw" as const,
      danger: true,
      disabled: actionBusy !== null,
      onPress: () => { setActionError(null); setConfirm("discard"); },
    }] : []),
  ];

  const menuOpen = baselineMenuOpen || (moreOpen && moreItems.length > 0);
  const closeMenus = () => { setBaselineMenuOpen(false); setMoreOpen(false); };
  const dropdownShadow = { boxShadow: "0px 12px 32px rgba(15, 23, 42, 0.18)" } as object;
  const webScrollY = { overflowY: "auto", overflowX: "hidden" } as object;

  return (
    <View style={{ flex: 1, minHeight: 0, position: "relative" as never, backgroundColor: colors.surface0 }}>
      {menuOpen ? <Pressable testID="topbar-menu-backdrop" accessibilityRole="button" accessibilityLabel={t("close")} onPress={closeMenus}
        style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 45 }} /> : null}
      <View style={{ position: "relative" as never, zIndex: 50, overflow: "visible" as never, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 50, ...topBarPadding, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
        <Icon name="Palette" size={16} color={accentMark} />
        <Text numberOfLines={1} style={{ flexShrink: 1, maxWidth: 400, color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{manifest?.title ?? entry.title ?? t("panelTitle")}</Text>
        {statusLabel ? <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 9, backgroundColor: toneColor(theme, statusTone, "soft"), borderWidth: 1, borderColor: toneColor(theme, statusTone, "line") }}>
          <Text style={{ color: toneColor(theme, statusTone, "text"), fontSize: FONT.meta, fontWeight: "600" }}>{statusLabel}</Text>
        </View> : null}
        {workflow ? <View style={{ position: "relative" as never, zIndex: baselineMenuOpen ? 60 : 1 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("desktopBaselinePicker")} onPress={() => { setMoreOpen(false); setBaselineMenuOpen(value => !value); }}
            style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 30, paddingHorizontal: 8, borderRadius: 8, borderWidth: 1, borderColor: baselineVersion || baselineMenuOpen ? colors.accent : colors.border, backgroundColor: colors.surface0 }}>
            <Text numberOfLines={1} style={{ color: baselineVersion ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{baselineLabel}</Text>
            <Text style={{ color: muted, fontSize: FONT.meta }}>▾</Text>
          </Pressable>
          {baselineMenuOpen ? <View testID="baseline-dropdown" style={{ position: "absolute" as never, top: 36, left: 0, minWidth: 248, padding: 6, gap: 2, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, zIndex: 60, ...dropdownShadow }}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}
              onPress={() => { setBaselineVersion(null); setBaselineMenuOpen(false); }}
              style={{ paddingHorizontal: 10, minHeight: 32, justifyContent: "center", borderRadius: 6, backgroundColor: baselineVersion === null ? colors.surface2 : "transparent" }}>
              <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: baselineVersion === null ? "600" : "400" }}>{t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}</Text>
            </Pressable>
            {[...workflow.baselines].reverse().map(baseline => (
              <Pressable key={baseline.version} accessibilityRole="button" accessibilityLabel={t("desktopBaselineOption", { version: baseline.version })}
                onPress={() => { setBaselineVersion(baseline.version); setBaselineMenuOpen(false); }}
                style={{ paddingHorizontal: 10, minHeight: 32, justifyContent: "center", borderRadius: 6, backgroundColor: baselineVersion === baseline.version ? colors.surface2 : "transparent" }}>
                <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: baselineVersion === baseline.version ? "600" : "400" }}>{t("desktopBaselineOption", { version: baseline.version })}</Text>
              </Pressable>
            ))}
            {snapshotRounds.length > 0 ? <>
              <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 4, marginHorizontal: 6 }} />
              <Text style={{ paddingHorizontal: 10, paddingVertical: 2, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopBaselineRevisionsHeading")}</Text>
              {snapshotRounds.slice(0, 6).map(round => {
                const snapId = round.snapshot!.id;
                const optionLabel = t("desktopRevisionOption", { round: round.round, time: formatShortTime(round.at) });
                return (
                  <Pressable key={snapId} accessibilityRole="button" accessibilityLabel={optionLabel}
                    onPress={() => { setBaselineVersion(snapId); setMode({ kind: "present" }); setBaselineMenuOpen(false); }}
                    style={{ paddingHorizontal: 10, minHeight: 32, justifyContent: "center", borderRadius: 6, backgroundColor: baselineVersion === snapId ? colors.surface2 : "transparent" }}>
                    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: baselineVersion === snapId ? "600" : "400" }}>{optionLabel}</Text>
                  </Pressable>
                );
              })}
            </> : null}
          </View> : null}
        </View> : null}
        <View style={{ flex: 1 }} />
        {actionBusy ? <Text style={{ color: muted, fontSize: FONT.meta }}>{t("loading")}</Text> : null}
        <Pressable accessibilityRole="button" accessibilityLabel={t("desktopDemoShort")}
          disabled={!displayedView || totalArtboards === 0}
          onPress={() => { closeMenus(); if (mode.kind === "demo") openPresent(selectedArtboard); else openDemo(selectedArtboard); }}
          style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30, paddingHorizontal: 9, borderRadius: 8, borderWidth: 1,
            borderColor: mode.kind === "demo" ? toneColor(theme, "accent", "line") : colors.border,
            backgroundColor: mode.kind === "demo" ? toneColor(theme, "accent", "soft") : colors.surface1,
            opacity: !displayedView || totalArtboards === 0 ? 0.45 : 1 }}>
          <Icon name="Play" size={13} color={mode.kind === "demo" ? accentMark : colors.foregroundMuted} />
          <Text style={{ color: mode.kind === "demo" ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopDemoShort")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("desktopGateShort")}
          disabled={!manifest || actionBusy !== null}
          onPress={() => { closeMenus(); if (gateResult && gateOpen) { setGateOpen(false); } else { void runGateAction(false); } }}
          style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30, paddingHorizontal: 9, borderRadius: 8, borderWidth: 1,
            borderColor: gateOpen ? toneColor(theme, gateResult?.passed === false ? "danger" : "accent", "line") : colors.border,
            backgroundColor: gateOpen ? toneColor(theme, gateResult?.passed === false ? "danger" : "accent", "soft") : colors.surface1,
            opacity: !manifest || actionBusy !== null ? 0.5 : 1 }}>
          <Icon name="ShieldCheck" size={14} color={gateResult ? (gateResult.passed ? success : danger) : colors.foregroundMuted} />
          <Text style={{ color: gateResult && !gateResult.passed ? danger : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopGateShort")}</Text>
          {gateResult ? (
            <View style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, alignItems: "center", justifyContent: "center",
              backgroundColor: gateResult.passed ? toneColor(theme, "success", "soft") : toneColor(theme, "danger", "soft") }}>
              <Text style={{ color: gateResult.passed ? success : danger, fontSize: FONT.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                {gateResult.passed ? (gateResult.warnings > 0 ? String(gateResult.warnings) : "✓") : String(gateResult.errors)}
              </Text>
            </View>
          ) : null}
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("desktopPresentShort")}
          onPress={() => { closeMenus(); if (mode.kind === "present") openBoard(selectedArtboard); else openPresent(); }}
          style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30, paddingHorizontal: 9, borderRadius: 8, borderWidth: 1,
            borderColor: mode.kind === "present" ? toneColor(theme, "accent", "line") : colors.border,
            backgroundColor: mode.kind === "present" ? toneColor(theme, "accent", "soft") : colors.surface1 }}>
          <Icon name="Presentation" size={14} color={mode.kind === "present" ? accentMark : colors.foregroundMuted} />
          <Text style={{ color: mode.kind === "present" ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopPresentShort")}</Text>
        </Pressable>
        {!isReadOnly && workflow?.state === "drafting" && starter ? <Pressable accessibilityRole="button" accessibilityLabel={t("actionConfirmDesign")} disabled={actionBusy !== null} onPress={() => { closeMenus(); setActionError(null); setConfirm("approve"); }}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, opacity: actionBusy ? 0.5 : 1 }}>
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("actionConfirmDesign")}</Text>
        </Pressable> : null}
        <Pressable accessibilityRole="button" accessibilityLabel={t("desktopDrawerToggle")} onPress={() => { closeMenus(); setDrawerOpen(value => !value); }}
          style={{ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 30, paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: drawerOpen ? colors.accent : colors.border, backgroundColor: drawerOpen ? colors.surface2 : colors.surface1 }}>
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopDrawerToggle")}</Text>
          {countBadge(openComments.length, "warning")}
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("desktopShare")} disabled={!manifest || actionBusy !== null} onPress={() => { closeMenus(); void publishAction(); }}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, opacity: manifest ? 1 : 0.5 }}>
          <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopShare")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={primary.label} disabled={primary.disabled || !workflow} onPress={() => { closeMenus(); primary.onPress(); }}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 12, borderRadius: 8, backgroundColor: colors.accent, opacity: primary.disabled || !workflow ? 0.5 : 1 }}>
          <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{primary.label}</Text>
        </Pressable>
        {moreItems.length > 0 ? <View style={{ position: "relative" as never, zIndex: moreOpen ? 60 : 1 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("more")} onPress={() => { setBaselineMenuOpen(false); setMoreOpen(value => !value); }}
            style={{ minHeight: 30, minWidth: 30, alignItems: "center", justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: moreOpen ? colors.accent : colors.border, backgroundColor: colors.surface1 }}>
            <Icon name="MoreHorizontal" size={16} color={colors.foregroundMuted} />
          </Pressable>
          {moreOpen ? <View testID="more-dropdown" style={{ position: "absolute" as never, top: 36, right: 0, minWidth: 192, padding: 6, gap: 2, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, zIndex: 60, ...dropdownShadow }}>
            {moreItems.map(item => (
              <Pressable key={item.key} accessibilityRole="button" accessibilityLabel={item.label} disabled={item.disabled}
                onPress={() => { setMoreOpen(false); item.onPress(); }}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, minHeight: 34, borderRadius: 7, backgroundColor: pressed ? colors.surface2 : "transparent", opacity: item.disabled ? 0.5 : 1 })}>
                <Icon name={item.icon} size={14} color={item.danger ? danger : muted} />
                <Text style={{ color: item.danger ? danger : colors.foreground, fontSize: FONT.small, fontWeight: "500" }}>{item.label}</Text>
              </Pressable>
            ))}
          </View> : null}
        </View> : null}
        {onToggleFullscreen || onClose ? <>
          <View style={{ width: 1, height: 18, backgroundColor: colors.border }} />
          {onToggleFullscreen ? <Pressable accessibilityRole="button" accessibilityLabel={fullscreen ? t("desktopExitFullscreen") : t("desktopFullscreen")} onPress={onToggleFullscreen}
            style={({ pressed }) => ({ width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
            <Icon name={fullscreen ? "Minimize2" : "Maximize2"} size={15} color={colors.foregroundMuted} />
          </Pressable> : null}
          {onClose ? <Pressable accessibilityRole="button" accessibilityLabel={t("close")} onPress={onClose}
            style={({ pressed }) => ({ width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
            <Icon name="X" size={16} color={colors.foregroundMuted} />
          </Pressable> : null}
        </> : null}
      </View>

      {notice || actionError ? <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingHorizontal: 12, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text selectable style={{ flex: 1, minWidth: 180, color: actionError ? danger : colors.foreground, fontSize: FONT.meta }}>{actionError ?? notice}</Text>
        {!actionError && publishedUrl ? <>
          <Pressable accessibilityRole="button" accessibilityLabel={t("copyReportLink")}
            onPress={() => { void copyUrl(publishedUrl).then(ok => { if (ok) toast?.show(t("publishedCopiedToast"), { variant: "success" }); }); }}
            style={{ minHeight: 24, justifyContent: "center", paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
            <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("copyReportLink")}</Text>
          </Pressable>
          {publishedDemoUrl ? (
            <Pressable accessibilityRole="button" accessibilityLabel={t("demoCopyLink")}
              onPress={() => { void copyUrl(publishedDemoUrl).then(ok => { if (ok) toast?.show(t("demoLinkCopiedToast"), { variant: "success" }); }); }}
              style={{ minHeight: 24, justifyContent: "center", paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: toneColor(theme, "accent", "line"), backgroundColor: toneColor(theme, "accent", "soft") }}>
              <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("demoCopyLink")}</Text>
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel={t("openReportLink")}
            onPress={() => void openShareUrl(publishedUrl)}
            style={{ minHeight: 24, justifyContent: "center", paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
            <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("openReportLink")}</Text>
          </Pressable>
        </> : null}
        <Pressable accessibilityRole="button" accessibilityLabel={t("close")} onPress={() => { setNotice(null); setPublishedUrl(null); setPublishedDemoUrl(null); setActionError(null); }}><Text style={{ color: muted, fontSize: FONT.meta }}>×</Text></Pressable>
      </View> : null}

      {gateOpen && gateResult && mode.kind !== "demo" ? (
        <View testID="desktop-gate-bar" style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 8, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999,
              backgroundColor: gateResult.passed ? toneColor(theme, "success", "soft") : toneColor(theme, "danger", "soft"),
              borderWidth: 1, borderColor: gateResult.passed ? toneColor(theme, "success", "line") : toneColor(theme, "danger", "line") }}>
              <Text style={{ color: gateResult.passed ? success : danger, fontSize: FONT.meta, fontWeight: "700" }}>
                {gateResult.summary || t("gateCleanSummary")}
              </Text>
            </View>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 160, color: muted, fontSize: FONT.meta }}>
              {gateResult.externalUiGate.message}
            </Text>
            {!isReadOnly ? (
              <Pressable accessibilityRole="button" accessibilityLabel={t("gateAttachReport")} disabled={actionBusy !== null}
                onPress={() => void runGateAction(true)}
                style={{ minHeight: 26, paddingHorizontal: 9, justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, opacity: actionBusy ? 0.5 : 1 }}>
                <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("gateAttachReport")}</Text>
              </Pressable>
            ) : null}
            {gateResult.reportId ? (
              <Pressable accessibilityRole="button" accessibilityLabel={t("gateViewReport")}
                onPress={() => { setGateOpen(false); openReport(gateResult.reportId!); }}
                style={{ minHeight: 26, paddingHorizontal: 9, justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("gateViewReport")}</Text>
              </Pressable>
            ) : null}
            <Pressable accessibilityRole="button" accessibilityLabel={t("close")} onPress={() => setGateOpen(false)}
              style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: muted, fontSize: FONT.body }}>×</Text>
            </Pressable>
          </View>
          {gateResult.issues.length > 0 ? (
            <View style={{ maxHeight: 150, gap: 4, ...webScrollY }}>
              {gateResult.issues.slice(0, 10).map((issue, idx) => (
                <View key={`${issue.code}-${idx}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 3 }}>
                  <Text style={{ color: issue.severity === "error" ? danger : warning, fontSize: FONT.meta, fontWeight: "700", minWidth: 36 }}>
                    {issue.severity === "error" ? "ERR" : "WARN"}
                  </Text>
                  <Text style={{ color: muted, fontSize: FONT.meta, fontFamily: "monospace" as never }}>
                    {[issue.artboardId, issue.code].filter(Boolean).join(" · ")}
                  </Text>
                  <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.meta }}>{issue.message}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {mode.kind === "demo" && displayedView && !baselineVersion ? (
        <DesktopDemo
          theme={theme}
          view={displayedView}
          t={t}
          initialArtboardId={selectedArtboard}
          busy={actionBusy === "publish-demo"}
          onCopyDemoLink={() => void publishDemoLinkAction()}
          onExit={() => setMode({ kind: "present" })}
        />
      ) : (
      <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
        <View style={{ width: leftOpen ? 268 : 44, borderRightWidth: 1, borderRightColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ height: 44, flexDirection: "row", alignItems: "center", justifyContent: leftOpen ? "space-between" : "center", paddingHorizontal: leftOpen ? 12 : 0, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            {leftOpen ? <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
              <Text style={{ color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("directoryCatalog")}</Text>
              {totalArtboards > 0 ? <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"], opacity: 0.8 }}>{t("overviewStageMeta", { count: totalArtboards })}</Text> : null}
            </View> : null}
            <Pressable accessibilityRole="button" accessibilityLabel={leftOpen ? t("desktopCollapseCatalog") : t("desktopExpandCatalog")} onPress={() => setLeftOpen(value => !value)}
              style={({ pressed }) => ({ width: 28, height: 28, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? colors.surface2 : "transparent" })}>
              <Icon name={leftOpen ? "PanelLeftClose" : "PanelLeftOpen"} size={16} color={muted} />
            </Pressable>
          </View>
          {leftOpen ? <View style={{ flex: 1, minHeight: 0, paddingHorizontal: 8, paddingVertical: 10, gap: 2, ...webScrollY }}>
            {navRow("overview", t("catalogOverview"), mode.kind === "overview" && !baselineVersion, openOverview, {
              leading: <Icon name="FileText" size={14} color={mode.kind === "overview" && !baselineVersion ? accentMark : muted} />,
              trailing: countBadge(openDecisionList.length, "warning"),
            })}
            {navRow("present", t("desktopPresentMode"), mode.kind === "present" && !baselineVersion, () => openPresent(), {
              leading: <Icon name="Presentation" size={14} color={mode.kind === "present" && !baselineVersion ? accentMark : muted} />,
            })}
            {navRow("all", t("desktopAllArtboards"), mode.kind === "board" && !baselineVersion && selectedArtboard === null, () => openBoard(null), {
              leading: <Icon name="LayoutGrid" size={14} color={mode.kind === "board" && !baselineVersion && selectedArtboard === null ? accentMark : muted} />,
            })}

            {(groups.length > 0 || other.length > 0) ? <>
              <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 8, marginHorizontal: 6 }} />
              <Text style={{ paddingHorizontal: 10, marginBottom: 4, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewStagesTitle")}</Text>
            </> : null}

            {groups.map(({ stage, artboards }) => {
              const stageParsed = splitChapterNumber(stage.title);
              const stageOnlyMarks = new Set<"added" | "modified" | "deprecated">();
              for (const change of workflow?.pendingChanges ?? []) {
                if (change.stageId === stage.id && !change.artboardId) stageOnlyMarks.add(change.kind);
              }
              if (artboards.length === 0) {
                return <View key={stage.id} style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 30, paddingHorizontal: 10, opacity: 0.45 }}>
                  {stageParsed.num ? chapterIndex(stageParsed.num, false) : null}
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: muted, fontSize: FONT.small }}>{stageParsed.label}</Text>
                </View>;
              }
              if (artboards.length === 1) {
                const artboard = artboards[0]!;
                const active = (mode.kind === "board" || mode.kind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                const artboardParsed = splitChapterNumber(artboard.title);
                const num = artboardParsed.num ?? stageParsed.num;
                const displayLabel = artboardParsed.num ? artboardParsed.label : artboard.title;
                const combinedMarks = new Set<"added" | "modified" | "deprecated">(stageOnlyMarks);
                const artboardChange = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                if (artboardChange) combinedMarks.add(artboardChange.kind);
                const artboardComments = openByArtboard.get(artboard.id) ?? 0;
                return navRow(`board:${artboard.id}`, artboard.title, active, () => selectCatalogArtboard(artboard.id), {
                  displayLabel,
                  leading: num ? chapterIndex(num, active) : <Icon name="Frame" size={13} color={active ? accentMark : muted} />,
                  trailing: (combinedMarks.size > 0 || artboardComments > 0) ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    {[...combinedMarks].map(kind => markBadge(kind))}
                    {commentBadge(artboardComments)}
                  </View> : undefined,
                });
              }
              return <View key={stage.id} style={{ gap: 2, marginTop: 8 }}>
                <Pressable accessibilityRole="button" accessibilityLabel={stage.title}
                  onPress={() => { const first = artboards[0]?.id; if (first) selectCatalogArtboard(first); else openBoard(null); }}
                  style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 26, paddingHorizontal: 10, borderRadius: 6, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
                  {stageParsed.num ? chapterIndex(stageParsed.num, false) : null}
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{stageParsed.label}</Text>
                  {[...stageOnlyMarks].map(kind => markBadge(kind))}
                  <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"], opacity: 0.75 }}>{artboards.length}</Text>
                </Pressable>
                <View style={{ marginLeft: 16, paddingLeft: 8, borderLeftWidth: 1, borderLeftColor: colors.border, gap: 2 }}>
                  {artboards.map(artboard => {
                    const active = (mode.kind === "board" || mode.kind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                    const change = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                    const artboardComments = openByArtboard.get(artboard.id) ?? 0;
                    return navRow(`board:${artboard.id}`, artboard.title, active, () => selectCatalogArtboard(artboard.id), {
                      compact: true,
                      trailing: (change || artboardComments > 0) ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        {change ? markBadge(change.kind) : null}
                        {commentBadge(artboardComments)}
                      </View> : undefined,
                    });
                  })}
                </View>
              </View>;
            })}

            {other.length > 0 ? <View style={{ gap: 2, marginTop: groups.length > 0 ? 8 : 0 }}>
              {groups.length > 0 ? <Text style={{ paddingHorizontal: 10, marginBottom: 2, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("catalogOther")}</Text> : null}
              {other.map(artboard => {
                const active = (mode.kind === "board" || mode.kind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                const change = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                const artboardComments = openByArtboard.get(artboard.id) ?? 0;
                return navRow(`other:${artboard.id}`, artboard.title, active, () => selectCatalogArtboard(artboard.id), {
                  leading: <Icon name="Frame" size={13} color={active ? accentMark : muted} />,
                  trailing: (change || artboardComments > 0) ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    {change ? markBadge(change.kind) : null}
                    {commentBadge(artboardComments)}
                  </View> : undefined,
                });
              })}
            </View> : null}

            {reports.length > 0 ? <>
              <View style={{ height: 1, backgroundColor: colors.border, marginVertical: 8, marginHorizontal: 6 }} />
              <Text style={{ paddingHorizontal: 10, marginBottom: 4, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("catalogReports", { count: reports.length })}</Text>
              {reports.map(report => {
                const active = mode.kind === "report" && !baselineVersion && mode.id === report.id;
                return navRow(`report:${report.id}`, report.title, active, () => openReport(report.id), {
                  leading: <Icon name="FileCheck2" size={14} color={active ? accentMark : muted} />,
                  trailing: <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surface2 }}>
                    <Text style={{ color: muted, fontSize: FONT.meta, fontWeight: "500" }}>{reportKindLabel(report.kind)}</Text>
                  </View>,
                });
              })}
            </> : null}
          </View> : (
            <View testID="collapsed-catalog-rail" style={{ flex: 1, minHeight: 0, alignItems: "center", paddingVertical: 8, gap: 4, ...webScrollY }}>
              {[
                { key: "rail-overview", label: t("catalogOverview"), icon: "FileText" as const, active: mode.kind === "overview" && !baselineVersion, dot: openDecisionList.length > 0, onPress: openOverview },
                { key: "rail-present", label: t("desktopPresentMode"), icon: "Presentation" as const, active: mode.kind === "present" && !baselineVersion, dot: false, onPress: () => openPresent() },
                { key: "rail-all", label: t("desktopAllArtboards"), icon: "LayoutGrid" as const, active: mode.kind === "board" && !baselineVersion && selectedArtboard === null, dot: false, onPress: () => openBoard(null) },
              ].map(item => (
                <Pressable key={item.key} accessibilityRole="button" accessibilityLabel={item.label} onPress={item.onPress}
                  style={({ pressed }) => ({
                    position: "relative" as never, width: 32, height: 32, borderRadius: 8, alignItems: "center", justifyContent: "center",
                    backgroundColor: item.active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
                    borderWidth: 1, borderColor: item.active ? toneColor(theme, "accent", "line") : "transparent",
                  })}>
                  <Icon name={item.icon} size={15} color={item.active ? accentMark : muted} />
                  {item.dot ? <View style={{ position: "absolute" as never, top: 4, right: 4, width: 6, height: 6, borderRadius: 3, backgroundColor: warning }} /> : null}
                </Pressable>
              ))}
              {displayedView && displayedView.artboards.length > 0 ? <>
                <View style={{ width: 20, height: 1, backgroundColor: colors.border, marginVertical: 4 }} />
                {displayedView.artboards.map((artboard, idx) => {
                  const active = (mode.kind === "board" || mode.kind === "present") && !baselineVersion && selectedArtboard === artboard.id;
                  const parsed = splitChapterNumber(artboard.title);
                  const num = parsed.num ?? String(idx + 1).padStart(2, "0");
                  const hasComments = (openByArtboard.get(artboard.id) ?? 0) > 0;
                  return (
                    <Pressable key={artboard.id} accessibilityRole="button" accessibilityLabel={artboard.title}
                      onPress={() => selectCatalogArtboard(artboard.id)}
                      style={({ pressed }) => ({
                        position: "relative" as never, width: 32, height: 30, borderRadius: 7, alignItems: "center", justifyContent: "center",
                        backgroundColor: active ? toneColor(theme, "accent", "soft") : pressed ? colors.surface2 : "transparent",
                        borderWidth: 1, borderColor: active ? toneColor(theme, "accent", "line") : "transparent",
                      })}>
                      <Text style={{ color: active ? accentText : muted, fontSize: FONT.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>{num}</Text>
                      {hasComments ? <View style={{ position: "absolute" as never, top: 3, right: 3, width: 5, height: 5, borderRadius: 2.5, backgroundColor: warning }} /> : null}
                    </Pressable>
                  );
                })}
              </> : null}
            </View>
          )}
        </View>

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
          {!showCanvas ? <View style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0 }}>
            {baselineVersion ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
              <Text numberOfLines={1} style={{ flex: 1, color: accentText, fontSize: FONT.small, fontWeight: "600" }}>
                {isRevisionSnapshotId(baselineVersion) && activeRevisionRound
                  ? t("desktopRevisionBanner", { round: activeRevisionRound.round, time: formatShortTime(activeRevisionRound.at) })
                  : t("desktopBaselineBanner", { version: baselineVersion })}
              </Text>
              <View style={{ flexDirection: "row", gap: 2, padding: 2, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                <Pressable accessibilityRole="button" accessibilityLabel={t("desktopSnapshotViewOverview")}
                  onPress={() => setMode({ kind: "overview" })}
                  style={{ minHeight: 24, paddingHorizontal: 8, justifyContent: "center", borderRadius: 5, backgroundColor: mode.kind !== "present" ? colors.surface2 : "transparent" }}>
                  <Text style={{ color: mode.kind !== "present" ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: mode.kind !== "present" ? "600" : "400" }}>{t("desktopSnapshotViewOverview")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={t("desktopSnapshotViewPresent")}
                  onPress={() => setMode({ kind: "present" })}
                  style={{ minHeight: 24, paddingHorizontal: 8, justifyContent: "center", borderRadius: 5, backgroundColor: mode.kind === "present" ? colors.surface2 : "transparent" }}>
                  <Text style={{ color: mode.kind === "present" ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: mode.kind === "present" ? "600" : "400" }}>{t("desktopSnapshotViewPresent")}</Text>
                </Pressable>
              </View>
              <Pressable accessibilityRole="button" accessibilityLabel={t("desktopBackToWorking")} onPress={() => setBaselineVersion(null)}
                style={{ minHeight: 28, justifyContent: "center", paddingHorizontal: 8, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopBackToWorking")}</Text>
              </Pressable>
            </View> : null}
            {displayedView && mode.kind === "present" ? (
              <DesktopPresent
                theme={theme}
                view={displayedView}
                t={t}
                openByArtboard={baselineVersion ? new Map() : openByArtboard}
                readOnly={isReadOnly || baselineVersion !== null}
                focusArtboardId={selectedArtboard}
                focusSeq={presentFocusSeq}
                onActiveArtboardChange={setSelectedArtboard}
                onAnnotateArtboard={id => openBoard(id)}
                onAddComment={addCommentInPlace}
                onUpdateComment={updateCommentInPlace}
                onDeleteComment={deleteCommentInPlace}
              />
            ) : <View style={{ flex: 1, minHeight: 0, alignItems: "center" }}>
              <View style={{ width: "100%", maxWidth: 1040, flex: 1, minHeight: 0, ...webScrollY }}>
                {!displayedView ? <View style={{ padding: 24 }}><Text style={{ color: baselineQuery.isError ? danger : muted, fontSize: FONT.small }}>
                  {baselineQuery.isError ? t("desktopBaselineLoadFailed", { error: describeError(baselineQuery.error) }) : query.isError ? t("error", { error: describeError(query.error) }) : query.isPending || baselineQuery.isPending ? t("loading") : t("desktopNoDesign")}
                </Text></View>
                  : view && mode.kind === "report" && selectedReport && !baselineVersion
                    ? <DesktopReport theme={theme} meta={selectedReport} artboards={view.artboards} load={() => callRpc(getReport, { workspaceId, slug: entry.slug, reportId: selectedReport.id })} t={t} />
                    : <DesktopOverview theme={theme} view={displayedView} readOnly={isReadOnly || baselineVersion !== null} readOnlyReason={isReadOnly ? sendDisabledReason : null} actionBusy={actionBusy} t={t}
                      onOpenPresent={() => openPresent()}
                      onOpenArtboard={id => openBoard(id)} onOpenStage={stageId => {
                        const first = groupArtboardsByStage(displayedView.stages, displayedView.artboards).groups.find(group => group.stage.id === stageId)?.artboards[0];
                        openBoard(first?.id ?? null);
                      }} onOpenReport={openReport} onResolveDecision={resolveDecisionAction} onReopenDecision={reopenDecisionAction} onUndoReconcile={undoReconcileAction} />}
              </View>
            </View>}
          </View> : null}
          {confirmCard}
        </View>

        {drawerOpen ? <View style={{ width: 368, borderLeftWidth: 1, borderLeftColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, padding: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            {drawerTabs.map(tab => {
              const label = tab === "comments" ? t("desktopTabComments") : tab === "decisions" ? t("desktopTabDecisions") : tab === "baselines" ? t("desktopTabBaselines") : t("desktopTabTweaks");
              const active = drawerTab === tab;
              const badge = tab === "comments" ? openComments.length
                : tab === "decisions" ? openDecisionList.length
                  : tab === "baselines" ? (workflow?.baselines.length ?? 0) + revisionRounds.length
                    : changedTweaks;
              return <Pressable key={tab} accessibilityRole="tab" accessibilityLabel={label} onPress={() => setDrawerTab(tab)}
                style={{ flexGrow: 1, flexShrink: 0, flexBasis: "auto" as never, paddingHorizontal: 6, minHeight: 30, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, borderRadius: 7, backgroundColor: active ? colors.surface2 : "transparent", borderWidth: 1, borderColor: active ? colors.border : "transparent" }}>
                <Text numberOfLines={1} style={{ color: active ? colors.foreground : muted, fontSize: FONT.small, fontWeight: active ? "600" : "400" }}>{label}</Text>
                {countBadge(badge, tab === "comments" || tab === "decisions" ? "warning" : "neutral")}
              </Pressable>;
            })}
            <Pressable accessibilityRole="button" accessibilityLabel={t("desktopDrawerClose")} onPress={() => setDrawerOpen(false)} style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: muted, fontSize: FONT.title }}>×</Text>
            </Pressable>
          </View>
          <View style={{ flex: 1, minHeight: 0, padding: 12, gap: 8, ...webScrollY }}>
            {drawerTab === "comments" ? <>
              <View style={{ flexDirection: "row", gap: 4, padding: 3, borderRadius: 8, backgroundColor: colors.surface0 }}>
                {([
                  { key: "pending" as const, label: t("desktopCommentsFilterPending"), count: openComments.length },
                  { key: "resolved" as const, label: t("desktopCommentsFilterResolved"), count: resolvedComments.length },
                  ...(selectedArtboard ? [{ key: "current" as const, label: t("desktopCommentsFilterCurrent"), count: 0 }] : []),
                  { key: "all" as const, label: t("desktopCommentsFilterAll"), count: 0 },
                ]).map(filter => (
                  <Pressable key={filter.key} accessibilityRole="button" accessibilityLabel={filter.label}
                    accessibilityState={{ selected: commentFilter === filter.key }} onPress={() => setCommentFilter(filter.key)}
                    style={{ flex: 1, minHeight: 28, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 3, borderRadius: 6, backgroundColor: commentFilter === filter.key ? colors.surface2 : "transparent" }}>
                    <Text numberOfLines={1} style={{ color: commentFilter === filter.key ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: commentFilter === filter.key ? "600" : "400" }}>
                      {filter.label}
                    </Text>
                    {filter.count > 0 ? <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>{filter.count}</Text> : null}
                  </Pressable>
                ))}
              </View>
              {view && shownComments.length > 0 ? shownComments.map(comment => {
                const artboard = view.artboards.find(candidate => candidate.id === comment.anchor.artboardId);
                const statusText = comment.status === "resolved" ? t("status_resolved") : comment.status === "sent" ? t("status_sent") : t("status_pending");
                const anchorLabel = formatAnchorChip(comment.anchor);
                const resolvedTime = formatShortTime(comment.resolvedAt);
                return <View key={comment.id} style={{ padding: 9, gap: 6, borderRadius: 8, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border }}>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("desktopCommentLocate", { number: comment.number ?? 0 })}
                    onPress={() => { setPendingCommentFocus(comment.id); openBoard(comment.anchor.artboardId); }}
                    style={{ gap: 4 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{`#${comment.number ?? "?"}`}</Text>
                      <Text numberOfLines={1} style={{ flex: 1, color: accentText, fontSize: FONT.meta }}>{artboard?.title ?? comment.anchor.artboardId}</Text>
                      <Text style={{ color: comment.status === "resolved" ? success : comment.status === "sent" ? accentText : warning, fontSize: FONT.meta }}>{statusText}</Text>
                    </View>
                    <View style={{ alignSelf: "flex-start", maxWidth: "100%", paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
                      <Text numberOfLines={1} style={{ color: muted, fontSize: FONT.meta }}>{anchorLabel}</Text>
                    </View>
                    <Text style={{ color: colors.foreground, fontSize: FONT.small, lineHeight: 18 }}>{comment.body}</Text>
                  </Pressable>
                  {comment.resolution ? (
                    <View style={{ paddingHorizontal: 8, paddingVertical: 6, gap: 2, borderRadius: 6, backgroundColor: toneColor(theme, "success", "soft"), borderWidth: 1, borderColor: toneColor(theme, "success", "line") }}>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <Text style={{ color: toneColor(theme, "success", "text"), fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopCommentResolutionLabel")}</Text>
                        {resolvedTime ? <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>{resolvedTime}</Text> : null}
                      </View>
                      <Text style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>{comment.resolution}</Text>
                    </View>
                  ) : comment.status === "resolved" && resolvedTime ? (
                    <Text style={{ color: muted, fontSize: FONT.meta }}>{t("desktopCommentResolvedAt", { time: resolvedTime })}</Text>
                  ) : null}
                  <View style={{ flexDirection: "row", gap: 6 }}>
                    {!isReadOnly ? <Pressable accessibilityRole="button" accessibilityLabel={comment.status === "resolved" ? t("reopen") : t("resolve")}
                      onPress={() => void mutateComment(comment.id, comment.status === "resolved" ? "reopen" : "resolve")}
                      style={{ minHeight: 26, paddingHorizontal: 8, justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: colors.border }}>
                      <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{comment.status === "resolved" ? t("reopen") : t("resolve")}</Text>
                    </Pressable> : null}
                    {!isReadOnly ? <Pressable accessibilityRole="button" accessibilityLabel={t("delete")}
                      onPress={() => void mutateComment(comment.id, "delete")}
                      style={{ minHeight: 26, paddingHorizontal: 8, justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: colors.border }}>
                      <Text style={{ color: danger, fontSize: FONT.meta, fontWeight: "600" }}>{t("delete")}</Text>
                    </Pressable> : null}
                  </View>
                </View>;
              }) : <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopCommentsEmpty")}</Text>}
            </> : null}
            {drawerTab === "decisions" && workflow ? (workflow.decisions.length === 0 ? <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopDecisionsEmpty")}</Text>
              : [...workflow.decisions].sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open")).map(decision =>
                <DesktopDecisionCard key={decision.id} theme={theme} t={t} decision={decision} readOnly={isReadOnly || baselineVersion !== null} busy={actionBusy === `decision:${decision.id}` || actionBusy === `reopen:${decision.id}`} onResolve={resolveDecisionAction} onReopen={reopenDecisionAction} />)) : null}
            {drawerTab === "tweaks" ? <>
              {tweaks.length === 0 ? <Text style={{ color: muted, fontSize: FONT.small }}>{t("tweaksEmpty")}</Text> : <>
                {tweaks.map(tweak => {
                  const value = effectiveValue(tweak, tweakDraft);
                  const changed = prune([tweak], tweakDraft)[tweak.id] !== undefined;
                  const rowStyle = { padding: 8, gap: 6, borderRadius: 8, backgroundColor: colors.surface0 } as const;
                  const boxStyle = { minHeight: 30, paddingHorizontal: 8, justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 } as const;
                  return <View key={tweak.id} style={rowStyle}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{tweak.label}</Text>
                      <Text style={{ color: changed ? accentText : muted, fontSize: FONT.meta }}>{formatValue(tweak, value)}</Text>
                    </View>
                    {tweak.type === "color" ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <View style={{ width: 24, height: 24, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: String(value) }} />
                        <TextInput accessibilityLabel={tweak.label} value={String(value)} editable={!isReadOnly}
                          onChangeText={text => setTweakDraft(previous => ({ ...previous, [tweak.id]: text }))}
                          onEndEditing={() => commitTweak(tweak, tweakDraft[tweak.id] ?? String(value))}
                          onSubmitEditing={() => commitTweak(tweak, tweakDraft[tweak.id] ?? String(value))}
                          style={{ ...boxStyle, flex: 1, color: colors.foreground, fontSize: FONT.meta }} />
                      </View>
                    ) : tweak.type === "range" ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Pressable accessibilityRole="button" accessibilityLabel={`${tweak.label} -`} disabled={isReadOnly}
                          onPress={() => commitTweak(tweak, Number(value) - (tweak.step ?? Math.max((tweak.max - tweak.min) / 20, 0.01)))}
                          style={boxStyle}><Text style={{ color: colors.foreground, fontSize: FONT.body }}>−</Text></Pressable>
                        <TextInput accessibilityLabel={tweak.label} value={String(tweakDraft[tweak.id] ?? value)} editable={!isReadOnly} keyboardType="numeric"
                          onChangeText={text => setTweakDraft(previous => ({ ...previous, [tweak.id]: text }))}
                          onEndEditing={() => commitTweak(tweak, Number(tweakDraft[tweak.id] ?? value))}
                          onSubmitEditing={() => commitTweak(tweak, Number(tweakDraft[tweak.id] ?? value))}
                          style={{ ...boxStyle, flex: 1, color: colors.foreground, fontSize: FONT.meta }} />
                        <Pressable accessibilityRole="button" accessibilityLabel={`${tweak.label} +`} disabled={isReadOnly}
                          onPress={() => commitTweak(tweak, Number(value) + (tweak.step ?? Math.max((tweak.max - tweak.min) / 20, 0.01)))}
                          style={boxStyle}><Text style={{ color: colors.foreground, fontSize: FONT.body }}>+</Text></Pressable>
                      </View>
                    ) : tweak.type === "toggle" ? (
                      <Pressable accessibilityRole="switch" accessibilityLabel={tweak.label} accessibilityState={{ checked: value === true, disabled: isReadOnly }} disabled={isReadOnly}
                        onPress={() => commitTweak(tweak, value !== true)}
                        style={{ ...boxStyle, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                        <Text style={{ color: colors.foreground, fontSize: FONT.meta }}>{tweak.label}</Text>
                        <Text style={{ color: value === true ? accentText : muted, fontSize: FONT.meta, fontWeight: "600" }}>{value === true ? "ON" : "OFF"}</Text>
                      </Pressable>
                    ) : (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {tweak.options.map(option => {
                          const on = option.value === value;
                          return <Pressable key={option.value} accessibilityRole="button" accessibilityLabel={`${tweak.label}: ${option.label}`}
                            accessibilityState={{ selected: on, disabled: isReadOnly }} disabled={isReadOnly}
                            onPress={() => commitTweak(tweak, option.value)}
                            style={{ ...boxStyle, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.surface2 : colors.surface1 }}>
                            <Text style={{ color: on ? accentText : colors.foreground, fontSize: FONT.meta, fontWeight: on ? "600" : "400" }}>{option.label}</Text>
                          </Pressable>;
                        })}
                      </View>
                    )}
                  </View>;
                })}
                <Text style={{ color: muted, fontSize: FONT.meta }}>{t("tweaksHint")}</Text>
                {changedTweaks > 0 && !isReadOnly ? <Pressable accessibilityRole="button" accessibilityLabel={t("resetTweaks")} disabled={actionBusy !== null}
                  onPress={() => { setTweakDraft({}); void saveTweakValues({}); }}
                  style={{ minHeight: 30, alignItems: "center", justifyContent: "center", borderRadius: 7, borderWidth: 1, borderColor: colors.border }}>
                  <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("resetTweaks")}</Text>
                </Pressable> : null}
              </>}
            </> : null}
            {drawerTab === "baselines" && workflow ? <>
              {workflow.baselines.length === 0 && revisionRounds.length === 0 ? (
                <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopHistoryEmpty")}</Text>
              ) : <>
                {workflow.baselines.length > 0 ? <View style={{ gap: 6 }}>
                  <Text style={{ color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopHistoryBaselinesSection", { count: workflow.baselines.length })}</Text>
                  {[...workflow.baselines].reverse().map(baseline => (
                    <View key={baseline.version} style={{ padding: 9, gap: 4, borderRadius: 8, borderWidth: 1, borderColor: baselineVersion === baseline.version ? colors.accent : colors.border, backgroundColor: colors.surface0 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{baseline.version}</Text>
                        {baseline.version === activeBaseline ? <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("historyCurrent")}</Text> : null}
                        <View style={{ flex: 1 }} />
                        <Pressable accessibilityRole="button" accessibilityLabel={t("desktopViewBaseline")} onPress={() => { setBaselineVersion(baseline.version); setMode({ kind: "overview" }); }}
                          style={{ paddingHorizontal: 7, minHeight: 24, justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: colors.border }}>
                          <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopViewBaseline")}</Text>
                        </Pressable>
                      </View>
                      <Text style={{ color: muted, fontSize: FONT.meta }}>{`${new Date(baseline.approvedAt).toLocaleString()} · ${t("desktopCommit", { commit: baseline.commit.slice(0, 7) })}`}</Text>
                      {baseline.note ? <Text style={{ color: colors.foreground, fontSize: FONT.small, lineHeight: 18 }}>{baseline.note}</Text> : null}
                      {baseline.changes.length > 0 ? <Text style={{ color: muted, fontSize: FONT.meta, lineHeight: 17 }}>{baseline.changes.map(change => change.summary).join("; ")}</Text> : null}
                      {baseline.syncedAgentIds.length > 0 ? <Text style={{ color: muted, fontSize: FONT.meta }}>{t("historySynced", { count: baseline.syncedAgentIds.length })}</Text> : null}
                    </View>
                  ))}
                </View> : null}

                {revisionRounds.length > 0 ? <View style={{ gap: 8, marginTop: workflow.baselines.length > 0 ? 6 : 0 }}>
                  <Text style={{ color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopHistoryRoundsSection", { count: revisionRounds.length })}</Text>
                  {snapshotRounds.length === 0 ? (
                    <View style={{ padding: 8, borderRadius: 7, backgroundColor: colors.surface0, borderWidth: 1, borderColor: colors.border }}>
                      <Text style={{ color: muted, fontSize: FONT.meta, lineHeight: 17 }}>{t("desktopHistoryNoSnapshotHint")}</Text>
                    </View>
                  ) : null}
                  {revisionRounds.map((round, roundIndex) => {
                    const snap = round.snapshot;
                    const viewing = Boolean(snap && baselineVersion === snap.id);
                    const expanded = roundExpanded[round.id] ?? roundIndex < 2;
                    const title = round.comments.length === 0 && snap?.trigger === "review"
                      ? t("desktopHistoryRoundReview", { round: round.round })
                      : t("desktopHistoryRoundTitle", { round: round.round });
                    const hasBody = round.comments.length > 0 || Boolean(snap?.summary);
                    return (
                      <View key={round.id} style={{ padding: 9, gap: 6, borderRadius: 8, borderWidth: 1, borderColor: viewing ? colors.accent : colors.border, backgroundColor: colors.surface0 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Pressable accessibilityRole="button" accessibilityLabel={title}
                            onPress={() => { if (hasBody) setRoundExpanded(prev => ({ ...prev, [round.id]: !expanded })); }}
                            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 }}>
                            {hasBody ? <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={muted} /> : null}
                            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{title}</Text>
                            {round.comments.length > 0 ? (
                              <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 9, backgroundColor: toneColor(theme, "success", "soft") }}>
                                <Text style={{ color: toneColor(theme, "success", "text"), fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopHistoryRoundCount", { count: round.comments.length })}</Text>
                              </View>
                            ) : null}
                          </Pressable>
                          {snap ? (
                            <Pressable accessibilityRole="button" accessibilityLabel={`${title} · ${t("desktopHistoryViewSnapshot")}`}
                              onPress={() => { setBaselineVersion(snap.id); setMode({ kind: "present" }); }}
                              style={{ paddingHorizontal: 7, minHeight: 24, justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: viewing ? colors.accent : colors.border, backgroundColor: viewing ? toneColor(theme, "accent", "soft") : colors.surface1 }}>
                              <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{viewing ? t("desktopHistoryViewingSnapshot") : t("desktopHistoryViewSnapshot")}</Text>
                            </Pressable>
                          ) : null}
                        </View>
                        <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>
                          {snap ? `${formatShortTime(round.at)} · ${t("desktopCommit", { commit: snap.commit.slice(0, 7) })}` : formatShortTime(round.at)}
                        </Text>
                        {expanded && round.comments.length > 0 ? (
                          <View style={{ gap: 6 }}>
                            {round.comments.map(comment => {
                              const board = view?.artboards.find(candidate => candidate.id === comment.anchor.artboardId);
                              return (
                                <Pressable key={comment.id} accessibilityRole="button" accessibilityLabel={t("desktopCommentLocate", { number: comment.number ?? 0 })}
                                  onPress={() => { setPendingCommentFocus(comment.id); openBoard(comment.anchor.artboardId); }}
                                  style={{ paddingTop: 6, gap: 2, borderTopWidth: 1, borderTopColor: colors.border }}>
                                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                                    <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{`#${comment.number}`}</Text>
                                    <Text numberOfLines={1} style={{ flex: 1, color: accentText, fontSize: FONT.meta }}>{board?.title ?? comment.anchor.artboardId}</Text>
                                  </View>
                                  <Text numberOfLines={1} style={{ color: muted, fontSize: FONT.meta }}>{comment.body}</Text>
                                  {comment.resolution ? (
                                    <Text style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>{`✓ ${comment.resolution}`}</Text>
                                  ) : null}
                                </Pressable>
                              );
                            })}
                          </View>
                        ) : expanded && snap?.summary ? (
                          <Text style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>{snap.summary}</Text>
                        ) : null}
                      </View>
                    );
                  })}
                </View> : null}
              </>}
            </> : null}
          </View>
          {drawerTab === "comments" && !isReadOnly && sendToAgent && !sendDisabledReason && pendingComments.length > 0 ? (
            <View style={{ paddingHorizontal: 12, paddingBottom: 12, paddingTop: 8, borderTopWidth: 1, borderTopColor: colors.border }}>
              <Pressable accessibilityRole="button" accessibilityLabel={t("desktopSendPending", { count: pendingComments.length })}
                disabled={actionBusy !== null} onPress={() => void sendPendingComments()}
                style={{ minHeight: 34, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: colors.accent, opacity: actionBusy ? 0.5 : 1 }}>
                <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{t("desktopSendPending", { count: pendingComments.length })}</Text>
              </Pressable>
            </View>
          ) : null}
        </View> : null}
      </View>
      )}
    </View>
  );
}

