import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type DimensionValue, type StyleProp, type ViewStyle } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem, type BoardProject, type NoteFields, type NoteKind, type TaskStatus } from "../shared/board";
import type { NeedsYouItem, SpaceInboxEntry, SpaceInboxSnapshot } from "../shared/space-checklist";
import { workTypeOf } from "../shared/organize";
import { basename, filePathFromLink } from "../shared/files";
import { Button, Chip, IconButton, ProjectMark, Spacer, StatusDot, Tabs, control, fontSize, hairline, hue, isDarkTheme, radius, relativeTime, space, toneColor, useOwnedText, withAlpha, type Hue, type Tone } from "./kit";
import { LaunchChip, type LaunchLinks } from "./launch-ui";
import { DesignLine } from "./design";
import type { DesignStatus } from "../shared/launch";
import { PAGE_PILL_TONES, hasActiveFilters, pagePillState, useNotesFilters, type NotesFilters, type PagePillState } from "./store";
export const KIND_LABELS: Record<NoteKind, string> = { get task() { return t("ui.task"); }, get prompt() { return t("ui.prompt"); }, get idea() { return t("ui.idea"); } };
export const KIND_ICONS: Record<NoteKind, string> = { task: "CheckSquare", prompt: "Terminal", idea: "Lightbulb" };
/** Fixed category colors: the same in tabs, the editor, list marks and empty states. */
export const KIND_TONES: Record<NoteKind, Hue> = { task: "blue", prompt: "violet", idea: "amber" };
export const STATUSES: TaskStatus[] = ["todo", "doing", "done"];
export const STATUS_LABELS: Record<TaskStatus, string> = { get todo() { return t("ui.todo"); }, get doing() { return t("ui.doing"); }, get done() { return t("ui.done"); } };
/** Grey → blue → green, like running and done everywhere else in Paseo's plugins. */
export const STATUS_TONES: Record<TaskStatus, Tone> = { todo: "neutral", doing: "info", done: "success" };
/** 重点 is red and 置顶 amber: attention colors, which the kit keeps out of project marks. */
export const MARK_HUES = { high: "red", pinned: "amber" } as const satisfies Record<string, Hue>;
export const ALL_PROJECT_ID = "__all_projects__";

export function statusColor(theme: PluginTheme, status: TaskStatus) { return toneColor(theme, STATUS_TONES[status], "mark"); }
/** Colored text for a status label; 待办 keeps the regular text color. */
export function statusText(theme: PluginTheme, status: TaskStatus) { return status === "todo" ? theme.colors.foreground : toneColor(theme, STATUS_TONES[status]); }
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

type Interaction = { pressed: boolean; hovered?: boolean };
/** Compiled, not inline: react-native-web only polyfills box-none / none for StyleSheet styles. */
export const touch = StyleSheet.create({ through: { pointerEvents: "box-none" }, ignore: { pointerEvents: "none" } });
const hover = (state: unknown) => state as Interaction;

/** Row and card callbacks receive the item; the object must be referentially stable so memoized rows skip re-rendering. */
export interface NoteActions {
  open(item: BoardItem): void; start(item: BoardItem): void; edit(item: BoardItem): void; copy(item: BoardItem): void;
  remove(item: BoardItem): void; restore(item: BoardItem): void; status(item: BoardItem, status: TaskStatus): void;
  update(item: BoardItem, fields: Partial<NoteFields>): void;
  undoAutoTransition?(item: BoardItem): void;
}

export const WORK_TYPES = ["requirement", "bug", "chore"] as const;
export const WORK_TYPE_TONES: Record<(typeof WORK_TYPES)[number], Tone> = { requirement: "info", bug: "warning", chore: "neutral" };
export const WORK_TYPE_LABELS = { get requirement() { return t("workType.requirement"); }, get bug() { return t("workType.bug"); }, get chore() { return t("workType.chore"); } };
/** 需求 / 缺陷 / 杂项: what the work is, not where it lives. */
export function WorkTypeBadge({ theme, type }: { theme: PluginTheme; type: (typeof WORK_TYPES)[number] }) {
  const tone = WORK_TYPE_TONES[type];
  return <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 5, borderWidth: hairline, borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") }}>
    <Text style={{ color: toneColor(theme, tone, "mark"), fontSize: fontSize.meta, fontWeight: "600" }}>{WORK_TYPE_LABELS[type]}</Text>
  </View>;
}

