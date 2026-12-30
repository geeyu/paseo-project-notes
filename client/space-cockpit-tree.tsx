import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import { t as translateKey } from "../shared/i18n";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { sanitizeUserFacingSummary } from "../shared/schema";
import type { SpaceInboxDesign, SpaceInboxEntry, SpaceInboxTask } from "../shared/space-checklist";
import type { Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import { buildWorkTree, flattenWorkTree, type WorkTreeNode } from "../shared/tree";
import { designStatusBadge } from "./design";
import { isWeb } from "./platform/capabilities";
import {
  Badge,
  Button,
  IconButton,
  NO_WRAP_LABEL,
  Spacer,
  clampedPillLabel,
  control,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  radius,
  space,
  toneColor,
  type Tone,
} from "./kit";
import { openTaskCommitDiff } from "./primitives/host-bridge";
import { ReparentPicker, type NoteItem } from "./primitives/reparent-picker";
import { TaskSnapshotCard, cleanSummaryDisplay } from "./primitives/task-snapshot-card";
import { StatusGlyph, nextTaskStatus, statusLabel } from "./primitives/task-status";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";
import { WORK_TYPE_LABELS, WORK_TYPE_TONES, excerpt } from "./ui";

export type TaskTreeItem = SpaceInboxTask & { id: string };

type MergedSpaceDesign = SpaceInboxDesign & {
  versionCount?: number;
  branchCount?: number;
  archived?: boolean;
  updatedAt?: string;
  artboardCount?: number;
};

function safeUi<K extends keyof typeof paseoUi>(k: K): (typeof paseoUi)[K] | undefined {
  try { return paseoUi[k]; } catch { return undefined; }
}

const HostMarkdown = safeUi("Markdown") as ComponentType<paseoUi.MarkdownProps> | undefined;

export function lifecycleBadge(input: { lifecycleState?: string | null; openDecisions?: number; needsDevSync?: boolean; activeBaseline?: string | null; workingVersion?: string | null }): { label: string; tone: Tone } {
  const validStates = new Set(["drafting", "in_review", "approved", "implementing", "delivered", "revising"]);
  const state = input.lifecycleState && validStates.has(input.lifecycleState)
    ? (input.lifecycleState as "drafting" | "in_review" | "approved" | "implementing" | "delivered" | "revising")
    : "drafting";
  return designStatusBadge({ branch: null, commit: null, updatedAt: null, lifecycleState: state, openDecisions: input.openDecisions ?? 0, needsDevSync: Boolean(input.needsDevSync), activeBaseline: input.activeBaseline ?? null, workingVersion: input.workingVersion ?? null })
    ?? { label: t("boot.designPillDraft"), tone: "neutral" };
}

export function undoMarkerKey(task: Pick<SpaceInboxTask, "itemId" | "lastAutoTransitionAt">): string {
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

export interface SpaceDetailViewProps {
  theme: PluginTheme;
  compact: boolean;
  hostId: string;
  workspaceId: string;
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
  onOpenTaskDetail: (task: SpaceInboxTask) => void;
  onEditTask?: (task: SpaceInboxTask) => void;
  onOpenDesign: (design: { key?: string | null; slug: string; taskIds?: readonly string[]; workspaceId?: string | null; multipleInSpace?: boolean }) => void;
  onRequestReparent?: (task: SpaceInboxTask) => void;
}

/**
 * Current Space body: project affiliation picker, linked designs section, and infinite-depth WorkNode task tree.
 */
export function SpaceDetailView({
  theme, compact, hostId, workspaceId, entry, pools, poolIdOverride, metaPoolId, extraDesigns, loading, organizing,
  busyIds, poolBusy, undoneTasks, wsLayout, onSelectPool, onOrganize, onCreateTask, onAddSubtask, onSpinoffTask,
  onCycleTaskStatus, onReparentTask, onUndoTask, onOpenTaskDetail, onEditTask, onOpenDesign,
  onRequestReparent,
}: SpaceDetailViewProps) {
  const { colors } = theme;
  const toast = useToast();
  const controlHeight = compact ? control.compactSm : control.sm;
  const controlSlopV = Math.max(6, Math.ceil((44 - controlHeight) / 2));
  const controlSlop = { top: controlSlopV, bottom: controlSlopV, left: 6, right: 6 };
  const pillHeight = compact ? 30 : control.sm;
  const pillSlopV = Math.max(6, Math.ceil((44 - pillHeight) / 2));
  const pillSlop = { top: pillSlopV, bottom: pillSlopV, left: 6, right: 6 };
  const menuRowHeight = compact ? control.compactMd : control.md;

  const [poolMenuOpen, setPoolMenuOpen] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null);
  const [reparentTask, setReparentTask] = useState<SpaceInboxTask | null>(null);
  const [pendingDoneTaskId, setPendingDoneTaskId] = useState<string | null>(null);
  const scrollRef = useRef<{ scrollTo?: (options: { y: number; animated?: boolean }) => void } | null>(null);
  const taskSectionYRef = useRef(0);
  const taskListYRef = useRef(0);
  const taskNodeYRef = useRef<Map<string, number>>(new Map());
  const pendingScrollTaskIdRef = useRef<string | null>(null);

  useEffect(() => {
    setPoolMenuOpen(false);
    setExpandedTaskId(null);
    setHighlightedTaskId(null);
    setReparentTask(null);
    setPendingDoneTaskId(null);
    taskNodeYRef.current.clear();
    pendingScrollTaskIdRef.current = null;
  }, [workspaceId]);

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

  const mergedDesigns = useMemo<MergedSpaceDesign[]>(() => {
    const byRef = new Map<string, MergedSpaceDesign>();
    for (const d of entry?.linkedDesigns ?? []) byRef.set(`${d.key}/${d.slug}`, d);
    for (const d of extraDesigns) {
      const ref = `${d.key}/${d.slug}`;
      const existing = byRef.get(ref);
      const freshTitle = sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, "");
      const freshState = d.lifecycleState ?? (d as { workflowState?: string }).workflowState;
      const freshArtboardCount = d.artboardCount ?? (d.artboardRefs?.length ? d.artboardRefs.length : d.artboards?.length);
      const freshTaskIds = d.taskIds !== undefined ? d.taskIds : (d.noteId ? [d.noteId] : undefined);
      if (existing) {
        byRef.set(ref, {
          ...existing,
          ...(freshTitle ? { title: freshTitle } : {}),
          ...(freshState !== undefined ? { lifecycleState: freshState } : {}),
          ...(d.openDecisions !== undefined ? { openDecisions: d.openDecisions } : {}),
          ...(d.needsDevSync !== undefined ? { needsDevSync: Boolean(d.needsDevSync) } : {}),
          ...(d.activeBaseline !== undefined ? { activeBaseline: d.activeBaseline } : {}),
          ...(d.workingVersion !== undefined ? { workingVersion: d.workingVersion } : {}),
          ...(freshTaskIds !== undefined ? { taskIds: freshTaskIds } : {}),
          ...(d.versionCount !== undefined ? { versionCount: d.versionCount } : {}),
          ...(d.branchCount !== undefined ? { branchCount: d.branchCount } : {}),
          ...(d.archived !== undefined ? { archived: d.archived } : {}),
          ...(d.updatedAt !== undefined ? { updatedAt: d.updatedAt } : {}),
          ...(freshArtboardCount !== undefined ? { artboardCount: freshArtboardCount } : {}),
        });
        continue;
      }
      if (d.workspaceId !== workspaceId && !d.workspaceIds?.includes(workspaceId)) continue;
      byRef.set(ref, {
        key: d.key,
        slug: d.slug,
        title: freshTitle || sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, t("boot.designLabel")),
        lifecycleState: freshState ?? "drafting",
        openDecisions: d.openDecisions ?? 0,
        needsDevSync: Boolean(d.needsDevSync),
        activeBaseline: d.activeBaseline ?? null,
        workingVersion: d.workingVersion ?? null,
        taskIds: freshTaskIds ?? [],
        ...(d.versionCount !== undefined ? { versionCount: d.versionCount } : {}),
        ...(d.branchCount !== undefined ? { branchCount: d.branchCount } : {}),
        ...(d.archived !== undefined ? { archived: d.archived } : {}),
        ...(d.updatedAt !== undefined ? { updatedAt: d.updatedAt } : {}),
        ...(freshArtboardCount !== undefined ? { artboardCount: freshArtboardCount } : {}),
      });
    }
    return [...byRef.values()];
  }, [entry?.linkedDesigns, extraDesigns, workspaceId]);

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

  // Two-stage memoization: rebuild WorkTree and sibling/parent maps only when tasks change; collapse toggles only re-flatten.
  const { roots, prevSiblingById, promoteParentById } = useMemo(() => {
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
    return { roots: built, prevSiblingById: prevSibling, promoteParentById: promoteParent };
  }, [treeItems]);

  const flatNodes = useMemo(() => flattenWorkTree(roots, collapsedIds), [roots, collapsedIds]);

  const toggleCollapse = (id: string) => setCollapsedIds(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  const scrollToTask = (taskId: string): boolean => {
    const nodeY = taskNodeYRef.current.get(taskId);
    if (nodeY === undefined) return false;
    const targetY = Math.max(0, taskSectionYRef.current + taskListYRef.current + nodeY - space.md);
    scrollRef.current?.scrollTo?.({ y: targetY, animated: true });
    return true;
  };

  const locateTask = (taskId: string) => {
    const toExpand = new Set<string>();
    let cur = taskById.get(taskId)?.parentId ?? null;
    for (let g = 0; cur && g < 64; g += 1) {
      if (collapsedIds.has(cur)) toExpand.add(cur);
      cur = taskById.get(cur)?.parentId ?? null;
    }
    if (toExpand.size > 0) setCollapsedIds(prev => { const next = new Set(prev); for (const id of toExpand) next.delete(id); return next; });
    setExpandedTaskId(taskId);
    setHighlightedTaskId(taskId);
    if (toExpand.size > 0 || !scrollToTask(taskId)) {
      pendingScrollTaskIdRef.current = taskId;
    } else {
      pendingScrollTaskIdRef.current = null;
    }
  };

  const openCommitDiff = (sha: string) => {
    openTaskCommitDiff(sha, {
      wsLayout,
      toast,
      copiedMessage: short => `${t("board.copied")} ${short}`,
    });
  };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Project Affiliation & Action Bar */}
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space.xs + 2, rowGap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        <Pressable
          testID="cockpit-project-picker"
          accessibilityRole="button"
          accessibilityLabel={currentPoolName ?? t("cockpit.projectUnassigned")}
          accessibilityState={{ expanded: poolMenuOpen }}
          disabled={poolBusy}
          onPress={() => setPoolMenuOpen(p => !p)}
          hitSlop={controlSlop}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            return {
              flexDirection: "row",
              alignItems: "center",
              flexShrink: 0,
              gap: 5,
              minHeight: controlHeight,
              maxWidth: "100%",
              paddingHorizontal: space.sm + 2,
              borderRadius: radius.md,
              borderWidth: hairline,
              borderColor: poolMenuOpen ? colors.accent : colors.border,
              backgroundColor: pressed || hovered || poolMenuOpen ? colors.surface2 : colors.surface1,
            };
          }}
        >
          <Icon name="Folder" size={iconSize.md} color={currentPoolName ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
          <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(compact ? 220 : 200), color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
            {currentPoolName ?? t("cockpit.projectUnassigned")}
          </Text>
          <Icon name={poolMenuOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.sm} color={colors.foregroundMuted} />
        </Pressable>
        <Spacer />
        <Button
          testID="cockpit-new-task"
          theme={theme}
          size="sm"
          compact={compact}
          label={t("cockpit.newTask")}
          icon="Plus"
          variant="secondary"
          onPress={() => onCreateTask(workspaceId, effectivePoolId)}
        />
        <Button
          testID="cockpit-ai-organize"
          theme={theme}
          size="sm"
          compact={compact}
          label={organizing ? t("cockpit.aiOrganizing") : t("cockpit.aiOrganize")}
          icon="Sparkles"
          variant="secondary"
          tone="accent"
          busy={organizing}
          disabled={organizing}
          onPress={() => onOrganize(workspaceId, entry?.agentId)}
        />
      </View>

      {poolMenuOpen ? (
        <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: 4, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          {[{ id: null as string | null, name: t("cockpit.projectUnassigned"), icon: "CircleDashed" as const }, ...pools.map(p => ({ id: p.id as string | null, name: p.name, icon: "Folder" as const }))].map(opt => {
            const selected = (opt.id === null && !effectivePoolId) || effectivePoolId === opt.id;
            return (
              <Pressable
                key={opt.id ?? "__unassigned__"}
                accessibilityRole="button"
                accessibilityLabel={opt.name}
                onPress={() => { setPoolMenuOpen(false); onSelectPool(workspaceId, opt.id); }}
                hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
                style={state => {
                  const { pressed, hovered } = hoverable(state);
                  return {
                    width: "100%",
                    alignSelf: "stretch",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    minHeight: menuRowHeight,
                    paddingHorizontal: space.sm + 2,
                    borderRadius: radius.md,
                    backgroundColor: pressed || hovered ? colors.surface2 : selected ? colors.surface0 : "transparent",
                    borderWidth: selected ? hairline : 0,
                    borderColor: colors.border,
                  };
                }}
              >
                <Icon name={opt.icon} size={iconSize.md} color={selected && opt.id ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{opt.name}</Text>
                {selected ? <Icon name="Check" size={iconSize.md} color={toneColor(theme, "accent", "mark")} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <ScrollView ref={scrollRef as never} style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.md, gap: space.md, paddingBottom: space.xxl }}>
        {/* Linked Designs */}
        <View style={{ gap: space.xs + 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Palette" size={iconSize.md} color={colors.foregroundMuted} />
            <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.designsSectionTitle")}</Text>
            {mergedDesigns.length > 0 ? <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{mergedDesigns.length}</Text> : null}
          </View>
          {mergedDesigns.length === 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm + 2, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <Icon name="Palette" size={iconSize.md} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, flex: 1, minWidth: 0 }}>{t("cockpit.noLinkedDesigns")}</Text>
            </View>
          ) : (
            <View style={{ gap: space.xs + 2 }}>
              {mergedDesigns.map(design => {
                const stateBadge = lifecycleBadge(design);
                const designTitle = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
                const linkedTasks = design.taskIds.map(id => taskById.get(id)).filter((c): c is TaskTreeItem => Boolean(c));
                return (
                  <View key={`${design.key}/${design.slug}`} style={{ padding: space.sm + 2, gap: space.xs + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
                      <Text numberOfLines={2} style={{ flexGrow: 1, flexShrink: 1, minWidth: 120, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600", lineHeight: 19 }}>{designTitle}</Text>
                      <Button
                        theme={theme}
                        size="sm"
                        compact={compact}
                        variant="secondary"
                        tone="accent"
                        icon="ExternalLink"
                        label={t("cockpit.openCanvas")}
                        onPress={() => onOpenDesign({ key: design.key, slug: design.slug, taskIds: design.taskIds, workspaceId, multipleInSpace: mergedDesigns.length > 1 })}
                      />
                    </View>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                      <Badge
                        theme={theme}
                        label={design.archived ? t("designGallery.statusArchived") : stateBadge.label}
                        tone={design.archived ? "neutral" : stateBadge.tone}
                      />
                      {design.versionCount && design.versionCount > 0 ? (
                        <Badge
                          theme={theme}
                          icon={design.branchCount && design.branchCount > 1 ? "GitBranch" : "History"}
                          tone={design.branchCount && design.branchCount > 1 ? "accent" : "neutral"}
                          label={
                            design.branchCount && design.branchCount > 1
                              ? `${t("vNext.versionBadge", { versions: design.versionCount })} · ${t("vNext.branchBadge", { branches: design.branchCount })}`
                              : t("vNext.versionBadge", { versions: design.versionCount })
                          }
                        />
                      ) : null}
                      {design.openDecisions > 0 ? <Badge theme={theme} icon="Scale" tone="warning" label={t("cockpit.openDecisionsBadge", { count: design.openDecisions })} /> : null}
                      {design.needsDevSync ? <Badge theme={theme} icon="RefreshCw" tone="info" label={t("cockpit.needsDevSyncBadge")} /> : null}
                    </View>
                    {linkedTasks.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        {linkedTasks.map(linked => (
                          <Pressable
                            key={linked.itemId}
                            accessibilityRole="button"
                            accessibilityLabel={linked.title}
                            onPress={() => locateTask(linked.itemId)}
                            hitSlop={pillSlop}
                            style={state => {
                              const { pressed, hovered } = hoverable(state);
                              return {
                                width: "100%",
                                alignSelf: "stretch",
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 5,
                                minHeight: pillHeight,
                                paddingHorizontal: 8,
                                paddingVertical: 3,
                                borderRadius: radius.md,
                                borderWidth: hairline,
                                borderColor: colors.border,
                                backgroundColor: pressed || hovered ? colors.surface2 : colors.surface0,
                                overflow: "hidden",
                              };
                            }}
                          >
                            <Icon name="CornerDownRight" size={iconSize.sm} color={colors.foregroundMuted} />
                            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{linked.title}</Text>
                          </Pressable>
                        ))}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </View>

        {/* Infinite-Depth WorkNode Task Tree */}
        <View onLayout={e => { taskSectionYRef.current = e.nativeEvent.layout.y; }} style={{ gap: space.xs + 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="GitFork" size={iconSize.md} color={colors.foregroundMuted} />
            <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.tasksTreeTitle")}</Text>
            {treeItems.length > 0 ? <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{treeItems.length}</Text> : null}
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
                <Button theme={theme} size="sm" compact={compact} icon="Plus" label={t("cockpit.newTask")} variant="primary" onPress={() => onCreateTask(workspaceId, effectivePoolId)} />
                <Button theme={theme} size="sm" compact={compact} icon="Sparkles" label={organizing ? t("cockpit.aiOrganizing") : t("cockpit.aiOrganize")} variant="secondary" tone="accent" busy={organizing} disabled={organizing} onPress={() => onOrganize(workspaceId, entry?.agentId)} />
              </View>
            </View>
          ) : (
            <View onLayout={e => { taskListYRef.current = e.nativeEvent.layout.y; }} style={{ gap: 6 }}>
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
                const statusBox = compact ? 30 : 24;
                const statusSlop = Math.max(8, Math.ceil((44 - statusBox) / 2));
                const nextStatus = nextTaskStatus(task.status);
                const confirmingDone = pendingDoneTaskId === task.itemId && nextStatus === "done";

                return (
                  <View
                    key={task.itemId}
                    testID={`cockpit-task-node-${task.itemId}`}
                    onLayout={e => {
                      taskNodeYRef.current.set(task.itemId, e.nativeEvent.layout.y);
                      if (pendingScrollTaskIdRef.current === task.itemId) {
                        pendingScrollTaskIdRef.current = null;
                        scrollToTask(task.itemId);
                      }
                    }}
                    style={{ paddingLeft: indentPx, position: "relative", minWidth: 0 }}
                  >
                    {visualDepth > 0 ? Array.from({ length: visualDepth }, (_, level) => (
                      <View
                        key={level}
                        style={{
                          position: "absolute",
                          left: (level + 1) * (compact ? 10 : 14) - (compact ? 5 : 7),
                          top: 4,
                          bottom: 4,
                          width: hairline,
                          backgroundColor: colors.border,
                          opacity: level === visualDepth - 1 ? 0.9 : 0.45,
                        }}
                      />
                    )) : null}
                    <View style={{ borderRadius: radius.md, borderWidth: hairline, borderColor: isHighlighted ? toneColor(theme, "accent", "line") : isExpanded ? colors.accent : colors.border, backgroundColor: isHighlighted ? toneColor(theme, "accent", "soft") : colors.surface1, overflow: "hidden", minWidth: 0 }}>
                      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: compact ? 4 : 6, paddingHorizontal: space.sm, paddingVertical: space.sm, minWidth: 0 }}>
                        {node.children.length > 0 ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={task.title}
                            accessibilityState={{ expanded: !isCollapsed }}
                            onPress={() => toggleCollapse(task.itemId)}
                            hitSlop={statusSlop}
                            style={{ flexShrink: 0, minWidth: chevronBox, minHeight: statusBox, width: chevronBox, height: statusBox, alignItems: "center", justifyContent: "center" }}
                          >
                            <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
                          </Pressable>
                        ) : <View style={{ flexShrink: 0, width: chevronBox, height: statusBox }} />}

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
                          hitSlop={statusSlop}
                          style={{ flexShrink: 0, minWidth: statusBox, minHeight: statusBox, width: statusBox, height: statusBox, alignItems: "center", justifyContent: "center", borderRadius: radius.full, opacity: taskBusy ? 0.45 : 1 }}
                        >
                          <StatusGlyph status={task.status} theme={theme} size={iconSize.lg} />
                        </Pressable>

                        <View style={{ flex: 1, minWidth: 0, gap: 5, paddingTop: compact ? 4 : 2 }}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={task.title}
                            accessibilityState={{ expanded: isExpanded }}
                            onPress={() => { setExpandedTaskId(prev => (prev === task.itemId ? null : task.itemId)); if (highlightedTaskId === task.itemId) setHighlightedTaskId(null); }}
                            style={{ width: "100%", alignSelf: "stretch", alignItems: "stretch", minWidth: 0, gap: 5 }}
                          >
                            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 5, rowGap: 4, width: "100%", minWidth: 0 }}>
                              <Badge theme={theme} label={WORK_TYPE_LABELS[task.workType ?? "requirement"]} tone={WORK_TYPE_TONES[task.workType ?? "requirement"]} />
                              <Text numberOfLines={isExpanded ? 6 : 2} style={{ flexGrow: 1, flexShrink: 1, minWidth: 100, color: task.status === "done" ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.small, fontWeight: "600", lineHeight: 19, textAlign: "left" }}>
                                {task.title}
                              </Text>
                              {node.rollup.totalDescendants > 0 ? (
                                <Badge theme={theme} tone={node.rollup.progressPct === 100 ? "success" : "info"} label={t("cockpit.rollupProgress", { done: node.rollup.doneDescendants, total: node.rollup.totalDescendants, pct: node.rollup.progressPct })} />
                              ) : null}
                            </View>
                            {(() => {
                              if (isExpanded) return null;
                              const cleanAuto = sanitizeUserFacingSummary(cleanSummaryDisplay(task.autoSummary, designTitlesMap)) ?? "";
                              const bodyPreview = task.status === "done" ? "" : excerpt(task.body);
                              if (!bodyPreview && !cleanAuto) return null;
                              return (
                                <View style={{ gap: 3, width: "100%", minWidth: 0 }}>
                                  {bodyPreview ? (
                                    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17, textAlign: "left" }}>
                                      {bodyPreview}
                                    </Text>
                                  ) : null}
                                  {cleanAuto ? (
                                    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 5, width: "100%", minWidth: 0, paddingHorizontal: 7, paddingVertical: 4, borderRadius: radius.sm, backgroundColor: toneColor(theme, "accent", "soft") }}>
                                      <Icon name="Sparkles" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
                                      <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600", lineHeight: 17 }}>
                                        {t("vNext.aiSummaryBadge")}
                                      </Text>
                                      <Text numberOfLines={2} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17, textAlign: "left" }}>
                                        {cleanAuto}
                                      </Text>
                                    </View>
                                  ) : null}
                                </View>
                              );
                            })()}
                          </Pressable>

                          {task.designRefs.length > 0 ? (
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                              {task.designRefs.map(ref => {
                                const info = designTitleByRef.get(ref);
                                const [keyPart, slugPart] = ref.includes("/") ? ref.split("/", 2) : [undefined, ref];
                                const matchedDesign = info ?? (slugPart ? mergedDesigns.find(d => d.slug === slugPart) : undefined);
                                const resolvedKey = keyPart || matchedDesign?.key;
                                const resolvedSlug = slugPart || matchedDesign?.slug;
                                const label = sanitizeDesignLabel({ title: matchedDesign?.title, ref }, t("boot.designLabel"));
                                return (
                                  <Pressable
                                    key={ref}
                                    accessibilityRole="button"
                                    accessibilityLabel={label}
                                    onPress={e => {
                                      e?.stopPropagation?.();
                                      if (resolvedSlug) {
                                        onOpenDesign({
                                          ...(resolvedKey ? { key: resolvedKey } : {}),
                                          slug: resolvedSlug,
                                          taskIds: [task.itemId],
                                          workspaceId,
                                          multipleInSpace: mergedDesigns.length > 1,
                                        });
                                      }
                                    }}
                                    hitSlop={pillSlop}
                                    style={state => {
                                      const { pressed, hovered } = hoverable(state);
                                      return {
                                        flexDirection: "row",
                                        alignItems: "center",
                                        flexShrink: 0,
                                        maxWidth: "100%",
                                        gap: 4,
                                        minHeight: pillHeight,
                                        paddingHorizontal: 8,
                                        borderRadius: radius.full,
                                        borderWidth: hairline,
                                        borderColor: toneColor(theme, "accent", "line"),
                                        backgroundColor: pressed || hovered ? colors.surface2 : colors.surface0,
                                      };
                                    }}
                                  >
                                    <Icon name="Palette" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
                                    <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(compact ? 220 : 240), color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>{label}</Text>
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
                            <Icon name="TriangleAlert" size={iconSize.md} color={toneColor(theme, "warning", "mark")} />
                            <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>
                              {t("board.confirmDoneWarning", { title: task.title })}
                            </Text>
                          </View>
                          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.xs + 2 }}>
                            <Button
                              testID={`cockpit-confirm-done-cancel-${task.itemId}`}
                              theme={theme}
                              size="sm"
                              compact={compact}
                              label={t("board.cancel")}
                              variant="ghost"
                              disabled={taskBusy}
                              onPress={() => setPendingDoneTaskId(null)}
                            />
                            <Button
                              testID={`cockpit-confirm-done-submit-${task.itemId}`}
                              theme={theme}
                              size="sm"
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
                          {task.body?.trim() ? (
                            <View style={{ gap: 4 }}>
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                                <Icon name="FileText" size={iconSize.sm} color={colors.foregroundMuted} />
                                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                                  {t("vNext.bodySectionTitle")}
                                </Text>
                              </View>
                              {typeof HostMarkdown === "function" ? createElement(HostMarkdown, null, task.body.trim().slice(0, 1200)) : (
                                <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                                  {task.body.trim()}
                                </Text>
                              )}
                            </View>
                          ) : null}
                          <TaskSnapshotCard
                            snapshot={task.snapshot}
                            autoSummary={task.autoSummary}
                            designTitles={designTitlesMap}
                            theme={theme}
                            compact={compact}
                            showHeader={false}
                            commitActionMode={wsLayout ? "diff" : "copy"}
                            onOpenCommit={openCommitDiff}
                          />
                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6, paddingTop: 2 }}>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                              <Button testID={`cockpit-open-task-${task.itemId}`} theme={theme} size="sm" compact={compact} icon="Maximize2" label={t("library.openTask")} variant="secondary" onPress={() => onOpenTaskDetail(task)} />
                              <Button theme={theme} size="sm" compact={compact} icon="Plus" label={t("cockpit.addSubtask")} variant="secondary" disabled={taskBusy} onPress={() => onAddSubtask(workspaceId, task, effectivePoolId)} />
                              <Button theme={theme} size="sm" compact={compact} icon="ArrowUpRight" label={t("cockpit.spinoffToSpace")} variant="ghost" tone="info" disabled={taskBusy} onPress={() => onSpinoffTask(task, effectivePoolId)} />
                              {canUndo ? <Button theme={theme} size="sm" compact={compact} icon="RotateCcw" label={t("cockpit.undoTransition")} variant="secondary" tone="warning" disabled={taskBusy} onPress={() => onUndoTask(task)} /> : null}
                            </View>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                              {onEditTask ? <IconButton testID={`cockpit-edit-task-${task.itemId}`} theme={theme} size="sm" compact={compact} icon="Pencil" label={t("peek.editTaskTitle")} disabled={taskBusy} onPress={() => onEditTask(task)} /> : null}
                              {canPromote ? <IconButton theme={theme} size="sm" compact={compact} icon="ArrowLeftToLine" label={t("cockpit.promoteLevel")} disabled={taskBusy} onPress={() => { void onReparentTask(task, promoteParentById.get(task.itemId) ?? null); }} /> : null}
                              {demoteTarget ? <IconButton theme={theme} size="sm" compact={compact} icon="ArrowRightToLine" label={t("cockpit.demoteLevel")} disabled={taskBusy} onPress={() => { void onReparentTask(task, demoteTarget); }} /> : null}
                              <IconButton theme={theme} size="sm" compact={compact} icon="GitBranch" label={translateKey("reparent.action")} disabled={taskBusy} onPress={() => { if (onRequestReparent) onRequestReparent(task); else setReparentTask(task); }} />
                            </View>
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

      {!onRequestReparent && reparentTask ? (
        <ReparentPicker
          itemId={reparentTask.itemId}
          currentParentId={reparentTask.parentId ?? null}
          items={noteItems}
          pools={pools}
          theme={theme}
          open
          busy={busyIds.has(reparentTask.itemId)}
          onClose={() => setReparentTask(null)}
          onSelectParent={async nextParentId => { await onReparentTask(reparentTask, nextParentId); setReparentTask(null); }}
        />
      ) : null}
    </View>
  );
}
