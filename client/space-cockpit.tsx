import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginWorkspaceLayout, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { projectsRpc, writeBoardRpc, type BoardProject } from "../shared/board";
import { resolveSpaceDisplayTitle, sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import { NO_REPO_ID } from "../shared/launch";
import { reconcileNowRpc, undoTaskTransitionRpc } from "../shared/reconcile";
import { designLibraryListRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { WORKSPACE_META_KEYS, spaceDismissNeedsYouRpc, spaceInboxRpc, spaceSetProjectRpc, type NeedsYouItem, type PagePeekParams, type SpaceInboxDesign, type SpaceInboxEntry, type SpaceInboxSnapshot, type SpaceInboxTask } from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t as translateKey } from "../shared/i18n";
import { t } from "../shared/text";
import { buildWorkTree, flattenWorkTree, type WorkTreeNode } from "../shared/tree";
import type { NotesServices } from "./board-controller";
import { repoOptionsOf } from "./board-selectors";
import type { CallRpc } from "./canvas/types";
import { designStatusBadge } from "./design";
import { useI18n } from "./i18n-client";
import { Badge, Banner, Button, Chip, EmptyState, IconButton, SearchField, StatusDot, fontSize, hairline, radius, relativeTime, space, toneColor, type Tone } from "./kit";
import { openCommitDiffPanel, openDesignCanvas, openFilePanel, openSpaceWorkspace, openTaskPeek, resolveHostId } from "./primitives/host-bridge";
import { ReparentPicker, type NoteItem } from "./primitives/reparent-picker";
import { TaskSnapshotCard, isLocalPathRef } from "./primitives/task-snapshot-card";
import { StatusGlyph, nextTaskStatus, statusLabel } from "./primitives/task-status";
import { invalidateProjectNotesQueries, queryKeys, useHostWorkspaceStateInvalidation } from "./queries/keys";
import { shouldConfirmMarkDone, useTaskMutations } from "./queries/use-task-mutations";
import { TaskCreateSheet, buildSpinoffDraft, type TaskCreateDraft } from "./task-create-sheet";
import { NeedsYouStrip, WORK_TYPE_LABELS, WORK_TYPE_TONES } from "./ui";

type CockpitTab = "space" | "global";
type TaskTreeItem = SpaceInboxTask & { id: string };
interface HostAgentChatProps { agentId: string; hostId?: string; composer?: false | { controls?: "all" | "none"; placeholder?: string } }

export type CockpitNotesServices = NotesServices & {
  openPagePeek?: (workspaceId: string, params: PagePeekParams) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
  getCockpitTabHint?: (workspaceId: string) => { tab: CockpitTab; seq: number; at?: number } | null;
  consumeCockpitTabHint?: (workspaceId: string) => { tab: CockpitTab; seq: number; at?: number } | null;
  subscribeCockpitTab?: (listener: () => void) => () => void;
};
export type SpaceCockpitPanelProps = PluginWorkspacePanelProps & { services?: CockpitNotesServices };

function safeClient<K extends keyof typeof paseoClient>(k: K): (typeof paseoClient)[K] | undefined {
  try { return paseoClient[k]; } catch { return undefined; }
}
function safeUi<K extends keyof typeof paseoUi>(k: K): (typeof paseoUi)[K] | undefined {
  try { return paseoUi[k]; } catch { return undefined; }
}

const EMPTY_DESIGNS: readonly DesignLibraryEntryView[] = [];
const rawUseWorkspace = safeClient("useWorkspace");
const rawUseWorkspaceLayout = safeClient("useWorkspaceLayout");
const rawOpenExternalUrl = safeClient("openExternalUrl");

const useWorkspacePoolId: (workspaceId: string) => string | null = typeof rawUseWorkspace === "function"
  ? wsId => { const val = rawUseWorkspace(wsId, w => w.metadata?.[WORKSPACE_META_KEYS.POOL_ID]); return typeof val === "string" && val.trim() ? val.trim() : null; }
  : () => null;
const useCockpitWorkspaceLayout: (wsId: string) => PluginWorkspaceLayout | null =
  typeof rawUseWorkspaceLayout === "function" ? wsId => rawUseWorkspaceLayout(wsId) : () => null;
const HostAgentChat = safeUi("AgentChat") as ComponentType<HostAgentChatProps> | undefined;
const HostMarkdown = safeUi("Markdown") as ComponentType<paseoUi.MarkdownProps> | undefined;

function spaceDisplayTitle(sp: SpaceInboxEntry): string {
  return resolveSpaceDisplayTitle({
    wsTitle: sp.title,
    taskTitles: sp.linkedTasks.map(l => l.title),
    archived: sp.archived,
    formatMultiTask: (first, count) => t("boot.spaceMultiTaskTitle", { title: first, count }),
    untitledFallback: t("boot.spaceUntitled"),
    archivedFallback: t("boot.spaceArchivedUntitled"),
  });
}

function spaceIndicatorTone(entry: SpaceInboxEntry): Tone {
  if (entry.attention === "error") return "danger";
  if (entry.attention === "permission") return "warning";
  if (entry.agentStatus === "running" || entry.agentStatus === "initializing" || entry.agentStatus === "waiting") return "info";
  return entry.archived ? "neutral" : "success";
}

function lifecycleBadge(input: { lifecycleState?: string | null; openDecisions?: number; needsDevSync?: boolean; activeBaseline?: string | null; workingVersion?: string | null }): { label: string; tone: Tone } {
  const validStates = new Set(["drafting", "in_review", "approved", "implementing", "delivered", "revising"]);
  const state = input.lifecycleState && validStates.has(input.lifecycleState)
    ? (input.lifecycleState as "drafting" | "in_review" | "approved" | "implementing" | "delivered" | "revising")
    : "drafting";
  return designStatusBadge({ branch: null, commit: null, updatedAt: null, lifecycleState: state, openDecisions: input.openDecisions ?? 0, needsDevSync: Boolean(input.needsDevSync), activeBaseline: input.activeBaseline ?? null, workingVersion: input.workingVersion ?? null })
    ?? { label: t("boot.designPillDraft"), tone: "neutral" };
}

function latestSpaceSummary(entry: SpaceInboxEntry): string {
  const byRecency = (a: SpaceInboxTask, b: SpaceInboxTask) => (b.updatedAt || "").localeCompare(a.updatedAt || "");
  const activeWithSummary = entry.linkedTasks.filter(task => task.status !== "done" && task.autoSummary?.trim()).sort(byRecency)[0];
  if (activeWithSummary?.autoSummary?.trim()) return activeWithSummary.autoSummary.trim();
  const anyWithSummary = entry.linkedTasks.filter(task => task.autoSummary?.trim()).sort(byRecency)[0];
  if (anyWithSummary?.autoSummary?.trim()) return anyWithSummary.autoSummary.trim();
  return entry.summaryDigest?.text?.trim() || t("cockpit.inboxNoSummary");
}

function undoMarkerKey(task: Pick<SpaceInboxTask, "itemId" | "lastAutoTransitionAt">): string {
  return `${task.itemId}:${task.lastAutoTransitionAt ?? ""}`;
}

function inboxTaskToNoteItem(task: SpaceInboxTask): NoteItem {
  return {
    id: task.itemId, projectId: task.projectId, kind: "task", title: task.title, body: task.body,
    status: task.status, priority: task.priority, pinned: task.pinned, parentId: task.parentId ?? null,
    poolId: task.poolId ?? null, repoId: task.repoId ?? null, workType: task.workType,
    snapshot: task.snapshot ?? null, autoSummary: task.autoSummary, lastActor: task.lastActor,
    revision: task.revision, createdAt: task.createdAt, updatedAt: task.updatedAt, deletedAt: null,
  };
}

function CockpitActionButton({ theme, compact, label, icon, onPress, variant = "secondary", disabled = false, busy = false, tone, testID }: {
  theme: PluginTheme; compact: boolean; label: string; icon?: string; onPress: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger"; disabled?: boolean; busy?: boolean; tone?: Tone; testID?: string;
}) {
  if (!compact) return <Button theme={theme} testID={testID} label={label} icon={icon} onPress={onPress} variant={variant} size="sm" disabled={disabled} busy={busy} tone={tone} />;
  const { colors } = theme;
  const tint = variant === "danger" ? ("danger" as const) : tone && tone !== "neutral" && variant !== "primary" ? tone : null;
  const bg = variant === "primary" ? colors.accent : tint ? toneColor(theme, tint, "soft") : variant === "secondary" ? colors.surface2 : "transparent";
  const fg = variant === "primary" ? colors.accentForeground : tint ? toneColor(theme, tint, "text") : variant === "ghost" ? colors.foregroundMuted : colors.foreground;
  const inactive = disabled || busy;
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: inactive, busy }} disabled={inactive} onPress={onPress} hitSlop={6}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: bg, borderWidth: tint ? hairline : 0, borderColor: tint ? toneColor(theme, tint, "line") : colors.border, opacity: disabled ? 0.45 : pressed ? 0.8 : 1 })}>
      {busy ? <ActivityIndicator size="small" color={fg} /> : icon ? <Icon name={icon} size={15} color={fg} /> : null}
      <Text numberOfLines={1} style={{ color: fg, fontSize: fontSize.small, fontWeight: variant === "primary" ? "600" : "500" }}>{label}</Text>
    </Pressable>
  );
}