/** A secondary-button look with a trailing chevron: opens a picker (project scope, select fields). `leading` replaces `icon` (project marks). */
export function PickerButton({ theme, icon, leading, label, onPress, disabled = false, accessibilityLabel, trailingIcon = "ChevronDown", block = false, maxWidth, placeholder = false, expanded }: {
  theme: PluginTheme; icon?: string; leading?: ReactNode; label: string; onPress: () => void; disabled?: boolean; accessibilityLabel?: string; trailingIcon?: string; block?: boolean; maxWidth?: DimensionValue; placeholder?: boolean; expanded?: boolean;
}) {
  const { colors } = theme;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} aria-disabled={disabled} aria-expanded={expanded} disabled={disabled} onPress={onPress} hitSlop={{ top: 8, bottom: 8 }}
    style={state => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: block ? 36 : control.md, paddingHorizontal: space.md - 2, borderRadius: radius.md, backgroundColor: colors.surface2, flexShrink: 1, minWidth: 0, ...(maxWidth !== undefined ? { maxWidth } : {}), ...(block ? { alignSelf: "stretch", borderWidth: 1, borderColor: colors.border } : {}), opacity: disabled ? 0.6 : hover(state).pressed ? 0.8 : 1 })}>
    {leading ?? (icon ? <Icon name={icon} size={16} color={colors.foregroundMuted} /> : null)}
    <Text numberOfLines={1} style={{ flexShrink: 1, ...(block ? { flex: 1 } : {}), color: placeholder ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.body }}>{label}</Text>
    <Icon name={trailingIcon} size={14} color={colors.foregroundMuted} />
  </Pressable>;
}

/** The compact form of the primary "新建" button: same accent fill, icon only. */
export function PrimaryIconButton({ theme, icon, label, onPress, disabled = false }: { theme: PluginTheme; icon: string; label: string; onPress: () => void; disabled?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} aria-disabled={disabled} disabled={disabled} onPress={onPress} hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
    style={state => ({ width: control.md, height: control.md, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: theme.colors.accent, opacity: disabled ? 0.45 : hover(state).pressed ? 0.8 : 1 })}>
    <Icon name={icon} size={16} color={theme.colors.accentForeground} />
  </Pressable>;
}

/**
 * 待办 a grey ring, 进行中 a blue ring filled halfway, 已完成 a filled green disc with a check. Drawn rather than
 * Lucide outlines so the states differ in shape as well as color, and look the same on cards, headers and controls.
 */
export function StatusGlyph({ theme, status, size = 16 }: { theme: PluginTheme; status: TaskStatus; size?: number }) {
  const color = statusColor(theme, status), ring = size - 2, stroke = size >= 14 ? 1.5 : 1.25, fill = ring - 2 * stroke - 3;
  const disc: ViewStyle = { width: ring, height: ring, borderRadius: ring / 2, alignItems: "center", justifyContent: "center" };
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
    {status === "done" ? <View style={[disc, { backgroundColor: color }]}><Icon name="Check" size={Math.round(ring * 0.72)} color={theme.colors.surface0} /></View>
      : <View style={[disc, { borderWidth: stroke, borderColor: color }]}>
        {status === "doing" ? <View style={{ width: fill / 2, height: fill, marginLeft: fill / 2, borderTopRightRadius: fill / 2, borderBottomRightRadius: fill / 2, backgroundColor: color }} /> : null}
      </View>}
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
  if (project.id === ALL_PROJECT_ID) return <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}><Icon name="Layers" size={Math.min(16, size)} color={theme.colors.foregroundMuted} /></View>;
  const inbox = project.id === INBOX_PROJECT_ID;
  if (!inbox && !project.retired) return <ProjectMark theme={theme} name={project.name} size={size} />;
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size, borderRadius: Math.round(size * 0.3), alignItems: "center", justifyContent: "center", backgroundColor: hue(theme, inbox ? "cyan" : "gray") }}>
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
  const dot = <Text style={text}>{t("ui.metaSeparator")}</Text>;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 1, minWidth: 0 }}>
    {item.pinned && !trashed ? <Icon name="Pin" size={12} color={hue(theme, MARK_HUES.pinned)} /> : null}
    {high ? <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
      <Icon name="Flag" size={12} color={hue(theme, MARK_HUES.high)} />
      <Text style={[text, { color: hue(theme, MARK_HUES.high, "text"), fontWeight: "500" }]}>{t("ui.priority")}</Text>
    </View> : null}
    {high ? dot : null}
    {project ? <>
      <ScopeMark theme={theme} project={project} size={14} />
      <Text numberOfLines={1} style={[text, { flexShrink: 1 }]}>{project.name}</Text>
      {dot}
    </> : null}
    <Text numberOfLines={1} style={[text, { flexShrink: 0 }]}>{trashed ? t("ui.deletedAt", { time: relativeTime(item.deletedAt) })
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
      style={state => ({ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: selected ? selectedColor ?? theme.colors.surface2 : hover(state).hovered || hover(state).pressed ? hovered : base })} />
    <View style={[touch.through, { flexDirection: "row", alignItems: "flex-start", gap: 10 }]}>{children}</View>
  </View>;
}

