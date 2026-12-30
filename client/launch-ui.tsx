import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { TaskStatus } from "../shared/board";
import { bindWorkspaceRpc, bindableWorkspacesRpc, cancelQueuedRpc, launchesRpc, restoreLaunchRpc, type BindableWorkspace, type LaunchAgent, type LaunchRecord } from "../shared/launch";
import { resolveSpaceDisplayTitle, sanitizeDisplayTitle } from "../shared/display-labels";
import { stageKind, workflowsReadRpc, type WorkflowConfig } from "../shared/workflows";
import type { AgentDirectory } from "./agent-directory";
import { agentsOfItem, subAgents } from "./directory-index";
import { AdaptiveModal, Badge, Banner, Button, NO_WRAP_LABEL, SearchField, cardElevation, control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, relativeTime, space, toneColor, useSurfaceVisible, type Tone } from "./kit";
import { LIVE_PHASES, PHASE_TONES, byRecent, launchEntries, launchPending, lastActivity, primaryLaunch, type LaunchEntry, type LaunchPhase } from "./launch-status";
import { Breathe, Ping } from "./motion";
import type { ZIndexLayer } from "./platform/overlay-portal";
import { queryKeys } from "./queries/keys";
import { useForeground } from "./use-foreground";

/** What cards and the detail need to show a note's launches: the live directory, the records, and how to open an agent. */
export interface LaunchLinks {
  directory: AgentDirectory;
  records(itemId: string): readonly LaunchRecord[] | undefined;
  /** Opens the agent in the app; absent where the client cannot navigate. */
  open?: (agentId: string) => void;
}

const phaseLabel = (phase: LaunchPhase): string => {
  switch (phase) {
    case "needs": return t("launchStatus.needs");
    case "failed": return t("launchStatus.failed");
    case "running": return t("launchStatus.running");
    case "starting": return t("launchStatus.starting");
    case "launching": return t("launchStatus.launching");
    case "queued": return t("launchStatus.queued");
    case "check": return t("launchStatus.check");
    case "unread": return t("launchStatus.unread");
    case "idle": return t("launchStatus.idle");
    case "rejected": return t("launchStatus.rejected");
    case "ended": return t("launchStatus.ended");
  }
};

/** Paseo's workspace status words; `waiting` (0.21) means the turn ended but background work it started still runs. */
const workspaceStatusLabel = (status: string): string => {
  switch (status) {
    case "needs_input": return t("bind.statusNeeds");
    case "running": return t("bind.statusRunning");
    case "waiting": return t("bind.statusWaiting");
    case "attention": return t("bind.statusAttention");
    case "failed": return t("bind.statusFailed");
    case "done": return t("bind.statusDone");
    default: return status;
  }
};

// One minute ticker for every relative time on screen, running only while something shows one.
let minute = 0;
const tickers = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
function subscribeMinute(listener: () => void) {
  tickers.add(listener);
  timer ??= setInterval(() => { minute++; for (const tick of [...tickers]) tick(); }, 60_000);
  return () => { tickers.delete(listener); if (!tickers.size && timer) { clearInterval(timer); timer = undefined; } };
}
const idle = () => () => undefined;
/** Re-renders once a minute while `active`, the app is in front, and the surface is visible, so "3 minutes ago" stays true. */
function useMinute(active: boolean) {
  const foreground = useForeground();
  const visible = useSurfaceVisible();
  useSyncExternalStore(active && foreground && visible ? subscribeMinute : idle, () => minute, () => minute);
}

/** What of the directory one note's launches depend on: a card re-renders only when this changes. */
function itemSignature(directory: AgentDirectory, itemId: string, agentIds: readonly string[]): string {
  const agents = agentsOfItem(directory, itemId);
  const part = (id: string) => { const agent = directory.get(id); return agent ? [agent.id, agent.status, agent.pending.join(), agent.attention, lastActivity(agent), agent.title, subAgents(directory, agent.id).map(child => child.status).join()].join("~") : `-${id}`; };
  return `${directory.ready()}|${agents.map(agent => part(agent.id)).join(";")}|${agentIds.map(part).join(";")}`;
}

/**
 * A note's launches from the shared directory, recomputed only when they change and only while the app is in front
 * (a card scrolled away is unmounted, so it stops too).
 */
