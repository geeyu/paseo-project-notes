import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem, TaskStatus } from "../../shared/board";
import { workTypeOf } from "../../shared/organize";
import { t } from "../../shared/text";
import {
  Banner,
  IconButton,
  NO_WRAP_LABEL,
  aria,
  clampedPillLabel,
  control,
  dcProps,
  fontSize,
  hairline,
  hoverable,
  iconSize,
  radius,
  relativeTime,
  space,
  toneColor,
  type Tone,
} from "../kit";
import { isWeb } from "../platform/capabilities";
import { TaskBreadcrumbs, type BreadcrumbNode } from "./task-breadcrumbs";
import { StatusGlyph, statusLabel, type Status } from "./task-status";

const ALL_TASK_STATUSES: readonly Status[] = ["inbox", "todo", "doing", "done"];

const HEADER_STATUS_TONES: Record<Status, Tone> = {
  inbox: "warning",
  todo: "neutral",
  doing: "info",
  done: "success",
};

const WORK_TYPE_TONES: Record<"requirement" | "bug" | "chore", Tone> = {
  requirement: "info",
  bug: "warning",
  chore: "neutral",
};

function workTypeLabel(type: "requirement" | "bug" | "chore"): string {
  switch (type) {
    case "bug":
      return t("workType.bug");
    case "chore":
      return t("workType.chore");
    default:
      return t("workType.requirement");
  }
}

export interface UnifiedTaskHeaderProps {
  theme: PluginTheme;
  item: BoardItem;
  ancestors: readonly BreadcrumbNode[];
  projectLabel: string;
  repoLabel?: string | null;
  parentTitle?: string | null;
  compact?: boolean;
  busy?: boolean;
  /** Allows switching the task's project/pool via pressable project pill. */
  canMove?: boolean;
  /** Optional `testID` for the compact metadata strip (`detail-meta` in Board, `task-dialog-meta` in TaskDialog). */
  metaTestID?: string;
  /** Optional bottom divider below the header block. */
  bordered?: boolean;
  /** Renders a compact priority toggle pill directly in the attribute row (used in TaskDialog). */
  showPriorityToggle?: boolean;
  /** Shows a read-only warning banner when the task is in the trash. */
  showTrashedBanner?: boolean;
  /** Statuses offered in the interactive dropdown; defaults to all 4 (`inbox`, `todo`, `doing`, `done`). */
  statuses?: readonly Status[];
  /** Optional trailing metadata chip(s) (e.g. prompt quick-send toggle in NoteDetail). */
  extraMeta?: ReactNode;
  onSelectAncestor?: (ancestorId: string) => void;
  onPromoteSelf?: () => void;
  onChangeStatus?: (status: TaskStatus) => void;
  onOpenMove?: () => void;
  onOpenReparent?: () => void;
  onTogglePriority?: () => void;
  onUndoAutoTransition?: () => void;
}

/**
 * Unified task header shared across Board (`NoteDetail`), Space Cockpit, ChatFooter, and Sidebar (`TaskDialog`):
 * - Ancestor breadcrumbs (with optional promote button)
 * - Task title
 * - Single compact metadata capsule row (interactive 4-state status dropdown + workType + project + repo + priority + reparent + time)
 * - Honest AI auto-transition undo strip (when lastActor === "reconciler")
 * - Read-only trash state (no status dropdown, no priority toggle, no move/reparent triggers)
 */
