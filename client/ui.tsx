import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type DimensionValue, type StyleProp, type ViewStyle } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem, type BoardProject, type NoteFields, type NoteKind, type TaskStatus } from "../shared/board";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import type { NeedsYouItem } from "../shared/space-checklist";
import type { WorkTreeRollup } from "../shared/tree";
import { workTypeOf } from "../shared/organize";
import { basename, filePathFromLink } from "../shared/files";
import { Button, IconButton, NO_WRAP_LABEL, ProjectMark, StatusDot, Tabs, cardElevation, clampedPillLabel, control, fontSize, hairline, hoverable, hue, iconSize, isDarkTheme, radius, relativeTime, space, toneColor, useOwnedText, withAlpha, type Hue, type Tone } from "./kit";
import { LaunchChip, useVisibleLaunchChip, type LaunchLinks } from "./launch-ui";
import { DesignLine } from "./design";
import { NO_REPO_ID, type DesignStatus } from "../shared/launch";
import { StatusGlyph, StatusSegmented } from "./primitives/task-status";
import { PAGE_PILL_TONES, pagePillState, type NotesFilters, type PagePillState } from "./store";

export { StatusGlyph, StatusSegmented };
export const KIND_LABELS: Record<NoteKind, string> = { get task() { return t("ui.task"); }, get prompt() { return t("ui.prompt"); }, get idea() { return t("ui.idea"); } };
export const KIND_ICONS: Record<NoteKind, string> = { task: "CheckSquare", prompt: "Terminal", idea: "Lightbulb" };
/** Fixed category colors: the same in tabs, the editor, list marks and empty states. */
export const KIND_TONES: Record<NoteKind, Hue> = { task: "blue", prompt: "violet", idea: "amber" };
export const STATUSES: TaskStatus[] = ["todo", "doing", "done"];
export const ALL_STATUSES: TaskStatus[] = ["inbox", "todo", "doing", "done"];
export const STATUS_LABELS: Record<TaskStatus, string> = {
  get inbox() { return t("ui.inboxStatus"); },
  get todo() { return t("ui.todo"); },
  get doing() { return t("ui.doing"); },
  get done() { return t("ui.done"); },
};
/** Grey (inbox/todo) → blue (doing) → green (done), like running and done everywhere else in Paseo's plugins. */
export const STATUS_TONES: Record<TaskStatus, Tone> = { inbox: "neutral", todo: "neutral", doing: "info", done: "success" };
/** 重点 is red and 置顶 amber: attention colors, which the kit keeps out of project marks. */
export const MARK_HUES = { high: "red", pinned: "amber" } as const satisfies Record<string, Hue>;
export const ALL_PROJECT_ID = "__all_projects__";

export function statusColor(theme: PluginTheme, status: TaskStatus) { return toneColor(theme, STATUS_TONES[status], "mark"); }
/** Colored text for a status label; 待办 / 收集箱 keep the regular text color. */
export function statusText(theme: PluginTheme, status: TaskStatus) { return status === "todo" || status === "inbox" ? theme.colors.foreground : toneColor(theme, STATUS_TONES[status]); }
/** One-line preview of a body: whitespace and list markers collapse, so two lines show two lines of content. */
export function excerpt(body: string) {
  const text = body.slice(0, 2000)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .split("\n").filter(line => !/^\s*(?:https?:\/\/|www\.|\/|~\/|\.{1,2}\/|[A-Za-z]:[\\/])\S*\s*$/i.test(line)).join("\n")
    .replace(/(^|\n)\s*(?:[-*•]|\d+[.)、])\s+/g, "$1")
    .replace(/\S+/g, token => {
      if (token.length <= 48) return token;
      // Chinese/Japanese/Korean prose has no spaces: its whole paragraph is one token, so leave it to the 240 cap.
      if (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(token)) return token;
      const chars = Array.from(token);
      return chars.length > 48 ? `${chars.slice(0, 45).join("")}…` : token;
    })
    .replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, 240).join("");
}
export const itemKey = (item: Pick<BoardItem, "projectId" | "id">) => `${item.projectId}:${item.id}`;

export { readableBody } from "./readable-body";

/** Compiled, not inline: react-native-web only polyfills box-none / none for StyleSheet styles. */
export const touch = StyleSheet.create({ through: { pointerEvents: "box-none" }, ignore: { pointerEvents: "none" } });

/** Row and card callbacks receive the item; the object must be referentially stable so memoized rows skip re-rendering. */
export interface NoteActions {
  open(item: BoardItem): void; start(item: BoardItem): void; edit(item: BoardItem): void; copy(item: BoardItem): void;
  remove(item: BoardItem): void; restore(item: BoardItem): void; status(item: BoardItem, status: TaskStatus): void;
  update(item: BoardItem, fields: Partial<NoteFields>): void;
  undoAutoTransition?(item: BoardItem): void;
  createSubtask?(parent: BoardItem): void;
  reparent?(item: BoardItem, nextParentId: string | null): void;
  promote?(item: BoardItem): void;
  demote?(item: BoardItem, orderedSiblingIds?: readonly string[]): void;
  moveToTodo?(item: BoardItem): void;
}

