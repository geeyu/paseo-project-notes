import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type DimensionValue, type StyleProp, type ViewStyle } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem, type BoardProject, type NoteFields, type NoteKind, type TaskStatus } from "../shared/board";
import { dueState, groupTags, localDay } from "../shared/organize";
import { Button, Chip, IconButton, ProjectMark, SearchField, Sheet, StatusDot, Tabs, control, fontSize, hairline, hue, radius, relativeTime, space, toneColor, useOwnedText, type Hue, type Tone } from "./kit";
import { LaunchChip, useItemLaunches, type LaunchLinks } from "./launch-ui";
import { byRecent, launchPending } from "./launch-status";
import { DesignLine } from "./design";
import { launchesRpc, type DesignStatus, type LaunchRecord } from "../shared/launch";
import type { SpacePage } from "../shared/spaces";
import type { WorkflowConfig } from "../shared/workflows";
import { PAGE_PILL_TONES, hasActiveFilters, pagePillState, useNotesFilters, type NotesFilters, type PagePillState } from "./store";
import { useForeground } from "./use-foreground";

export const KINDS: NoteKind[] = ["task", "prompt", "idea"];
export const KIND_LABELS: Record<NoteKind, string> = { get task() { return t("ui.task"); }, get prompt() { return t("ui.prompt"); }, get idea() { return t("ui.idea"); } };
export const KIND_ICONS: Record<NoteKind, string> = { task: "SquareCheck", prompt: "MessageSquareText", idea: "Lightbulb" };
/** Fixed category colors: the same in tabs, the editor, list marks and empty states. */
export const KIND_TONES: Record<NoteKind, Hue> = { task: "blue", prompt: "violet", idea: "amber" };
export const STATUSES: TaskStatus[] = ["todo", "doing", "done"];
export const STATUS_LABELS: Record<TaskStatus, string> = { get todo() { return t("ui.todo"); }, get doing() { return t("ui.doing"); }, get done() { return t("ui.done"); } };
export const NEXT_STATUS: Record<TaskStatus, TaskStatus> = { todo: "doing", doing: "done", done: "todo" };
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

type Interaction = { pressed: boolean; hovered?: boolean };
/** Compiled, not inline: react-native-web only polyfills box-none / none for StyleSheet styles. */
export const touch = StyleSheet.create({ through: { pointerEvents: "box-none" }, ignore: { pointerEvents: "none" } });
const hover = (state: unknown) => state as Interaction;

/** Row and card callbacks receive the item; the object must be referentially stable so memoized rows skip re-rendering. */
export interface NoteActions {
  open(item: BoardItem): void; start(item: BoardItem): void; edit(item: BoardItem): void; copy(item: BoardItem): void;
  remove(item: BoardItem): void; restore(item: BoardItem): void; status(item: BoardItem, status: TaskStatus): void;
  update(item: BoardItem, fields: Partial<NoteFields>): void;
}

export const WORK_TYPES = ["requirement", "bug", "chore"] as const;
export const WORK_TYPE_TONES: Record<(typeof WORK_TYPES)[number], Tone> = { requirement: "info", bug: "warning", chore: "neutral" };
export const WORK_TYPE_LABELS = { get requirement() { return t("workType.requirement"); }, get bug() { return t("workType.bug"); }, get chore() { return t("workType.chore"); } };
/** A task's type, with notes written before types existed read from their tags. */
export function workTypeOf(item: Pick<BoardItem, "workType" | "tags">): (typeof WORK_TYPES)[number] {
  if (item.workType) return item.workType;
  if (item.tags?.some(tag => /缺陷|bug/i.test(tag))) return "bug";
  if (item.tags?.some(tag => /杂项|chore/i.test(tag))) return "chore";
  return "requirement";
}

/** 需求 / 缺陷 / 杂项: what the work is, not where it lives. */
export function WorkTypeBadge({ theme, type }: { theme: PluginTheme; type: (typeof WORK_TYPES)[number] }) {
  const tone = WORK_TYPE_TONES[type];
  return <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 5, borderWidth: hairline, borderColor: toneColor(theme, tone, "line"), backgroundColor: toneColor(theme, tone, "soft") }}>
    <Text style={{ color: toneColor(theme, tone, "mark"), fontSize: 10.5, fontWeight: "600" }}>{WORK_TYPE_LABELS[type]}</Text>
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

