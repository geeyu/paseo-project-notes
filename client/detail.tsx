import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { useRpc, type PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { cloneElement, useEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType, type ReactElement } from "react";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { KeyboardAvoidingView, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readHistoryRpc, readTaskContextRpc, type BoardItem, type BoardProject } from "../shared/board";
import { effectiveItemPoolId, sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import { basename, type FileReference } from "../shared/files";
import { workTypeOf } from "../shared/organize";
import { ancestorChain, buildWorkTree, collectDescendantIds, flattenWorkTree, type WorkTreeRollup } from "../shared/tree";
import { AdaptiveModal, Banner, Button, Chip, IconButton, NO_WRAP_LABEL, aria, clampedPillLabel, control, errorMessage, fontSize, hairline, hoverable, iconSize, isDarkTheme, radius, relativeTime, space, toneColor, withAlpha } from "./kit";
import { isIos, isWeb } from "./platform/capabilities";
import { useInsideNativeOverlayBoundary } from "./platform/overlay-portal";
import { AgentPickerList, agentDisplayName } from "./agent-picker";
import { ALL_STATUSES, AutoFlowUndoPill, RollupPill, STATUS_LABELS, WORK_TYPE_LABELS, WORK_TYPE_TONES, type NoteActions } from "./ui";
import { openTaskAuthorityRef, openTaskCommitDiff, type ResolvedDesignAuthorityRef } from "./primitives/host-bridge";
import { ReparentPicker } from "./primitives/reparent-picker";
import { TaskBreadcrumbs } from "./primitives/task-breadcrumbs";
import { TaskSnapshotCard, hasTaskSnapshotContent } from "./primitives/task-snapshot-card";
import { StatusGlyph, nextTaskStatus } from "./primitives/task-status";
import { queryKeys, usePluginQueryClient } from "./queries/keys";
import { LaunchHistory, type LaunchLinks } from "./launch-ui";
import { DesignListCard, designStatusList } from "./design";
import { issuesForWorkflow, workflowsReadRpc } from "../shared/workflows";
import { NO_REPO_ID, cancelQueuedRpc, launchOptionsRpc, orchestrateRpc, type DesignStatus } from "../shared/launch";
import { designWorkflowId, defaultWorkflowStartsDesign, issueLevel } from "./workflow-form";
import type { SpacePage } from "../shared/spaces";
import { MediaPicture, NoteBody, type MediaImage } from "./media";
import { FilePreviewDialog, NoteFiles } from "./files";
import { launchEntries, primaryLaunch, type LaunchEntry, type LaunchPhase } from "./launch-status";
import { pagePhase, pageRole } from "./space-page-helpers";

export interface QuickToggle { on: boolean; template: boolean; toggle(): void }

const AvoidView = KeyboardAvoidingView ?? View;
const NoteFilesWithPreview = NoteFiles as ComponentType<
  ComponentProps<typeof NoteFiles> & { onPreviewOpenChange?: (open: boolean) => void }
>;
const FAILED_PHASES = new Set(["failed", "rejected", "check"]);
const DETAIL_STATUS_TONES = { inbox: "warning", todo: "neutral", doing: "info", done: "success" } as const;
const DETAIL_SUBTASKS_INITIAL_LIMIT = 20;

/** A note's launches from the shared directory and records; the detail and the phone footer read the same phase. */
export function detailLaunchInfo(launches: LaunchLinks | undefined, itemId: string): { entries: LaunchEntry[]; primary: LaunchEntry | null; phase: LaunchPhase | null; launchId: string | null; agentId: string | null } {
  const entries = launches ? launchEntries(launches.directory, itemId, launches.records(itemId)) : [];
  const primary = primaryLaunch(entries);
  return { entries, primary, phase: primary?.phase ?? null, launchId: primary?.launchId ?? null, agentId: primary?.agentId ?? null };
}

export type DetailActionId = "restore" | "copy" | "choose" | "start" | "edit" | "session" | "designMain" | "wake" | "reopen" | "delete" | "queued" | "cancelQueued";

export interface DetailActionSpec {
  id: DetailActionId;
  label: string;
  icon: string;
  variant: "primary" | "secondary";
  tone?: "info" | "danger";
  disabled: boolean;
  busy: boolean;
}

export interface DetailActionInput {
  item: BoardItem;
  phase: LaunchPhase | null;
  launchId?: string | null;
  pages?: readonly SpacePage[];
  design?: DesignStatus | null;
  startDesign?: boolean;
  busy?: boolean;
  cancelling?: boolean;
  hasSession?: boolean;
  hasChooseAgent?: boolean;
  hasDesignAction?: boolean;
  blocked?: boolean;
}

export interface DetailActionResolution {
  isQueued: boolean;
  isRunning: boolean;
  waiting: boolean;
  failed: boolean;
  needImplement: boolean;
  designNeedsAttention: boolean;
  designOpens: boolean;
  queuedLaunchId: string | null;
  queuedPosition: number | undefined;
  actions: DetailActionSpec[];
}

/**
 * One state machine for a note's primary actions: the desktop inline row and the phone's sticky footer both read it,
 * so running always opens the session, queued cancels its queue entry and done reopens.
 */
export function resolveDetailActions(input: DetailActionInput): DetailActionResolution {
  const { item, phase, launchId = null, pages = [], design = null, startDesign = false, busy = false, cancelling = false,
    hasSession = false, hasChooseAgent = false, hasDesignAction = false, blocked = false } = input;
  const trashed = item.deletedAt !== null;
  const queuedPages = pages.filter(page => pagePhase(page) === "queued").sort((a, b) => a.at.localeCompare(b.at));
  const queuedPage = queuedPages.find(page => page.launchId === launchId) ?? queuedPages[0];
  const queuedPosition = queuedPage ? queuedPages.indexOf(queuedPage) + 1 : undefined;
  const queuedLaunchId = queuedPage?.launchId ?? (phase === "queued" ? launchId : null);
  const isQueued = phase === "queued" || (queuedPages.length > 0 && phase !== "running" && phase !== "starting" && phase !== "launching");
  const isRunning = phase === "running" || phase === "starting" || phase === "launching" || pages.some(page => pagePhase(page) === "running");
  const designDone = pages.some(page => pageRole(page) === "design" && ["idle", "archived", "ended"].includes(pagePhase(page)));
  const hasImplementPage = pages.some(page => pageRole(page) === "implement");
  const needImplement = designDone && !hasImplementPage && pages.some(page => pageRole(page) === "design");
  const waiting = phase === "needs" || phase === "unread";
  const failed = phase !== null && FAILED_PHASES.has(phase);
  const designApproved = design?.lifecycleState === "approved" || design?.lifecycleState === "implementing";
  const designNeedsAttention = design?.lifecycleState === "in_review" || design?.lifecycleState === "revising" || (designApproved && Boolean(design?.needsDevSync));
  const designOpens = designApproved && !design?.needsDevSync && !hasImplementPage;
  const legacyImplement = needImplement && !design?.lifecycleState;
  const blockedStart = busy || blocked;
  const startLabel = item.kind === "task" && (item.poolId ?? item.projectId) !== INBOX_PROJECT_ID
    ? (designOpens ? t("detailUi.developFromDesign") : legacyImplement ? t("detailUi.implementDesign") : startDesign ? t("detail.startDesign") : t("detail.start"))
    : (legacyImplement ? t("detailUi.implementDesign") : t("detail.start"));
  const designMainLabel = design?.lifecycleState === "in_review" ? t("detailUi.reviewDesign")
    : design?.lifecycleState === "revising" ? t("detailUi.viewRevision")
      : t("detailUi.syncDev");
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
  const remove = spec("delete", t("detail.delete"), "Trash2", "secondary", { tone: "danger", disabled: busy });
  const queued = spec("queued", queuedPosition ? t("detailUi.queuedPosition", { position: queuedPosition }) : t("detailUi.queued"), "Clock", "primary", { disabled: true });
  const cancelQueued = queuedLaunchId ? spec("cancelQueued", t("detailUi.cancelQueued"), "X", "secondary", { busy: cancelling, disabled: busy }) : null;
  let actions: (DetailActionSpec | null)[];
  if (trashed) actions = [spec("restore", t("detail.restore"), "RotateCcw", "primary", { busy }), copy];
  else if (item.kind !== "task") actions = [copy, choose, start, edit];
  else if (item.status === "done") actions = [reopen, session, copy, edit];
  else if (isQueued) actions = [queued, cancelQueued, edit];
  else if (designNeedsAttention && designMain) actions = [designMain, session, edit, copy];
  else if (designOpens) actions = [start, session, edit, copy];
  else if (isRunning) actions = [session ?? wake, edit, copy];
  else if (needImplement) actions = [start, session, edit, copy];
  else if (waiting) actions = [session ?? wake, edit, copy];
  else if (failed) actions = [wake, session, edit, copy];
  else if (phase) actions = [session ?? wake, copy, edit];
  else actions = [start, choose, edit, copy];
  return {
    isQueued, isRunning, waiting, failed, needImplement, designNeedsAttention, designOpens, queuedLaunchId, queuedPosition,
    actions: actions.filter((action): action is DetailActionSpec => action !== null),
  };
}

/** Exposed pin and priority toggles for the detail header; trashed notes render their own restore/purge actions. */
export function DetailMarkButtons({ theme, item, busy, size = "md", compact = false, onUpdate }: {
  theme: PluginTheme; item: BoardItem; busy: boolean; size?: "sm" | "md"; compact?: boolean;
  onUpdate(patch: Partial<Pick<BoardItem, "pinned" | "priority">>): void;
}) {
  const { colors } = theme;
  const edge = compact
    ? (size === "sm" ? control.compactSm : control.compactMd)
    : (size === "sm" ? control.sm : control.md);
  const button = (key: "pin" | "priority", on: boolean, label: string, icon: string, tone: "warning" | "danger", onPress: () => void) =>
    <Pressable key={key} testID={`detail-${key}`} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on, disabled: busy }}
      disabled={busy} onPress={onPress} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          width: edge,
          height: edge,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.md,
          borderWidth: hairline,
          borderColor: on ? toneColor(theme, tone, "line") : "transparent",
          backgroundColor: on ? toneColor(theme, tone, "soft") : pressed ? colors.surface2 : hovered ? colors.surface1 : "transparent",
          opacity: busy ? 0.5 : pressed ? 0.8 : 1,
        };
      }}>
      <Icon name={icon} size={size === "sm" ? iconSize.md : iconSize.lg} color={on ? toneColor(theme, tone, "mark") : colors.foregroundMuted} />
    </Pressable>;
  return <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xxs }}>
    {button("pin", item.pinned, item.pinned ? t("detail.unpin") : t("detail.pin"), "Pin", "warning", () => onUpdate({ pinned: !item.pinned }))}
    {button("priority", item.priority === "high", item.priority === "high" ? t("detail.unmarkPriority") : t("detail.markPriority"),
      "Flag", "danger", () => onUpdate({ priority: item.priority === "high" ? "normal" : "high" }))}
  </View>;
}