export const WORK_TYPES = ["requirement", "bug", "chore"] as const;
export const WORK_TYPE_TONES: Record<(typeof WORK_TYPES)[number], Tone> = { requirement: "info", bug: "warning", chore: "neutral" };
export const WORK_TYPE_LABELS = { get requirement() { return t("workType.requirement"); }, get bug() { return t("workType.bug"); }, get chore() { return t("workType.chore"); } };
/** 需求 / 缺陷 / 杂项: what the work is, not where it lives. */
export function WorkTypeBadge({ theme, type }: { theme: PluginTheme; type: (typeof WORK_TYPES)[number] }) {
  const tone = WORK_TYPE_TONES[type];
  return <View style={{ flexShrink: 0, paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.sm, borderWidth: hairline, borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") }}>
    <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, tone, "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{WORK_TYPE_LABELS[type]}</Text>
  </View>;
}

/** A secondary-button look with a trailing chevron: opens a picker (project scope, select fields). `leading` replaces `icon` (project marks). */
export function PickerButton({ theme, icon, leading, label, onPress, disabled = false, accessibilityLabel, trailingIcon = "ChevronDown", block = false, maxWidth, placeholder = false, expanded }: {
  theme: PluginTheme; icon?: string; leading?: ReactNode; label: string; onPress: () => void; disabled?: boolean; accessibilityLabel?: string; trailingIcon?: string; block?: boolean; maxWidth?: DimensionValue; placeholder?: boolean; expanded?: boolean;
}) {
  const { colors } = theme;
  const color = placeholder ? colors.foregroundMuted : colors.foreground;
  const hasNumericCap = !block && typeof maxWidth === "number";
  const hasDynamicCap = !block && maxWidth !== undefined && typeof maxWidth !== "number";
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} aria-disabled={disabled} aria-expanded={expanded} disabled={disabled} onPress={onPress} hitSlop={{ top: 8, bottom: 8 }}
    style={state => ({
      flexDirection: "row", alignItems: "center", gap: space.xs + 2,
      minHeight: block ? control.compactMd : control.md, paddingHorizontal: space.md - 2,
      borderRadius: radius.md, backgroundColor: colors.surface2,
      ...(block
        ? { width: "100%", alignSelf: "stretch", flexShrink: 1, minWidth: 0, borderWidth: hairline, borderColor: colors.border }
        : { flexShrink: 0 }),
      ...(maxWidth !== undefined ? { maxWidth } : {}),
      opacity: disabled ? 0.6 : hoverable(state).pressed ? 0.8 : 1,
    })}>
    {leading ?? (icon ? <Icon name={icon} size={iconSize.lg} color={colors.foregroundMuted} /> : null)}
    {block ? (
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color, fontSize: fontSize.body }}>{label}</Text>
    ) : hasNumericCap ? (
      <Text numberOfLines={Platform?.OS === "web" ? undefined : 1} style={{ ...clampedPillLabel(Math.max(48, (maxWidth as number) - 48)), color, fontSize: fontSize.body }}>{label}</Text>
    ) : hasDynamicCap ? (
      <Text numberOfLines={Platform?.OS === "web" ? undefined : 1} style={{ ...clampedPillLabel(220), color, fontSize: fontSize.body }}>{label}</Text>
    ) : (
      <Text style={{ ...NO_WRAP_LABEL, color, fontSize: fontSize.body }}>{label}</Text>
    )}
    <Icon name={trailingIcon} size={iconSize.md} color={colors.foregroundMuted} />
  </Pressable>;
}

/** The compact form of the primary "新建" button: same accent fill, icon only. */
export function PrimaryIconButton({ theme, icon, label, onPress, disabled = false, compact = false }: { theme: PluginTheme; icon: string; label: string; onPress: () => void; disabled?: boolean; compact?: boolean }) {
  const edge = compact ? control.compactMd : control.md;
  return <Pressable accessibilityRole="button" accessibilityLabel={label} aria-disabled={disabled} disabled={disabled} onPress={onPress} hitSlop={compact ? { top: 6, bottom: 6, left: 6, right: 6 } : { top: 8, bottom: 8, left: 6, right: 6 }}
    style={state => ({ width: edge, height: edge, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: theme.colors.accent, opacity: disabled ? 0.45 : hoverable(state).pressed ? 0.8 : 1 })}>
    <Icon name={icon} size={iconSize.lg} color={theme.colors.accentForeground} />
  </Pressable>;
}

/** Notion-style Rollup progress pill with mini bar for tasks that have nested descendants. */
export function RollupPill({ theme, rollup, showPercent = false, compact = false }: {
  theme: PluginTheme;
  rollup: WorkTreeRollup;
  showPercent?: boolean;
  compact?: boolean;
}) {
  if (rollup.totalDescendants <= 0) return null;
  const { colors } = theme;
  const allDone = rollup.doneDescendants >= rollup.totalDescendants;
  const tone: Tone = allDone ? "success" : rollup.doingDescendants > 0 ? "info" : "neutral";
  const barColor = tone === "neutral" ? colors.foregroundMuted : toneColor(theme, tone, "mark");
  const textColor = tone === "neutral" ? colors.foregroundMuted : toneColor(theme, tone, "text");
  const label = showPercent
    ? t("treeView.subtaskProgress", { done: rollup.doneDescendants, total: rollup.totalDescendants, pct: rollup.progressPct })
    : t("treeView.subtaskCount", { done: rollup.doneDescendants, total: rollup.totalDescendants });
  return <View testID="rollup-pill" style={{
    flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start", flexShrink: 0,
    minHeight: 24, paddingHorizontal: 8, borderRadius: radius.full,
    borderWidth: hairline,
    borderColor: tone === "neutral" ? colors.border : toneColor(theme, tone, "line"),
    backgroundColor: tone === "neutral" ? colors.surface2 : toneColor(theme, tone, "soft"),
  }}>
    <Icon name="CornerDownRight" size={iconSize.sm} color={barColor} />
    <Text style={{ ...NO_WRAP_LABEL, color: textColor, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{label}</Text>
    {!compact || showPercent ? <View style={{ width: 32, height: 4, flexShrink: 0, borderRadius: radius.full, backgroundColor: withAlpha(colors.foreground, isDarkTheme(theme) ? 0.14 : 0.12), overflow: "hidden" }}>
      <View style={{ width: `${Math.max(0, Math.min(100, rollup.progressPct))}%`, height: "100%", borderRadius: radius.full, backgroundColor: barColor }} />
    </View> : null}
  </View>;
}

export function KindIcon({ theme, kind, size = 16 }: { theme: PluginTheme; kind: NoteKind; size?: number }) {
  return <Icon name={KIND_ICONS[kind]} size={size} color={toneColor(theme, KIND_TONES[kind], "mark")} />;
}

type ScopeProject = Pick<BoardProject, "id" | "name" | "path" | "retired">;
/**
 * Who a note belongs to: the kit `ProjectMark` (the project's color in every plugin), a fixed inbox tile for 随手记,
 * a grey tile for removed projects and a stack for 全部项目.
 */
export function ScopeMark({ theme, project, size = 18 }: { theme: PluginTheme; project: ScopeProject; size?: number }) {
  if (project.id === ALL_PROJECT_ID) return <View style={{ width: size, height: size, flexShrink: 0, alignItems: "center", justifyContent: "center" }}><Icon name="Layers" size={Math.min(16, size)} color={theme.colors.foregroundMuted} /></View>;
  const inbox = project.id === INBOX_PROJECT_ID;
  if (!inbox && !project.retired) return <ProjectMark theme={theme} name={project.name} size={size} />;
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, flexShrink: 0, borderRadius: Math.round(size * 0.3), alignItems: "center", justifyContent: "center", backgroundColor: hue(theme, inbox ? "cyan" : "gray") }}>
    <Icon name={inbox ? "Inbox" : "FolderX"} size={Math.round(size * 0.68)} color="#ffffff" />
  </View>;
}