/** Task status glyph that advances 待办 → 进行中 → 已完成 (→ 待办) on tap. */
export function StatusToggle({ theme, item, onPress, disabled = false }: { theme: PluginTheme; item: BoardItem; onPress: () => void; disabled?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={t("ui.moveStatus", { title: item.title, status: STATUS_LABELS[NEXT_STATUS[item.status]] })} aria-disabled={disabled} disabled={disabled} onPress={onPress} hitSlop={10}
    style={state => ({ width: 20, height: 20, alignItems: "center", justifyContent: "center", borderRadius: radius.full, backgroundColor: hover(state).hovered && !disabled ? theme.colors.surface2 : "transparent", opacity: disabled ? 0.5 : hover(state).pressed ? 0.7 : 1, transform: hover(state).pressed && !disabled ? [{ scale: 0.94 }] : undefined })}>
    <StatusGlyph theme={theme} status={item.status} />
  </Pressable>;
}

const metaText = (theme: PluginTheme) => ({ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 });
/** "📌 🚩重点 · ▣ 项目 · 2 小时前": pin and flag in their colors, the project's mark before its name. */
/** `MM/DD` for a stored `YYYY-MM-DD`: short enough for a meta line and stable on every platform. */
export function shortDay(due: string): string { return due.slice(5).replace("-", "/"); }

/** A deadline chip. Late notes read red, today amber, later days muted; completed notes go quiet. */
export function DueBadge({ theme, item, today = localDay() }: { theme: PluginTheme; item: BoardItem; today?: string }) {
  const due = item.due ?? null;
  if (!due) return null;
  const state = dueState(due, today, item.status), done = item.status === "done";
  const tone = state === "overdue" ? "danger" : state === "today" ? "warning" : null;
  const color = tone ? toneColor(theme, tone, "text") : theme.colors.foregroundMuted;
  const label = state === "overdue" ? t("ui.overdue") : state === "today" ? t("ui.dueToday") : shortDay(due);
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 3, opacity: done ? 0.6 : 1 }}>
    <Icon name={state === "overdue" ? "TriangleAlert" : "CalendarClock"} size={12} color={color} />
    <Text style={{ color, fontSize: fontSize.meta, fontWeight: tone ? "600" : "400", fontVariant: ["tabular-nums"] }}>{label}</Text>
  </View>;
}

/** The first few tags of a note, muted; anything beyond the limit reports its count. */
export function TagChips({ theme, tags, max = 3, onPress }: { theme: PluginTheme; tags?: readonly string[]; max?: number; onPress?: (tag: string) => void }) {
  const list = tags ?? [];
  if (!list.length) return null;
  const shown = list.slice(0, max), rest = list.length - shown.length;
  return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
    {shown.map(tag => <Pressable key={tag} disabled={!onPress} accessibilityRole={onPress ? "button" : undefined} accessibilityLabel={onPress ? t("ui.tagFilter", { tag }) : undefined} onPress={onPress ? () => onPress(tag) : undefined}
      style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.sm, backgroundColor: theme.colors.surface2, borderWidth: 1, borderColor: theme.colors.border }}>
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{tag}</Text>
    </Pressable>)}
    {rest > 0 ? <Text accessibilityLabel={t("ui.tagMore")} style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>+{rest}</Text> : null}
  </View>;
}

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
    {!trashed && item.due ? <><DueBadge theme={theme} item={item} />{dot}</> : null}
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
  return <View style={[{ borderRadius: radius.md, overflow: "hidden" }, style]}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} aria-selected={selected} onPress={onPress}
      style={state => ({ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: selected ? selectedColor ?? theme.colors.surface2 : hover(state).hovered || hover(state).pressed ? hovered : base })} />
    <View style={[touch.through, { flexDirection: "row", alignItems: "flex-start", gap: 10 }]}>{children}</View>
  </View>;
}

function NoteText({ theme, item, project, previewLines }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; previewLines: number }) {
  const { colors } = theme, done = item.kind === "task" && item.status === "done" && item.deletedAt === null;
  const preview = done ? "" : excerpt(item.body);
  // Grows without a zero basis: inside the column that also holds the launch line, `flex: 1` collapses on native (Yoga).
  return <View aria-hidden style={[touch.ignore, { flexGrow: 1, flexShrink: 1, minWidth: 0, gap: 3 }]}>
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs + 2 }}>
      {item.kind === "task" && item.parentId ? <View style={{ flexDirection: "row", alignItems: "center", gap: 3, paddingTop: 2 }}>
        <Icon name="Layers" size={11} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("ui.childBadge")}</Text>
      </View> : null}
      {item.kind === "task" ? <WorkTypeBadge theme={theme} type={workTypeOf(item)} /> : null}
      <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: done ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.body, lineHeight: 20, fontWeight: "500" }}>{item.title}</Text>
    </View>
    {!done && item.tags?.length ? <TagChips theme={theme} tags={item.tags} /> : null}
    {preview && previewLines > 0 ? <Text numberOfLines={previewLines} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{preview}</Text> : null}
    <View style={{ paddingTop: 1 }}><NoteMeta theme={theme} item={item} project={project} /></View>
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
 * Board card: status glyph (the one inline action), title, a short excerpt and the colored meta, then what the agents
 * it started are doing (pressing that opens the agent). Tap elsewhere opens the detail.
 */