function NoteText({ theme, item, project, previewLines }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; previewLines: number }) {
  const { colors } = theme, done = item.kind === "task" && item.status === "done" && item.deletedAt === null;
  const autoSummary = item.kind === "task" && item.deletedAt === null && item.autoSummary?.trim() ? item.autoSummary.trim() : "";
  const preview = done || autoSummary ? "" : excerpt(item.body);
  // Grows without a zero basis: inside the column that also holds the launch line, `flex: 1` collapses on native (Yoga).
  return <View aria-hidden style={[touch.ignore, { flexGrow: 1, flexShrink: 1, minWidth: 0, gap: 3 }]}>
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs + 2 }}>
      {item.kind === "task" ? <WorkTypeBadge theme={theme} type={workTypeOf(item)} /> : null}
      <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: done ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.body, lineHeight: 20, fontWeight: "500" }}>{item.title}</Text>
    </View>
    {autoSummary ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="Sparkles" size={11} color={toneColor(theme, "accent", "mark")} />
      <Text testID={`note-auto-summary-${item.id}`} numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{autoSummary}</Text>
    </View> : null}
    {preview && previewLines > 0 ? <Text numberOfLines={previewLines} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{preview}</Text> : null}
    <View style={{ paddingTop: 1 }}><NoteMeta theme={theme} item={item} project={project} /></View>
  </View>;
}

/** Auto-flow badge with 1-click undo when the background reconciler automatically transitioned a task's status. */
function AutoFlowUndoPill({ theme, item, busy, compact = false, onUndo }: {
  theme: PluginTheme; item: BoardItem; busy: boolean; compact?: boolean; onUndo?: (item: BoardItem) => void;
}) {
  const { colors } = theme;
  return <View testID={`note-auto-flow-${item.id}`}
    style={{ flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", minHeight: compact ? 26 : 22, paddingLeft: 7, paddingRight: onUndo ? 2 : 7,
      borderRadius: radius.full, borderWidth: hairline, borderColor: toneColor(theme, "accent", "line"), backgroundColor: toneColor(theme, "accent", "soft") }}>
    <Icon name="Sparkles" size={11} color={toneColor(theme, "accent", "mark")} />
    <Text numberOfLines={1} style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.autoFlowBadge")}</Text>
    {onUndo ? <Pressable testID={`note-undo-auto-${item.id}`} accessibilityRole="button"
      accessibilityLabel={`${t("cockpit.undoAutoFlow")}: ${item.title}`} disabled={busy}
      onPress={event => { event?.stopPropagation?.(); onUndo(item); }}
      hitSlop={compact ? { top: 10, bottom: 10, left: 6, right: 8 } : { top: 6, bottom: 6, left: 4, right: 6 }}
      style={state => ({ flexDirection: "row", alignItems: "center", gap: 3, minHeight: compact ? 22 : 18, paddingHorizontal: compact ? 8 : 6, borderRadius: radius.full,
        backgroundColor: hover(state).pressed ? colors.surface2 : colors.surface0, borderWidth: hairline, borderColor: toneColor(theme, "accent", "line"), opacity: busy ? 0.5 : 1 })}>
      <Icon name="RotateCcw" size={11} color={toneColor(theme, "accent", "text")} />
      <Text numberOfLines={1} style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.undoAutoFlow")}</Text>
    </Pressable> : null}
  </View>;
}

/** Multi-select box: replaces the status glyph while a selection is running. */
function SelectBox({ theme, item, selected, onPress }: { theme: PluginTheme; item: BoardItem; selected: boolean; onPress(): void }) {
  const color = selected ? toneColor(theme, "info", "mark") : theme.colors.border;
  return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: selected }} accessibilityLabel={t("ui.selectTitle", { title: item.title })} onPress={onPress}
    style={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}>
    <View style={{ width: 18, height: 18, borderRadius: 5, borderWidth: 1.5, borderColor: color, backgroundColor: selected ? color : "transparent", alignItems: "center", justifyContent: "center" }}>
      {selected ? <Icon name="Check" size={12} color={theme.colors.surface0} /> : null}
    </View>
  </Pressable>;
}

/**
 * Board card: read-only status glyph (status changes happen deliberately in detail/bulk with completion confirmation),
 * title, a short excerpt and the colored meta, then what the agents it started are doing (pressing that opens the
 * agent). Tap elsewhere opens the detail.
 */
