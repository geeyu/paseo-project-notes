import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginWorkspaceLayout, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { projectsRpc, writeBoardRpc, type BoardProject, type TaskStatus } from "../shared/board";
import { reconcileNowRpc, undoTaskTransitionRpc, watchWorkspaceStateSub } from "../shared/reconcile";
import { designLibraryListRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import {
  WORKSPACE_META_KEYS,
  spaceDismissNeedsYouRpc,
  spaceInboxRpc,
  spaceSetProjectRpc,
  type NeedsYouItem,
  type PagePeekParams,
  type SpaceInboxDesign,
  type SpaceInboxEntry,
  type SpaceInboxSnapshot,
  type SpaceInboxTask,
} from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import {
  buildWorkTree,
  computeDemoteParent,
  computePromoteParent,
  flattenWorkTree,
  type WorkTreeNode,
} from "../shared/tree";
import type { NotesServices } from "./board-controller";
import { repoOptionsOf } from "./board-selectors";
import { designStatusBadge } from "./design";
import { useI18n } from "./i18n-client";
import {
  Badge,
  Banner,
  Button,
  Chip,
  EmptyState,
  IconButton,
  SearchField,
  StatusDot,
  fontSize,
  hairline,
  radius,
  relativeTime,
  space,
  toneColor,
  type Tone,
} from "./kit";
import { TaskCreateSheet, buildSpinoffDraft, type TaskCreateDraft } from "./task-create-sheet";
import { NeedsYouStrip, WORK_TYPE_LABELS, WORK_TYPE_TONES } from "./ui";

type CockpitTab = "space" | "global";
type TaskTreeItem = SpaceInboxTask & { id: string };

interface HostAgentChatProps {
  agentId: string;
  hostId?: string;
  composer?: false | { controls?: "all" | "none"; placeholder?: string };
}

export type CockpitNotesServices = NotesServices & {
  openPagePeek?: (workspaceId: string, params: PagePeekParams) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
  /** Optional resident bridge for routing external `openCockpit(workspaceId, tab)` tab hints across chunks. */
  getCockpitTabHint?: (workspaceId: string) => { tab: CockpitTab; seq: number } | null;
  subscribeCockpitTab?: (listener: () => void) => () => void;
};

export type SpaceCockpitPanelProps = PluginWorkspacePanelProps & {
  services?: CockpitNotesServices;
};

const STATUS_CYCLE: readonly TaskStatus[] = ["inbox", "todo", "doing", "done"];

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
const rawUseWorkspace = safeClientExport("useWorkspace");
const rawUseWorkspaceLayout = safeClientExport("useWorkspaceLayout");
const rawOpenExternalUrl = safeClientExport("openExternalUrl");

function useSafeSubscription(workspaceId: string, onEvent: () => void): void {
  const input = useMemo(() => ({ workspaceId }), [workspaceId]);
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;
  const stable = useCallback(() => cbRef.current(), []);
  if (typeof rawUseSubscription === "function") {
    try {
      rawUseSubscription(watchWorkspaceStateSub, input, stable);
    } catch {
      // Older hosts or partial mocks safely no-op.
    }
  }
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

function useSafeWorkspaceLayout(workspaceId: string): PluginWorkspaceLayout | null {
  if (typeof rawUseWorkspaceLayout === "function") {
    try {
      return rawUseWorkspaceLayout(workspaceId);
    } catch {
      return null;
    }
  }
  return null;
}

function taskStatusLabel(status: TaskStatus): string {
  if (status === "inbox") return t("cockpit.statusInbox");
  if (status === "doing") return t("cockpit.statusDoing");
  if (status === "done") return t("cockpit.statusDone");
  return t("cockpit.statusTodo");
}

function taskStatusTone(status: TaskStatus): Tone {
  if (status === "doing") return "info";
  if (status === "done") return "success";
  if (status === "inbox") return "warning";
  return "neutral";
}

function taskStatusIcon(status: TaskStatus): string {
  if (status === "inbox") return "Inbox";
  if (status === "doing") return "Clock";
  if (status === "done") return "CheckCircle2";
  return "Circle";
}

function nextCycleStatus(status: TaskStatus): TaskStatus {
  const idx = STATUS_CYCLE.indexOf(status);
  return STATUS_CYCLE[(idx + 1) % STATUS_CYCLE.length] ?? "todo";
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

function isLocalPathRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed) return false;
  if (/^(https?:|viking:|design:|paseo:|mailto:)/i.test(trimmed)) return false;
  return trimmed.includes("/") || /\.[a-z0-9]{1,8}$/i.test(trimmed);
}

let cockpitReqSeq = 0;
function nextCockpitRequestId(): string {
  return `cockpit-${Date.now().toString(36)}-${(++cockpitReqSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function latestSpaceSummary(entry: SpaceInboxEntry): string {
  const activeTaskWithSummary = entry.linkedTasks
    .filter(task => task.status !== "done" && task.autoSummary?.trim())
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))[0];
  if (activeTaskWithSummary?.autoSummary?.trim()) return activeTaskWithSummary.autoSummary.trim();
  const anyTaskWithSummary = entry.linkedTasks
    .filter(task => task.autoSummary?.trim())
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))[0];
  if (anyTaskWithSummary?.autoSummary?.trim()) return anyTaskWithSummary.autoSummary.trim();
  if (entry.summaryDigest?.text?.trim()) return entry.summaryDigest.text.trim();
  return t("cockpit.inboxNoSummary");
}

interface SpaceDetailViewProps {
  theme: PluginTheme;
  compact: boolean;
  targetWorkspaceId: string;
  hostWorkspaceId: string;
  entry: SpaceInboxEntry | null;
  pools: readonly Pool[];
  poolIdOverride: string | null | undefined;
  metaPoolId?: string | null;
  extraDesigns: readonly DesignLibraryEntryView[];
  loading: boolean;
  organizing: boolean;
  busyTag: string | null;
  undoneTasks: Readonly<Record<string, boolean>>;
  wsLayout: PluginWorkspaceLayout | null;
  onSelectPool: (workspaceId: string, poolId: string | null) => void;
  onOrganize: (workspaceId: string, agentId?: string | null) => void;
  onCreateTask: (workspaceId: string, poolId: string | null) => void;
  onAddSubtask: (workspaceId: string, task: SpaceInboxTask, fallbackPoolId: string | null) => void;
  onSpinoffTask: (task: SpaceInboxTask, fallbackPoolId: string | null) => void;
  onCycleTaskStatus: (task: SpaceInboxTask) => void;
  onChangeParent: (task: SpaceInboxTask, nextParentId: string | null, tag: string) => void;
  onUndoTask: (projectId: string, itemId: string) => void;
  onOpenSidePeek: (task: SpaceInboxTask) => void;
  onOpenDesign: (design: {
    key: string;
    slug: string;
    taskIds?: readonly string[];
    workspaceId?: string | null;
    multipleInSpace?: boolean;
  }) => void;
}

function CockpitActionButton({
  theme,
  compact,
  label,
  icon,
  onPress,
  variant = "secondary",
  size = "sm",
  disabled = false,
  busy = false,
  tone,
  accessibilityLabel,
  testID,
}: {
  theme: PluginTheme;
  compact: boolean;
  label: string;
  icon?: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  busy?: boolean;
  tone?: Tone;
  accessibilityLabel?: string;
  testID?: string;
}) {
  if (!compact) {
    return (
      <Button
        theme={theme}
        testID={testID}
        label={label}
        icon={icon}
        onPress={onPress}
        variant={variant}
        size={size}
        disabled={disabled}
        busy={busy}
        tone={tone}
        accessibilityLabel={accessibilityLabel}
      />
    );
  }
  const { colors } = theme;
  const tint = variant === "danger" ? ("danger" as const) : tone && tone !== "neutral" && variant !== "primary" ? tone : null;
  const background = variant === "primary"
    ? colors.accent
    : tint
      ? toneColor(theme, tint, "soft")
      : variant === "secondary"
        ? colors.surface2
        : "transparent";
  const foreground = variant === "primary"
    ? colors.accentForeground
    : tint
      ? toneColor(theme, tint, "text")
      : variant === "ghost"
        ? colors.foregroundMuted
        : colors.foreground;
  const inactive = disabled || busy;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy }}
      disabled={inactive}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        minHeight: 44,
        paddingHorizontal: space.md,
        borderRadius: radius.md,
        backgroundColor: background,
        borderWidth: tint ? hairline : 0,
        borderColor: tint ? toneColor(theme, tint, "line") : colors.border,
        opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      })}
    >
      {busy ? <ActivityIndicator size="small" color={foreground} /> : icon ? <Icon name={icon} size={15} color={foreground} /> : null}
      <Text numberOfLines={1} style={{ color: foreground, fontSize: fontSize.small, fontWeight: variant === "primary" ? "600" : "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * 100% isomorphic Space detail view shared by both the "Current Space" tab and any Space inspected from "Global".
 * Notion Linked Filtered View aesthetics: project affiliation bar, Space designs, and infinite-depth task tree.
 */
function SpaceDetailView({
  theme,
  compact,
  targetWorkspaceId,
  entry,
  pools,
  poolIdOverride,
  metaPoolId,
  extraDesigns,
  loading,
  organizing,
  busyTag,
  undoneTasks,
  wsLayout,
  onSelectPool,
  onOrganize,
  onCreateTask,
  onAddSubtask,
  onSpinoffTask,
  onCycleTaskStatus,
  onChangeParent,
  onUndoTask,
  onOpenSidePeek,
  onOpenDesign,
}: SpaceDetailViewProps) {
  const { colors } = theme;
  const toast = useToast();
  const minTouch = compact ? 44 : 30;
  const HostMarkdown = safeUiExport("Markdown") as ComponentType<paseoUi.MarkdownProps> | undefined;

  const [poolMenuOpen, setPoolMenuOpen] = useState(false);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null);

  useEffect(() => {
    setPoolMenuOpen(false);
    setExpandedTaskId(null);
    setHighlightedTaskId(null);
  }, [targetWorkspaceId]);

  const effectivePoolId = poolIdOverride !== undefined
    ? poolIdOverride
    : (metaPoolId ?? entry?.poolId ?? null);

  const currentPoolName = useMemo(() => {
    if (!effectivePoolId) return entry?.poolName ?? null;
    return pools.find(p => p.id === effectivePoolId)?.name ?? entry?.poolName ?? null;
  }, [effectivePoolId, pools, entry]);

  // Merge inbox linkedDesigns with designLibrary entries scoped to this Space.
  const mergedDesigns = useMemo<SpaceInboxDesign[]>(() => {
    const byRef = new Map<string, SpaceInboxDesign>();
    for (const d of entry?.linkedDesigns ?? []) {
      byRef.set(`${d.key}/${d.slug}`, d);
    }
    for (const d of extraDesigns) {
      const ref = `${d.key}/${d.slug}`;
      if (byRef.has(ref)) continue;
      const matchesSpace = d.workspaceId === targetWorkspaceId
        || Boolean(d.workspaceIds?.includes(targetWorkspaceId));
      if (!matchesSpace) continue;
      byRef.set(ref, {
        key: d.key,
        slug: d.slug,
        title: d.title || d.slug,
        lifecycleState: d.lifecycleState ?? "drafting",
        openDecisions: d.openDecisions ?? 0,
        needsDevSync: Boolean(d.needsDevSync),
        activeBaseline: d.activeBaseline ?? null,
        workingVersion: d.workingVersion ?? null,
        taskIds: d.taskIds ?? (d.noteId ? [d.noteId] : []),
      });
    }
    return [...byRef.values()];
  }, [entry?.linkedDesigns, extraDesigns, targetWorkspaceId]);

  const designTitleByRef = useMemo(() => {
    const map = new Map<string, SpaceInboxDesign>();
    for (const d of mergedDesigns) map.set(`${d.key}/${d.slug}`, d);
    return map;
  }, [mergedDesigns]);

  const treeItems = useMemo<TaskTreeItem[]>(
    () => (entry?.linkedTasks ?? []).map(task => ({ ...task, id: task.itemId })),
    [entry?.linkedTasks],
  );

  const taskById = useMemo(
    () => new Map(treeItems.map(item => [item.id, item])),
    [treeItems],
  );

  const { roots, flatNodes, siblingOrderByParent } = useMemo(() => {
    const built = buildWorkTree(treeItems);
    const siblings = new Map<string | null, string[]>();
    siblings.set(null, built.map(node => node.item.id));
    const indexSiblings = (nodes: readonly WorkTreeNode<TaskTreeItem>[]) => {
      for (const node of nodes) {
        if (node.children.length > 0) {
          siblings.set(node.item.id, node.children.map(child => child.item.id));
          indexSiblings(node.children);
        }
      }
    };
    indexSiblings(built);
    return {
      roots: built,
      flatNodes: flattenWorkTree(built, collapsedIds),
      siblingOrderByParent: siblings,
    };
  }, [treeItems, collapsedIds]);

  const toggleCollapse = (id: string) => {
    setCollapsedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const locateTask = (taskId: string) => {
    // Expand any collapsed ancestors so the located task is always visible.
    const toExpand = new Set<string>();
    let cur = taskById.get(taskId)?.parentId ?? null;
    let guard = 0;
    while (cur && guard < 64) {
      toExpand.add(cur);
      cur = taskById.get(cur)?.parentId ?? null;
      guard += 1;
    }
    if (toExpand.size > 0) {
      setCollapsedIds(prev => {
        const next = new Set(prev);
        for (const id of toExpand) next.delete(id);
        return next;
      });
    }
    setExpandedTaskId(taskId);
    setHighlightedTaskId(taskId);
  };

  const openCommitDiff = (sha: string) => {
    if (wsLayout) {
      try {
        wsLayout.open({ panelId: "paseo/commit-diff", params: { sha } }, { placement: { type: "beside" } });
        return;
      } catch {
        // Fallback to copy.
      }
    }
    void copyText(sha).then(() => toast.show(sha.slice(0, 7), { variant: "info" }), () => undefined);
  };

  const openAuthorityRef = (ref: string) => {
    const trimmed = ref.trim();
    if (!trimmed) return;
    if (/^https?:\/\//i.test(trimmed) && typeof rawOpenExternalUrl === "function") {
      void rawOpenExternalUrl(trimmed).catch(() => undefined);
      return;
    }
    if (isLocalPathRef(trimmed) && wsLayout) {
      try {
        wsLayout.open({ panelId: "paseo/file", params: { path: trimmed } }, { placement: { type: "beside" } });
        return;
      } catch {
        // Fallback to copy.
      }
    }
    void copyText(trimmed).then(() => toast.show(trimmed, { variant: "info" }), () => undefined);
  };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* 1. Project Affiliation & Primary Action Bar */}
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
          testID="cockpit-project-picker"
          accessibilityRole="button"
          accessibilityLabel={currentPoolName ?? t("cockpit.projectUnassigned")}
          accessibilityState={{ expanded: poolMenuOpen }}
          onPress={() => setPoolMenuOpen(prev => !prev)}
          hitSlop={6}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            minHeight: minTouch,
            maxWidth: compact ? "100%" : "54%",
            paddingHorizontal: space.sm + 2,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: poolMenuOpen ? colors.accent : colors.border,
            backgroundColor: pressed || poolMenuOpen ? colors.surface2 : colors.surface1,
          })}
        >
          <Icon
            name="FolderKanban"
            size={13}
            color={currentPoolName ? toneColor(theme, "accent", "mark") : colors.foregroundMuted}
          />
          <Text
            numberOfLines={1}
            style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}
          >
            {currentPoolName ?? t("cockpit.projectUnassigned")}
          </Text>
          <Icon name={poolMenuOpen ? "ChevronUp" : "ChevronDown"} size={12} color={colors.foregroundMuted} />
        </Pressable>

        <View style={{ flex: 1 }} />

        <CockpitActionButton
          testID="cockpit-new-task"
          theme={theme}
          compact={compact}
          label={t("cockpit.newTask")}
          icon="Plus"
          size="sm"
          variant="secondary"
          disabled={busyTag !== null}
          onPress={() => onCreateTask(targetWorkspaceId, effectivePoolId)}
        />
        <CockpitActionButton
          testID="cockpit-ai-organize"
          theme={theme}
          compact={compact}
          label={organizing ? t("cockpit.aiOrganizing") : t("cockpit.aiOrganize")}
          icon="Sparkles"
          size="sm"
          tone="accent"
          busy={organizing}
          disabled={organizing}
          onPress={() => onOrganize(targetWorkspaceId, entry?.agentId)}
        />
      </View>

      {/* Lightweight inline project picker dropdown */}
      {poolMenuOpen ? (
        <View
          style={{
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            gap: 4,
            borderBottomWidth: hairline,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cockpit.projectUnassigned")}
            onPress={() => {
              setPoolMenuOpen(false);
              onSelectPool(targetWorkspaceId, null);
            }}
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
                onPress={() => {
                  setPoolMenuOpen(false);
                  onSelectPool(targetWorkspaceId, pool.id);
                }}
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
                <Icon
                  name="FolderKanban"
                  size={14}
                  color={selected ? toneColor(theme, "accent", "mark") : colors.foregroundMuted}
                />
                <Text
                  numberOfLines={1}
                  style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}
                >
                  {pool.name}
                </Text>
                {selected ? <Icon name="Check" size={14} color={toneColor(theme, "accent", "mark")} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.md, gap: space.md, paddingBottom: space.xxl }}
      >
        {/* 2. Space Linked Designs Section */}
        <View style={{ gap: space.xs + 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Palette" size={13} color={toneColor(theme, "accent", "mark")} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("cockpit.designsSectionTitle")}
            </Text>
            {mergedDesigns.length > 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                {mergedDesigns.length}
              </Text>
            ) : null}
          </View>

          {mergedDesigns.length === 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                paddingHorizontal: space.sm + 2,
                paddingVertical: space.sm,
                borderRadius: radius.md,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Icon name="Palette" size={13} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, flex: 1 }}>
                {t("cockpit.noLinkedDesigns")}
              </Text>
            </View>
          ) : (
            <View style={{ gap: space.xs + 2 }}>
              {mergedDesigns.map(design => {
                const stateBadge = lifecycleBadge(design);
                const linkedTasks = design.taskIds
                  .map(id => taskById.get(id))
                  .filter((candidate): candidate is TaskTreeItem => Boolean(candidate));
                return (
                  <View
                    key={`${design.key}/${design.slug}`}
                    style={{
                      padding: space.sm + 2,
                      gap: space.xs + 2,
                      borderRadius: radius.md,
                      borderWidth: hairline,
                      borderColor: colors.border,
                      backgroundColor: colors.surface1,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
                      <Text
                        numberOfLines={1}
                        style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}
                      >
                        {design.title}
                      </Text>
                      <CockpitActionButton
                        theme={theme}
                        compact={compact}
                        icon="ExternalLink"
                        label={t("cockpit.openCanvas")}
                        size="sm"
                        tone="accent"
                        onPress={() =>
                          onOpenDesign({
                            key: design.key,
                            slug: design.slug,
                            taskIds: design.taskIds,
                            workspaceId: targetWorkspaceId,
                            multipleInSpace: mergedDesigns.length > 1,
                          })
                        }
                      />
                    </View>

                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                      <Badge theme={theme} label={stateBadge.label} tone={stateBadge.tone} />
                      {design.openDecisions > 0 ? (
                        <Badge
                          theme={theme}
                          icon="Scale"
                          tone="warning"
                          label={t("cockpit.openDecisionsBadge", { count: design.openDecisions })}
                        />
                      ) : null}
                      {design.needsDevSync ? (
                        <Badge
                          theme={theme}
                          icon="RefreshCw"
                          tone="info"
                          label={t("cockpit.needsDevSyncBadge")}
                        />
                      ) : null}
                      {linkedTasks.map(linked => (
                        <Pressable
                          key={linked.itemId}
                          accessibilityRole="button"
                          accessibilityLabel={linked.title}
                          onPress={() => locateTask(linked.itemId)}
                          hitSlop={6}
                          style={({ pressed }) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 4,
                            minHeight: compact ? 44 : 22,
                            maxWidth: 180,
                            paddingHorizontal: compact ? 10 : 7,
                            borderRadius: radius.full,
                            borderWidth: hairline,
                            borderColor: colors.border,
                            backgroundColor: pressed ? colors.surface2 : colors.surface0,
                          })}
                        >
                          <Icon name="CornerDownRight" size={11} color={colors.foregroundMuted} />
                          <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.meta }}>
                            {linked.title}
                          </Text>
                        </Pressable>
                      ))}
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </View>

        {/* 3. Infinite-Depth WorkNode Task Tree (Primary Focus) */}
        <View style={{ gap: space.xs + 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="GitFork" size={13} color={toneColor(theme, "info", "mark")} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("cockpit.tasksTreeTitle")}
            </Text>
            {treeItems.length > 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                {treeItems.length}
              </Text>
            ) : null}
          </View>

          {loading && !entry ? (
            <View style={{ alignItems: "center", paddingVertical: space.xl }}>
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            </View>
          ) : roots.length === 0 ? (
            <View
              style={{
                alignItems: "center",
                gap: space.sm,
                paddingHorizontal: space.lg,
                paddingVertical: space.xl,
                borderRadius: radius.lg,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <View
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: radius.lg,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: toneColor(theme, "accent", "soft"),
                }}
              >
                <Icon name="GitFork" size={20} color={toneColor(theme, "accent", "mark")} />
              </View>
              <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", textAlign: "center" }}>
                {t("cockpit.emptyTasksTitle")}
              </Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19, textAlign: "center" }}>
                {t("cockpit.emptyTasksHint")}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, marginTop: space.xs }}>
                <CockpitActionButton
                  theme={theme}
                  compact={compact}
                  icon="Plus"
                  label={t("cockpit.newTask")}
                  size="sm"
                  variant="primary"
                  onPress={() => onCreateTask(targetWorkspaceId, effectivePoolId)}
                />
                <CockpitActionButton
                  theme={theme}
                  compact={compact}
                  icon="Sparkles"
                  label={organizing ? t("cockpit.aiOrganizing") : t("cockpit.aiOrganize")}
                  size="sm"
                  tone="accent"
                  busy={organizing}
                  disabled={organizing}
                  onPress={() => onOrganize(targetWorkspaceId, entry?.agentId)}
                />
              </View>
            </View>
          ) : (
            <View style={{ gap: 6 }}>
              {flatNodes.map(node => {
                const task = node.item;
                const visualDepth = Math.min(node.depth, 5);
                const indentPx = visualDepth * 14;
                const hasChildren = node.children.length > 0;
                const isCollapsed = collapsedIds.has(task.itemId);
                const isExpanded = expandedTaskId === task.itemId;
                const isHighlighted = highlightedTaskId === task.itemId;
                const statusTone = taskStatusTone(task.status);
                const undoKey = `${task.projectId}:${task.itemId}`;
                const canUndo = Boolean(task.hasUndo) && !undoneTasks[undoKey];

                const parentKey = task.parentId && taskById.has(task.parentId) ? task.parentId : null;
                const orderedSiblings = siblingOrderByParent.get(parentKey) ?? [];
                const canPromote = Boolean(task.parentId);
                const demoteTarget = computeDemoteParent(treeItems, task.itemId, { orderedSiblingIds: orderedSiblings });
                const canDemote = demoteTarget !== null;
                const snap = task.snapshot;

                return (
                  <View
                    key={task.itemId}
                    testID={`cockpit-task-node-${task.itemId}`}
                    style={{
                      paddingLeft: indentPx,
                      position: "relative",
                    }}
                  >
                    {/* Subtle vertical guide rail for nested nodes */}
                    {visualDepth > 0 ? (
                      <View
                        style={{
                          position: "absolute",
                          left: indentPx - 7,
                          top: 4,
                          bottom: 4,
                          width: 1,
                          backgroundColor: colors.border,
                        }}
                      />
                    ) : null}

                    <View
                      style={{
                        borderRadius: radius.md,
                        borderWidth: hairline,
                        borderColor: isHighlighted
                          ? toneColor(theme, "accent", "line")
                          : isExpanded
                            ? colors.accent
                            : colors.border,
                        backgroundColor: isHighlighted
                          ? toneColor(theme, "accent", "soft")
                          : colors.surface1,
                        overflow: "hidden",
                      }}
                    >
                      {/* Main task row */}
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "flex-start",
                          gap: 6,
                          paddingHorizontal: space.sm,
                          paddingVertical: space.sm,
                        }}
                      >
                        {/* Collapse toggle */}
                        {hasChildren ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={task.title}
                            accessibilityState={{ expanded: !isCollapsed }}
                            onPress={() => toggleCollapse(task.itemId)}
                            hitSlop={8}
                            style={{
                              minWidth: compact ? 44 : 20,
                              minHeight: compact ? 44 : 22,
                              width: compact ? 44 : 20,
                              height: compact ? 44 : 22,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Icon
                              name={isCollapsed ? "ChevronRight" : "ChevronDown"}
                              size={14}
                              color={colors.foregroundMuted}
                            />
                          </Pressable>
                        ) : (
                          <View style={{ width: compact ? 20 : 14 }} />
                        )}

                        {/* Quick status cycler */}
                        <Pressable
                          testID={`cockpit-task-status-${task.itemId}`}
                          accessibilityRole="button"
                          accessibilityLabel={t("cockpit.statusCycleHint", { status: taskStatusLabel(task.status) })}
                          disabled={busyTag !== null}
                          onPress={() => onCycleTaskStatus(task)}
                          hitSlop={8}
                          style={{
                            minWidth: compact ? 44 : 22,
                            minHeight: compact ? 44 : 22,
                            width: compact ? 44 : 22,
                            height: compact ? 44 : 22,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Icon
                            name={taskStatusIcon(task.status)}
                            size={16}
                            color={statusTone === "neutral" ? colors.foregroundMuted : toneColor(theme, statusTone, "mark")}
                          />
                        </Pressable>

                        {/* Task body column: clickable title/summary + sibling design pills (avoids nested <button> on web) */}
                        <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={task.title}
                          accessibilityState={{ expanded: isExpanded }}
                          onPress={() => {
                            setExpandedTaskId(prev => (prev === task.itemId ? null : task.itemId));
                            if (highlightedTaskId === task.itemId) setHighlightedTaskId(null);
                          }}
                          style={{ gap: 5 }}
                        >
                          {/* Title line + Type + Depth + Notion Rollup pill */}
                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                            <Badge
                              theme={theme}
                              label={WORK_TYPE_LABELS[task.workType ?? "requirement"]}
                              tone={WORK_TYPE_TONES[task.workType ?? "requirement"]}
                            />
                            {node.depth >= 3 ? (
                              <View
                                style={{
                                  paddingHorizontal: 5,
                                  paddingVertical: 1,
                                  borderRadius: 4,
                                  backgroundColor: colors.surface2,
                                }}
                              >
                                <Text style={{ color: colors.foregroundMuted, fontSize: 10, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                                  {t("cockpit.depthBadge", { depth: node.depth + 1 })}
                                </Text>
                              </View>
                            ) : null}
                            <Text
                              numberOfLines={isExpanded ? 4 : 2}
                              style={{
                                flexGrow: 1,
                                flexShrink: 1,
                                minWidth: 100,
                                color: task.status === "done" ? colors.foregroundMuted : colors.foreground,
                                fontSize: fontSize.small,
                                fontWeight: "600",
                                lineHeight: 19,
                              }}
                            >
                              {task.title}
                            </Text>
                            {node.rollup.totalDescendants > 0 ? (
                              <Badge
                                theme={theme}
                                tone={node.rollup.progressPct === 100 ? "success" : "info"}
                                label={t("cockpit.rollupProgress", {
                                  done: node.rollup.doneDescendants,
                                  total: node.rollup.totalDescendants,
                                  pct: node.rollup.progressPct,
                                })}
                              />
                            ) : null}
                          </View>

                          {/* Highlighted AI Execution Summary line */}
                          {task.autoSummary?.trim() ? (
                            <View
                              style={{
                                flexDirection: "row",
                                alignItems: "flex-start",
                                gap: 5,
                                paddingHorizontal: 7,
                                paddingVertical: 4,
                                borderRadius: radius.sm,
                                backgroundColor: toneColor(theme, "accent", "soft"),
                              }}
                            >
                              <Icon name="Sparkles" size={12} color={toneColor(theme, "accent", "mark")} />
                              <Text
                                numberOfLines={isExpanded ? 4 : 2}
                                style={{
                                  flex: 1,
                                  minWidth: 0,
                                  color: colors.foreground,
                                  fontSize: fontSize.meta,
                                  lineHeight: 17,
                                }}
                              >
                                {task.autoSummary.trim()}
                              </Text>
                            </View>
                          ) : null}
                        </Pressable>

                          {/* Linked Design micro-pills */}
                          {task.designRefs.length > 0 ? (
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                              {task.designRefs.map(ref => {
                                const info = designTitleByRef.get(ref);
                                const [keyPart, slugPart] = ref.split("/", 2);
                                const label = info?.title ?? slugPart ?? ref;
                                return (
                                  <Pressable
                                    key={ref}
                                    accessibilityRole="button"
                                    accessibilityLabel={label}
                                    onPress={e => {
                                      e?.stopPropagation?.();
                                      if (keyPart && slugPart) {
                                        onOpenDesign({
                                          key: keyPart,
                                          slug: slugPart,
                                          taskIds: [task.itemId],
                                          workspaceId: targetWorkspaceId,
                                          multipleInSpace: mergedDesigns.length > 1,
                                        });
                                      }
                                    }}
                                    hitSlop={6}
                                    style={({ pressed }) => ({
                                      flexDirection: "row",
                                      alignItems: "center",
                                      gap: 4,
                                      minHeight: compact ? 44 : 20,
                                      paddingHorizontal: compact ? 10 : 7,
                                      borderRadius: radius.full,
                                      borderWidth: hairline,
                                      borderColor: toneColor(theme, "accent", "line"),
                                      backgroundColor: pressed ? colors.surface2 : colors.surface0,
                                    })}
                                  >
                                    <Icon name="Palette" size={11} color={toneColor(theme, "accent", "mark")} />
                                    <Text numberOfLines={1} style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, maxWidth: 150 }}>
                                      {label}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          ) : null}
                        </View>
                      </View>

                      {/* Inline expanded detail drawer */}
                      {isExpanded ? (
                        <View
                          style={{
                            paddingHorizontal: space.md,
                            paddingVertical: space.sm + 2,
                            gap: space.sm,
                            borderTopWidth: hairline,
                            borderTopColor: colors.border,
                            backgroundColor: colors.surface0,
                          }}
                        >
                          {/* Full Handover Snapshot */}
                          {snap ? (
                            <View style={{ gap: 6 }}>
                              {snap.goal?.trim() ? (
                                <Text selectable style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>
                                  {`${t("cockpit.snapshotGoal")}: ${snap.goal.trim()}`}
                                </Text>
                              ) : null}

                              {(snap.branch || snap.headCommit) ? (
                                <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                                  {snap.branch ? (
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.sm, backgroundColor: colors.surface2 }}>
                                      <Icon name="GitBranch" size={11} color={colors.foregroundMuted} />
                                      <Text style={{ color: colors.foreground, fontSize: fontSize.meta }}>{snap.branch}</Text>
                                    </View>
                                  ) : null}
                                  {snap.headCommit ? (
                                    <Pressable
                                      accessibilityRole="button"
                                      accessibilityLabel={snap.headCommit.slice(0, 7)}
                                      onPress={() => openCommitDiff(snap.headCommit!)}
                                      hitSlop={6}
                                      style={({ pressed }) => ({
                                        flexDirection: "row",
                                        alignItems: "center",
                                        gap: 4,
                                        minHeight: compact ? 44 : 22,
                                        paddingHorizontal: compact ? 10 : 7,
                                        borderRadius: radius.sm,
                                        borderWidth: hairline,
                                        borderColor: toneColor(theme, "info", "line"),
                                        backgroundColor: pressed ? colors.surface2 : toneColor(theme, "info", "soft"),
                                      })}
                                    >
                                      <Icon name="GitCommitHorizontal" size={11} color={toneColor(theme, "info", "mark")} />
                                      <Text style={{ color: toneColor(theme, "info", "text"), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                                        {snap.headCommit.slice(0, 7)}
                                      </Text>
                                    </Pressable>
                                  ) : null}
                                </View>
                              ) : null}

                              {snap.completed?.length ? (
                                <View style={{ gap: 3 }}>
                                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                                    {t("detail.snapshotCompleted")}
                                  </Text>
                                  {snap.completed.map((line, i) => (
                                    <View key={`${i}-${line}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 5 }}>
                                      <Icon name="Check" size={12} color={toneColor(theme, "success", "mark")} />
                                      <Text selectable style={{ flex: 1, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>
                                        {line}
                                      </Text>
                                    </View>
                                  ))}
                                </View>
                              ) : null}

                              {snap.verified?.trim() ? (
                                <View
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "flex-start",
                                    gap: 5,
                                    paddingHorizontal: space.sm,
                                    paddingVertical: 5,
                                    borderRadius: radius.sm,
                                    backgroundColor: toneColor(theme, "success", "soft"),
                                  }}
                                >
                                  <Icon name="ShieldCheck" size={13} color={toneColor(theme, "success", "mark")} />
                                  <Text selectable style={{ flex: 1, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>
                                    {snap.verified.trim()}
                                  </Text>
                                </View>
                              ) : null}

                              {snap.nextSteps?.length ? (
                                <View style={{ gap: 3 }}>
                                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                                    {t("detail.snapshotNext")}
                                  </Text>
                                  {snap.nextSteps.map((step, i) => (
                                    <Text key={`${i}-${step}`} selectable style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>
                                      {`→ ${step}`}
                                    </Text>
                                  ))}
                                </View>
                              ) : null}

                              {snap.authorityRefs?.length ? (
                                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                                  {snap.authorityRefs.map(ref => (
                                    <Pressable
                                      key={ref}
                                      accessibilityRole="button"
                                      accessibilityLabel={ref}
                                      onPress={() => openAuthorityRef(ref)}
                                      hitSlop={6}
                                      style={({ pressed }) => ({
                                        flexDirection: "row",
                                        alignItems: "center",
                                        gap: 4,
                                        minHeight: compact ? 44 : 22,
                                        paddingHorizontal: compact ? 10 : 7,
                                        borderRadius: radius.sm,
                                        borderWidth: hairline,
                                        borderColor: colors.border,
                                        backgroundColor: pressed ? colors.surface2 : colors.surface1,
                                      })}
                                    >
                                      <Icon name={isLocalPathRef(ref) ? "FileCode2" : "Link2"} size={11} color={toneColor(theme, "accent", "mark")} />
                                      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.meta, maxWidth: 200 }}>
                                        {ref}
                                      </Text>
                                    </Pressable>
                                  ))}
                                </View>
                              ) : null}
                            </View>
                          ) : null}

                          {/* Body preview */}
                          {task.body?.trim() ? (
                            <View style={{ gap: 3 }}>
                              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                                {t("cockpit.bodyPreview")}
                              </Text>
                              {typeof HostMarkdown === "function" ? (
                                createElement(HostMarkdown, null, task.body.trim().slice(0, 1200))
                              ) : (
                                <Text numberOfLines={6} selectable style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                                  {task.body.trim()}
                                </Text>
                              )}
                            </View>
                          ) : null}

                          {/* Clean action toolbar */}
                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingTop: 2 }}>
                            <CockpitActionButton
                              theme={theme}
                              compact={compact}
                              icon="Plus"
                              label={t("cockpit.addSubtask")}
                              size="sm"
                              variant="secondary"
                              disabled={busyTag !== null}
                              onPress={() => onAddSubtask(targetWorkspaceId, task, effectivePoolId)}
                            />
                            {canPromote ? (
                              <CockpitActionButton
                                theme={theme}
                                compact={compact}
                                icon="ArrowLeftToLine"
                                label={t("cockpit.promoteLevel")}
                                size="sm"
                                variant="ghost"
                                disabled={busyTag !== null}
                                onPress={() => {
                                  const nextParent = computePromoteParent(treeItems, task.itemId);
                                  if (nextParent !== undefined) {
                                    onChangeParent(task, nextParent, `promote:${task.itemId}`);
                                  }
                                }}
                              />
                            ) : null}
                            {canDemote ? (
                              <CockpitActionButton
                                theme={theme}
                                compact={compact}
                                icon="ArrowRightToLine"
                                label={t("cockpit.demoteLevel")}
                                size="sm"
                                variant="ghost"
                                disabled={busyTag !== null}
                                onPress={() => {
                                  if (demoteTarget) {
                                    onChangeParent(task, demoteTarget, `demote:${task.itemId}`);
                                  }
                                }}
                              />
                            ) : null}
                            <CockpitActionButton
                              theme={theme}
                              compact={compact}
                              icon="ArrowUpRight"
                              label={t("cockpit.spinoffToSpace")}
                              size="sm"
                              tone="info"
                              disabled={busyTag !== null}
                              onPress={() => onSpinoffTask(task, effectivePoolId)}
                            />
                            <CockpitActionButton
                              theme={theme}
                              compact={compact}
                              icon="PanelRightOpen"
                              label={t("cockpit.sidePeek")}
                              size="sm"
                              variant="ghost"
                              onPress={() => onOpenSidePeek(task)}
                            />
                            {canUndo ? (
                              <CockpitActionButton
                                theme={theme}
                                compact={compact}
                                icon="RotateCcw"
                                label={t("cockpit.undoTransition")}
                                size="sm"
                                tone="warning"
                                disabled={busyTag !== null}
                                onPress={() => onUndoTask(task.projectId, task.itemId)}
                              />
                            ) : null}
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
    </View>
  );
}

