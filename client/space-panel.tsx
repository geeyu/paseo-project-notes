import { t } from "../shared/text";
import { currentLanguage } from "../shared/i18n";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { cancelQueuedRpc } from "../shared/launch";
import { projectsRpc } from "../shared/board";
import { readTaxonomyRpc } from "../shared/taxonomy";
import { closeSpaceRpc, spacePanelRpc, type SpaceEntry, type SpaceLogEntry, type SpacePage, type SpacePanelSpace } from "../shared/spaces";
import { workflowsReadRpc, type SpaceConfig } from "../shared/workflows";
import { Banner, Button, Chip, Divider, Spacer, fontSize, hairline, radius, relativeTime, space, toneColor, type Tone } from "./kit";

export interface SpacePanelTarget { key?: string; workspaceId?: string }

/** Reads `spacePanelRpc` for the open Space panel and the note cards' Space tags. */
export function useSpacePanelQuery(hostId: string, enabled: boolean, target?: SpacePanelTarget) {
  const load = useRpc(spacePanelRpc);
  const key = target?.key ?? "", workspaceId = target?.workspaceId ?? "";
  return useQuery({
    queryKey: ["project-notes", "space-panel", hostId, key, workspaceId],
    queryFn: () => load({ ...(key ? { key } : {}), ...(workspaceId ? { workspaceId } : {}) }),
    enabled, retry: false, staleTime: 5_000, refetchOnWindowFocus: false,
  });
}