export function useItemLaunches(directory: AgentDirectory, itemId: string, records: readonly LaunchRecord[] | undefined, agents?: readonly LaunchAgent[]): LaunchEntry[] {
  const foreground = useForeground();
  const named = useMemo(() => [...(records ?? []).flatMap(record => record.agentId ? [record.agentId] : []), ...(agents ?? []).map(agent => agent.agentId)], [records, agents]);
  const subscribe = useCallback((listener: () => void) => foreground ? directory.subscribe(listener) : () => undefined, [directory, foreground]);
  const snapshot = () => itemSignature(directory, itemId, named);
  const signature = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => launchEntries(directory, itemId, records, agents), [signature, directory, itemId, records, agents]);
}

type RecordList = { revision: string; records: LaunchRecord[] };
const NO_RECORDS: LaunchRecord[] = [];

/**
 * Launch records for every card on the board, read when the board shows and then only when something says they
 * changed: a launch started here, an agent launched elsewhere appearing in the directory, or (every 4 s) a launch
 * still being created. The server answers `unchanged` for a revision it still has, so a re-read costs a few bytes.
 */
export function useLaunchLinks({ directory, hostId, enabled, open }: { directory: AgentDirectory | undefined; hostId: string; enabled: boolean; open?: (agentId: string) => void }): LaunchLinks | undefined {
  const load = useRpc(launchesRpc), queryClient = useQueryClient(), foreground = useForeground();
  const queryKey = useMemo(() => ["project-notes", "launches", hostId], [hostId]);
  const active = !!directory && enabled && foreground;
  const query = useQuery({
    queryKey, enabled: active, retry: false, staleTime: 10_000, refetchOnWindowFocus: false,
    queryFn: async (): Promise<RecordList> => {
      const before = queryClient.getQueryData<RecordList>(queryKey);
      const update = await load(before ? { revision: before.revision } : {});
      if (!update.unchanged) return { revision: update.revision, records: update.records };
      if (before) return before;
      const full = await load({});
      return full.unchanged ? { revision: full.revision, records: [] } : { revision: full.revision, records: full.records };
    },
    refetchInterval: current => active && current.state.data?.records.some(launchPending) ? 1_500 : false,
  });
  const records = query.data?.records ?? NO_RECORDS;
  const byItem = useMemo(() => {
    const map = new Map<string, LaunchRecord[]>();
    for (const record of records) {
      if (!record.itemId) continue;
      const group = map.get(record.itemId);
      if (group) group.push(record); else map.set(record.itemId, [record]);
    }
    return map;
  }, [records]);
  // An agent launched from another app shows in the directory before this board has its record: read once for it.
  const known = useRef(new Set<string>()), asked = useRef(new Set<string>());
  known.current = new Set(records.map(record => record.launchId));
  useEffect(() => {
    if (!directory || !active) return;
    const check = () => {
      if (!directory.ready()) return;
      const unknown = directory.list().filter(agent => agent.itemId && agent.launchId && !known.current.has(agent.launchId) && !asked.current.has(agent.launchId));
      if (!unknown.length) return;
      for (const agent of unknown) asked.current.add(agent.launchId!);
      void queryClient.invalidateQueries({ queryKey });
    };
    check();
    return directory.subscribe(check);
  }, [directory, active, queryClient, queryKey]);
  return useMemo(() => directory ? { directory, records: (itemId: string) => byItem.get(itemId), open } : undefined, [directory, byItem, open]);
}

/** The status mark: blue rings for work going on, a breathing amber dot while it waits for the user, a hollow ring once ended. */
export function PhaseDot({ theme, phase, size = 8 }: { theme: PluginTheme; phase: LaunchPhase; size?: number }) {
  const tone = PHASE_TONES[phase], color = tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, tone, "mark");
  const dot = <View style={phase === "ended" ? { width: size, height: size, borderRadius: size / 2, borderWidth: 1.5, borderColor: color } : { width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, flexShrink: 0 }}>
    {LIVE_PHASES.has(phase) ? <Ping size={size} color={color} /> : null}
    {phase === "needs" || phase === "check" || phase === "queued" ? <Breathe>{dot}</Breathe> : dot}
  </View>;
}

type WorkspaceBinderProps = { theme: PluginTheme; hostId: string; item: { id: string; projectId: string } | null; open: boolean; compact?: boolean; layer?: ZIndexLayer; onOpenChange: (open: boolean) => void };

