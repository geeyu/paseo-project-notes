import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { Icon, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import { reconcileNowRpc, undoTaskTransitionRpc, watchWorkspaceStateSub } from "../shared/reconcile";
import { designLibraryListRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import {
  WORKSPACE_META_KEYS,
  emptySpaceChecklist,
  spaceChecklistMutateRpc,
  spaceChecklistReadRpc,
  spaceDismissNeedsYouRpc,
  spaceInboxRpc,
  spaceSetProjectRpc,
  type ChecklistItem,
  type NeedsYouItem,
  type SpaceChecklistFile,
  type SpaceChecklistMutationOp,
  type SpaceInboxEntry,
  type SpaceInboxSnapshot,
} from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import type { NotesServices } from "./board-controller";
import { designStatusBadge } from "./design";
import { useI18n } from "./i18n-client";
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  IconButton,
  StatusDot,
  fontSize,
  hairline,
  radius,
  relativeTime,
  space,
  toneColor,
  useOwnedText,
  type Tone,
} from "./kit";

type CockpitTab = "space" | "inbox" | "design";
type SafeComposer = ReturnType<typeof paseoClient.useComposers>[number];

interface HostAgentChatProps {
  agentId: string;
  hostId?: string;
  composer?: false | { controls?: "all" | "none"; placeholder?: string };
}

function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

function safeUiExport<K extends keyof typeof paseoUi>(name: K): (typeof paseoUi)[K] | undefined {
  try {
    return paseoUi[name];
  } catch {
    return undefined;
  }
}

const rawUseSubscription = safeClientExport("useSubscription");
const rawUseComposers = safeClientExport("useComposers");
const rawUseWorkspace = safeClientExport("useWorkspace");

function useSafeSubscription(workspaceId: string, onEvent: () => void): void {
  const input = useMemo(() => ({ workspaceId }), [workspaceId]);
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;
  const stable = useCallback(() => {
    cbRef.current();
  }, []);
  if (typeof rawUseSubscription === "function") {
    try {
      rawUseSubscription(watchWorkspaceStateSub, input, stable);
    } catch {
      // Older hosts or partial mocks without subscription context safely no-op.
    }
  }
}

function useSafeComposers(selector: paseoClient.PluginComposerSelector): readonly SafeComposer[] {
  if (typeof rawUseComposers === "function") {
    try {
      return rawUseComposers(selector);
    } catch {
      return [];
    }
  }
  return [];
}

function useSafeWorkspacePoolId(workspaceId: string): string | null {
  if (typeof rawUseWorkspace === "function") {
    try {
      const val = rawUseWorkspace(workspaceId, w => w.metadata?.[WORKSPACE_META_KEYS.POOL_ID]);
      return typeof val === "string" && val.trim() ? val.trim() : null;
    } catch {
      return null;
    }
  }
  return null;
}

function statusLabel(status: "todo" | "doing" | "done"): string {
  if (status === "doing") return t("boot.chatFooterDoing");
  if (status === "done") return t("boot.chatFooterDone");
  return t("boot.chatFooterTodo");
}

function statusTone(status: "todo" | "doing" | "done"): Tone {
  if (status === "doing") return "info";
  if (status === "done") return "success";
  return "neutral";
}

function needsYouIcon(kind: NeedsYouItem["kind"]): string {
  switch (kind) {
    case "permission":
      return "ShieldAlert";
    case "error":
      return "CircleAlert";
    case "decision":
      return "Scale";
    case "design_review":
      return "Palette";
    case "dev_sync":
      return "RefreshCw";
    default:
      return "AlertCircle";
  }
}

function needsYouTone(kind: NeedsYouItem["kind"]): Tone {
  if (kind === "error") return "danger";
  if (kind === "dev_sync") return "info";
  return "warning";
}

function spaceIndicatorTone(entry: SpaceInboxEntry): Tone {
  if (entry.attention === "error") return "danger";
  if (entry.attention === "permission") return "warning";
  if (entry.agentStatus === "running" || entry.agentStatus === "initializing" || entry.agentStatus === "waiting") {
    return "info";
  }
  if (entry.archived) return "neutral";
  return "success";
}

function lifecycleBadge(input: {
  lifecycleState?: string | null;
  openDecisions?: number;
  needsDevSync?: boolean;
  activeBaseline?: string | null;
  workingVersion?: string | null;
}): { label: string; tone: Tone } {
  const validStates = new Set(["drafting", "in_review", "approved", "implementing", "delivered", "revising"]);
  const state = input.lifecycleState && validStates.has(input.lifecycleState)
    ? (input.lifecycleState as "drafting" | "in_review" | "approved" | "implementing" | "delivered" | "revising")
    : "drafting";
  const badge = designStatusBadge({
    branch: null,
    commit: null,
    updatedAt: null,
    lifecycleState: state,
    openDecisions: input.openDecisions ?? 0,
    needsDevSync: Boolean(input.needsDevSync),
    activeBaseline: input.activeBaseline ?? null,
    workingVersion: input.workingVersion ?? null,
  });
  return badge ?? { label: t("boot.designPillDraft"), tone: "neutral" };
}

export type SpaceCockpitPanelProps = PluginWorkspacePanelProps & {
  services?: NotesServices;
};

/**
 * Right-split Space Cockpit panel (`project-notes`).
 * Three high-contrast tabs: Space live checklist, Global Space Inbox (with embedded live AgentChat), and Designs.
 */
export function SpaceCockpitPanel({
  theme,
  host,
  layout,
  workspaceId,
  navigation,
  tab,
  openScreen,
  services,
}: SpaceCockpitPanelProps) {
  useI18n({ full: true });
  const { colors } = theme;
  const baseFont = theme.fontSize?.base ?? fontSize.body;
  const inputFont = layout.compact || Platform.OS !== "web" ? Math.max(16, baseFont) : baseFont;
  const minTouch = layout.compact ? 44 : 32;

  const readChecklist = paseoClient.useRpc(spaceChecklistReadRpc);
  const mutateChecklist = paseoClient.useRpc(spaceChecklistMutateRpc);
  const readInbox = paseoClient.useRpc(spaceInboxRpc);
  const dismissNeedsYouRpc = paseoClient.useRpc(spaceDismissNeedsYouRpc);
  const setSpaceProject = paseoClient.useRpc(spaceSetProjectRpc);
  const readTaxonomy = paseoClient.useRpc(readTaxonomyRpc);
  const reconcileNow = paseoClient.useRpc(reconcileNowRpc);
  const undoTaskTransition = paseoClient.useRpc(undoTaskTransitionRpc);
  const listDesigns = paseoClient.useRpc(designLibraryListRpc);
  const toast = useToast();

  const metaPoolId = useSafeWorkspacePoolId(workspaceId);

  const [activeTab, setActiveTab] = useState<CockpitTab>("space");
  const [file, setFile] = useState<SpaceChecklistFile | null>(null);
  const [inbox, setInbox] = useState<SpaceInboxSnapshot | null>(null);
  const [pools, setPools] = useState<Pool[]>([]);
  const [selectedPoolOverride, setSelectedPoolOverride] = useState<string | null | undefined>(undefined);
  const [poolMenuOpen, setPoolMenuOpen] = useState(false);
  const [designs, setDesigns] = useState<DesignLibraryEntryView[]>([]);
  const [workspaceDesignKey, setWorkspaceDesignKey] = useState<string | null>(null);

  const [loadingChecklist, setLoadingChecklist] = useState(true);
  const [loadingInbox, setLoadingInbox] = useState(false);
  const [loadingDesigns, setLoadingDesigns] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [busyTag, setBusyTag] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [draft, setDraft] = useState("");
  const [undoItem, setUndoItem] = useState<{ id: string } | null>(null);
  const [trayExpanded, setTrayExpanded] = useState(false);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [showEmbeddedChat, setShowEmbeddedChat] = useState(false);
  const [undoneTasks, setUndoneTasks] = useState<Record<string, boolean>>({});

  const mountedRef = useRef(true);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setSelectedPoolOverride(undefined);
    setPoolMenuOpen(false);
  }, [workspaceId]);

  const loadChecklist = useCallback(async (silent = false) => {
    if (!silent) setLoadingChecklist(true);
    try {
      const next = await readChecklist({ workspaceId });
      if (!mountedRef.current) return;
      setFile(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!silent) setError(err instanceof Error ? err.message : t("board.readFailed"));
    } finally {
      if (mountedRef.current) setLoadingChecklist(false);
    }
  }, [readChecklist, workspaceId]);

  const loadInbox = useCallback(async (silent = false) => {
    if (!silent) setLoadingInbox(true);
    try {
      const next = await readInbox({});
      if (!mountedRef.current) return;
      setInbox(next);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!silent) setError(err instanceof Error ? err.message : t("board.readFailed"));
    } finally {
      if (mountedRef.current) setLoadingInbox(false);
    }
  }, [readInbox]);

  const loadPools = useCallback(async () => {
    try {
      const taxonomy = await readTaxonomy({});
      if (!mountedRef.current) return;
      setPools(taxonomy.pools ?? []);
    } catch {
      // Non-fatal: pool selector remains usable with unassigned fallback.
    }
  }, [readTaxonomy]);

  const loadDesigns = useCallback(async (silent = false) => {
    if (!silent) setLoadingDesigns(true);
    try {
      const result = await listDesigns({ filter: "designs", workspaceId });
      if (!mountedRef.current) return;
      const filtered = (result.designs ?? []).filter(d => d.kind !== "report" && d.key !== "reports");
      setDesigns(filtered);
      setWorkspaceDesignKey(result.workspaceDesignKey ?? null);
    } catch {
      // Non-fatal: linked designs from inbox still display.
    } finally {
      if (mountedRef.current) setLoadingDesigns(false);
    }
  }, [listDesigns, workspaceId]);

  useEffect(() => {
    void loadChecklist(false);
    void loadInbox(true);
    void loadPools();
    void loadDesigns(true);
  }, [loadChecklist, loadInbox, loadPools, loadDesigns]);

  // Real-time subscriptions: workspace-scoped for local checklist and global "*" for inbox.
  useSafeSubscription(workspaceId, () => {
    void loadChecklist(true);
    void loadDesigns(true);
  });
  useSafeSubscription("*", () => {
    void loadInbox(true);
  });

  const activeFile = file ?? emptySpaceChecklist(workspaceId);
  const regularItems = useMemo(() => {
    const list = activeFile.items.filter(item => item.kind !== "suggested");
    return [...list.filter(item => !item.done), ...list.filter(item => item.done)];
  }, [activeFile.items]);
  const suggestedItems = useMemo(
    () => activeFile.items.filter(item => item.kind === "suggested" && !item.done),
    [activeFile.items],
  );
  const openCount = useMemo(() => regularItems.filter(item => !item.done).length, [regularItems]);
  const doneCount = regularItems.length - openCount;

  const currentSpaceEntry = useMemo(
    () => inbox?.spaces.find(entry => entry.workspaceId === workspaceId) ?? null,
    [inbox, workspaceId],
  );
  const effectivePoolId = selectedPoolOverride !== undefined
    ? selectedPoolOverride
    : (metaPoolId ?? currentSpaceEntry?.poolId ?? null);
  const currentPoolName = useMemo(() => {
    if (!effectivePoolId) return currentSpaceEntry?.poolName ?? null;
    return pools.find(pool => pool.id === effectivePoolId)?.name ?? currentSpaceEntry?.poolName ?? null;
  }, [effectivePoolId, pools, currentSpaceEntry]);

  // Space-associated + same-project designs for Tab 3.
  const spaceAndProjectDesigns = useMemo(() => {
    const matchesSpace = (d: DesignLibraryEntryView) =>
      d.workspaceId === workspaceId
      || Boolean(d.workspaceIds?.includes(workspaceId))
      || Boolean(workspaceDesignKey && d.key === workspaceDesignKey);
    const spaceScoped = designs.filter(matchesSpace);
    const poolScoped = effectivePoolId
      ? designs.filter(d => !matchesSpace(d) && d.poolId === effectivePoolId)
      : [];
    return { spaceScoped, poolScoped, totalCount: spaceScoped.length + poolScoped.length };
  }, [designs, workspaceId, workspaceDesignKey, effectivePoolId]);

  const designCount = spaceAndProjectDesigns.totalCount || (currentSpaceEntry?.linkedDesigns.length ?? 0);
  const needsYouCount = inbox?.totals.needsYouCount ?? 0;

  // Dynamic tab title via stable destructured `setTitle`.
  const setTabTitle = tab?.setTitle;
  useEffect(() => {
    if (typeof setTabTitle !== "function") return;
    if (needsYouCount > 0) {
      setTabTitle(t("boot.headerHubNeeds", { count: needsYouCount }));
    } else if (openCount + doneCount > 0) {
      setTabTitle(t("boot.checklistPillLabel", { open: openCount, total: openCount + doneCount }));
    } else {
      setTabTitle(t("boot.headerHubTitle"));
    }
  }, [setTabTitle, needsYouCount, openCount, doneCount]);

  // Composer bridge for quote-to-composer.
  const workspaceAgentId = useMemo(() => {
    if (currentSpaceEntry?.agentId) return currentSpaceEntry.agentId;
    const fromDir = services?.directory.ready()
      ? services.directory.list().find(agent => agent.workspaceId === workspaceId)?.id
      : undefined;
    return fromDir ?? null;
  }, [currentSpaceEntry, services, workspaceId]);

  const focusedSelector = useMemo<paseoClient.PluginComposerSelector>(() => ({ focused: true }), []);
  const agentSelector = useMemo<paseoClient.PluginComposerSelector>(
    () => (workspaceAgentId ? { agentId: workspaceAgentId } : { focused: true }),
    [workspaceAgentId],
  );
  const focusedComposers = useSafeComposers(focusedSelector);
  const workspaceComposers = useSafeComposers(agentSelector);

  const clearUndoTimer = () => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  };

  const mutateSpaceChecklist = useCallback(async (targetWorkspaceId: string, op: SpaceChecklistMutationOp, tag: string) => {
    setBusyTag(tag);
    setError(null);
    try {
      const result = await mutateChecklist({ workspaceId: targetWorkspaceId, op });
      if (!mountedRef.current) return null;
      if (targetWorkspaceId === workspaceId) {
        setFile(result.file);
      }
      void loadInbox(true);
      return result;
    } catch (err) {
      if (!mountedRef.current) return null;
      setError(err instanceof Error ? err.message : t("board.operationFailed"));
      return null;
    } finally {
      if (mountedRef.current) setBusyTag(null);
    }
  }, [mutateChecklist, workspaceId, loadInbox]);

  const handleAdd = useCallback(async () => {
    const text = draft.trim();
    if (!text || busyTag) return;
    const result = await mutateSpaceChecklist(workspaceId, { type: "add", text, source: "user" }, "add");
    if (result) setDraft("");
  }, [draft, busyTag, mutateSpaceChecklist, workspaceId]);

  const handleToggleLocal = useCallback(async (item: ChecklistItem) => {
    if (busyTag) return;
    const nextDone = !item.done;
    const result = await mutateSpaceChecklist(workspaceId, { type: "toggle", id: item.id, done: nextDone }, `toggle:${item.id}`);
    if (result && nextDone) {
      clearUndoTimer();
      setUndoItem({ id: item.id });
      undoTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setUndoItem(null);
      }, 4_000);
    } else if (result && !nextDone && undoItem?.id === item.id) {
      clearUndoTimer();
      setUndoItem(null);
    }
  }, [busyTag, mutateSpaceChecklist, workspaceId, undoItem]);

  const handleUndoCheck = useCallback(async () => {
    if (!undoItem || busyTag) return;
    const targetId = undoItem.id;
    clearUndoTimer();
    setUndoItem(null);
    await mutateSpaceChecklist(workspaceId, { type: "toggle", id: targetId, done: false }, `undo:${targetId}`);
  }, [undoItem, busyTag, mutateSpaceChecklist, workspaceId]);

  const handleQuote = useCallback((item: ChecklistItem) => {
    const composer = focusedComposers[0] ?? workspaceComposers[0];
    if (composer) {
      composer.insertText(item.text);
      void composer.focus().catch(() => {});
      return;
    }
    void copyText(item.text).then(
      () => toast.show(t("cockpit.quoteToComposer"), { variant: "info" }),
      () => undefined,
    );
  }, [focusedComposers, workspaceComposers, toast]);

  const handlePromote = useCallback(async (targetWorkspaceId: string, item: ChecklistItem) => {
    if (busyTag) return;
    const result = await mutateSpaceChecklist(
      targetWorkspaceId,
      { type: "promote_task", id: item.id, ...(effectivePoolId ? { poolId: effectivePoolId } : {}) },
      `promote:${item.id}`,
    );
    if (result?.promotedTaskId) {
      toast.show(t("boot.promoteDone"), { variant: "success" });
    }
  }, [busyTag, mutateSpaceChecklist, effectivePoolId, toast]);

  const handleSelectPool = useCallback(async (poolId: string | null) => {
    setPoolMenuOpen(false);
    setSelectedPoolOverride(poolId);
    setBusyTag("set-pool");
    setError(null);
    try {
      await setSpaceProject({ workspaceId, poolId });
      if (!mountedRef.current) return;
      void loadInbox(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setSelectedPoolOverride(undefined);
      setError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      if (mountedRef.current) setBusyTag(null);
    }
  }, [setSpaceProject, workspaceId, loadInbox]);

  const handleReconcile = useCallback(async (targetWsId?: string, targetAgentId?: string | null) => {
    if (summarizing) return;
    setSummarizing(true);
    setError(null);
    try {
      await reconcileNow({
        scope: "workspace",
        workspaceId: targetWsId ?? workspaceId,
        ...(targetAgentId ? { agentId: targetAgentId } : {}),
        dryRun: false,
      });
      if (!mountedRef.current) return;
      toast.show(t("boot.summaryDone"), { variant: "success" });
      await Promise.all([loadChecklist(true), loadInbox(true), loadDesigns(true)]);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      if (mountedRef.current) setSummarizing(false);
    }
  }, [summarizing, reconcileNow, workspaceId, toast, loadChecklist, loadInbox, loadDesigns]);

  const handleDismissNeedsYou = useCallback(async (designRefs: string[]) => {
    if (!designRefs.length) return;
    const refSet = new Set(designRefs);
    setInbox(prev => {
      if (!prev) return prev;
      const nextNeeds = prev.needsYou.filter(item => !(item.designKey && item.designSlug && refSet.has(`${item.designKey}/${item.designSlug}`)));
      return { ...prev, needsYou: nextNeeds, totals: { ...prev.totals, needsYouCount: nextNeeds.length } };
    });
    try {
      await dismissNeedsYouRpc({ designRefs });
      if (mountedRef.current) {
        toast.show(t("cockpit.needsYouDismissed"), { variant: "success" });
        void loadInbox(true);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("board.operationFailed"));
        void loadInbox(true);
      }
    }
  }, [dismissNeedsYouRpc, toast, loadInbox]);

  const handleUndoTaskAuto = useCallback(async (projectId: string, itemId: string) => {
    const key = `${projectId}:${itemId}`;
    if (busyTag) return;
    setBusyTag(`undo-task:${key}`);
    setError(null);
    try {
      await undoTaskTransition({ projectId, itemId });
      if (!mountedRef.current) return;
      setUndoneTasks(prev => ({ ...prev, [key]: true }));
      toast.show(t("cockpit.undoAutoSuccess"), { variant: "success" });
      void loadInbox(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      if (mountedRef.current) setBusyTag(null);
    }
  }, [busyTag, undoTaskTransition, toast, loadInbox]);

  const openTargetSpace = useCallback((entry: { workspaceId?: string | null; agentId?: string | null }) => {
    if (entry.agentId && navigation?.openAgent) {
      navigation.openAgent({ agentId: entry.agentId });
      return;
    }
    if (entry.workspaceId && navigation?.openWorkspace) {
      navigation.openWorkspace({ workspaceId: entry.workspaceId });
      return;
    }
    if (entry.workspaceId && services?.openWorkspace) {
      services.openWorkspace(entry.workspaceId);
      return;
    }
    openScreen?.({ screenId: "notes" });
  }, [navigation, services, openScreen]);

  const handleNeedsYouJump = useCallback((item: NeedsYouItem) => {
    if (item.designKey && item.designSlug) {
      if (item.itemId && item.workspaceId === workspaceId && services?.openDesignDialog?.(item.itemId, item.agentId ?? undefined)) {
        return;
      }
      openScreen?.({
        screenId: "notes",
        params: {
          view: "design",
          design: `${item.designKey}/${item.designSlug}`,
          slug: item.designSlug,
          ...(item.itemId ? { itemId: item.itemId } : {}),
        },
      });
      return;
    }
    if (item.workspaceId && inbox?.spaces.some(s => s.workspaceId === item.workspaceId)) {
      setSelectedSpaceId(item.workspaceId);
      setShowEmbeddedChat(Boolean(item.agentId));
      return;
    }
    openTargetSpace({ workspaceId: item.workspaceId, agentId: item.agentId });
  }, [workspaceId, services, openScreen, inbox, openTargetSpace]);

  const openDesignCanvas = useCallback((design: { key: string; slug: string; noteId?: string | null; taskIds?: readonly string[]; workspaceId?: string | null }) => {
    const taskId = design.noteId ?? design.taskIds?.[0] ?? null;
    if (taskId && (!design.workspaceId || design.workspaceId === workspaceId)) {
      if (services?.openDesignDialog?.(taskId, workspaceAgentId ?? undefined)) return;
    }
    if (design.workspaceId === workspaceId || workspaceDesignKey === design.key) {
      if (services?.openLatestDesignDialog?.(workspaceId, workspaceAgentId ?? undefined, taskId ?? undefined)) return;
    }
    openScreen?.({
      screenId: "notes",
      params: {
        view: "design",
        design: `${design.key}/${design.slug}`,
        slug: design.slug,
        ...(taskId ? { itemId: taskId } : {}),
      },
    });
  }, [workspaceId, workspaceAgentId, workspaceDesignKey, services, openScreen]);

  const owned = useOwnedText(draft, setDraft, false);
  const selectedSpace = useMemo(
    () => (selectedSpaceId ? inbox?.spaces.find(entry => entry.workspaceId === selectedSpaceId) ?? null : null),
    [selectedSpaceId, inbox],
  );

  // Runtime probe for native embedded AgentChat with safe fallback for older hosts.
  const HostAgentChat = safeUiExport("AgentChat") as ComponentType<HostAgentChatProps> | undefined;

  const tabOptions: readonly { id: CockpitTab; label: string; icon: string; count?: number; tone?: Tone }[] = [
    { id: "space", label: t("cockpit.tabSpace"), icon: "ListChecks", count: openCount > 0 ? openCount : undefined },
    {
      id: "inbox",
      label: t("cockpit.tabInbox"),
      icon: "Inbox",
      count: needsYouCount > 0 ? needsYouCount : undefined,
      tone: needsYouCount > 0 ? "warning" : undefined,
    },
    { id: "design", label: t("cockpit.tabDesign"), icon: "Palette", count: designCount > 0 ? designCount : undefined },
  ];

  const totalOpenDecisions = useMemo(() => {
    if (spaceAndProjectDesigns.spaceScoped.length > 0) {
      return spaceAndProjectDesigns.spaceScoped.reduce((sum, d) => sum + (d.openDecisions ?? 0), 0);
    }
    return (currentSpaceEntry?.linkedDesigns ?? []).reduce((sum, d) => sum + (d.openDecisions ?? 0), 0);
  }, [spaceAndProjectDesigns.spaceScoped, currentSpaceEntry]);

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Top toolbar: project selector, summarize now, fullscreen board */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: space.xs + 2,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={currentPoolName ?? t("cockpit.projectUnassigned")}
          accessibilityState={{ expanded: poolMenuOpen }}
          onPress={() => setPoolMenuOpen(prev => !prev)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs + 2,
            minHeight: minTouch,
            maxWidth: "52%",
            paddingHorizontal: space.sm + 2,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: poolMenuOpen ? colors.accent : colors.border,
            backgroundColor: pressed || poolMenuOpen ? colors.surface2 : colors.surface1,
          })}
        >
          <Icon name="FolderKanban" size={14} color={currentPoolName ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
            {currentPoolName ?? t("cockpit.projectUnassigned")}
          </Text>
          <Icon name={poolMenuOpen ? "ChevronUp" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
        </Pressable>

        <View style={{ flex: 1 }} />

        <Button
          theme={theme}
          label={summarizing ? t("cockpit.summarizing") : t("cockpit.summarizeNow")}
          icon="Sparkles"
          size={layout.compact ? "lg" : "sm"}
          tone="accent"
          busy={summarizing}
          disabled={summarizing}
          onPress={() => void handleReconcile()}
        />
        <Button
          theme={theme}
          label={t("cockpit.openFullscreen")}
          icon="Maximize2"
          size={layout.compact ? "lg" : "sm"}
          variant="ghost"
          onPress={() => openScreen?.({ screenId: "notes" })}
        />
      </View>

      {/* Inline project pool selector dropdown */}
      {poolMenuOpen ? (
        <View
          style={{
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            gap: space.xs,
            borderBottomWidth: hairline,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cockpit.projectUnassigned")}
            onPress={() => void handleSelectPool(null)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              minHeight: minTouch,
              paddingHorizontal: space.sm + 2,
              borderRadius: radius.md,
              backgroundColor: pressed ? colors.surface2 : !effectivePoolId ? colors.surface0 : "transparent",
              borderWidth: !effectivePoolId ? hairline : 0,
              borderColor: colors.border,
            })}
          >
            <Icon name="CircleDashed" size={14} color={colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small }}>
              {t("cockpit.projectUnassigned")}
            </Text>
            {!effectivePoolId ? <Icon name="Check" size={14} color={toneColor(theme, "accent", "mark")} /> : null}
          </Pressable>
          {pools.map(pool => {
            const selected = effectivePoolId === pool.id;
            return (
              <Pressable
                key={pool.id}
                accessibilityRole="button"
                accessibilityLabel={pool.name}
                onPress={() => void handleSelectPool(pool.id)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  minHeight: minTouch,
                  paddingHorizontal: space.sm + 2,
                  borderRadius: radius.md,
                  backgroundColor: pressed ? colors.surface2 : selected ? colors.surface0 : "transparent",
                  borderWidth: selected ? hairline : 0,
                  borderColor: colors.border,
                })}
              >
                <Icon name="FolderKanban" size={14} color={selected ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>
                  {pool.name}
                </Text>
                {selected ? <Icon name="Check" size={14} color={toneColor(theme, "accent", "mark")} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* High-contrast 3-tab segmented switcher */}
      <View
        accessibilityRole="tablist"
        style={{
          flexDirection: "row",
          gap: space.xs,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        {tabOptions.map(option => {
          const selected = activeTab === option.id;
          return (
            <Pressable
              key={option.id}
              accessibilityRole="tab"
              accessibilityLabel={option.label}
              accessibilityState={{ selected }}
              onPress={() => {
                setActiveTab(option.id);
                if (option.id === "inbox") void loadInbox(true);
                if (option.id === "design") void loadDesigns(true);
              }}
              style={({ pressed }) => ({
                flex: 1,
                minWidth: 0,
                minHeight: layout.compact ? 44 : 36,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: space.xs,
                paddingHorizontal: space.xs + 2,
                borderRadius: radius.md,
                borderWidth: selected ? 1.5 : hairline,
                borderColor: selected ? colors.accent : colors.border,
                backgroundColor: selected ? colors.surface2 : pressed ? colors.surface1 : colors.surface0,
              })}
            >
              <Icon
                name={option.icon}
                size={14}
                color={option.tone ? toneColor(theme, option.tone, "mark") : selected ? toneColor(theme, "accent", "mark") : colors.foregroundMuted}
              />
              <Text
                numberOfLines={1}
                style={{
                  color: selected ? colors.foreground : colors.foregroundMuted,
                  fontSize: fontSize.small,
                  fontWeight: selected ? "600" : "500",
                }}
              >
                {option.label}
              </Text>
              {option.count !== undefined && option.count > 0 ? (
                <View
                  style={{
                    minWidth: 18,
                    height: 18,
                    paddingHorizontal: 5,
                    borderRadius: radius.full,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: option.tone ? toneColor(theme, option.tone, "mark") : colors.surface1,
                  }}
                >
                  <Text
                    style={{
                      color: option.tone ? "#0B1210" : colors.foreground,
                      fontSize: 11,
                      fontWeight: "700",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {option.count}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          );
        })}
      </View>

      {error ? (
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
          <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} />
        </View>
      ) : null}

      {/* TAB 1: Space Live Checklist */}
      {activeTab === "space" ? (
        <View style={{ flex: 1, minHeight: 0 }}>
          {/* Quick add bar */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, padding: space.md, paddingBottom: space.sm }}>
            <TextInput
              key={owned.generation}
              ref={owned.input}
              accessibilityLabel={t("cockpit.quickAddPlaceholder")}
              defaultValue={owned.seed}
              onChangeText={owned.onType}
              placeholder={t("cockpit.quickAddPlaceholder")}
              placeholderTextColor={colors.foregroundMuted}
              onSubmitEditing={() => void handleAdd()}
              maxLength={300}
              returnKeyType="done"
              blurOnSubmit={false}
              style={{
                flex: 1,
                minWidth: 0,
                minHeight: layout.compact ? 44 : 36,
                paddingHorizontal: space.sm + 2,
                borderRadius: radius.md,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                color: colors.foreground,
                fontSize: inputFont,
              }}
            />
            <Button
              theme={theme}
              label={t("cockpit.quickAddAction")}
              variant="primary"
              size={layout.compact ? "lg" : "md"}
              disabled={!draft.trim() || busyTag !== null}
              busy={busyTag === "add"}
              onPress={() => void handleAdd()}
            />
          </View>

          <ScrollView
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.lg, gap: space.sm }}
            keyboardShouldPersistTaps="handled"
          >
            {/* 1-line summary digest strip */}
            {activeFile.summaryDigest?.text ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: space.sm,
                  padding: space.sm + 2,
                  borderRadius: radius.md,
                  backgroundColor: colors.surface1,
                  borderWidth: hairline,
                  borderColor: colors.border,
                }}
              >
                <Icon name="Sparkles" size={14} color={toneColor(theme, "accent", "mark")} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                    {activeFile.summaryDigest.text}
                  </Text>
                  <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                    {[
                      activeFile.summaryDigest.headCommit ? activeFile.summaryDigest.headCommit.slice(0, 7) : null,
                      relativeTime(activeFile.summaryDigest.at),
                    ].filter(Boolean).join(" · ")}
                  </Text>
                </View>
              </View>
            ) : null}

            {/* Archive safety notice when archived Space still has open user checklist items */}
            {activeFile.archivedAt && openCount > 0 ? (
              <Banner theme={theme} tone="warning" message={t("boot.archiveWarnChecklist", { count: openCount })} />
            ) : null}

            {loadingChecklist && !file ? (
              <View style={{ paddingVertical: space.xl, alignItems: "center" }}>
                <ActivityIndicator color={colors.foregroundMuted} />
              </View>
            ) : regularItems.length === 0 && suggestedItems.length === 0 ? (
              <View style={{ alignItems: "center", gap: space.sm, paddingVertical: space.md }}>
                <EmptyState theme={theme} icon="Sparkles" title={t("cockpit.emptyChecklist")} tone="neutral" />
                <Button
                  theme={theme}
                  label={summarizing ? t("cockpit.summarizing") : t("cockpit.aiSummarizeAction")}
                  icon="Sparkles"
                  variant="primary"
                  size={layout.compact ? "lg" : "md"}
                  busy={summarizing}
                  disabled={summarizing}
                  onPress={() => void handleReconcile()}
                />
              </View>
            ) : (
              <>
                {regularItems.map(item => (
                  <View
                    key={item.id}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space.xs,
                      paddingVertical: 4,
                      paddingRight: space.xs,
                      borderRadius: radius.md,
                      borderWidth: hairline,
                      borderColor: colors.border,
                      backgroundColor: item.done ? colors.surface1 : colors.surface0,
                      opacity: item.done ? 0.72 : 1,
                    }}
                  >
                    <Pressable
                      accessibilityRole="checkbox"
                      accessibilityLabel={item.text}
                      accessibilityState={{ checked: item.done }}
                      disabled={busyTag !== null}
                      onPress={() => void handleToggleLocal(item)}
                      style={{
                        width: layout.compact ? 44 : 36,
                        minHeight: layout.compact ? 44 : 36,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Icon
                        name={item.done ? "CheckSquare" : "Square"}
                        size={18}
                        color={item.done ? toneColor(theme, "success", "mark") : colors.foregroundMuted}
                      />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("cockpit.quoteToComposer")}
                      onPress={() => handleQuote(item)}
                      style={{ flex: 1, minWidth: 0, paddingVertical: 6 }}
                    >
                      <Text
                        style={{
                          color: item.done ? colors.foregroundMuted : colors.foreground,
                          fontSize: baseFont,
                          lineHeight: 20,
                          textDecorationLine: item.done ? "line-through" : "none",
                        }}
                      >
                        {item.text}
                      </Text>
                    </Pressable>
                    {item.promotedTaskId ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("cockpit.promotedBadge")}
                        onPress={() => openScreen?.({ screenId: "notes", params: { itemId: item.promotedTaskId! } })}
                      >
                        <Badge theme={theme} label={t("cockpit.promotedBadge")} tone="success" />
                      </Pressable>
                    ) : (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("cockpit.promoteAction")}
                        disabled={busyTag !== null}
                        onPress={() => void handlePromote(workspaceId, item)}
                        hitSlop={6}
                        style={({ pressed }) => ({
                          minHeight: layout.compact ? 44 : 28,
                          paddingHorizontal: space.sm,
                          justifyContent: "center",
                          borderRadius: radius.sm,
                          backgroundColor: pressed ? colors.surface2 : toneColor(theme, "accent", "soft"),
                        })}
                      >
                        <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
                          {t("cockpit.promoteAction")}
                        </Text>
                      </Pressable>
                    )}
                    <IconButton
                      theme={theme}
                      icon="Trash2"
                      label={t("detail.delete")}
                      size="sm"
                      disabled={busyTag !== null}
                      onPress={() => void mutateSpaceChecklist(workspaceId, { type: "remove", id: item.id }, `rm:${item.id}`)}
                    />
                  </View>
                ))}

                {/* Dashed AI-discovered follow-ups */}
                {suggestedItems.length > 0 ? (
                  <View
                    style={{
                      marginTop: space.xs,
                      padding: space.sm + 2,
                      gap: space.xs + 2,
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderStyle: "dashed",
                      borderColor: toneColor(theme, "warning", "line"),
                      backgroundColor: toneColor(theme, "warning", "soft"),
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                      <Icon name="Sparkles" size={14} color={toneColor(theme, "warning", "mark")} />
                      <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                        {t("cockpit.aiSuggestedTitle")}
                      </Text>
                    </View>
                    {suggestedItems.map(item => (
                      <View
                        key={item.id}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.xs,
                          padding: space.sm,
                          borderRadius: radius.sm,
                          backgroundColor: colors.surface0,
                          borderWidth: hairline,
                          borderColor: colors.border,
                        }}
                      >
                        <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                          {item.text}
                        </Text>
                        <Button
                          theme={theme}
                          label={t("cockpit.acceptAction")}
                          size="sm"
                          tone="success"
                          disabled={busyTag !== null}
                          onPress={() => void mutateSpaceChecklist(workspaceId, { type: "accept", id: item.id }, `accept:${item.id}`)}
                        />
                        <Button
                          theme={theme}
                          label={t("cockpit.dismissAction")}
                          size="sm"
                          variant="ghost"
                          disabled={busyTag !== null}
                          onPress={() => void mutateSpaceChecklist(workspaceId, { type: "dismiss", id: item.id }, `dismiss:${item.id}`)}
                        />
                      </View>
                    ))}
                  </View>
                ) : null}

                {doneCount > 0 ? (
                  <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingTop: space.xs }}>
                    <Button
                      theme={theme}
                      label={t("cockpit.clearDone")}
                      icon="Trash2"
                      size="sm"
                      variant="ghost"
                      disabled={busyTag !== null}
                      onPress={() => void mutateSpaceChecklist(workspaceId, { type: "clear_done" }, "clear_done")}
                    />
                  </View>
                ) : null}
              </>
            )}
          </ScrollView>

          {/* 4-second inline undo bar */}
          {undoItem ? (
            <View style={{ padding: space.md, paddingTop: space.xs }}>
              <Banner
                theme={theme}
                tone="success"
                message={t("cockpit.checkedNotice")}
                action={{ label: t("cockpit.undoCheck"), onPress: () => void handleUndoCheck() }}
                onDismiss={() => {
                  clearUndoTimer();
                  setUndoItem(null);
                }}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {/* TAB 2: Global Space Inbox */}
      {activeTab === "inbox" ? (
        selectedSpace ? (
          <View style={{ flex: 1, minHeight: 0 }}>
            {/* Inline Space detail header */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.xs + 2,
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                borderBottomWidth: hairline,
                borderBottomColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Button
                theme={theme}
                label={t("cockpit.backToList")}
                icon="ArrowLeft"
                size={layout.compact ? "lg" : "sm"}
                variant="ghost"
                onPress={() => {
                  setSelectedSpaceId(null);
                  setShowEmbeddedChat(false);
                }}
              />
              <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <StatusDot theme={theme} tone={spaceIndicatorTone(selectedSpace)} />
                <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
                  {selectedSpace.title}
                </Text>
                {selectedSpace.poolName ? <Badge theme={theme} label={selectedSpace.poolName} tone="neutral" /> : null}
              </View>
              <Button
                theme={theme}
                label={summarizing ? t("cockpit.summarizing") : t("cockpit.summarizeNow")}
                icon="Sparkles"
                size={layout.compact ? "lg" : "sm"}
                tone="accent"
                busy={summarizing}
                disabled={summarizing}
                onPress={() => void handleReconcile(selectedSpace.workspaceId, selectedSpace.agentId)}
              />
              {selectedSpace.agentId ? (
                <Button
                  theme={theme}
                  label={showEmbeddedChat ? t("cockpit.inboxHideChat") : t("cockpit.inboxViewChat")}
                  icon="MessageSquare"
                  size={layout.compact ? "lg" : "sm"}
                  variant={showEmbeddedChat ? "primary" : "secondary"}
                  onPress={() => setShowEmbeddedChat(prev => !prev)}
                />
              ) : null}
              <Button
                theme={theme}
                label={t("cockpit.inboxOpenAgent")}
                icon="ArrowUpRight"
                size={layout.compact ? "lg" : "sm"}
                variant="secondary"
                onPress={() => openTargetSpace(selectedSpace)}
              />
            </View>

            {showEmbeddedChat && selectedSpace.agentId ? (
              <View style={{ flex: 1, minHeight: 0, padding: layout.compact ? space.xs : space.sm }}>
                {typeof HostAgentChat === "function" ? (
                  <View
                    style={{
                      flex: 1,
                      minHeight: 0,
                      borderRadius: radius.md,
                      borderWidth: hairline,
                      borderColor: colors.border,
                      overflow: "hidden",
                      backgroundColor: colors.surface0,
                    }}
                  >
                    <HostAgentChat agentId={selectedSpace.agentId} hostId={host.id} composer={{ controls: "none" }} />
                  </View>
                ) : (
                  <View
                    style={{
                      padding: space.md,
                      borderRadius: radius.md,
                      borderWidth: hairline,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.sm,
                    }}
                  >
                    <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.small }}>
                      {selectedSpace.title}
                    </Text>
                    <Button
                      theme={theme}
                      label={t("cockpit.inboxOpenAgent")}
                      icon="ArrowUpRight"
                      size="sm"
                      onPress={() => openTargetSpace(selectedSpace)}
                    />
                  </View>
                )}
              </View>
            ) : (
            <ScrollView
              style={{ flex: 1, minHeight: 0 }}
              contentContainerStyle={{ padding: space.md, gap: space.md }}
              keyboardShouldPersistTaps="handled"
            >

              {/* Space summary digest */}
              <View
                style={{
                  padding: space.sm + 2,
                  borderRadius: radius.md,
                  backgroundColor: colors.surface1,
                  borderWidth: hairline,
                  borderColor: colors.border,
                  gap: 4,
                }}
              >
                <Text style={{ color: selectedSpace.summaryDigest?.text ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 20 }}>
                  {selectedSpace.summaryDigest?.text ?? t("cockpit.inboxNoSummary")}
                </Text>
                {selectedSpace.summaryDigest ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                    {[
                      selectedSpace.summaryDigest.headCommit ? selectedSpace.summaryDigest.headCommit.slice(0, 7) : null,
                      relativeTime(selectedSpace.summaryDigest.at),
                    ].filter(Boolean).join(" · ")}
                  </Text>
                ) : null}
              </View>

              {/* Interactive live checklist for this Space */}
              <View style={{ gap: space.xs + 2 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("cockpit.inboxChecklistMeta", {
                    open: selectedSpace.checklistOpen,
                    total: selectedSpace.checklistOpen + selectedSpace.checklistDone,
                  })}
                </Text>
                {selectedSpace.items.filter(i => i.kind !== "suggested").length === 0 ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>
                    {t("cockpit.emptyChecklist")}
                  </Text>
                ) : (
                  selectedSpace.items
                    .filter(item => item.kind !== "suggested")
                    .map(item => (
                      <View
                        key={item.id}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.xs,
                          paddingVertical: 4,
                          paddingRight: space.xs,
                          borderRadius: radius.md,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                          opacity: item.done ? 0.72 : 1,
                        }}
                      >
                        <Pressable
                          accessibilityRole="checkbox"
                          accessibilityLabel={item.text}
                          accessibilityState={{ checked: item.done }}
                          disabled={busyTag !== null}
                          onPress={() =>
                            void mutateSpaceChecklist(
                              selectedSpace.workspaceId,
                              { type: "toggle", id: item.id, done: !item.done },
                              `detail-toggle:${item.id}`,
                            )
                          }
                          style={{
                            width: layout.compact ? 44 : 36,
                            minHeight: layout.compact ? 44 : 36,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Icon
                            name={item.done ? "CheckSquare" : "Square"}
                            size={18}
                            color={item.done ? toneColor(theme, "success", "mark") : colors.foregroundMuted}
                          />
                        </Pressable>
                        <Text
                          style={{
                            flex: 1,
                            minWidth: 0,
                            color: item.done ? colors.foregroundMuted : colors.foreground,
                            fontSize: baseFont,
                            textDecorationLine: item.done ? "line-through" : "none",
                          }}
                        >
                          {item.text}
                        </Text>
                        {item.promotedTaskId ? (
                          <Badge theme={theme} label={t("cockpit.promotedBadge")} tone="success" />
                        ) : (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t("cockpit.promoteAction")}
                            disabled={busyTag !== null}
                            onPress={() => void handlePromote(selectedSpace.workspaceId, item)}
                            hitSlop={6}
                            style={({ pressed }) => ({
                              minHeight: layout.compact ? 44 : 28,
                              paddingHorizontal: space.sm,
                              justifyContent: "center",
                              borderRadius: radius.sm,
                              backgroundColor: pressed ? colors.surface2 : toneColor(theme, "accent", "soft"),
                            })}
                          >
                            <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
                              {t("cockpit.promoteAction")}
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    ))
                )}
              </View>

              {/* Linked flat tasks with auto-summary and 1-click undo */}
              {selectedSpace.linkedTasks.length > 0 ? (
                <View style={{ gap: space.xs + 2 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("boot.keywordTasks")}
                  </Text>
                  {selectedSpace.linkedTasks.map(task => {
                    const undoKey = `${task.projectId}:${task.itemId}`;
                    const alreadyUndone = Boolean(undoneTasks[undoKey]);
                    return (
                      <View
                        key={undoKey}
                        style={{
                          padding: space.sm + 2,
                          gap: space.xs,
                          borderRadius: radius.md,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: colors.surface1,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
                          <Badge theme={theme} label={statusLabel(task.status)} tone={statusTone(task.status)} />
                          {task.lastActor === "reconciler" ? (
                            <Badge theme={theme} label={t("cockpit.autoFlowBadge")} tone="info" />
                          ) : null}
                          <Text numberOfLines={1} style={{ flex: 1, minWidth: 120, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                            {task.title}
                          </Text>
                          {task.hasUndo && !alreadyUndone ? (
                            <Button
                              theme={theme}
                              label={t("cockpit.undoAutoFlow")}
                              icon="RotateCcw"
                              size="sm"
                              tone="warning"
                              busy={busyTag === `undo-task:${undoKey}`}
                              disabled={busyTag !== null}
                              onPress={() => void handleUndoTaskAuto(task.projectId, task.itemId)}
                            />
                          ) : alreadyUndone ? (
                            <Badge theme={theme} label={t("boot.digestUndone")} tone="neutral" />
                          ) : null}
                        </View>
                        {task.autoSummary ? (
                          <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>
                            {task.autoSummary}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {/* Linked designs in this Space */}
              {selectedSpace.linkedDesigns.length > 0 ? (
                <View style={{ gap: space.xs + 2 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("cockpit.linkedDesignsTitle")}
                  </Text>
                  {selectedSpace.linkedDesigns.map(design => {
                    const badge = lifecycleBadge(design);
                    return (
                      <View
                        key={`${design.key}/${design.slug}`}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          padding: space.sm + 2,
                          borderRadius: radius.md,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: colors.surface1,
                        }}
                      >
                        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                            {design.title}
                          </Text>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
                            <Badge theme={theme} label={badge.label} tone={badge.tone} />
                            {design.openDecisions > 0 ? (
                              <Badge theme={theme} label={t("boot.rowBadgeNeeds", { count: design.openDecisions })} tone="warning" />
                            ) : null}
                          </View>
                        </View>
                        <Button
                          theme={theme}
                          label={t("cockpit.openCanvas")}
                          icon="Palette"
                          size="sm"
                          onPress={() => openDesignCanvas({ key: design.key, slug: design.slug, workspaceId: selectedSpace.workspaceId })}
                        />
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </ScrollView>
            )}
          </View>
        ) : (
          <ScrollView
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{ padding: space.md, gap: space.md }}
            keyboardShouldPersistTaps="handled"
          >
            {loadingInbox && !inbox ? (
              <View style={{ paddingVertical: space.xl, alignItems: "center" }}>
                <ActivityIndicator color={colors.foregroundMuted} />
              </View>
            ) : (
              <>
                {/* Needs You blocker strip — strictly hidden when 0 */}
                {inbox && inbox.needsYou.length > 0 ? (
                  <View
                    style={{
                      padding: space.sm + 2,
                      gap: space.sm,
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderColor: toneColor(theme, "warning", "line"),
                      backgroundColor: toneColor(theme, "warning", "soft"),
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
                      <Icon name="AlertTriangle" size={15} color={toneColor(theme, "warning", "mark")} />
                      <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                        {t("cockpit.needsYouTitle", { count: inbox.totals.needsYouCount || inbox.needsYou.length })}
                      </Text>
                      {inbox.needsYou.filter(i => Boolean(i.designKey && i.designSlug)).length >= 2 ? (
                        <Button
                          theme={theme}
                          label={t("cockpit.needsYouClearAll")}
                          size="sm"
                          variant="ghost"
                          onPress={() => void handleDismissNeedsYou(
                            [...new Set(inbox.needsYou.filter(i => i.designKey && i.designSlug).map(i => `${i.designKey}/${i.designSlug}`))],
                          )}
                        />
                      ) : null}
                    </View>
                    {inbox.needsYou.map(item => (
                      <View
                        key={item.id}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          padding: space.sm,
                          borderRadius: radius.sm,
                          backgroundColor: colors.surface0,
                          borderWidth: hairline,
                          borderColor: colors.border,
                        }}
                      >
                        <Icon name={needsYouIcon(item.kind)} size={15} color={toneColor(theme, needsYouTone(item.kind), "mark")} />
                        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                            {item.title}
                          </Text>
                          {item.subtitle ? (
                            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                              {item.subtitle}
                            </Text>
                          ) : null}
                        </View>
                        <Button
                          theme={theme}
                          label={t("cockpit.needsYouJump")}
                          icon="ArrowUpRight"
                          size="sm"
                          tone="warning"
                          onPress={() => handleNeedsYouJump(item)}
                        />
                        {item.designKey && item.designSlug ? (
                          <IconButton
                            theme={theme}
                            icon="X"
                            size="sm"
                            label={`${t("cockpit.needsYouDismiss")}: ${item.title}`}
                            onPress={() => void handleDismissNeedsYou([`${item.designKey}/${item.designSlug}`])}
                          />
                        ) : null}
                      </View>
                    ))}
                  </View>
                ) : null}

                {/* Collapsible active-spaces open checklist tray */}
                {inbox && inbox.totals.openChecklistItems > 0 ? (
                  <View
                    style={{
                      padding: space.sm + 2,
                      gap: space.xs + 2,
                      borderRadius: radius.md,
                      borderWidth: hairline,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <Icon name="ListChecks" size={14} color={toneColor(theme, "accent", "mark")} />
                      <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
                        {t("cockpit.activeSpacesTray", {
                          spaces: inbox.totals.activeSpacesWithChecklist,
                          count: inbox.totals.openChecklistItems,
                        })}
                      </Text>
                      <Button
                        theme={theme}
                        label={trayExpanded ? t("cockpit.collapseTray") : t("cockpit.expandTray")}
                        size="sm"
                        variant="ghost"
                        onPress={() => setTrayExpanded(prev => !prev)}
                      />
                    </View>
                    {trayExpanded ? (
                      <View style={{ gap: space.xs }}>
                        {inbox.spaces
                          .filter(s => s.checklistOpen > 0)
                          .slice(0, 6)
                          .map(s => (
                            <Pressable
                              key={`tray:${s.workspaceId}`}
                              accessibilityRole="button"
                              accessibilityLabel={s.title}
                              onPress={() => {
                                setSelectedSpaceId(s.workspaceId);
                                setShowEmbeddedChat(false);
                              }}
                              style={({ pressed }) => ({
                                flexDirection: "row",
                                alignItems: "center",
                                gap: space.sm,
                                minHeight: layout.compact ? 44 : 32,
                                paddingHorizontal: space.sm,
                                borderRadius: radius.sm,
                                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                              })}
                            >
                              <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
                                {s.title}
                              </Text>
                              <Badge
                                theme={theme}
                                label={t("cockpit.inboxChecklistMeta", {
                                  open: s.checklistOpen,
                                  total: s.checklistOpen + s.checklistDone,
                                })}
                                tone="accent"
                              />
                            </Pressable>
                          ))}
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {/* All active Spaces list */}
                <View style={{ gap: space.sm }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("cockpit.inboxSpacesTitle")}
                  </Text>
                  {!inbox || inbox.spaces.length === 0 ? (
                    <EmptyState
                      theme={theme}
                      icon="Inbox"
                      title={t("cockpit.inboxEmpty")}
                      tone="neutral"
                      action={{
                        label: t("cockpit.instantStartSpace"),
                        icon: "Plus",
                        onPress: () => openScreen?.({ screenId: "notes" }),
                      }}
                    />
                  ) : (
                    inbox.spaces.map(entry => {
                      const total = entry.checklistOpen + entry.checklistDone;
                      return (
                        <Pressable
                          key={entry.workspaceId}
                          accessibilityRole="button"
                          accessibilityLabel={entry.title}
                          onPress={() => {
                            setSelectedSpaceId(entry.workspaceId);
                            setShowEmbeddedChat(false);
                          }}
                          style={({ pressed }) => ({
                            padding: space.md,
                            gap: space.xs + 2,
                            borderRadius: radius.md,
                            borderWidth: hairline,
                            borderColor: entry.workspaceId === workspaceId ? colors.accent : colors.border,
                            backgroundColor: pressed ? colors.surface2 : colors.surface1,
                          })}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
                            <StatusDot theme={theme} tone={spaceIndicatorTone(entry)} />
                            <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
                              {entry.title}
                            </Text>
                            {entry.poolName ? <Badge theme={theme} label={entry.poolName} tone="neutral" /> : null}
                            <Badge
                              theme={theme}
                              label={t("cockpit.inboxChecklistMeta", { open: entry.checklistOpen, total })}
                              tone={entry.checklistOpen > 0 ? "accent" : "neutral"}
                            />
                          </View>
                          <Text
                            numberOfLines={1}
                            style={{
                              color: entry.summaryDigest?.text ? colors.foreground : colors.foregroundMuted,
                              fontSize: fontSize.small,
                              lineHeight: 19,
                            }}
                          >
                            {entry.summaryDigest?.text ?? t("cockpit.inboxNoSummary")}
                          </Text>
                        </Pressable>
                      );
                    })
                  )}
                </View>
              </>
            )}
          </ScrollView>
        )
      ) : null}

      {/* TAB 3: Linked & Project Designs */}
      {activeTab === "design" ? (
        <ScrollView
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ padding: space.md, gap: space.md }}
          keyboardShouldPersistTaps="handled"
        >
          {totalOpenDecisions > 0 ? (
            <Banner theme={theme} tone="warning" message={t("boot.archiveWarnDecisions", { count: totalOpenDecisions })} />
          ) : null}

          {loadingDesigns && designs.length === 0 && !currentSpaceEntry?.linkedDesigns.length ? (
            <View style={{ paddingVertical: space.xl, alignItems: "center" }}>
              <ActivityIndicator color={colors.foregroundMuted} />
            </View>
          ) : spaceAndProjectDesigns.totalCount === 0 && (currentSpaceEntry?.linkedDesigns.length ?? 0) === 0 ? (
            <EmptyState
              theme={theme}
              icon="Palette"
              title={t("cockpit.noLinkedDesigns")}
              tone="neutral"
              action={{
                label: t("designLibrary.openLibrary"),
                icon: "Library",
                onPress: () => openScreen?.({ screenId: "notes", params: { view: "design" } }),
              }}
            />
          ) : (
            <>
              {spaceAndProjectDesigns.spaceScoped.length > 0 ? (
                <View style={{ gap: space.sm }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("cockpit.linkedDesignsTitle")}
                  </Text>
                  {spaceAndProjectDesigns.spaceScoped.map(design => (
                    <DesignCockpitCard
                      key={`${design.key}/${design.slug}`}
                      theme={theme}
                      compact={layout.compact}
                      title={design.title}
                      lifecycleState={design.lifecycleState}
                      openDecisions={design.openDecisions ?? 0}
                      needsDevSync={design.needsDevSync}
                      activeBaseline={design.activeBaseline}
                      workingVersion={design.workingVersion}
                      onOpen={() => openDesignCanvas(design)}
                    />
                  ))}
                </View>
              ) : (currentSpaceEntry?.linkedDesigns.length ?? 0) > 0 ? (
                <View style={{ gap: space.sm }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("cockpit.linkedDesignsTitle")}
                  </Text>
                  {currentSpaceEntry!.linkedDesigns.map(design => (
                    <DesignCockpitCard
                      key={`${design.key}/${design.slug}`}
                      theme={theme}
                      compact={layout.compact}
                      title={design.title}
                      lifecycleState={design.lifecycleState}
                      openDecisions={design.openDecisions}
                      needsDevSync={design.needsDevSync}
                      onOpen={() => openDesignCanvas({ key: design.key, slug: design.slug, workspaceId })}
                    />
                  ))}
                </View>
              ) : null}

              {spaceAndProjectDesigns.poolScoped.length > 0 ? (
                <View style={{ gap: space.sm }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {currentPoolName ?? t("boot.designTitle")}
                  </Text>
                  {spaceAndProjectDesigns.poolScoped.map(design => (
                    <DesignCockpitCard
                      key={`pool:${design.key}/${design.slug}`}
                      theme={theme}
                      compact={layout.compact}
                      title={design.title}
                      lifecycleState={design.lifecycleState}
                      openDecisions={design.openDecisions ?? 0}
                      needsDevSync={design.needsDevSync}
                      activeBaseline={design.activeBaseline}
                      workingVersion={design.workingVersion}
                      onOpen={() => openDesignCanvas(design)}
                    />
                  ))}
                </View>
              ) : null}
            </>
          )}
        </ScrollView>
      ) : null}
    </View>
  );
}

function DesignCockpitCard({
  theme,
  compact,
  title,
  lifecycleState,
  openDecisions,
  needsDevSync,
  activeBaseline,
  workingVersion,
  onOpen,
}: {
  theme: PluginTheme;
  compact: boolean;
  title: string;
  lifecycleState?: string | null;
  openDecisions: number;
  needsDevSync?: boolean;
  activeBaseline?: string | null;
  workingVersion?: string | null;
  onOpen: () => void;
}) {
  const { colors } = theme;
  const badge = lifecycleBadge({ lifecycleState, openDecisions, needsDevSync, activeBaseline, workingVersion });
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        padding: space.md,
        borderRadius: radius.md,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: theme.fontSize?.base ?? fontSize.body, fontWeight: "600" }}>
          {title}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" }}>
          <Badge theme={theme} label={badge.label} tone={badge.tone} />
          {openDecisions > 0 ? (
            <Badge theme={theme} label={t("boot.rowBadgeNeeds", { count: openDecisions })} tone="warning" />
          ) : null}
        </View>
      </View>
      <Button
        theme={theme}
        label={t("cockpit.openCanvas")}
        icon="Palette"
        size={compact ? "lg" : "sm"}
        onPress={onOpen}
      />
    </View>
  );
}
