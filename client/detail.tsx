import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { cloneElement, useEffect, useState, type ReactElement } from "react";
import { Modal, Icon, TextInput, useToast } from "@getpaseo/plugin/client/react-native";
import { KeyboardAvoidingView, Platform, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readHistoryRpc, type BoardItem, type BoardProject } from "../shared/board";
import { Banner, Button, Chip, IconButton, Spacer, fontSize, hairline, radius, space, toneColor } from "./kit";
import { MARK_HUES, NoteMeta, StatusSegmented, type NoteActions, type SpaceSectionInfo } from "./ui";
import { LaunchHistory, type LaunchLinks } from "./launch-ui";
import { DesignListCard, designStatusList } from "./design";
import { issuesForWorkflow, workflowsReadRpc } from "../shared/workflows";
import { cancelQueuedRpc, orchestrateRpc, type DesignStatus } from "../shared/launch";
import { taskDesignPrompt } from "../shared/canvas/prompts";
import { designWorkflowId, defaultWorkflowStartsDesign, issueLevel } from "./workflow-form";
import type { SpacePage } from "../shared/spaces";
import { MediaPicture, NoteBody, type MediaImage } from "./media";
import { NoteFiles } from "./files";
import { launchEntries, primaryLaunch, type LaunchEntry, type LaunchPhase } from "./launch-status";
import { pagePhase, pageRole } from "./space-panel";

export interface QuickToggle { on: boolean; template: boolean; toggle(): void }

const AvoidView = KeyboardAvoidingView ?? View;
const FAILED_PHASES = new Set(["failed", "rejected", "check"]);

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
  const designApproved = design?.lifecycleState === "approved";
  const designNeedsAttention = design?.lifecycleState === "in_review" || design?.lifecycleState === "revising" || (designApproved && Boolean(design?.needsDevSync));
  const designOpens = designApproved && !design?.needsDevSync && !hasImplementPage;
  const legacyImplement = needImplement && !design?.lifecycleState;
  const blockedStart = busy || blocked;
  const startLabel = item.kind === "task" && item.projectId !== INBOX_PROJECT_ID
    ? (designOpens ? t("detailUi.developFromDesign") : legacyImplement ? t("detailUi.implementDesign") : startDesign ? t("detail.startDesign") : t("detail.orchestrate"))
    : (legacyImplement ? t("detailUi.implementDesign") : t("detail.start"));
  const designMainLabel = design?.lifecycleState === "in_review" ? t("detailUi.reviewDesign")
    : design?.lifecycleState === "revising" ? t("detailUi.viewRevision")
      : t("detailUi.syncDev");
  const spec = (id: DetailActionId, label: string, icon: string, variant: DetailActionSpec["variant"], extra: Partial<DetailActionSpec> = {}): DetailActionSpec =>
    ({ id, label, icon, variant, disabled: false, busy: false, ...extra });
  const copy = spec("copy", t("detail.copy"), "Copy", item.kind === "prompt" && !trashed ? "primary" : "secondary");
  const edit = spec("edit", t("detail.edit"), "Pencil", "secondary", { disabled: busy, busy });
  const start = spec("start", startLabel, "Play", item.kind === "prompt" ? "secondary" : "primary", { tone: item.kind === "prompt" ? "info" : undefined, disabled: blockedStart, busy });
  const choose = hasChooseAgent ? spec("choose", t("detail.chooseAgent"), "Settings2", "secondary", { disabled: busy }) : null;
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

/**
 * Full text and every action of one note: the detail sheet on the board and phones, the right pane of list views.
 * Order follows the board design: title/meta → state-driven actions → this task's pages → its Space → body → the rest
 * (filing, children, deadline, tags, pin/priority/delete, snapshots) → launch records last.
 */