/**
 * Right-split Space Cockpit panel (`project-notes`).
 * Strictly 2 isomorphic tabs:
 * - `Current Space`: Live Space detail (project affiliation, Space designs, infinite-depth task tree)
 * - `Global`: NeedsYou blocker strip, project filter & search, all Spaces -> drills into the exact same `<SpaceDetailView>`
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
  const minTouch = layout.compact ? 44 : 32;
  const wsLayout = useSafeWorkspaceLayout(workspaceId);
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

  const metaPoolId = useSafeWorkspacePoolId(workspaceId);

  const [activeTab, setActiveTab] = useState<CockpitTab>("space");
  const [inbox, setInbox] = useState<SpaceInboxSnapshot | null>(null);
  const [pools, setPools] = useState<Pool[]>([]);
  const [projects, setProjects] = useState<BoardProject[]>([]);
  const [designs, setDesigns] = useState<DesignLibraryEntryView[]>([]);
  const [poolOverrides, setPoolOverrides] = useState<Record<string, string | null | undefined>>({});

  const [loading, setLoading] = useState(true);
  const [organizing, setOrganizing] = useState(false);
  const [busyTag, setBusyTag] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [undoneTasks, setUndoneTasks] = useState<Record<string, boolean>>({});

  // Global tab filters & drill-down state
  const [poolFilter, setPoolFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [showEmbeddedChat, setShowEmbeddedChat] = useState(false);

  // Unified TaskCreateSheet modal state
  const [sheet, setSheet] = useState<{
    open: boolean;
    mode: "create" | "subtask" | "spinoff";
    workspaceId: string | null;
    draft?: TaskCreateDraft;
  }>({ open: false, mode: "create", workspaceId });

  const mountedRef = useRef(true);
  const lastHintSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Honor external `services.openCockpit(workspaceId, tab)` tab hints.
  useEffect(() => {
    const checkHint = () => {
      const hint = services?.getCockpitTabHint?.(workspaceId);
      if (hint && hint.seq > lastHintSeqRef.current) {
        lastHintSeqRef.current = hint.seq;
        setActiveTab(hint.tab);
        if (hint.tab === "space") setSelectedSpaceId(null);
      }
    };
    checkHint();
    return services?.subscribeCockpitTab?.(checkHint);
  }, [services, workspaceId]);

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [inboxRes, taxRes, projRes, designRes] = await Promise.all([
        readInbox({}),
        readTaxonomy({}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })),
        readProjects({}).catch(() => ({ projects: [] as BoardProject[] })),
        listDesigns({ filter: "designs", workspaceId }).catch(() => ({ designs: [] as DesignLibraryEntryView[] })),
      ]);
      if (!mountedRef.current) return;
      setInbox(inboxRes);
      setPools(taxRes.pools ?? []);
      setProjects(projRes.projects ?? []);
      setDesigns((designRes.designs ?? []).filter(d => d.kind !== "report" && d.key !== "reports"));
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!silent) setError(err instanceof Error ? err.message : t("board.readFailed"));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [readInbox, readTaxonomy, readProjects, listDesigns, workspaceId]);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  // Zero-polling real-time sync via global workspace state subscription.
  useSafeSubscription("*", () => {
    void loadAll(true);
  });

  const repos = useMemo(
    () => repoOptionsOf(projects),
    [projects],
  );

  const currentSpaceEntry = useMemo(
    () => inbox?.spaces.find(entry => entry.workspaceId === workspaceId) ?? null,
    [inbox, workspaceId],
  );

  const selectedSpaceEntry = useMemo(
    () => (selectedSpaceId ? inbox?.spaces.find(entry => entry.workspaceId === selectedSpaceId) ?? null : null),
    [inbox, selectedSpaceId],
  );

  const needsYouCount = inbox?.totals.needsYouCount ?? 0;
  const activeSpacesCount = useMemo(
    () => (inbox?.spaces ?? []).filter(s => !s.archived).length,
    [inbox],
  );
  const currentActiveTaskCount = useMemo(
    () => (currentSpaceEntry?.linkedTasks ?? []).filter(task => task.status !== "done").length,
    [currentSpaceEntry],
  );

  // Sync panel tab title using stable destructured `setTitle`.
  const { setTitle } = tab ?? {};
  useEffect(() => {
    if (typeof setTitle !== "function") return;
    if (needsYouCount > 0) {
      setTitle(t("boot.headerHubNeeds", { count: needsYouCount }));
    } else if (currentActiveTaskCount > 0) {
      setTitle(t("boot.headerHubLabel", { count: currentActiveTaskCount }));
    } else {
      setTitle(t("boot.headerHubTitle"));
    }
  }, [setTitle, needsYouCount, currentActiveTaskCount]);

  const workspaceAgentId = useMemo(() => {
    if (currentSpaceEntry?.agentId) return currentSpaceEntry.agentId;
    const fromDir = services?.directory.ready()
      ? services.directory.list().find(agent => agent.workspaceId === workspaceId)?.id
      : undefined;
    return fromDir ?? null;
  }, [currentSpaceEntry, services, workspaceId]);

  const handleSelectPool = useCallback(async (targetWsId: string, poolId: string | null) => {
    setPoolOverrides(prev => ({ ...prev, [targetWsId]: poolId }));
    setBusyTag(`pool:${targetWsId}`);
    setError(null);
    try {
      await setSpaceProject({ workspaceId: targetWsId, poolId, migrateSpaceTasks: true });
      if (!mountedRef.current) return;
      toast.show(t("cockpit.projectSwitched"), { variant: "success" });
      void loadAll(true);
    } catch (err) {
      if (!mountedRef.current) return;
      setPoolOverrides(prev => ({ ...prev, [targetWsId]: undefined }));
      setError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      if (mountedRef.current) setBusyTag(null);
    }
  }, [setSpaceProject, toast, loadAll]);

  const handleOrganize = useCallback(async (targetWsId: string, targetAgentId?: string | null) => {
    if (organizing) return;
    setOrganizing(true);
    setError(null);
    try {
      const res = await reconcileNow({
        scope: "workspace",
        workspaceId: targetWsId,
        ...(targetAgentId ? { agentId: targetAgentId } : {}),
        dryRun: false,
      });
      if (!mountedRef.current) return;
      if (res.aiStatus === "unavailable" || res.aiStatus === "failed") {
        const reason = res.error || res.skippedReason || t("board.operationFailed");
        toast.show(t("cockpit.aiUnavailable", { error: reason }), { variant: "warning" });
      } else {
        toast.show(t("boot.summaryDone"), { variant: "success" });
      }
      await loadAll(true);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : t("board.operationFailed");
      toast.error(msg);
      setError(msg);
    } finally {
      if (mountedRef.current) setOrganizing(false);
    }
  }, [organizing, reconcileNow, toast, loadAll]);

  const handleCycleTaskStatus = useCallback(async (task: SpaceInboxTask) => {
    if (busyTag) return;
    const nextStatus = nextCycleStatus(task.status);
    setBusyTag(`status:${task.itemId}`);
    setError(null);
    // Optimistic update inside current inbox snapshot
    setInbox(prev => {
      if (!prev) return prev;
      return {
        ...prev,
        spaces: prev.spaces.map(sp => ({
          ...sp,
          linkedTasks: sp.linkedTasks.map(item => (
            item.itemId === task.itemId ? { ...item, status: nextStatus } : item
          )),
        })),
      };
    });
    try {
      await writeBoard({
        projectId: task.projectId,
        requestId: nextCockpitRequestId(),
        operation: {
          type: "update",
          id: task.itemId,
          expectedRevision: task.revision,
          fields: { status: nextStatus },
        },
      });
      if (mountedRef.current) void loadAll(true);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("board.operationFailed"));
        void loadAll(true);
      }
    } finally {
      if (mountedRef.current) setBusyTag(null);
    }
  }, [busyTag, writeBoard, loadAll]);

  const handleChangeParent = useCallback(async (task: SpaceInboxTask, nextParentId: string | null, tag: string) => {
    if (busyTag) return;
    setBusyTag(tag);
    setError(null);
    try {
      await writeBoard({
        projectId: task.projectId,
        requestId: nextCockpitRequestId(),
        operation: {
          type: "update",
          id: task.itemId,
          expectedRevision: task.revision,
          fields: { parentId: nextParentId },
        },
      });
      if (mountedRef.current) void loadAll(true);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("board.operationFailed"));
      }
    } finally {
      if (mountedRef.current) setBusyTag(null);
    }
  }, [busyTag, writeBoard, loadAll]);

  const handleUndoTask = useCallback(async (projectId: string, itemId: string) => {
    const key = `${projectId}:${itemId}`;
    if (busyTag) return;
    setBusyTag(`undo:${key}`);
    setError(null);
    try {
      await undoTaskTransition({ projectId, itemId });
      if (!mountedRef.current) return;
      setUndoneTasks(prev => ({ ...prev, [key]: true }));
      toast.show(t("cockpit.undoAutoSuccess"), { variant: "success" });
      void loadAll(true);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      if (mountedRef.current) setBusyTag(null);
    }
  }, [busyTag, undoTaskTransition, toast, loadAll]);

  const handleDismissNeedsYou = useCallback(async (designRefs: string[]) => {
    if (!designRefs.length) return;
    const refSet = new Set(designRefs);
    setInbox(prev => {
      if (!prev) return prev;
      const nextNeeds = prev.needsYou.filter(item => !(item.designKey && item.designSlug && refSet.has(`${item.designKey}/${item.designSlug}`)));
      return { ...prev, needsYou: nextNeeds, totals: { ...prev.totals, needsYouCount: nextNeeds.length } };
    });
    try {
      await dismissNeedsYou({ designRefs });
      if (mountedRef.current) {
        toast.show(t("cockpit.needsYouDismissed"), { variant: "success" });
        void loadAll(true);
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("board.operationFailed"));
        void loadAll(true);
      }
    }
  }, [dismissNeedsYou, toast, loadAll]);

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
    openScreen({ screenId: "notes" });
  }, [navigation, services, openScreen]);

  const openDesignCanvas = useCallback((design: {
    key: string;
    slug: string;
    taskIds?: readonly string[];
    workspaceId?: string | null;
    multipleInSpace?: boolean;
  }) => {
    const taskId = design.taskIds?.[0] ?? null;
    const targetEntry = design.workspaceId
      ? inbox?.spaces.find(entry => entry.workspaceId === design.workspaceId) ?? null
      : null;
    const hasMultipleDesigns = Boolean(design.multipleInSpace) || (targetEntry?.linkedDesigns.length ?? 0) > 1;
    if (hasMultipleDesigns && typeof openScreen === "function") {
      openScreen({
        screenId: "notes",
        params: {
          view: "design",
          design: `${design.key}/${design.slug}`,
          slug: design.slug,
          ...(taskId ? { itemId: taskId } : {}),
        },
      });
      return;
    }
    if (design.workspaceId === workspaceId) {
      if (services?.openLatestDesignDialog?.(workspaceId, workspaceAgentId ?? undefined, taskId ?? undefined)) return;
    }
    if (taskId && (!design.workspaceId || design.workspaceId === workspaceId)) {
      if (services?.openDesignDialog?.(taskId, workspaceAgentId ?? undefined)) return;
    }
    openScreen({
      screenId: "notes",
      params: {
        view: "design",
        design: `${design.key}/${design.slug}`,
        slug: design.slug,
        ...(taskId ? { itemId: taskId } : {}),
      },
    });
  }, [inbox, workspaceId, workspaceAgentId, services, openScreen]);

  const openSidePeek = useCallback((task: SpaceInboxTask) => {
    const peekParams: PagePeekParams = {
      entityType: "task",
      entityId: task.itemId,
      projectId: task.projectId,
    };
    if (services?.openPagePeek?.(workspaceId, peekParams)) return;
    if (wsLayout) {
      try {
        wsLayout.open({ panelId: "page-peek", params: peekParams }, { placement: { type: "beside" } });
        return;
      } catch {
        // Fall through to full screen.
      }
    }
    openScreen({ screenId: "notes", params: { itemId: task.itemId, projectId: task.projectId } });
  }, [services, workspaceId, wsLayout, openScreen]);

  const handleNeedsYouJump = useCallback((item: NeedsYouItem) => {
    if (item.designKey && item.designSlug) {
      openDesignCanvas({
        key: item.designKey,
        slug: item.designSlug,
        taskIds: item.itemId ? [item.itemId] : [],
        workspaceId: item.workspaceId ?? null,
      });
      return;
    }
    if (item.workspaceId && inbox?.spaces.some(s => s.workspaceId === item.workspaceId)) {
      setActiveTab("global");
      setSelectedSpaceId(item.workspaceId);
      setShowEmbeddedChat(Boolean(item.agentId));
      return;
    }
    openTargetSpace({ workspaceId: item.workspaceId, agentId: item.agentId });
  }, [openDesignCanvas, inbox, openTargetSpace]);

  const filteredSpaces = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return (inbox?.spaces ?? []).filter(sp => {
      if (poolFilter && sp.poolId !== poolFilter) return false;
      if (!needle) return true;
      const summary = latestSpaceSummary(sp);
      const taskTitles = sp.linkedTasks.map(task => task.title).join(" ");
      return `${sp.title} ${sp.poolName ?? ""} ${summary} ${taskTitles}`.toLowerCase().includes(needle);
    });
  }, [inbox, poolFilter, searchQuery]);

  const HostAgentChat = safeUiExport("AgentChat") as ComponentType<HostAgentChatProps> | undefined;

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Minimal 2-Tab Header: Current Space | Global + 1 Fullscreen Overview Icon */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: space.xs + 2,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <View
          accessibilityRole="tablist"
          style={{
            flex: 1,
            flexDirection: "row",
            padding: 3,
            gap: 3,
            borderRadius: radius.md,
            backgroundColor: colors.surface2,
          }}
        >
          {(
            [
              {
                id: "space" as const,
                label: t("cockpit.tabCurrentSpace"),
                icon: "Layers",
                count: currentActiveTaskCount > 0 ? currentActiveTaskCount : undefined,
                alert: false,
              },
              {
                id: "global" as const,
                label: t("cockpit.tabGlobal"),
                icon: "Globe",
                count: needsYouCount > 0 ? needsYouCount : activeSpacesCount > 0 ? activeSpacesCount : undefined,
                alert: needsYouCount > 0,
              },
            ]
          ).map(option => {
            const selected = activeTab === option.id;
            return (
              <Pressable
                key={option.id}
                testID={`cockpit-tab-${option.id}`}
                accessibilityRole="tab"
                accessibilityLabel={option.label}
                accessibilityState={{ selected }}
                onPress={() => {
                  setActiveTab(option.id);
                  if (option.id === "space") setSelectedSpaceId(null);
                }}
                style={({ pressed }) => ({
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  minHeight: minTouch,
                  paddingHorizontal: space.sm,
                  borderRadius: radius.sm,
                  backgroundColor: selected ? colors.surface0 : pressed ? colors.surface1 : "transparent",
                  borderWidth: selected ? hairline : 0,
                  borderColor: colors.border,
                })}
              >
                <Icon
                  name={option.icon}
                  size={13}
                  color={selected ? toneColor(theme, "accent", "mark") : colors.foregroundMuted}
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
                {option.alert ? <StatusDot theme={theme} tone="warning" size={7} /> : null}
                {option.count !== undefined ? (
                  <Text
                    style={{
                      color: option.alert ? toneColor(theme, "warning", "text") : colors.foregroundMuted,
                      fontSize: fontSize.meta,
                      fontWeight: option.alert ? "700" : "500",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {option.count}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        <IconButton
          theme={theme}
          icon="Maximize2"
          label={t("cockpit.openFullscreen")}
          onPress={() => openScreen({ screenId: "notes" })}
        />
      </View>

      {error ? (
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
          <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} />
        </View>
      ) : null}

      {/* Tab 1: Current Space — direct <SpaceDetailView> */}
      {activeTab === "space" ? (
        <SpaceDetailView
          theme={theme}
          compact={layout.compact}
          targetWorkspaceId={workspaceId}
          hostWorkspaceId={workspaceId}
          entry={currentSpaceEntry}
          pools={pools}
          poolIdOverride={poolOverrides[workspaceId]}
          metaPoolId={metaPoolId}
          extraDesigns={designs}
          loading={loading}
          organizing={organizing}
          busyTag={busyTag}
          undoneTasks={undoneTasks}
          wsLayout={wsLayout}
          onSelectPool={(wsId, poolId) => { void handleSelectPool(wsId, poolId); }}
          onOrganize={(wsId, agentId) => { void handleOrganize(wsId, agentId); }}
          onCreateTask={(wsId, poolId) =>
            setSheet({
              open: true,
              mode: "create",
              workspaceId: wsId,
              draft: { poolId },
            })
          }
          onAddSubtask={(wsId, task, fallbackPoolId) =>
            setSheet({
              open: true,
              mode: "subtask",
              workspaceId: wsId,
              draft: {
                parentId: task.itemId,
                parentTitle: task.title,
                parentProjectId: task.projectId,
                poolId: task.poolId ?? fallbackPoolId,
                repoId: task.repoId ?? null,
              },
            })
          }
          onSpinoffTask={(task, fallbackPoolId) =>
            setSheet({
              open: true,
              mode: "spinoff",
              workspaceId: null,
              draft: buildSpinoffDraft(task, fallbackPoolId, task.repoId ?? null),
            })
          }
          onCycleTaskStatus={task => { void handleCycleTaskStatus(task); }}
          onChangeParent={(task, nextParentId, tag) => { void handleChangeParent(task, nextParentId, tag); }}
          onUndoTask={(projectId, itemId) => { void handleUndoTask(projectId, itemId); }}
          onOpenSidePeek={openSidePeek}
          onOpenDesign={openDesignCanvas}
        />
      ) : selectedSpaceEntry ? (
        /* Tab 2 Drill-down: Exact same <SpaceDetailView> + Back header + Live AgentChat + Jump */
        <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
          <View
            testID="cockpit-drilldown-header"
            style={{
              gap: space.xs + 2,
              paddingHorizontal: space.md,
              paddingVertical: space.xs + 2,
              borderBottomWidth: hairline,
              borderBottomColor: colors.border,
              backgroundColor: colors.surface1,
              ...(layout.compact
                ? { flexDirection: "column" }
                : { flexDirection: "row", flexWrap: "wrap", alignItems: "center" }),
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.xs + 2,
                ...(layout.compact ? {} : { flex: 1, minWidth: 160 }),
              }}
            >
              <CockpitActionButton
                theme={theme}
                compact={layout.compact}
                icon="ArrowLeft"
                label={t("cockpit.backToGlobal")}
                size="sm"
                variant="ghost"
                onPress={() => {
                  setSelectedSpaceId(null);
                  setShowEmbeddedChat(false);
                }}
              />
              <Text
                numberOfLines={1}
                style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}
              >
                {selectedSpaceEntry.title}
              </Text>
            </View>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: space.xs + 2,
              }}
            >
              {selectedSpaceEntry.agentId ? (
                <CockpitActionButton
                  theme={theme}
                  compact={layout.compact}
                  icon="MessageSquare"
                  label={showEmbeddedChat ? t("cockpit.hideAgentChat") : t("cockpit.openAgentChat")}
                  size="sm"
                  tone={showEmbeddedChat ? "accent" : undefined}
                  variant={showEmbeddedChat ? "secondary" : "ghost"}
                  onPress={() => setShowEmbeddedChat(prev => !prev)}
                />
              ) : null}
              <CockpitActionButton
                theme={theme}
                compact={layout.compact}
                icon="ArrowUpRight"
                label={t("cockpit.inboxOpenAgent")}
                size="sm"
                variant="secondary"
                onPress={() => openTargetSpace(selectedSpaceEntry)}
              />
            </View>
          </View>

          {/* Guarded embedded live AgentChat */}
          {showEmbeddedChat && selectedSpaceEntry.agentId ? (
            typeof HostAgentChat === "function" ? (
              <View
                style={{
                  height: layout.compact ? 300 : 360,
                  borderBottomWidth: hairline,
                  borderBottomColor: colors.border,
                  backgroundColor: colors.surface0,
                }}
              >
                {createElement(HostAgentChat, {
                  agentId: selectedSpaceEntry.agentId,
                  hostId: host.id,
                })}
              </View>
            ) : (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.md,
                  paddingVertical: space.sm,
                  borderBottomWidth: hairline,
                  borderBottomColor: colors.border,
                  backgroundColor: colors.surface1,
                }}
              >
                <Icon name="MessageSquare" size={14} color={colors.foregroundMuted} />
                <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                  {t("cockpit.agentChatFallback")}
                </Text>
                <Button
                  theme={theme}
                  label={t("cockpit.inboxOpenAgent")}
                  size="sm"
                  tone="accent"
                  onPress={() => openTargetSpace(selectedSpaceEntry)}
                />
              </View>
            )
          ) : null}

          <SpaceDetailView
            theme={theme}
            compact={layout.compact}
            targetWorkspaceId={selectedSpaceEntry.workspaceId}
            hostWorkspaceId={workspaceId}
            entry={selectedSpaceEntry}
            pools={pools}
            poolIdOverride={poolOverrides[selectedSpaceEntry.workspaceId]}
            metaPoolId={selectedSpaceEntry.workspaceId === workspaceId ? metaPoolId : null}
            extraDesigns={designs}
            loading={loading}
            organizing={organizing}
            busyTag={busyTag}
            undoneTasks={undoneTasks}
            wsLayout={wsLayout}
            onSelectPool={(wsId, poolId) => { void handleSelectPool(wsId, poolId); }}
            onOrganize={(wsId, agentId) => { void handleOrganize(wsId, agentId); }}
            onCreateTask={(wsId, poolId) =>
              setSheet({
                open: true,
                mode: "create",
                workspaceId: wsId,
                draft: { poolId },
              })
            }
            onAddSubtask={(wsId, task, fallbackPoolId) =>
              setSheet({
                open: true,
                mode: "subtask",
                workspaceId: wsId,
                draft: {
                  parentId: task.itemId,
                  parentTitle: task.title,
                  poolId: task.poolId ?? fallbackPoolId,
                  repoId: task.repoId ?? null,
                },
              })
            }
            onSpinoffTask={(task, fallbackPoolId) =>
              setSheet({
                open: true,
                mode: "spinoff",
                workspaceId: null,
                draft: buildSpinoffDraft(task, fallbackPoolId, task.repoId ?? null),
              })
            }
            onCycleTaskStatus={task => { void handleCycleTaskStatus(task); }}
            onChangeParent={(task, nextParentId, tag) => { void handleChangeParent(task, nextParentId, tag); }}
            onUndoTask={(projectId, itemId) => { void handleUndoTask(projectId, itemId); }}
            onOpenSidePeek={openSidePeek}
            onOpenDesign={openDesignCanvas}
          />
        </View>
      ) : (
        /* Tab 2: Global List */
        <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
          <NeedsYouStrip
            theme={theme}
            items={inbox?.needsYou ?? []}
            compact={layout.compact}
            onJump={handleNeedsYouJump}
            onDismiss={entry => {
              if (entry.designKey && entry.designSlug) {
                void handleDismissNeedsYou([`${entry.designKey}/${entry.designSlug}`]);
              }
            }}
            onClearAll={() => {
              const refs = (inbox?.needsYou ?? [])
                .filter(entry => entry.designKey && entry.designSlug)
                .map(entry => `${entry.designKey}/${entry.designSlug}`);
              if (refs.length) void handleDismissNeedsYou(refs);
            }}
          />

          {/* Project filter chips + Search bar */}
          <View
            style={{
              gap: space.xs + 2,
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              borderBottomWidth: hairline,
              borderBottomColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            {pools.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={{ flexGrow: 0, flexShrink: 0 }}
                contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}
              >
                <Chip
                  theme={theme}
                  label={t("cockpit.allPools")}
                  selected={poolFilter === null}
                  onPress={() => setPoolFilter(null)}
                />
                {pools.map(pool => (
                  <Chip
                    key={pool.id}
                    theme={theme}
                    label={pool.name}
                    selected={poolFilter === pool.id}
                    onPress={() => setPoolFilter(prev => (prev === pool.id ? null : pool.id))}
                  />
                ))}
              </ScrollView>
            ) : null}

            <SearchField
              theme={theme}
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder={t("cockpit.searchSpacesPlaceholder")}
              accessibilityLabel={t("cockpit.searchSpacesPlaceholder")}
              grow={false}
            />
          </View>

          <ScrollView
            style={{ flex: 1, minHeight: 0 }}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ padding: space.md, gap: space.sm, paddingBottom: space.xxl }}
          >
            {loading && !inbox ? (
              <View style={{ alignItems: "center", paddingVertical: space.xl }}>
                <ActivityIndicator size="small" color={colors.foregroundMuted} />
              </View>
            ) : filteredSpaces.length === 0 ? (
              <EmptyState
                theme={theme}
                icon="Inbox"
                tone="neutral"
                title={t("cockpit.inboxEmpty")}
              />
            ) : (
              filteredSpaces.map(sp => {
                const summary = latestSpaceSummary(sp);
                const taskCount = sp.linkedTasks.length;
                const designCount = sp.linkedDesigns.length;
                const isCurrent = sp.workspaceId === workspaceId;
                return (
                  <Pressable
                    key={sp.workspaceId}
                    testID={`cockpit-global-space-${sp.workspaceId}`}
                    accessibilityRole="button"
                    accessibilityLabel={sp.title}
                    onPress={() => {
                      setSelectedSpaceId(sp.workspaceId);
                      setShowEmbeddedChat(false);
                    }}
                    style={({ pressed }) => ({
                      padding: space.md,
                      gap: 6,
                      borderRadius: radius.lg,
                      borderWidth: hairline,
                      borderColor: isCurrent ? toneColor(theme, "accent", "line") : colors.border,
                      backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    })}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <StatusDot theme={theme} tone={spaceIndicatorTone(sp)} size={8} />
                      <Text
                        numberOfLines={1}
                        style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}
                      >
                        {sp.title}
                      </Text>
                      {sp.poolName ? (
                        <Badge theme={theme} label={sp.poolName} tone="accent" />
                      ) : null}
                      <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />
                    </View>

                    <Text
                      numberOfLines={2}
                      style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}
                    >
                      {summary}
                    </Text>

                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                        {t("cockpit.spaceCountsMeta", { tasks: taskCount, designs: designCount })}
                      </Text>
                      {sp.updatedAt ? (
                        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                          {`· ${relativeTime(sp.updatedAt)}`}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })
            )}
          </ScrollView>
        </View>
      )}

      {/* Context-aware Task Create / Subtask / Spinoff Sheet */}
      <TaskCreateSheet
        open={sheet.open}
        onClose={() => setSheet(prev => ({ ...prev, open: false }))}
        theme={theme}
        hostId={host.id}
        compact={layout.compact}
        pools={pools}
        repos={repos}
        workspaceId={sheet.workspaceId}
        mode={sheet.mode}
        initialDraft={sheet.draft}
        onCreated={() => { void loadAll(true); }}
        onOpenAgent={agentId => navigation?.openAgent?.({ agentId })}
        onOpenWorkspace={wsId => navigation?.openWorkspace?.({ workspaceId: wsId })}
      />
    </View>
  );
}