/** Read-only status glyph holder matching SelectBox dimensions so card and row alignment stays steady. */
function CardStatusIndicator({ theme, status, testID }: { theme: PluginTheme; status: TaskStatus; testID: string }) {
  return <View testID={testID} accessibilityLabel={STATUS_LABELS[status]} style={[touch.ignore, { width: 20, height: 20, alignItems: "center", justifyContent: "center" }]}>
    <StatusGlyph theme={theme} status={status} />
  </View>;
}

const metaText = (theme: PluginTheme) => ({ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 });
/** "📌 🚩重点 · ▣ 项目 · 2 小时前": pin and flag in their colors, the project's mark before its name. */

export function NoteMeta({ theme, item, project }: { theme: PluginTheme; item: BoardItem; project?: ScopeProject | null }) {
  const trashed = item.deletedAt !== null, high = item.priority === "high" && !trashed, text = metaText(theme);
  const dot = <Text style={{ ...text, ...NO_WRAP_LABEL }}>{t("ui.metaSeparator")}</Text>;
  return <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space.xs + 1, rowGap: 2, minWidth: 0 }}>
    {item.pinned && !trashed ? <Icon name="Pin" size={12} color={hue(theme, MARK_HUES.pinned)} /> : null}
    {high ? <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 3 }}>
      <Icon name="Flag" size={12} color={hue(theme, MARK_HUES.high)} />
      <Text style={{ ...text, ...NO_WRAP_LABEL, color: hue(theme, MARK_HUES.high, "text"), fontWeight: "500" }}>{t("ui.priority")}</Text>
    </View> : null}
    {high ? dot : null}
    {project ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 1, minWidth: 0 }}>
      <ScopeMark theme={theme} project={project} size={14} />
      <Text numberOfLines={1} style={{ ...text, flexShrink: 1, minWidth: 0 }}>{project.name}</Text>
      {dot}
    </View> : null}
    <Text style={{ ...text, ...NO_WRAP_LABEL }}>{trashed ? t("ui.deletedAt", { time: relativeTime(item.deletedAt) })
      : item.kind === "task" && item.status === "done" ? t("ui.completedAt", { time: relativeTime(item.completedAt ?? item.updatedAt) })
      : relativeTime(item.updatedAt)}</Text>
  </View>;
}

/**
 * Whole-item press target that can hold its own buttons: react-native-web renders buttons as <button>, which must not
 * nest, so the pressable fills the frame behind the content and the content passes touches through except its controls.
 */
function PressableFrame({ theme, label, onPress, selected = false, selectedColor, base = "transparent", hovered, style, children }: {
  theme: PluginTheme; label: string; onPress: () => void; selected?: boolean; selectedColor?: string; base?: string; hovered: string; style?: StyleProp<ViewStyle>; children: ReactNode;
}) {
  return <View style={[{ borderRadius: radius.lg, overflow: "hidden" }, style]}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} aria-selected={selected} onPress={onPress}
      style={state => ({ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: selected ? selectedColor ?? theme.colors.surface2 : hoverable(state).hovered || hoverable(state).pressed ? hovered : base })} />
    <View style={[touch.through, { flexDirection: "row", alignItems: "flex-start", gap: 10 }]}>{children}</View>
  </View>;
}

function NoteText({ theme, item, project, previewLines, parentTitle }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; previewLines: number; parentTitle?: string | null }) {
  const { colors } = theme, done = item.kind === "task" && item.status === "done" && item.deletedAt === null;
  const autoSummary = item.kind === "task" && item.deletedAt === null && item.autoSummary?.trim() ? item.autoSummary.trim() : "";
  const preview = done || autoSummary ? "" : excerpt(item.body);
  // Grows without a zero basis: inside the column that also holds the launch line, `flex: 1` collapses on native (Yoga).
  return <View aria-hidden style={[touch.ignore, { flexGrow: 1, flexShrink: 1, minWidth: 0, gap: 3 }]}>
    {parentTitle ? <View testID={`note-parent-crumb-${item.id}`} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="CornerDownRight" size={11} color={colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>
        {t("treeView.parentBreadcrumb", { title: parentTitle })}
      </Text>
    </View> : null}
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs + 2, minWidth: 0 }}>
      {item.kind === "task" ? <WorkTypeBadge theme={theme} type={workTypeOf(item)} /> : null}
      <Text numberOfLines={2} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: done ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.body, lineHeight: 20, fontWeight: "500" }}>{item.title}</Text>
    </View>
    {autoSummary ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0 }}>
      <Icon name="Sparkles" size={11} color={toneColor(theme, "accent", "mark")} />
      <Text testID={`note-auto-summary-${item.id}`} numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{autoSummary}</Text>
    </View> : null}
    {preview && previewLines > 0 ? <Text numberOfLines={previewLines} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{preview}</Text> : null}
    <View style={{ paddingTop: 1 }}><NoteMeta theme={theme} item={item} project={project} /></View>
  </View>;
}