export const NoteCard = memo(function NoteCard({ theme, item, project, busy, actions, launches, design, onOpenDesign, onMore, selectable = false, selected = false, onSelect, spaceTitle, onOpenSpace, pagePill, compact = false, hasLaunch = false }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; busy: boolean; actions: NoteActions; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (itemId: string) => void; onMore?: () => void; selectable?: boolean; selected?: boolean; onSelect?: () => void; spaceTitle?: string | null; onOpenSpace?: () => void; pagePill?: { stage: string; status: string; queuedPosition?: number } | null; compact?: boolean; hasLaunch?: boolean }) {
  const { colors } = theme, [hovered, setHovered] = useState(false), trashed = item.deletedAt !== null;
  const toggle = (fields: Partial<NoteFields>) => { if (!busy) actions.update(item, fields); };
  const quick = !trashed && !selectable && (hovered || onMore) ? <View style={{ position: "absolute", top: 6, right: 6, flexDirection: "row", alignItems: "center", gap: 2, borderRadius: radius.sm, backgroundColor: colors.surface1, borderWidth: hairline, borderColor: colors.border }}>
    {hovered ? <IconButton theme={theme} icon="Flag" size="sm" label={item.priority === "high" ? t("ui.clearPriority", { title: item.title }) : t("ui.markPriority", { title: item.title })}
      active={item.priority === "high"} onPress={() => toggle({ priority: item.priority === "high" ? "normal" : "high" })} /> : null}
    {hovered ? <IconButton theme={theme} icon="Pin" size="sm" label={item.pinned ? t("ui.unpin", { title: item.title }) : t("ui.pinTitle", { title: item.title })}
      active={item.pinned} onPress={() => toggle({ pinned: !item.pinned })} /> : null}
    {onMore ? <IconButton theme={theme} icon="Ellipsis" size="sm" label={t("ui.moreTitle", { title: item.title })} onPress={onMore} /> : null}
  </View> : null;
  return <View {...(Platform.OS === "web" ? { onPointerEnter: () => setHovered(true), onPointerLeave: () => setHovered(false) } : {})}>
    <PressableFrame theme={theme} label={item.title} onPress={() => selectable ? onSelect?.() : actions.open(item)} selected={selected} selectedColor={toneColor(theme, KIND_TONES[item.kind], "soft")} base={colors.surface1} hovered={colors.surface2} style={{ borderWidth: 1, borderColor: selected ? toneColor(theme, KIND_TONES[item.kind], "line") : colors.border }}>
      <View style={{ paddingTop: space.md - 2, paddingLeft: space.md - 2 }}>{selectable ? <SelectBox theme={theme} item={item} selected={selected} onPress={() => onSelect?.()} /> : <StatusToggle theme={theme} item={item} disabled={busy} onPress={() => actions.status(item, NEXT_STATUS[item.status])} />}</View>
      <View style={[touch.through, { flex: 1, minWidth: 0, gap: space.xs + 2, paddingVertical: space.md - 2, paddingRight: space.md }]}>
        <NoteText theme={theme} item={item} project={project} previewLines={compact ? 0 : 2} />
        {!trashed && pagePill ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
          <PagePill theme={theme} stage={pagePill.stage} status={pagePill.status} queuedPosition={pagePill.queuedPosition} />
          {spaceTitle && onOpenSpace ? <SpaceTag theme={theme} title={spaceTitle} onPress={onOpenSpace} /> : null}
        </View> : null}
        {!trashed && !pagePill && launches ? <LaunchChip theme={theme} links={launches} itemId={item.id} /> : null}
        {!trashed && !pagePill && spaceTitle && onOpenSpace ? <SpaceTag theme={theme} title={spaceTitle} onPress={onOpenSpace} /> : null}
        {!trashed ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(item.id) : undefined} /> : null}
        {compact && !trashed && !selectable && item.kind === "task" && item.status !== "done" && !hasLaunch ? <View style={{ flexDirection: "row" }}>
          <Button theme={theme} label={t("detail.start")} icon="Play" size="sm" variant="secondary" busy={busy} onPress={() => actions.start(item)} />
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
export const NoteRow = memo(function NoteRow({ theme, item, project, selected = false, busy, actions, launches, design, onOpenDesign, onMore, selectable = false, onSelect, spaceTitle, onOpenSpace }: { theme: PluginTheme; item: BoardItem; project: ScopeProject | null; selected?: boolean; busy: boolean; actions: NoteActions; launches?: LaunchLinks; design?: DesignStatus | null; onOpenDesign?: (itemId: string) => void; onMore?: () => void; selectable?: boolean; onSelect?: () => void; spaceTitle?: string | null; onOpenSpace?: () => void }) {
  const { colors } = theme, trashed = item.deletedAt !== null, task = item.kind === "task" && !trashed;
  const leading = selectable ? <SelectBox theme={theme} item={item} selected={selected} onPress={() => onSelect?.()} /> : task ? <StatusToggle theme={theme} item={item} disabled={busy} onPress={() => actions.status(item, NEXT_STATUS[item.status])} /> : <KindIcon theme={theme} kind={item.kind} />;
  const trailing = trashed ? <View style={{ marginVertical: -space.xs }}><Button theme={theme} label={t("ui.restore")} icon="RotateCcw" size="sm" tone="success" disabled={busy} accessibilityLabel={t("ui.restoreTitle", { title: item.title })} onPress={() => actions.restore(item)} /></View>
    : <View style={{ flexDirection: "row", alignItems: "center", marginVertical: -space.xs, marginRight: -space.xs }}>
      {task ? null : <IconButton theme={theme} icon="Copy" size="sm" label={t("ui.copyTitle", { title: item.title })} onPress={() => actions.copy(item)} />}
      {onMore ? <IconButton theme={theme} icon="Ellipsis" size="sm" label={t("ui.moreTitle", { title: item.title })} onPress={onMore} /> : null}
    </View>;
  return <PressableFrame theme={theme} label={item.title} onPress={() => selectable ? onSelect?.() : actions.open(item)} selected={selected} selectedColor={toneColor(theme, KIND_TONES[item.kind], "soft")} hovered={colors.surface1} style={{ paddingVertical: 10, paddingHorizontal: space.md }}>
    <View style={[touch.through, { minHeight: 20, justifyContent: "center" }]}>{leading}</View>
    <View style={[touch.through, { flex: 1, minWidth: 0, gap: space.xs + 2 }]}>
      <NoteText theme={theme} item={item} project={project} previewLines={task ? 1 : 2} />
      {!trashed && launches ? <LaunchChip theme={theme} links={launches} itemId={item.id} /> : null}
      {!trashed && spaceTitle && onOpenSpace ? <SpaceTag theme={theme} title={spaceTitle} onPress={onOpenSpace} /> : null}
      {!trashed && design ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(item.id) : undefined} /> : null}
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
export function FormField({ theme, label, value, onChangeText, placeholder, multiline = false, grow = false, minHeight, maxHeight, maxLength, autoFocus = false, editable = true, onSubmitEditing, accessibilityLabel, onPasteImages, onPasteFiles, corner, below, footer, onSelectionChange }: {
  theme: PluginTheme; label: string; value: string; onChangeText: (value: string) => void; placeholder?: string; multiline?: boolean; grow?: boolean; minHeight?: number; maxHeight?: number;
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
        style={{ color: colors.foreground, backgroundColor: colors.surface2, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, minHeight: minHeight ?? (multiline ? 120 : 36), ...(maxHeight ? { maxHeight } : {}), ...(grow ? { flexGrow: 1 } : {}), paddingHorizontal: space.md, paddingVertical: space.sm, fontSize: fontSize.body, lineHeight: 20, opacity: editable ? 1 : 0.6 }} />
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

/** The Space's short tag on a card (`W1`); pressing it opens the Space panel. */
export function SpaceTag({ theme, title, onPress }: { theme: PluginTheme; title: string; onPress(): void }) {
  return <Pressable testID="space-tag" accessibilityRole="button" accessibilityLabel={t("taskPages.openSpaceTitle", { title })} onPress={onPress} hitSlop={{ top: 6, bottom: 6 }}
    style={state => ({ alignSelf: "flex-start", minHeight: 20, justifyContent: "center", paddingHorizontal: 6, borderRadius: radius.full, borderWidth: hairline, borderColor: theme.colors.border, backgroundColor: theme.colors.surface2, opacity: state.pressed ? 0.7 : 1 })}>
    <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontFamily: Platform.OS === "web" ? "monospace" : undefined }}>{title}</Text>
  </Pressable>;
}

/** Which stage a launch belongs to and whether it is a design page. */
export function launchStage(entry: { launchId: string | null }, records: readonly LaunchRecord[], config: WorkflowConfig | null): { label: string; design: boolean } {
  const record = entry.launchId ? records.find(value => value.launchId === entry.launchId) : undefined;
  const stageId = record?.workflowStage ?? null;
  let stageRole: string | null = null, stageName: string | null = null;
  if (stageId && config) {
    for (const workflow of Object.values(config.workflows.items)) {
      const stage = workflow.stages.find(value => value.id === stageId);
      if (stage) { stageRole = stage.role ?? null; stageName = stage.id; break; }
    }
  }
  if (!stageName && stageId) stageName = stageId;
  const design = stageRole === "designer" || stageRole === "design" || stageName === "design";
  if (design) return { label: t("taskPages.stageDesign"), design: true };
  if (stageRole === "orchestrator" || stageRole === "implement" || stageName === "implement") return { label: t("taskPages.stageImplement"), design: false };
  if (stageRole === "reviewer" || stageRole === "review" || stageName === "review") return { label: t("taskPages.stageReview"), design: false };
  return { label: stageName ?? t("taskPages.stagePage"), design: false };
}

export interface TaskPagesProps {
  theme: PluginTheme;
  hostId: string;
  item: Pick<BoardItem, "id" | "projectId" | "title"> | null;
  launches?: LaunchLinks;
  design?: DesignStatus | null;
  onOpenDesign?: (itemId: string) => void;
  onOpenSession?: (agentId: string) => void;
  /** Pages of the note as the Space panel lists them; used for queue positions when present. */
  pages?: readonly SpacePage[];
  config?: WorkflowConfig | null;
}

function TaskPagesBody({ theme, hostId, item, launches, design, onOpenDesign, onOpenSession, pages, config }: TaskPagesProps & { item: NonNullable<TaskPagesProps["item"]>; launches: LaunchLinks }) {
  const { colors } = theme, load = useRpc(launchesRpc), foreground = useForeground();
  const query = useQuery({
    queryKey: ["project-notes", "launches", hostId, "task-pages", item.id],
    queryFn: () => load({ itemId: item.id }),
    enabled: foreground, retry: false, staleTime: 5_000, refetchOnWindowFocus: false,
    refetchInterval: current => { const data = current.state.data; return foreground && data && !data.unchanged && data.records.some(launchPending) ? 4_000 : false; },
  });
  const data = query.data && !query.data.unchanged ? query.data : undefined;
  const records = data?.records ?? launches.records(item.id) ?? [];
  const entries = useItemLaunches(launches.directory, item.id, records, data?.agents);
  const open = onOpenSession ?? launches.open;
  const queued = pages?.length
    ? [...pages].filter(page => page.stage === "queued").sort((a, b) => a.at.localeCompare(b.at)).map(page => page.launchId)
    : entries.filter(entry => entry.phase === "queued").sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "")).map(entry => entry.launchId ?? "");
  const position = new Map(queued.map((launchId, index) => [launchId, index + 1]));
  return <View testID="task-pages" style={{ gap: space.xs }}>
    <FieldLabel theme={theme}>{t("taskPages.title")}</FieldLabel>
    {entries.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("taskPages.empty")}</Text> : null}
    {[...entries].sort(byRecent).map(entry => {
      const stage = launchStage(entry, records, config ?? null);
      const session = entry.agentId && open ? () => open(entry.agentId!) : null;
      return <View key={entry.key} testID="task-pages-row" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingVertical: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500", minWidth: 40 }}>{stage.label}</Text>
        <Text numberOfLines={1} style={{ flexGrow: 1, flexShrink: 1, minWidth: 80, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
          {[entry.title || entry.provider, entry.at ? relativeTime(entry.at) : null].filter(Boolean).join(t("ui.metaSeparator"))}
        </Text>
        <PagePill theme={theme} stage="" status={entry.phase} queuedPosition={entry.launchId ? position.get(entry.launchId) : undefined} />
        {stage.design && design && onOpenDesign ? <Button theme={theme} label={t("taskPages.openDesign")} icon="Palette" size="sm" onPress={() => onOpenDesign(item.id)} /> : null}
        {session ? <Button theme={theme} label={t("taskPages.openSession")} icon="ArrowUpRight" size="sm" variant="ghost" onPress={session} /> : null}
      </View>;
    })}
  </View>;
}

/** 本任务的页面: every page this note started, with its stage, time, state and the actions that open it. */
export function TaskPages(props: TaskPagesProps) {
  if (!props.item || !props.launches) return <View testID="task-pages" style={{ gap: space.xs }}>
    <FieldLabel theme={props.theme}>{t("taskPages.title")}</FieldLabel>
    <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("taskPages.empty")}</Text>
  </View>;
  return <TaskPagesBody {...props} item={props.item} launches={props.launches} />;
}