/** The Space policy (`space.mode` / `isolation` / `concurrent`) used by bindings and the panel. */
export function useSpaceConfig(hostId: string, enabled = true): SpaceConfig | null {
  const read = useRpc(workflowsReadRpc);
  const query = useQuery({ queryKey: ["project-notes", "workflows", currentLanguage()], queryFn: () => read({}), enabled, retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  return query.data?.config.space ?? null;
}

/** `pool:<id>` / `repo:<id>` under the configured mode; null when Space is per-task. */
export function spaceKeyForNote(mode: SpaceConfig["mode"], note: { poolId?: string | null; projectId?: string | null; repoId?: string | null }): string | null {
  if (mode === "per-task") return null;
  if (mode === "per-pool") { const poolId = note.poolId ?? note.projectId; return poolId ? `pool:${poolId}` : null; }
  const repoId = note.repoId ?? note.projectId;
  return repoId ? `repo:${repoId}` : null;
}

/** The Space a note belongs to: bound key first, then the Space that already holds one of its pages. */
export function spaceOfNote(spaces: readonly SpacePanelSpace[], mode: SpaceConfig["mode"], note: { id: string; poolId?: string | null; projectId?: string | null; repoId?: string | null }): SpacePanelSpace | undefined {
  const key = spaceKeyForNote(mode, note);
  return (key ? spaces.find(space => space.entry.key === key) : undefined)
    ?? spaces.find(space => space.pages.some(page => page.itemId === note.id) || space.tasks.some(task => task.itemId === note.id));
}

export type PagePhase = "running" | "queued" | "failed" | "waiting" | "idle" | "archived" | "ended";

/** One page's visible state from its live directory status and the launch record. */
export function pagePhase(page: SpacePage): PagePhase {
  if (page.stage === "queued" || page.queued) return "queued";
  if (page.archivedAt) return "archived";
  if (page.liveStatus === "running" || page.liveStatus === "initializing") return "running";
  if (page.liveStatus === "error" || page.stage === "rejected") return "failed";
  if (page.liveStatus === "closed") return "ended";
  if (page.liveStatus === "idle" || page.liveStatus === "done") return "idle";
  if (page.stage === "started") return "idle";
  return "waiting";
}

const PHASE_LABEL: Record<PagePhase, () => string> = {
  running: () => t("spacePanelUi.phaseRunning"),
  queued: () => t("spacePanelUi.phaseQueued"),
  failed: () => t("spacePanelUi.phaseFailed"),
  waiting: () => t("spacePanelUi.phaseWaiting"),
  idle: () => t("spacePanelUi.phaseIdle"),
  archived: () => t("spacePanelUi.phaseArchived"),
  ended: () => t("spacePanelUi.phaseEnded"),
};
const PHASE_TONE: Record<PagePhase, Tone> = { running: "info", queued: "warning", failed: "danger", waiting: "violet", idle: "neutral", archived: "neutral", ended: "neutral" };

/** The page's role: design stages are the ones that read / write the design canvas. */
export function pageRole(page: Pick<SpacePage, "workflowStage" | "defId" | "bound">): "design" | "implement" | "page" {
  if (page.bound) return "page";
  const label = `${page.workflowStage ?? ""} ${page.defId ?? ""}`.toLowerCase();
  if (label.includes("design")) return "design";
  if (label.includes("implement") || label.includes("run") || label.includes("direct")) return "implement";
  return "page";
}
export function pageRoleLabel(page: Pick<SpacePage, "workflowStage" | "defId" | "bound">): string {
  const role = pageRole(page);
  return role === "design" ? t("spacePanelUi.roleDesign") : role === "implement" ? t("spacePanelUi.roleImplement") : t("spacePanelUi.rolePage");
}

/** The card pill for a note's most important page: running > queued > failed > waiting > idle. */
export function notePagePill(space: SpacePanelSpace | undefined, itemId: string): { stage: string; status: string; queuedPosition?: number } | null {
  const pages = space?.pages.filter(page => page.itemId === itemId) ?? [];
  if (!pages.length) return null;
  const rank: Record<PagePhase, number> = { running: 0, queued: 1, failed: 2, waiting: 3, idle: 4, ended: 5, archived: 6 };
  const ranked = pages.map(page => ({ page, phase: pagePhase(page) })).sort((a, b) => rank[a.phase] - rank[b.phase] || (b.page.at ?? "").localeCompare(a.page.at ?? ""));
  const best = ranked[0]!;
  const queuedPages = (space?.pages ?? []).filter(page => pagePhase(page) === "queued").sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  const queuedAt = best.phase === "queued" ? queuedPages.findIndex(page => page.launchId === best.page.launchId) + 1 : 0;
  return { stage: pageRoleLabel(best.page), status: best.phase === "queued" ? "queued" : best.phase, ...(queuedAt > 0 ? { queuedPosition: queuedAt } : {}) };
}

/** Archive log reason labels; `tasks-finished` is the automatic task-linked reason. */
export function spaceLogReason(reason: string): string {
  switch (reason) {
    case "tasks-finished": return t("spacePanelUi.reasonTasksFinished");
    case "manual-close": return t("spacePanelUi.reasonManualClose");
    case "pool-deleted": return t("spacePanelUi.reasonPoolDeleted");
    case "repo-unbound": return t("spacePanelUi.reasonRepoUnbound");
    default: return t("spacePanelUi.reasonOther");
  }
}

/** Space mode labels for the policy (`space.mode`). */
export function spaceModeLabel(mode: SpaceConfig["mode"] | null | undefined): string {
  switch (mode) {
    case "per-pool": return t("spacePanelUi.modePerPool");
    case "per-repo": return t("spacePanelUi.modePerRepo");
    case "per-task": return t("spacePanelUi.modePerTask");
    default: return t("spacePanelUi.modeUnknown");
  }
}

/** Isolation labels for a Space entry. */
export function spaceIsolationLabel(isolation: SpaceEntry["isolation"] | null | undefined): string {
  return isolation === "worktree" ? t("spacePanelUi.isolationWorktree") : t("spacePanelUi.isolationLocal");
}

function PageRow({ theme, page, queuedPosition, onOpenSession, onOpenDesign, onCancel }: {
  theme: PluginTheme; page: SpacePage; queuedPosition?: number;
  onOpenSession?: (page: SpacePage) => void; onOpenDesign?: (page: SpacePage) => void; onCancel?: (page: SpacePage) => void;
}) {
  const { colors } = theme, phase = pagePhase(page), tone = PHASE_TONE[phase], role = pageRole(page);
  const label = phase === "queued" && queuedPosition ? `${PHASE_LABEL[phase]()} #${queuedPosition}` : PHASE_LABEL[phase]();
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: colors.surface1 }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", minWidth: 34 }}>{pageRoleLabel(page)}</Text>
    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>
      {[page.at ? relativeTime(page.at) : null, page.error].filter(Boolean).join(t("ui.metaSeparator"))}
    </Text>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: space.sm, paddingVertical: 2, borderRadius: radius.full,
      borderWidth: hairline, borderColor: tone === "neutral" ? colors.border : toneColor(theme, tone, "line"), backgroundColor: tone === "neutral" ? colors.surface2 : toneColor(theme, tone, "soft") }}>
      <Text style={{ color: tone === "neutral" ? colors.foregroundMuted : toneColor(theme, tone), fontSize: fontSize.meta, fontWeight: "600" }}>{label}</Text>
    </View>
    {phase === "queued" && onCancel ? <Button theme={theme} label={t("spacePanelUi.cancelQueued")} size="sm" variant="ghost" onPress={() => onCancel(page)} /> : null}
    {role === "design" && onOpenDesign ? <Button theme={theme} label={t("spacePanelUi.openDesign")} size="sm" variant="ghost" disabled={!page.itemId} onPress={() => onOpenDesign(page)} /> : null}
    {page.agentId && onOpenSession ? <Button theme={theme} label={t("spacePanelUi.openSession")} size="sm" variant="ghost" onPress={() => onOpenSession(page)} /> : null}
  </View>;
}