/** Auto-flow badge with 1-click undo when the background reconciler automatically transitioned a task's status. */
export function AutoFlowUndoPill({ theme, item, busy, compact = false, onUndo }: {
  theme: PluginTheme; item: BoardItem; busy: boolean; compact?: boolean; onUndo?: (item: BoardItem) => void;
}) {
  const { colors } = theme;
  return <View testID={`note-auto-flow-${item.id}`}
    style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", flexShrink: 0, minHeight: 24, paddingLeft: 8, paddingRight: onUndo ? 3 : 8,
      borderRadius: radius.full, borderWidth: hairline, borderColor: toneColor(theme, "accent", "line"), backgroundColor: toneColor(theme, "accent", "soft") }}>
    <Icon name="Sparkles" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
    <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, lineHeight: 16, fontWeight: "600" }}>{t("cockpit.autoFlowBadge")}</Text>
    {onUndo ? <Pressable testID={`note-undo-auto-${item.id}`} accessibilityRole="button"
      accessibilityLabel={`${t("cockpit.undoAutoFlow")}: ${item.title}`} disabled={busy}
      onPress={event => { event?.stopPropagation?.(); onUndo(item); }}
      hitSlop={compact ? { top: 10, bottom: 10, left: 6, right: 8 } : { top: 6, bottom: 6, left: 4, right: 6 }}
      style={state => ({ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 3, minHeight: 18, paddingHorizontal: 6, borderRadius: radius.full,
        backgroundColor: hoverable(state).pressed ? colors.surface2 : colors.surface0, borderWidth: hairline, borderColor: toneColor(theme, "accent", "line"), opacity: busy ? 0.5 : 1 })}>
      <Icon name="RotateCcw" size={iconSize.sm} color={toneColor(theme, "accent", "text")} />
      <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, lineHeight: 16, fontWeight: "600" }}>{t("cockpit.undoAutoFlow")}</Text>
    </Pressable> : null}
  </View>;
}

/** Multi-select box: replaces the status glyph while a selection is running. */
function SelectBox({ theme, item, selected, onPress }: { theme: PluginTheme; item: BoardItem; selected: boolean; onPress(): void }) {
  const color = selected ? toneColor(theme, "info", "mark") : theme.colors.border;
  return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selected }} accessibilityLabel={t("ui.selectTitle", { title: item.title })} onPress={onPress}
    style={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}>
    <View style={{ width: 18, height: 18, borderRadius: radius.sm, borderWidth: 1.5, borderColor: color, backgroundColor: selected ? color : "transparent", alignItems: "center", justifyContent: "center" }}>
      {selected ? <Icon name="Check" size={iconSize.sm} color={theme.colors.surface0} /> : null}
    </View>
  </Pressable>;
}

/** Renders a card/row's meta badge strip only when at least one badge is visible, avoiding empty gap wrappers. */
function CardMetaBadges({ theme, item, rollup, pagePill, launches, design, onOpenDesign, showAutoUndo, busy, compact, onUndo }: {
  theme: PluginTheme;
  item: BoardItem;
  rollup?: WorkTreeRollup | null;
  pagePill?: { stage: string; status: string; queuedPosition?: number } | null;
  launches?: LaunchLinks;
  design?: DesignStatus | null;
  onOpenDesign?: (itemId: string) => void;
  showAutoUndo: boolean;
  busy: boolean;
  compact: boolean;
  onUndo?: (item: BoardItem) => void;
}) {
  const showRollup = Boolean(rollup && rollup.totalDescendants > 0);
  const showPagePill = Boolean(pagePill);
  const showDesign = Boolean(design);
  const visibleLaunch = useVisibleLaunchChip(showPagePill ? undefined : launches, item.id, item.status, showDesign);
  const hasMetaBadges = showRollup || showPagePill || Boolean(visibleLaunch) || showDesign || showAutoUndo;
  if (!hasMetaBadges) return null;
  return (
    <View testID={`note-meta-badges-${item.id}`} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {showRollup ? <RollupPill theme={theme} rollup={rollup!} compact={compact} /> : null}
      {showPagePill ? (
        <PagePill theme={theme} stage={pagePill!.stage} status={pagePill!.status} queuedPosition={pagePill!.queuedPosition} />
      ) : visibleLaunch && launches ? (
        <LaunchChip theme={theme} links={launches} itemId={item.id} itemStatus={item.status} hasDesign={showDesign} />
      ) : null}
      {showDesign ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(item.id) : undefined} /> : null}
      {showAutoUndo ? <AutoFlowUndoPill theme={theme} item={item} busy={busy} compact={compact} onUndo={onUndo} /> : null}
    </View>
  );
}

/**
 * Board card: read-only status glyph (status changes happen deliberately in detail/bulk with completion confirmation),
 * title, a short excerpt and the colored meta, then what the agents it started are doing (pressing that opens the
 * agent). Tap elsewhere opens the detail.
 */
