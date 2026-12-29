import type { PluginTheme } from "@getpaseo/plugin";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { Pressable, Text, View } from "react-native";
import { clampedPillLabel, control, fontSize, radius, toneColor } from "../kit";
import { isWeb } from "../platform/capabilities";
import { StatusGlyph, type Status } from "./task-status";

export interface BreadcrumbNode {
  id: string;
  title: string;
  status?: Status;
}

type DisplaySegment =
  | { kind: "node"; node: BreadcrumbNode }
  | { kind: "ellipsis" };

function buildSegments(ancestors: readonly BreadcrumbNode[], maxVisible: number): DisplaySegment[] {
  const cap = Math.max(1, maxVisible);
  if (ancestors.length <= cap) {
    return ancestors.map(node => ({ kind: "node", node }));
  }
  if (cap === 1) {
    return [{ kind: "ellipsis" }, { kind: "node", node: ancestors[ancestors.length - 1]! }];
  }
  const tailCount = cap - 1;
  return [
    { kind: "node", node: ancestors[0]! },
    { kind: "ellipsis" },
    ...ancestors.slice(ancestors.length - tailCount).map(node => ({ kind: "node" as const, node })),
  ];
}

/**
 * Horizontal-safe ancestor breadcrumb trail (`A / ... / Parent / Current`).
 * Truncates deep chains gracefully without overflowing 390px mobile viewports.
 */
export function TaskBreadcrumbs({
  ancestors,
  currentTitle,
  theme,
  onSelect,
  compact = false,
  maxVisible,
  prefix,
  testIdPrefix,
}: {
  ancestors: readonly BreadcrumbNode[];
  currentTitle?: string;
  theme: PluginTheme;
  onSelect: (id: string) => void;
  compact?: boolean;
  maxVisible?: number;
  prefix?: React.ReactNode;
  testIdPrefix?: string;
}): React.ReactElement | null {
  if (ancestors.length === 0 && !currentTitle && !prefix) return null;

  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const visibleLimit = maxVisible ?? (compact ? 2 : 3);
  const segments = buildSegments(ancestors, visibleLimit);
  const crumbMaxWidth = compact ? 112 : 148;
  const currentMaxWidth = compact ? 140 : 180;
  const minTouch = compact ? control.compactSm : 24;
  const crumbHitSlop = compact ? { top: 6, bottom: 6, left: 6, right: 6 } : 6;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flex: 1, minWidth: 0, flexGrow: 1 }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 4 }}
    >
      {prefix ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>{prefix}</View> : null}

      {segments.map((seg, idx) => {
        const needsSep = Boolean(prefix) || idx > 0;
        if (seg.kind === "ellipsis") {
          return (
            <View key="breadcrumb-ellipsis" style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              {needsSep ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>/</Text> : null}
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, paddingHorizontal: 2 }}>…</Text>
            </View>
          );
        }
        const { node } = seg;
        return (
          <View key={node.id} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            {needsSep ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>/</Text> : null}
            <Pressable
              testID={testIdPrefix ? `${testIdPrefix}-${node.id}` : undefined}
              accessibilityRole="button"
              accessibilityLabel={node.title}
              onPress={() => onSelect(node.id)}
              hitSlop={crumbHitSlop}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                gap: 4,
                minHeight: minTouch,
                paddingHorizontal: compact ? 8 : 5,
                borderRadius: radius.sm,
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              {node.status ? <StatusGlyph status={node.status} theme={theme} size={12} /> : null}
              <Text
                numberOfLines={isWeb() ? undefined : 1}
                style={{
                  ...clampedPillLabel(crumbMaxWidth),
                  color: accentText,
                  fontSize: fontSize.meta,
                  fontWeight: "500",
                }}
              >
                {node.title}
              </Text>
            </Pressable>
          </View>
        );
      })}

      {currentTitle ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          {Boolean(prefix) || segments.length > 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>/</Text>
          ) : null}
          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: fontSize.meta,
              fontWeight: "600",
              maxWidth: currentMaxWidth,
            }}
          >
            {currentTitle}
          </Text>
        </View>
      ) : null}
    </ScrollView>
  );
}
