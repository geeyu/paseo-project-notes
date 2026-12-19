import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import type { AttachedReportMeta, CompareReportBody, DesignDecision, DesignWorkflowFile } from "../../shared/canvas/design";
import {
  approveDesign,
  discardRevision,
  getDesign,
  getReport,
  handoffDesign,
  publishDesign,
  resolveDecision,
  startRevision,
  syncRevisionToDev,
  type ArtboardView,
  type DesignView,
} from "../../shared/canvas/rpc";
import {
  blockingOpenDecisions,
  changeKindKey,
  changeMarkKey,
  groupArtboardsByStage,
  isStarterPlaceholderDesign,
  needsDevSyncOf,
  openDecisionsOf,
  pendingChangeOf,
  starterDraftPrompt,
} from "../../shared/canvas/view";
import type { DesignLibraryEntryView } from "../../shared/report";
import type { CallRpc } from "../design-canvas-view";

type Translate = (key: string, values?: Record<string, string | number>) => string;
type TranslateMessages = (key: string, values?: Record<string, string>) => string;
type Mode = { kind: "overview" } | { kind: "board" } | { kind: "report"; id: string };
type DrawerTab = "comments" | "decisions" | "baselines";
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
  onOpenStorage?(): void;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestId(kind: string): string {
  return `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

const FONT = { meta: 12, small: 13, body: 14, title: 16, heading: 18 } as const;

/** Desktop three-column design workbench: catalogue, dual-mode stage and on-demand drawer over the live canvas. */
export function DesktopWorkspace({
  theme,
  workspaceId,
  entry,
  callRpc,
  translate,
  hostRef,
  readOnly,
  sendDisabledReason,
  openAgent,
  onClose,
  initialReportId,
  initialArtboardId,
  onStartImplementation,
  onRenameDesign,
  onOpenStorage,
}: DesktopWorkspaceProps) {
  const colors = theme.colors;
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const t = useCallback<Translate>((key, values) => translate(key, values ? Object.fromEntries(Object.entries(values).map(([name, value]) => [name, String(value)])) : undefined), [translate]);
  const muted = colors.foregroundMuted;
  const warning = colors.statusWarning ?? colors.accent;
  const success = colors.statusSuccess ?? colors.accent;
  const danger = colors.statusDanger ?? colors.accent;

  const [mode, setMode] = useState<Mode>({ kind: "overview" });
  const [selectedArtboard, setSelectedArtboard] = useState<string | null>(null);
  const [baselineVersion, setBaselineVersion] = useState<string | null>(null);
  const [baselineMenuOpen, setBaselineMenuOpen] = useState(false);
  const [leftOpen, setLeftOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("comments");
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const landed = useRef<string | null>(null);

  const loadDesign = useCallback((version?: string) => callRpc(getDesign, { workspaceId, slug: entry.slug, ...(version ? { baselineVersion: version } : {}) }) as Promise<DesignView>, [callRpc, workspaceId, entry.slug]);
  const designKey = ["project-notes", "canvas-design", workspaceId, entry.slug] as const;
  const query = useQuery({
    queryKey: designKey,
    queryFn: () => loadDesign(),
    enabled: Boolean(entry.slug),
    retry: false,
    refetchInterval: 4000,
    refetchOnWindowFocus: false,
  });
  const baselineQuery = useQuery({
    queryKey: [...designKey, "baseline", baselineVersion],
    queryFn: () => loadDesign(baselineVersion ?? undefined),
    enabled: Boolean(entry.slug && baselineVersion),
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const view = query.data ?? null;
  const displayedView = baselineVersion ? baselineQuery.data ?? null : view;
  const workflow = view?.workflow ?? null;
  const manifest = view?.manifest ?? null;
  const isReadOnly = readOnly ?? workspaceId.startsWith("pn:snap:");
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

  // First load lands on the requested artboard or report, else on the overview when review/revision/decisions need attention.
  useEffect(() => {
    if (!view?.manifest || !entry.slug) return;
    const landing = `${entry.slug}:${initialReportId ?? ""}:${initialArtboardId ?? ""}`;
    if (landed.current === landing) return;
    landed.current = landing;
    if (initialArtboardId && view.artboards.some(artboard => artboard.id === initialArtboardId)) {
      setSelectedArtboard(initialArtboardId);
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

  // Bring the selected artboard into view once the canvas has rendered it.
  useEffect(() => {
    if (mode.kind !== "board" || !selectedArtboard) return;
    const host = hostRef.current as unknown as { querySelector?: (selector: string) => { scrollIntoView?: (options: unknown) => void } | null } | null;
    host?.querySelector?.(`[data-board="${selectedArtboard}"]`)?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [mode.kind, selectedArtboard, hostRef, view?.version]);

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
    try {
      await work();
      refreshCaches();
    } catch (failure) {
      setActionError(t("actionFailed", { error: describe(failure) }));
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, refreshCaches, t]);

  const resolveDecisionAction = useCallback(async (decisionId: string, chosenOptionId: string | null) => {
    if (!entry.slug) return;
    await runAction(`decision:${decisionId}`, async () => {
      const result = await callRpc(resolveDecision, { workspaceId, slug: entry.slug, decisionId, chosenOptionId }) as { workflow: DesignWorkflowFile };
      updateCachedWorkflow(entry.slug, result.workflow);
    });
  }, [callRpc, entry.slug, updateCachedWorkflow, workspaceId, runAction]);

  const approveAction = useCallback(async (acceptRecommended: boolean) => {
    if (!entry.slug) return;
    await runAction("approve", async () => {
      const result = await callRpc(approveDesign, { workspaceId, slug: entry.slug, requestId: requestId("approve"), ...(acceptRecommended ? { acceptRecommendedDefaults: true } : {}) }) as { workflow: DesignWorkflowFile; baseline: { version: string } };
      updateCachedWorkflow(entry.slug, result.workflow);
      setConfirm(null);
      setNotice(t("approvedToast", { version: result.baseline.version }));
    });
  }, [callRpc, entry.slug, updateCachedWorkflow, workspaceId, runAction, t]);

  const syncToDevAction = useCallback(async () => {
    if (!entry.slug || !activeBaseline) return;
    await runAction("sync", async () => {
      const result = await callRpc(syncRevisionToDev, { workspaceId, slug: entry.slug, baselineVersion: activeBaseline, requestId: requestId("sync") }) as { syncedAgentId: string; workflow: DesignWorkflowFile };
      queryClient.setQueryData<DesignView>([...designKey], previous => previous && previous.slug === entry.slug ? {
        ...previous,
        workflow: result.workflow,
        devAgents: previous.devAgents.map(agent => agent.agentId === result.syncedAgentId ? { ...agent, syncedVersion: activeBaseline } : agent),
      } : previous);
      setConfirm(null);
      setNotice(t("syncedToast"));
    });
  }, [activeBaseline, callRpc, designKey, entry.slug, queryClient, runAction, t, updateCachedWorkflow, workspaceId]);

  const startRevisionAction = useCallback(async () => {
    if (!entry.slug) return;
    await runAction("start-revision", async () => {
      const result = await callRpc(startRevision, { workspaceId, slug: entry.slug }) as { workflow: DesignWorkflowFile };
      updateCachedWorkflow(entry.slug, result.workflow);
      setNotice(t("revisionStartedToast", { version: result.workflow.workingVersion }));
    });
  }, [callRpc, entry.slug, runAction, t, updateCachedWorkflow, workspaceId]);

  const discardRevisionAction = useCallback(async () => {
    if (!entry.slug) return;
    await runAction("discard", async () => {
      const result = await callRpc(discardRevision, { workspaceId, slug: entry.slug, confirm: true, requestId: requestId("discard") }) as { workflow: DesignWorkflowFile };
      updateCachedWorkflow(entry.slug, result.workflow);
      setConfirm(null);
      setNotice(t("discardedToast"));
    });
  }, [callRpc, entry.slug, runAction, t, updateCachedWorkflow, workspaceId]);

  const publishAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    await runAction("publish", async () => {
      const result = await callRpc(publishDesign, { workspaceId, slug: entry.slug, title: manifest.title }) as { url: string };
      setNotice(t("published", { url: result.url }));
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) await navigator.clipboard.writeText(result.url);
      } catch { /* the URL stays visible in the notice */ }
    });
  }, [callRpc, entry.slug, manifest, runAction, t, workspaceId]);

  const startImplementationAction = useCallback(async () => {
    if (!entry.slug || !manifest) return;
    if (!onStartImplementation) {
      setActionError(t("startImplementationUnavailable"));
      return;
    }
    await runAction("start", async () => {
      const { prompt } = await callRpc(handoffDesign, { workspaceId, slug: entry.slug }) as { prompt: string };
      const via = await onStartImplementation({ slug: entry.slug, title: manifest.title, prompt });
      setNotice(t(via === "chat" ? "implementationChatStartedToast" : "implementationStartedToast"));
    });
  }, [callRpc, entry.slug, manifest, onStartImplementation, runAction, t, workspaceId]);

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
    try {
      await paseo.agents.ref(entry.agentId).send(starterDraftPrompt(manifest.title, entry.slug));
      setNotice(t("starterDraftSent"));
    } catch (failure) {
      setActionError(t("starterDraftFailed", { error: describe(failure) }));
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

  const openBoard = (artboardId: string | null = null) => {
    setBaselineVersion(null);
    setSelectedArtboard(artboardId);
    setMode({ kind: "board" });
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
    return t("statusApproved", { version: workflow.activeBaseline ?? workflow.workingVersion });
  })();

  const baselineLabel = (() => {
    if (baselineVersion) return t("desktopViewingBaseline", { version: baselineVersion });
    if (!workflow) return "";
    if (workflow.state === "approved") return t("desktopCurrentBaseline", { version: workflow.activeBaseline ?? workflow.workingVersion });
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
    <View style={{ position: "absolute", top: 16, left: 0, right: 0, alignItems: "center", zIndex: 20 }}>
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
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} disabled={actionBusy !== null}
            onPress={() => { setConfirm(null); setActionError(null); }}
            style={{ paddingHorizontal: 12, minHeight: 32, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("cancel")}</Text>
          </Pressable>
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

  const rowButton = (key: string, label: string, active: boolean, onPress: () => void, trailing?: ReactNode) => (
    <Pressable key={key} accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 30, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 7,
        backgroundColor: active ? colors.surface2 : pressed ? colors.surface1 : "transparent", borderWidth: active ? 1 : 0, borderColor: colors.border })}>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.small, fontWeight: active ? "600" : "400" }}>{label}</Text>
      {trailing}
    </Pressable>
  );
  const countBadge = (count: number, tone: string = muted) => count > 0
    ? <View style={{ minWidth: 18, paddingHorizontal: 5, paddingVertical: 1, borderRadius: 9, backgroundColor: colors.surface2 }}><Text style={{ color: tone, fontSize: FONT.meta, fontWeight: "600" }}>{count}</Text></View>
    : null;
  const markBadge = (kind: "added" | "modified" | "deprecated") =>
    <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 9, backgroundColor: colors.surface2 }}><Text style={{ color: colors.accent, fontSize: FONT.meta, fontWeight: "600" }}>{t(changeMarkKey(kind))}</Text></View>;

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 48, paddingHorizontal: 10, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
        {onClose ? <Pressable accessibilityRole="button" accessibilityLabel={t("close")} onPress={onClose} style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: 8 }}>
          <Text style={{ color: colors.foreground, fontSize: FONT.title }}>×</Text>
        </Pressable> : null}
        <Text numberOfLines={1} style={{ maxWidth: 260, color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{manifest?.title ?? entry.title ?? t("panelTitle")}</Text>
        {statusLabel ? <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 9, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
          <Text style={{ color: isReadOnly ? muted : workflow?.state === "in_review" ? warning : workflow?.state === "approved" ? success : colors.accent, fontSize: FONT.meta, fontWeight: "600" }}>{statusLabel}</Text>
        </View> : null}
        {workflow ? <View style={{ position: "relative" as never }}>
          <Pressable accessibilityRole="button" accessibilityLabel={t("desktopBaselinePicker")} onPress={() => setBaselineMenuOpen(value => !value)}
            style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 30, paddingHorizontal: 8, borderRadius: 8, borderWidth: 1, borderColor: baselineVersion ? colors.accent : colors.border, backgroundColor: colors.surface0 }}>
            <Text numberOfLines={1} style={{ color: baselineVersion ? colors.accent : colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{baselineLabel}</Text>
            <Text style={{ color: muted, fontSize: FONT.meta }}>▾</Text>
          </Pressable>
          {baselineMenuOpen ? <View style={{ position: "absolute" as never, top: 34, left: 0, minWidth: 240, padding: 4, gap: 2, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, zIndex: 30 }}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}
              onPress={() => { setBaselineVersion(null); setBaselineMenuOpen(false); }}
              style={{ paddingHorizontal: 8, minHeight: 30, justifyContent: "center", borderRadius: 6, backgroundColor: baselineVersion === null ? colors.surface2 : "transparent" }}>
              <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: baselineVersion === null ? "600" : "400" }}>{t("desktopBaselineWorkingOption", { version: workflow.workingVersion })}</Text>
            </Pressable>
            {[...workflow.baselines].reverse().map(baseline => (
              <Pressable key={baseline.version} accessibilityRole="button" accessibilityLabel={t("desktopBaselineOption", { version: baseline.version })}
                onPress={() => { setBaselineVersion(baseline.version); setBaselineMenuOpen(false); }}
                style={{ paddingHorizontal: 8, minHeight: 30, justifyContent: "center", borderRadius: 6, backgroundColor: baselineVersion === baseline.version ? colors.surface2 : "transparent" }}>
                <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: baselineVersion === baseline.version ? "600" : "400" }}>{t("desktopBaselineOption", { version: baseline.version })}</Text>
              </Pressable>
            ))}
          </View> : null}
        </View> : null}
        <View style={{ flex: 1 }} />
        {actionBusy ? <Text style={{ color: muted, fontSize: FONT.meta }}>{t("loading")}</Text> : null}
        {onRenameDesign ? <Pressable accessibilityRole="button" accessibilityLabel={t("renameDesign")} onPress={onRenameDesign}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("renameDesign")}</Text>
        </Pressable> : null}
        {onOpenStorage ? <Pressable accessibilityRole="button" accessibilityLabel={t("menuOpenStorage")} onPress={onOpenStorage}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("menuOpenStorage")}</Text>
        </Pressable> : null}
        {!isReadOnly && workflow?.state === "drafting" && starter ? <Pressable accessibilityRole="button" accessibilityLabel={t("actionConfirmDesign")} disabled={actionBusy !== null} onPress={() => { setActionError(null); setConfirm("approve"); }}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, opacity: actionBusy ? 0.5 : 1 }}>
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("actionConfirmDesign")}</Text>
        </Pressable> : null}
        <Pressable accessibilityRole="button" accessibilityLabel={t("desktopDrawerToggle")} onPress={() => setDrawerOpen(value => !value)}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: drawerOpen ? colors.accent : colors.border, backgroundColor: drawerOpen ? colors.surface2 : colors.surface1 }}>
          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopDrawerToggle")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={t("desktopShare")} disabled={!manifest || actionBusy !== null} onPress={() => void publishAction()}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, opacity: manifest ? 1 : 0.5 }}>
          <Text style={{ color: colors.accent, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopShare")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" accessibilityLabel={primary.label} disabled={primary.disabled || !workflow} onPress={primary.onPress}
          style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 12, borderRadius: 8, backgroundColor: colors.accent, opacity: primary.disabled || !workflow ? 0.5 : 1 }}>
          <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{primary.label}</Text>
        </Pressable>
      </View>

      {notice || actionError ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
        <Text selectable numberOfLines={2} style={{ flex: 1, color: actionError ? danger : colors.foreground, fontSize: FONT.meta }}>{actionError ?? notice}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel={t("close")} onPress={() => { setNotice(null); setActionError(null); }}><Text style={{ color: muted, fontSize: FONT.meta }}>×</Text></Pressable>
      </View> : null}

      <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
        <View style={{ width: leftOpen ? 240 : 40, borderRightWidth: 1, borderRightColor: colors.border, backgroundColor: colors.surface1, paddingVertical: 8, gap: 4 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={leftOpen ? t("desktopCollapseCatalog") : t("desktopExpandCatalog")} onPress={() => setLeftOpen(value => !value)}
            style={{ minHeight: 28, paddingHorizontal: 10, justifyContent: "center" }}>
            <Text style={{ color: muted, fontSize: FONT.meta }}>{leftOpen ? "◂" : "▸"}</Text>
          </Pressable>
          {leftOpen ? <View style={{ flex: 1, minHeight: 0, overflow: "scroll" as never, paddingHorizontal: 6, gap: 2 }}>
            {rowButton("overview", t("catalogOverview"), mode.kind === "overview" && !baselineVersion, openOverview, countBadge(openDecisionList.length, warning))}
            {rowButton("all", t("desktopAllArtboards"), mode.kind === "board" && !baselineVersion && selectedArtboard === null, () => openBoard(null))}
            {groups.map(({ stage, artboards }) => {
              const comments = artboards.reduce((sum, artboard) => sum + (openByArtboard.get(artboard.id) ?? 0), 0);
              const marks = new Set<string>();
              for (const artboard of artboards) {
                const change = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                if (change) marks.add(change.kind);
              }
              for (const change of workflow?.pendingChanges ?? []) {
                if (change.stageId === stage.id && !change.artboardId) marks.add(change.kind);
              }
              return <View key={stage.id} style={{ gap: 1, marginTop: 4 }}>
                <Pressable accessibilityRole="button" accessibilityLabel={stage.title} disabled={artboards.length === 0}
                  onPress={() => openBoard(artboards[0]?.id ?? null)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28, paddingHorizontal: 8, borderRadius: 6, opacity: artboards.length ? 1 : 0.5 }}>
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{stage.title}</Text>
                  {[...marks].map(kind => markBadge(kind as "added" | "modified" | "deprecated"))}
                  {countBadge(comments, warning)}
                  <Text style={{ color: muted, fontSize: FONT.meta }}>{t("overviewStageMeta", { count: artboards.length })}</Text>
                </Pressable>
                {artboards.map(artboard => {
                  const change = workflow ? pendingChangeOf(artboard.id, workflow.pendingChanges) : undefined;
                  return rowButton(`board:${artboard.id}`, artboard.title, mode.kind === "board" && !baselineVersion && selectedArtboard === artboard.id, () => openBoard(artboard.id),
                    <>
                      {change ? markBadge(change.kind) : null}
                      {countBadge(openByArtboard.get(artboard.id) ?? 0, warning)}
                    </>);
                })}
              </View>;
            })}
            {other.length > 0 ? <View style={{ gap: 1, marginTop: 4 }}>
              <Text style={{ paddingHorizontal: 8, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("catalogOther")}</Text>
              {other.map(artboard => rowButton(`other:${artboard.id}`, artboard.title, mode.kind === "board" && !baselineVersion && selectedArtboard === artboard.id, () => openBoard(artboard.id),
                <>
                  {workflow && pendingChangeOf(artboard.id, workflow.pendingChanges) ? markBadge(pendingChangeOf(artboard.id, workflow.pendingChanges)!.kind) : null}
                  {countBadge(openByArtboard.get(artboard.id) ?? 0, warning)}
                </>))}
            </View> : null}
            <View style={{ marginTop: 8, gap: 1 }}>
              <Text style={{ paddingHorizontal: 8, color: muted, fontSize: FONT.meta, fontWeight: "600" }}>{t("catalogReports", { count: view?.reports.length ?? 0 })}</Text>
              {(view?.reports ?? []).map(report => rowButton(`report:${report.id}`, report.title, mode.kind === "report" && !baselineVersion && mode.id === report.id, () => openReport(report.id),
                <Text style={{ color: muted, fontSize: FONT.meta }}>{reportKindLabel(report.kind)}</Text>))}
            </View>
          </View> : null}
        </View>

        <View style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative" as never }}>
          <View ref={hostRef as never} style={{ flex: 1, minHeight: 0, display: showCanvas ? "flex" : "none" }} />
          {!showCanvas ? <View style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0 }}>
            {baselineVersion ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 16, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
              <Text style={{ flex: 1, color: colors.accent, fontSize: FONT.small, fontWeight: "600" }}>{t("desktopBaselineBanner", { version: baselineVersion })}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={t("desktopBackToWorking")} onPress={() => setBaselineVersion(null)}
                style={{ minHeight: 28, justifyContent: "center", paddingHorizontal: 8, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopBackToWorking")}</Text>
              </Pressable>
            </View> : null}
            <View style={{ flex: 1, minHeight: 0, alignItems: "center" }}>
              <View style={{ width: "100%", maxWidth: 860, flex: 1, minHeight: 0, overflow: "scroll" as never }}>
                {!displayedView ? <View style={{ padding: 24 }}><Text style={{ color: baselineQuery.isError ? danger : muted, fontSize: FONT.small }}>
                  {baselineQuery.isError ? t("desktopBaselineLoadFailed", { error: describe(baselineQuery.error) }) : query.isError ? t("error", { error: describe(query.error) }) : query.isPending || baselineQuery.isPending ? t("loading") : t("desktopNoDesign")}
                </Text></View>
                  : view && mode.kind === "report" && selectedReport && !baselineVersion
                    ? <DesktopReport theme={theme} meta={selectedReport} artboards={view.artboards} load={() => callRpc(getReport, { workspaceId, slug: entry.slug, reportId: selectedReport.id }) as Promise<ReportContent>} t={t} />
                    : <DesktopOverview theme={theme} view={displayedView} readOnly={isReadOnly || baselineVersion !== null} readOnlyReason={isReadOnly ? sendDisabledReason : null} t={t}
                      onOpenArtboard={id => openBoard(id)} onOpenStage={stageId => {
                        const first = groupArtboardsByStage(displayedView.stages, displayedView.artboards).groups.find(group => group.stage.id === stageId)?.artboards[0];
                        openBoard(first?.id ?? null);
                      }} onOpenReport={openReport} onResolveDecision={resolveDecisionAction} />}
              </View>
            </View>
          </View> : null}
          {confirmCard}
        </View>

        {drawerOpen ? <View style={{ width: 340, borderLeftWidth: 1, borderLeftColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, padding: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            {(["comments", "decisions", "baselines"] as const).map(tab => {
              const label = tab === "comments" ? t("desktopTabComments") : tab === "decisions" ? t("desktopTabDecisions") : t("desktopTabBaselines");
              const active = drawerTab === tab;
              const badge = tab === "comments" ? (view?.comments.filter(comment => comment.status !== "resolved").length ?? 0)
                : tab === "decisions" ? openDecisionList.length
                  : workflow?.baselines.length ?? 0;
              return <Pressable key={tab} accessibilityRole="tab" accessibilityLabel={label} onPress={() => setDrawerTab(tab)}
                style={{ flex: 1, minHeight: 30, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, borderRadius: 7, backgroundColor: active ? colors.surface2 : "transparent", borderWidth: 1, borderColor: active ? colors.border : "transparent" }}>
                <Text style={{ color: active ? colors.foreground : muted, fontSize: FONT.small, fontWeight: active ? "600" : "400" }}>{label}</Text>
                {countBadge(badge, tab === "comments" || tab === "decisions" ? warning : muted)}
              </Pressable>;
            })}
            <Pressable accessibilityRole="button" accessibilityLabel={t("desktopDrawerClose")} onPress={() => setDrawerOpen(false)} style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: muted, fontSize: FONT.title }}>×</Text>
            </Pressable>
          </View>
          <View style={{ flex: 1, minHeight: 0, overflow: "scroll" as never, padding: 12, gap: 8 }}>
            {drawerTab === "comments" ? (view && view.comments.length > 0 ? [...view.comments].sort((a, b) => (a.number ?? 0) - (b.number ?? 0)).map(comment => {
              const artboard = view.artboards.find(candidate => candidate.id === comment.anchor.artboardId);
              const statusText = comment.status === "resolved" ? t("status_resolved") : comment.status === "sent" ? t("status_sent") : t("status_pending");
              return <View key={comment.id} style={{ padding: 8, gap: 3, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{`#${comment.number ?? "?"}`}</Text>
                  <Text numberOfLines={1} style={{ flex: 1, color: muted, fontSize: FONT.meta }}>{artboard?.title ?? comment.anchor.artboardId}</Text>
                  <Text style={{ color: comment.status === "resolved" ? success : comment.status === "sent" ? colors.accent : warning, fontSize: FONT.meta }}>{statusText}</Text>
                </View>
                <Text style={{ color: colors.foreground, fontSize: FONT.small, lineHeight: 18 }}>{comment.body}</Text>
              </View>;
            }) : <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopCommentsEmpty")}</Text>)
              : null}
            {drawerTab === "decisions" && workflow ? (workflow.decisions.length === 0 ? <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopDecisionsEmpty")}</Text>
              : [...workflow.decisions].sort((a, b) => Number(a.status === "resolved") - Number(b.status === "resolved")).map(decision =>
                <DesktopDecisionCard key={decision.id} theme={theme} t={t} decision={decision} readOnly={isReadOnly || baselineVersion !== null} busy={actionBusy === `decision:${decision.id}`} onResolve={resolveDecisionAction} />)) : null}
            {drawerTab === "baselines" && workflow ? <>
              <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                {!isReadOnly && workflow.state === "approved" ? <Pressable accessibilityRole="button" accessibilityLabel={t("desktopStartRevision")} disabled={actionBusy !== null} onPress={() => void startRevisionAction()}
                  style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 10, borderRadius: 7, borderWidth: 1, borderColor: colors.border }}><Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopStartRevision")}</Text></Pressable> : null}
                {!isReadOnly && workflow.state === "revising" ? <Pressable accessibilityRole="button" accessibilityLabel={t("menuDiscardRevision")} disabled={actionBusy !== null} onPress={() => { setActionError(null); setConfirm("discard"); }}
                  style={{ minHeight: 30, justifyContent: "center", paddingHorizontal: 10, borderRadius: 7, borderWidth: 1, borderColor: danger }}><Text style={{ color: danger, fontSize: FONT.meta, fontWeight: "600" }}>{t("menuDiscardRevision")}</Text></Pressable> : null}
              </View>
              {workflow.baselines.length === 0 ? <Text style={{ color: muted, fontSize: FONT.small }}>{t("historyEmpty")}</Text>
                : [...workflow.baselines].reverse().map(baseline => (
                  <View key={baseline.version} style={{ padding: 8, gap: 3, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{baseline.version}</Text>
                      {baseline.version === activeBaseline ? <Text style={{ color: colors.accent, fontSize: FONT.meta, fontWeight: "600" }}>{t("historyCurrent")}</Text> : null}
                      <View style={{ flex: 1 }} />
                      <Pressable accessibilityRole="button" accessibilityLabel={t("desktopViewBaseline")} onPress={() => { setBaselineVersion(baseline.version); setMode({ kind: "overview" }); }}
                        style={{ paddingHorizontal: 6, minHeight: 24, justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: colors.border }}>
                        <Text style={{ color: colors.accent, fontSize: FONT.meta }}>{t("desktopViewBaseline")}</Text>
                      </Pressable>
                    </View>
                    <Text style={{ color: muted, fontSize: FONT.meta }}>{`${new Date(baseline.approvedAt).toLocaleString()} · ${t("desktopCommit", { commit: baseline.commit.slice(0, 7) })}`}</Text>
                    {baseline.note ? <Text style={{ color: colors.foreground, fontSize: FONT.small, lineHeight: 18 }}>{baseline.note}</Text> : null}
                    {baseline.changes.length > 0 ? <Text style={{ color: muted, fontSize: FONT.meta, lineHeight: 17 }}>{baseline.changes.map(change => change.summary).join("; ")}</Text> : null}
                    {baseline.syncedAgentIds.length > 0 ? <Text style={{ color: muted, fontSize: FONT.meta }}>{t("historySynced", { count: baseline.syncedAgentIds.length })}</Text> : null}
                  </View>
                ))}
            </> : null}
          </View>
        </View> : null}
      </View>
    </View>
  );
}

