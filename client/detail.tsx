import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { useRpc, type PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { cloneElement, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readHistoryRpc, readTaskContextRpc, writeBoardRpc, type BoardItem, type BoardProject } from "../shared/board";
import { effectiveItemPoolId, sanitizeDisplayTitle } from "../shared/display-labels";
import { designLibraryCreateBlankRpc, designLibraryListRpc, designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import { ancestorChain, collectDescendantIds } from "../shared/tree";
import { Banner, Button, Chip, IconButton, aria, clampedPillLabel, control, dcProps, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "./kit";
import { isWeb } from "./platform/capabilities";
import { AgentPickerList, agentDisplayName } from "./agent-picker";
import type { CallRpc } from "./canvas/types";
import { type NoteActions } from "./ui";
import { getTaskMutationService, nextMutationRequestId } from "./mutations/task-mutation-service";
import { createRpcDispatcher, openTaskCommitDiff, type ResolvedDesignAuthorityRef } from "./primitives/host-bridge";
import { DesignLinkPickerModal, unlinkDesignFromTask } from "./primitives/design-link-picker";
import { ReparentPicker } from "./primitives/reparent-picker";
import {
  TaskActivityFoldFrame, TaskBodySection, TaskImagePreviewModal, TaskLinkedDesignsSection,
  TaskMovePoolModal, TaskNewDesignModal, buildDesignTitleMap, createSubtaskFields,
} from "./primitives/task-detail-shared";
import { TaskSnapshotCard, hasTaskSnapshotContent } from "./primitives/task-snapshot-card";
import { TaskSubtasksSection } from "./primitives/task-subtasks-section";
import { UnifiedTaskHeader } from "./primitives/unified-task-header";
import { invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "./queries/keys";
import { LaunchHistory, type LaunchLinks } from "./launch-ui";
import { DesignListCard, designStatusList } from "./design";
import { issuesForWorkflow, workflowsReadRpc } from "../shared/workflows";
import { cancelQueuedRpc, launchOptionsRpc, orchestrateRpc, type DesignStatus } from "../shared/launch";
import { designWorkflowId, defaultWorkflowStartsDesign, issueLevel } from "./workflow-form";
import type { SpacePage } from "../shared/spaces";
import { type MediaImage } from "./media";
import { launchEntries, primaryLaunch, type LaunchEntry, type LaunchPhase } from "./launch-status";
import { pagePhase, pageRole } from "./space-page-helpers";

export interface QuickToggle { on: boolean; template: boolean; toggle(): void }

const FAILED_PHASES = new Set(["failed", "rejected", "check"]);
const ACTIVE_LAUNCH_PHASES = new Set(["running", "starting", "launching"]);
const QUERY_OPTS = { retry: false, staleTime: 30_000, refetchOnWindowFocus: false } as const;

/** A note's launches from the shared directory and records; the detail and the phone footer read the same phase. */
export function detailLaunchInfo(launches: LaunchLinks | undefined, itemId: string): { entries: LaunchEntry[]; primary: LaunchEntry | null; phase: LaunchPhase | null; launchId: string | null; agentId: string | null } {
  const entries = launches ? launchEntries(launches.directory, itemId, launches.records(itemId)) : [];
  const primary = primaryLaunch(entries);
  return { entries, primary, phase: primary?.phase ?? null, launchId: primary?.launchId ?? null, agentId: primary?.agentId ?? null };
}

export type DetailActionId = "restore" | "copy" | "choose" | "start" | "edit" | "session" | "designMain" | "wake" | "reopen" | "delete" | "queued" | "cancelQueued";

export interface DetailActionSpec {
  id: DetailActionId; label: string; icon: string; variant: "primary" | "secondary";
  tone?: "info" | "danger"; disabled: boolean; busy: boolean;
}

export interface DetailActionInput {
  item: BoardItem; phase: LaunchPhase | null; launchId?: string | null; pages?: readonly SpacePage[];
  design?: DesignStatus | null; startDesign?: boolean; busy?: boolean; cancelling?: boolean;
  hasSession?: boolean; hasChooseAgent?: boolean; hasDesignAction?: boolean; blocked?: boolean;
}

export interface DetailActionResolution {
  isQueued: boolean; isRunning: boolean; waiting: boolean; failed: boolean; needImplement: boolean;
  designNeedsAttention: boolean; designOpens: boolean; queuedLaunchId: string | null;
  queuedPosition: number | undefined; actions: DetailActionSpec[];
}

/** One state machine for a note's primary actions shared by desktop inline row and phone sticky footer. */
export function resolveDetailActions(input: DetailActionInput): DetailActionResolution {
  const { item, phase, launchId = null, pages = [], design = null, startDesign = false, busy = false, cancelling = false,
    hasSession = false, hasChooseAgent = false, hasDesignAction = false, blocked = false } = input;
  const trashed = item.deletedAt !== null;
  const queuedPages = pages.filter(p => pagePhase(p) === "queued").sort((a, b) => a.at.localeCompare(b.at));
  const queuedPage = queuedPages.find(p => p.launchId === launchId) ?? queuedPages[0];
  const queuedPosition = queuedPage ? queuedPages.indexOf(queuedPage) + 1 : undefined;
  const queuedLaunchId = queuedPage?.launchId ?? (phase === "queued" ? launchId : null);
  const isQueued = phase === "queued" || (queuedPages.length > 0 && (!phase || !ACTIVE_LAUNCH_PHASES.has(phase)));
  const isRunning = (phase !== null && ACTIVE_LAUNCH_PHASES.has(phase)) || pages.some(p => pagePhase(p) === "running");
  const hasImplementPage = pages.some(p => pageRole(p) === "implement");
  const needImplement = !hasImplementPage && pages.some(p => pageRole(p) === "design" && ["idle", "archived", "ended"].includes(pagePhase(p)));
  const waiting = phase === "needs" || phase === "unread";
  const failed = phase !== null && FAILED_PHASES.has(phase);
  const designApproved = design?.lifecycleState === "approved" || design?.lifecycleState === "implementing";
  const designNeedsAttention = design?.lifecycleState === "in_review" || design?.lifecycleState === "revising" || (designApproved && Boolean(design?.needsDevSync));
  const designOpens = designApproved && !design?.needsDevSync && !hasImplementPage;
  const legacyImplement = needImplement && !design?.lifecycleState;
  const blockedStart = busy || blocked;
  const isPooledTask = item.kind === "task" && (item.poolId ?? item.projectId) !== INBOX_PROJECT_ID;
  const startLabel = isPooledTask
    ? (designOpens ? t("detailUi.developFromDesign") : legacyImplement ? t("detailUi.implementDesign") : startDesign ? t("detail.startDesign") : t("detail.start"))
    : (legacyImplement ? t("detailUi.implementDesign") : t("detail.start"));
  const designMainLabel = design?.lifecycleState === "in_review" ? t("detailUi.reviewDesign")
    : design?.lifecycleState === "revising" ? t("detailUi.viewRevision") : t("detailUi.syncDev");
  const spec = (id: DetailActionId, label: string, icon: string, variant: DetailActionSpec["variant"], extra: Partial<DetailActionSpec> = {}): DetailActionSpec =>
    ({ id, label, icon, variant, disabled: false, busy: false, ...extra });
  const copy = spec("copy", t("detail.copy"), "Copy", item.kind === "prompt" && !trashed ? "primary" : "secondary");
  const edit = spec("edit", t("detail.edit"), "Pencil", "secondary", { disabled: busy, busy });
  const start = spec("start", startLabel, "Play", item.kind === "prompt" ? "secondary" : "primary", { tone: item.kind === "prompt" ? "info" : undefined, disabled: blockedStart, busy });
  const choose = hasChooseAgent ? spec("choose", t("detail.chooseAgent"), "Bot", "secondary", { disabled: busy }) : null;
  const session = hasSession ? spec("session", t("detailUi.openSession"), "ArrowUpRight", "primary") : null;
  const designMain = hasDesignAction ? spec("designMain", designMainLabel, "Palette", "primary") : null;
  const wake = spec("wake", t("detailUi.wake"), "RotateCcw", session ? "secondary" : "primary", { disabled: blockedStart, busy });
  const reopen = spec("reopen", t("detailUi.reopen"), "RotateCcw", "primary", { busy });
  const queued = spec("queued", queuedPosition ? t("detailUi.queuedPosition", { position: queuedPosition }) : t("detailUi.queued"), "Clock", "primary", { disabled: true });
  const cancelQueued = queuedLaunchId ? spec("cancelQueued", t("detailUi.cancelQueued"), "X", "secondary", { busy: cancelling, disabled: busy }) : null;

  const rawActions: (DetailActionSpec | null)[] = trashed ? [spec("restore", t("detail.restore"), "RotateCcw", "primary", { busy }), copy]
    : item.kind !== "task" ? [copy, choose, start, edit]
    : item.status === "done" ? [reopen, session, copy, edit]
    : isQueued ? [queued, cancelQueued, edit]
    : designNeedsAttention && designMain ? [designMain, session, edit, copy]
    : designOpens || needImplement ? [start, session, edit, copy]
    : isRunning || waiting ? [session ?? wake, edit, copy]
    : failed ? [wake, session, edit, copy]
    : phase ? [session ?? wake, copy, edit]
    : [start, choose, edit, copy];
  return {
    isQueued, isRunning, waiting, failed, needImplement, designNeedsAttention, designOpens, queuedLaunchId, queuedPosition,
    actions: rawActions.filter((a): a is DetailActionSpec => a !== null),
  };
}

/** Exposed pin and priority toggles for the detail header; trashed notes render their own restore/purge actions. */
export function DetailMarkButtons({ theme, item, busy, size = "md", compact = false, onUpdate }: {
  theme: PluginTheme; item: BoardItem; busy: boolean; size?: "sm" | "md"; compact?: boolean;
  onUpdate(patch: Partial<Pick<BoardItem, "pinned" | "priority">>): void;
}) {
  const { colors } = theme;
  const edge = compact ? (size === "sm" ? control.compactSm : control.compactMd) : (size === "sm" ? control.sm : control.md);
  const renderMark = (key: "pin" | "priority", on: boolean, label: string, icon: string, tone: "warning" | "danger", onPress: () => void) => (
    <Pressable key={key} testID={`detail-${key}`} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on, disabled: busy }}
      disabled={busy} onPress={onPress} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          width: edge, height: edge, flexShrink: 0, alignItems: "center", justifyContent: "center",
          borderRadius: radius.md, borderWidth: hairline, borderColor: on ? toneColor(theme, tone, "line") : "transparent",
          backgroundColor: on ? toneColor(theme, tone, "soft") : pressed ? colors.surface2 : hovered ? colors.surface1 : "transparent",
          opacity: busy ? 0.5 : pressed ? 0.8 : 1,
        };
      }}>
      <Icon name={icon} size={size === "sm" ? iconSize.md : iconSize.lg} color={on ? toneColor(theme, tone, "mark") : colors.foregroundMuted} />
    </Pressable>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xxs }}>
      {renderMark("pin", item.pinned, item.pinned ? t("detail.unpin") : t("detail.pin"), "Pin", "warning", () => onUpdate({ pinned: !item.pinned }))}
      {renderMark("priority", item.priority === "high", item.priority === "high" ? t("detail.unmarkPriority") : t("detail.markPriority"),
        "Flag", "danger", () => onUpdate({ priority: item.priority === "high" ? "normal" : "high" }))}
    </View>
  );
}

