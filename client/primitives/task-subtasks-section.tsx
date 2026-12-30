import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem, TaskStatus } from "../../shared/board";
import { sanitizeUserFacingSummary } from "../../shared/schema";
import { t } from "../../shared/text";
import {
  buildWorkTree,
  collectDescendantIds,
  flattenWorkTree,
  type WorkTreeItemLike,
  type WorkTreeNode,
  type WorkTreeRollup,
} from "../../shared/tree";
import {
  Badge,
  Banner,
  Button,
  IconButton,
  InlineInput,
  NO_WRAP_LABEL,
  control,
  dcProps,
  errorMessage,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  isDarkTheme,
  radius,
  space,
  toneColor,
  withAlpha,
  type Tone,
} from "../kit";
import { StatusGlyph, nextTaskStatus } from "./task-status";
import { cleanSummaryDisplay } from "./task-snapshot-card";

function activeSubtaskBlurb(child: BoardItem): { text: string; fromAi: boolean } | null {
  const aiSummary = sanitizeUserFacingSummary(cleanSummaryDisplay(child.autoSummary));
  if (aiSummary) return { text: aiSummary, fromAi: true };
  const bodyLine = (child.body ?? "")
    .split(/\r?\n/)
    .map(line => line.replace(/^#+\s*/, "").replace(/^[-*•]\s*/, "").trim())
    .find(Boolean);
  if (bodyLine) return { text: bodyLine, fromAi: false };
  return null;
}

const ACTIVE_FIRST_RANK: Record<WorkTreeItemLike["status"], number> = {
  doing: 3,
  todo: 2,
  inbox: 1,
  done: 0,
};

function subtaskNodeCompare(a: WorkTreeItemLike, b: WorkTreeItemLike): number {
  const rankDiff = ACTIVE_FIRST_RANK[b.status] - ACTIVE_FIRST_RANK[a.status];
  if (rankDiff !== 0) return rankDiff;
  const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
  if (pinDiff !== 0) return pinDiff;
  const prioDiff = Number(b.priority === "high") - Number(a.priority === "high");
  if (prioDiff !== 0) return prioDiff;
  const timeDiff = (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? "");
  if (timeDiff !== 0) return timeDiff;
  return a.id.localeCompare(b.id);
}

export interface SubtaskActiveFirstPartition<T extends WorkTreeItemLike = BoardItem> {
  /** All flattened subtask nodes (DFS visual order, active statuses prioritized). */
  allNodes: WorkTreeNode<T>[];
  /** Active nodes (`doing` / `todo` / `inbox`, plus any `done` ancestor that still has active descendants). */
  activeNodes: WorkTreeNode<T>[];
  /** Completed leaf nodes (`status === "done"` with no active descendants). */
  doneNodes: WorkTreeNode<T>[];
  /** Currently displayed nodes according to `expanded` and `allDonePreviewLimit`. */
  visibleNodes: WorkTreeNode<T>[];
  /** Completed nodes currently folded behind the expand toggle. */
  hiddenDoneNodes: WorkTreeNode<T>[];
  /** Aggregate progress rollup across every descendant. */
  rollup: WorkTreeRollup;
  /** True when clicking expand reveals additional completed subtasks. */
  hasHiddenDone: boolean;
  /** True when currently expanded and collapsing hides at least one completed subtask. */
  canCollapseDone: boolean;
  /** Ordered sibling IDs keyed by `parentId` (falling back to `rootId`). */
  siblingIdsByParent: Map<string, string[]>;
}

/**
 * Pure `d-subtasks = active-first` partitioner shared across Board, Space Cockpit, ChatFooter, and Sidebar:
 * - Always pins all active (`doing` first, then `todo`/`inbox`) items at the top.
 * - Folds completed leaf items behind a 1-click toggle when any active item exists.
 * - When all subtasks are completed and there are more than `allDonePreviewLimit` (default 3),
 *   shows the first 3 and folds the rest behind a 1-click toggle.
 */
export function partitionSubtasksActiveFirst<T extends WorkTreeItemLike>(
  descendants: readonly T[],
  options: {
    rootId?: string;
    expanded?: boolean;
    allDonePreviewLimit?: number;
  } = {},
): SubtaskActiveFirstPartition<T> {
  const rootId = options.rootId ?? "__root__";
  const expanded = Boolean(options.expanded);
  const allDonePreviewLimit = options.allDonePreviewLimit ?? 3;

  const live = descendants.filter(
    entry => entry.id !== rootId && (entry as { deletedAt?: string | null }).deletedAt == null,
  );
  if (live.length === 0) {
    return {
      allNodes: [],
      activeNodes: [],
      doneNodes: [],
      visibleNodes: [],
      hiddenDoneNodes: [],
      rollup: {
        totalDescendants: 0,
        doneDescendants: 0,
        doingDescendants: 0,
        todoDescendants: 0,
        inboxDescendants: 0,
        progressPct: 0,
        hasActiveDescendant: false,
      },
      hasHiddenDone: false,
      canCollapseDone: false,
      siblingIdsByParent: new Map(),
    };
  }

  const roots = buildWorkTree(live, subtaskNodeCompare);
  const allNodes = flattenWorkTree(roots);
  const siblingIdsByParent = new Map<string, string[]>();
  let done = 0;
  let doing = 0;
  let todo = 0;
  let inbox = 0;

  for (const node of allNodes) {
    const pid = node.item.parentId ?? rootId;
    const list = siblingIdsByParent.get(pid);
    if (list) list.push(node.item.id);
    else siblingIdsByParent.set(pid, [node.item.id]);

    if (node.item.status === "done") done += 1;
    else if (node.item.status === "doing") doing += 1;
    else if (node.item.status === "inbox") inbox += 1;
    else todo += 1;
  }

  const total = allNodes.length;
  const rollup: WorkTreeRollup = {
    totalDescendants: total,
    doneDescendants: done,
    doingDescendants: doing,
    todoDescendants: todo,
    inboxDescendants: inbox,
    progressPct: total > 0 ? Math.round((done / total) * 100) : 0,
    hasActiveDescendant: doing > 0 || todo > 0 || inbox > 0,
  };

  const activeNodes: WorkTreeNode<T>[] = [];
  const doneNodes: WorkTreeNode<T>[] = [];
  for (const node of allNodes) {
    if (node.item.status !== "done" || node.rollup.hasActiveDescendant) {
      activeNodes.push(node);
    } else {
      doneNodes.push(node);
    }
  }

  let visibleNodes: WorkTreeNode<T>[];
  let hiddenDoneNodes: WorkTreeNode<T>[];
  let canCollapseDone = false;

  if (activeNodes.length > 0) {
    if (expanded) {
      visibleNodes = [...activeNodes, ...doneNodes];
      hiddenDoneNodes = [];
      canCollapseDone = doneNodes.length > 0;
    } else {
      visibleNodes = activeNodes;
      hiddenDoneNodes = doneNodes;
    }
  } else if (doneNodes.length > allDonePreviewLimit) {
    if (expanded) {
      visibleNodes = doneNodes;
      hiddenDoneNodes = [];
      canCollapseDone = true;
    } else {
      visibleNodes = doneNodes.slice(0, allDonePreviewLimit);
      hiddenDoneNodes = doneNodes.slice(allDonePreviewLimit);
    }
  } else {
    visibleNodes = doneNodes;
    hiddenDoneNodes = [];
  }

  return {
    allNodes,
    activeNodes,
    doneNodes,
    visibleNodes,
    hiddenDoneNodes,
    rollup,
    hasHiddenDone: hiddenDoneNodes.length > 0,
    canCollapseDone,
    siblingIdsByParent,
  };
}

export interface TaskSubtasksSectionProps {
  theme: PluginTheme;
  parentId: string;
  /** Either direct+nested descendants of `parentId`, or a full item list when `filterFromAllItems` is true. */
  descendants: readonly BoardItem[];
  /** Set true when passing a full board `allItems` array so descendants of `parentId` are extracted cleanly. */
  filterFromAllItems?: boolean;
  compact?: boolean;
  busy?: boolean;
  /** Trashed / archived read-only mode: hides status mutation, inline add, and promote/demote controls. */
  readOnly?: boolean;
  /** Optional controlled open state for the inline quick-add input. */
  addingOpen?: boolean;
  onAddingOpenChange?: (open: boolean) => void;
  /** Returns null when 0 subtasks exist and inline adding is closed (useful on pure blank tasks with dedicated guidance). */
  hideWhenEmpty?: boolean;
  /** Renders a sleek single-row empty bar instead of a full empty-hint box when 0 subtasks exist. */
  compactEmpty?: boolean;
  onSelectSubtask: (subtask: BoardItem) => void;
  onToggleStatus?: (subtask: BoardItem, nextStatus: TaskStatus) => void;
  /** Opens a full subtask creation sheet/editor (used by Board NoteDetail). */
  onCreateSubtask?: () => void;
  /** Creates a subtask in place from a single title input (used by TaskDialog). */
  onQuickCreateSubtask?: (title: string) => Promise<void>;
  onPromote?: (subtask: BoardItem) => void;
  onDemote?: (subtask: BoardItem, orderedSiblingIds: readonly string[]) => void;
}

/**
 * Unified `d-subtasks = active-first` subtask progress & list primitive shared across all 4 entry surfaces.
 * Displays progress bar (`X/Y · Z%`), pins all active items (`doing` highlighted first), folds completed items
 * with 1-click expand/collapse, supports in-place status cycling, drill-down, and quick inline subtask creation.
 */
export function TaskSubtasksSection({
  theme,
  parentId,
  descendants,
  filterFromAllItems = false,
  compact = false,
  busy = false,
  readOnly = false,
  addingOpen,
  onAddingOpenChange,
  hideWhenEmpty = false,
  compactEmpty = false,
  onSelectSubtask,
  onToggleStatus,
  onCreateSubtask,
  onQuickCreateSubtask,
  onPromote,
  onDemote,
}: TaskSubtasksSectionProps): React.ReactElement | null {
  const { colors } = theme;
  const [expanded, setExpanded] = useState(false);
  const [localAdding, setLocalAdding] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const isAdding = addingOpen !== undefined ? addingOpen : localAdding;
  const setAdding = (next: boolean) => {
    if (addingOpen === undefined) setLocalAdding(next);
    onAddingOpenChange?.(next);
    if (!next) setInlineError(null);
  };

  useEffect(() => {
    setExpanded(false);
    setLocalAdding(false);
    setDraftTitle("");
    setInlineError(null);
  }, [parentId]);

  const scopedDescendants = useMemo(() => {
    const live = descendants.filter(entry => entry.deletedAt === null);
    if (!filterFromAllItems) return live;
    const descIds = collectDescendantIds(live, parentId);
    if (descIds.size === 0) return [];
    return live.filter(entry => descIds.has(entry.id));
  }, [descendants, filterFromAllItems, parentId]);

  const partition = useMemo(
    () => partitionSubtasksActiveFirst(scopedDescendants, { rootId: parentId, expanded }),
    [scopedDescendants, parentId, expanded],
  );
  const { rollup, visibleNodes, hiddenDoneNodes, hasHiddenDone, canCollapseDone, siblingIdsByParent } = partition;

  const canAdd = !readOnly && Boolean(onQuickCreateSubtask || onCreateSubtask);
  if (readOnly && rollup.totalDescendants === 0) return null;
  if (hideWhenEmpty && rollup.totalDescendants === 0 && !isAdding) return null;

  const submitQuickAdd = async () => {
    const trimmed = draftTitle.trim();
    if (!trimmed || !onQuickCreateSubtask || submitting || busy) return;
    setSubmitting(true);
    setInlineError(null);
    try {
      await onQuickCreateSubtask(trimmed);
      if (!mountedRef.current) return;
      setDraftTitle("");
      setAdding(false);
    } catch (failure) {
      if (mountedRef.current) {
        setInlineError(errorMessage(failure, t("board.operationFailed")));
      }
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handlePressAdd = () => {
    if (busy || submitting || readOnly) return;
    if (onQuickCreateSubtask) {
      setAdding(!isAdding);
      return;
    }
    onCreateSubtask?.();
  };

  const allDone = rollup.totalDescendants > 0 && rollup.doneDescendants >= rollup.totalDescendants;
  const progressTone: Tone = allDone ? "success" : rollup.doingDescendants > 0 ? "info" : "neutral";
  const progressBarColor = progressTone === "neutral"
    ? colors.foregroundMuted
    : toneColor(theme, progressTone, "mark");
  const progressTextColor = progressTone === "neutral"
    ? colors.foregroundMuted
    : toneColor(theme, progressTone, "text");

  return (
    <View
      testID="detail-subtasks"
      {...dcProps("section-subtasks")}
      style={{
        padding: compact ? space.sm + 2 : space.md,
        gap: space.sm,
        borderRadius: radius.lg,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <Icon name="ListTree" size={iconSize.md} color={toneColor(theme, "accent", "mark")} />
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
          {t("detail.subtasksTitle")}
        </Text>
        {rollup.totalDescendants > 0 ? (
          <View
            testID="subtask-progress"
            {...dcProps("subtask-progress")}
            accessible
            accessibilityLabel={t("detail.subtasksProgressSummary", {
              done: rollup.doneDescendants,
              total: rollup.totalDescendants,
              pct: rollup.progressPct,
            })}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              minHeight: 24,
              paddingHorizontal: 8,
              borderRadius: radius.full,
              borderWidth: hairline,
              borderColor: progressTone === "neutral" ? colors.border : toneColor(theme, progressTone, "line"),
              backgroundColor: progressTone === "neutral" ? colors.surface2 : toneColor(theme, progressTone, "soft"),
            }}
          >
            <Icon name="CornerDownRight" size={iconSize.sm} color={progressBarColor} />
            <Text
              style={{
                ...NO_WRAP_LABEL,
                color: progressTextColor,
                fontSize: fontSize.meta,
                fontWeight: "600",
                fontVariant: ["tabular-nums"],
              }}
            >
              {t("treeView.subtaskProgress", {
                done: rollup.doneDescendants,
                total: rollup.totalDescendants,
                pct: rollup.progressPct,
              })}
            </Text>
          </View>
        ) : null}
      </View>

      {rollup.totalDescendants > 0 ? (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            height: 6,
            borderRadius: radius.full,
            backgroundColor: withAlpha(colors.foreground, isDarkTheme(theme) ? 0.14 : 0.1),
            overflow: "hidden",
          }}
        >
          <View
            style={{
              width: `${Math.max(0, Math.min(100, rollup.progressPct))}%`,
              height: "100%",
              borderRadius: radius.full,
              backgroundColor: allDone ? toneColor(theme, "success", "mark") : toneColor(theme, "accent", "mark"),
            }}
          />
        </View>
      ) : null}

      {rollup.totalDescendants > 0 ? (
        <View {...dcProps("subtask-list")} style={{ gap: 4 }}>
          {visibleNodes.map(node => {
            const child = node.item;
            const childDone = child.status === "done";
            const childDoing = child.status === "doing";
            const childBlurb = !childDone ? activeSubtaskBlurb(child) : null;
            const indent = Math.min(node.depth, compact ? 3 : 6) * (compact ? 10 : 14);
            const pid = child.parentId ?? parentId;
            const siblings = siblingIdsByParent.get(pid) ?? [];
            const canDemote = Boolean(!readOnly && onDemote && siblings.indexOf(child.id) > 0);
            return (
              <View
                key={child.id}
                testID={`detail-subtask-${child.id}`}
                {...dcProps(`subtask-row-${child.id}`)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs + 2,
                  paddingLeft: indent + (indent > 0 ? 4 : 4),
                  paddingRight: space.xs,
                  minHeight: compact ? 44 : 38,
                  borderRadius: radius.md,
                  backgroundColor: childDoing ? toneColor(theme, "info", "soft") : colors.surface0,
                  borderWidth: hairline,
                  borderColor: childDoing ? toneColor(theme, "info", "line") : colors.border,
                }}
              >
                <StatusGlyph
                  status={child.status}
                  theme={theme}
                  size={iconSize.md}
                  disabled={busy || readOnly}
                  testID={`subtask-status-${child.id}`}
                  minTouchSize={compact ? control.compactMd : control.sm}
                  accessibilityLabel={t("treeView.cycleStatus", { title: child.title })}
                  onPress={!readOnly && onToggleStatus ? () => onToggleStatus(child, nextTaskStatus(child.status)) : undefined}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={child.title}
                  onPress={() => onSelectSubtask(child)}
                  hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
                  style={state => ({
                    flex: 1,
                    minWidth: 0,
                    minHeight: compact ? 40 : 34,
                    justifyContent: "center",
                    paddingVertical: 6,
                    gap: 2,
                    opacity: hoverable(state).pressed ? 0.72 : 1,
                  })}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minWidth: 0 }}>
                    <Text
                      numberOfLines={compact ? 2 : 1}
                      style={{
                        flex: 1,
                        flexShrink: 1,
                        minWidth: 0,
                        color: childDone ? colors.foregroundMuted : colors.foreground,
                        fontSize: fontSize.small,
                        fontWeight: childDoing ? "600" : "500",
                        textDecorationLine: childDone ? "line-through" : "none",
                      }}
                    >
                      {child.title}
                    </Text>
                    {childDoing ? (
                      <Badge theme={theme} label={t("detail.subtaskDoingBadge")} tone="info" />
                    ) : null}
                    {node.rollup.totalDescendants > 0 ? (
                      <Text
                        style={{
                          ...NO_WRAP_LABEL,
                          color: colors.foregroundMuted,
                          fontSize: fontSize.meta,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {`${node.rollup.doneDescendants}/${node.rollup.totalDescendants}`}
                      </Text>
                    ) : null}
                  </View>
                  {childBlurb ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0 }}>
                      {childBlurb.fromAi ? (
                        <Icon name="Sparkles" size={11} color={toneColor(theme, "accent", "mark")} />
                      ) : null}
                      <Text
                        testID={`subtask-summary-${child.id}`}
                        numberOfLines={1}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          color: colors.foregroundMuted,
                          fontSize: fontSize.meta,
                          lineHeight: 16,
                        }}
                      >
                        {childBlurb.text}
                      </Text>
                    </View>
                  ) : null}
                </Pressable>
                {!compact && !readOnly ? (
                  <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 2 }}>
                    {onPromote ? (
                      <IconButton
                        theme={theme}
                        icon="ArrowLeftToLine"
                        size="sm"
                        label={t("treeView.promote")}
                        disabled={busy}
                        onPress={() => onPromote(child)}
                      />
                    ) : null}
                    {canDemote && onDemote ? (
                      <IconButton
                        theme={theme}
                        icon="ArrowRightToLine"
                        size="sm"
                        label={t("treeView.demote")}
                        disabled={busy}
                        onPress={() => onDemote(child, siblings)}
                      />
                    ) : null}
                    <IconButton
                      theme={theme}
                      icon="ChevronRight"
                      size="sm"
                      label={t("boot.chatFooterOpen", { title: child.title })}
                      onPress={() => onSelectSubtask(child)}
                    />
                  </View>
                ) : (
                  <Icon name="ChevronRight" size={iconSize.md} color={colors.foregroundMuted} />
                )}
              </View>
            );
          })}

          {hasHiddenDone ? (
            <Pressable
              testID="detail-subtasks-expand-all"
              {...dcProps("toggle-done-subtasks")}
              accessibilityRole="button"
              accessibilityLabel={t("detail.subtasksExpandDone", { count: hiddenDoneNodes.length })}
              onPress={() => setExpanded(true)}
              hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
              style={state => ({
                width: "100%",
                alignSelf: "stretch",
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: space.xs + 1,
                minHeight: compact ? 44 : 36,
                paddingHorizontal: space.md,
                borderRadius: radius.md,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface0,
              })}
            >
              <Icon name="ChevronDown" size={iconSize.md} color={toneColor(theme, "accent", "mark")} />
              <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.small, fontWeight: "600" }}>
                {t("detail.subtasksExpandDone", { count: hiddenDoneNodes.length })}
              </Text>
            </Pressable>
          ) : canCollapseDone ? (
            <Pressable
              testID="detail-subtasks-collapse-done"
              {...dcProps("toggle-done-subtasks")}
              accessibilityRole="button"
              accessibilityLabel={t("detail.subtasksCollapseDone")}
              onPress={() => setExpanded(false)}
              hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
              style={state => ({
                width: "100%",
                alignSelf: "stretch",
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: space.xs + 1,
                minHeight: compact ? 44 : 34,
                paddingHorizontal: space.md,
                borderRadius: radius.md,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface0,
              })}
            >
              <Icon name="ChevronUp" size={iconSize.md} color={colors.foregroundMuted} />
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "500" }}>
                {t("detail.subtasksCollapseDone")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : !compactEmpty ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 }}>
          {t("detail.noSubtasks")}
        </Text>
      ) : null}

      {isAdding && onQuickCreateSubtask && !readOnly ? (
        <View
          testID="subtask-inline-form"
          {...dcProps("add-subtask-form")}
          style={{ gap: space.xs + 2 }}
        >
          {inlineError ? (
            <Banner theme={theme} tone="danger" message={inlineError} onDismiss={() => setInlineError(null)} />
          ) : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
            <InlineInput
              theme={theme}
              value={draftTitle}
              onChangeText={value => {
                setDraftTitle(value);
                if (inlineError) setInlineError(null);
              }}
              placeholder={t("detail.subtaskInlinePlaceholder")}
              accessibilityLabel={t("detail.subtaskInlinePlaceholder")}
              autoFocus
              maxLength={160}
              minHeight={compact ? control.compactLg : 36}
              onSubmitEditing={() => { void submitQuickAdd(); }}
              style={{ flex: 1, minWidth: 0, backgroundColor: colors.surface0 }}
            />
            <Button
              testID="subtask-inline-submit"
              theme={theme}
              label={t("detail.subtaskInlineSubmit")}
              variant="primary"
              size="sm"
              compact={compact}
              busy={submitting}
              disabled={submitting || busy || !draftTitle.trim()}
              onPress={() => { void submitQuickAdd(); }}
            />
            <IconButton
              theme={theme}
              icon="X"
              size="sm"
              compact={compact}
              label={t("board.cancel")}
              disabled={submitting}
              onPress={() => setAdding(false)}
            />
          </View>
        </View>
      ) : null}

      {canAdd ? (
        <Pressable
          testID="detail-add-subtask-footer"
          {...dcProps("btn-add-subtask")}
          accessibilityRole="button"
          accessibilityLabel={t("vNext.createSubtaskInline")}
          disabled={busy || submitting}
          hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : undefined}
          onPress={handlePressAdd}
          style={state => ({
            width: "100%",
            alignSelf: "stretch",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: space.xs + 1,
            minHeight: compact ? control.compactSm : control.sm,
            paddingHorizontal: space.md,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderStyle: "dashed",
            borderColor: colors.border,
            backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface0,
            opacity: busy || submitting ? 0.5 : 1,
          })}
        >
          <Icon name="Plus" size={iconSize.md} color={colors.foregroundMuted} />
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "500" }}>
            {t("vNext.createSubtaskInline")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