export const NoteCard = memo(function NoteCard({ theme, item, project, busy, actions, launches, design, onOpenDesign, onUndoAutoTransition, onMore, selectable = false, selected = false, onSelect, pagePill, compact = false, hasLaunch = false }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; busy: boolean; actions: NoteActions; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (itemId: string) => void; onUndoAutoTransition?: (item: BoardItem) => void; onMore?: () => void; selectable?: boolean; selected?: boolean; onSelect?: () => void; pagePill?: { stage: string; status: string; queuedPosition?: number } | null; compact?: boolean; hasLaunch?: boolean }) {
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
  const webShadow: ViewStyle = Platform.OS === "web"
    ? ({
        boxShadow: dark
          ? (hovered ? "0 6px 18px rgba(0, 0, 0, 0.34), 0 1px 3px rgba(0, 0, 0, 0.24)" : "0 1px 2px rgba(0, 0, 0, 0.22)")
          : (hovered ? "0 6px 16px rgba(15, 23, 42, 0.08), 0 1px 3px rgba(15, 23, 42, 0.05)" : "0 1px 2px rgba(15, 23, 42, 0.05), 0 1px 1px rgba(15, 23, 42, 0.03)"),
      } as ViewStyle)
    : {};
  const quick = !trashed && !selectable && (hovered || onMore) ? <View style={{ position: "absolute", top: 6, right: 6, flexDirection: "row", alignItems: "center", gap: 2, borderRadius: radius.sm, backgroundColor: cardSurface, borderWidth: hovered ? hairline : 0, borderColor: colors.border }}>
    {hovered ? <IconButton theme={theme} icon="Flag" size="sm" label={item.priority === "high" ? t("ui.clearPriority", { title: item.title }) : t("ui.markPriority", { title: item.title })}
      active={item.priority === "high"} onPress={() => toggle({ priority: item.priority === "high" ? "normal" : "high" })} /> : null}
    {hovered ? <IconButton theme={theme} icon="Pin" size="sm" label={item.pinned ? t("ui.unpin", { title: item.title }) : t("ui.pinTitle", { title: item.title })}
      active={item.pinned} onPress={() => toggle({ pinned: !item.pinned })} /> : null}
    {onMore ? <IconButton theme={theme} icon="Ellipsis" size="sm" label={t("ui.moreTitle", { title: item.title })} onPress={onMore} /> : null}
  </View> : null;
  return <View {...(Platform.OS === "web" ? { onPointerEnter: () => setHovered(true), onPointerLeave: () => setHovered(false) } : {})}>
    <PressableFrame theme={theme} label={item.title} onPress={() => selectable ? onSelect?.() : actions.open(item)} selected={selected} selectedColor={toneColor(theme, KIND_TONES[item.kind], "soft")} base={cardSurface} hovered={cardHoverSurface} style={[{ borderWidth: hairline, borderColor: cardBorder }, webShadow]}>
      <View style={[touch.through, { paddingTop: space.md - 2, paddingLeft: space.md - 2 }]}>{selectable ? <SelectBox theme={theme} item={item} selected={selected} onPress={() => onSelect?.()} /> : <CardStatusIndicator theme={theme} status={item.status} testID={`note-status-${item.id}`} />}</View>
      <View style={[touch.through, { flex: 1, minWidth: 0, gap: space.xs + 2, paddingVertical: space.md - 2, paddingRight: onMore ? 40 : space.md }]}>
        <NoteText theme={theme} item={item} project={project} previewLines={compact ? 0 : 2} />
        {!trashed ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {pagePill ? <PagePill theme={theme} stage={pagePill.stage} status={pagePill.status} queuedPosition={pagePill.queuedPosition} />
            : launches ? <LaunchChip theme={theme} links={launches} itemId={item.id} /> : null}
          <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(item.id) : undefined} />
          {showAutoUndo ? <AutoFlowUndoPill theme={theme} item={item} busy={busy} compact={compact} onUndo={undoAuto} /> : null}
          {compact && !selectable && item.kind === "task" && item.status !== "done" && !hasLaunch
            ? <Button theme={theme} label={t("detail.start")} icon="Play" size="sm" variant="secondary" busy={busy} onPress={() => actions.start(item)} /> : null}
        </View> : null}
      </View>
      {quick}
    </PressableFrame>
  </View>;
});

/**
 * List row (kit Row metrics): tasks lead with their status glyph, prompts and ideas with their colored kind icon (and
 * a copy button), the trash with the kind icon and a green 恢复. The selected row is tinted with the kind's color.
 */