function DesktopDecisionCard({ theme, t, decision, readOnly, busy, onResolve }: {
  theme: PluginTheme; t: Translate; decision: DesignDecision; readOnly: boolean; busy: boolean;
  onResolve(decisionId: string, chosenOptionId: string | null): Promise<void>;
}) {
  const colors = theme.colors;
  const recommended = decision.options.find(option => option.recommended) ?? decision.options[0];
  const [selected, setSelected] = useState<string | null>(decision.chosenOptionId ?? recommended?.id ?? null);
  const [error, setError] = useState<string | null>(null);
  const resolved = decision.status === "resolved";
  useEffect(() => { setSelected(decision.chosenOptionId ?? recommended?.id ?? null); }, [decision.id, decision.chosenOptionId, decision.status, recommended?.id]);
  const submit = async () => {
    if (busy || readOnly) return;
    setError(null);
    try { await onResolve(decision.id, selected); } catch (failure) { setError(describe(failure)); }
  };
  return <View style={{ padding: 10, gap: 6, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{`${decision.id} · ${decision.title}`}</Text>
      <Text style={{ color: resolved ? (colors.statusSuccess ?? colors.accent) : colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{resolved ? t("overviewDecisionResolved") : t("overviewDecisionOpen")}</Text>
    </View>
    {decision.blocking && !resolved ? <Text style={{ color: colors.statusWarning ?? colors.accent, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewDecisionBlocking")}</Text> : null}
    {decision.context ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, lineHeight: 17 }}>{decision.context}</Text> : null}
    {decision.options.map(option => {
      const on = selected === option.id;
      return <Pressable key={option.id} accessibilityRole="button" accessibilityLabel={option.label} accessibilityState={{ selected: on, disabled: readOnly }} disabled={readOnly}
        onPress={() => setSelected(option.id)}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28, paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.surface2 : "transparent" }}>
        <View style={{ width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: on ? colors.accent : colors.border, alignItems: "center", justifyContent: "center" }}>
          {on ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent }} /> : null}
        </View>
        <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.meta, fontWeight: on ? "600" : "400" }}>{option.label}{option.recommended ? ` · ${t("overviewDecisionRecommended")}` : ""}</Text>
      </Pressable>;
    })}
    {error ? <Text style={{ color: colors.statusDanger ?? colors.accent, fontSize: FONT.meta }}>{t("overviewDecisionFailed", { error })}</Text> : null}
    <Pressable accessibilityRole="button" accessibilityLabel={resolved ? t("overviewUpdateDecision") : t("overviewResolveDecision")} disabled={readOnly || busy} onPress={() => void submit()}
      style={{ minHeight: 30, alignItems: "center", justifyContent: "center", borderRadius: 7, backgroundColor: readOnly ? colors.surface2 : colors.accent, opacity: readOnly || busy ? 0.5 : 1 }}>
      <Text style={{ color: readOnly ? colors.foregroundMuted : colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{resolved ? t("overviewUpdateDecision") : t("overviewResolveDecision")}</Text>
    </Pressable>
  </View>;
}

/** Native "00 Overview & decisions" page for the desktop stage. */
function DesktopOverview({ theme, view, readOnly, readOnlyReason, t, onOpenArtboard, onOpenStage, onOpenReport, onResolveDecision }: {
  theme: PluginTheme; view: DesignView; readOnly: boolean; readOnlyReason?: string | null; t: Translate;
  onOpenArtboard(id: string): void; onOpenStage(stageId: string): void; onOpenReport(id: string): void;
  onResolveDecision(decisionId: string, chosenOptionId: string | null): Promise<void>;
}) {
  const colors = theme.colors;
  const manifest = view.manifest;
  const workflow = view.workflow;
  const { groups, other } = groupArtboardsByStage(view.stages, view.artboards);
  const pending = workflow.pendingChanges;
  const openDecisions = openDecisionsOf(workflow);
  const needsSync = needsDevSyncOf(workflow, view.devAgents);
  const openByArtboard = new Map<string, number>();
  for (const comment of view.comments) {
    if (comment.status === "resolved") continue;
    openByArtboard.set(comment.anchor.artboardId, (openByArtboard.get(comment.anchor.artboardId) ?? 0) + 1);
  }
  const overview = manifest?.overview;
  const goal = overview?.goal ?? manifest?.description ?? "";
  const audience = overview?.audience ?? "";
  const inScope = overview?.inScope ?? [];
  const outOfScope = overview?.outOfScope ?? [];
  const baseline = workflow.activeBaseline;
  const version = workflow.workingVersion;
  const section = { borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, padding: 14, gap: 8 } as const;
  const heading = { color: colors.foreground, fontSize: FONT.title, fontWeight: "600" as const };
  const mutedStyle = { color: colors.foregroundMuted, fontSize: FONT.meta, lineHeight: 17 };
  const bodyStyle = { color: colors.foreground, fontSize: FONT.body, lineHeight: 20 };

  const banner = (() => {
    if (readOnly && readOnlyReason) return { title: t("overviewArchived"), text: readOnlyReason, color: colors.foregroundMuted };
    if (workflow.state === "revising") return { title: t("overviewRevising", { version }), text: t("overviewRevisingBody", { baseline: baseline ?? "-", version }), color: colors.statusWarning ?? colors.accent };
    if (needsSync) return { title: t("overviewApprovedUnsynced", { version: baseline ?? version }), text: t("overviewApprovedUnsyncedBody"), color: colors.accent };
    if (workflow.state === "in_review") return { title: t("overviewAwaitingReview"), text: t("overviewAwaitingReviewBody", { version }), color: colors.statusWarning ?? colors.accent };
    if (workflow.state === "approved") return { title: t("overviewApproved", { version: baseline ?? version }), text: "", color: colors.statusSuccess ?? colors.accent };
    return null;
  })();

  const pendingTargetLabel = (change: { artboardId?: string; stageId?: string }) => {
    if (change.artboardId) return view.artboards.find(artboard => artboard.id === change.artboardId)?.title ?? change.artboardId;
    if (change.stageId) return view.stages.find(stage => stage.id === change.stageId)?.title ?? change.stageId;
    return t("overviewOverallChange");
  };

  return <View style={{ padding: 18, gap: 12 }}>
    {banner ? <View style={{ borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2, padding: 12, gap: 4 }}>
      <Text style={{ color: banner.color, fontSize: FONT.body, fontWeight: "600" }}>{banner.title}</Text>
      {banner.text ? <Text style={mutedStyle}>{banner.text}</Text> : null}
      {workflow.state === "revising" && pending.length > 0 ? <View style={{ gap: 4, marginTop: 4 }}>
        {pending.map((change, index) => (
          <Pressable key={index} accessibilityRole="button" accessibilityLabel={pendingTargetLabel(change)}
            onPress={() => { if (change.artboardId) onOpenArtboard(change.artboardId); else if (change.stageId) onOpenStage(change.stageId); else if (view.artboards[0]) onOpenArtboard(view.artboards[0].id); }}
            style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 }}>
            <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{`${t(changeKindKey(change.kind))} · ${pendingTargetLabel(change)}`}</Text>
            <Text numberOfLines={2} style={mutedStyle}>{change.summary}</Text>
          </Pressable>
        ))}
      </View> : null}
    </View> : null}

    <View style={section}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={[heading, { flex: 1 }]}>{t("overviewGoalTitle")}</Text>
        <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
          <Text style={{ color: colors.accent, fontSize: FONT.meta, fontWeight: "600" }}>{baseline ? t("overviewBaselineBadge", { version: baseline }) : t("overviewWorkingBadge", { version })}</Text>
        </View>
      </View>
      {!goal && !audience && inScope.length === 0 && outOfScope.length === 0 ? <Text style={mutedStyle}>{t("overviewNoGoal")}</Text> : <>
        {goal ? <View style={{ gap: 2 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewGoal")}</Text><Text style={bodyStyle}>{goal}</Text></View> : null}
        {audience ? <View style={{ gap: 2 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewAudience")}</Text><Text style={bodyStyle}>{audience}</Text></View> : null}
        {inScope.length > 0 ? <View style={{ gap: 2 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewInScope")}</Text>{inScope.map((item, index) => <Text key={index} style={bodyStyle}>{`· ${item}`}</Text>)}</View> : null}
        {outOfScope.length > 0 ? <View style={{ gap: 2 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewOutOfScope")}</Text>{outOfScope.map((item, index) => <Text key={index} style={bodyStyle}>{`· ${item}`}</Text>)}</View> : null}
      </>}
    </View>

    <View style={section}>
      <Text style={heading}>{t("overviewDecisionsTitle", { count: openDecisions.length })}</Text>
      {workflow.decisions.length === 0 ? <Text style={mutedStyle}>{t("overviewNoDecisions")}</Text>
        : [...workflow.decisions].sort((a, b) => Number(a.status === "resolved") - Number(b.status === "resolved")).map(decision =>
          <DesktopDecisionCard key={decision.id} theme={theme} t={t} decision={decision} readOnly={readOnly} busy={false} onResolve={onResolveDecision} />)}
    </View>

    <View style={section}>
      <Text style={heading}>{t("overviewStagesTitle")}</Text>
      {groups.map(({ stage, artboards }) => {
        const comments = artboards.reduce((sum, artboard) => sum + (openByArtboard.get(artboard.id) ?? 0), 0);
        const marks = new Set<string>();
        for (const artboard of artboards) {
          const change = pendingChangeOf(artboard.id, pending);
          if (change) marks.add(change.kind);
        }
        return <Pressable key={stage.id} accessibilityRole="button" accessibilityLabel={stage.title} disabled={artboards.length === 0}
          onPress={() => { const first = artboards[0]; if (first) onOpenArtboard(first.id); else onOpenStage(stage.id); }}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36, paddingHorizontal: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, opacity: artboards.length ? 1 : 0.55 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{stage.title}</Text>
            <Text numberOfLines={1} style={mutedStyle}>{[t("overviewStageMeta", { count: artboards.length }), comments > 0 ? t("overviewStageComments", { count: comments }) : null].filter(Boolean).join(" · ")}</Text>
          </View>
          {[...marks].map(kind => <Text key={kind} style={{ color: colors.accent, fontSize: FONT.meta, fontWeight: "600" }}>{t(changeMarkKey(kind as "added" | "modified" | "deprecated"))}</Text>)}
        </Pressable>;
      })}
      {other.length > 0 ? <Pressable accessibilityRole="button" accessibilityLabel={t("catalogOther")} onPress={() => other[0] && onOpenArtboard(other[0].id)}
        style={{ minHeight: 34, paddingHorizontal: 10, justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
        <Text style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{t("catalogOther")}</Text>
      </Pressable> : null}
    </View>

    <View style={section}>
      <Text style={heading}>{t("overviewReportsTitle", { count: view.reports.length })}</Text>
      {view.reports.length === 0 ? <Text style={mutedStyle}>{t("overviewNoReports")}</Text>
        : view.reports.map(report => <Pressable key={report.id} accessibilityRole="button" accessibilityLabel={report.title} onPress={() => onOpenReport(report.id)}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36, paddingHorizontal: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{report.title}</Text>
          <Text numberOfLines={1} style={mutedStyle}>{[t(reportKindKey(report.kind)), report.baselineVersion ?? null].filter(Boolean).join(" · ")}</Text>
        </Pressable>)}
    </View>
  </View>;
}

function reportKindKey(kind: AttachedReportMeta["kind"]): string {
  return kind === "research" ? "reportKind_research" : kind === "review" ? "reportKind_review" : kind === "verify" ? "reportKind_verify" : "reportKind_note";
}

interface ReportContent {
  meta: AttachedReportMeta;
  markdown?: string;
  html?: string;
  compare?: CompareReportBody;
}

type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "quote"; text: string }
  | { type: "code"; text: string }
  | { type: "rule" }
  | { type: "list"; ordered: boolean; items: string[] };

function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index] ?? "")) {
        code.push(lines[index] ?? "");
        index += 1;
      }
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { flush(); blocks.push({ type: "heading", level: heading[1]!.length, text: heading[2]!.trim() }); continue; }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flush(); blocks.push({ type: "rule" }); continue; }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const quoted: string[] = [quote[1] ?? ""];
      while (index + 1 < lines.length && /^\s*>\s?/.test(lines[index + 1] ?? "")) { index += 1; quoted.push(/^\s*>\s?(.*)$/.exec(lines[index] ?? "")?.[1] ?? ""); }
      blocks.push({ type: "quote", text: quoted.join(" ") });
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flush();
      const isOrdered = ordered !== null;
      const items: string[] = [(bullet?.[1] ?? ordered?.[1] ?? "").trim()];
      while (index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        const nextItem = isOrdered ? /^\s*\d+[.)]\s+(.*)$/.exec(next) : /^\s*[-*+]\s+(.*)$/.exec(next);
        if (!nextItem) break;
        index += 1;
        items.push((nextItem[1] ?? "").trim());
      }
      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }
    if (line.trim() === "") { flush(); continue; }
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/** Attached report reader: Markdown, comparison report (screenshots + checklist) or read-only HTML. */
function DesktopReport({ theme, meta, artboards, load, t }: {
  theme: PluginTheme; meta: AttachedReportMeta; artboards: ArtboardView[]; load(): Promise<ReportContent>; t: Translate;
}) {
  const colors = theme.colors;
  const [content, setContent] = useState<ReportContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [compareTab, setCompareTab] = useState<"pairs" | "checklist">("pairs");
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    load().then(next => { if (!live) return; setContent(next); setLoading(false); }, (failure: unknown) => { if (!live) return; setError(describe(failure)); setLoading(false); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta.id, meta.updatedAt, attempt]);

  if (loading) return <View style={{ padding: 24 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportLoading")}</Text></View>;
  if (error) return <View style={{ padding: 24, gap: 10 }}>
    <Text style={{ color: colors.statusDanger ?? colors.accent, fontSize: FONT.small }}>{t("reportFailed", { error })}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel={t("retry")} onPress={() => setAttempt(value => value + 1)} style={{ alignSelf: "flex-start", paddingHorizontal: 12, minHeight: 30, justifyContent: "center", borderRadius: 8, backgroundColor: colors.accent }}>
      <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{t("retry")}</Text>
    </Pressable>
  </View>;
  if (!content) return null;

  if (content.compare) {
    const compare = content.compare;
    const verdictLabel = compare.verdict === "pass" ? t("reportVerdictPass") : compare.verdict === "pass_with_notes" ? t("reportVerdictPassWithNotes") : t("reportVerdictBlocked");
    const verdictColor = compare.verdict === "pass" ? (colors.statusSuccess ?? colors.accent) : compare.verdict === "blocked" ? (colors.statusDanger ?? colors.accent) : (colors.statusWarning ?? colors.accent);
    return <View style={{ padding: 18, gap: 12 }}>
      <View style={{ gap: 6, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ color: verdictColor, fontSize: FONT.meta, fontWeight: "700" }}>{verdictLabel}</Text>
          {content.compare.baselineVersion || meta.baselineVersion ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta }}>{content.compare.baselineVersion ?? meta.baselineVersion}</Text> : null}
        </View>
        <Text selectable style={{ color: colors.foreground, fontSize: FONT.body, lineHeight: 20 }}>{compare.summary}</Text>
      </View>
      <View style={{ flexDirection: "row", gap: 4 }}>
        {(["pairs", "checklist"] as const).map(key => {
          const on = compareTab === key;
          const label = key === "pairs" ? t("reportTabCompare") : t("reportTabChecklist");
          return <Pressable key={key} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }} onPress={() => setCompareTab(key)}
            style={{ flex: 1, minHeight: 32, alignItems: "center", justifyContent: "center", borderRadius: 7, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.surface2 : colors.surface0 }}>
            <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: FONT.small, fontWeight: on ? "600" : "400" }}>{label}</Text>
          </Pressable>;
        })}
      </View>
      {compareTab === "pairs" ? (compare.pairs.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportPairsEmpty")}</Text>
        : compare.pairs.map((pair, index) => {
          const design = artboards.find(artboard => artboard.id === pair.artboardId) ?? null;
          const reference = artboards.find(artboard => artboard.file === pair.referenceFile) ?? null;
          return <View key={index} style={{ gap: 8, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{pair.title}</Text>
              <Text style={{ color: pair.matched ? (colors.statusSuccess ?? colors.accent) : (colors.statusWarning ?? colors.accent), fontSize: FONT.meta, fontWeight: "600" }}>{pair.matched ? t("reportPairMatched") : t("reportPairUnmatched")}</Text>
            </View>
            {pair.note ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 18 }}>{pair.note}</Text> : null}
            <View style={{ flexDirection: "row", gap: 10 }}>
              <View style={{ flex: 1, height: 260, borderRadius: 8, borderWidth: 1, borderColor: colors.border, overflow: "hidden", alignItems: "center", justifyContent: "center", backgroundColor: colors.surface0 }}>
                {design?.image ? <View style={{ width: "100%", height: "100%" }}>{createElement("img", { src: design.image, alt: pair.title, style: { width: "100%", height: "100%", objectFit: "contain" } } as never)}</View>
                  : design?.html ? createElement("iframe", { title: pair.title, sandbox: "allow-scripts", srcDoc: design.html, style: { border: 0, width: "100%", height: "100%", background: "#fff" } } as never)
                    : <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportShowDesign")}</Text>}
              </View>
              <View style={{ flex: 1, height: 260, borderRadius: 8, borderWidth: 1, borderColor: colors.border, overflow: "hidden", alignItems: "center", justifyContent: "center", backgroundColor: colors.surface0 }}>
                {reference?.image ? <View style={{ width: "100%", height: "100%" }}>{createElement("img", { src: reference.image, alt: pair.title, style: { width: "100%", height: "100%", objectFit: "contain" } } as never)}</View>
                  : <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportPairNoImage")}</Text>}
              </View>
            </View>
          </View>;
        }))
        : compare.checklist.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportChecklistEmpty")}</Text>
          : compare.checklist.map(item => <View key={item.id} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <Text style={{ color: item.checked ? (colors.statusSuccess ?? colors.accent) : colors.foregroundMuted, fontSize: FONT.title, fontWeight: "700" }}>{item.checked ? "✓" : "○"}</Text>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{item.label}</Text>
              <Text style={{ color: item.checked ? (colors.statusSuccess ?? colors.accent) : colors.foregroundMuted, fontSize: FONT.meta }}>{item.checked ? t("reportChecklistChecked") : t("reportChecklistUnchecked")}</Text>
              {item.evidence ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 18 }}>{item.evidence}</Text> : null}
            </View>
          </View>)}
    </View>;
  }
  if (content.html !== undefined) {
    return <View style={{ flex: 1, minHeight: 0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 16, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta }}>{t("reportHtmlHint")}</Text>
      </View>
      <View style={{ height: 720, borderWidth: 1, borderColor: colors.border }}>
        {createElement("iframe", { title: meta.title, sandbox: "allow-scripts", srcDoc: content.html, style: { border: 0, width: "100%", height: "100%", background: "#fff" } } as never)}
      </View>
    </View>;
  }
  const blocks = parseMarkdown(content.markdown ?? "");
  return <View style={{ padding: 18, gap: 10 }}>
    {blocks.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportMarkdownEmpty")}</Text>
      : blocks.map((block, index) => {
        if (block.type === "heading") {
          const size = block.level <= 1 ? 20 : block.level === 2 ? FONT.title : FONT.body;
          return <Text key={index} selectable style={{ color: colors.foreground, fontSize: size, fontWeight: "700", lineHeight: size + 6 }}>{block.text}</Text>;
        }
        if (block.type === "paragraph") return <Text key={index} selectable style={{ color: colors.foreground, fontSize: FONT.body, lineHeight: 21 }}>{block.text}</Text>;
        if (block.type === "quote") return <View key={index} style={{ borderLeftWidth: 3, borderLeftColor: colors.border, paddingLeft: 10 }}><Text selectable style={{ color: colors.foregroundMuted, fontSize: FONT.body, lineHeight: 20 }}>{block.text}</Text></View>;
        if (block.type === "rule") return <View key={index} style={{ height: 1, backgroundColor: colors.border }} />;
        if (block.type === "code") return <View key={index} style={{ padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text selectable style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 18, fontFamily: "monospace" }}>{block.text}</Text>
        </View>;
        return <View key={index} style={{ gap: 3 }}>
          {block.items.map((item, itemIndex) => <Text key={itemIndex} selectable style={{ color: colors.foreground, fontSize: FONT.body, lineHeight: 21 }}>{`${block.ordered ? `${itemIndex + 1}.` : "·"} ${item}`}</Text>)}
        </View>;
      })}
  </View>;
}