interface SpaceDetailViewProps {
  theme: PluginTheme;
  compact: boolean;
  targetWorkspaceId: string;
  entry: SpaceInboxEntry | null;
  pools: readonly Pool[];
  poolIdOverride: string | null | undefined;
  metaPoolId?: string | null;
  extraDesigns: readonly DesignLibraryEntryView[];
  loading: boolean;
  organizing: boolean;
  busyIds: ReadonlySet<string>;
  poolBusy: boolean;
  undoneTasks: Readonly<Record<string, boolean>>;
  wsLayout: PluginWorkspaceLayout | null;
  onSelectPool: (workspaceId: string, poolId: string | null) => void;
  onOrganize: (workspaceId: string, agentId?: string | null) => void;
  onCreateTask: (workspaceId: string, poolId: string | null) => void;
  onAddSubtask: (workspaceId: string, task: SpaceInboxTask, fallbackPoolId: string | null) => void;
  onSpinoffTask: (task: SpaceInboxTask, fallbackPoolId: string | null) => void;
  onCycleTaskStatus: (task: SpaceInboxTask) => void;
  onReparentTask: (task: SpaceInboxTask, nextParentId: string | null) => void | Promise<void>;
  onUndoTask: (task: SpaceInboxTask) => void;
  onOpenSidePeek: (task: SpaceInboxTask) => void;
  onOpenDesign: (design: { key: string; slug: string; taskIds?: readonly string[]; workspaceId?: string | null; multipleInSpace?: boolean }) => void;
}