export const NoteRow = memo(function NoteRow({ theme, item, project, selected = false, busy, actions, launches, design, onOpenDesign, onUndoAutoTransition, onMore, selectable = false, onSelect, compact = false }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; selected?: boolean; busy: boolean; actions: NoteActions; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (itemId: string) => void; onUndoAutoTransition?: (item: BoardItem) => void; onMore?: () => void; selectable?: boolean; onSelect?: () => void; compact?: boolean }) {
  const { colors } = theme, trashed = item.deletedAt !== null, task = item.kind === "task" && !trashed;
  const undoAuto = onUndoAutoTransition ?? actions.undoAutoTransition;
  const showAutoUndo = !trashed && item.kind === "task" && Boolean(item.lastAutoTransition) && item.lastActor === "reconciler";
  const leading = selectable ? <SelectBox theme={theme} item={item} selected={selected} onPress={() => onSelect?.()} /> : task ? <CardStatusIndicator theme={theme} status={item.status} testID={`note-status-${item.id}`} /> : <KindIcon theme={theme} kind={item.kind} />;
  const trailing = trashed ? <View style={{ marginVertical: -space.xs }}><Button theme={theme} label={t("ui.restore")} icon="RotateCcw" size="sm" tone="success" disabled={busy} accessibilityLabel={t("ui.restoreTitle", { title: item.title })} onPress={() => actions.restore(item)} /></View>
    : <View style={{ flexDirection: "row", alignItems: "center", marginVertical: -space.xs, marginRight: -space.xs }}>
      {task ? null : <IconButton theme={theme} icon="Copy" size="sm" label={t("ui.copyTitle", { title: item.title })} onPress={() => actions.copy(item)} />}
      {onMore ? <IconButton theme={theme} icon="Ellipsis" size="sm" label={t("ui.moreTitle", { title: item.title })} onPress={onMore} /> : null}
    </View>;
  return <PressableFrame theme={theme} label={item.title} onPress={() => selectable ? onSelect?.() : actions.open(item)} selected={selected} selectedColor={toneColor(theme, KIND_TONES[item.kind], "soft")} base={colors.surface1} hovered={colors.surface2} style={{ paddingVertical: 10, paddingHorizontal: space.md, borderWidth: hairline, borderColor: selected ? toneColor(theme, KIND_TONES[item.kind], "line") : colors.border }}>
    <View style={[touch.through, { minHeight: 20, justifyContent: "center" }]}>{leading}</View>
    <View style={[touch.through, { flex: 1, minWidth: 0, gap: space.xs + 2 }]}>
      <NoteText theme={theme} item={item} project={project} previewLines={task ? 1 : 2} />
      {!trashed ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        {launches ? <LaunchChip theme={theme} links={launches} itemId={item.id} /> : null}
        {design ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(item.id) : undefined} /> : null}
        {showAutoUndo ? <AutoFlowUndoPill theme={theme} item={item} busy={busy} compact={compact} onUndo={undoAuto} /> : null}
      </View> : null}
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
    <Text numberOfLines={1} style={{ flexShrink: 1, color: color ?? colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: color ? "600" : "500" }}>{title}</Text>
    {count !== undefined ? <Text style={{ color: color ?? colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"], opacity: 0.8 }}>{count}</Text> : null}
  </View>;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32, paddingHorizontal: space.md, paddingTop: space.sm }}>
    {onToggle ? <Pressable accessibilityRole="button" accessibilityLabel={open ? t("ui.collapseTitle", { title }) : t("ui.expandTitle", { title })} aria-expanded={open} onPress={onToggle} style={{ flex: 1 }}>{label}</Pressable> : label}
  </View>;
}

/** The kit `Segmented` for a task's status, with the drawn glyphs; the selected status gets its color as ground and border. */
export function StatusSegmented({ theme, value, onChange }: { theme: PluginTheme; value: TaskStatus; onChange: (status: TaskStatus) => void }) {
  const { colors } = theme;
  return <View accessibilityRole="tablist" accessibilityLabel={t("ui.status")} style={{ flexDirection: "row", alignSelf: "flex-start", padding: space.xxs, gap: space.xxs, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
    {STATUSES.map(status => {
      const selected = status === value, tinted = selected && status !== "todo";
      // aria-selected too: react-native-web 0.21 drops accessibilityState from the DOM.
      return <Pressable key={status} accessibilityRole="tab" accessibilityLabel={STATUS_LABELS[status]} aria-selected={selected} onPress={() => onChange(status)} hitSlop={{ top: 6, bottom: 6 }}
        style={state => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: control.md - 2 * space.xxs, paddingHorizontal: 10, borderRadius: radius.sm, borderWidth: selected ? hairline : 0,
          borderColor: tinted ? toneColor(theme, STATUS_TONES[status], "line") : colors.border, backgroundColor: tinted ? toneColor(theme, STATUS_TONES[status], "soft") : selected ? colors.surface0 : hover(state).hovered ? colors.surface1 : "transparent",
          opacity: hover(state).pressed ? 0.7 : 1, transform: hover(state).pressed ? [{ scale: 0.94 }] : undefined })}>
        <StatusGlyph theme={theme} status={status} size={14} />
        {/* The label stays text-colored: blue/green on their own tint would miss 4.5:1; ground and glyph carry the color. */}
        <Text numberOfLines={1} style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "500" : "400" }}>{STATUS_LABELS[status]}</Text>
      </Pressable>;
    })}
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
        style={{ color: colors.foreground, backgroundColor: colors.surface2, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, minHeight: minHeight ?? (multiline ? 120 : 36), ...(maxHeight ? { maxHeight } : {}), ...(grow ? { flexGrow: 1 } : {}), paddingHorizontal: space.md, paddingVertical: space.sm, fontSize: compact || Platform?.OS !== "web" ? 16 : fontSize.body, lineHeight: 20, opacity: editable ? 1 : 0.6 }} />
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
    style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 1, alignSelf: "flex-start", minHeight: 20, paddingHorizontal: space.xs + 3, borderRadius: radius.full,
      borderWidth: hairline, borderColor: tinted ? toneColor(theme, tone, "line") : theme.colors.border, backgroundColor: tinted ? toneColor(theme, tone, "soft") : theme.colors.surface2 }}>
    {state === "running" ? <StatusDot theme={theme} tone="info" size={6} /> : null}
    <Text numberOfLines={1} style={{ color: tinted ? toneColor(theme, tone, "text") : theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16, fontWeight: tinted ? "600" : "400" }}>{text}</Text>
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