export function NoteDetail({ theme, item, project, actions, busy, compact, hostId, onPurge, onRestoreVersion, onRepairHistory, quick, launches, design, onOpenDesign, onOpenDesignArtboard, onOpenDesignReport, poolName, pools, onFiling, hideStart = false, hideEdit = false, parentChain = [], parentMissing = false, parentMore = false, children = [], onOpenItem, onCreateChild, onBindWorkspace, onUnbindWorkspace, onChooseAgent, onOpenSession, onManage, spaceInfo = null, spacePages, concurrent, onOpenSpace, primaryFooter = false, tab: controlledTab, onTabChange }: {
  theme: PluginTheme; item: BoardItem; project: Pick<BoardProject, "id" | "name" | "path" | "retired">; actions: NoteActions; busy: boolean; compact: boolean; hostId: string;
  onPurge?: () => void; onRestoreVersion?: (revision: number) => void; onRepairHistory?: (revision: number) => Promise<boolean>;
  quick?: QuickToggle; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (slug?: string | null) => void;
  /** Opens this task's design directly on one artboard (stage artboard deep link). */
  onOpenDesignArtboard?: (artboardId: string, slug?: string | null) => void;
  /** Opens this task's design directly on one attached report. */
  onOpenDesignReport?: (reportId: string, slug?: string | null) => void;
  /** Where the task is filed, and the tree to move it in. */
  poolName?: string; pools?: readonly { id: string; name: string }[]; onFiling?: (poolId: string) => void;
  /** The phone layout has its own sticky action bar and header pencil, so inline copies would be duplicates. */
  hideStart?: boolean; hideEdit?: boolean;
  /** Ancestors nearest-first (a trashed parent ends the walk); a parentId that resolves to nothing reads as missing. */
  parentChain?: readonly BoardItem[]; parentMissing?: boolean; parentMore?: boolean;
  /** Direct children, unfinished first; opening one pushes a new detail onto the trail. */
  children?: readonly BoardItem[]; onOpenItem?: (item: BoardItem) => void; onCreateChild?: () => void;
  /** Links an existing Paseo workspace to this note, and unlinks one that was linked. */
  onBindWorkspace?: () => void; onUnbindWorkspace?: (launchId: string) => void;
  /** Opens 启动设置 to pick the Agent 配置 (and workspace options) by hand before starting. */
  onChooseAgent?: () => void;
  /** Opens a page's conversation; defaults to the launch link's own navigation. */
  onOpenSession?: (agentId: string) => void;
  /** Opens 项目管理 from a blocked start (missing role / skills). */
  onManage?: () => void;
  /** The Space this task belongs to and the pages the Space panel knows of it. */
  spaceInfo?: SpaceSectionInfo | null; spacePages?: readonly SpacePage[]; concurrent?: number; onOpenSpace?: (workspaceId?: string) => void;
  /** Phone detail renders outside the board modal and keeps its own pinned primary bar; desktop renders inline. */
  primaryFooter?: boolean;
  /** The board may own the tab so the phone footer can hide task controls while 设计稿 is showing. */
  tab?: "overview" | "designs"; onTabChange?: (tab: "overview" | "designs") => void;
}) {
  const { colors } = theme, trashed = item.deletedAt !== null, grow = compact, high = item.priority === "high";
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewRevision, setPreviewRevision] = useState<number | null>(null);
  const [repairRevision, setRepairRevision] = useState<number | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  const [filingOpen, setFilingOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [newDesignOpen, setNewDesignOpen] = useState(false);
  const [newDesignBrief, setNewDesignBrief] = useState("");
  const [designSending, setDesignSending] = useState(false);
  const [designError, setDesignError] = useState<string | null>(null);
  const [innerTab, setInnerTab] = useState<"overview" | "designs">("overview");
  const tab = controlledTab ?? innerTab;
  const setTab = (next: "overview" | "designs") => { if (controlledTab === undefined) setInnerTab(next); onTabChange?.(next); };
  useEffect(() => { setRepairRevision(null); setActionError(null); if (controlledTab === undefined) setInnerTab("overview"); }, [item.id, item.revision, controlledTab]);
  const loadHistory = useRpc(readHistoryRpc), cancelQueuedRpcCall = useRpc(cancelQueuedRpc), orchestrateDesign = useRpc(orchestrateRpc), queryClient = useQueryClient();
  const paseo = usePaseo(), toast = useToast();
  const readWorkflows = useRpc(workflowsReadRpc);
  const workflows = useQuery({ queryKey: ["project-notes", "workflows", currentLanguage()],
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
  const showTabs = item.kind === "task" && !trashed;

  const pages = spacePages ?? [];
  const launch = detailLaunchInfo(launches, item.id);
  const primary = launch.primary, phase = launch.phase;
  const openSessionId = launch.agentId;
  const openSession = openSessionId ? () => { const open = onOpenSession ?? launches?.open; if (open) open(openSessionId); } : undefined;
  const resolution = resolveDetailActions({
    item, phase, launchId: launch.launchId, pages, design, startDesign, busy, cancelling,
    hasSession: openSession !== undefined, hasChooseAgent: onChooseAgent !== undefined, hasDesignAction: onOpenDesign !== undefined,
    blocked: blockers.length > 0,
  });
  const { waiting, failed } = resolution;
  const queuedLaunchId = resolution.queuedLaunchId;

  const closeNewDesign = () => {
    if (designSending) return;
    setNewDesignOpen(false);
    setDesignError(null);
  };
  const submitNewDesign = async () => {
    const brief = newDesignBrief.trim();
    if (!brief || designSending) return;
    setDesignSending(true);
    setDesignError(null);
    try {
      if (openSessionId) {
        await paseo.agents.ref(openSessionId).send(taskDesignPrompt(brief));
        setNewDesignOpen(false);
        setNewDesignBrief("");
        toast.show(t("detail.newDesignSent"), { variant: "success" });
        openSession?.();
      } else {
        const workflow = designWorkflowId(workflows.data?.config);
        const receipt = await orchestrateDesign({
          launchId: `launch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 11)}`,
          sourceProjectId: item.projectId, itemId: item.id, projectId: item.projectId,
          ...(item.repoId ? { repoId: item.repoId } : {}), ...(workflow ? { workflow } : {}), brief,
        });
        if (receipt.error) throw new Error(receipt.error);
        setNewDesignOpen(false);
        setNewDesignBrief("");
        toast.show(t("detail.newDesignStarted"), { variant: "success" });
        void queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] });
        void queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] });
        if (receipt.agentId) (onOpenSession ?? launches?.open)?.(receipt.agentId);
      }
    } catch (failure) {
      setDesignError(failure instanceof Error ? failure.message : t("board.operationFailed"));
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
        queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] }),
      ]);
    } catch (failure) { setActionError(failure instanceof Error ? failure.message : t("board.operationFailed")); }
    finally { setCancelling(false); }
  };

  const actionPress: Partial<Record<DetailActionId, () => void>> = {
    restore: () => actions.restore(item),
    copy: () => actions.copy(item),
    choose: onChooseAgent,
    start: () => actions.start(item),
    edit: () => actions.edit(item),
    session: openSession,
    designMain: onOpenDesign ? () => onOpenDesign() : undefined,
    wake: () => actions.start(item),
    reopen: () => actions.status(item, "todo"),
    delete: () => actions.remove(item),
    queued: () => undefined,
    cancelQueued: () => void cancelQueued(),
  };
  const hiddenActions: Partial<Record<DetailActionId, true>> = {
    ...(hideStart ? { start: true, choose: true, wake: true, queued: true, cancelQueued: true, reopen: true } : {}),
    ...(hideEdit ? { edit: true } : {}),
  };
  const primaryRow = resolution.actions.filter(action => !hiddenActions[action.id]).map(action =>
    <Button key={action.id} theme={theme} label={action.label} icon={action.icon} variant={action.variant} tone={action.tone} grow={grow} busy={action.busy} disabled={action.disabled} onPress={actionPress[action.id] ?? (() => undefined)} />);
  // The phone has its own sticky primary bar and header pencil; an inline row would only leave copy and push the body down.
  const inlineActions = !(compact && hideStart && hideEdit && !trashed);

  const card: object = { gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };
  const [primaryButton, ...secondaryButtons] = primaryRow.filter((button): button is ReactElement => button !== null);

  return <View style={{ gap: space.lg }}>
    <View style={{ gap: space.sm }}>
      <View style={{ gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
          <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.heading, lineHeight: 25, fontWeight: "600" }}>{item.title}</Text>
        </View>
        <NoteMeta theme={theme} item={item} project={project} />
      </View>
      {item.kind === "task" && !trashed ? <StatusSegmented theme={theme} value={item.status} onChange={status => { if (status !== item.status && !busy) actions.status(item, status); }} /> : null}
      {showTabs ? <View accessibilityRole="tablist" accessibilityLabel={t("detail.tabsLabel")} testID="detail-tabs" style={{ flexDirection: "row", padding: 3, gap: space.xxs, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
        {([
          { key: "overview" as const, label: t("detail.tabOverview") },
          { key: "designs" as const, label: designs.length ? t("detail.tabDesignsCount", { count: designs.length }) : t("detail.tabDesigns") },
        ]).map(entry => {
          const selected = tab === entry.key;
          return <Pressable key={entry.key} accessibilityRole="tab" accessibilityLabel={entry.label} aria-selected={selected} accessibilityState={{ selected }}
            onPress={() => setTab(entry.key)}
            style={({ pressed }) => ({ flex: 1, minHeight: 32, alignItems: "center", justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm,
              backgroundColor: selected ? colors.surface0 : pressed ? colors.surface1 : "transparent", borderWidth: selected ? hairline : 0, borderColor: colors.border })}>
            <Text numberOfLines={1} style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{entry.label}</Text>
          </Pressable>;
        })}
      </View> : null}
      {!trashed && item.kind === "task" && waiting ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <Chip theme={theme} label={t("detailUi.waitingConfirm")} tone="warning" selected onPress={() => undefined} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("detailUi.waitingHint")}</Text>
      </View> : null}
      {!trashed && failed && primary?.error ? <Banner theme={theme} tone="danger" message={primary.error} /> : null}
      {blockers.length ? <Banner theme={theme} tone="warning" message={blockers[0]!.message}
        action={onManage ? { label: t("board.managePools"), onPress: onManage } : undefined} /> : null}
      {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}
      {tab === "overview" && inlineActions && !primaryFooter ? <View style={{ gap: space.sm }}>
        {primaryButton ? <View style={{ flexDirection: "row" }}>{cloneElement(primaryButton as ReactElement<{ grow?: boolean; variant?: string }>, { grow: true })}</View> : null}
        {secondaryButtons.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          {secondaryButtons.map(button => cloneElement(button as ReactElement<{ grow?: boolean; variant?: string }>, { grow: false, variant: "secondary" }))}
        </View> : null}
      </View> : null}
    </View>
    {showTabs && tab === "designs" ? <View testID="detail-designs" style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("detail.designsTitle", { count: designs.length })}</Text>
        {canCreateDesign ? <Button theme={theme} label={t("detail.newDesign")} icon="Plus" size="sm" onPress={() => { setDesignError(null); setNewDesignOpen(true); }} /> : null}
      </View>
      {designs.length ? designs.map((entry, index) => <DesignListCard key={entry.slug ?? index} theme={theme} status={entry}
        onOpen={onOpenDesign} onOpenReport={onOpenDesignReport} />)
        : <View style={{ alignItems: "center", padding: space.lg, borderRadius: radius.md, borderWidth: hairline, borderStyle: "dashed", borderColor: colors.border }}>
          <Text style={{ textAlign: "center", color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("detail.noDesigns")}</Text>
        </View>}
    </View> : <>
    <View style={{ gap: space.sm }}>
      {item.body ? <NoteBody theme={theme} body={item.body} hostId={hostId} onOpenImage={setImagePreview} />
        : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.noBody")}</Text>}
      <NoteFiles theme={theme} body={item.body} hostId={hostId} />
    </View>
    {!trashed ? <View testID="detail-properties" style={card}>
      {item.kind === "task" ? <>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          <Icon name="FolderTree" size={14} color={colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>
            {poolName ?? t("board.unnamedProject")}
          </Text>
        </View>
        {filingOpen && onFiling ? <View style={{ gap: 2, padding: space.xs, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          {pools?.map(pool => <Pressable key={pool.id} accessibilityRole="button" accessibilityLabel={pool.name} onPress={() => { onFiling(pool.id); setFilingOpen(false); }}
            style={{ paddingVertical: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: item.poolId === pool.id ? toneColor(theme, "info", "soft") : "transparent" }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.small }}>{pool.name}</Text>
          </Pressable>)}
        </View> : null}
      </> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <Chip theme={theme} icon="Copy" label={t("detail.copy")} onPress={() => actions.copy(item)} />
        {item.kind === "task" && onFiling ? <Chip theme={theme} icon="FolderInput" label={t("detail.move")} onPress={() => { if (!busy) setFilingOpen(value => !value); }} /> : null}
        <Chip theme={theme} icon="Pin" label={item.pinned ? t("detail.pinned") : t("detail.pin")} selected={item.pinned} tone={item.pinned ? MARK_HUES.pinned : undefined} onPress={() => { if (!busy) actions.update(item, { pinned: !item.pinned }); }} />
        <Chip theme={theme} icon="Flag" label={high ? t("detail.priority") : t("detail.markPriority")} selected={high} tone={high ? MARK_HUES.high : undefined} onPress={() => { if (!busy) actions.update(item, { priority: high ? "normal" : "high" }); }} />
        {quick && item.kind === "prompt" ? <Chip theme={theme} icon="Zap" label={quick.on ? t("detail.quickOn") : t("detail.quickOff")} selected={quick.on} tone={quick.on ? "violet" : undefined} onPress={() => { if (!busy) quick.toggle(); }} /> : null}
        <Spacer />
        <IconButton theme={theme} icon="Trash2" label={t("detail.delete")} tone="danger" disabled={busy} onPress={() => actions.remove(item)} />
      </View>
    </View> : null}
    {quick?.on && item.kind === "prompt" && !trashed ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{quick.template ? t("detail.quickTemplateHint") : t("detail.quickHint")}</Text> : null}
    {trashed && onPurge ? <Button theme={theme} label={t("detail.purge")} icon="Trash2" tone="danger" disabled={busy} onPress={onPurge} /> : null}
    {item.historyCount ? <View style={{ gap: space.sm }}>
      <Button theme={theme} label={historyOpen ? t("detail.collapseHistory") : t("detail.historySummary", { count: item.historyCount })} icon="History" onPress={() => setHistoryOpen(value => !value)} />
      {historyOpen ? <>
        {history.isPending ? <Text style={{ color: colors.foregroundMuted }}>{t("detail.loadingHistory")}</Text> : null}
        {history.isError ? <Banner theme={theme} tone="danger" message={history.error.message} action={{ label: t("detail.retry"), onPress: () => void history.refetch() }} /> : null}
        {history.data?.missing ? <View style={{ gap: space.sm }}>
          <Banner theme={theme} tone="warning" message={t("detail.missingHistory", { count: history.data.missingCount })} />
          {onRepairHistory ? repairRevision === null ? <Button theme={theme} label={t("detail.discardMissing")} icon="History" tone="warning" disabled={busy} onPress={() => setRepairRevision(history.data!.itemRevision)} />
            : <View style={{ gap: space.sm }}>
              <Banner theme={theme} tone="warning" message={t("detail.discardWarning")} />
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                <Button theme={theme} label={t("detail.cancelDiscard")} disabled={busy} onPress={() => setRepairRevision(null)} />
                <Button theme={theme} label={t("detail.confirmDiscard")} tone="warning" busy={busy} onPress={() => { void onRepairHistory(repairRevision).then(done => { if (done) setRepairRevision(null); }); }} />
              </View>
            </View> : null}
        </View> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.restoreHint")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>{[...versions].reverse().map(version => <Chip key={version.revision} theme={theme} tone="violet" selected={previewRevision === version.revision}
          label={t("detail.revision", { revision: version.revision })} onPress={() => setPreviewRevision(version.revision)} />)}</View>
        {preview ? <View style={{ padding: space.md, gap: space.sm, borderWidth: 1, borderColor: toneColor(theme, "violet", "line"), borderRadius: 12 }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{preview.title}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{new Date(preview.updatedAt).toLocaleString(currentLanguage())}</Text>
          <Text selectable style={{ color: colors.foreground, fontSize: fontSize.content }}>{preview.body || t("detail.noBody")}</Text>
          {!trashed && onRestoreVersion ? <Button theme={theme} label={t("detail.restoreRevision", { revision: preview.revision })} icon="RotateCcw" tone="success" busy={busy} disabled={history.data?.missing} onPress={() => onRestoreVersion(preview.revision)} /> : null}
        </View> : null}
      </> : null}
    </View> : null}
    {/* 启动记录: the single list of this task's launches, sessions and retries. */}
    {launches ? <LaunchHistory theme={theme} links={launches} itemId={item.id} hostId={hostId} onNewSession={() => actions.start(item)} onOpenSpace={spaceInfo && onOpenSpace ? () => onOpenSpace(spaceInfo.workspaceId) : undefined} onBind={trashed ? undefined : onBindWorkspace} onUnbind={trashed ? undefined : onUnbindWorkspace}
      designCount={designs.length} designSlug={designs[0]?.slug ?? null} designBadgeLabel={t("launchStatus.design")}
      onOpenDesign={onOpenDesign ? (slug) => onOpenDesign(slug ?? designs[0]?.slug ?? null) : undefined} /> : null}
    </>}
    <Modal title={imagePreview ? t("detail.imageOpen") : ""} open={imagePreview !== null} onOpenChange={open => { if (!open) setImagePreview(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.md, gap: space.md }}>
        {imagePreview ? <MediaPicture image={imagePreview} /> : null}
        <Button theme={theme} label={t("detail.imageClose")} onPress={() => setImagePreview(null)} />
      </Modal.Content>
    </Modal>
    <Modal title={t("detail.newDesignTitle")} open={newDesignOpen} onOpenChange={open => { if (!open) closeNewDesign(); }}>
      <Modal.Content contentContainerStyle={{ padding: space.md, gap: space.md }}>
        <AvoidView behavior={Platform?.OS === "ios" ? "padding" : undefined} style={{ gap: space.md }}>
          <TextInput
            testID="new-design-brief"
            accessibilityLabel={t("detail.newDesignTitle")}
            value={newDesignBrief}
            onChangeText={setNewDesignBrief}
            multiline
            autoFocus
            placeholder={t("detail.newDesignPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            style={{ minHeight: 96, maxHeight: 180, paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: fontSize.body, textAlignVertical: "top" }}
          />
          {designError ? <Banner theme={theme} tone="danger" message={designError} /> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
            <Button theme={theme} label={t("detail.cancel")} disabled={designSending} onPress={closeNewDesign} />
            <Button theme={theme} label={t("detail.newDesignStart")} icon="Play" variant="primary" busy={designSending} disabled={designSending || !newDesignBrief.trim()} onPress={() => void submitNewDesign()} />
          </View>
        </AvoidView>
      </Modal.Content>
    </Modal>
  </View>;
}