/**
 * Links a workspace that already exists to this note. The list comes from Paseo's own workspaces; a workspace already
 * linked elsewhere is refused by the server, so picking one cannot steal another note's session.
 */
export function WorkspaceBinder(props: WorkspaceBinderProps) {
  if (!props.open) return null;
  return <WorkspaceBinderContent {...props} />;
}

function WorkspaceBinderContent({ theme, hostId, item, open, compact = false, layer = "POPOVER", onOpenChange }: WorkspaceBinderProps) {
  const list = useRpc(bindableWorkspacesRpc), bind = useRpc(bindWorkspaceRpc), queryClient = useQueryClient(), toast = useToast();
  const [search, setSearch] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    setSearch("");
    setError(null);
    setBusy(false);
  }, [open, item?.id]);
  const query = useQuery({ queryKey: ["project-notes", "bindable-workspaces", hostId], queryFn: () => list({}), enabled: open && !!item, staleTime: 10_000, refetchOnWindowFocus: false, retry: false });
  const needle = search.trim().toLowerCase();
  const rows = (query.data?.workspaces ?? []).filter(workspace => !needle || `${workspace.title ?? ""} ${workspace.name} ${workspace.projectName ?? ""} ${workspace.agentTitle ?? ""} ${workspace.directory ?? ""}`.toLowerCase().includes(needle)).slice(0, 100);
  const link = async (workspace: BindableWorkspace) => {
    if (!item || busy) return;
    setBusy(true); setError(null);
    try {
      await bind({ itemId: item.id, sourceProjectId: item.projectId, workspaceId: workspace.id });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId, "item", item.id] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, item.id) }),
      ]);
      if (mountedRef.current) {
        toast.show(t("launchStatus.bound"), { variant: "success" });
        onOpenChange(false);
      }
    } catch (failure) { if (mountedRef.current) setError(errorMessage(failure)); }
    finally { if (mountedRef.current) setBusy(false); }
  };
  const { colors } = theme;
  return <AdaptiveModal
    theme={theme}
    title={t("bind.title")}
    open={open}
    onOpenChange={next => { if (!next && busy) return; onOpenChange(next); }}
    layer={layer}
    dismissible={!busy}
    contentContainerStyle={{ padding: space.lg, gap: space.md }}
  >
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{t("bind.hint")}</Text>
      <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("bind.search")} accessibilityLabel={t("bind.search")} grow={false} />
      {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
      {query.isPending ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("bind.loading")}</Text> : null}
      {query.isError ? <Banner theme={theme} tone="danger" message={errorMessage(query.error)} action={{ label: t("bind.retry"), onPress: () => void query.refetch() }} /> : null}
      {!query.isPending && !query.isError && !rows.length ? <View style={{ gap: space.xs, paddingVertical: space.md }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>{t("bind.empty")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("bind.emptyHint")}</Text>
      </View> : null}
      {rows.map(workspace => {
        const displayTitle = resolveSpaceDisplayTitle({
          wsTitle: workspace.title,
          wsName: workspace.name,
          agentTitle: workspace.agentTitle,
          untitledFallback: t("boot.spaceUntitled"),
        });
        const cleanAgentTitle = sanitizeDisplayTitle(workspace.agentTitle, { allowPlaceholder: true });
        const secondaryAgentTitle = cleanAgentTitle && cleanAgentTitle !== displayTitle ? cleanAgentTitle : null;
        const cleanProjectName = sanitizeDisplayTitle(workspace.projectName, { allowPlaceholder: true });
        const metaLine = [cleanProjectName, secondaryAgentTitle, workspace.provider, workspaceStatusLabel(workspace.status)].filter(Boolean).join(t("ui.metaSeparator"));
        return <Pressable key={workspace.id} accessibilityRole="button" accessibilityLabel={t("bind.linkTo", { title: displayTitle })} disabled={busy}
          onPress={() => void link(workspace)}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            return [{ width: "100%", alignSelf: "stretch", minHeight: compact ? control.compactLg : 44, justifyContent: "center", gap: 2, padding: space.sm + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: hovered ? colors.foregroundMuted : colors.border, backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1, opacity: busy ? 0.6 : 1 }, cardElevation(theme, Boolean(hovered))];
          }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500", textAlign: "left" }}>{displayTitle}</Text>
          {metaLine ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, textAlign: "left" }}>{metaLine}</Text> : null}
          {workspace.directory ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, textAlign: "left" }}>{workspace.directory}</Text> : null}
        </Pressable>;
      })}
  </AdaptiveModal>;
}