export function activeFilterList(filters: NotesFilters, pools: readonly { id: string; name: string }[]): ActiveFilter[] {
  const list: ActiveFilter[] = [];
  if (filters.poolId !== null) {
    const name = pools.find(pool => pool.id === filters.poolId)?.name ?? filters.poolId;
    list.push({ key: "pool", label: t("filters.chipLabel", { name: t("filters.groupPool"), value: name }), clear: { poolId: null } });
  }
  if (filters.workType !== "all") list.push({ key: "workType", label: t("filters.chipLabel", { name: t("filters.groupWorkType"), value: WORK_TYPE_LABELS[filters.workType] }), clear: { workType: "all" } });
  if (filters.priority === "high") list.push({ key: "priority", label: t("filters.chipLabel", { name: t("filters.groupPriority"), value: t("ui.priority") }), clear: { priority: "all" } });
  return list;
}

/** Filter options shared by the board, list and search results; all state lives in the notes store. */
export function FilterPanel({ theme, pools = [], onManagePools, poolOnly = false }: { theme: PluginTheme; pools?: readonly { id: string; name: string }[]; onManagePools?: () => void; poolOnly?: boolean }) {
  const { filters, setFilters } = useNotesFilters();
  const { colors } = theme;
  const group = (title: string, children: ReactNode, accessory?: ReactNode) => <View style={{ gap: space.xs }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
      <FieldLabel theme={theme}>{title}</FieldLabel>
      {accessory ? <Spacer /> : null}
      {accessory}
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>{children}</View>
  </View>;
  return <View testID="filter-panel" style={{ gap: space.md }}>
    {group(t("filters.groupPool"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.poolId === null} onPress={() => setFilters({ poolId: null })} testID="filter-pool-all" />
      {pools.map(pool => <Chip key={pool.id} theme={theme} label={pool.name} selected={filters.poolId === pool.id} onPress={() => setFilters({ poolId: pool.id })} testID={`filter-pool-${pool.id}`} />)}</>,
      onManagePools ? <Button theme={theme} label={t("filters.managePools")} size="sm" variant="ghost" onPress={onManagePools} /> : undefined)}
    {poolOnly ? null : group(t("filters.groupWorkType"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.workType === "all"} onPress={() => setFilters({ workType: "all" })} testID="filter-worktype-all" />
      {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} tone={WORK_TYPE_TONES[type]} selected={filters.workType === type} onPress={() => setFilters({ workType: type })} testID={`filter-worktype-${type}`} />)}</>)}
    {poolOnly ? null : group(t("filters.groupPriority"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.priority === "all"} onPress={() => setFilters({ priority: "all" })} testID="filter-priority-all" />
      <Chip theme={theme} label={t("ui.priority")} tone="danger" selected={filters.priority === "high"} onPress={() => setFilters({ priority: "high" })} testID="filter-priority-high" /></>)}
    {(poolOnly ? filters.poolId !== null : hasActiveFilters(filters)) ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("filters.activeCount", { count: poolOnly ? 1 : activeFilterList(filters, pools).length })}</Text> : null}
  </View>;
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
    return <View key={entry.id} style={{
      flexDirection: "row", alignItems: "center",
      minHeight: compact ? 32 : 26, borderRadius: radius.full,
      borderWidth: hairline, borderColor: toneColor(theme, meta.tone, "line"),
      backgroundColor: colors.surface0, maxWidth: compact ? 300 : 320, flexShrink: 0, overflow: "hidden",
    }}>
      <Pressable testID={`needs-you-item-${entry.id}`} accessibilityRole="button"
        accessibilityLabel={`${entry.title} - ${t("cockpit.needsYouJump")}`}
        hitSlop={compact ? { top: 6, bottom: 6, left: 2, right: 2 } : undefined}
        onPress={() => onJump(entry)}
        style={state => ({
          flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0,
          minHeight: compact ? 32 : 26, paddingLeft: compact ? 10 : 9, paddingRight: canDismiss ? 6 : (compact ? 10 : 9),
          backgroundColor: hover(state).pressed ? colors.surface2 : "transparent",
        })}>
        <Icon name={meta.icon} size={13} color={toneColor(theme, meta.tone, "mark")} />
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>{entry.title}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
          <Text style={{ color: toneColor(theme, meta.tone, "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.needsYouJump")}</Text>
          <Icon name="ArrowUpRight" size={12} color={toneColor(theme, meta.tone, "mark")} />
        </View>
      </Pressable>
      {canDismiss ? <Pressable testID={`needs-you-dismiss-${entry.id}`} accessibilityRole="button"
        accessibilityLabel={`${t("cockpit.needsYouDismiss")}: ${entry.title}`}
        hitSlop={{ top: 8, bottom: 8, left: 4, right: 6 }}
        onPress={() => onDismiss?.(entry)}
        style={state => ({
          minHeight: compact ? 32 : 26, paddingHorizontal: 7, alignItems: "center", justifyContent: "center",
          borderLeftWidth: hairline, borderLeftColor: toneColor(theme, meta.tone, "line"),
          backgroundColor: hover(state).pressed ? colors.surface2 : "transparent",
        })}>
        <Icon name="X" size={12} color={colors.foregroundMuted} />
      </Pressable> : null}
    </View>;
  };
  const header = <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
    <Icon name="AlertTriangle" size={13} color={toneColor(theme, "warning", "mark")} />
    <Text numberOfLines={1} style={{ color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
      {t("cockpit.needsYouTitle", { count: items.length })}
    </Text>
    {onClearAll && dismissibleCount >= 2 ? <Pressable testID="needs-you-clear-all" accessibilityRole="button"
      accessibilityLabel={t("cockpit.needsYouClearAll")}
      hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
      onPress={onClearAll}
      style={state => ({
        minHeight: compact ? 28 : 22, paddingHorizontal: 8, borderRadius: radius.full, justifyContent: "center",
        borderWidth: hairline, borderColor: toneColor(theme, "warning", "line"),
        backgroundColor: hover(state).pressed ? colors.surface2 : colors.surface0,
      })}>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
        {t("cockpit.needsYouClearAll")}
      </Text>
    </Pressable> : null}
  </View>;

  return <View testID="needs-you-strip" style={{ flexGrow: 0, flexShrink: 0, borderBottomWidth: hairline, borderBottomColor: toneColor(theme, "warning", "line"), backgroundColor: toneColor(theme, "warning", "soft") }}>
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" nestedScrollEnabled
      style={{ flexGrow: 0, flexShrink: 0 }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: compact ? space.xs + 2 : space.sm, paddingHorizontal: space.md, paddingVertical: compact ? space.xs : 5 }}>
      {header}
      {items.map(renderChip)}
    </ScrollView>
  </View>;
}

