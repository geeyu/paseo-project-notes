import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import type { NeedsYouItem } from "../shared/space-checklist";
import { t } from "../shared/text";
import { NO_WRAP_LABEL, clampedPillLabel, control, fontSize, hairline, hoverable, iconSize, radius, space, toneColor, type Tone } from "./kit";
import { isWeb } from "./platform/capabilities";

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
        <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(titleCap), color: colors.foreground, fontSize: fontSize.meta, lineHeight: 16, fontWeight: "500" }}>{displayTitle}</Text>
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