/** Unified 5-block task detail sheet (`L1 -> L2` progressive hierarchy), 100% isomorphic with TaskDialog. */
export function NoteDetail({
  theme, item, project, actions, busy, compact, hostId, onRestoreVersion, onRepairHistory, quick, launches, design,
  onOpenDesign, onRequestNewDesign, onOpenAuthorityDesign: _onOpenAuthorityDesign, onOpenDesignArtboard: _onOpenDesignArtboard,
  onOpenDesignReport, onOpenCommit, wsLayout = null, poolName, repoName: _repoName, pools, onFiling, hideStart = false,
  hideEdit = false, onBindWorkspace, onUnbindWorkspace, onStart, onProfileChange, onOpenSession, onManage: _onManage,
  onPromoteToTask, onPromoteToDesign, spaceInfo = null, spacePages, onOpenSpace, primaryFooter = false, allItems,
  onOpenItem, onCreateSubtask, onQuickCreateSubtask, onReparent, onPromote, onDemote, onNestedOverlayChange,
}: {
  theme: PluginTheme; item: BoardItem; project: Pick<BoardProject, "id" | "name" | "path" | "retired">; actions: NoteActions; busy: boolean; compact: boolean; hostId: string;
  onRestoreVersion?: (revision: number) => void; onRepairHistory?: (revision: number) => Promise<boolean>;
  quick?: QuickToggle; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (slug?: string | null, designKey?: string | null) => void;
  onRequestNewDesign?: () => void; onOpenAuthorityDesign?: (target: ResolvedDesignAuthorityRef) => void;
  onOpenDesignArtboard?: (artboardId: string, slug?: string | null, designKey?: string | null) => void; onOpenDesignReport?: (reportId: string, slug?: string | null, designKey?: string | null) => void;
  onOpenCommit?: (sha: string) => void; wsLayout?: PluginWorkspaceLayout | null;
  poolName?: string; repoName?: string | null; pools?: readonly { id: string; name: string }[]; onFiling?: (poolId: string | null) => void;
  hideStart?: boolean; hideEdit?: boolean; onBindWorkspace?: () => void; onUnbindWorkspace?: (launchId: string) => void;
  onStart?: (profileId?: string) => void; onProfileChange?: (profileId: string | null) => void;
  onOpenSession?: (agentId: string) => void; onManage?: () => void; onPromoteToTask?: () => void; onPromoteToDesign?: () => void;
  spaceInfo?: { workspaceId: string } | null; spacePages?: readonly SpacePage[]; onOpenSpace?: (workspaceId?: string) => void;
  primaryFooter?: boolean; allItems?: readonly BoardItem[]; onOpenItem?: (target: BoardItem) => void;
  onCreateSubtask?: (parent: BoardItem) => void; onQuickCreateSubtask?: (parent: BoardItem, title: string) => Promise<void>;
  onReparent?: (target: BoardItem, nextParentId: string | null) => Promise<boolean> | void;
  onPromote?: (target: BoardItem) => void; onDemote?: (target: BoardItem, orderedSiblingIds?: readonly string[]) => void;
  onNestedOverlayChange?: (open: boolean) => void;
}) {
  const { colors } = theme, trashed = item.deletedAt !== null;
  const [activityOpen, setActivityOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewRevision, setPreviewRevision] = useState<number | null>(null);
  const [repairRevision, setRepairRevision] = useState<number | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const [reparentOpen, setReparentOpen] = useState(false);
  const [linkDesignOpen, setLinkDesignOpen] = useState(false);
  const [unlinkingKey, setUnlinkingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [newDesignOpen, setNewDesignOpen] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);

  useEffect(() => { setRepairRevision(null); setActionError(null); }, [item.id, item.revision]);
  useEffect(() => {
    setSelectedProfileId(null); setAgentMenuOpen(false); setActivityOpen(false); setHistoryOpen(false);
    setMoveOpen(false); setReparentOpen(false); setLinkDesignOpen(false); setUnlinkingKey(null);
    setImagePreview(null); setNewDesignOpen(false); onProfileChange?.(null);
  }, [item.id]);

  const onNestedOverlayChangeRef = useRef(onNestedOverlayChange);
  onNestedOverlayChangeRef.current = onNestedOverlayChange;
  const nestedOverlayOpen = moveOpen || imagePreview !== null || newDesignOpen || reparentOpen || linkDesignOpen;
  useEffect(() => { onNestedOverlayChangeRef.current?.(nestedOverlayOpen); }, [nestedOverlayOpen]);
  useEffect(() => () => { onNestedOverlayChangeRef.current?.(false); }, []);

  const loadHistory = useRpc(readHistoryRpc);
  const loadTaskContext = useRpc(readTaskContextRpc);
  const writeBoard = useRpc(writeBoardRpc);
  const listDesignLibrary = useRpc(designLibraryListRpc);
  const updateDesignMeta = useRpc(designLibraryUpdateMetaRpc);
  const createBlankDesign = useRpc(designLibraryCreateBlankRpc);
  const cancelQueuedRpcCall = useRpc(cancelQueuedRpc);
  const orchestrateDesign = useRpc(orchestrateRpc);
  const loadLaunchOptions = useRpc(launchOptionsRpc);
  const readWorkflows = useRpc(workflowsReadRpc);
  const toast = useToast();
  const queryClient = usePluginQueryClient();
  const mutationService = useMemo(() => getTaskMutationService(hostId, queryClient), [hostId, queryClient]);
  const designCallRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([[designLibraryListRpc, listDesignLibrary], [designLibraryUpdateMetaRpc, updateDesignMeta], [designLibraryCreateBlankRpc, createBlankDesign]]),
    [createBlankDesign, listDesignLibrary, updateDesignMeta],
  );

  const taskContextQuery = useQuery({
    queryKey: queryKeys.taskContext(hostId, item.id),
    queryFn: () => loadTaskContext({ itemId: item.id, projectId: item.projectId }).catch(() => null),
    enabled: item.kind === "task" || item.bodyTruncated === true,
    ...QUERY_OPTS,
  });
  const hydratedTask = taskContextQuery.data?.task;
  const contextSummaries = taskContextQuery.data?.summaries;
  const displayItem = useMemo<BoardItem>(() => {
    if (!hydratedTask || hydratedTask.id !== item.id || hydratedTask.revision < item.revision) return item;
    return {
      ...item, body: hydratedTask.body, bodyTruncated: false,
      ...(hydratedTask.snapshot !== undefined ? { snapshot: hydratedTask.snapshot } : {}),
      ...(hydratedTask.autoSummary !== undefined ? { autoSummary: hydratedTask.autoSummary } : {}),
    };
  }, [item, hydratedTask]);

  const workflows = useQuery({
    queryKey: queryKeys.workflows(hostId, currentLanguage()),
    queryFn: () => readWorkflows({}),
    enabled: item.kind === "task" && !trashed,
    ...QUERY_OPTS,
  });
  const startDesign = workflows.data ? defaultWorkflowStartsDesign(workflows.data.config) : false;
  const activeWorkflowId = workflows.data?.config.workflows.default;
  const blockers = activeWorkflowId ? issuesForWorkflow(workflows.data!.issues, activeWorkflowId).filter(issue => issueLevel(issue) === "error") : [];
  const history = useQuery({
    queryKey: ["project-notes", "history", hostId, item.projectId, item.id, item.revision],
    queryFn: () => loadHistory({ projectId: item.projectId, itemId: item.id }),
    enabled: activityOpen && historyOpen,
    ...QUERY_OPTS,
  });
  const versions = history.data?.versions ?? [];
  const preview = versions.find(v => v.revision === previewRevision);
  const designs = designStatusList(design);
  const linkedDesignRefs = useMemo(() => designs.filter(e => Boolean(e.key && e.slug)).map(e => `${e.key}/${e.slug}`), [designs]);
  const designTitles = useMemo(() => buildDesignTitleMap(designs), [designs]);
  const canCreateDesign = item.kind === "task" && !trashed;
  const isWorkNode = item.kind === "task" || item.kind === "idea";
  const isInboxNode = !trashed && isWorkNode && (item.status === "inbox" || item.kind === "idea");

  const activeAll = useMemo(() => (allItems ?? []).filter(entry => entry.deletedAt === null), [allItems]);
  const ancestors = useMemo(() => (allItems ? ancestorChain(allItems, item.id) : []), [allItems, item.id]);
  const subtaskDescendants = useMemo(() => {
    if (!allItems || !isWorkNode) return [];
    const descIds = collectDescendantIds(activeAll, item.id);
    return descIds.size === 0 ? [] : activeAll.filter(entry => descIds.has(entry.id));
  }, [allItems, activeAll, item.id, isWorkNode]);

  const openSiblingOrChild = onOpenItem ?? actions.open;
  const triggerCreateSubtask = onCreateSubtask ?? actions.createSubtask;
  const triggerReparent = onReparent ?? actions.reparent;
  const triggerPromote = onPromote ?? actions.promote;
  const triggerDemote = onDemote ?? actions.demote;
  const currentParent = useMemo(() => (item.parentId && allItems ? allItems.find(e => e.id === item.parentId) ?? null : null), [item.parentId, allItems]);

  const moveFromInboxToTodo = () => {
    if (busy) return;
    if (onPromoteToTask) { onPromoteToTask(); return; }
    if (actions.moveToTodo) { actions.moveToTodo(item); return; }
    if (item.kind === "idea") actions.update(item, { kind: "task", status: "todo", workType: item.workType ?? "requirement" });
    else actions.status(item, "todo");
  };

  const handleQuickCreateSubtask = async (title: string) => {
    if (trashed) return;
    if (onQuickCreateSubtask) { await onQuickCreateSubtask(item, title); return; }
    await mutationService.writeBoard({
      queryClient, hostId, projectId: item.projectId, queueKey: item.projectId,
      requestId: nextMutationRequestId("detail-add-subtask"), compactResponse: true,
      execute: input => writeBoard(input),
      operation: { type: "create", fields: createSubtaskFields(item, title) },
      invalidate: { itemId: item.id, includeDashboard: true },
    });
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDashboard: true });
    toast?.show?.(t("cockpit.taskCreated"), { variant: "success" });
  };

  const handleUnlinkDesign = async (entry: DesignStatus) => {
    if (trashed || !entry.key || !entry.slug || unlinkingKey) return;
    const ref = `${entry.key}/${entry.slug}`;
    setUnlinkingKey(ref); setActionError(null);
    try {
      await unlinkDesignFromTask({ callRpc: designCallRpc, queryClient, hostId, taskId: item.id, design: { key: entry.key, slug: entry.slug } });
      toast?.show?.(t("vNext.linkDesignSaved"), { variant: "success" });
    } catch (failure) {
      setActionError(errorMessage(failure, t("board.operationFailed")));
    } finally {
      setUnlinkingKey(null);
    }
  };

  const projectLabel = sanitizeDisplayTitle(poolName) ?? sanitizeDisplayTitle(project?.name) ?? t("board.unnamedProject");
  const itemPoolId = effectiveItemPoolId(item);
  const canMove = !trashed && isWorkNode && Boolean(onFiling) && ((pools?.length ?? 0) > 0 || itemPoolId !== null);
  const launch = detailLaunchInfo(launches, item.id);
  const openSession = launch.agentId ? () => { (onOpenSession ?? launches?.open)?.(launch.agentId!); } : undefined;
  const resolution = resolveDetailActions({
    item, phase: launch.phase === "ended" ? null : launch.phase, launchId: launch.launchId, pages: spacePages ?? [],
    design, startDesign, busy, cancelling, hasSession: openSession !== undefined,
    hasChooseAgent: !trashed && onStart !== undefined, hasDesignAction: onOpenDesign !== undefined, blocked: blockers.length > 0,
  });
  const showAgentPicker = resolution.actions.some(a => a.id === "start" || a.id === "wake") && onStart !== undefined;
  const agentOptions = useQuery({
    queryKey: queryKeys.launchOptions(hostId, currentLanguage(), "detail"),
    queryFn: () => loadLaunchOptions({}),
    enabled: showAgentPicker, retry: false, staleTime: 60_000, refetchOnWindowFocus: false,
  });
  const agents = agentOptions.data?.agents ?? [];
  const selectedAgent = agents.find(a => a.id === selectedProfileId);
  const agentTrigger = (
    <Pressable key="agent" testID="detail-agent-trigger" accessibilityRole="button" accessibilityLabel={t("detail.chooseAgent")}
      accessibilityState={{ expanded: agentMenuOpen }} {...aria({ expanded: agentMenuOpen })} disabled={busy}
      hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : undefined}
      onPress={() => { if (!busy) setAgentMenuOpen(v => !v); }}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          flexDirection: "row", alignItems: "center", justifyContent: "center", flexShrink: 0, borderWidth: hairline,
          gap: primaryFooter ? 5 : space.xs + 2, minHeight: primaryFooter ? control.compactSm : control.md,
          paddingHorizontal: primaryFooter ? 10 : space.md, borderRadius: primaryFooter ? radius.full : radius.md,
          borderColor: agentMenuOpen ? colors.accent : colors.border,
          backgroundColor: agentMenuOpen ? toneColor(theme, "accent", "soft") : pressed || hovered ? colors.surface2 : colors.surface1,
          opacity: busy ? 0.5 : 1,
        };
      }}>
      {primaryFooter ? null : <Icon name="Bot" size={iconSize.lg} color={colors.foreground} />}
      <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(primaryFooter ? 160 : 180), color: colors.foreground, fontSize: primaryFooter ? fontSize.meta : fontSize.body, fontWeight: "500" }}>
        {selectedAgent ? agentDisplayName(selectedAgent) : t("detailUi.defaultAgent")}
      </Text>
      <Icon name={agentMenuOpen ? "ChevronUp" : "ChevronDown"} size={primaryFooter ? iconSize.sm : iconSize.md} color={colors.foregroundMuted} />
    </Pressable>
  );
  const agentPicker = (
    <AgentPickerList theme={theme} agents={agents} selectedId={selectedProfileId}
      onSelect={id => { setSelectedProfileId(id); setAgentMenuOpen(false); onProfileChange?.(id); }}
      loading={agentOptions.isPending} error={agentOptions.isError ? errorMessage(agentOptions.error, t("launchUi.requestFailed")) : null}
      onRetry={() => void agentOptions.refetch()} maxHeight={320} disabled={busy} elevated testID="detail-agent-list" />
  );

  const submitNewDesignAi = async (brief: string) => {
    const workflow = designWorkflowId(workflows.data?.config);
    const receipt = await orchestrateDesign({
      launchId: `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`,
      sourceProjectId: item.projectId, itemId: item.id, projectId: item.projectId,
      ...(item.repoId ? { repoId: item.repoId } : {}), ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
      ...(workflow ? { workflow } : {}), brief,
    });
    if (receipt.error) throw new Error(receipt.error);
    toast.show(t("detail.newDesignStarted"), { variant: "success" });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] });
    void queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] });
    if (receipt.agentId) (onOpenSession ?? launches?.open)?.(receipt.agentId);
  };

  const cancelQueued = async () => {
    if (!resolution.queuedLaunchId || cancelling) return;
    setCancelling(true); setActionError(null);
    try {
      await cancelQueuedRpcCall({ launchId: resolution.queuedLaunchId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId, "item", item.id] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] }),
      ]);
    } catch (failure) { setActionError(errorMessage(failure, t("board.operationFailed"))); }
    finally { setCancelling(false); }
  };

  const actionPress: Partial<Record<DetailActionId, () => void>> = {
    restore: () => actions.restore(item), copy: () => actions.copy(displayItem), start: () => actions.start(item),
    edit: () => actions.edit(displayItem), session: openSession, designMain: onOpenDesign ? () => onOpenDesign() : undefined,
    wake: () => onStart ? onStart(selectedProfileId ?? undefined) : actions.start(item), reopen: () => actions.status(item, "todo"),
    delete: () => actions.remove(item), queued: () => undefined, cancelQueued: () => void cancelQueued(),
  };
  const hiddenActions: Partial<Record<DetailActionId, true>> = {
    ...(hideStart ? { start: true, choose: true, wake: true, queued: true, cancelQueued: true, reopen: true } : {}),
    ...(hideEdit ? { edit: true } : {}),
  };
  const rowActions = resolution.actions.filter(a => !hiddenActions[a.id] && !(item.kind === "task" && a.id === "copy"));
  const rowHasChoose = rowActions.some(a => a.id === "choose");
  const rowEntries: { key: string; node: ReactElement; custom?: boolean }[] = [];
  for (const action of rowActions) {
    if (action.id === "choose") { if (showAgentPicker) rowEntries.push({ key: "agent", node: agentTrigger, custom: true }); continue; }
    rowEntries.push({
      key: action.id,
      node: <Button key={action.id} theme={theme} label={action.label} icon={action.icon} variant={action.variant} tone={action.tone} compact={compact} grow={compact} busy={action.busy} disabled={action.disabled}
        onPress={(action.id === "start" || action.id === "wake") && onStart ? () => onStart(selectedProfileId ?? undefined) : actionPress[action.id] ?? (() => undefined)} />,
    });
    if ((action.id === "start" || action.id === "wake") && showAgentPicker && !rowHasChoose) rowEntries.push({ key: "agent", node: agentTrigger, custom: true });
  }

  const inlineActions = !(compact && hideStart && hideEdit && !trashed);
  const showSubtasksSection = isWorkNode && (trashed ? subtaskDescendants.length > 0 : (allItems !== undefined || Boolean(triggerCreateSubtask)));
  const activitySummary = [
    launch.entries.length > 0 ? t("vNext.activityFoldSummary", { sessions: launch.entries.length }) : null,
    item.historyCount ? t("detail.historySummary", { count: item.historyCount }) : null,
  ].filter(Boolean).join(t("ui.metaSeparator")) || null;

  return (
    <View {...dcProps("unified-task-sheet")} style={{ gap: space.lg }}>
      {/* 1. Header & Actions */}
      <View style={{ gap: space.sm }}>
        <UnifiedTaskHeader
          theme={theme} item={item} ancestors={ancestors} projectLabel={projectLabel} parentTitle={currentParent?.title ?? null}
          compact={compact} busy={busy} canMove={canMove} metaTestID="detail-meta" showTrashedBanner={trashed}
          onSelectAncestor={id => { const target = allItems?.find(e => e.id === id); if (target) openSiblingOrChild(target); }}
          onPromoteSelf={!trashed && triggerPromote && item.parentId ? () => triggerPromote(item) : undefined}
          onChangeStatus={isWorkNode && !trashed ? status => {
            if (item.kind === "idea" && status !== "inbox") actions.update(item, { kind: "task", status, workType: item.workType ?? "requirement" });
            else if (status !== item.status) actions.status(item, status);
          } : undefined}
          onOpenMove={canMove ? () => setMoveOpen(true) : undefined}
          onOpenReparent={!trashed && isWorkNode && allItems !== undefined && triggerReparent ? () => setReparentOpen(true) : undefined}
          onUndoAutoTransition={actions.undoAutoTransition ? () => actions.undoAutoTransition?.(item) : undefined}
          extraMeta={!trashed && quick && item.kind === "prompt"
            ? <Chip theme={theme} icon="Zap" label={quick.on ? t("detail.quickOn") : t("detail.quickOff")} selected={quick.on} compact={compact} tone={quick.on ? "violet" : undefined} onPress={() => { if (!busy) quick.toggle(); }} />
            : undefined}
        />
        {isInboxNode ? (
          <View testID="detail-inbox-shortcut" style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <Icon name="Inbox" size={iconSize.md} color={colors.foregroundMuted} />
            <Text style={{ flex: 1, minWidth: 140, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("detail.inboxBannerHint")}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
              <Button theme={theme} label={t("detail.moveInboxToTodo")} icon="CheckSquare" size="sm" compact={compact} variant="secondary" disabled={busy} onPress={moveFromInboxToTodo} />
              {onPromoteToDesign ? <Button theme={theme} label={t("detail.promoteToDesign")} icon="Palette" size="sm" compact={compact} variant="secondary" disabled={busy} onPress={onPromoteToDesign} /> : null}
            </View>
          </View>
        ) : null}
        {!trashed && item.kind === "task" && resolution.waiting ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
            <Chip theme={theme} label={t("detailUi.waitingConfirm")} tone="warning" selected />
            <Text style={{ flex: 1, minWidth: 120, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("detailUi.waitingHint")}</Text>
          </View>
        ) : null}
        {!trashed && resolution.failed && launch.primary?.error ? <Banner theme={theme} tone="danger" message={launch.primary.error} /> : null}
        {blockers.length ? <Banner theme={theme} tone="warning" message={blockers[0]!.message} /> : null}
        {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}
        {inlineActions && !primaryFooter ? (
          <View style={{ gap: space.sm }}>
            <View testID="detail-action-row" style={{ flexDirection: "row", alignItems: "stretch", flexWrap: "wrap", gap: space.sm, minHeight: control.md }}>
              {rowEntries.map((entry, index) => entry.custom ? entry.node
                : cloneElement(entry.node as ReactElement<{ grow?: boolean; variant?: string }>, index === 0 ? { grow: true } : { grow: false, variant: "secondary" }))}
            </View>
            {showAgentPicker && agentMenuOpen ? agentPicker : null}
          </View>
        ) : null}
        {primaryFooter && showAgentPicker ? (
          <View testID="detail-agent-picker" style={{ gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
                <Icon name="Bot" size={iconSize.md} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("editor.execAgent")}</Text>
              </View>
              {agentTrigger}
            </View>
            {agentMenuOpen ? agentPicker : null}
          </View>
        ) : null}
      </View>

      {/* 2. Task Description */}
      <View {...dcProps("section-body")} style={{ gap: space.xs + 2 }}>
        <TaskBodySection theme={theme} body={displayItem.body} hostId={hostId} compact={compact} busy={busy} trashed={trashed} hasMarkdown
          testID="detail-body" emptyTestID="detail-empty-body-btn" onOpenImage={setImagePreview} onEditBody={() => actions.edit(displayItem)} />
        {quick?.on && item.kind === "prompt" && !trashed ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
            {quick.template ? t("detail.quickTemplateHint") : t("detail.quickHint")}
          </Text>
        ) : null}
      </View>

      {/* 3. Subtasks Tree */}
      {showSubtasksSection ? (
        <TaskSubtasksSection
          theme={theme} parentId={item.id} descendants={subtaskDescendants} compact={compact} busy={busy} readOnly={trashed} compactEmpty
          onSelectSubtask={openSiblingOrChild}
          onToggleStatus={!trashed ? (child, nextStatus) => actions.status(child, nextStatus) : undefined}
          onQuickCreateSubtask={!trashed ? handleQuickCreateSubtask : undefined}
          onCreateSubtask={!trashed && triggerCreateSubtask ? () => triggerCreateSubtask(item) : undefined}
          onPromote={!trashed ? triggerPromote : undefined} onDemote={!trashed ? triggerDemote : undefined}
        />
      ) : null}

      {/* 4. Linked Designs */}
      {canCreateDesign || designs.length > 0 ? (
        <TaskLinkedDesignsSection
          theme={theme} count={designs.length} compact={compact} busy={busy} canManage={canCreateDesign}
          sectionTestID="detail-designs" linkTestID="detail-link-design-btn" newTestID="detail-new-design-btn"
          onLinkExisting={() => setLinkDesignOpen(true)}
          onNewDesign={() => { if (onRequestNewDesign) onRequestNewDesign(); else setNewDesignOpen(true); }}
        >
          {designs.map((entry, index) => {
            const refKey = entry.key && entry.slug ? `${entry.key}/${entry.slug}` : null;
            return (
              <View key={refKey ?? entry.slug ?? index} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <DesignListCard theme={theme} status={entry} onOpen={onOpenDesign} onOpenReport={onOpenDesignReport} />
                </View>
                {canCreateDesign && refKey ? (
                  <IconButton testID={`detail-unlink-design-${entry.slug}`} theme={theme} icon="Unlink" size="sm" compact={compact}
                    label={t("vNext.unlinkDesign")} disabled={busy || unlinkingKey === refKey} onPress={() => { void handleUnlinkDesign(entry); }} />
                ) : null}
              </View>
            );
          })}
        </TaskLinkedDesignsSection>
      ) : null}

      {/* 5. AI Session Summary Stream */}
      {hasTaskSnapshotContent(displayItem.snapshot, displayItem.autoSummary, undefined, contextSummaries) ? (
        <View testID="detail-snapshot">
          <TaskSnapshotCard
            snapshot={displayItem.snapshot ?? null} autoSummary={displayItem.autoSummary} summaries={contextSummaries}
            designTitles={designTitles} theme={theme} compact={compact}
            commitActionMode={onOpenCommit || wsLayout ? "diff" : "copy"}
            onOpenCommit={sha => {
              if (onOpenCommit) onOpenCommit(sha);
              else openTaskCommitDiff(sha, { wsLayout, toast, copiedMessage: short => `${t("board.copied")} ${short}` });
            }}
          />
        </View>
      ) : null}

      {/* L2 Folded Activity: Sessions & Revision Snapshots */}
      {launches || item.historyCount ? (
        <TaskActivityFoldFrame
          theme={theme} open={activityOpen} compact={compact} summary={activitySummary}
          foldTestID="detail-activity-fold" toggleTestID="detail-activity-fold-toggle" bodyTestID="detail-activity-fold-body"
          onToggle={() => setActivityOpen(v => !v)}
        >
          {launches ? (
            <LaunchHistory
              theme={theme} links={launches} itemId={item.id} hostId={hostId} sourceProjectId={item.projectId} repoId={item.repoId ?? null}
              compact={compact} onNewSession={() => actions.start(item)}
              onOpenSpace={spaceInfo && onOpenSpace ? () => onOpenSpace(spaceInfo.workspaceId) : undefined}
              onBind={trashed ? undefined : onBindWorkspace} onUnbind={trashed ? undefined : onUnbindWorkspace}
              designCount={0} onOpenDesign={undefined}
            />
          ) : null}
          {item.historyCount ? (
            <View style={{ gap: space.sm }}>
              <Button theme={theme} compact={compact} icon="History"
                label={historyOpen ? t("detail.collapseHistory") : t("detail.historySummary", { count: item.historyCount })}
                onPress={() => setHistoryOpen(v => !v)} />
              {historyOpen ? (
                <>
                  {history.isPending ? <Text style={{ color: colors.foregroundMuted }}>{t("detail.loadingHistory")}</Text> : null}
                  {history.isError ? <Banner theme={theme} tone="danger" message={history.error.message} action={{ label: t("detail.retry"), onPress: () => void history.refetch() }} /> : null}
                  {history.data?.missing ? (
                    <View style={{ gap: space.sm }}>
                      <Banner theme={theme} tone="warning" message={t("detail.missingHistory", { count: history.data.missingCount })} />
                      {onRepairHistory ? (
                        repairRevision === null ? (
                          <Button theme={theme} compact={compact} label={t("detail.discardMissing")} icon="History" tone="warning" disabled={busy} onPress={() => setRepairRevision(history.data!.itemRevision)} />
                        ) : (
                          <View style={{ gap: space.sm }}>
                            <Banner theme={theme} tone="warning" message={t("detail.discardWarning")} />
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                              <Button theme={theme} compact={compact} label={t("detail.cancelDiscard")} disabled={busy} onPress={() => setRepairRevision(null)} />
                              <Button theme={theme} compact={compact} label={t("detail.confirmDiscard")} tone="warning" busy={busy} onPress={() => { void onRepairHistory(repairRevision).then(done => { if (done) setRepairRevision(null); }); }} />
                            </View>
                          </View>
                        )
                      ) : null}
                    </View>
                  ) : null}
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.restoreHint")}</Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                    {[...versions].reverse().map(v => (
                      <Chip key={v.revision} theme={theme} compact={compact} tone="violet" selected={previewRevision === v.revision}
                        label={t("detail.revision", { revision: v.revision })} onPress={() => setPreviewRevision(v.revision)} />
                    ))}
                  </View>
                  {preview ? (
                    <View style={{ padding: space.md, gap: space.sm, borderWidth: hairline, borderColor: toneColor(theme, "violet", "line"), borderRadius: radius.lg }}>
                      <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{preview.title}</Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{new Date(preview.updatedAt).toLocaleString(currentLanguage())}</Text>
                      <Text selectable style={{ color: colors.foreground, fontSize: fontSize.content }}>{preview.body?.trim() ? preview.body : t("detail.noBody")}</Text>
                      {!trashed && onRestoreVersion ? (
                        <Button theme={theme} compact={compact} label={t("detail.restoreRevision", { revision: preview.revision })} icon="RotateCcw" tone="success" busy={busy} disabled={history.data?.missing} onPress={() => onRestoreVersion(preview.revision)} />
                      ) : null}
                    </View>
                  ) : null}
                </>
              ) : null}
            </View>
          ) : null}
        </TaskActivityFoldFrame>
      ) : null}

      <TaskMovePoolModal theme={theme} open={moveOpen && canMove} compact={compact} currentPoolId={itemPoolId} pools={pools ?? []} unassignedTestID="detail-move-unassigned" onClose={() => setMoveOpen(false)} onSelectPool={poolId => onFiling?.(poolId)} />
      <TaskImagePreviewModal theme={theme} image={imagePreview} compact={compact} onClose={() => setImagePreview(null)} />
      <TaskNewDesignModal theme={theme} hostId={hostId} item={item} poolId={itemPoolId} open={newDesignOpen} compact={compact} defaultMode="ai" callRpc={designCallRpc} onSubmitAiBrief={submitNewDesignAi} onCreatedBlank={created => onOpenDesign?.(created.slug, created.key)} onClose={() => setNewDesignOpen(false)} />
      <DesignLinkPickerModal theme={theme} hostId={hostId} taskId={item.id} open={linkDesignOpen && canCreateDesign} compact={compact} initialLinkedRefs={linkedDesignRefs} callRpc={designCallRpc} onClose={() => setLinkDesignOpen(false)} />
      {reparentOpen && allItems !== undefined && triggerReparent ? (
        <ReparentPicker itemId={item.id} currentParentId={item.parentId ?? null} items={activeAll} pools={pools} theme={theme} open={reparentOpen} busy={busy}
          onClose={() => setReparentOpen(false)} onSelectParent={nextParentId => { setReparentOpen(false); void triggerReparent(item, nextParentId); }} />
      ) : null}
    </View>
  );
}