/**
 * Full text and core actions of one note: title and ownership meta → state-driven actions → task designs → body →
 * revision snapshots → sessions. Secondary and destructive actions live in the detail's top-right menu.
 */
export function NoteDetail({ theme, item, project, actions, busy, compact, hostId, onRestoreVersion, onRepairHistory, quick, launches, design, onOpenDesign, onRequestNewDesign, onOpenAuthorityDesign, onOpenDesignArtboard, onOpenDesignReport, onOpenCommit, wsLayout = null, poolName, repoName, pools, onFiling, hideStart = false, hideEdit = false, onBindWorkspace, onUnbindWorkspace, onStart, onProfileChange, onOpenSession, onManage, onPromoteToTask, onPromoteToDesign, spaceInfo = null, spacePages, onOpenSpace, primaryFooter = false, allItems, onOpenItem, onCreateSubtask, onReparent, onPromote, onDemote, onNestedOverlayChange }: {
  theme: PluginTheme; item: BoardItem; project: Pick<BoardProject, "id" | "name" | "path" | "retired">; actions: NoteActions; busy: boolean; compact: boolean; hostId: string;
  onRestoreVersion?: (revision: number) => void; onRepairHistory?: (revision: number) => Promise<boolean>;
  quick?: QuickToggle; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (slug?: string | null) => void;
  /** Opens the full NewDesignDialog when provided by the host workbench; falls back to the built-in lightweight modal otherwise. */
  onRequestNewDesign?: () => void;
  /** Opens a design referenced in snapshot `authorityRefs` (including designs outside this task's direct status record). */
  onOpenAuthorityDesign?: (target: ResolvedDesignAuthorityRef) => void;
  /** Opens this task's design directly on one artboard (stage artboard deep link). */
  onOpenDesignArtboard?: (artboardId: string, slug?: string | null) => void;
  /** Opens this task's design directly on one attached report. */
  onOpenDesignReport?: (reportId: string, slug?: string | null) => void;
  /** Optional custom commit diff handler; defaults to `openTaskCommitDiff`. */
  onOpenCommit?: (sha: string) => void;
  /** Optional Paseo workspace layout for opening native file/commit panels beside the current pane. */
  wsLayout?: PluginWorkspaceLayout | null;
  /** Where the task is filed, and the tree to move it in. */
  poolName?: string; repoName?: string | null; pools?: readonly { id: string; name: string }[]; onFiling?: (poolId: string | null) => void;
  /** The phone layout has its own sticky action bar and header pencil, so inline copies would be duplicates. */
  hideStart?: boolean; hideEdit?: boolean;
  /** Links an existing Paseo workspace to this note, and unlinks one that was linked. */
  onBindWorkspace?: () => void; onUnbindWorkspace?: (launchId: string) => void;
  /** Starts the note with the picked Paseo Agent 配置 (null/undefined = Paseo default). */
  onStart?: (profileId?: string) => void;
  /** Keeps the parent informed of the inline Agent pick while the phone footer owns the start button. */
  onProfileChange?: (profileId: string | null) => void;
  /** Opens a page's conversation; defaults to the launch link's own navigation. */
  onOpenSession?: (agentId: string) => void;
  /** Opens 项目管理 from a blocked start (missing role / skills). */
  onManage?: () => void;
  /** Direct promotion actions for an inbox/idea item. */
  onPromoteToTask?: () => void;
  onPromoteToDesign?: () => void;
  /** The Space this task belongs to and the pages the Space panel knows of it. */
  spaceInfo?: { workspaceId: string } | null; spacePages?: readonly SpacePage[]; onOpenSpace?: (workspaceId?: string) => void;
  /** Phone detail renders outside the board modal and keeps its own pinned primary bar; desktop renders inline. */
  primaryFooter?: boolean;
  /** Full item list for Notion-style breadcrumbs, ReparentPicker, and nested sub-item tree rendering. */
  allItems?: readonly BoardItem[];
  /** Opens another item (e.g. an ancestor breadcrumb or a nested subtask) in place. */
  onOpenItem?: (target: BoardItem) => void;
  /** Creates a child subtask directly under the given parent task. */
  onCreateSubtask?: (parent: BoardItem) => void;
  /** Moves an item under any valid parent or back to top level (`null`). */
  onReparent?: (target: BoardItem, nextParentId: string | null) => Promise<boolean> | void;
  /** Promotes an item one level up in the hierarchy. */
  onPromote?: (target: BoardItem) => void;
  /** Demotes an item under its preceding sibling. */
  onDemote?: (target: BoardItem, orderedSiblingIds?: readonly string[]) => void;
  /** Notifies an outer modal host when a nested dialog/picker inside NoteDetail opens or closes. */
  onNestedOverlayChange?: (open: boolean) => void;
}) {
  const { colors } = theme, trashed = item.deletedAt !== null, grow = compact;
  const insideBoundary = useInsideNativeOverlayBoundary();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewRevision, setPreviewRevision] = useState<number | null>(null);
  const [repairRevision, setRepairRevision] = useState<number | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  const [filePreview, setFilePreview] = useState<FileReference | null>(null);
  const [noteFilesPreviewOpen, setNoteFilesPreviewOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [reparentOpen, setReparentOpen] = useState(false);
  const [statusPickerOpen, setStatusPickerOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [newDesignOpen, setNewDesignOpen] = useState(false);
  const [newDesignBrief, setNewDesignBrief] = useState("");
  const [designSending, setDesignSending] = useState(false);
  const [designError, setDesignError] = useState<string | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [showAllSubtasks, setShowAllSubtasks] = useState(false);
  useEffect(() => { setRepairRevision(null); setActionError(null); }, [item.id, item.revision]);
  useEffect(() => {
    setSelectedProfileId(null);
    setAgentMenuOpen(false);
    setStatusPickerOpen(false);
    setMoveOpen(false);
    setReparentOpen(false);
    setImagePreview(null);
    setFilePreview(null);
    setNoteFilesPreviewOpen(false);
    setNewDesignOpen(false);
    setNewDesignBrief("");
    setDesignError(null);
    setShowAllSubtasks(false);
    onProfileChange?.(null);
  }, [item.id]);
  const onNestedOverlayChangeRef = useRef(onNestedOverlayChange);
  onNestedOverlayChangeRef.current = onNestedOverlayChange;
  const nestedOverlayOpen = moveOpen || imagePreview !== null || filePreview !== null || newDesignOpen || reparentOpen || noteFilesPreviewOpen;
  useEffect(() => {
    onNestedOverlayChangeRef.current?.(nestedOverlayOpen);
  }, [nestedOverlayOpen]);
  useEffect(() => () => {
    onNestedOverlayChangeRef.current?.(false);
  }, []);
  const loadHistory = useRpc(readHistoryRpc), loadTaskContext = useRpc(readTaskContextRpc), cancelQueuedRpcCall = useRpc(cancelQueuedRpc), orchestrateDesign = useRpc(orchestrateRpc), loadLaunchOptions = useRpc(launchOptionsRpc), queryClient = usePluginQueryClient();
  const needsContextHydration = item.bodyTruncated === true || (item.hasBody !== undefined && item.snapshot === undefined && item.kind === "task");
  const taskContextQuery = useQuery({
    queryKey: queryKeys.taskContext(hostId, item.id),
    queryFn: async () => {
      try {
        return await loadTaskContext({ itemId: item.id, projectId: item.projectId });
      } catch {
        return null;
      }
    },
    enabled: needsContextHydration,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const hydratedTask = taskContextQuery.data?.task;
  const displayItem = useMemo<BoardItem>(() => {
    if (!hydratedTask || hydratedTask.id !== item.id || hydratedTask.revision < item.revision) return item;
    return {
      ...item,
      body: hydratedTask.body,
      bodyTruncated: false,
      ...(hydratedTask.snapshot !== undefined ? { snapshot: hydratedTask.snapshot } : {}),
    };
  }, [item, hydratedTask]);
  const toast = useToast();
  const readWorkflows = useRpc(workflowsReadRpc);
  const workflows = useQuery({ queryKey: queryKeys.workflows(hostId, currentLanguage()),
    queryFn: () => readWorkflows({}), enabled: item.kind === "task" && !trashed,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const startDesign = workflows.data ? defaultWorkflowStartsDesign(workflows.data.config) : false;
  const activeWorkflowId = workflows.data?.config.workflows.default;
  const blockers = activeWorkflowId
    ? issuesForWorkflow(workflows.data!.issues, activeWorkflowId).filter(issue => issueLevel(issue) === "error")
    : [];
  const history = useQuery({ queryKey: ["project-notes", "history", hostId, item.projectId, item.id, item.revision],
    queryFn: () => loadHistory({ projectId: item.projectId, itemId: item.id }), enabled: historyOpen,
    retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const versions = history.data?.versions ?? [];
  const preview = versions.find(version => version.revision === previewRevision);
  const designs = designStatusList(design);
  const canCreateDesign = item.kind === "task" && !trashed;
  const isWorkNode = item.kind === "task" || item.kind === "idea";
  const isInboxNode = !trashed && isWorkNode && (item.status === "inbox" || item.kind === "idea");
  const currentStatus = item.kind === "idea" && item.status === "todo" ? "inbox" : item.status;

  const activeAll = useMemo(() => (allItems ?? []).filter(entry => entry.deletedAt === null), [allItems]);
  const ancestors = useMemo(() => (allItems ? ancestorChain(allItems, item.id) : []), [allItems, item.id]);
  const { subNodes, subRollup, siblingIdsByParent } = useMemo(() => {
    if (!allItems || !isWorkNode) {
      return { subNodes: [], subRollup: null as WorkTreeRollup | null, siblingIdsByParent: new Map<string, string[]>() };
    }
    const descIds = collectDescendantIds(activeAll, item.id);
    if (descIds.size === 0) {
      return { subNodes: [], subRollup: null as WorkTreeRollup | null, siblingIdsByParent: new Map<string, string[]>() };
    }
    const descendants = activeAll.filter(entry => descIds.has(entry.id));
    const roots = buildWorkTree(descendants);
    const flat = flattenWorkTree(roots);
    const sibs = new Map<string, string[]>();
    for (const node of flat) {
      const pid = node.item.parentId ?? item.id;
      const list = sibs.get(pid);
      if (list) list.push(node.item.id);
      else sibs.set(pid, [node.item.id]);
    }
    let done = 0, doing = 0, todo = 0, inbox = 0;
    for (const entry of descendants) {
      if (entry.status === "done") done++;
      else if (entry.status === "doing") doing++;
      else if (entry.status === "inbox") inbox++;
      else todo++;
    }
    const total = descendants.length;
    const rollup: WorkTreeRollup = {
      totalDescendants: total,
      doneDescendants: done,
      doingDescendants: doing,
      todoDescendants: todo,
      inboxDescendants: inbox,
      progressPct: total > 0 ? Math.round((done / total) * 100) : 0,
      hasActiveDescendant: doing > 0 || todo > 0 || inbox > 0,
    };
    return { subNodes: flat, subRollup: rollup, siblingIdsByParent: sibs };
  }, [allItems, activeAll, item.id, isWorkNode]);
  const openSiblingOrChild = onOpenItem ?? actions.open;
  const triggerCreateSubtask = onCreateSubtask ?? actions.createSubtask;
  const triggerReparent = onReparent ?? actions.reparent;
  const triggerPromote = onPromote ?? actions.promote;
  const triggerDemote = onDemote ?? actions.demote;
  const currentParent = useMemo(() => (item.parentId && allItems ? allItems.find(entry => entry.id === item.parentId) ?? null : null), [item.parentId, allItems]);
  const showAutoUndo = !trashed && isWorkNode && Boolean(item.lastAutoTransition) && item.lastActor === "reconciler";
  const moveFromInboxToTodo = () => {
    if (busy) return;
    if (onPromoteToTask) { onPromoteToTask(); return; }
    if (actions.moveToTodo) { actions.moveToTodo(item); return; }
    if (item.kind === "idea") actions.update(item, { kind: "task", status: "todo", workType: item.workType ?? "requirement" });
    else actions.status(item, "todo");
  };

  const projectLabel = sanitizeDisplayTitle(poolName) ?? sanitizeDisplayTitle(project?.name) ?? t("board.unnamedProject");
  const workType = workTypeOf(item);
  const workTypeTone = WORK_TYPE_TONES[workType];
  const boundRepoId = item.repoId === NO_REPO_ID
    ? null
    : item.repoId && item.repoId !== INBOX_PROJECT_ID
      ? item.repoId
      : item.projectId !== INBOX_PROJECT_ID
        ? item.projectId
        : null;
  const resolvedRepoLabel = boundRepoId
    ? (sanitizeDisplayTitle(repoName) ?? (project?.id === boundRepoId ? sanitizeDisplayTitle(project.name) : null) ?? sanitizeDisplayTitle(boundRepoId))
    : null;
  const designTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of designs) {
      const label = sanitizeDesignLabel({ title: entry.title, slug: entry.slug, key: entry.key }, "");
      if (!label) continue;
      if (entry.key && entry.slug) map.set(`${entry.key}/${entry.slug}`, label);
      if (entry.slug && !map.has(entry.slug)) map.set(entry.slug, label);
    }
    return map;
  }, [designs]);
  const authorityDesigns = useMemo(
    () => designs.map(entry => ({ key: entry.key ?? null, slug: entry.slug ?? null, title: entry.title ?? null })),
    [designs],
  );
  const itemPoolId = effectiveItemPoolId(item);
  const canMove = !trashed && (item.kind === "task" || item.kind === "idea") && Boolean(onFiling) && ((pools?.length ?? 0) > 0 || itemPoolId !== null);
  const pages = spacePages ?? [];
  const launch = detailLaunchInfo(launches, item.id);
  const primary = launch.primary, phase = launch.phase;
  const openSessionId = launch.agentId;
  const openSession = openSessionId ? () => { const open = onOpenSession ?? launches?.open; if (open) open(openSessionId); } : undefined;
  const resolution = resolveDetailActions({
    item, phase: phase === "ended" ? null : phase, launchId: launch.launchId, pages, design, startDesign, busy, cancelling,
    hasSession: openSession !== undefined, hasChooseAgent: !trashed && onStart !== undefined, hasDesignAction: onOpenDesign !== undefined,
    blocked: blockers.length > 0,
  });
  const { waiting, failed } = resolution;
  const queuedLaunchId = resolution.queuedLaunchId;
  const showAgentPicker = resolution.actions.some(action => action.id === "start" || action.id === "wake") && onStart !== undefined;
  const agentOptions = useQuery({
    queryKey: queryKeys.launchOptions(hostId, currentLanguage(), "detail"),
    queryFn: () => loadLaunchOptions({}),
    enabled: showAgentPicker, retry: false, staleTime: 60_000, refetchOnWindowFocus: false,
  });
  const agents = agentOptions.data?.agents ?? [];
  const selectedAgent = agents.find(agent => agent.id === selectedProfileId);
  const selectedAgentLabel = selectedAgent ? agentDisplayName(selectedAgent) : t("detailUi.defaultAgent");
  const selectAgent = (id: string | null) => { setSelectedProfileId(id); setAgentMenuOpen(false); onProfileChange?.(id); };
  const agentPickerError = agentOptions.isError ? errorMessage(agentOptions.error, t("launchUi.requestFailed")) : null;
  const agentTrigger = <Pressable key="agent" testID="detail-agent-trigger" accessibilityRole="button" accessibilityLabel={t("detail.chooseAgent")}
    accessibilityState={{ expanded: agentMenuOpen }} {...aria({ expanded: agentMenuOpen })} disabled={busy}
    hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : undefined}
    onPress={() => { if (!busy) setAgentMenuOpen(value => !value); }}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return primaryFooter ? {
        flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 5, flexShrink: 0,
        minHeight: control.compactSm, paddingHorizontal: 10, borderRadius: radius.full,
        borderWidth: hairline, borderColor: agentMenuOpen ? colors.accent : colors.border,
        backgroundColor: agentMenuOpen ? toneColor(theme, "accent", "soft") : pressed || hovered ? colors.surface2 : colors.surface1,
        opacity: busy ? 0.5 : 1,
      } : {
        flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 2, flexShrink: 0,
        minHeight: control.md, paddingHorizontal: space.md, borderRadius: radius.md,
        borderWidth: hairline, borderColor: agentMenuOpen ? colors.accent : colors.border,
        backgroundColor: agentMenuOpen ? toneColor(theme, "accent", "soft") : pressed || hovered ? colors.surface2 : colors.surface1,
        opacity: busy ? 0.5 : 1,
      };
    }}>
    {primaryFooter ? null : <Icon name="Bot" size={iconSize.lg} color={colors.foreground} />}
    <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(primaryFooter ? 160 : 180), color: colors.foreground, fontSize: primaryFooter ? fontSize.meta : fontSize.body, fontWeight: "500" }}>{selectedAgentLabel}</Text>
    <Icon name={agentMenuOpen ? "ChevronUp" : "ChevronDown"} size={primaryFooter ? iconSize.sm : iconSize.md} color={colors.foregroundMuted} />
  </Pressable>;
  const agentPicker = <AgentPickerList theme={theme} agents={agents} selectedId={selectedProfileId} onSelect={selectAgent}
    loading={agentOptions.isPending} error={agentPickerError} onRetry={() => void agentOptions.refetch()} maxHeight={320} disabled={busy} elevated testID="detail-agent-list" />;

  const closeNewDesign = () => {
    if (designSending) return;
    setNewDesignOpen(false);
    setNewDesignBrief("");
    setDesignError(null);
  };
  const submitNewDesign = async () => {
    const brief = newDesignBrief.trim();
    if (!brief || designSending) return;
    setDesignSending(true);
    setDesignError(null);
    try {
      // Always go through orchestrate/DeferredSend so the launch carries the design-canvas tool and never interrupts a turn.
      const workflow = designWorkflowId(workflows.data?.config);
      const receipt = await orchestrateDesign({
        launchId: `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`,
        sourceProjectId: item.projectId, itemId: item.id, projectId: item.projectId,
        ...(item.repoId ? { repoId: item.repoId } : {}),
        ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
        ...(workflow ? { workflow } : {}), brief,
      });
      if (receipt.error) throw new Error(receipt.error);
      setNewDesignOpen(false);
      setNewDesignBrief("");
      toast.show(t("detail.newDesignStarted"), { variant: "success" });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] });
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] });
      if (receipt.agentId) (onOpenSession ?? launches?.open)?.(receipt.agentId);
    } catch (failure) {
      setDesignError(errorMessage(failure, t("board.operationFailed")));
    } finally {
      setDesignSending(false);
    }
  };

  const cancelQueued = async () => {
    if (!queuedLaunchId || cancelling) return;
    setCancelling(true); setActionError(null);
    try {
      await cancelQueuedRpcCall({ launchId: queuedLaunchId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId, "item", item.id] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] }),
      ]);
    } catch (failure) { setActionError(errorMessage(failure, t("board.operationFailed"))); }
    finally { setCancelling(false); }
  };

  const actionPress: Partial<Record<DetailActionId, () => void>> = {
    restore: () => actions.restore(item),
    copy: () => actions.copy(displayItem),
    start: () => actions.start(item),
    edit: () => actions.edit(displayItem),
    session: openSession,
    designMain: onOpenDesign ? () => onOpenDesign() : undefined,
    wake: () => onStart ? onStart(selectedProfileId ?? undefined) : actions.start(item),
    reopen: () => actions.status(item, "todo"),
    delete: () => actions.remove(item),
    queued: () => undefined,
    cancelQueued: () => void cancelQueued(),
  };
  const hiddenActions: Partial<Record<DetailActionId, true>> = {
    ...(hideStart ? { start: true, choose: true, wake: true, queued: true, cancelQueued: true, reopen: true } : {}),
    ...(hideEdit ? { edit: true } : {}),
  };
  const rowActions = resolution.actions.filter(action => !hiddenActions[action.id] && !(item.kind === "task" && action.id === "copy"));
  const rowHasChoose = rowActions.some(action => action.id === "choose");
  const rowEntries: { key: string; node: ReactElement; custom?: boolean }[] = [];
  for (const action of rowActions) {
    if (action.id === "choose") {
      if (showAgentPicker) rowEntries.push({ key: "agent", node: agentTrigger, custom: true });
      continue;
    }
    rowEntries.push({ key: action.id, node: <Button key={action.id} theme={theme} label={action.label} icon={action.icon} variant={action.variant} tone={action.tone} compact={compact} grow={grow} busy={action.busy} disabled={action.disabled}
      onPress={(action.id === "start" || action.id === "wake") && onStart ? () => onStart(selectedProfileId ?? undefined) : actionPress[action.id] ?? (() => undefined)} /> });
    if ((action.id === "start" || action.id === "wake") && showAgentPicker && !rowHasChoose) rowEntries.push({ key: "agent", node: agentTrigger, custom: true });
  }
  // The phone has its own sticky primary bar and header pencil; an inline row would only leave copy and push the body down.
  const inlineActions = !(compact && hideStart && hideEdit && !trashed);
  const hasBody = Boolean(displayItem.body?.trim());
  const hasSnapshotContent = hasTaskSnapshotContent(displayItem.snapshot, displayItem.autoSummary);
  const hasRichContent = hasSnapshotContent || designs.length > 0 || subNodes.length > 0;
  const visibleSubNodes = showAllSubtasks || subNodes.length <= DETAIL_SUBTASKS_INITIAL_LIMIT
    ? subNodes
    : subNodes.slice(0, DETAIL_SUBTASKS_INITIAL_LIMIT);
  const metaPillHeight = compact ? control.compactSm : 26;
  const currentStatusTone = DETAIL_STATUS_TONES[currentStatus];

  return <View style={{ gap: space.lg }}>
    <View style={{ gap: space.sm }}>
      {ancestors.length > 0 ? <View testID="detail-breadcrumbs" accessibilityLabel={t("detail.breadcrumbsLabel")} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <TaskBreadcrumbs
            ancestors={ancestors}
            currentTitle={item.title}
            theme={theme}
            compact={compact}
            testIdPrefix="detail-breadcrumb"
            onSelect={ancestorId => {
              const target = allItems?.find(entry => entry.id === ancestorId);
              if (target) openSiblingOrChild(target);
            }}
          />
        </View>
        {!trashed && triggerPromote && item.parentId ? <IconButton theme={theme} icon="ArrowUpLeft" size="sm" compact={compact} label={t("treeView.promote")} disabled={busy} onPress={() => triggerPromote(item)} /> : null}
      </View> : null}
      <View style={{ gap: space.xs + 2 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
          <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.heading, lineHeight: 25, fontWeight: "600" }}>{item.title}</Text>
        </View>
        <View testID="detail-meta" style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space.xs + 2, rowGap: space.xs }}>
          {isWorkNode && !trashed ? (
            <Pressable
              testID="detail-status-trigger"
              accessibilityRole="button"
              accessibilityLabel={t("detail.changeStatus", { status: STATUS_LABELS[currentStatus] })}
              accessibilityState={{ expanded: statusPickerOpen, disabled: busy }}
              {...aria({ expanded: statusPickerOpen })}
              disabled={busy}
              hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : 8}
              onPress={() => { if (!busy) setStatusPickerOpen(value => !value); }}
              style={state => {
                const { pressed, hovered } = hoverable(state);
                const neutral = currentStatusTone === "neutral";
                return {
                  flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 5,
                  minHeight: metaPillHeight, paddingHorizontal: 9, paddingVertical: 3, borderRadius: radius.full,
                  borderWidth: hairline,
                  borderColor: statusPickerOpen ? colors.accent : neutral ? colors.border : toneColor(theme, currentStatusTone, "line"),
                  backgroundColor: neutral
                    ? (pressed || hovered ? colors.surface2 : colors.surface1)
                    : toneColor(theme, currentStatusTone, "soft"),
                  opacity: busy ? 0.5 : pressed ? 0.8 : 1,
                };
              }}
            >
              <StatusGlyph status={currentStatus} theme={theme} size={iconSize.md} />
              <Text style={{ ...NO_WRAP_LABEL, color: currentStatusTone === "neutral" ? colors.foreground : toneColor(theme, currentStatusTone, "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                {STATUS_LABELS[currentStatus]}
              </Text>
              <Icon name={statusPickerOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.sm} color={colors.foregroundMuted} />
            </Pressable>
          ) : null}
          {isWorkNode ? (
            <View
              testID="detail-worktype-pill"
              accessibilityLabel={t("filters.chipLabel", { name: t("editor.workType"), value: WORK_TYPE_LABELS[workType] })}
              style={{
                flexDirection: "row", alignItems: "center", flexShrink: 0,
                minHeight: metaPillHeight, paddingHorizontal: 9, paddingVertical: 3, borderRadius: radius.full,
                borderWidth: hairline,
                borderColor: workTypeTone === "neutral" ? colors.border : toneColor(theme, workTypeTone, "line"),
                backgroundColor: workTypeTone === "neutral" ? colors.surface1 : toneColor(theme, workTypeTone, "soft"),
              }}
            >
              <Text style={{ ...NO_WRAP_LABEL, color: workTypeTone === "neutral" ? colors.foregroundMuted : toneColor(theme, workTypeTone, "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                {WORK_TYPE_LABELS[workType]}
              </Text>
            </View>
          ) : null}
          {canMove
            ? <Pressable accessibilityRole="button" accessibilityLabel={t("detail.projectMeta", { name: projectLabel })} hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : 8} onPress={() => { if (!busy) setMoveOpen(true); }}
                style={state => ({ flexDirection: "row", alignItems: "center", flexShrink: 0, maxWidth: "100%", gap: 4, minHeight: metaPillHeight, paddingHorizontal: 9, paddingVertical: 3, borderRadius: radius.full, backgroundColor: hoverable(state).hovered || hoverable(state).pressed ? colors.surface2 : colors.surface1, borderWidth: hairline, borderColor: colors.border, opacity: hoverable(state).pressed ? 0.8 : 1 })}>
                <Icon name="Folder" size={iconSize.sm} color={colors.foregroundMuted} />
                <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(compact ? 220 : 280), color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{projectLabel}</Text>
                <Icon name="ChevronDown" size={iconSize.sm} color={colors.foregroundMuted} />
              </Pressable>
            : <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, maxWidth: "100%", gap: 4, minHeight: metaPillHeight, paddingHorizontal: 9, paddingVertical: 3, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
                <Icon name="Folder" size={iconSize.sm} color={colors.foregroundMuted} />
                <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(compact ? 220 : 280), color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{projectLabel}</Text>
              </View>}
          {isWorkNode && resolvedRepoLabel ? (
            <View
              testID="detail-repo-pill"
              accessibilityLabel={t("filters.chipLabel", { name: t("editor.repo"), value: resolvedRepoLabel })}
              style={{
                flexDirection: "row", alignItems: "center", flexShrink: 0, maxWidth: "100%", gap: 4,
                minHeight: metaPillHeight, paddingHorizontal: 9, paddingVertical: 3, borderRadius: radius.full,
                borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1,
              }}
            >
              <Icon name="FolderGit2" size={iconSize.sm} color={colors.foregroundMuted} />
              <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(compact ? 180 : 240), color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                {resolvedRepoLabel}
              </Text>
            </View>
          ) : null}
          {!trashed && isWorkNode && allItems !== undefined && triggerReparent ? (
            <Pressable
              testID="detail-reparent-trigger"
              accessibilityRole="button"
              accessibilityLabel={t("reparent.action")}
              disabled={busy}
              hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : 8}
              onPress={() => { if (!busy) setReparentOpen(true); }}
              style={state => ({
                flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 4, maxWidth: "100%",
                minHeight: metaPillHeight,
                paddingHorizontal: 9, paddingVertical: 3, borderRadius: radius.full,
                borderWidth: hairline, borderColor: currentParent ? toneColor(theme, "accent", "line") : colors.border,
                backgroundColor: currentParent ? toneColor(theme, "accent", "soft") : hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface1,
                opacity: busy ? 0.5 : hoverable(state).pressed ? 0.8 : 1,
              })}
            >
              <Icon name="GitBranch" size={iconSize.sm} color={currentParent ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
              {currentParent ? (
                <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(compact ? 190 : 240), color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
                  {currentParent.title}
                </Text>
              ) : (
                <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                  {t("reparent.topLevel")}
                </Text>
              )}
              <Icon name="ChevronDown" size={iconSize.sm} color={colors.foregroundMuted} />
            </Pressable>
          ) : null}
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
            {trashed ? t("ui.deletedAt", { time: relativeTime(item.deletedAt) })
              : item.kind === "task" && item.status === "done" ? t("ui.completedAt", { time: relativeTime(item.completedAt ?? item.updatedAt) })
                : relativeTime(item.updatedAt)}
          </Text>
          {!trashed && quick && item.kind === "prompt" ? <Chip theme={theme} icon="Zap" label={quick.on ? t("detail.quickOn") : t("detail.quickOff")} selected={quick.on} compact={compact} tone={quick.on ? "violet" : undefined} onPress={() => { if (!busy) quick.toggle(); }} /> : null}
        </View>
      </View>
      {isWorkNode && !trashed && statusPickerOpen ? (
        <View
          testID="detail-status-picker"
          accessibilityRole="tablist"
          style={{
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
            overflow: "hidden",
          }}
        >
          {ALL_STATUSES.map((status, idx) => {
            const selected = currentStatus === status;
            const tone = DETAIL_STATUS_TONES[status];
            const label = STATUS_LABELS[status];
            return (
              <Pressable
                key={status}
                testID={`detail-status-option-${status}`}
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{ selected, disabled: busy }}
                aria-selected={selected}
                disabled={busy}
                onPress={() => {
                  if (busy) return;
                  setStatusPickerOpen(false);
                  if (item.kind === "idea" && status !== "inbox") {
                    actions.update(item, { kind: "task", status, workType: item.workType ?? "requirement" });
                    return;
                  }
                  if (status !== item.status) actions.status(item, status);
                }}
                style={state => {
                  const { pressed, hovered } = hoverable(state);
                  return {
                    width: "100%",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: compact ? control.compactMd : 36,
                    paddingHorizontal: space.md,
                    borderTopWidth: idx > 0 ? hairline : 0,
                    borderTopColor: colors.border,
                    backgroundColor: selected
                      ? (tone === "neutral" ? colors.surface2 : toneColor(theme, tone, "soft"))
                      : pressed || hovered ? colors.surface1 : "transparent",
                    opacity: busy ? 0.5 : 1,
                  };
                }}
              >
                <StatusGlyph status={status} theme={theme} size={iconSize.md} />
                <Text style={{
                  flex: 1,
                  minWidth: 0,
                  color: selected && tone !== "neutral" ? toneColor(theme, tone, "text") : colors.foreground,
                  fontSize: fontSize.small,
                  fontWeight: selected ? "600" : "400",
                }}>
                  {label}
                </Text>
                {selected ? (
                  <Icon name="Check" size={iconSize.md} color={tone === "neutral" ? colors.foreground : toneColor(theme, tone, "mark")} />
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
      {showAutoUndo ? <AutoFlowUndoPill theme={theme} item={item} busy={busy} compact={compact} onUndo={actions.undoAutoTransition} /> : null}
      {isInboxNode ? <View testID="detail-inbox-shortcut" style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Icon name="Inbox" size={iconSize.md} color={colors.foregroundMuted} />
        <Text style={{ flex: 1, minWidth: 140, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("detail.inboxBannerHint")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          <Button theme={theme} label={t("detail.moveInboxToTodo")} icon="CheckSquare" size="sm" compact={compact} variant="secondary" disabled={busy} onPress={moveFromInboxToTodo} />
          {onPromoteToDesign ? <Button theme={theme} label={t("detail.promoteToDesign")} icon="Palette" size="sm" compact={compact} variant="secondary" disabled={busy} onPress={onPromoteToDesign} /> : null}
        </View>
      </View> : null}
      {!trashed && item.kind === "task" && waiting ? <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
        <Chip theme={theme} label={t("detailUi.waitingConfirm")} tone="warning" selected />
        <Text style={{ flex: 1, minWidth: 120, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("detailUi.waitingHint")}</Text>
      </View> : null}
      {!trashed && failed && primary?.error ? <Banner theme={theme} tone="danger" message={primary.error} /> : null}
      {blockers.length ? <Banner theme={theme} tone="warning" message={blockers[0]!.message}
        action={onManage ? { label: t("board.managePools"), onPress: onManage } : undefined} /> : null}
      {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}
      {inlineActions && !primaryFooter ? <View style={{ gap: space.sm }}>
        <View testID="detail-action-row" style={{ flexDirection: "row", alignItems: "stretch", flexWrap: "wrap", gap: space.sm, minHeight: control.md }}>
          {rowEntries.map((entry, index) => entry.custom ? entry.node
            : cloneElement(entry.node as ReactElement<{ grow?: boolean; variant?: string }>, index === 0 ? { grow: true } : { grow: false, variant: "secondary" }))}
        </View>
        {showAgentPicker && agentMenuOpen ? agentPicker : null}
      </View> : null}
    </View>
    {canCreateDesign && designs.length > 0 ? <View testID="detail-designs" style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
        <Icon name="Palette" size={iconSize.md} color={colors.foregroundMuted} />
        <Text style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("detail.designsTitle", { count: designs.length })}</Text>
        <Button theme={theme} label={t("detail.newDesign")} icon="Plus" size="sm" compact={compact} variant="ghost" onPress={() => {
          if (onRequestNewDesign) {
            onRequestNewDesign();
            return;
          }
          setDesignError(null);
          setNewDesignOpen(true);
        }} />
      </View>
      {designs.map((entry, index) => <DesignListCard key={entry.slug ?? index} theme={theme} status={entry}
        onOpen={onOpenDesign} onOpenReport={onOpenDesignReport} />)}
    </View> : null}
    {hasSnapshotContent ? <View testID="detail-snapshot">
      <TaskSnapshotCard
        snapshot={displayItem.snapshot ?? null}
        autoSummary={displayItem.autoSummary}
        designTitles={designTitles}
        theme={theme}
        compact={compact}
        onOpenRef={ref => {
          openTaskAuthorityRef(ref, {
            designs: authorityDesigns,
            onOpenDesign: onOpenAuthorityDesign
              ? target => onOpenAuthorityDesign(target)
              : onOpenDesign
                ? target => onOpenDesign(target.slug)
                : undefined,
            wsLayout,
            onPreviewFile: filePath => setFilePreview({ label: basename(filePath), path: filePath }),
            toast,
            copiedMessage: t("board.copied"),
          });
        }}
        onOpenCommit={sha => {
          if (onOpenCommit) {
            onOpenCommit(sha);
            return;
          }
          openTaskCommitDiff(sha, {
            wsLayout,
            toast,
            copiedMessage: short => `${t("board.copied")} ${short}`,
          });
        }}
      />
    </View> : null}
    {hasBody || !hasRichContent ? <View style={{ gap: space.sm }}>
      {hasBody ? <NoteBody theme={theme} body={displayItem.body} hostId={hostId} onOpenImage={setImagePreview} />
        : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.noBody")}</Text>}
      {hasBody ? <NoteFilesWithPreview theme={theme} body={displayItem.body} hostId={hostId} projectId={item.repoId ?? item.projectId} poolId={itemPoolId} onPreviewOpenChange={setNoteFilesPreviewOpen} /> : null}
    </View> : null}
    {!trashed && isWorkNode && (allItems !== undefined || triggerCreateSubtask) ? <View testID="detail-subtasks" style={{ padding: space.md, gap: space.sm, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <Icon name="ListTree" size={iconSize.md} color={toneColor(theme, "accent", "mark")} />
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("detail.subtasksTitle")}</Text>
        {subRollup ? <RollupPill theme={theme} rollup={subRollup} showPercent compact={compact} /> : null}
      </View>
      {subRollup && subRollup.totalDescendants > 0 ? <View style={{ height: 5, borderRadius: radius.full, backgroundColor: withAlpha(colors.foreground, isDarkTheme(theme) ? 0.14 : 0.1), overflow: "hidden" }}>
        <View style={{ width: `${Math.max(0, Math.min(100, subRollup.progressPct))}%`, height: "100%", borderRadius: radius.full, backgroundColor: subRollup.progressPct >= 100 ? toneColor(theme, "success", "mark") : toneColor(theme, "info", "mark") }} />
      </View> : null}
      {subNodes.length > 0 ? <View style={{ gap: 4 }}>
        {visibleSubNodes.map(node => {
          const child = node.item;
          const childDone = child.status === "done";
          const indent = Math.min(node.depth, compact ? 3 : 6) * (compact ? 10 : 14);
          const pid = child.parentId ?? item.id;
          const siblings = siblingIdsByParent.get(pid) ?? [];
          const canDemote = Boolean(triggerDemote && siblings.indexOf(child.id) > 0);
          return <View key={child.id} testID={`detail-subtask-${child.id}`} style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingLeft: indent, paddingRight: space.xs, minHeight: compact ? control.compactMd : 34, borderRadius: radius.md, backgroundColor: colors.surface0, borderWidth: hairline, borderColor: colors.border }}>
            <StatusGlyph
              status={child.status}
              theme={theme}
              size={iconSize.md}
              disabled={busy}
              minTouchSize={compact ? control.compactMd : control.sm}
              accessibilityLabel={t("treeView.cycleStatus", { title: child.title })}
              onPress={() => actions.status(child, nextTaskStatus(child.status))}
            />
            <Pressable accessibilityRole="button" accessibilityLabel={child.title} onPress={() => openSiblingOrChild(child)}
              style={state => ({ flex: 1, minWidth: 0, paddingVertical: 6, opacity: hoverable(state).pressed ? 0.7 : 1 })}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
                <Text numberOfLines={compact ? 2 : 1} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: childDone ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.small, fontWeight: "500", textDecorationLine: childDone ? "line-through" : "none" }}>
                  {child.title}
                </Text>
                {node.rollup.totalDescendants > 0 ? <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                  {`${node.rollup.doneDescendants}/${node.rollup.totalDescendants}`}
                </Text> : null}
              </View>
            </Pressable>
            {!compact ? <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 2 }}>
              {triggerPromote ? <IconButton theme={theme} icon="ArrowLeftToLine" size="sm" compact={compact} label={t("treeView.promote")} disabled={busy} onPress={() => triggerPromote(child)} /> : null}
              {canDemote && triggerDemote ? <IconButton theme={theme} icon="ArrowRightToLine" size="sm" compact={compact} label={t("treeView.demote")} disabled={busy} onPress={() => triggerDemote(child, siblings)} /> : null}
              <IconButton theme={theme} icon="ChevronRight" size="sm" compact={compact} label={t("boot.chatFooterOpen", { title: child.title })} onPress={() => openSiblingOrChild(child)} />
            </View> : <Icon name="ChevronRight" size={iconSize.md} color={colors.foregroundMuted} />}
          </View>;
        })}
        {!showAllSubtasks && subNodes.length > DETAIL_SUBTASKS_INITIAL_LIMIT ? (
          <Button
            testID="detail-subtasks-expand-all"
            theme={theme}
            size="sm"
            compact={compact}
            variant="ghost"
            icon="ChevronDown"
            label={t("detailUi.expandAllSubtasks", { count: subNodes.length })}
            onPress={() => setShowAllSubtasks(true)}
          />
        ) : null}
      </View> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>{t("detail.noSubtasks")}</Text>}
      {triggerCreateSubtask ? <Pressable testID="detail-add-subtask-footer" accessibilityRole="button" accessibilityLabel={t("detail.addSubtask")} disabled={busy}
        hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : undefined}
        onPress={() => triggerCreateSubtask(item)}
        style={state => ({
          width: "100%", alignSelf: "stretch",
          flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 1,
          minHeight: compact ? control.compactSm : control.sm, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: hairline, borderStyle: "dashed",
          borderColor: colors.border, backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface0, opacity: busy ? 0.5 : 1,
        })}>
        <Icon name="Plus" size={iconSize.md} color={colors.foregroundMuted} />
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "500" }}>{t("detail.addSubtask")}</Text>
      </Pressable> : null}
    </View> : null}
    {quick?.on && item.kind === "prompt" && !trashed ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{quick.template ? t("detail.quickTemplateHint") : t("detail.quickHint")}</Text> : null}
    {item.historyCount ? <View style={{ gap: space.sm }}>
      <Button theme={theme} compact={compact} label={historyOpen ? t("detail.collapseHistory") : t("detail.historySummary", { count: item.historyCount })} icon="History" onPress={() => setHistoryOpen(value => !value)} />
      {historyOpen ? <>
        {history.isPending ? <Text style={{ color: colors.foregroundMuted }}>{t("detail.loadingHistory")}</Text> : null}
        {history.isError ? <Banner theme={theme} tone="danger" message={history.error.message} action={{ label: t("detail.retry"), onPress: () => void history.refetch() }} /> : null}
        {history.data?.missing ? <View style={{ gap: space.sm }}>
          <Banner theme={theme} tone="warning" message={t("detail.missingHistory", { count: history.data.missingCount })} />
          {onRepairHistory ? repairRevision === null ? <Button theme={theme} compact={compact} label={t("detail.discardMissing")} icon="History" tone="warning" disabled={busy} onPress={() => setRepairRevision(history.data!.itemRevision)} />
            : <View style={{ gap: space.sm }}>
              <Banner theme={theme} tone="warning" message={t("detail.discardWarning")} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                <Button theme={theme} compact={compact} label={t("detail.cancelDiscard")} disabled={busy} onPress={() => setRepairRevision(null)} />
                <Button theme={theme} compact={compact} label={t("detail.confirmDiscard")} tone="warning" busy={busy} onPress={() => { void onRepairHistory(repairRevision).then(done => { if (done) setRepairRevision(null); }); }} />
              </View>
            </View> : null}
        </View> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.restoreHint")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>{[...versions].reverse().map(version => <Chip key={version.revision} theme={theme} compact={compact} tone="violet" selected={previewRevision === version.revision}
          label={t("detail.revision", { revision: version.revision })} onPress={() => setPreviewRevision(version.revision)} />)}</View>
        {preview ? <View style={{ padding: space.md, gap: space.sm, borderWidth: hairline, borderColor: toneColor(theme, "violet", "line"), borderRadius: radius.lg }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{preview.title}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{new Date(preview.updatedAt).toLocaleString(currentLanguage())}</Text>
          <Text selectable style={{ color: colors.foreground, fontSize: fontSize.content }}>{preview.body?.trim() ? preview.body : t("detail.noBody")}</Text>
          {!trashed && onRestoreVersion ? <Button theme={theme} compact={compact} label={t("detail.restoreRevision", { revision: preview.revision })} icon="RotateCcw" tone="success" busy={busy} disabled={history.data?.missing} onPress={() => onRestoreVersion(preview.revision)} /> : null}
        </View> : null}
      </> : null}
    </View> : null}
    {/* 启动记录: the single list of this task's launches, sessions and retries. */}
    {primaryFooter && showAgentPicker ? <View testID="detail-agent-picker" style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
          <Icon name="Bot" size={iconSize.md} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("editor.execAgent")}</Text>
        </View>
        {agentTrigger}
      </View>
      {agentMenuOpen ? agentPicker : null}
    </View> : null}
    {launches ? <LaunchHistory theme={theme} links={launches} itemId={item.id} hostId={hostId} sourceProjectId={item.projectId} repoId={item.repoId ?? null} compact={compact} onNewSession={() => actions.start(item)} onOpenSpace={spaceInfo && onOpenSpace ? () => onOpenSpace(spaceInfo.workspaceId) : undefined} onBind={trashed ? undefined : onBindWorkspace} onUnbind={trashed ? undefined : onUnbindWorkspace}
      designCount={designs.length} designSlug={designs[0]?.slug ?? null} designBadgeLabel={t("launchStatus.design")}
      onOpenDesign={onOpenDesign ? (slug) => onOpenDesign(slug ?? designs[0]?.slug ?? null) : undefined} /> : null}
    <AdaptiveModal
      theme={theme}
      title={t("detail.move")}
      open={moveOpen && canMove}
      onOpenChange={open => { if (!open) setMoveOpen(false); }}
      layer="POPOVER"
      contentContainerStyle={{ padding: space.lg, gap: space.sm }}
    >
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.moveHint")}</Text>
      <Pressable key="__unassigned__" testID="detail-move-unassigned" accessibilityRole="button" accessibilityLabel={t("boot.moveToUnassigned")}
        onPress={() => { onFiling?.(null); setMoveOpen(false); }}
        style={state => ({ width: "100%", alignSelf: "stretch", minHeight: compact ? control.compactMd : 40, flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: itemPoolId === null ? toneColor(theme, "accent", "soft") : hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface1 })}>
        <Icon name="Inbox" size={iconSize.md} color={colors.foregroundMuted} />
        <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, textAlign: "left" }}>{t("boot.moveToUnassigned")}</Text>
      </Pressable>
      {pools?.map(pool => <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name}
        onPress={() => { onFiling?.(pool.id); setMoveOpen(false); }}
        style={state => ({ width: "100%", alignSelf: "stretch", minHeight: compact ? control.compactMd : 40, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: itemPoolId === pool.id ? toneColor(theme, "accent", "soft") : hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface1 })}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.body, textAlign: "left" }}>{pool.name}</Text>
      </Pressable>)}
      <Button theme={theme} compact={compact} label={t("detail.cancel")} onPress={() => setMoveOpen(false)} />
    </AdaptiveModal>
    <AdaptiveModal
      theme={theme}
      title={imagePreview ? t("detail.imageOpen") : ""}
      open={imagePreview !== null}
      onOpenChange={open => { if (!open) setImagePreview(null); }}
      layer="CONFIRM"
      contentContainerStyle={{ padding: space.md, gap: space.md }}
    >
      {imagePreview ? <MediaPicture image={imagePreview} /> : null}
      <Button theme={theme} label={t("detail.imageClose")} onPress={() => setImagePreview(null)} />
    </AdaptiveModal>
    {filePreview ? (
      <FilePreviewDialog theme={theme} hostId={hostId} file={filePreview} projectId={item.repoId ?? item.projectId} poolId={itemPoolId} onClose={() => setFilePreview(null)} />
    ) : null}
    <AdaptiveModal
      theme={theme}
      title={t("detail.newDesignTitle")}
      open={newDesignOpen}
      onOpenChange={open => { if (!open) closeNewDesign(); }}
      layer="CONFIRM"
      dismissible={!designSending}
      contentContainerStyle={{ padding: space.md, gap: space.md }}
    >
      <AvoidView behavior={insideBoundary ? undefined : (isIos() ? "padding" : undefined)} style={{ gap: space.md }}>
        <TextInput
          testID="new-design-brief"
          accessibilityLabel={t("detail.newDesignTitle")}
          value={newDesignBrief}
          onChangeText={setNewDesignBrief}
          multiline
          autoFocus
          placeholder={t("detail.newDesignPlaceholder")}
          placeholderTextColor={colors.foregroundMuted}
          style={{ minHeight: 96, maxHeight: 180, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: 16, textAlignVertical: "top" }}
        />
        {designError ? <Banner theme={theme} tone="danger" message={designError} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button theme={theme} compact={compact} label={t("detail.cancel")} disabled={designSending} onPress={closeNewDesign} />
          <Button theme={theme} compact={compact} label={t("detail.newDesignStart")} icon="Play" variant="primary" busy={designSending} disabled={designSending || !newDesignBrief.trim()} onPress={() => void submitNewDesign()} />
        </View>
      </AvoidView>
    </AdaptiveModal>
    {reparentOpen && allItems !== undefined && triggerReparent ? (
      <ReparentPicker
        itemId={item.id}
        currentParentId={item.parentId ?? null}
        items={activeAll}
        pools={pools}
        theme={theme}
        open={reparentOpen}
        busy={busy}
        onClose={() => setReparentOpen(false)}
        onSelectParent={nextParentId => {
          setReparentOpen(false);
          void triggerReparent(item, nextParentId);
        }}
      />
    ) : null}
  </View>;
}
