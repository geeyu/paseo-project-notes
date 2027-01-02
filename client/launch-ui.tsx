import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { TaskStatus } from "../shared/board";
import { bindWorkspaceRpc, bindableWorkspacesRpc, cancelQueuedRpc, launchesRpc, restoreLaunchRpc, type BindableWorkspace, type LaunchAgent, type LaunchRecord } from "../shared/launch";
import { resolveSpaceDisplayTitle, sanitizeDisplayTitle } from "../shared/display-labels";
import { stageKind, workflowsReadRpc, type WorkflowConfig } from "../shared/workflows";
import type { AgentDirectory } from "./agent-directory";
import { AdaptiveModal, Badge, Banner, Button, SearchField, cardElevation, control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, relativeTime, space, toneColor, useSurfaceVisible, type Tone } from "./kit";
import { LaunchChipView, PhaseDot, phaseLabel, useItemLaunches, useLaunchLinks, useVisibleLaunchChip, type LaunchLinks } from "./launch-chip";
import { PHASE_TONES, byRecent, launchPending, type LaunchEntry } from "./launch-status";
import type { ZIndexLayer } from "./platform/overlay-portal";
import { queryKeys } from "./queries/keys";
import { useForeground } from "./use-foreground";

export { LaunchChipView, PhaseDot, useItemLaunches, useLaunchLinks, useVisibleLaunchChip, type LaunchLinks };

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