/** 100% isomorphic Space detail view shared by Tab 1 (Current Space) and Tab 2 (Drilled-in Space). */
function SpaceDetailView({
  theme, compact, targetWorkspaceId, entry, pools, poolIdOverride, metaPoolId, extraDesigns, loading, organizing,
  busyIds, poolBusy, undoneTasks, wsLayout, onSelectPool, onOrganize, onCreateTask, onAddSubtask, onSpinoffTask,
  onCycleTaskStatus, onReparentTask, onUndoTask, onOpenSidePeek, onOpenDesign,
}: SpaceDetailViewProps) {
  const { colors } = theme;
  const toast = useToast();
  const minTouch = compact ? 44 : 30;

  const [poolMenuOpen, setPoolMenuOpen] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null);
  const [reparentTask, setReparentTask] = useState<SpaceInboxTask | null>(null);
  const [pendingDoneTaskId, setPendingDoneTaskId] = useState<string | null>(null);

  useEffect(() => {
    setPoolMenuOpen(false);
    setExpandedTaskId(null);
    setHighlightedTaskId(null);
    setReparentTask(null);
    setPendingDoneTaskId(null);
  }, [targetWorkspaceId]);

  const effectivePoolId = poolIdOverride !== undefined ? poolIdOverride : (metaPoolId ?? entry?.poolId ?? null);
  const currentPoolName = useMemo(() => {
    const matched = effectivePoolId ? pools.find(p => p.id === effectivePoolId)?.name ?? null : null;
    const rawName = effectivePoolId ? (matched ?? (effectivePoolId === entry?.poolId ? entry?.poolName : null)) : null;
    return sanitizeDisplayTitle(rawName, { allowPlaceholder: true });
  }, [effectivePoolId, pools, entry?.poolId, entry?.poolName]);
  const requiresDoneConfirm = shouldConfirmMarkDone({
    activeSpaceCount: entry && !entry.archived ? 1 : 0,
    hasRunningAgent: entry?.agentStatus === "running" || entry?.agentStatus === "initializing" || entry?.agentStatus === "waiting",
  });

  const mergedDesigns = useMemo<SpaceInboxDesign[]>(() => {
    const byRef = new Map<string, SpaceInboxDesign>();
    for (const d of entry?.linkedDesigns ?? []) byRef.set(`${d.key}/${d.slug}`, d);
    for (const d of extraDesigns) {
      const ref = `${d.key}/${d.slug}`;
      if (byRef.has(ref)) continue;
      if (d.workspaceId !== targetWorkspaceId && !d.workspaceIds?.includes(targetWorkspaceId)) continue;
      byRef.set(ref, { key: d.key, slug: d.slug, title: sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, t("boot.designLabel")), lifecycleState: d.lifecycleState ?? "drafting", openDecisions: d.openDecisions ?? 0, needsDevSync: Boolean(d.needsDevSync), activeBaseline: d.activeBaseline ?? null, workingVersion: d.workingVersion ?? null, taskIds: d.taskIds ?? (d.noteId ? [d.noteId] : []) });
    }
    return [...byRef.values()];
  }, [entry?.linkedDesigns, extraDesigns, targetWorkspaceId]);

  const designTitleByRef = useMemo(() => new Map(mergedDesigns.map(d => [`${d.key}/${d.slug}`, d])), [mergedDesigns]);
  const designTitlesMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of mergedDesigns) {
      const label = sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, "");
      if (!label) continue;
      map.set(`${d.key}/${d.slug}`, label);
      if (d.slug && !map.has(d.slug)) map.set(d.slug, label);
    }
    return map;
  }, [mergedDesigns]);
  const treeItems = useMemo<TaskTreeItem[]>(() => (entry?.linkedTasks ?? []).map(task => ({ ...task, id: task.itemId })), [entry?.linkedTasks]);
  const taskById = useMemo(() => new Map(treeItems.map(item => [item.id, item])), [treeItems]);
  const noteItems = useMemo<NoteItem[]>(() => (entry?.linkedTasks ?? []).map(inboxTaskToNoteItem), [entry?.linkedTasks]);

  // Single O(N) pass: build WorkTree, flatten visible nodes, and precompute previous-sibling & promote-parent maps.
  const { roots, flatNodes, prevSiblingById, promoteParentById } = useMemo(() => {
    const built = buildWorkTree(treeItems);
    const prevSibling = new Map<string, string | null>();
    const promoteParent = new Map<string, string | null>();
    const walk = (nodes: readonly WorkTreeNode<TaskTreeItem>[], parentId: string | null, grandParentId: string | null) => {
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i]!;
        prevSibling.set(node.item.id, i > 0 ? nodes[i - 1]!.item.id : null);
        if (node.item.parentId) promoteParent.set(node.item.id, parentId ? grandParentId : null);
        if (node.children.length > 0) walk(node.children, node.item.id, parentId);
      }
    };
    walk(built, null, null);
    return { roots: built, flatNodes: flattenWorkTree(built, collapsedIds), prevSiblingById: prevSibling, promoteParentById: promoteParent };
  }, [treeItems, collapsedIds]);

  const toggleCollapse = (id: string) => setCollapsedIds(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  const locateTask = (taskId: string) => {
    const toExpand = new Set<string>();
    let cur = taskById.get(taskId)?.parentId ?? null;
    for (let g = 0; cur && g < 64; g += 1) { toExpand.add(cur); cur = taskById.get(cur)?.parentId ?? null; }
    if (toExpand.size > 0) setCollapsedIds(prev => { const next = new Set(prev); for (const id of toExpand) next.delete(id); return next; });
    setExpandedTaskId(taskId);
    setHighlightedTaskId(taskId);
  };

  const openCommitDiff = (sha: string) => {
    if (!openCommitDiffPanel({ wsLayout }, sha)) void copyText(sha).then(() => toast.show(sha.slice(0, 7), { variant: "info" }), () => undefined);
  };

  const openAuthorityRef = (ref: string) => {
    const trimmed = ref.trim();
    if (!trimmed) return;
    if (/^https?:\/\//i.test(trimmed) && typeof rawOpenExternalUrl === "function") { void rawOpenExternalUrl(trimmed).catch(() => undefined); return; }
    if (isLocalPathRef(trimmed) && openFilePanel({ wsLayout }, trimmed)) return;
    void copyText(trimmed).then(() => toast.show(trimmed, { variant: "info" }), () => undefined);
  };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Project Affiliation & Action Bar */}
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        <Pressable testID="cockpit-project-picker" accessibilityRole="button" accessibilityLabel={currentPoolName ?? t("cockpit.projectUnassigned")} accessibilityState={{ expanded: poolMenuOpen }} disabled={poolBusy} onPress={() => setPoolMenuOpen(p => !p)} hitSlop={6}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: minTouch, maxWidth: compact ? "100%" : "54%", paddingHorizontal: space.sm + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: poolMenuOpen ? colors.accent : colors.border, backgroundColor: pressed || poolMenuOpen ? colors.surface2 : colors.surface1 })}>
          <Icon name="FolderKanban" size={13} color={currentPoolName ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{currentPoolName ?? t("cockpit.projectUnassigned")}</Text>
          <Icon name={poolMenuOpen ? "ChevronUp" : "ChevronDown"} size={12} color={colors.foregroundMuted} />
        </Pressable>
        <View style={{ flex: 1 }} />
        <CockpitActionButton testID="cockpit-new-task" theme={theme} compact={compact} label={t("cockpit.newTask")} icon="Plus" variant="secondary" onPress={() => onCreateTask(targetWorkspaceId, effectivePoolId)} />
        <CockpitActionButton testID="cockpit-ai-organize" theme={theme} compact={compact} label={organizing ? t("cockpit.aiOrganizing") : t("cockpit.aiOrganize")} icon="Sparkles" tone="accent" busy={organizing} disabled={organizing} onPress={() => onOrganize(targetWorkspaceId, entry?.agentId)} />
      </View>

      {poolMenuOpen ? (
        <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: 4, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          {[{ id: null as string | null, name: t("cockpit.projectUnassigned"), icon: "CircleDashed" as const }, ...pools.map(p => ({ id: p.id as string | null, name: p.name, icon: "FolderKanban" as const }))].map(opt => {
            const selected = (opt.id === null && !effectivePoolId) || effectivePoolId === opt.id;
            return (
              <Pressable key={opt.id ?? "__unassigned__"} accessibilityRole="button" accessibilityLabel={opt.name} onPress={() => { setPoolMenuOpen(false); onSelectPool(targetWorkspaceId, opt.id); }}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: minTouch, paddingHorizontal: space.sm + 2, borderRadius: radius.md, backgroundColor: pressed ? colors.surface2 : selected ? colors.surface0 : "transparent", borderWidth: selected ? hairline : 0, borderColor: colors.border })}>
                <Icon name={opt.icon} size={14} color={selected && opt.id ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{opt.name}</Text>
                {selected ? <Icon name="Check" size={14} color={toneColor(theme, "accent", "mark")} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.md, gap: space.md, paddingBottom: space.xxl }}>
        {/* Linked Designs */}
        <View style={{ gap: space.xs + 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Palette" size={13} color={toneColor(theme, "accent", "mark")} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.designsSectionTitle")}</Text>
            {mergedDesigns.length > 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{mergedDesigns.length}</Text> : null}
          </View>
          {mergedDesigns.length === 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm + 2, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <Icon name="Palette" size={13} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, flex: 1 }}>{t("cockpit.noLinkedDesigns")}</Text>
            </View>
          ) : (
            <View style={{ gap: space.xs + 2 }}>
              {mergedDesigns.map(design => {
                const stateBadge = lifecycleBadge(design);
                const designTitle = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
                const linkedTasks = design.taskIds.map(id => taskById.get(id)).filter((c): c is TaskTreeItem => Boolean(c));
                return (
                  <View key={`${design.key}/${design.slug}`} style={{ padding: space.sm + 2, gap: space.xs + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{designTitle}</Text>
                      <CockpitActionButton theme={theme} compact={compact} icon="ExternalLink" label={t("cockpit.openCanvas")} tone="accent"
                        onPress={() => onOpenDesign({ key: design.key, slug: design.slug, taskIds: design.taskIds, workspaceId: targetWorkspaceId, multipleInSpace: mergedDesigns.length > 1 })} />
                    </View>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                      <Badge theme={theme} label={stateBadge.label} tone={stateBadge.tone} />
                      {design.openDecisions > 0 ? <Badge theme={theme} icon="Scale" tone="warning" label={t("cockpit.openDecisionsBadge", { count: design.openDecisions })} /> : null}
                      {design.needsDevSync ? <Badge theme={theme} icon="RefreshCw" tone="info" label={t("cockpit.needsDevSyncBadge")} /> : null}
                      {linkedTasks.map(linked => (
                        <Pressable key={linked.itemId} accessibilityRole="button" accessibilityLabel={linked.title} onPress={() => locateTask(linked.itemId)} hitSlop={6}
                          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: compact ? 44 : 22, maxWidth: 180, paddingHorizontal: compact ? 10 : 7, borderRadius: radius.full, borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
                          <Icon name="CornerDownRight" size={11} color={colors.foregroundMuted} />
                          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.meta }}>{linked.title}</Text>
                        </Pressable>
                      ))}
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </View>

        {/* Infinite-Depth WorkNode Task Tree */}
        <View style={{ gap: space.xs + 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="GitFork" size={13} color={toneColor(theme, "info", "mark")} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.tasksTreeTitle")}</Text>
            {treeItems.length > 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{treeItems.length}</Text> : null}
          </View>

          {loading && !entry ? (
            <View style={{ alignItems: "center", paddingVertical: space.xl }}><ActivityIndicator size="small" color={colors.foregroundMuted} /></View>
          ) : roots.length === 0 ? (
            <View style={{ alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.xl, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <View style={{ width: 40, height: 40, borderRadius: radius.lg, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, "accent", "soft") }}>
                <Icon name="GitFork" size={20} color={toneColor(theme, "accent", "mark")} />
              </View>
              <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", textAlign: "center" }}>{t("cockpit.emptyTasksTitle")}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19, textAlign: "center" }}>{t("cockpit.emptyTasksHint")}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, marginTop: space.xs }}>
                <CockpitActionButton theme={theme} compact={compact} icon="Plus" label={t("cockpit.newTask")} variant="primary" onPress={() => onCreateTask(targetWorkspaceId, effectivePoolId)} />
                <CockpitActionButton theme={theme} compact={compact} icon="Sparkles" label={organizing ? t("cockpit.aiOrganizing") : t("cockpit.aiOrganize")} tone="accent" busy={organizing} disabled={organizing} onPress={() => onOrganize(targetWorkspaceId, entry?.agentId)} />
              </View>
            </View>
          ) : (
            <View style={{ gap: 6 }}>
              {flatNodes.map(node => {
                const task = node.item;
                const visualDepth = Math.min(node.depth, 5);
                const indentPx = visualDepth * (compact ? 10 : 14);
                const isCollapsed = collapsedIds.has(task.itemId);
                const isExpanded = expandedTaskId === task.itemId;
                const isHighlighted = highlightedTaskId === task.itemId;
                const taskBusy = busyIds.has(task.itemId);
                const canUndo = Boolean(task.hasUndo) && !undoneTasks[undoMarkerKey(task)];
                const canPromote = promoteParentById.has(task.itemId);
                const demoteTarget = prevSiblingById.get(task.itemId) ?? null;
                const chevronBox = compact ? 24 : 20;
                const statusBox = compact ? 44 : 22;
                const nextStatus = nextTaskStatus(task.status);
                const confirmingDone = pendingDoneTaskId === task.itemId && nextStatus === "done";

                return (
                  <View key={task.itemId} testID={`cockpit-task-node-${task.itemId}`} style={{ paddingLeft: indentPx, position: "relative", minWidth: 0 }}>
                    {visualDepth > 0 ? <View style={{ position: "absolute", left: indentPx - (compact ? 5 : 7), top: 4, bottom: 4, width: 1, backgroundColor: colors.border }} /> : null}
                    <View style={{ borderRadius: radius.md, borderWidth: hairline, borderColor: isHighlighted ? toneColor(theme, "accent", "line") : isExpanded ? colors.accent : colors.border, backgroundColor: isHighlighted ? toneColor(theme, "accent", "soft") : colors.surface1, overflow: "hidden", minWidth: 0 }}>
                      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: compact ? 4 : 6, paddingHorizontal: space.sm, paddingVertical: compact ? space.xs : space.sm, minWidth: 0 }}>
                        {node.children.length > 0 ? (
                          <Pressable accessibilityRole="button" accessibilityLabel={task.title} accessibilityState={{ expanded: !isCollapsed }} onPress={() => toggleCollapse(task.itemId)} hitSlop={compact ? 10 : 8}
                            style={{ minWidth: chevronBox, minHeight: statusBox, width: chevronBox, height: statusBox, alignItems: "center", justifyContent: "center" }}>
                            <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={14} color={colors.foregroundMuted} />
                          </Pressable>
                        ) : <View style={{ width: chevronBox, height: statusBox }} />}

                        <Pressable
                          testID={`cockpit-task-status-${task.itemId}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("cockpit.statusCycleHint", { status: statusLabel(task.status) })}
                          disabled={taskBusy}
                          onPress={() => {
                            if (nextStatus === "done" && requiresDoneConfirm) {
                              setPendingDoneTaskId(prev => (prev === task.itemId ? null : task.itemId));
                              return;
                            }
                            setPendingDoneTaskId(null);
                            onCycleTaskStatus(task);
                          }}
                          hitSlop={compact ? 9 : 8}
                          style={{ minWidth: statusBox, minHeight: statusBox, width: statusBox, height: statusBox, alignItems: "center", justifyContent: "center", opacity: taskBusy ? 0.45 : 1 }}
                        >
                          <StatusGlyph status={task.status} theme={theme} size={16} />
                        </Pressable>

                        <View style={{ flex: 1, minWidth: 0, gap: 5, paddingTop: compact ? 11 : 1, paddingBottom: compact ? 4 : 0 }}>
                          <Pressable accessibilityRole="button" accessibilityLabel={task.title} accessibilityState={{ expanded: isExpanded }}
                            onPress={() => { setExpandedTaskId(prev => (prev === task.itemId ? null : task.itemId)); if (highlightedTaskId === task.itemId) setHighlightedTaskId(null); }}
                            style={{ width: "100%", minWidth: 0, gap: 5 }}>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5, width: "100%", minWidth: 0 }}>
                              <Badge theme={theme} label={WORK_TYPE_LABELS[task.workType ?? "requirement"]} tone={WORK_TYPE_TONES[task.workType ?? "requirement"]} />
                              {node.depth >= 3 ? (
                                <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surface2 }}>
                                  <Text style={{ color: colors.foregroundMuted, fontSize: 10, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{t("cockpit.depthBadge", { depth: node.depth + 1 })}</Text>
                                </View>
                              ) : null}
                              <Text numberOfLines={isExpanded ? 4 : 2} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, color: task.status === "done" ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.small, fontWeight: "600", lineHeight: 19 }}>
                                {task.title}
                              </Text>
                              {node.rollup.totalDescendants > 0 ? (
                                <Badge theme={theme} tone={node.rollup.progressPct === 100 ? "success" : "info"} label={t("cockpit.rollupProgress", { done: node.rollup.doneDescendants, total: node.rollup.totalDescendants, pct: node.rollup.progressPct })} />
                              ) : null}
                            </View>
                            {task.autoSummary?.trim() ? (
                              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 5, width: "100%", minWidth: 0, paddingHorizontal: 7, paddingVertical: 4, borderRadius: radius.sm, backgroundColor: toneColor(theme, "accent", "soft") }}>
                                <Icon name="Sparkles" size={12} color={toneColor(theme, "accent", "mark")} />
                                <Text numberOfLines={isExpanded ? 4 : 2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{task.autoSummary.trim()}</Text>
                              </View>
                            ) : null}
                          </Pressable>

                          {task.designRefs.length > 0 ? (
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                              {task.designRefs.map(ref => {
                                const info = designTitleByRef.get(ref);
                                const [keyPart, slugPart] = ref.split("/", 2);
                                const label = sanitizeDesignLabel({ title: info?.title, ref }, t("boot.designLabel"));
                                return (
                                  <Pressable key={ref} accessibilityRole="button" accessibilityLabel={label}
                                    onPress={e => { e?.stopPropagation?.(); if (keyPart && slugPart) onOpenDesign({ key: keyPart, slug: slugPart, taskIds: [task.itemId], workspaceId: targetWorkspaceId, multipleInSpace: mergedDesigns.length > 1 }); }}
                                    hitSlop={6}
                                    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: compact ? 44 : 20, paddingHorizontal: compact ? 10 : 7, borderRadius: radius.full, borderWidth: hairline, borderColor: toneColor(theme, "accent", "line"), backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
                                    <Icon name="Palette" size={11} color={toneColor(theme, "accent", "mark")} />
                                    <Text numberOfLines={1} style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, maxWidth: 150 }}>{label}</Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          ) : null}
                        </View>
                      </View>

                      {confirmingDone ? (
                        <View
                          testID={`cockpit-confirm-done-${task.itemId}`}
                          style={{
                            paddingHorizontal: space.md,
                            paddingVertical: space.sm,
                            gap: space.xs + 2,
                            borderTopWidth: hairline,
                            borderTopColor: toneColor(theme, "warning", "line"),
                            backgroundColor: toneColor(theme, "warning", "soft"),
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                            <Icon name="TriangleAlert" size={14} color={toneColor(theme, "warning", "mark")} />
                            <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>
                              {t("board.confirmDoneWarning", { title: task.title })}
                            </Text>
                          </View>
                          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.xs + 2 }}>
                            <CockpitActionButton
                              testID={`cockpit-confirm-done-cancel-${task.itemId}`}
                              theme={theme}
                              compact={compact}
                              label={t("board.cancel")}
                              variant="ghost"
                              disabled={taskBusy}
                              onPress={() => setPendingDoneTaskId(null)}
                            />
                            <CockpitActionButton
                              testID={`cockpit-confirm-done-submit-${task.itemId}`}
                              theme={theme}
                              compact={compact}
                              label={t("board.confirmDoneAction")}
                              icon="Check"
                              tone="warning"
                              variant="secondary"
                              disabled={taskBusy}
                              onPress={() => {
                                setPendingDoneTaskId(null);
                                onCycleTaskStatus(task);
                              }}
                            />
                          </View>
                        </View>
                      ) : null}

                      {isExpanded ? (
                        <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.sm, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface0 }}>
                          <TaskSnapshotCard snapshot={task.snapshot} designTitles={designTitlesMap} theme={theme} compact={compact} showHeader={false} onOpenCommit={openCommitDiff} onOpenRef={openAuthorityRef} />
                          {task.body?.trim() ? (
                            <View style={{ gap: 3 }}>
                              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.bodyPreview")}</Text>
                              {typeof HostMarkdown === "function" ? createElement(HostMarkdown, null, task.body.trim().slice(0, 1200)) : (
                                <Text numberOfLines={6} selectable style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>{task.body.trim()}</Text>
                              )}
                            </View>
                          ) : null}
                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingTop: 2 }}>
                            <CockpitActionButton theme={theme} compact={compact} icon="Plus" label={t("cockpit.addSubtask")} variant="secondary" disabled={taskBusy} onPress={() => onAddSubtask(targetWorkspaceId, task, effectivePoolId)} />
                            {canPromote ? <CockpitActionButton theme={theme} compact={compact} icon="ArrowLeftToLine" label={t("cockpit.promoteLevel")} variant="ghost" disabled={taskBusy} onPress={() => { void onReparentTask(task, promoteParentById.get(task.itemId) ?? null); }} /> : null}
                            {demoteTarget ? <CockpitActionButton theme={theme} compact={compact} icon="ArrowRightToLine" label={t("cockpit.demoteLevel")} variant="ghost" disabled={taskBusy} onPress={() => { void onReparentTask(task, demoteTarget); }} /> : null}
                            <CockpitActionButton theme={theme} compact={compact} icon="GitBranch" label={translateKey("reparent.action")} variant="ghost" disabled={taskBusy} onPress={() => setReparentTask(task)} />
                            <CockpitActionButton theme={theme} compact={compact} icon="ArrowUpRight" label={t("cockpit.spinoffToSpace")} tone="info" disabled={taskBusy} onPress={() => onSpinoffTask(task, effectivePoolId)} />
                            <CockpitActionButton theme={theme} compact={compact} icon="PanelRightOpen" label={t("cockpit.sidePeek")} variant="ghost" onPress={() => onOpenSidePeek(task)} />
                            {canUndo ? <CockpitActionButton theme={theme} compact={compact} icon="RotateCcw" label={t("cockpit.undoTransition")} tone="warning" disabled={taskBusy} onPress={() => onUndoTask(task)} /> : null}
                          </View>
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </View>
      </ScrollView>

      {reparentTask ? (
        <ReparentPicker itemId={reparentTask.itemId} currentParentId={reparentTask.parentId ?? null} items={noteItems} pools={pools} theme={theme} open busy={busyIds.has(reparentTask.itemId)}
          onClose={() => setReparentTask(null)} onSelectParent={async nextParentId => { await onReparentTask(reparentTask, nextParentId); setReparentTask(null); }} />
      ) : null}
    </View>
  );
}

/**
 * Right-split Space Cockpit panel (`project-notes`).
 * Strictly 2 isomorphic tabs (`Current Space` | `Global`) backed by TanStack Query + debounced push invalidation.
 */
export function SpaceCockpitPanel({ theme, host, layout, workspaceId, navigation, tab, openScreen, services }: SpaceCockpitPanelProps) {
  useI18n({ full: true });
  const { colors } = theme;
  const minTouch = layout.compact ? 44 : 32;
  const hostId = resolveHostId(host);
  const queryClient = useQueryClient();
  const wsLayout = useCockpitWorkspaceLayout(workspaceId);
  const toast = useToast();

  const readInbox = paseoClient.useRpc(spaceInboxRpc);
  const dismissNeedsYou = paseoClient.useRpc(spaceDismissNeedsYouRpc);
  const setSpaceProject = paseoClient.useRpc(spaceSetProjectRpc);
  const readTaxonomy = paseoClient.useRpc(readTaxonomyRpc);
  const readProjects = paseoClient.useRpc(projectsRpc);
  const writeBoard = paseoClient.useRpc(writeBoardRpc);
  const reconcileNow = paseoClient.useRpc(reconcileNowRpc);
  const undoTaskTransition = paseoClient.useRpc(undoTaskTransitionRpc);
  const listDesigns = paseoClient.useRpc(designLibraryListRpc);

  const metaPoolId = useWorkspacePoolId(workspaceId);

  const [activeTab, setActiveTab] = useState<CockpitTab>("space");
  const [poolOverrides, setPoolOverrides] = useState<Record<string, string | null | undefined>>({});
  const [poolBusyWs, setPoolBusyWs] = useState<string | null>(null);
  const [organizing, setOrganizing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undoneTasks, setUndoneTasks] = useState<Record<string, boolean>>({});
  const [poolFilter, setPoolFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [showEmbeddedChat, setShowEmbeddedChat] = useState(false);
  const [sheet, setSheet] = useState<{ open: boolean; mode: "create" | "subtask" | "spinoff"; workspaceId: string | null; draft?: TaskCreateDraft }>({ open: false, mode: "create", workspaceId });

  const mountedRef = useRef(true);
  const lastHintSeqRef = useRef(0);
  const cyclingIdsRef = useRef(new Set<string>());
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  useEffect(() => {
    const checkHint = () => {
      const hint = services?.consumeCockpitTabHint
        ? services.consumeCockpitTabHint(workspaceId)
        : services?.getCockpitTabHint?.(workspaceId);
      if (!hint) return;
      if (typeof hint.at === "number" && Date.now() - hint.at > 15_000) return;
      if (hint.seq > lastHintSeqRef.current) {
        lastHintSeqRef.current = hint.seq;
        setActiveTab(hint.tab);
        if (hint.tab === "space") setSelectedSpaceId(null);
      }
    };
    checkHint();
    return services?.subscribeCockpitTab?.(checkHint);
  }, [services, workspaceId]);

  const inboxQuery = useQuery({ queryKey: queryKeys.spaceInbox(hostId), queryFn: () => readInbox({}), staleTime: 10_000, refetchOnWindowFocus: false, retry: false });
  const taxonomyQuery = useQuery({ queryKey: queryKeys.taxonomy(hostId), queryFn: () => readTaxonomy({}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })), staleTime: 30_000, refetchOnWindowFocus: false, retry: false });
  const projectsQuery = useQuery({ queryKey: ["project-notes", "projects", hostId], queryFn: () => readProjects({}).catch(() => ({ projects: [] as BoardProject[] })), staleTime: 30_000, refetchOnWindowFocus: false, retry: false });
  const designsQuery = useQuery({ queryKey: queryKeys.designs(hostId, `workspace:${workspaceId}`), queryFn: () => listDesigns({ filter: "designs", workspaceId }).catch(() => ({ designs: [] as DesignLibraryEntryView[] })), staleTime: 15_000, refetchOnWindowFocus: false, retry: false });

  useHostWorkspaceStateInvalidation({ queryClient, hostId, workspaceId: "*", debounceMs: 250 });

  const callMutationRpc = useMemo<CallRpc>(() => ((contract, input) => {
    if (contract.name === writeBoardRpc.name) return writeBoard(input as never) as Promise<never>;
    if (contract.name === undoTaskTransitionRpc.name) return undoTaskTransition(input as never) as Promise<never>;
    return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
  }) as CallRpc, [writeBoard, undoTaskTransition]);

  const mutations = useTaskMutations({ callRpc: callMutationRpc, queryClient, hostId, onMutated: () => setError(null), onError: setError });

  const inbox = inboxQuery.data ?? null;
  const pools = taxonomyQuery.data?.pools ?? [];
  const hostDesigns = useMemo(() => (designsQuery.data?.designs ?? []).filter(d => d.kind !== "report" && d.key !== "reports"), [designsQuery.data?.designs]);
  const repos = useMemo(() => repoOptionsOf(projectsQuery.data?.projects ?? []), [projectsQuery.data?.projects]);

  const currentSpaceEntry = useMemo(() => inbox?.spaces.find(e => e.workspaceId === workspaceId) ?? null, [inbox, workspaceId]);
  const selectedSpaceEntry = useMemo(() => (selectedSpaceId ? inbox?.spaces.find(e => e.workspaceId === selectedSpaceId) ?? null : null), [inbox, selectedSpaceId]);

  const needsYouCount = inbox?.totals.needsYouCount ?? 0;
  const activeSpacesCount = useMemo(() => (inbox?.spaces ?? []).filter(s => !s.archived).length, [inbox]);
  const currentActiveTaskCount = useMemo(() => (currentSpaceEntry?.linkedTasks ?? []).filter(task => task.status !== "done").length, [currentSpaceEntry]);

  const { setTitle } = tab ?? {};
  useEffect(() => {
    if (typeof setTitle !== "function") return;
    setTitle(needsYouCount > 0 ? t("boot.headerHubNeeds", { count: needsYouCount }) : currentActiveTaskCount > 0 ? t("boot.headerHubLabel", { count: currentActiveTaskCount }) : t("boot.headerHubTitle"));
  }, [setTitle, needsYouCount, currentActiveTaskCount]);

  const workspaceAgentId = useMemo(() => {
    if (currentSpaceEntry?.agentId) return currentSpaceEntry.agentId;
    return services?.directory.ready() ? services.directory.list().find(a => a.workspaceId === workspaceId)?.id ?? null : null;
  }, [currentSpaceEntry, services, workspaceId]);

  const handleSelectPool = useCallback(async (targetWsId: string, poolId: string | null) => {
    setPoolOverrides(prev => ({ ...prev, [targetWsId]: poolId }));
    setPoolBusyWs(targetWsId);
    setError(null);
    try {
      await setSpaceProject({ workspaceId: targetWsId, poolId, migrateSpaceTasks: true });
      if (!mountedRef.current) return;
      toast.show(t("cockpit.projectSwitched"), { variant: "success" });
      await invalidateProjectNotesQueries(queryClient, hostId);
      await inboxQuery.refetch();
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      if (mountedRef.current) {
        setPoolOverrides(prev => { if (!(targetWsId in prev)) return prev; const next = { ...prev }; delete next[targetWsId]; return next; });
        setPoolBusyWs(cur => (cur === targetWsId ? null : cur));
      }
    }
  }, [setSpaceProject, toast, queryClient, hostId, inboxQuery]);

  const handleOrganize = useCallback(async (targetWsId: string, targetAgentId?: string | null) => {
    if (organizing) return;
    setOrganizing(true);
    setError(null);
    try {
      const res = await reconcileNow({ scope: "workspace", workspaceId: targetWsId, ...(targetAgentId ? { agentId: targetAgentId } : {}), dryRun: false });
      if (!mountedRef.current) return;
      if (res.aiStatus === "unavailable" || res.aiStatus === "failed") {
        toast.show(t("cockpit.aiUnavailable", { error: res.error || res.skippedReason || t("board.operationFailed") }), { variant: "warning" });
      } else {
        toast.show(t("boot.summaryDone"), { variant: "success" });
      }
      await invalidateProjectNotesQueries(queryClient, hostId, { includeDesigns: true });
    } catch (err) {
      if (mountedRef.current) { const msg = err instanceof Error ? err.message : t("board.operationFailed"); toast.error(msg); setError(msg); }
    } finally {
      if (mountedRef.current) setOrganizing(false);
    }
  }, [organizing, reconcileNow, toast, queryClient, hostId]);

  const handleCycleTaskStatus = useCallback(async (task: SpaceInboxTask) => {
    if (mutations.busyIds.has(task.itemId) || cyclingIdsRef.current.has(task.itemId)) return;
    cyclingIdsRef.current.add(task.itemId);
    const inboxKey = queryKeys.spaceInbox(hostId);
    const previous = queryClient.getQueryData<SpaceInboxSnapshot>(inboxKey);
    const nextStatus = nextTaskStatus(task.status);
    queryClient.setQueryData<SpaceInboxSnapshot>(inboxKey, prev => prev ? {
      ...prev,
      spaces: prev.spaces.map(sp => ({ ...sp, linkedTasks: sp.linkedTasks.map(item => (item.itemId === task.itemId ? { ...item, status: nextStatus } : item)) })),
    } : prev);
    try {
      const updated = await mutations.cycleStatus({ id: task.itemId, projectId: task.projectId, revision: task.revision, status: task.status });
      if (!updated) {
        if (previous !== undefined) queryClient.setQueryData<SpaceInboxSnapshot>(inboxKey, previous);
        void queryClient.invalidateQueries({ queryKey: inboxKey });
      }
    } finally {
      cyclingIdsRef.current.delete(task.itemId);
    }
  }, [queryClient, hostId, mutations]);

  const handleReparentTask = useCallback(async (task: SpaceInboxTask, nextParentId: string | null) => {
    await mutations.reparent({ id: task.itemId, projectId: task.projectId, revision: task.revision, parentId: task.parentId ?? null }, nextParentId);
  }, [mutations]);

  const handleUndoTask = useCallback(async (task: SpaceInboxTask) => {
    const res = await mutations.undoAutoTransition({ id: task.itemId, projectId: task.projectId });
    if (res && mountedRef.current) {
      setUndoneTasks(prev => ({ ...prev, [undoMarkerKey(task)]: true }));
      toast.show(t("cockpit.undoAutoSuccess"), { variant: "success" });
    }
  }, [mutations, toast]);

  const handleDismissNeedsYou = useCallback(async (designRefs: string[]) => {
    if (!designRefs.length) return;
    const refSet = new Set(designRefs);
    queryClient.setQueryData<SpaceInboxSnapshot>(queryKeys.spaceInbox(hostId), prev => {
      if (!prev) return prev;
      const nextNeeds = prev.needsYou.filter(item => !(item.designKey && item.designSlug && refSet.has(`${item.designKey}/${item.designSlug}`)));
      return { ...prev, needsYou: nextNeeds, totals: { ...prev.totals, needsYouCount: nextNeeds.length } };
    });
    try {
      await dismissNeedsYou({ designRefs });
      if (mountedRef.current) {
        toast.show(t("cockpit.needsYouDismissed"), { variant: "success" });
        await invalidateProjectNotesQueries(queryClient, hostId, { includeDesigns: true });
      }
    } catch (err) {
      if (mountedRef.current) { setError(err instanceof Error ? err.message : t("board.operationFailed")); void inboxQuery.refetch(); }
    }
  }, [dismissNeedsYou, toast, queryClient, hostId, inboxQuery]);

  const openTargetSpace = useCallback((entry: { workspaceId?: string | null; agentId?: string | null }) => {
    if (entry.workspaceId) openSpaceWorkspace({ navigation, services, openScreen }, entry.workspaceId, { agentId: entry.agentId });
    else openScreen({ screenId: "notes" });
  }, [navigation, services, openScreen]);

  const openDesignTarget = useCallback((design: { key: string; slug: string; taskIds?: readonly string[]; workspaceId?: string | null; multipleInSpace?: boolean }) => {
    const taskId = design.taskIds?.[0] ?? null;
    const targetEntry = design.workspaceId ? inbox?.spaces.find(e => e.workspaceId === design.workspaceId) ?? null : null;
    const hasMultipleDesigns = Boolean(design.multipleInSpace) || (targetEntry?.linkedDesigns.length ?? 0) > 1;
    const isHostSpace = !design.workspaceId || design.workspaceId === workspaceId;
    openDesignCanvas({ services, openScreen }, `${design.key}/${design.slug}`, {
      workspaceId: isHostSpace ? design.workspaceId : null,
      taskId: isHostSpace ? taskId : null,
      agentId: isHostSpace ? workspaceAgentId : null,
      slug: design.slug,
      exact: hasMultipleDesigns || !isHostSpace,
    });
  }, [inbox, workspaceId, workspaceAgentId, services, openScreen]);

  const openSidePeek = useCallback((task: SpaceInboxTask) => {
    openTaskPeek({ services, wsLayout, openScreen }, task.itemId, { workspaceId, projectId: task.projectId });
  }, [services, wsLayout, openScreen, workspaceId]);

  const handleNeedsYouJump = useCallback((item: NeedsYouItem) => {
    if (item.designKey && item.designSlug) {
      openDesignTarget({ key: item.designKey, slug: item.designSlug, taskIds: item.itemId ? [item.itemId] : [], workspaceId: item.workspaceId ?? null });
      return;
    }
    if (item.workspaceId && inbox?.spaces.some(s => s.workspaceId === item.workspaceId)) {
      setActiveTab("global"); setSelectedSpaceId(item.workspaceId); setShowEmbeddedChat(Boolean(item.agentId));
      return;
    }
    openTargetSpace({ workspaceId: item.workspaceId, agentId: item.agentId });
  }, [openDesignTarget, inbox, openTargetSpace]);

  const poolNameById = useMemo(() => new Map(pools.map(p => [p.id, p.name])), [pools]);

  const filteredSpaces = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return (inbox?.spaces ?? []).filter(sp => {
      if (poolFilter && sp.poolId !== poolFilter) return false;
      if (!needle) return true;
      const resolvedPool = sanitizeDisplayTitle(sp.poolName ?? (sp.poolId ? poolNameById.get(sp.poolId) : null), { allowPlaceholder: true });
      return `${spaceDisplayTitle(sp)} ${resolvedPool ?? ""} ${latestSpaceSummary(sp)} ${sp.linkedTasks.map(task => task.title).join(" ")}`.toLowerCase().includes(needle);
    });
  }, [inbox, poolFilter, searchQuery, poolNameById]);

  // Unified single wiring for both Tab 1 (Current Space) and Tab 2 (Drilled-in Space).
  const renderSpaceDetail = (targetWsId: string, entry: SpaceInboxEntry | null) => {
    const isHostSpace = targetWsId === workspaceId;
    return (
      <SpaceDetailView
        theme={theme} compact={layout.compact} targetWorkspaceId={targetWsId} entry={entry} pools={pools}
        poolIdOverride={poolOverrides[targetWsId]} metaPoolId={isHostSpace ? metaPoolId : null}
        extraDesigns={isHostSpace ? hostDesigns : EMPTY_DESIGNS} loading={inboxQuery.isPending} organizing={organizing}
        busyIds={mutations.busyIds} poolBusy={poolBusyWs === targetWsId} undoneTasks={undoneTasks} wsLayout={wsLayout}
        onSelectPool={(wsId, poolId) => { void handleSelectPool(wsId, poolId); }}
        onOrganize={(wsId, agentId) => { void handleOrganize(wsId, agentId); }}
        onCreateTask={(wsId, poolId) => {
          const spaceEntry = inbox?.spaces.find(s => s.workspaceId === wsId) ?? entry;
          const targetPool = poolId ? pools.find(p => p.id === poolId) ?? null : null;
          const hasBoundRepo = Boolean(targetPool?.repoIds?.some(id => repos.some(r => r.id === id)));
          const prefillNoRepo = !spaceEntry?.projectId && !hasBoundRepo;
          setSheet({
            open: true,
            mode: "create",
            workspaceId: wsId,
            draft: { poolId, ...(prefillNoRepo ? { repoId: NO_REPO_ID } : {}) },
          });
        }}
        onAddSubtask={(wsId, task, fallbackPoolId) => setSheet({ open: true, mode: "subtask", workspaceId: wsId, draft: { parentId: task.itemId, parentTitle: task.title, parentProjectId: task.projectId, poolId: task.poolId ?? fallbackPoolId, repoId: task.repoId ?? null } })}
        onSpinoffTask={(task, fallbackPoolId) => {
          const designTitles = new Map<string, string>();
          for (const d of entry?.linkedDesigns ?? []) {
            const label = sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, "");
            if (!label) continue;
            designTitles.set(`${d.key}/${d.slug}`, label);
            if (d.slug && !designTitles.has(d.slug)) designTitles.set(d.slug, label);
          }
          if (isHostSpace) {
            for (const d of hostDesigns) {
              const label = sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, "");
              if (!label) continue;
              if (!designTitles.has(`${d.key}/${d.slug}`)) designTitles.set(`${d.key}/${d.slug}`, label);
              if (d.slug && !designTitles.has(d.slug)) designTitles.set(d.slug, label);
            }
          }
          setSheet({ open: true, mode: "spinoff", workspaceId: null, draft: buildSpinoffDraft(task, fallbackPoolId, task.repoId ?? null, designTitles) });
        }}
        onCycleTaskStatus={task => { void handleCycleTaskStatus(task); }}
        onReparentTask={handleReparentTask}
        onUndoTask={task => { void handleUndoTask(task); }}
        onOpenSidePeek={openSidePeek}
        onOpenDesign={openDesignTarget}
      />
    );
  };

  const displayError = error ?? (inboxQuery.isError && !inbox ? (inboxQuery.error instanceof Error ? inboxQuery.error.message : t("board.readFailed")) : null);

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        <View accessibilityRole="tablist" style={{ flex: 1, flexDirection: "row", padding: 3, gap: 3, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
          {([
            { id: "space" as const, label: t("cockpit.tabCurrentSpace"), icon: "Layers", count: currentActiveTaskCount > 0 ? currentActiveTaskCount : undefined, alert: false },
            { id: "global" as const, label: t("cockpit.tabGlobal"), icon: "Globe", count: needsYouCount > 0 ? needsYouCount : activeSpacesCount > 0 ? activeSpacesCount : undefined, alert: needsYouCount > 0 },
          ]).map(option => {
            const selected = activeTab === option.id;
            return (
              <Pressable key={option.id} testID={`cockpit-tab-${option.id}`} accessibilityRole="tab" accessibilityLabel={option.label} accessibilityState={{ selected }}
                onPress={() => { setActiveTab(option.id); if (option.id === "space") setSelectedSpaceId(null); }}
                style={({ pressed }) => ({ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: minTouch, paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: selected ? colors.surface0 : pressed ? colors.surface1 : "transparent", borderWidth: selected ? hairline : 0, borderColor: colors.border })}>
                <Icon name={option.icon} size={13} color={selected ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>{option.label}</Text>
                {option.alert ? <StatusDot theme={theme} tone="warning" size={7} /> : null}
                {option.count !== undefined ? <Text style={{ color: option.alert ? toneColor(theme, "warning", "text") : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: option.alert ? "700" : "500", fontVariant: ["tabular-nums"] }}>{option.count}</Text> : null}
              </Pressable>
            );
          })}
        </View>
        <IconButton theme={theme} icon="Maximize2" label={t("cockpit.openFullscreen")} onPress={() => openScreen({ screenId: "notes" })} />
      </View>

      {displayError ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}><Banner theme={theme} tone="danger" message={displayError} onDismiss={() => setError(null)} /></View> : null}

      {activeTab === "space" ? (
        renderSpaceDetail(workspaceId, currentSpaceEntry)
      ) : selectedSpaceEntry ? (
        <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
          <View testID="cockpit-drilldown-header" style={{ gap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1, ...(layout.compact ? { flexDirection: "column" } : { flexDirection: "row", flexWrap: "wrap", alignItems: "center" }) }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, ...(layout.compact ? {} : { flex: 1, minWidth: 160 }) }}>
              <CockpitActionButton theme={theme} compact={layout.compact} icon="ArrowLeft" label={t("cockpit.backToGlobal")} variant="ghost" onPress={() => { setSelectedSpaceId(null); setShowEmbeddedChat(false); }} />
              <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{spaceDisplayTitle(selectedSpaceEntry)}</Text>
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
              {selectedSpaceEntry.agentId ? (
                <CockpitActionButton theme={theme} compact={layout.compact} icon="MessageSquare" label={showEmbeddedChat ? t("cockpit.hideAgentChat") : t("cockpit.openAgentChat")} tone={showEmbeddedChat ? "accent" : undefined} variant={showEmbeddedChat ? "secondary" : "ghost"} onPress={() => setShowEmbeddedChat(p => !p)} />
              ) : null}
              <CockpitActionButton theme={theme} compact={layout.compact} icon="ArrowUpRight" label={t("cockpit.inboxOpenAgent")} variant="secondary" onPress={() => openTargetSpace(selectedSpaceEntry)} />
            </View>
          </View>

          {showEmbeddedChat && selectedSpaceEntry.agentId ? (
            typeof HostAgentChat === "function" ? (
              <View style={{ height: layout.compact ? 300 : 360, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
                {createElement(HostAgentChat, { agentId: selectedSpaceEntry.agentId, hostId })}
              </View>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
                <Icon name="MessageSquare" size={14} color={colors.foregroundMuted} />
                <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("cockpit.agentChatFallback")}</Text>
                <Button theme={theme} label={t("cockpit.inboxOpenAgent")} size="sm" tone="accent" onPress={() => openTargetSpace(selectedSpaceEntry)} />
              </View>
            )
          ) : null}

          {renderSpaceDetail(selectedSpaceEntry.workspaceId, selectedSpaceEntry)}
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
          <NeedsYouStrip theme={theme} items={inbox?.needsYou ?? []} compact={layout.compact} onJump={handleNeedsYouJump}
            onDismiss={entry => { if (entry.designKey && entry.designSlug) void handleDismissNeedsYou([`${entry.designKey}/${entry.designSlug}`]); }}
            onClearAll={() => { const refs = (inbox?.needsYou ?? []).filter(e => e.designKey && e.designSlug).map(e => `${e.designKey}/${e.designSlug}`); if (refs.length) void handleDismissNeedsYou(refs); }} />

          <View style={{ gap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
            {pools.length > 0 ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, flexShrink: 0 }} contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Chip theme={theme} label={t("cockpit.allPools")} selected={poolFilter === null} onPress={() => setPoolFilter(null)} />
                {pools.map(pool => <Chip key={pool.id} theme={theme} label={pool.name} selected={poolFilter === pool.id} onPress={() => setPoolFilter(prev => (prev === pool.id ? null : pool.id))} />)}
              </ScrollView>
            ) : null}
            <SearchField theme={theme} value={searchQuery} onChangeText={setSearchQuery} placeholder={t("cockpit.searchSpacesPlaceholder")} accessibilityLabel={t("cockpit.searchSpacesPlaceholder")} grow={false} />
          </View>

          <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.md, gap: space.sm, paddingBottom: space.xxl }}>
            {inboxQuery.isPending && !inbox ? (
              <View style={{ alignItems: "center", paddingVertical: space.xl }}><ActivityIndicator size="small" color={colors.foregroundMuted} /></View>
            ) : filteredSpaces.length === 0 ? (
              <EmptyState theme={theme} icon="Inbox" tone="neutral" title={t("cockpit.inboxEmpty")} />
            ) : (
              filteredSpaces.map(sp => {
                const isCurrent = sp.workspaceId === workspaceId;
                const isArchived = sp.archived === true;
                const title = spaceDisplayTitle(sp);
                const spPoolName = sanitizeDisplayTitle(sp.poolName ?? (sp.poolId ? poolNameById.get(sp.poolId) : null), { allowPlaceholder: true });
                return (
                  <Pressable key={sp.workspaceId} testID={`cockpit-global-space-${sp.workspaceId}`} accessibilityRole="button" accessibilityLabel={title}
                    onPress={() => { setSelectedSpaceId(sp.workspaceId); setShowEmbeddedChat(false); }}
                    style={({ pressed }) => ({ padding: space.md, gap: 6, borderRadius: radius.lg, borderWidth: hairline, borderColor: isCurrent ? toneColor(theme, "accent", "line") : colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <StatusDot theme={theme} tone={spaceIndicatorTone(sp)} size={8} />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: isArchived ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{title}</Text>
                      {isArchived ? <Badge theme={theme} label={t("boot.spaceArchivedBadge")} tone="neutral" /> : null}
                      {spPoolName ? <Badge theme={theme} label={spPoolName} tone="accent" /> : null}
                      <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
                    </View>
                    <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{latestSpaceSummary(sp)}</Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{t("cockpit.spaceCountsMeta", { tasks: sp.linkedTasks.length, designs: sp.linkedDesigns.length })}</Text>
                      {sp.updatedAt ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{`· ${relativeTime(sp.updatedAt)}`}</Text> : null}
                    </View>
                  </Pressable>
                );
              })
            )}
          </ScrollView>
        </View>
      )}

      <TaskCreateSheet open={sheet.open} onClose={() => setSheet(prev => ({ ...prev, open: false }))} theme={theme} hostId={hostId} compact={layout.compact} pools={pools} repos={repos}
        workspaceId={sheet.workspaceId}
        agentId={sheet.workspaceId ? (sheet.workspaceId === workspaceId ? workspaceAgentId : (inbox?.spaces.find(s => s.workspaceId === sheet.workspaceId)?.agentId ?? null)) : null}
        projectlessSpace={sheet.workspaceId ? !(inbox?.spaces.find(s => s.workspaceId === sheet.workspaceId)?.projectId) : false}
        mode={sheet.mode} initialDraft={sheet.draft}
        onCreated={() => { void invalidateProjectNotesQueries(queryClient, hostId); }}
        onOpenAgent={agentId => navigation?.openAgent?.({ agentId })} onOpenWorkspace={wsId => navigation?.openWorkspace?.({ workspaceId: wsId })} />
    </View>
  );
}