export interface SpaceSectionInfo {
  title: string;
  workspaceId: string;
  isolation: string;
  running?: number;
  queued?: number;
  pages?: readonly unknown[];
}

/** The Space block in a task's detail: its name, concurrency and the button that opens the Space. */
export function SpaceSection({ theme, space: info, concurrent, onOpenSpace }: { theme: PluginTheme; space: SpaceSectionInfo | null; concurrent?: number; onOpenSpace?: (workspaceId?: string) => void }) {
  const { colors } = theme;
  if (!info) return <View testID="space-section" style={{ gap: space.xs }}>
    <FieldLabel theme={theme}>{t("spaceSection.title")}</FieldLabel>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("spaceSection.none")}</Text>
  </View>;
  const isolation = info.isolation === "worktree" ? t("spaceSection.isolationWorktree") : t("spaceSection.isolationLocal");
  const limit = concurrent && concurrent > 0 ? concurrent : 1;
  return <View testID="space-section" style={{ gap: space.xs }}>
    <FieldLabel theme={theme}>{t("spaceSection.title")}</FieldLabel>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{info.title || info.workspaceId}</Text>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{isolation}</Text>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("spaceSection.running", { running: info.running ?? 0, limit })}</Text>
      {(info.queued ?? 0) > 0 ? <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta }}>{t("spaceSection.queuedCount", { count: info.queued ?? 0 })}</Text> : null}
      {onOpenSpace ? <Button theme={theme} label={t("spaceSection.open")} icon="ArrowUpRight" size="sm" variant="ghost" onPress={() => onOpenSpace(info.workspaceId)} /> : null}
    </View>
  </View>;
}