/**
 * The Space panel (▢ / a card's Space tag): everything running in each Space grouped by task, its concurrency budget
 * and binding, and the confirmed 「关闭 Space」 action. One data source: `spacePanelRpc` + the shared archive log.
 */
export function SpacePanel({ theme, hostId, open, onClose, initialKey, initialWorkspaceId, onOpenTask, onOpenSpace, onOpenSession, onOpenDesign }: {
  theme: PluginTheme; hostId?: string; open: boolean; onClose: () => void;
  initialKey?: string | null; initialWorkspaceId?: string | null;
  onOpenTask?: (itemId: string) => void;
  onOpenSpace?: (workspaceId: string) => void;
  onOpenSession?: (agentId: string) => void;
  onOpenDesign?: (itemId: string) => void;
}) {
  const { colors } = theme;
  const toast = useToast(), queryClient = useQueryClient();
  const target: SpacePanelTarget | undefined = initialKey ? { key: initialKey } : initialWorkspaceId ? { workspaceId: initialWorkspaceId } : undefined;
  const panel = useSpacePanelQuery(hostId ?? "", open, target);
  const config = useSpaceConfig(hostId ?? "", open);
  const loadTaxonomy = useRpc(readTaxonomyRpc), loadProjects = useRpc(projectsRpc);
  const taxonomy = useQuery({ queryKey: ["project-notes", "taxonomy", hostId ?? ""], queryFn: () => loadTaxonomy({}), enabled: open, retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const projects = useQuery({ queryKey: ["project-notes", "projects", hostId ?? ""], queryFn: () => loadProjects({}), enabled: open, retry: false, staleTime: 30_000, refetchOnWindowFocus: false });
  const [selectedKey, setSelectedKey] = useState<string | null>(initialKey ?? null);
  const [closing, setClosing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelQueued = useRpc(cancelQueuedRpc), closeSpace = useRpc(closeSpaceRpc);
  const spaces = panel.data?.spaces ?? [];
  const log = panel.data?.log ?? [];
  const selected = spaces.find(space => space.entry.key === selectedKey) ?? spaces[0] ?? null;
  const concurrent = config?.concurrent ?? 1;
  const poolNames = useMemo(() => new Map((taxonomy.data?.pools ?? []).map(pool => [pool.id, pool.name])), [taxonomy.data]);
  const projectNames = useMemo(() => new Map((projects.data?.projects ?? []).map(project => [project.id, project.name])), [projects.data]);
  const targetLabel = (key: string): string => {
    if (key.startsWith("pool:")) {
      const id = key.slice("pool:".length);
      return t("spacePanelUi.keyPool", { name: poolNames.get(id) ?? projectNames.get(id) ?? t("spacePanelUi.unknownPool") });
    }
    if (key.startsWith("repo:")) {
      const id = key.slice("repo:".length);
      return t("spacePanelUi.keyRepo", { name: projectNames.get(id) ?? t("spacePanelUi.unknownRepo") });
    }
    return t("spacePanelUi.keyUnknown");
  };
  const spaceTitle = (entry: SpaceEntry) => entry.title || targetLabel(entry.key);

  const invalidate = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: ["project-notes", "space-panel"] }),
    queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId ?? ""] }),
    queryClient.invalidateQueries({ queryKey: ["project-notes", "dashboard"] }),
  ]);

  const cancel = async (page: SpacePage) => {
    setError(null);
    try { await cancelQueued({ launchId: page.launchId }); toast.show(t("spaces.queuedCancelled"), { variant: "success" }); await invalidate(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : t("spacePanelUi.actionFailed")); }
  };
  const closeConfirmed = async (entry: SpaceEntry) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await closeSpace({ key: entry.key });
      setClosing(null);
      toast.show(t("spaces.spaceClosed"), { variant: "success" });
      await invalidate();
    } catch (failure) { setError(failure instanceof Error ? failure.message : t("spacePanelUi.actionFailed")); }
    finally { setBusy(false); }
  };

  // Running first, then queued (oldest first, numbered), then idle/done/archived tasks.
  const grouped = useMemo(() => {
    if (!selected) return null;
    const queuedOrder = selected.pages.filter(page => pagePhase(page) === "queued").sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
    const queuedIndex = new Map(queuedOrder.map((page, index) => [page.launchId, index + 1]));
    const pagesOf = (itemId: string | null) => selected.pages.filter(page => (page.itemId ?? null) === itemId);
    const taskRows = selected.tasks.map(task => {
      const pages = pagesOf(task.itemId);
      const phaseOf = (page: SpacePage) => pagePhase(page);
      const hasRunning = pages.some(page => phaseOf(page) === "running");
      const hasQueued = pages.some(page => phaseOf(page) === "queued");
      return { task, pages, group: hasRunning ? "running" as const : hasQueued ? "queued" as const : "idle" as const };
    }).sort((a, b) => (a.group === b.group ? 0 : a.group === "running" ? -1 : b.group === "running" ? 1 : a.group === "queued" ? -1 : 1));
    const orphanPages = pagesOf(null);
    const runningCount = selected.pages.filter(page => pagePhase(page) === "running").length;
    const queuedCount = queuedOrder.length;
    const archivedPages = selected.pages.filter(page => page.archivedAt).length;
    return { taskRows, queuedIndex, orphanPages, runningCount, queuedCount, archivedPages };
  }, [selected]);

  const logTitle = (entry: SpaceLogEntry) => `${new Date(entry.at).toLocaleString(currentLanguage())} · ${targetLabel(entry.key)} · ${spaceLogReason(entry.reason)} · ${t("spacePanelUi.archivedPages", { count: entry.archivedPages })}`;

  return <Modal title={t("spacePanelUi.title")} open={open} onOpenChange={value => { if (!value) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Icon name="LayoutGrid" size={16} color={colors.foregroundMuted} />
        <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{selected ? spaceTitle(selected.entry) : t("spacePanelUi.title")}</Text>
        <Button theme={theme} label={t("spacePanelUi.refresh")} icon="RefreshCw" size="sm" variant="ghost" busy={panel.isFetching} onPress={() => void panel.refetch()} />
      </View>
      {spaces.length > 1 && !initialKey && !initialWorkspaceId ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        {spaces.map(space => <Chip key={space.entry.key} theme={theme} label={spaceTitle(space.entry)} selected={selected?.entry.key === space.entry.key}
          tone={space.entry.state === "active" ? "success" : "neutral"} onPress={() => { setSelectedKey(space.entry.key); setClosing(null); }} />)}
      </View> : null}
      {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}
      {panel.isError ? <Banner theme={theme} tone="danger" message={panel.error.message} action={{ label: t("board.retry"), onPress: () => void panel.refetch() }} /> : null}
      {panel.isPending ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("spacePanelUi.loading")}</Text> : null}
      {!panel.isPending && !spaces.length ? <View style={{ gap: space.xs, paddingVertical: space.md }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>{t("spacePanelUi.empty")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("spacePanelUi.emptyHint")}</Text>
      </View> : null}
      {selected && grouped ? <>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          <Chip theme={theme} label={targetLabel(selected.entry.key)} tone={selected.entry.state === "active" ? "success" : "neutral"} selected onPress={() => undefined} />
          <Text style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: fontSize.small }}>
            {[selected.entry.poolId ? (poolNames.get(selected.entry.poolId) ?? projectNames.get(selected.entry.poolId) ?? t("spacePanelUi.unknownPool")) : null, spaceIsolationLabel(selected.entry.isolation)].filter(Boolean).join(t("ui.metaSeparator"))}
          </Text>
          <Spacer />
          {onOpenSpace ? <Button theme={theme} label={t("spacePanelUi.openSpace")} icon="ArrowUpRight" size="sm" onPress={() => onOpenSpace(selected.entry.workspaceId)} /> : null}
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          {[
            { k: t("spacePanelUi.metricRunning"), v: `${grouped.runningCount} / ${concurrent}`, s: t("spacePanelUi.metricRunningHint") },
            { k: t("spacePanelUi.metricQueued"), v: String(grouped.queuedCount), s: t("spacePanelUi.metricQueuedHint") },
            { k: t("spacePanelUi.metricTasks"), v: String(selected.tasks.length), s: t("spacePanelUi.metricTasksHint", { active: selected.activeTasks, done: selected.tasks.length - selected.activeTasks }) },
            { k: t("spacePanelUi.metricPages"), v: String(selected.pages.length), s: t("spacePanelUi.metricPagesHint", { archived: grouped.archivedPages }) },
          ].map(metric => <View key={metric.k} style={{ flexGrow: 1, flexBasis: 150, minWidth: 140, gap: 2, padding: space.sm + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{metric.k}</Text>
            <Text style={{ color: colors.foreground, fontSize: fontSize.heading, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{metric.v}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{metric.s}</Text>
          </View>)}
        </View>
        {(["running", "queued", "idle"] as const).map(group => {
          const rows = grouped.taskRows.filter(row => row.group === group).map(row => row);
          const label = group === "running" ? t("spacePanelUi.groupRunning") : group === "queued" ? t("spacePanelUi.groupQueued") : t("spacePanelUi.groupIdle");
          const count = group === "running" ? grouped.runningCount : group === "queued" ? grouped.queuedCount : selected.tasks.length - grouped.taskRows.filter(row => row.group !== "idle").length;
          if (!rows.length) return null;
          return <View key={group} style={{ gap: space.xs + 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{label}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{t("spacePanelUi.taskCount", { count })}</Text>
            </View>
            {rows.map(({ task, pages }) => <View key={task.itemId} style={{ gap: space.xs, padding: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: task.deleted ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{task.title || t("spacePanelUi.unknownTask")}</Text>
                {task.status ? <Chip theme={theme} label={task.status === "todo" ? t("ui.todo") : task.status === "doing" ? t("ui.doing") : t("ui.done")} onPress={() => undefined} /> : null}
                {task.deleted ? <Chip theme={theme} label={t("spacePanelUi.taskDeleted")} onPress={() => undefined} /> : null}
                {onOpenTask ? <Button theme={theme} label={t("spacePanelUi.openTask")} size="sm" variant="ghost" disabled={task.deleted} onPress={() => { onOpenTask(task.itemId); onClose(); }} /> : null}
              </View>
              {pages.length ? pages.map(page => <PageRow key={page.launchId} theme={theme} page={page} queuedPosition={grouped.queuedIndex.get(page.launchId)}
                onCancel={page => void cancel(page)}
                onOpenSession={onOpenSession ? page => { if (page.agentId) onOpenSession(page.agentId); } : undefined}
                onOpenDesign={onOpenDesign ? page => { if (page.itemId) { onOpenDesign(page.itemId); onClose(); } } : undefined} />) : null}
            </View>)}
          </View>;
        })}
        {grouped.orphanPages.length ? <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("spacePanelUi.orphanPages")}</Text>
          {grouped.orphanPages.map(page => <PageRow key={page.launchId} theme={theme} page={page} queuedPosition={grouped.queuedIndex.get(page.launchId)}
            onCancel={page => void cancel(page)}
            onOpenSession={onOpenSession ? page => { if (page.agentId) onOpenSession(page.agentId); } : undefined} />)}
        </View> : null}
        <Divider theme={theme} />
        <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("spacePanelUi.bindingTitle")}</Text>
          {([
            [t("spacePanelUi.bindingKey"), targetLabel(selected.entry.key)],
            [t("spacePanelUi.bindingMode"), spaceModeLabel(config?.mode)],
            [t("spacePanelUi.bindingIsolation"), spaceIsolationLabel(selected.entry.isolation)],
            [t("spacePanelUi.bindingConcurrent"), String(concurrent)],
            [t("spacePanelUi.bindingWorkspace"), spaceTitle(selected.entry)],
            [t("spacePanelUi.bindingState"), selected.entry.state === "active" ? t("spacePanelUi.stateActive") : t("spacePanelUi.stateArchived")],
          ] as const).map(([k, v]) => <View key={k} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ width: 92, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{k}</Text>
            <Text selectable numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{v}</Text>
          </View>)}
        </View>
        {selected.entry.state === "active" ? <View style={{ gap: space.sm, padding: space.sm + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: toneColor(theme, "warning", "line"), backgroundColor: toneColor(theme, "warning", "soft") }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("spacePanelUi.closeTitle")}</Text>
          {closing === selected.entry.key ? <>
            <Text style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>{t("spacePanelUi.closeConfirmBody", { running: grouped.runningCount, tasks: selected.tasks.length })}</Text>
            {selected.pages.filter(page => pagePhase(page) === "running").map(page => <View key={page.launchId} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, minHeight: 28, borderRadius: radius.sm, backgroundColor: colors.surface1 }}>
              <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600", minWidth: 34 }}>{pageRoleLabel(page)}</Text>
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {selected.tasks.find(task => task.itemId === page.itemId)?.title || t("spacePanelUi.unknownTask")}
              </Text>
            </View>)}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              <Button theme={theme} label={t("spacePanelUi.cancel")} size="sm" disabled={busy} onPress={() => setClosing(null)} />
              <Button theme={theme} label={t("spacePanelUi.closeConfirm")} tone="warning" size="sm" busy={busy} onPress={() => void closeConfirmed(selected.entry)} />
            </View>
          </> : <>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("spacePanelUi.closeHint")}</Text>
            <View style={{ flexDirection: "row" }}>
              <Button theme={theme} label={t("spacePanelUi.closeButton")} tone="warning" size="sm" onPress={() => setClosing(selected.entry.key)} />
            </View>
          </>}
        </View> : null}
        {log.length ? <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("spacePanelUi.logTitle")}</Text>
          {[...log].reverse().slice(0, 5).map((entry, index) => <Text key={`${entry.at}-${index}`} numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{logTitle(entry)}</Text>)}
        </View> : null}
      </> : null}
      <Button theme={theme} label={t("spacePanelUi.close")} onPress={onClose} />
    </Modal.Content>
  </Modal>;
}

