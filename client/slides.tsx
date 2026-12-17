import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { BoardItem } from "../shared/board";
import type { DesignStatus } from "../shared/launch";
import { Button, EmptyState, IconButton, fontSize, hairline, radius, space, toneColor } from "./kit";
import { DesignLine } from "./design";
import { KIND_LABELS, STATUS_LABELS, WORK_TYPE_LABELS, excerpt, workTypeOf } from "./ui";
import { buildSlidePages, clampSlideIndex, isArchivedItem, stepSlideIndex } from "./slides-model";

/** Full-screen presentation over the board's current filtered and sorted list; manual paging only. */
export function SlidesOverlay({ theme, open, scopeLabel, items, designs, poolNameOf, moduleNameOf, compact, onClose, onOpenDesign }: {
  theme: PluginTheme;
  open: boolean;
  scopeLabel: string;
  items: readonly BoardItem[];
  designs?: Readonly<Record<string, DesignStatus | null>>;
  poolNameOf?: (item: BoardItem) => string | null;
  moduleNameOf?: (item: BoardItem) => string | null;
  compact: boolean;
  onClose(): void;
  onOpenDesign?: (itemId: string) => void;
}) {
  const { colors } = theme;
  const pages = useMemo(() => buildSlidePages(items), [items]);
  const [index, setIndex] = useState(0);
  const safeIndex = clampSlideIndex(index, pages.length);
  const page = pages[safeIndex];
  const empty = items.length === 0;
  useEffect(() => { if (open) setIndex(0); }, [open]);
  useEffect(() => { if (safeIndex !== index) setIndex(safeIndex); }, [safeIndex, index]);
  useEffect(() => {
    if (!open || typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") { event.preventDefault(); onClose(); }
      else if (event.key === "ArrowRight" || event.key === "PageDown") { event.preventDefault(); setIndex(current => stepSlideIndex(current, pages.length, 1)); }
      else if (event.key === "ArrowLeft" || event.key === "PageUp") { event.preventDefault(); setIndex(current => stepSlideIndex(current, pages.length, -1)); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, pages.length, onClose]);
  if (!open) return null;
  const atStart = safeIndex <= 0, atEnd = safeIndex >= pages.length - 1;
  const stats = page?.kind === "overview" ? page.stats : null;
  const statCards = stats ? [
    { key: "total", label: t("slides.statTotal"), value: stats.total, color: colors.foreground },
    { key: "doing", label: t("slides.statDoing"), value: stats.doing, color: toneColor(theme, "info", "text") },
    { key: "todo", label: t("slides.statTodo"), value: stats.todo, color: colors.foregroundMuted },
    { key: "done", label: t("slides.statDone"), value: stats.done, color: toneColor(theme, "success", "text") },
    { key: "high", label: t("slides.statHigh"), value: stats.high, color: toneColor(theme, "danger", "text") },
  ] : [];
  const noteMeta = page?.kind === "note" ? (() => {
    const item = page.item;
    const chips: Array<{ key: string; label: string; tone?: "info" | "success" | "warning" | "violet" | "danger" }> = [];
    chips.push({ key: "kind", label: KIND_LABELS[item.kind] });
    if (item.kind === "task") {
      chips.push({ key: "status", label: STATUS_LABELS[item.status], tone: item.status === "done" ? "success" : item.status === "doing" ? "info" : undefined });
      chips.push({ key: "type", label: WORK_TYPE_LABELS[workTypeOf(item)], tone: workTypeOf(item) === "bug" ? "warning" : undefined });
    }
    if (item.priority === "high") chips.push({ key: "priority", label: t("slides.priorityHigh"), tone: "danger" });
    if (item.pinned) chips.push({ key: "pinned", label: t("slides.pinned"), tone: "violet" });
    if (item.deletedAt !== null) chips.push({ key: "trash", label: t("slides.trashed"), tone: "warning" });
    else if (isArchivedItem(item)) chips.push({ key: "archived", label: t("slides.archived"), tone: "success" });
    const pool = poolNameOf?.(item);
    if (pool) chips.push({ key: "pool", label: pool });
    const module = moduleNameOf?.(item);
    if (module) chips.push({ key: "module", label: module });
    return chips;
  })() : [];
  const bodyText = page?.kind === "note" ? excerpt(page.item.body) : "";
  const design = page?.kind === "note" ? designs?.[page.item.id] ?? null : null;
  return <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 40, backgroundColor: colors.surface0 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: compact ? space.md : space.lg, paddingVertical: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
      <Icon name="Presentation" size={16} color={colors.accent} />
      <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("slides.title")}</Text>
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{scopeLabel}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{t("slides.progress", { current: safeIndex + 1, total: pages.length })}</Text>
      {compact ? <IconButton theme={theme} icon="X" label={t("slides.exit")} onPress={onClose} /> : <Button theme={theme} label={t("slides.exit")} icon="X" size="sm" onPress={onClose} />}
    </View>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: compact ? space.md : space.xl }}>
      {empty ? <EmptyState theme={theme} icon="Presentation" tone="neutral" title={t("slides.emptyTitle")} message={t("slides.emptyMessage")}
        action={{ label: t("slides.exit"), icon: "X", onPress: onClose }} />
        : <View style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.lg, backgroundColor: colors.surface1,
          padding: compact ? space.lg : space.xl, gap: space.md, minHeight: compact ? undefined : 320, justifyContent: "center" }}>
          {page?.kind === "overview" ? <>
            <Text style={{ color: colors.accent, fontSize: fontSize.meta, fontWeight: "600", letterSpacing: 0.6, textTransform: "uppercase" }}>{t("slides.overviewKicker")}</Text>
            <Text style={{ color: colors.foreground, fontSize: compact ? fontSize.heading : 26, fontWeight: "700", lineHeight: compact ? 26 : 34 }}>{scopeLabel}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 20 }}>{t("slides.overviewHint")}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm, marginTop: space.sm }}>
              {statCards.map(card => <View key={card.key} style={{ flexGrow: 1, flexBasis: compact ? 104 : 140, minWidth: 96, borderWidth: hairline, borderColor: colors.border,
                borderRadius: radius.md, backgroundColor: colors.surface2, paddingHorizontal: space.md, paddingVertical: space.sm, gap: 2 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{card.label}</Text>
                <Text style={{ color: card.color, fontSize: 24, fontWeight: "700", fontVariant: ["tabular-nums"] }}>{card.value}</Text>
              </View>)}
            </View>
          </> : page?.kind === "note" ? <>
            <Text style={{ color: colors.accent, fontSize: fontSize.meta, fontWeight: "600", letterSpacing: 0.6 }}>{t("slides.taskKicker", { current: safeIndex, total: pages.length })}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
              {noteMeta.map(chip => <View key={chip.key} style={{ borderRadius: radius.full, paddingHorizontal: 8, paddingVertical: 2, borderWidth: hairline,
                borderColor: chip.tone ? toneColor(theme, chip.tone, "line") : colors.border, backgroundColor: chip.tone ? toneColor(theme, chip.tone, "soft") : colors.surface2 }}>
                <Text style={{ color: chip.tone ? toneColor(theme, chip.tone, "mark") : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{chip.label}</Text>
              </View>)}
            </View>
            <Text style={{ color: colors.foreground, fontSize: compact ? fontSize.heading : 24, fontWeight: "700", lineHeight: compact ? 26 : 33 }}>{page.item.title}</Text>
            {bodyText ? <Text numberOfLines={3} style={{ color: colors.foregroundMuted, fontSize: fontSize.content, lineHeight: 23 }}>{bodyText}</Text> : null}
            {page.item.tags?.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
              {page.item.tags.slice(0, 8).map(tag => <View key={tag} style={{ borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface2, paddingHorizontal: 6, paddingVertical: 1 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{tag}</Text>
              </View>)}
            </View> : null}
            {design ? <DesignLine theme={theme} status={design} onOpen={onOpenDesign ? () => onOpenDesign(page.item.id) : undefined} /> : null}
          </> : null}
        </View>}
    </ScrollView>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap", paddingHorizontal: compact ? space.md : space.lg, paddingVertical: space.sm,
      borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface1 }}>
      <Button theme={theme} label={t("slides.prev")} icon="ChevronLeft" size="sm" disabled={empty || atStart} onPress={() => setIndex(current => stepSlideIndex(current, pages.length, -1))} />
      <Button theme={theme} label={t("slides.next")} icon="ChevronRight" size="sm" disabled={empty || atEnd} onPress={() => setIndex(current => stepSlideIndex(current, pages.length, 1))} />
      {pages.length > 1 && pages.length <= 12 ? <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
        {pages.map((_, dot) => <Pressable key={dot} accessibilityRole="button" accessibilityLabel={t("slides.goTo", { page: dot + 1 })} accessibilityState={{ selected: dot === safeIndex }}
          onPress={() => setIndex(dot)} hitSlop={6}
          style={{ width: 9, height: 9, borderRadius: 5, borderWidth: hairline, borderColor: dot === safeIndex ? colors.accent : colors.border, backgroundColor: dot === safeIndex ? colors.accent : colors.surface0 }} />)}
      </View> : null}
      <View style={{ flex: 1 }} />
      {!compact ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("slides.keyboardHint")}</Text> : null}
    </View>
  </View>;
}