export function UnifiedTaskHeader({
  theme,
  item,
  ancestors,
  projectLabel,
  repoLabel,
  parentTitle,
  compact = false,
  busy = false,
  canMove = false,
  metaTestID = "detail-meta",
  bordered = false,
  showPriorityToggle = false,
  showTrashedBanner = false,
  statuses = ALL_TASK_STATUSES,
  extraMeta,
  onSelectAncestor,
  onPromoteSelf,
  onChangeStatus,
  onOpenMove,
  onOpenReparent,
  onTogglePriority,
  onUndoAutoTransition,
}: UnifiedTaskHeaderProps): React.ReactElement {
  const { colors } = theme;
  const trashed = item.deletedAt !== null;
  const isWorkNode = item.kind === "task" || item.kind === "idea";
  const currentStatus: Status = item.kind === "idea" && item.status === "todo" ? "inbox" : item.status;
  const currentStatusTone = HEADER_STATUS_TONES[currentStatus];
  const workType = workTypeOf(item);
  const workTypeTone = WORK_TYPE_TONES[workType];
  const metaPillHeight = compact ? control.compactSm : 26;
  const showAutoUndo = !trashed && isWorkNode && Boolean(item.lastAutoTransition) && item.lastActor === "reconciler";

  const [statusPickerOpen, setStatusPickerOpen] = useState(false);

  useEffect(() => {
    setStatusPickerOpen(false);
  }, [item.id, item.status, trashed]);

  const timeLabel = trashed
    ? t("ui.deletedAt", { time: relativeTime(item.deletedAt) })
    : item.kind === "task" && item.status === "done"
      ? t("ui.completedAt", { time: relativeTime(item.completedAt ?? item.updatedAt) })
      : relativeTime(item.updatedAt);

  return (
    <View
      {...dcProps("task-header-block")}
      style={{
        gap: space.sm,
        ...(bordered ? { paddingBottom: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border } : {}),
      }}
    >
      {ancestors.length > 0 ? (
        <View
          testID="detail-breadcrumbs"
          {...dcProps("task-breadcrumbs")}
          accessibilityLabel={t("detail.breadcrumbsLabel")}
          style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <TaskBreadcrumbs
              ancestors={ancestors}
              currentTitle={item.title}
              theme={theme}
              compact={compact}
              testIdPrefix="detail-breadcrumb"
              onSelect={ancestorId => onSelectAncestor?.(ancestorId)}
            />
          </View>
          {!trashed && onPromoteSelf && item.parentId ? (
            <IconButton
              theme={theme}
              icon="ArrowUpLeft"
              size="sm"
              compact={compact}
              label={t("treeView.promote")}
              disabled={busy}
              onPress={onPromoteSelf}
            />
          ) : null}
        </View>
      ) : null}

      <View style={{ gap: space.xs + 2 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
          <Text
            selectable
            style={{
              flex: 1,
              minWidth: 0,
              color: colors.foreground,
              fontSize: fontSize.heading,
              lineHeight: 25,
              fontWeight: "600",
            }}
          >
            {item.title}
          </Text>
        </View>

        <View
          testID={metaTestID}
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            columnGap: space.xs + 2,
            rowGap: space.xs,
          }}
        >
          {isWorkNode && !trashed && onChangeStatus ? (
            <Pressable
              testID="detail-status-trigger"
              {...dcProps("status-pill")}
              accessibilityRole="button"
              accessibilityLabel={t("detail.changeStatus", { status: statusLabel(currentStatus) })}
              accessibilityState={{ expanded: statusPickerOpen, disabled: busy }}
              {...aria({ expanded: statusPickerOpen })}
              disabled={busy}
              hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : 8}
              onPress={() => { if (!busy) setStatusPickerOpen(value => !value); }}
              style={state => {
                const { pressed, hovered } = hoverable(state);
                const neutral = currentStatusTone === "neutral";
                return {
                  flexDirection: "row",
                  alignItems: "center",
                  flexShrink: 0,
                  gap: 5,
                  minHeight: metaPillHeight,
                  paddingHorizontal: 9,
                  paddingVertical: 3,
                  borderRadius: radius.full,
                  borderWidth: hairline,
                  borderColor: statusPickerOpen
                    ? colors.accent
                    : neutral
                      ? colors.border
                      : toneColor(theme, currentStatusTone, "line"),
                  backgroundColor: neutral
                    ? (pressed || hovered ? colors.surface2 : colors.surface1)
                    : toneColor(theme, currentStatusTone, "soft"),
                  opacity: busy ? 0.5 : pressed ? 0.8 : 1,
                };
              }}
            >
              <StatusGlyph status={currentStatus} theme={theme} size={iconSize.md} />
              <Text
                style={{
                  ...NO_WRAP_LABEL,
                  color: currentStatusTone === "neutral" ? colors.foreground : toneColor(theme, currentStatusTone, "text"),
                  fontSize: fontSize.meta,
                  fontWeight: "600",
                }}
              >
                {statusLabel(currentStatus)}
              </Text>
              <Icon name={statusPickerOpen ? "ChevronUp" : "ChevronDown"} size={iconSize.sm} color={colors.foregroundMuted} />
            </Pressable>
          ) : isWorkNode ? (
            <View
              {...dcProps("status-pill")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                gap: 5,
                minHeight: metaPillHeight,
                paddingHorizontal: 9,
                paddingVertical: 3,
                borderRadius: radius.full,
                borderWidth: hairline,
                borderColor: currentStatusTone === "neutral" ? colors.border : toneColor(theme, currentStatusTone, "line"),
                backgroundColor: currentStatusTone === "neutral" ? colors.surface1 : toneColor(theme, currentStatusTone, "soft"),
              }}
            >
              <StatusGlyph status={currentStatus} theme={theme} size={iconSize.md} />
              <Text
                style={{
                  ...NO_WRAP_LABEL,
                  color: currentStatusTone === "neutral" ? colors.foregroundMuted : toneColor(theme, currentStatusTone, "text"),
                  fontSize: fontSize.meta,
                  fontWeight: "600",
                }}
              >
                {statusLabel(currentStatus)}
              </Text>
            </View>
          ) : null}

          {isWorkNode ? (
            <View
              testID="detail-worktype-pill"
              accessibilityLabel={t("filters.chipLabel", { name: t("editor.workType"), value: workTypeLabel(workType) })}
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                minHeight: metaPillHeight,
                paddingHorizontal: 9,
                paddingVertical: 3,
                borderRadius: radius.full,
                borderWidth: hairline,
                borderColor: workTypeTone === "neutral" ? colors.border : toneColor(theme, workTypeTone, "line"),
                backgroundColor: workTypeTone === "neutral" ? colors.surface1 : toneColor(theme, workTypeTone, "soft"),
              }}
            >
              <Text
                style={{
                  ...NO_WRAP_LABEL,
                  color: workTypeTone === "neutral" ? colors.foregroundMuted : toneColor(theme, workTypeTone, "text"),
                  fontSize: fontSize.meta,
                  fontWeight: "600",
                }}
              >
                {workTypeLabel(workType)}
              </Text>
            </View>
          ) : null}

          {canMove && !trashed && onOpenMove ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("detail.projectMeta", { name: projectLabel })}
              hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : 8}
              onPress={() => { if (!busy) onOpenMove(); }}
              style={state => ({
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                maxWidth: "100%",
                gap: 4,
                minHeight: metaPillHeight,
                paddingHorizontal: 9,
                paddingVertical: 3,
                borderRadius: radius.full,
                backgroundColor: hoverable(state).hovered || hoverable(state).pressed ? colors.surface2 : colors.surface1,
                borderWidth: hairline,
                borderColor: colors.border,
                opacity: hoverable(state).pressed ? 0.8 : 1,
              })}
            >
              <Icon name="Folder" size={iconSize.sm} color={colors.foregroundMuted} />
              <Text
                numberOfLines={isWeb() ? undefined : 1}
                style={{ ...clampedPillLabel(compact ? 220 : 280), color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}
              >
                {projectLabel}
              </Text>
              <Icon name="ChevronDown" size={iconSize.sm} color={colors.foregroundMuted} />
            </Pressable>
          ) : (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                maxWidth: "100%",
                gap: 4,
                minHeight: metaPillHeight,
                paddingHorizontal: 9,
                paddingVertical: 3,
                borderRadius: radius.full,
                backgroundColor: colors.surface2,
              }}
            >
              <Icon name="Folder" size={iconSize.sm} color={colors.foregroundMuted} />
              <Text
                numberOfLines={isWeb() ? undefined : 1}
                style={{ ...clampedPillLabel(compact ? 220 : 280), color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}
              >
                {projectLabel}
              </Text>
            </View>
          )}

          {isWorkNode && repoLabel ? (
            <View
              testID="detail-repo-pill"
              accessibilityLabel={t("filters.chipLabel", { name: t("editor.repo"), value: repoLabel })}
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                maxWidth: "100%",
                gap: 4,
                minHeight: metaPillHeight,
                paddingHorizontal: 9,
                paddingVertical: 3,
                borderRadius: radius.full,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Icon name="FolderGit2" size={iconSize.sm} color={colors.foregroundMuted} />
              <Text
                numberOfLines={isWeb() ? undefined : 1}
                style={{ ...clampedPillLabel(compact ? 180 : 240), color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}
              >
                {repoLabel}
              </Text>
            </View>
          ) : null}

          {showPriorityToggle && !trashed && onTogglePriority ? (
            <Pressable
              testID="detail-priority-pill"
              accessibilityRole="button"
              accessibilityLabel={t("ui.priority")}
              accessibilityState={{ selected: item.priority === "high", disabled: busy }}
              {...aria({ pressed: item.priority === "high" })}
              disabled={busy}
              hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : 8}
              onPress={onTogglePriority}
              style={state => {
                const high = item.priority === "high";
                const { pressed, hovered } = hoverable(state);
                return {
                  flexDirection: "row",
                  alignItems: "center",
                  flexShrink: 0,
                  gap: 4,
                  minHeight: metaPillHeight,
                  paddingHorizontal: 9,
                  paddingVertical: 3,
                  borderRadius: radius.full,
                  borderWidth: hairline,
                  borderColor: high ? toneColor(theme, "danger", "line") : colors.border,
                  backgroundColor: high
                    ? toneColor(theme, "danger", "soft")
                    : pressed || hovered
                      ? colors.surface2
                      : colors.surface1,
                  opacity: busy ? 0.5 : pressed ? 0.8 : 1,
                };
              }}
            >
              <Icon
                name="Flag"
                size={iconSize.sm}
                color={item.priority === "high" ? toneColor(theme, "danger", "mark") : colors.foregroundMuted}
              />
              <Text
                style={{
                  ...NO_WRAP_LABEL,
                  color: item.priority === "high" ? toneColor(theme, "danger", "text") : colors.foregroundMuted,
                  fontSize: fontSize.meta,
                  fontWeight: item.priority === "high" ? "600" : "500",
                }}
              >
                {t("ui.priority")}
              </Text>
            </Pressable>
          ) : null}

          {!trashed && isWorkNode && onOpenReparent ? (
            <Pressable
              testID="detail-reparent-trigger"
              accessibilityRole="button"
              accessibilityLabel={t("reparent.action")}
              disabled={busy}
              hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : 8}
              onPress={() => { if (!busy) onOpenReparent(); }}
              style={state => ({
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                gap: 4,
                maxWidth: "100%",
                minHeight: metaPillHeight,
                paddingHorizontal: 9,
                paddingVertical: 3,
                borderRadius: radius.full,
                borderWidth: hairline,
                borderColor: parentTitle ? toneColor(theme, "accent", "line") : colors.border,
                backgroundColor: parentTitle
                  ? toneColor(theme, "accent", "soft")
                  : hoverable(state).pressed || hoverable(state).hovered
                    ? colors.surface2
                    : colors.surface1,
                opacity: busy ? 0.5 : hoverable(state).pressed ? 0.8 : 1,
              })}
            >
              <Icon name="GitBranch" size={iconSize.sm} color={parentTitle ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
              {parentTitle ? (
                <Text
                  numberOfLines={isWeb() ? undefined : 1}
                  style={{ ...clampedPillLabel(compact ? 190 : 240), color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}
                >
                  {parentTitle}
                </Text>
              ) : (
                <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                  {t("reparent.topLevel")}
                </Text>
              )}
              <Icon name="ChevronDown" size={iconSize.sm} color={colors.foregroundMuted} />
            </Pressable>
          ) : null}

          {timeLabel ? (
            <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {timeLabel}
            </Text>
          ) : null}

          {extraMeta}
        </View>
      </View>

      {isWorkNode && !trashed && onChangeStatus && statusPickerOpen ? (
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
          {statuses.map((status, idx) => {
            const selected = currentStatus === status;
            const tone = HEADER_STATUS_TONES[status];
            const label = statusLabel(status);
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
                  onChangeStatus(status);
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
                      : pressed || hovered
                        ? colors.surface1
                        : "transparent",
                    opacity: busy ? 0.5 : 1,
                  };
                }}
              >
                <StatusGlyph status={status} theme={theme} size={iconSize.md} />
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: selected && tone !== "neutral" ? toneColor(theme, tone, "text") : colors.foreground,
                    fontSize: fontSize.small,
                    fontWeight: selected ? "600" : "400",
                  }}
                >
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

      {showAutoUndo ? (
        <View
          testID={`note-auto-flow-${item.id}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            alignSelf: "flex-start",
            flexShrink: 0,
            minHeight: 28,
            paddingLeft: 10,
            paddingRight: onUndoAutoTransition ? 4 : 10,
            borderRadius: radius.full,
            borderWidth: hairline,
            borderColor: toneColor(theme, "accent", "line"),
            backgroundColor: toneColor(theme, "accent", "soft"),
          }}
        >
          <Icon name="Sparkles" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
          <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, lineHeight: 16, fontWeight: "600" }}>
            {t("cockpit.autoFlowBadge")}
          </Text>
          {onUndoAutoTransition ? (
            <Pressable
              testID={`note-undo-auto-${item.id}`}
              accessibilityRole="button"
              accessibilityLabel={`${t("cockpit.undoAutoFlow")}: ${item.title}`}
              disabled={busy}
              onPress={onUndoAutoTransition}
              hitSlop={compact ? { top: 10, bottom: 10, left: 6, right: 8 } : { top: 6, bottom: 6, left: 4, right: 6 }}
              style={state => ({
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                gap: 3,
                minHeight: 20,
                paddingHorizontal: 8,
                borderRadius: radius.full,
                backgroundColor: hoverable(state).pressed ? colors.surface2 : colors.surface0,
                borderWidth: hairline,
                borderColor: toneColor(theme, "accent", "line"),
                opacity: busy ? 0.5 : 1,
              })}
            >
              <Icon name="RotateCcw" size={iconSize.sm} color={toneColor(theme, "accent", "text")} />
              <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, lineHeight: 16, fontWeight: "600" }}>
                {t("cockpit.undoAutoFlow")}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {trashed && showTrashedBanner ? (
        <Banner theme={theme} tone="warning" message={t("detail.trashedReadonlyHint")} />
      ) : null}
    </View>
  );
}