export type ArchiveTab = "done" | "trash" | "log";

/** 已完成 / 回收站 / Space 归档记录 tabs of the archive view. */
export function ArchiveTabs({ theme, value, onChange, counts }: { theme: PluginTheme; value: ArchiveTab; onChange: (value: ArchiveTab) => void; counts?: Partial<Record<ArchiveTab, number>> }) {
  return <View testID="archive-tabs">
    <Tabs theme={theme} value={value} onChange={onChange} options={[
      { value: "done", label: t("archive.tabDone"), count: counts?.done },
      { value: "trash", label: t("archive.tabTrash"), count: counts?.trash },
      { value: "log", label: t("archive.tabLog"), count: counts?.log },
    ]} />
  </View>;
}

interface ActiveFilter { key: string; label: string; clear: Partial<NotesFilters> }

export function activeFilterList(filters: NotesFilters, spaces: readonly { key: string; title: string }[]): ActiveFilter[] {
  const list: ActiveFilter[] = [];
  if (filters.status !== "all") list.push({ key: "status", label: t("filters.chipLabel", { name: t("filters.groupStatus"), value: STATUS_LABELS[filters.status] }), clear: { status: "all" } });
  if (filters.spaceKey !== null) {
    const name = spaces.find(entry => entry.key === filters.spaceKey)?.title ?? filters.spaceKey;
    list.push({ key: "space", label: t("filters.chipLabel", { name: t("filters.groupSpace"), value: name }), clear: { spaceKey: null } });
  }
  if (filters.kind !== "all") list.push({ key: "kind", label: t("filters.chipLabel", { name: t("filters.groupKind"), value: KIND_LABELS[filters.kind] }), clear: { kind: "all" } });
  if (filters.workType !== "all") list.push({ key: "workType", label: t("filters.chipLabel", { name: t("filters.groupWorkType"), value: WORK_TYPE_LABELS[filters.workType] }), clear: { workType: "all" } });
  if (filters.priority === "high") list.push({ key: "priority", label: t("filters.chipLabel", { name: t("filters.groupPriority"), value: t("ui.priority") }), clear: { priority: "all" } });
  if (filters.tag !== null) list.push({ key: "tag", label: t("filters.chipLabel", { name: t("filters.groupTag"), value: filters.tag }), clear: { tag: null } });
  if (filters.due !== "all") list.push({ key: "due", label: t("filters.chipLabel", { name: t("filters.groupDue"), value: dueLabel(filters.due) }), clear: { due: "all" } });
  if (filters.includeTrash) list.push({ key: "includeTrash", label: t("filters.chipLabel", { name: t("filters.groupMore"), value: t("filters.includeTrash") }), clear: { includeTrash: false } });
  if (filters.hasDesign) list.push({ key: "hasDesign", label: t("filters.chipLabel", { name: t("filters.groupMore"), value: t("filters.hasDesign") }), clear: { hasDesign: false } });
  if (filters.waiting) list.push({ key: "waiting", label: t("filters.chipLabel", { name: t("filters.groupMore"), value: t("filters.waiting") }), clear: { waiting: false } });
  return list;
}