/** Collapsible Active Space Tray: shows open live checklist items grouped by Space, hidden completely when count is 0. */
export function ActiveSpaceTray({ theme, inbox, compact = false, expanded, onToggleExpand, busyKey, onToggleItem, onPromoteItem, onOpenSpace }: {
  theme: PluginTheme;
  inbox: SpaceInboxSnapshot | null;
  compact?: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  busyKey: string | null;
  onToggleItem: (workspaceId: string, itemId: string) => void;
  onPromoteItem: (workspaceId: string, itemId: string, poolId: string | null | undefined) => void;
  onOpenSpace: (entry: SpaceInboxEntry) => void;
}) {
  if (!inbox || inbox.totals.openChecklistItems <= 0) return null;
  const { colors } = theme;
  const openSpaces = inbox.spaces
    .map(entry => ({ entry, openItems: entry.items.filter(item => item.kind !== "suggested" && !item.done) }))
    .filter(group => group.openItems.length > 0);
  if (!openSpaces.length) return null;

  return <View testID="active-space-tray" style={{ flexGrow: 0, flexShrink: 0, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface1 }}>
    <Pressable testID="active-space-tray-toggle" accessibilityRole="button"
      accessibilityLabel={t(expanded ? "cockpit.collapseTray" : "cockpit.expandTray")}
      accessibilityState={{ expanded }} aria-expanded={expanded}
      onPress={onToggleExpand}
      style={state => ({
        flexDirection: "row", alignItems: "center", gap: space.sm,
        minHeight: compact ? 44 : 36, paddingHorizontal: space.md,
        backgroundColor: hover(state).pressed || hover(state).hovered ? colors.surface2 : colors.surface1,
      })}>
      <Icon name="ListTodo" size={14} color={toneColor(theme, "accent", "mark")} />
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
        {t("cockpit.activeSpacesTray", { spaces: inbox.totals.activeSpacesWithChecklist, count: inbox.totals.openChecklistItems })}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
        <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
          {t(expanded ? "cockpit.collapseTray" : "cockpit.expandTray")}
        </Text>
        <Icon name={expanded ? "ChevronDown" : "ChevronUp"} size={14} color={toneColor(theme, "accent", "mark")} />
      </View>
    </Pressable>

    {expanded ? <ScrollView testID="active-space-tray-body" nestedScrollEnabled keyboardShouldPersistTaps="handled"
      style={{ maxHeight: compact ? 240 : 280, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: space.md, gap: space.sm }}>
      {openSpaces.map(({ entry, openItems }) => {
        const total = entry.checklistOpen + entry.checklistDone;
        return <View key={entry.workspaceId} testID={`tray-space-${entry.workspaceId}`}
          style={{ borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.sm + 2, paddingVertical: compact ? 2 : space.xs + 2, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface2 }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
              {entry.title}
            </Text>
            {entry.poolName ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, maxWidth: 110 }}>{entry.poolName}</Text> : null}
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
              {t("cockpit.inboxChecklistMeta", { open: entry.checklistOpen, total })}
            </Text>
            <Pressable testID={`tray-open-space-${entry.workspaceId}`} accessibilityRole="button"
              accessibilityLabel={`${t("cockpit.inboxOpenAgent")}: ${entry.title}`}
              onPress={() => onOpenSpace(entry)}
              style={state => ({
                flexDirection: "row", alignItems: "center", gap: 3,
                minHeight: compact ? 44 : 24, paddingHorizontal: 8, borderRadius: radius.sm,
                backgroundColor: hover(state).pressed ? colors.surface1 : colors.surface0,
                borderWidth: hairline, borderColor: colors.border,
              })}>
              <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.inboxOpenAgent")}</Text>
              <Icon name="ArrowUpRight" size={12} color={toneColor(theme, "accent", "mark")} />
            </Pressable>
          </View>
          <View>
            {openItems.map((checkItem, idx) => {
              const key = `${entry.workspaceId}:${checkItem.id}`;
              const itemBusy = busyKey === key;
              return <View key={checkItem.id}
                style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.sm + 2, paddingVertical: compact ? 2 : space.xs + 1,
                  borderTopWidth: idx ? hairline : 0, borderTopColor: colors.border, opacity: itemBusy ? 0.55 : 1 }}>
                <Pressable testID={`tray-check-${checkItem.id}`} accessibilityRole="checkbox"
                  accessibilityState={{ checked: checkItem.done, disabled: itemBusy }}
                  accessibilityLabel={checkItem.text} disabled={itemBusy}
                  onPress={() => onToggleItem(entry.workspaceId, checkItem.id)}
                  style={{ minWidth: compact ? 44 : 26, minHeight: compact ? 44 : 28, alignItems: "center", justifyContent: "center" }}>
                  <View style={{ width: 17, height: 17, borderRadius: 5, borderWidth: 1.5, borderColor: checkItem.done ? toneColor(theme, "success", "mark") : colors.foregroundMuted,
                    backgroundColor: checkItem.done ? toneColor(theme, "success", "mark") : "transparent", alignItems: "center", justifyContent: "center" }}>
                    {checkItem.done ? <Icon name="Check" size={11} color={colors.surface0} /> : null}
                  </View>
                </Pressable>
                <Text numberOfLines={2} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>{checkItem.text}</Text>
                {checkItem.promotedTaskId ? <View style={{ paddingHorizontal: 7, paddingVertical: 2, borderRadius: radius.full, backgroundColor: toneColor(theme, "success", "soft"), borderWidth: hairline, borderColor: toneColor(theme, "success", "line") }}>
                  <Text style={{ color: toneColor(theme, "success", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.promotedBadge")}</Text>
                </View> : <Pressable testID={`tray-promote-${checkItem.id}`} accessibilityRole="button"
                  accessibilityLabel={`${t("cockpit.promoteAction")}: ${checkItem.text}`} disabled={itemBusy}
                  onPress={() => onPromoteItem(entry.workspaceId, checkItem.id, entry.poolId)}
                  style={state => ({
                    flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0,
                    minHeight: compact ? 44 : 26, paddingHorizontal: 8, borderRadius: radius.sm,
                    borderWidth: hairline, borderColor: toneColor(theme, "accent", "line"),
                    backgroundColor: hover(state).pressed ? colors.surface2 : toneColor(theme, "accent", "soft"),
                  })}>
                  <Icon name="ArrowUpCircle" size={12} color={toneColor(theme, "accent", "mark")} />
                  <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("cockpit.promoteAction")}</Text>
                </Pressable>}
              </View>;
            })}
          </View>
        </View>;
      })}
    </ScrollView> : null}
  </View>;
}

/** The global Space panel lives in its own file; re-exported here so every slice imports it from ui.tsx. */
export { SpacePanel } from "./space-panel";