export const NoteCard = memo(function NoteCard({ theme, item, project, busy, actions, launches, design, onOpenDesign, onUndoAutoTransition, onMore, selectable = false, selected = false, onSelect, pagePill, compact = false, hasLaunch = false, rollup = null, parentTitle = null }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; busy: boolean; actions: NoteActions; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (itemId: string) => void; onUndoAutoTransition?: (item: BoardItem) => void; onMore?: () => void; selectable?: boolean; selected?: boolean; onSelect?: () => void; pagePill?: { stage: string; status: string; queuedPosition?: number } | null; compact?: boolean; hasLaunch?: boolean; rollup?: WorkTreeRollup | null; parentTitle?: string | null }) {
  const { colors } = theme, dark = isDarkTheme(theme), [hovered, setHovered] = useState(false), trashed = item.deletedAt !== null;
  const toggle = (fields: Partial<NoteFields>) => { if (!busy) actions.update(item, fields); };
  const undoAuto = onUndoAutoTransition ?? actions.undoAutoTransition;
  const showAutoUndo = !trashed && item.kind === "task" && Boolean(item.lastAutoTransition) && item.lastActor === "reconciler";
  const cardSurface = dark ? colors.surface1 : colors.surface0;
  const cardHoverSurface = dark ? colors.surface2 : colors.surface0;
  const cardBorder = selected
    ? toneColor(theme, KIND_TONES[item.kind], "line")
    : hovered
      ? withAlpha(colors.foreground, dark ? 0.2 : 0.16)
      : dark ? withAlpha(colors.foreground, 0.08) : withAlpha(colors.border, 0.95);
  const webShadow = cardElevation(theme, hovered);
  const quick = !trashed && !selectable && (hovered || onMore) ? <View style={{ position: "absolute", top: 6, right: 6, flexDirection: "row", alignItems: "center", gap: 2, borderRadius: radius.sm, backgroundColor: cardSurface, borderWidth: hovered ? hairline : 0, borderColor: colors.border }}>
    {hovered ? <IconButton theme={theme} icon="Flag" size="sm" compact={compact} label={item.priority === "high" ? t("ui.clearPriority", { title: item.title }) : t("ui.markPriority", { title: item.title })}
      active={item.priority === "high"} onPress={() => toggle({ priority: item.priority === "high" ? "normal" : "high" })} /> : null}
    {hovered ? <IconButton theme={theme} icon="Pin" size="sm" compact={compact} label={item.pinned ? t("ui.unpin", { title: item.title }) : t("ui.pinTitle", { title: item.title })}
      active={item.pinned} onPress={() => toggle({ pinned: !item.pinned })} /> : null}
    {onMore ? <IconButton theme={theme} icon="Ellipsis" size="sm" compact={compact} label={t("ui.moreTitle", { title: item.title })} onPress={onMore} /> : null}
  </View> : null;
  return <View {...(Platform.OS === "web" ? { onPointerEnter: () => setHovered(true), onPointerLeave: () => setHovered(false) } : {})}>
    <PressableFrame theme={theme} label={item.title} onPress={() => selectable ? onSelect?.() : actions.open(item)} selected={selected} selectedColor={toneColor(theme, KIND_TONES[item.kind], "soft")} base={cardSurface} hovered={cardHoverSurface} style={[{ borderWidth: hairline, borderColor: cardBorder }, webShadow]}>
      <View style={[touch.through, { paddingTop: space.md - 2, paddingLeft: space.md - 2 }]}>{selectable ? <SelectBox theme={theme} item={item} selected={selected} onPress={() => onSelect?.()} /> : <CardStatusIndicator theme={theme} status={item.status} testID={`note-status-${item.id}`} />}</View>
      <View style={[touch.through, { flex: 1, minWidth: 0, gap: space.xs + 2, paddingVertical: space.md - 2, paddingRight: onMore ? 40 : space.md }]}>
        <NoteText theme={theme} item={item} project={project} previewLines={compact ? 0 : 2} parentTitle={parentTitle} />
        {!trashed ? (
          <CardMetaBadges
            theme={theme}
            item={item}
            rollup={rollup}
            pagePill={pagePill}
            launches={launches}
            design={design}
            onOpenDesign={onOpenDesign}
            showAutoUndo={showAutoUndo}
            busy={busy}
            compact={compact}
            onUndo={undoAuto}
          />
        ) : null}
      </View>
      {quick}
    </PressableFrame>
  </View>;
});

/**
 * List row (kit Row metrics): tasks lead with their status glyph, prompts and ideas with their colored kind icon (and
 * a copy button), the trash with the kind icon and a green 恢复. The selected row is tinted with the kind's color.
 */
export const NoteRow = memo(function NoteRow({ theme, item, project, selected = false, busy, actions, launches, design, onOpenDesign, onUndoAutoTransition, onMore, selectable = false, onSelect, compact = false, rollup = null, parentTitle = null }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; selected?: boolean; busy: boolean; actions: NoteActions; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (itemId: string) => void; onUndoAutoTransition?: (item: BoardItem) => void; onMore?: () => void; selectable?: boolean; onSelect?: () => void; compact?: boolean; rollup?: WorkTreeRollup | null; parentTitle?: string | null }) {
  const { colors } = theme, trashed = item.deletedAt !== null, task = item.kind === "task" && !trashed;
  const undoAuto = onUndoAutoTransition ?? actions.undoAutoTransition;
  const showAutoUndo = !trashed && item.kind === "task" && Boolean(item.lastAutoTransition) && item.lastActor === "reconciler";
  const leading = selectable ? <SelectBox theme={theme} item={item} selected={selected} onPress={() => onSelect?.()} /> : task ? <CardStatusIndicator theme={theme} status={item.status} testID={`note-status-${item.id}`} /> : <KindIcon theme={theme} kind={item.kind} />;
  const trailing = trashed ? <View style={{ marginVertical: -space.xs }}><Button theme={theme} label={t("ui.restore")} icon="RotateCcw" size="sm" compact={compact} tone="success" disabled={busy} accessibilityLabel={t("ui.restoreTitle", { title: item.title })} onPress={() => actions.restore(item)} /></View>
    : <View style={{ flexDirection: "row", alignItems: "center", marginVertical: -space.xs, marginRight: -space.xs }}>
      {task ? null : <IconButton theme={theme} icon="Copy" size="sm" compact={compact} label={t("ui.copyTitle", { title: item.title })} onPress={() => actions.copy(item)} />}
      {onMore ? <IconButton theme={theme} icon="Ellipsis" size="sm" compact={compact} label={t("ui.moreTitle", { title: item.title })} onPress={onMore} /> : null}
    </View>;
  return <PressableFrame theme={theme} label={item.title} onPress={() => selectable ? onSelect?.() : actions.open(item)} selected={selected} selectedColor={toneColor(theme, KIND_TONES[item.kind], "soft")} base={colors.surface1} hovered={colors.surface2} style={{ paddingVertical: 10, paddingHorizontal: space.md, borderWidth: hairline, borderColor: selected ? toneColor(theme, KIND_TONES[item.kind], "line") : colors.border }}>
    <View style={[touch.through, { minHeight: 20, justifyContent: "center" }]}>{leading}</View>
    <View style={[touch.through, { flex: 1, minWidth: 0, gap: space.xs + 2 }]}>
      <NoteText theme={theme} item={item} project={project} previewLines={task ? 1 : 2} parentTitle={parentTitle} />
      {!trashed ? (
        <CardMetaBadges
          theme={theme}
          item={item}
          rollup={rollup}
          launches={launches}
          design={design}
          onOpenDesign={onOpenDesign}
          showAutoUndo={showAutoUndo}
          busy={busy}
          compact={compact}
          onUndo={undoAuto}
        />
      ) : null}
    </View>
    {trailing ? <View style={[touch.through, { minHeight: 20, justifyContent: "center" }]}>{trailing}</View> : null}
  </PressableFrame>;
});