const EMPTY_LAUNCH_ENTRIES: LaunchEntry[] = [];

/**
 * Resolves the primary visible launch entry for a card/row chip, applying the same
 * suppression rules as `LaunchChip` so callers can avoid rendering empty badge containers.
 */
export function useVisibleLaunchChip(
  links: LaunchLinks | undefined,
  itemId: string,
  itemStatus?: TaskStatus,
  hasDesign = false,
): LaunchEntry | null {
  const foreground = useForeground();
  const directory = links?.directory;
  const records = links?.records(itemId);
  const named = useMemo(() => (records ?? []).flatMap(record => record.agentId ? [record.agentId] : []), [records]);
  const subscribe = useCallback((listener: () => void) => directory && foreground ? directory.subscribe(listener) : () => undefined, [directory, foreground]);
  const snapshot = () => directory ? itemSignature(directory, itemId, named) : "";
  const signature = useSyncExternalStore(subscribe, snapshot, snapshot);
  const entries = useMemo(() => directory ? launchEntries(directory, itemId, records) : EMPTY_LAUNCH_ENTRIES, [signature, directory, itemId, records]);
  const primary = primaryLaunch(entries);
  if (!primary) return null;
  // Suppress static "ended" noise on completed cards or cards already carrying a design pill.
  if (primary.phase === "ended" && (itemStatus === "done" || hasDesign)) return null;
  return primary;
}

/** Pure presentational launch chip; callers that already computed `primary` via `useVisibleLaunchChip` avoid a second directory subscription. */
export function LaunchChipView({ theme, primary, open }: {
  theme: PluginTheme; primary: LaunchEntry | null; open?: (agentId: string) => void;
}) {
  if (!primary) return null;
  const tone = PHASE_TONES[primary.phase], muted = theme.colors.foregroundMuted;
  const label = phaseLabel(primary.phase);
  const openable = !!(primary.agentId && open && primary.phase !== "ended");
  const quietEnded = primary.phase === "ended";
  const body = <>
    <PhaseDot theme={theme} phase={primary.phase} />
    <Text style={{ ...NO_WRAP_LABEL, color: tone === "neutral" ? muted : toneColor(theme, tone), fontSize: fontSize.meta, lineHeight: 16, fontWeight: quietEnded ? "500" : "600" }}>{label}</Text>
    {openable ? <View style={{ flexShrink: 0 }}><Icon name="ArrowUpRight" size={iconSize.sm} color={muted} /></View> : null}
  </>;
  const frame = {
    flexDirection: "row" as const, alignItems: "center" as const, gap: 5, alignSelf: "flex-start" as const, flexShrink: 0, maxWidth: "100%" as const,
    minHeight: 24, paddingHorizontal: 8, borderRadius: radius.full,
    borderWidth: hairline,
    borderColor: tone === "neutral" ? theme.colors.border : toneColor(theme, tone, "line"),
    backgroundColor: quietEnded ? "transparent" : tone === "neutral" ? theme.colors.surface2 : toneColor(theme, tone, "soft"),
    ...(quietEnded ? { opacity: 0.72 } : {}),
  };
  if (!openable) return <View accessible accessibilityLabel={t("launchStatus.chipLabel", { status: label })} style={frame}>{body}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={t("launchStatus.openAgent", { status: label })} hitSlop={{ top: 6, bottom: 6 }} onPress={() => open!(primary.agentId!)}
    style={state => [frame, hoverable(state).pressed ? { opacity: 0.75 } : null]}>{body}</Pressable>;
}

/**
 * The task card's line for what its launches are doing: a colored dot and the most urgent state (blue running, amber
 * needs you, green done unread, red failed, grey idle or ended), how many more, sub-agents, last activity. Pressing it
 * opens that agent. Nothing shows for a note that never launched.
 */
export function LaunchChip({ theme, links, itemId, itemStatus, hasDesign = false }: {
  theme: PluginTheme; links: LaunchLinks; itemId: string; itemStatus?: TaskStatus; hasDesign?: boolean;
}) {
  const primary = useVisibleLaunchChip(links, itemId, itemStatus, hasDesign);
  return <LaunchChipView theme={theme} primary={primary} open={links.open} />;
}

