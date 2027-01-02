import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { resolvePoolDisplayName, resolveSpaceDisplayTitle, sanitizeDesignLabel } from "../shared/display-labels";
import { reconcileNowRpc } from "../shared/reconcile";
import { sanitizeUserFacingSummary } from "../shared/schema";
import type { NeedsYouItem, SpaceInboxDesign, SpaceInboxEntry, SpaceInboxSnapshot, SpaceInboxTask } from "../shared/space-checklist";
import type { Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import {
  Badge,
  Banner,
  Button,
  Chip,
  ChipBar,
  EmptyState,
  NO_WRAP_LABEL,
  SearchField,
  Skeleton,
  Spacer,
  StatusDot,
  VirtualFlatList,
  cardElevation,
  clampedPillLabel,
  control,
  errorMessage,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  isDarkTheme,
  radius,
  relativeTime,
  space,
  toneColor,
  withAlpha,
  type Tone,
} from "./kit";
import { isWeb, webHoverProps } from "./platform/capabilities";
import { buildDesignTitleMap } from "./primitives/task-detail-shared";
import { cleanSummaryDisplay } from "./primitives/task-snapshot-card";
import { StatusGlyph } from "./primitives/task-status";
import { invalidateProjectNotesQueries } from "./queries/keys";
import { NeedsYouStrip } from "./needs-you-strip";

const TWO_COLUMN_MIN_WIDTH = 960;
const MAX_VISIBLE_TASKS_PER_CARD = 6;

export interface SpacesGlobalViewProps {
  theme: PluginTheme;
  hostId: string;
  width: number;
  compact: boolean;
  spaceInbox: SpaceInboxSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  error?: string | null;
  pools: readonly Pool[];
  poolId: string | null;
  onSelectPool: (poolId: string | null) => void;
  search: string;
  onChangeSearch: (value: string) => void;
  onRefresh: () => void;
  onStartSpace?: () => void;
  startingSpace?: boolean;
  onOpenSpace: (entry: SpaceInboxEntry) => void;
  onOpenTask: (task: SpaceInboxTask) => void;
  onOpenDesign: (design: SpaceInboxDesign, entry: SpaceInboxEntry) => void;
  onJumpNeedsYou: (entry: NeedsYouItem) => void;
  onDismissNeedsYou: (entry: NeedsYouItem) => void;
  onClearAllNeedsYou: () => void;
  /** Optional custom reconcile handler; defaults to calling `reconcileNowRpc` directly. */
  onReconcileSpace?: (entry: SpaceInboxEntry) => Promise<void> | void;
  /** Whether to render the integrated NeedsYouStrip below the overview bar (default: true). */
  showNeedsYouStrip?: boolean;
}

function spaceDisplayTitle(entry: SpaceInboxEntry): string {
  return resolveSpaceDisplayTitle({
    wsTitle: entry.title,
    taskTitles: entry.linkedTasks.map(task => task.title),
    archived: entry.archived,
    formatMultiTask: (first, count) => t("boot.spaceMultiTaskTitle", { title: first, count }),
    untitledFallback: t("boot.spaceUntitled"),
    archivedFallback: t("boot.spaceArchivedUntitled"),
  });
}

function isRunningStatus(status: string | null | undefined): boolean {
  return status === "running" || status === "initializing" || status === "waiting";
}

function spaceIndicatorTone(entry: SpaceInboxEntry): Tone {
  if (entry.attention === "error") return "danger";
  if (entry.attention === "permission") return "warning";
  if (isRunningStatus(entry.agentStatus)) return "info";
  return entry.archived ? "neutral" : "success";
}

function spaceStatusLabel(entry: SpaceInboxEntry): string {
  if (entry.attention === "error") return t("launchStatus.failed");
  if (entry.attention === "permission") return t("launchStatus.needs");
  if (isRunningStatus(entry.agentStatus)) return t("launchStatus.sessionRunning");
  if (entry.archived) return t("boot.spaceArchivedBadge");
  return t("launchStatus.idle");
}

function cleanSpaceSummaryCandidate(
  raw: string | null | undefined,
  designTitles: ReadonlyMap<string, string>,
): string | null {
  const cleaned = cleanSummaryDisplay(raw, designTitles);
  return sanitizeUserFacingSummary(cleaned);
}

function latestSpaceSummary(entry: SpaceInboxEntry): { text: string; isFallback: boolean } {
  const designTitles = buildDesignTitleMap(entry.linkedDesigns);
  const byRecency = (a: SpaceInboxTask, b: SpaceInboxTask) => (b.updatedAt || "").localeCompare(a.updatedAt || "");
  const activeCandidates = entry.linkedTasks.filter(task => task.status !== "done" && task.autoSummary?.trim()).sort(byRecency);
  for (const task of activeCandidates) {
    const clean = cleanSpaceSummaryCandidate(task.autoSummary, designTitles);
    if (clean) return { text: clean, isFallback: false };
  }
  const allCandidates = entry.linkedTasks.filter(task => task.autoSummary?.trim()).sort(byRecency);
  for (const task of allCandidates) {
    const clean = cleanSpaceSummaryCandidate(task.autoSummary, designTitles);
    if (clean) return { text: clean, isFallback: false };
  }
  const digest = cleanSpaceSummaryCandidate(entry.summaryDigest?.text, designTitles);
  if (digest) return { text: digest, isFallback: false };
  return { text: t("cockpit.inboxNoSummary"), isFallback: true };
}

function spacePriorityRank(entry: SpaceInboxEntry): number {
  if (entry.attention === "error") return 0;
  if (entry.attention === "permission") return 1;
  if (isRunningStatus(entry.agentStatus)) return 2;
  if (!entry.archived) return 3;
  return 4;
}

const spaceItemKey = (entry: SpaceInboxEntry) => entry.workspaceId;
const spaceRowKey = (row: [SpaceInboxEntry, SpaceInboxEntry | null]) => row[0].workspaceId;

const SpaceGlobalCard = memo(function SpaceGlobalCard({
  theme,
  entry,
  poolName,
  compact,
  reconciling,
  onOpenSpace,
  onOpenTask,
  onOpenDesign,
  onReconcile,
}: {
  theme: PluginTheme;
  entry: SpaceInboxEntry;
  poolName: string | null;
  compact: boolean;
  reconciling: boolean;
  onOpenSpace: (entry: SpaceInboxEntry) => void;
  onOpenTask: (task: SpaceInboxTask) => void;
  onOpenDesign: (design: SpaceInboxDesign, entry: SpaceInboxEntry) => void;
  onReconcile: (entry: SpaceInboxEntry) => void;
}) {
  const { colors } = theme;
  const dark = isDarkTheme(theme);
  const [hovered, setHovered] = useState(false);
  const [tasksExpanded, setTasksExpanded] = useState(false);

  const title = useMemo(() => spaceDisplayTitle(entry), [entry.title, entry.linkedTasks, entry.archived]);
  const indicatorTone = spaceIndicatorTone(entry);
  const statusText = spaceStatusLabel(entry);
  const summary = useMemo(() => latestSpaceSummary(entry), [entry.linkedTasks, entry.linkedDesigns, entry.summaryDigest]);
  const isArchived = entry.archived === true;
  const hasAttention = entry.attention === "error" || entry.attention === "permission";

  const borderColor = hasAttention
    ? toneColor(theme, indicatorTone, "line")
    : hovered
      ? withAlpha(colors.foreground, dark ? 0.22 : 0.18)
      : dark
        ? withAlpha(colors.foreground, 0.08)
        : colors.border;

  const sortedTasks = useMemo(() => {
    const rank = (s: SpaceInboxTask["status"]) => (s === "doing" ? 0 : s === "todo" ? 1 : s === "inbox" ? 2 : 3);
    return [...entry.linkedTasks].sort((a, b) => rank(a.status) - rank(b.status) || (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }, [entry.linkedTasks]);

  const visibleTasks = tasksExpanded ? sortedTasks : sortedTasks.slice(0, MAX_VISIBLE_TASKS_PER_CARD);
  const extraTasksCount = Math.max(0, sortedTasks.length - visibleTasks.length);
  const pillHeight = compact ? control.compactSm : 26;
  const pillHitSlop = compact ? { top: 6, bottom: 6, left: 2, right: 2 } : undefined;

  return (
    <View
      testID={`space-global-card-${entry.workspaceId}`}
      {...webHoverProps(setHovered)}
      style={[
        {
          flex: 1,
          minWidth: 0,
          borderRadius: radius.lg,
          borderWidth: hairline,
          borderColor,
          backgroundColor: dark ? colors.surface1 : colors.surface0,
          padding: space.md,
          gap: space.sm,
          opacity: isArchived ? 0.84 : 1,
        },
        cardElevation(theme, hovered),
      ]}
    >
      {/* Header: status dot + Space title + pool / archive badges + meta */}
      <View style={{ gap: space.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.sm, rowGap: space.xs, minWidth: 0 }}>
          <StatusDot theme={theme} tone={indicatorTone} size={8} />
          <Text
            numberOfLines={2}
            style={{
              flexGrow: 1,
              flexShrink: 1,
              minWidth: 120,
              color: isArchived ? colors.foregroundMuted : colors.foreground,
              fontSize: fontSize.body,
              fontWeight: "600",
              lineHeight: 20,
            }}
          >
            {title}
          </Text>
          {isArchived ? <Badge theme={theme} label={t("boot.spaceArchivedBadge")} tone="neutral" /> : null}
          {poolName ? <Badge theme={theme} label={poolName} icon="Folder" tone="accent" /> : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space.xs + 2, rowGap: 2 }}>
          <Text
            style={{
              ...NO_WRAP_LABEL,
              color: indicatorTone === "neutral" ? colors.foregroundMuted : toneColor(theme, indicatorTone, "text"),
              fontSize: fontSize.meta,
              fontWeight: hasAttention || isRunningStatus(entry.agentStatus) ? "600" : "500",
            }}
          >
            {statusText}
          </Text>
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
            {t("cockpit.spaceCountsMeta", { tasks: entry.linkedTasks.length, designs: entry.linkedDesigns.length })}
          </Text>
          {entry.updatedAt ? (
            <>
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.metaSeparator")}</Text>
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {relativeTime(entry.updatedAt)}
              </Text>
            </>
          ) : null}
        </View>
      </View>

      {/* Latest AI summary */}
      <View
        testID={`space-card-summary-${entry.workspaceId}`}
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 6,
          paddingHorizontal: space.sm + 2,
          paddingVertical: space.xs + 2,
          borderRadius: radius.md,
          backgroundColor: summary.isFallback
            ? colors.surface1
            : dark
              ? withAlpha(colors.foreground, 0.04)
              : colors.surface1,
          borderWidth: hairline,
          borderColor: dark ? withAlpha(colors.foreground, 0.06) : withAlpha(colors.border, 0.8),
        }}
      >
        {summary.isFallback ? (
          <Icon
            name="Sparkles"
            size={iconSize.sm}
            color={colors.foregroundMuted}
          />
        ) : (
          <View
            testID="ai-summary-badge"
            style={{
              flexDirection: "row",
              alignItems: "center",
              flexShrink: 0,
              gap: 3,
              minHeight: 20,
              paddingHorizontal: 6,
              borderRadius: radius.full,
              borderWidth: hairline,
              borderColor: toneColor(theme, "accent", "line"),
              backgroundColor: toneColor(theme, "accent", "soft"),
            }}
          >
            <Icon name="Sparkles" size={11} color={toneColor(theme, "accent", "mark")} />
            <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600", lineHeight: 15 }}>
              {t("vNext.aiSummaryBadge")}
            </Text>
          </View>
        )}
        <Text
          numberOfLines={2}
          style={{
            flex: 1,
            minWidth: 0,
            color: summary.isFallback || isArchived ? colors.foregroundMuted : colors.foreground,
            fontSize: fontSize.small,
            lineHeight: 19,
          }}
        >
          {summary.text}
        </Text>
      </View>

      {/* Linked tasks (clean vertical rows) & designs badges */}
      {visibleTasks.length > 0 ? (
        <View style={{ gap: 5 }}>
          {visibleTasks.map(task => {
            const done = task.status === "done";
            return (
              <Pressable
                key={task.itemId}
                testID={`space-card-task-${task.itemId}`}
                accessibilityRole="button"
                accessibilityLabel={task.title}
                hitSlop={pillHitSlop}
                onPress={() => onOpenTask(task)}
                style={state => {
                  const { pressed, hovered: pillHovered } = hoverable(state);
                  return {
                    width: "100%",
                    alignSelf: "stretch",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    minHeight: pillHeight,
                    paddingHorizontal: space.sm,
                    paddingVertical: 4,
                    borderRadius: radius.md,
                    borderWidth: hairline,
                    borderColor: pillHovered ? colors.foregroundMuted : colors.border,
                    backgroundColor: pressed || pillHovered ? colors.surface2 : colors.surface1,
                    overflow: "hidden",
                  };
                }}
              >
                <StatusGlyph status={task.status} theme={theme} size={iconSize.md} />
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: done ? colors.foregroundMuted : colors.foreground,
                    fontSize: fontSize.meta,
                    fontWeight: "500",
                    lineHeight: 18,
                    textDecorationLine: done ? "line-through" : "none",
                  }}
                >
                  {task.title}
                </Text>
              </Pressable>
            );
          })}
          {extraTasksCount > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Pressable
                testID={`space-card-expand-tasks-${entry.workspaceId}`}
                accessibilityRole="button"
                accessibilityLabel={t("detailUi.expandAllSubtasks", { count: sortedTasks.length })}
                hitSlop={pillHitSlop}
                onPress={() => setTasksExpanded(true)}
                style={state => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  minHeight: compact ? control.compactSm : 24,
                  paddingHorizontal: space.sm,
                  borderRadius: radius.full,
                  borderWidth: hairline,
                  borderColor: hoverable(state).hovered ? colors.foregroundMuted : colors.border,
                  backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface1,
                })}
              >
                <Icon name="ChevronDown" size={iconSize.sm} color={colors.foregroundMuted} />
                <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                  {t("boot.chatFooterMoreTasks", { count: extraTasksCount })}
                </Text>
              </Pressable>
            </View>
          ) : tasksExpanded && sortedTasks.length > MAX_VISIBLE_TASKS_PER_CARD ? (
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <Pressable
                testID={`space-card-collapse-tasks-${entry.workspaceId}`}
                accessibilityRole="button"
                accessibilityLabel={t("detail.snapshotSummaryLess")}
                hitSlop={pillHitSlop}
                onPress={() => setTasksExpanded(false)}
                style={state => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  minHeight: compact ? control.compactSm : 24,
                  paddingHorizontal: space.sm,
                  borderRadius: radius.full,
                  borderWidth: hairline,
                  borderColor: hoverable(state).hovered ? colors.foregroundMuted : colors.border,
                  backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface1,
                })}
              >
                <Icon name="ChevronUp" size={iconSize.sm} color={colors.foregroundMuted} />
                <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                  {t("detail.snapshotSummaryLess")}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {entry.linkedDesigns.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
          {entry.linkedDesigns.map(design => {
            const designTitle = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
            const needsAttention = design.openDecisions > 0 || Boolean(design.needsDevSync);
            const designTone: Tone = design.openDecisions > 0 ? "warning" : design.needsDevSync ? "info" : "accent";
            return (
              <Pressable
                key={`${design.key}/${design.slug}`}
                testID={`space-card-design-${design.key}-${design.slug}`}
                accessibilityRole="button"
                accessibilityLabel={designTitle}
                hitSlop={pillHitSlop}
                onPress={() => onOpenDesign(design, entry)}
                style={state => {
                  const { pressed, hovered: pillHovered } = hoverable(state);
                  return {
                    flexDirection: "row",
                    alignItems: "center",
                    flexShrink: 0,
                    gap: 5,
                    minHeight: pillHeight,
                    maxWidth: "100%",
                    paddingHorizontal: space.sm,
                    borderRadius: radius.full,
                    borderWidth: hairline,
                    borderColor: toneColor(theme, designTone, "line"),
                    backgroundColor: pressed || pillHovered ? colors.surface2 : toneColor(theme, designTone, "soft"),
                  };
                }}
              >
                <Icon name="Palette" size={iconSize.sm} color={toneColor(theme, designTone, "mark")} />
                <Text
                  numberOfLines={isWeb() ? undefined : 1}
                  style={{
                    ...clampedPillLabel(compact ? 220 : 300),
                    color: toneColor(theme, designTone, "text"),
                    fontSize: fontSize.meta,
                    fontWeight: "500",
                  }}
                >
                  {designTitle}
                </Text>
                {needsAttention ? <StatusDot theme={theme} tone={designTone} size={6} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {/* Footer actions */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          flexWrap: "wrap",
          gap: space.xs + 2,
          paddingTop: space.xs + 2,
          marginTop: "auto" as never,
          borderTopWidth: hairline,
          borderTopColor: dark ? withAlpha(colors.foreground, 0.06) : colors.border,
        }}
      >
        <Button
          theme={theme}
          testID={`space-card-reconcile-${entry.workspaceId}`}
          label={reconciling ? t("cockpit.aiOrganizing") : t("cockpit.aiOrganize")}
          icon="Sparkles"
          size="sm"
          compact={compact}
          variant="ghost"
          busy={reconciling}
          disabled={reconciling}
          onPress={() => onReconcile(entry)}
        />
        <Button
          theme={theme}
          testID={`space-card-open-${entry.workspaceId}`}
          label={t("peek.openSpace")}
          icon="ArrowUpRight"
          size="sm"
          compact={compact}
          variant="secondary"
          onPress={() => onOpenSpace(entry)}
        />
      </View>
    </View>
  );
});

/**
 * Full-screen "全局会话 (Spaces)" workbench view.
 * Reuses the board controller's zero-polling `spaceInboxQuery` snapshot + `pools` + `hostId`,
 * rendering a spacious 2-column responsive grid on desktop (`width >= 960`) and a clean single-column flow on narrow/mobile.
 */
export function SpacesGlobalView({
  theme,
  hostId,
  width,
  compact,
  spaceInbox,
  loading,
  refreshing,
  error,
  pools,
  poolId,
  onSelectPool,
  search,
  onChangeSearch,
  onRefresh,
  onStartSpace,
  startingSpace = false,
  onOpenSpace,
  onOpenTask,
  onOpenDesign,
  onJumpNeedsYou,
  onDismissNeedsYou,
  onClearAllNeedsYou,
  onReconcileSpace,
  showNeedsYouStrip = true,
}: SpacesGlobalViewProps) {
  const { colors } = theme;
  const toast = useToast();
  const queryClient = useQueryClient();
  const reconcileNow = useRpc(reconcileNowRpc);
  const [showArchived, setShowArchived] = useState(false);
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  const [reconcilingIds, setReconcilingIds] = useState<ReadonlySet<string>>(() => new Set());
  const reconcilingRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (search === debouncedSearch) return;
    if (!search.trim()) {
      setDebouncedSearch(search);
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(search), 150);
    return () => clearTimeout(timer);
  }, [search, debouncedSearch]);

  const allSpaces = spaceInbox?.spaces ?? [];
  const needsYou = spaceInbox?.needsYou ?? [];
  const poolNameById = useMemo(() => new Map(pools.map(pool => [pool.id, pool.name])), [pools]);

  const resolvePoolLabel = useCallback((entry: SpaceInboxEntry): string | null => {
    if (!entry.poolId && !entry.poolName) return null;
    return resolvePoolDisplayName(entry.poolId, {
      poolName: entry.poolName,
      lookup: poolNameById,
      fallback: null,
    });
  }, [poolNameById]);

  const { activeSpaces, archivedCount, runningCount, activeTaskCount, doingTaskCount } = useMemo(() => {
    const active: SpaceInboxEntry[] = [];
    let archived = 0;
    let running = 0;
    let tasks = 0;
    let doing = 0;
    for (const sp of allSpaces) {
      if (sp.archived) {
        archived++;
      } else {
        active.push(sp);
        if (isRunningStatus(sp.agentStatus)) running++;
        for (const task of sp.linkedTasks) {
          if (task.status !== "done") tasks++;
          if (task.status === "doing") doing++;
        }
      }
    }
    return { activeSpaces: active, archivedCount: archived, runningCount: running, activeTaskCount: tasks, doingTaskCount: doing };
  }, [allSpaces]);

  const poolCounts = useMemo(() => {
    const base = showArchived ? allSpaces : activeSpaces;
    const map = new Map<string, number>();
    for (const sp of base) {
      if (!sp.poolId) continue;
      map.set(sp.poolId, (map.get(sp.poolId) ?? 0) + 1);
    }
    return { map, total: base.length };
  }, [allSpaces, activeSpaces, showArchived]);

  const needle = debouncedSearch.trim().toLowerCase();
  const filteredSpaces = useMemo(() => {
    const base = showArchived ? allSpaces : activeSpaces;
    return base
      .filter(sp => {
        if (poolId !== null && sp.poolId !== poolId) return false;
        if (!needle) return true;
        const resolvedPool = resolvePoolLabel(sp) ?? "";
        const summary = latestSpaceSummary(sp).text;
        const taskTitles = sp.linkedTasks.map(task => task.title).join(" ");
        const designTitles = sp.linkedDesigns.map(design => design.title).join(" ");
        return `${spaceDisplayTitle(sp)} ${resolvedPool} ${summary} ${taskTitles} ${designTitles}`.toLowerCase().includes(needle);
      })
      .sort((a, b) => spacePriorityRank(a) - spacePriorityRank(b) || (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }, [allSpaces, activeSpaces, showArchived, poolId, needle, resolvePoolLabel]);

  const handleReconcile = useCallback(async (entry: SpaceInboxEntry) => {
    if (reconcilingRef.current.has(entry.workspaceId)) return;
    reconcilingRef.current.add(entry.workspaceId);
    setReconcilingIds(prev => {
      const next = new Set(prev);
      next.add(entry.workspaceId);
      return next;
    });
    try {
      if (onReconcileSpace) {
        await onReconcileSpace(entry);
        return;
      }
      const res = await reconcileNow({
        scope: "workspace",
        workspaceId: entry.workspaceId,
        ...(entry.agentId ? { agentId: entry.agentId } : {}),
        dryRun: false,
      });
      if (!mountedRef.current) return;
      if (res.aiStatus === "unavailable" || res.aiStatus === "failed") {
        toast.show(
          t("cockpit.aiUnavailable", { error: res.error || res.skippedReason || t("board.operationFailed") }),
          { variant: "warning" },
        );
      } else {
        toast.show(t("boot.summaryDone"), { variant: "success" });
      }
      await invalidateProjectNotesQueries(queryClient, hostId, { includeDesigns: true });
    } catch (failure) {
      if (mountedRef.current) {
        toast.show(errorMessage(failure, t("board.operationFailed")), { variant: "error" });
      }
    } finally {
      reconcilingRef.current.delete(entry.workspaceId);
      if (mountedRef.current) {
        setReconcilingIds(prev => {
          if (!prev.has(entry.workspaceId)) return prev;
          const next = new Set(prev);
          next.delete(entry.workspaceId);
          return next;
        });
      }
    }
  }, [onReconcileSpace, reconcileNow, toast, queryClient, hostId]);

  const onReconcileCard = useCallback((entry: SpaceInboxEntry) => {
    void handleReconcile(entry);
  }, [handleReconcile]);

  const hasFilters = poolId !== null || needle.length > 0 || showArchived;
  const clearAllFilters = useCallback(() => {
    onSelectPool(null);
    onChangeSearch("");
    setShowArchived(false);
  }, [onSelectPool, onChangeSearch]);

  const isTwoColumn = !compact && width >= TWO_COLUMN_MIN_WIDTH;
  const spaceRows = useMemo(() => {
    if (!isTwoColumn) return [] as Array<[SpaceInboxEntry, SpaceInboxEntry | null]>;
    const rows: Array<[SpaceInboxEntry, SpaceInboxEntry | null]> = [];
    for (let i = 0; i < filteredSpaces.length; i += 2) {
      rows.push([filteredSpaces[i]!, filteredSpaces[i + 1] ?? null]);
    }
    return rows;
  }, [filteredSpaces, isTwoColumn]);

  const poolChips = (
    <>
      <Chip
        theme={theme}
        testID="spaces-filter-pool-all"
        label={t("library.allProjects")}
        icon="Layers"
        count={poolCounts.total}
        tone={poolId === null ? "accent" : undefined}
        selected={poolId === null}
        compact={compact}
        onPress={() => onSelectPool(null)}
      />
      {pools.map(pool => {
        const selected = poolId === pool.id;
        return (
          <Chip
            key={pool.id}
            theme={theme}
            testID={`spaces-filter-pool-${pool.id}`}
            label={pool.name}
            icon="Folder"
            count={poolCounts.map.get(pool.id) ?? 0}
            tone={selected ? "accent" : undefined}
            selected={selected}
            compact={compact}
            onPress={() => onSelectPool(selected ? null : pool.id)}
          />
        );
      })}
      <Chip
        theme={theme}
        testID="spaces-toggle-archived"
        label={t("boot.spaceArchivedBadge")}
        icon="Archive"
        count={archivedCount}
        tone={showArchived ? "accent" : undefined}
        selected={showArchived}
        compact={compact}
        onPress={() => setShowArchived(prev => !prev)}
      />
      {hasFilters ? (
        <Chip
          theme={theme}
          testID="spaces-clear-filters"
          label={t("filters.clearAll")}
          icon="X"
          compact={compact}
          onPress={clearAllFilters}
        />
      ) : null}
    </>
  );

  const renderCard = useCallback((entry: SpaceInboxEntry) => (
    <SpaceGlobalCard
      key={entry.workspaceId}
      theme={theme}
      entry={entry}
      poolName={resolvePoolLabel(entry)}
      compact={compact}
      reconciling={reconcilingIds.has(entry.workspaceId)}
      onOpenSpace={onOpenSpace}
      onOpenTask={onOpenTask}
      onOpenDesign={onOpenDesign}
      onReconcile={onReconcileCard}
    />
  ), [theme, resolvePoolLabel, compact, reconcilingIds, onOpenSpace, onOpenTask, onOpenDesign, onReconcileCard]);

  const renderSingleItem = useCallback(({ item }: { item: SpaceInboxEntry }) => renderCard(item), [renderCard]);
  const renderTwoColRow = useCallback(({ item: [left, right] }: { item: [SpaceInboxEntry, SpaceInboxEntry | null] }) => (
    <View style={{ flexDirection: "row", alignItems: "stretch", gap: space.md }}>
      {renderCard(left)}
      {right ? renderCard(right) : <View style={{ flex: 1, minWidth: 0 }} />}
    </View>
  ), [renderCard]);

  const listContentContainerStyle = useMemo(() => ({
    padding: space.md,
    gap: isTwoColumn ? space.md : space.sm,
    paddingBottom: compact ? 84 : space.xxl,
  }), [isTwoColumn, compact]);

  const compactSummaryParts = [
    t("treeView.nodeCount", { count: activeSpaces.length }),
    ...(runningCount > 0 ? [t("boot.dotRunning", { count: runningCount })] : []),
    ...(needsYou.length > 0 ? [t("boot.dotNeeds", { count: needsYou.length })] : []),
    ...(doingTaskCount > 0 ? [t("boot.rowBadgeDoing", { count: doingTaskCount })] : []),
    ...(activeTaskCount > 0 && doingTaskCount === 0 ? [t("boot.rowBadgeTasks", { count: activeTaskCount })] : []),
  ];

  return (
    <View testID="spaces-global-view" style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Top status overview strip */}
      <View
        testID="spaces-overview-bar"
        style={{
          flexDirection: "row",
          flexWrap: compact ? "nowrap" : "wrap",
          alignItems: "center",
          gap: space.xs + 2,
          paddingHorizontal: space.md,
          paddingVertical: space.xs + 2,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        {compact ? (
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <StatusDot theme={theme} tone={runningCount > 0 ? "info" : activeSpaces.length > 0 ? "success" : "neutral"} size={7} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
              <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t("board.viewSpaces")}</Text>
              {` ${t("ui.metaSeparator")} ${compactSummaryParts.join(` ${t("ui.metaSeparator")} `)}`}
            </Text>
          </View>
        ) : (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 6 }}>
              <StatusDot theme={theme} tone={runningCount > 0 ? "info" : activeSpaces.length > 0 ? "success" : "neutral"} size={7} />
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                {t("board.viewSpaces")}
              </Text>
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                {t("treeView.nodeCount", { count: activeSpaces.length })}
              </Text>
            </View>
            {runningCount > 0 ? <Badge theme={theme} tone="info" label={t("boot.dotRunning", { count: runningCount })} /> : null}
            {needsYou.length > 0 ? <Badge theme={theme} tone="warning" label={t("boot.dotNeeds", { count: needsYou.length })} /> : null}
            {doingTaskCount > 0 ? <Badge theme={theme} tone="accent" label={t("boot.rowBadgeDoing", { count: doingTaskCount })} /> : null}
            {activeTaskCount > 0 ? <Badge theme={theme} tone="neutral" label={t("boot.rowBadgeTasks", { count: activeTaskCount })} /> : null}
            <Spacer />
          </>
        )}
        <Button
          theme={theme}
          testID="spaces-refresh"
          label={refreshing ? t("board.syncing") : t("launchUi.reload")}
          icon="RefreshCw"
          size="sm"
          compact={compact}
          variant="ghost"
          busy={refreshing}
          onPress={onRefresh}
        />
      </View>

      {/* Top blocker strip (jump to Design Canvas or Space directly) */}
      {showNeedsYouStrip && needsYou.length > 0 ? (
        <NeedsYouStrip
          theme={theme}
          items={needsYou}
          compact={compact}
          onJump={onJumpNeedsYou}
          onDismiss={onDismissNeedsYou}
          onClearAll={onClearAllNeedsYou}
        />
      ) : null}

      {/* Filter bar: wrapped pool chips on desktop, smooth scrollable ChipBar on mobile */}
      {compact ? (
        <View
          testID="spaces-filter-bar"
          style={{
            flexGrow: 0,
            flexShrink: 0,
            borderBottomWidth: hairline,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
            <SearchField
              theme={theme}
              value={search}
              onChangeText={onChangeSearch}
              placeholder={t("cockpit.searchSpacesPlaceholder")}
              accessibilityLabel={t("cockpit.searchSpacesPlaceholder")}
              grow={false}
            />
          </View>
          <ChipBar theme={theme}>
            {poolChips}
          </ChipBar>
        </View>
      ) : (
        <View
          testID="spaces-filter-bar"
          style={{
            gap: space.sm,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            borderBottomWidth: hairline,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <View style={{ flex: 1, minWidth: 200, maxWidth: 420 }}>
              <SearchField
                theme={theme}
                value={search}
                onChangeText={onChangeSearch}
                placeholder={t("cockpit.searchSpacesPlaceholder")}
                accessibilityLabel={t("cockpit.searchSpacesPlaceholder")}
              />
            </View>
          </View>
          <View
            testID="spaces-pool-chips"
            style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}
          >
            {poolChips}
          </View>
        </View>
      )}

      {error ? (
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
          <Banner theme={theme} tone="danger" message={error} action={{ label: t("board.retry"), onPress: onRefresh }} />
        </View>
      ) : null}

      {/* Spaces responsive list / 2-column grid */}
      {loading && !spaceInbox ? (
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={listContentContainerStyle}>
          <Skeleton theme={theme} rows={5} />
        </ScrollView>
      ) : filteredSpaces.length === 0 ? (
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={listContentContainerStyle}>
          {needle ? (
            <EmptyState
              theme={theme}
              icon="Search"
              tone="info"
              title={t("boardShell.noMatchesFiltered", { query: search.trim() })}
              action={{ label: t("filters.clearAll"), icon: "X", onPress: clearAllFilters }}
            />
          ) : poolId !== null ? (
            <EmptyState
              theme={theme}
              icon="Filter"
              tone="violet"
              title={t("boardShell.emptyFiltered")}
              action={{ label: t("filters.clearAll"), icon: "X", onPress: clearAllFilters }}
            />
          ) : !showArchived && archivedCount > 0 ? (
            <EmptyState
              theme={theme}
              icon="Archive"
              tone="neutral"
              title={t("cockpit.inboxEmpty")}
              action={{ label: t("boot.spaceArchivedBadge"), icon: "Archive", onPress: () => setShowArchived(true) }}
            />
          ) : (
            <EmptyState
              theme={theme}
              icon="Layers"
              tone="accent"
              title={t("cockpit.inboxEmpty")}
              action={onStartSpace ? { label: t("cockpit.instantStartSpace"), icon: "TerminalSquare", onPress: onStartSpace } : undefined}
            />
          )}
        </ScrollView>
      ) : isTwoColumn ? (
        <VirtualFlatList
          data={spaceRows}
          keyExtractor={spaceRowKey}
          initialNumToRender={10}
          maxToRenderPerBatch={10}
          windowSize={5}
          style={{ flex: 1, minHeight: 0 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={listContentContainerStyle}
          renderItem={renderTwoColRow}
        />
      ) : (
        <VirtualFlatList
          data={filteredSpaces}
          keyExtractor={spaceItemKey}
          initialNumToRender={10}
          maxToRenderPerBatch={10}
          windowSize={5}
          style={{ flex: 1, minHeight: 0 }}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={listContentContainerStyle}
          renderItem={renderSingleItem}
        />
      )}
    </View>
  );
}