/** Kit `SectionHeader` metrics with a drawn leading mark (status glyph, project mark); `color` tints the title and count. */
export function GroupHeader({ theme, title, count, leading, color, open, onToggle }: {
  theme: PluginTheme; title: string; count?: number; leading?: ReactNode; color?: string; open?: boolean; onToggle?: () => void;
}) {
  const { colors } = theme;
  const label = <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flex: 1, minWidth: 0 }}>
    {onToggle ? <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} /> : null}
    {leading}
    <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: color ?? colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: color ? "600" : "500" }}>{title}</Text>
    {count !== undefined ? <Text style={{ ...NO_WRAP_LABEL, color: color ?? colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"], opacity: 0.8 }}>{count}</Text> : null}
  </View>;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32, paddingHorizontal: space.md, paddingTop: space.sm }}>
    {onToggle ? <Pressable accessibilityRole="button" accessibilityLabel={open ? t("ui.collapseTitle", { title }) : t("ui.expandTitle", { title })} aria-expanded={open} onPress={onToggle} style={{ flex: 1, minWidth: 0 }}>{label}</Pressable> : label}
  </View>;
}

/** Like the kit TextField, plus length limits, a bounded or filling (grow) multiline height and submit-on-enter. */
export function FormField({ theme, label, value, onChangeText, placeholder, multiline = false, grow = false, compact = false, minHeight, maxHeight, maxLength, autoFocus = false, editable = true, onSubmitEditing, accessibilityLabel, onPasteImages, onPasteFiles, corner, below, footer, onSelectionChange }: {
  theme: PluginTheme; label: string; value: string; onChangeText: (value: string) => void; placeholder?: string; multiline?: boolean; grow?: boolean; compact?: boolean; minHeight?: number; maxHeight?: number;
  maxLength?: number; autoFocus?: boolean; editable?: boolean; onSubmitEditing?: () => void; accessibilityLabel?: string;
  /* Web only: image files pasted into this field. The default paste is cancelled so no filename text lands in the body. */
  onPasteImages?: (files: File[]) => void;
  /* Web only: any pasted files plus the clipboard text, so the field can insert a reference. Return true to consume the paste. */
  onPasteFiles?: (files: File[], text: string) => boolean;
  /** A small control pinned to the field's bottom-right corner, e.g. the attach button. */
  corner?: React.ReactNode;
  /** Content glued under the input itself and above the footer, e.g. thumbnails of what the field now holds. */
  below?: React.ReactNode;
  /** One line under the field: paste progress, a rejection, or how to embed an image. */
  footer?: { text: string; tone?: "muted" | "danger" } | null;
  /** Caret position, so a pasted image lands where the cursor is. */
  onSelectionChange?: (start: number, end: number) => void;
}) {
  const { colors } = theme;
  // The native field owns the typed text; external rewrites (AI, paste, 载入最新) are pushed into it.
  const { input, seed, generation, onType } = useOwnedText(value, onChangeText, autoFocus);
  const wrapper = useRef<View>(null);
  const paste = useRef(onPasteImages); paste.current = onPasteImages;
  const pasteFiles = useRef(onPasteFiles); pasteFiles.current = onPasteFiles;
  // React Native Web has no onPaste prop; the DOM node behind the field is the only place to hear the clipboard.
  useEffect(() => {
    if (Platform?.OS !== "web" || (!onPasteImages && !onPasteFiles)) return;
    const node = wrapper.current as unknown as HTMLElement | null;
    if (!node || typeof node.addEventListener !== "function") return;
    const handler = (event: ClipboardEvent) => {
      const clipboard = event.clipboardData;
      if (pasteFiles.current) {
        const files = Array.from(clipboard?.files ?? []);
        const text = clipboard?.getData("text/plain") ?? "";
        if (files.length === 0 && !text.trim()) return;
        if (pasteFiles.current(files, text)) event.preventDefault();
        return;
      }
      const files = Array.from(clipboard?.files ?? []).filter(file => file.type.startsWith("image/"));
      if (files.length === 0 || !paste.current) return;
      event.preventDefault();
      paste.current(files);
    };
    node.addEventListener("paste", handler, true);
    return () => node.removeEventListener("paste", handler, true);
  }, [onPasteImages, onPasteFiles]);
  return <View ref={wrapper} style={{ gap: space.xs + 2, ...(grow ? { flexGrow: 1 } : {}) }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{label}</Text>
    {/* The corner control hangs off the input alone, so content passed as `below` cannot drag it down. */}
    <View style={{ position: "relative", ...(grow ? { flexGrow: 1 } : {}) }}>
      <TextInput key={generation} ref={input} accessibilityLabel={accessibilityLabel ?? label} defaultValue={seed} onChangeText={onType} placeholder={placeholder} placeholderTextColor={colors.foregroundMuted} multiline={multiline} editable={editable}
        maxLength={maxLength} onSubmitEditing={onSubmitEditing} returnKeyType={multiline ? "default" : "done"} blurOnSubmit={!multiline} textAlignVertical={multiline ? "top" : "center"}
        onSelectionChange={onSelectionChange ? event => onSelectionChange(event.nativeEvent.selection.start, event.nativeEvent.selection.end) : undefined}
        style={{ color: colors.foreground, backgroundColor: colors.surface2, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, minHeight: minHeight ?? (multiline ? 120 : 36), ...(maxHeight ? { maxHeight } : {}), ...(grow ? { flexGrow: 1 } : {}), paddingHorizontal: space.md, paddingVertical: space.sm, fontSize: 16, lineHeight: 20, opacity: editable ? 1 : 0.6 }} />
      {corner ? <View style={{ position: "absolute", right: space.xs + 2, bottom: 4 }}>{corner}</View> : null}
    </View>
    {below ?? null}
    {footer ? <Text style={{ color: footer.tone === "danger" ? colors.statusDanger : colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{footer.text}</Text> : null}
  </View>;
}

/** Small uppercase-free label above a group of controls. */
export function FieldLabel({ theme, children }: { theme: PluginTheme; children: string }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{children}</Text>;
}

/* ---------- shared page / Space / archive / filter / guide components ---------- */

function pagePillLabel(state: PagePillState, status: string, queuedPosition?: number): string {
  switch (state) {
    case "running": return t("taskPages.statusRunning");
    case "queued": return queuedPosition === undefined ? t("taskPages.statusQueued") : t("taskPages.queuedPosition", { position: queuedPosition });
    case "waiting": return t("taskPages.statusWaiting");
    case "check": return t("taskPages.statusCheck");
    case "failed": return t("taskPages.statusFailed");
    case "rejected": return t("taskPages.statusRejected");
    case "idle": return t("taskPages.statusIdle");
    case "done": return t("taskPages.statusDone");
    case "archived": return t("taskPages.statusArchived");
    default: return status;
  }
}

/** A page's stage and state on a card or in a page list: 「实现 · 运行中」 / 「设计 · 排队中 #2」. */
export function PagePill({ theme, stage, status, queuedPosition }: { theme: PluginTheme; stage: string; status: string; queuedPosition?: number }) {
  const state = pagePillState(status), tone = PAGE_PILL_TONES[state], tinted = tone !== "neutral";
  const label = pagePillLabel(state, status, queuedPosition);
  const text = stage ? `${stage}${t("ui.metaSeparator")}${label}` : label;
  return <View testID="page-pill" accessible accessibilityLabel={text}
    style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 1, alignSelf: "flex-start", flexShrink: 0, maxWidth: "100%", minHeight: 24, paddingHorizontal: 8, borderRadius: radius.full,
      borderWidth: hairline, borderColor: tinted ? toneColor(theme, tone, "line") : theme.colors.border, backgroundColor: tinted ? toneColor(theme, tone, "soft") : theme.colors.surface2 }}>
    {state === "running" ? <StatusDot theme={theme} tone="info" size={6} /> : null}
    <Text style={{ ...NO_WRAP_LABEL, color: tinted ? toneColor(theme, tone, "text") : theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16, fontWeight: tinted ? "600" : "400" }}>{text}</Text>
  </View>;
}


export type ArchiveTab = "done" | "trash" | "log";

/** 已完成 / 回收站 / Space 归档记录 tabs of the archive view. */
export function ArchiveTabs({ theme, value, onChange, counts }: { theme: PluginTheme; value: ArchiveTab; onChange: (value: ArchiveTab) => void; counts?: Partial<Record<ArchiveTab, number>> }) {
  const options: Array<{ value: ArchiveTab; label: string; count?: number }> = [
    { value: "done", label: t("archive.tabDone"), count: counts?.done },
    { value: "trash", label: t("archive.tabTrash"), count: counts?.trash },
    ...(counts?.log ? [{ value: "log" as const, label: t("archive.tabLog"), count: counts.log }] : []),
  ];
  return <View testID="archive-tabs">
    <Tabs theme={theme} value={value} onChange={onChange} options={options} />
  </View>;
}

interface ActiveFilter { key: string; label: string; clear: Partial<NotesFilters> }

export function activeFilterList(filters: Pick<NotesFilters, "poolId" | "workType" | "priority">, pools: readonly { id: string; name: string }[]): ActiveFilter[] {
  const list: ActiveFilter[] = [];
  if (filters.poolId !== null && filters.poolId !== NO_REPO_ID) {
    const matched = pools.find(pool => pool.id === filters.poolId);
    const poolName = matched?.name ?? (filters.poolId === INBOX_PROJECT_ID ? t("board.inbox") : null);
    if (poolName) {
      list.push({ key: "pool", label: t("filters.chipLabel", { name: t("filters.groupPool"), value: poolName }), clear: { poolId: null } });
    }
  }
  if (filters.workType !== "all") list.push({ key: "workType", label: t("filters.chipLabel", { name: t("filters.groupWorkType"), value: WORK_TYPE_LABELS[filters.workType] }), clear: { workType: "all" } });
  if (filters.priority === "high") list.push({ key: "priority", label: t("filters.chipLabel", { name: t("filters.groupPriority"), value: t("ui.priority") }), clear: { priority: "all" } });
  return list;
}

/** Zero-noise top blocker strip: strictly single horizontal row, renders ONLY when real blockers exist, with 1-tap dismiss. */
export function NeedsYouStrip({ theme, items, compact = false, onJump, onDismiss, onClearAll }: {
  theme: PluginTheme;
  items: readonly NeedsYouItem[];
  compact?: boolean;
  onJump: (entry: NeedsYouItem) => void;
  onDismiss?: (entry: NeedsYouItem) => void;
  onClearAll?: () => void;
}) {
  if (!items.length) return null;
  const { colors } = theme;
  const dismissibleCount = items.filter(entry => Boolean(entry.designKey && entry.designSlug)).length;
  const kindMeta = (kind: NeedsYouItem["kind"]): { icon: string; tone: Tone } => {
    switch (kind) {
      case "error": return { icon: "CircleAlert", tone: "danger" };
      case "permission": return { icon: "ShieldAlert", tone: "warning" };
      case "decision": return { icon: "HelpCircle", tone: "warning" };
      case "design_review": return { icon: "Palette", tone: "warning" };
      case "dev_sync": return { icon: "RefreshCw", tone: "info" };
    }
  };
  const renderChip = (entry: NeedsYouItem) => {
    const meta = kindMeta(entry.kind);
    const canDismiss = Boolean(onDismiss && entry.designKey && entry.designSlug);
    const isDesignBlocker = entry.kind === "decision" || entry.kind === "design_review" || entry.kind === "dev_sync";
    const displayTitle = isDesignBlocker
      ? sanitizeDesignLabel({ title: entry.title, slug: entry.designSlug, key: entry.designKey }, t("boot.designLabel"))
      : sanitizeDisplayTitle(entry.title) ?? sanitizeDisplayTitle(entry.subtitle) ?? t("boot.unnamedAgent");
    const pillHeight = compact ? control.compactSm : control.sm;
    const titleCap = compact ? 180 : 280;
    return <View key={entry.id} style={{
      flexDirection: "row", alignItems: "center",
      minHeight: pillHeight, borderRadius: radius.full,
      borderWidth: hairline, borderColor: toneColor(theme, meta.tone, "line"),
      backgroundColor: colors.surface0, maxWidth: compact ? 280 : 380, flexShrink: 0, overflow: "hidden",
    }}>
      <Pressable testID={`needs-you-item-${entry.id}`} accessibilityRole="button"
        accessibilityLabel={`${displayTitle} - ${t("cockpit.needsYouJump")}`}
        hitSlop={compact ? { top: 6, bottom: 6, left: 2, right: 2 } : undefined}
        onPress={() => onJump(entry)}
        style={state => ({
          flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0,
          minHeight: pillHeight, paddingVertical: 4, paddingLeft: compact ? 10 : 9, paddingRight: canDismiss ? 6 : (compact ? 10 : 9),
          backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : "transparent",
        })}>
        <Icon name={meta.icon} size={iconSize.sm} color={toneColor(theme, meta.tone, "mark")} />
        <Text numberOfLines={Platform?.OS === "web" ? undefined : 1} style={{ ...clampedPillLabel(titleCap), color: colors.foreground, fontSize: fontSize.meta, lineHeight: 16, fontWeight: "500" }}>{displayTitle}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, meta.tone, "text"), fontSize: fontSize.meta, lineHeight: 16, fontWeight: "600" }}>{t("cockpit.needsYouJump")}</Text>
          <Icon name="ArrowUpRight" size={iconSize.sm} color={toneColor(theme, meta.tone, "mark")} />
        </View>
      </Pressable>
      {canDismiss ? <Pressable testID={`needs-you-dismiss-${entry.id}`} accessibilityRole="button"
        accessibilityLabel={`${t("cockpit.needsYouDismiss")}: ${displayTitle}`}
        hitSlop={{ top: 8, bottom: 8, left: 4, right: 6 }}
        onPress={() => onDismiss?.(entry)}
        style={state => ({
          flexShrink: 0, minHeight: pillHeight, paddingHorizontal: 7, alignItems: "center", justifyContent: "center",
          borderLeftWidth: hairline, borderLeftColor: toneColor(theme, meta.tone, "line"),
          backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : "transparent",
        })}>
        <Icon name="X" size={iconSize.sm} color={colors.foregroundMuted} />
      </Pressable> : null}
    </View>;
  };
  const header = <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
    <Icon name="AlertTriangle" size={iconSize.sm} color={toneColor(theme, "warning", "mark")} />
    <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
      {t("cockpit.needsYouTitle", { count: items.length })}
    </Text>
    {onClearAll && dismissibleCount >= 2 ? <Pressable testID="needs-you-clear-all" accessibilityRole="button"
      accessibilityLabel={t("cockpit.needsYouClearAll")}
      hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
      onPress={onClearAll}
      style={state => ({
        flexShrink: 0, minHeight: compact ? control.sm : 22, paddingHorizontal: 8, borderRadius: radius.full, justifyContent: "center",
        borderWidth: hairline, borderColor: toneColor(theme, "warning", "line"),
        backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface0,
      })}>
      <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
        {t("cockpit.needsYouClearAll")}
      </Text>
    </Pressable> : null}
  </View>;

  return <View testID="needs-you-strip" style={{ flexGrow: 0, flexShrink: 0, borderBottomWidth: hairline, borderBottomColor: toneColor(theme, "warning", "line"), backgroundColor: toneColor(theme, "warning", "soft") }}>
    {compact ? (
      <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" nestedScrollEnabled
        style={{ flexGrow: 0, flexShrink: 0 }}
        contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.md, paddingVertical: space.xs }}>
        {header}
        {items.map(renderChip)}
      </ScrollView>
    ) : (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: 6 }}>
        {header}
        {items.map(renderChip)}
      </View>
    )}
  </View>;
}