function dueLabel(due: NotesFilters["due"]): string {
  switch (due) {
    case "today": return t("filters.dueToday");
    case "week": return t("filters.dueWeek");
    case "overdue": return t("filters.dueOverdue");
    default: return t("filters.all");
  }
}

/** Fixed filter panel shared by the board, list and search results; all state lives in the notes store. */
export function FilterPanel({ theme, spaces = [], tags = [] }: { theme: PluginTheme; spaces?: readonly { key: string; title: string }[]; tags?: readonly string[] }) {
  const { filters, setFilters, clearFilters, search, setSearch } = useNotesFilters();
  const { colors } = theme;
  const active = activeFilterList(filters, spaces);
  const group = (title: string, children: ReactNode) => <View style={{ gap: space.xs }}>
    <FieldLabel theme={theme}>{title}</FieldLabel>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>{children}</View>
  </View>;
  return <View testID="filter-panel" style={{ gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
    <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("filters.searchPlaceholder")} accessibilityLabel={t("filters.searchPlaceholder")} />
    {active.length > 0 ? <View style={{ gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <FieldLabel theme={theme}>{t("filters.current")}</FieldLabel>
        <View style={{ flex: 1 }} />
        <Chip theme={theme} label={t("filters.clearAll")} onPress={clearFilters} testID="filter-clear-all" />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
        {active.map(entry => <Chip key={entry.key} theme={theme} label={entry.label} selected onRemove={() => setFilters(entry.clear)} testID={`filter-active-${entry.key}`} />)}
      </View>
    </View> : null}
    {group(t("filters.groupKind"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.kind === "all"} onPress={() => setFilters({ kind: "all" })} testID="filter-kind-all" />
      {KINDS.map(kind => <Chip key={kind} theme={theme} label={KIND_LABELS[kind]} tone={KIND_TONES[kind]} selected={filters.kind === kind} onPress={() => setFilters({ kind })} testID={`filter-kind-${kind}`} />)}</>)}
    {group(t("filters.groupStatus"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.status === "all"} onPress={() => setFilters({ status: "all" })} testID="filter-status-all" />
      {STATUSES.map(status => <Chip key={status} theme={theme} label={STATUS_LABELS[status]} selected={filters.status === status} onPress={() => setFilters({ status })} testID={`filter-status-${status}`} />)}</>)}
    {group(t("filters.groupWorkType"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.workType === "all"} onPress={() => setFilters({ workType: "all" })} testID="filter-worktype-all" />
      {WORK_TYPES.map(type => <Chip key={type} theme={theme} label={WORK_TYPE_LABELS[type]} tone={WORK_TYPE_TONES[type]} selected={filters.workType === type} onPress={() => setFilters({ workType: type })} testID={`filter-worktype-${type}`} />)}</>)}
    {group(t("filters.groupPriority"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.priority === "all"} onPress={() => setFilters({ priority: "all" })} testID="filter-priority-all" />
      <Chip theme={theme} label={t("ui.priority")} tone="danger" selected={filters.priority === "high"} onPress={() => setFilters({ priority: "high" })} testID="filter-priority-high" /></>)}
    {spaces.length ? group(t("filters.groupSpace"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.spaceKey === null} onPress={() => setFilters({ spaceKey: null })} testID="filter-space-all" />
      {spaces.map(entry => <Chip key={entry.key} theme={theme} label={entry.title} selected={filters.spaceKey === entry.key} onPress={() => setFilters({ spaceKey: entry.key })} testID={`filter-space-${entry.key}`} />)}</>) : null}
    {tags.length ? <View style={{ gap: space.xs }}>
      <FieldLabel theme={theme}>{t("filters.groupTag")}</FieldLabel>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
        <Chip theme={theme} label={t("filters.all")} selected={filters.tag === null} onPress={() => setFilters({ tag: null })} testID="filter-tag-all" />
      </View>
      {groupTags(tags).map(group => group.parent === ""
        ? <View key="flat-tags" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
          {group.children.map(tag => <Chip key={tag} theme={theme} label={tag} selected={filters.tag === tag} onPress={() => setFilters({ tag: tag === filters.tag ? null : tag })} testID={`filter-tag-${tag}`} />)}
        </View>
        : <View key={group.parent} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
          <Chip theme={theme} label={group.parent} selected={filters.tag === group.parent} onPress={() => setFilters({ tag: group.parent === filters.tag ? null : group.parent })} testID={`filter-tag-parent-${group.parent}`} />
          {group.children.map(tag => <Chip key={tag} theme={theme} label={tag.slice(group.parent.length + 1)} selected={filters.tag === tag} onPress={() => setFilters({ tag: tag === filters.tag ? null : tag })} testID={`filter-tag-${tag}`} />)}
        </View>)}
    </View> : null}
    {group(t("filters.groupDue"),
      <><Chip theme={theme} label={t("filters.all")} selected={filters.due === "all"} onPress={() => setFilters({ due: "all" })} testID="filter-due-all" />
      <Chip theme={theme} label={t("filters.dueToday")} selected={filters.due === "today"} onPress={() => setFilters({ due: "today" })} testID="filter-due-today" />
      <Chip theme={theme} label={t("filters.dueWeek")} selected={filters.due === "week"} onPress={() => setFilters({ due: "week" })} testID="filter-due-week" />
      <Chip theme={theme} label={t("filters.dueOverdue")} selected={filters.due === "overdue"} onPress={() => setFilters({ due: "overdue" })} testID="filter-due-overdue" /></>)}
    {group(t("filters.groupMore"),
      <><Chip theme={theme} label={t("filters.includeTrash")} selected={filters.includeTrash} onPress={() => setFilters({ includeTrash: !filters.includeTrash })} testID="filter-include-trash" />
      <Chip theme={theme} label={t("filters.hasDesign")} selected={filters.hasDesign} onPress={() => setFilters({ hasDesign: !filters.hasDesign })} testID="filter-has-design" />
      <Chip theme={theme} label={t("filters.waiting")} selected={filters.waiting} onPress={() => setFilters({ waiting: !filters.waiting })} testID="filter-waiting" /></>)}
    {hasActiveFilters(filters) ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("filters.activeCount", { count: active.length })}</Text> : null}
  </View>;
}

/** First-run guide: three steps, skippable. Actions are optional so the caller wires whatever entries exist. */
export function WelcomeGuide({ theme, open, onClose, onOpenLibrary, onOpenRoles, onNewTask }: {
  theme: PluginTheme; open: boolean; onClose(): void;
  onOpenLibrary?: () => void; onOpenRoles?: () => void; onNewTask?: () => void;
}) {
  const { colors } = theme;
  const step = (number: number, title: string, body: string, actions: ReactNode) => <View key={number} testID={`guide-step-${number}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
    <View style={{ width: 22, height: 22, borderRadius: radius.full, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, "info", "soft") }}>
      <Text style={{ color: toneColor(theme, "info", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{number}</Text>
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{title}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{body}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>{actions}</View>
    </View>
  </View>;
  return <Sheet title={t("guide.title")} open={open} onClose={onClose}>
    <View testID="welcome-guide" style={{ gap: space.md }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{t("guide.subtitle")}</Text>
      {step(1, t("guide.step1Title"), t("guide.step1Body"),
        onOpenLibrary ? <Button theme={theme} label={t("guide.step1Action")} size="sm" onPress={onOpenLibrary} /> : null)}
      {step(2, t("guide.step2Title"), t("guide.step2Body"),
        onOpenRoles ? <Button theme={theme} label={t("guide.step2Action")} size="sm" onPress={onOpenRoles} /> : null)}
      {step(3, t("guide.step3Title"), t("guide.step3Body"),
        onNewTask ? <Button theme={theme} label={t("guide.step3Action")} icon="Plus" size="sm" variant="primary" onPress={onNewTask} /> : null)}
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Button theme={theme} label={t("guide.later")} onPress={onClose} />
      </View>
    </View>
  </Sheet>;
}

/** The global Space panel lives in its own file; re-exported here so every slice imports it from ui.tsx. */
export { SpacePanel } from "./space-panel";