const LAUNCH_HISTORY_PAGE_SIZE = 20;

/**
 * Every launch of one note, newest first, in its detail: state, agent, sub-agents, when, and 打开. Reads the note's
 * records and its agents (archived ones too) when the detail opens; again every few seconds only while a launch is
 * still being created and the app is in front.
 */
export function LaunchHistory({ theme, links, itemId, hostId, sourceProjectId, repoId = null, compact = false, onNewSession, onBind, onUnbind, onRetry, onAbandon, onOpenSpace, designCount = 0, designSlug = null, designBadgeLabel, onOpenDesign }: { theme: PluginTheme; links: LaunchLinks; itemId: string; hostId: string; sourceProjectId: string; repoId?: string | null; compact?: boolean; onNewSession?: () => void; onBind?: () => void; onUnbind?: (launchId: string) => void; onRetry?: (launchId: string) => void; onAbandon?: (launchId: string) => void; onOpenSpace?: () => void; designCount?: number; designSlug?: string | null; designBadgeLabel?: string; onOpenDesign?: (slug?: string | null) => void }) {
  const load = useRpc(launchesRpc), cancelQueued = useRpc(cancelQueuedRpc), restoreSession = useRpc(restoreLaunchRpc), queryClient = useQueryClient(), foreground = useForeground();
  const readWorkflows = useRpc(workflowsReadRpc), toast = useToast();
  const [cancelling, setCancelling] = useState<string | null>(null), [cancelError, setCancelError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null), [restoring, setRestoring] = useState<string | null>(null), [abandoned, setAbandoned] = useState<ReadonlySet<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  useEffect(() => { setShowAll(false); }, [itemId]);
  const cancel = async (launchId: string) => {
    if (cancelling) return;
    setCancelling(launchId); setCancelError(null);
    try {
      await cancelQueued({ launchId });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId, "item", itemId] }),
      ]);
    } catch (failure) {
      setCancelError(t("launchStatus.cancelFailed", { error: errorMessage(failure) }));
    } finally { setCancelling(null); }
  };
  const query = useQuery({
    queryKey: ["project-notes", "launches", hostId, "item", itemId], queryFn: () => load({ itemId }), enabled: foreground, retry: false, staleTime: 5_000, refetchOnWindowFocus: false,
    refetchInterval: current => { const data = current.state.data; return foreground && data && !data.unchanged && data.records.some(launchPending) ? 4_000 : false; },
  });
  const data = query.data && !query.data.unchanged ? query.data : undefined;
  const entries = useItemLaunches(links.directory, itemId, data?.records ?? links.records(itemId), data?.agents);
  const workflows = useQuery({ queryKey: queryKeys.workflows(hostId, currentLanguage()), queryFn: () => readWorkflows({}), enabled: foreground && entries.length > 0, retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  useMinute(entries.length > 0);
  const sortedVisible = useMemo(
    () => entries.filter(entry => !entry.launchId || !abandoned.has(entry.launchId)).sort(byRecent),
    [entries, abandoned],
  );
  if (!entries.length && !onBind) return null;
  const { colors } = theme;
  const config: WorkflowConfig | null = workflows.data?.config ?? null;
  const retryLaunch = async (launchId: string) => {
    if (retrying) return;
    setRetrying(launchId); setCancelError(null);
    try {
      if (onRetry) onRetry(launchId);
      await query.refetch();
    } catch (failure) {
      setCancelError(t("launchStatus.cancelFailed", { error: errorMessage(failure) }));
    } finally { setRetrying(null); }
  };
  const abandonLaunch = (entry: LaunchEntry) => {
    if (!entry.launchId) return;
    if (onAbandon) { onAbandon(entry.launchId); return; }
    setAbandoned(current => new Set([...current, entry.launchId!]));
  };
  const sessionTitle = (entry: LaunchEntry): string => {
    const title = sanitizeDisplayTitle(entry.title, { allowPlaceholder: true });
    if (title) return title;
    if (config) {
      const stageName = entry.workflowStage ?? null;
      let stageRole: string | null = null;
      if (stageName) {
        for (const workflow of Object.values(config.workflows.items)) {
          const stage = workflow.stages.find(value => value.id === stageName);
          if (stage) { stageRole = stage.role ?? null; break; }
        }
      }
      const kind = stageKind(stageName, stageRole);
      if (kind === "design") return t("taskPages.stageDesign");
      if (kind === "implement") return t("taskPages.stageImplement");
      if (kind === "review") return t("taskPages.stageReview");
      if (stageName) return stageName;
      const workflowName = entry.defId ? config.workflows.items[entry.defId]?.name : null;
      if (workflowName) return workflowName;
    }
    return t("launchStatus.sessionFallback");
  };
  const sessionState = (entry: LaunchEntry): { label: string; tone: Tone } => {
    if (entry.phase === "ended") return { label: entry.archived ? t("launchStatus.sessionArchived") : t("launchStatus.sessionEnded"), tone: "neutral" };
    if (entry.phase === "failed" || entry.phase === "rejected") return { label: phaseLabel(entry.phase), tone: PHASE_TONES[entry.phase] };
    if (entry.phase === "running" || entry.phase === "starting" || entry.phase === "launching") return { label: t("launchStatus.sessionRunning"), tone: "info" };
    return { label: t("launchStatus.sessionWaiting"), tone: entry.phase === "needs" ? "warning" : "neutral" };
  };
  const restoreArchived = async (entry: LaunchEntry) => {
    if (restoring) return;
    setRestoring(entry.key); setCancelError(null);
    try {
      const result = await restoreSession({
        ...(entry.launchId ? { launchId: entry.launchId } : {}),
        ...(entry.agentId ? { agentId: entry.agentId } : {}),
        ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
        sourceProjectId, itemId, projectId: sourceProjectId, ...(repoId ? { repoId } : {}),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId, "item", itemId] }),
      ]);
      toast.show(result.mode === "restored" ? t("launchStatus.restoredToast") : t("launchStatus.restartedToast"), { variant: "success" });
      if (result.agentId) links.open?.(result.agentId);
    } catch (failure) {
      setCancelError(t("launchStatus.restoreFailed", { error: errorMessage(failure) }));
    } finally { setRestoring(null); }
  };
  const displayed = showAll || sortedVisible.length <= LAUNCH_HISTORY_PAGE_SIZE
    ? sortedVisible
    : sortedVisible.slice(0, LAUNCH_HISTORY_PAGE_SIZE);
  const hasMore = !showAll && sortedVisible.length > LAUNCH_HISTORY_PAGE_SIZE;
  const showBindInHeader = Boolean(onBind && (!onOpenSpace || !onNewSession));
  const showBindBelow = Boolean(onBind && onOpenSpace && onNewSession);
  return <View testID="launch-history" style={{ gap: space.sm }}>
    <View testID="launch-history-header" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
        {entries.length ? t("launchStatus.historyTitle", { count: entries.length }) : t("launchStatus.workspacesTitle")}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs + 2 }}>
        {onOpenSpace ? <Button theme={theme} label={t("launchStatus.openSpace")} icon="ArrowUpRight" size="sm" compact={compact} variant="secondary" onPress={onOpenSpace} /> : null}
        {showBindInHeader && onBind ? <Button theme={theme} label={t("launchStatus.bind")} icon="Link" size="sm" compact={compact} variant="secondary" onPress={onBind} /> : null}
        {onNewSession ? <Button theme={theme} label={t("launchStatus.newSession")} icon="Plus" size="sm" compact={compact} variant="secondary" onPress={onNewSession} /> : null}
      </View>
    </View>
    {cancelError ? <Banner theme={theme} tone="danger" message={cancelError} onDismiss={() => setCancelError(null)} /> : null}
    {displayed.map(entry => {
      const uncertain = entry.phase === "check";
      const archived = entry.phase === "ended" && Boolean(entry.archived);
      const ended = entry.phase === "ended" || entry.phase === "failed" || entry.phase === "rejected";
      const state = sessionState(entry);
      const openHistory = entry.agentId && links.open ? () => links.open!(entry.agentId!) : undefined;
      const meta = [entry.at ? relativeTime(entry.at) : "", entry.bound ? t("launchStatus.bound") : "",
        entry.children ? t("launchStatus.childrenRunning", { count: entry.children, running: entry.childrenRunning }) : ""].filter(Boolean).join(t("ui.metaSeparator"));
      return <View key={entry.key} style={[{ gap: space.xs, padding: space.sm + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }, cardElevation(theme)]}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
          <Text numberOfLines={1} style={{ flexGrow: 1, flexShrink: 1, minWidth: 120, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{sessionTitle(entry)}</Text>
          <Badge theme={theme} label={state.label} tone={state.tone} />
        </View>
        {meta ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{meta}</Text> : null}
        {entry.phase === "queued" ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("launchStatus.waitingIdle")}</Text> : null}
        {entry.error ? <Text selectable numberOfLines={3} style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{entry.error}</Text> : null}
        {uncertain ? <Banner theme={theme} tone="warning" message={t("launchStatus.uncertainHint")} /> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2, paddingTop: space.xs }}>
          {uncertain && entry.launchId ? <Button theme={theme} label={t("launchStatus.uncertainRetry")} icon="RefreshCw" size="sm" compact={compact} variant="secondary" busy={retrying === entry.launchId} disabled={retrying !== null} onPress={() => void retryLaunch(entry.launchId!)} /> : null}
          {uncertain ? <Button theme={theme} label={t("launchStatus.uncertainAbandon")} size="sm" compact={compact} variant="secondary" onPress={() => abandonLaunch(entry)} /> : null}
          {!uncertain && entry.phase === "queued" && entry.launchId ? <Button theme={theme} label={t("launchStatus.cancelQueued")} icon="X" size="sm" compact={compact} variant="secondary" busy={cancelling === entry.launchId} disabled={cancelling !== null} onPress={() => void cancel(entry.launchId!)} /> : null}
          {!uncertain && entry.phase !== "queued" ? (archived
            ? <Button theme={theme} label={restoring === entry.key ? t("launchStatus.restoring") : t("launchStatus.restore")} icon="RotateCcw" size="sm" compact={compact} variant="secondary" busy={restoring === entry.key} disabled={restoring !== null} onPress={() => void restoreArchived(entry)} />
            : ended
              ? (onNewSession ? <Button theme={theme} label={t("launchStatus.restart")} icon="RotateCcw" size="sm" compact={compact} variant="secondary" onPress={onNewSession} /> : null)
              : (openHistory ? <Button theme={theme} label={t("launchStatus.openSession")} icon="ArrowUpRight" size="sm" compact={compact} variant="secondary" accessibilityLabel={t("launchStatus.openAgent", { status: phaseLabel(entry.phase) })} onPress={openHistory} /> : null)) : null}
          {designCount > 0 && onOpenDesign ? <Button theme={theme} label={designBadgeLabel ?? t("launchStatus.design")} icon="Palette" size="sm" compact={compact} variant="secondary"
            accessibilityLabel={designCount > 1 ? t("launchStatus.designMultiple", { count: designCount }) : designBadgeLabel ?? t("launchStatus.design")}
            onPress={() => onOpenDesign(designSlug ?? null)} /> : null}
          {archived && openHistory ? <Button theme={theme} label={t("launchStatus.view")} icon="ArrowUpRight" size="sm" compact={compact} variant="secondary" onPress={openHistory} /> : null}
          {ended && !archived && openHistory ? <Button theme={theme} label={t("launchStatus.viewConversation")} icon="ArrowUpRight" size="sm" compact={compact} variant="secondary" onPress={openHistory} /> : null}
          {entry.launchId && onUnbind ? <Button theme={theme} label={t("launchStatus.unbind")} size="sm" compact={compact} variant="ghost" onPress={() => onUnbind(entry.launchId!)} /> : null}
        </View>
      </View>;
    })}
    {hasMore ? (
      <View style={{ alignSelf: "flex-start" }}>
        <Button
          theme={theme}
          testID="launch-history-expand-all"
          label={t("launchStatus.expandAllHistory", { count: sortedVisible.length })}
          icon="ChevronDown"
          size="sm"
          compact={compact}
          variant="ghost"
          onPress={() => setShowAll(true)}
        />
      </View>
    ) : null}
    {showBindBelow && onBind ? (
      <View style={{ alignSelf: "flex-start" }}>
        <Button theme={theme} label={t("launchStatus.bind")} icon="Link" size="sm" compact={compact} variant="secondary" onPress={onBind} />
      </View>
    ) : null}
  </View>;
}
