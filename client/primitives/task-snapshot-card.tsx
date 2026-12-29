import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { TaskSnapshot } from "../../shared/board";
import { formatAuthorityRefDisplay } from "../../shared/display-labels";
import { t } from "../../shared/text";
import { clampedPillLabel, control, fontSize, hairline, hoverable, iconSize, radius, relativeTime, space, toneColor } from "../kit";

export function isLocalPathRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed) return false;
  if (/^(https?:|viking:|design:|paseo:|mailto:)/i.test(trimmed)) return false;
  return trimmed.includes("/") || /\.[a-z0-9]{1,8}$/i.test(trimmed);
}

/**
 * Clean Notion-style engineering handover & AI telemetry card.
 * Renders `autoSummary`, `goal`, `branch`/`headCommit`, `completed`, `verified`, `nextSteps`, `pitfalls`,
 * and clickable `authorityRefs` chips using 100% React Native primitives.
 */
export function TaskSnapshotCard({
  snapshot,
  autoSummary,
  designTitles,
  theme,
  compact = false,
  onOpenRef,
  onOpenCommit,
  showHeader = true,
}: {
  snapshot: TaskSnapshot | null | undefined;
  autoSummary?: string | null;
  designTitles?: ReadonlyMap<string, string> | Record<string, string>;
  theme: PluginTheme;
  compact?: boolean;
  onOpenRef?: (ref: string) => void;
  onOpenCommit?: (sha: string) => void;
  showHeader?: boolean;
}): React.ReactElement | null {
  const summaryText = autoSummary?.trim() || "";
  const hasSnapshotContent = Boolean(
    snapshot && (
      snapshot.goal?.trim()
      || snapshot.branch
      || snapshot.headCommit
      || snapshot.completed?.length
      || snapshot.verified?.trim()
      || snapshot.nextSteps?.length
      || snapshot.pitfalls?.length
      || snapshot.authorityRefs?.length
    ),
  );
  if (!summaryText && !hasSnapshotContent) return null;

  const { colors } = theme;
  const chipHeight = compact ? control.compactSm : control.sm;
  const chipSlopV = Math.max(6, Math.ceil((44 - chipHeight) / 2));
  const chipHitSlop = { top: chipSlopV, bottom: chipSlopV, left: 6, right: 6 };
  const bodySize = compact ? fontSize.meta : fontSize.small;
  const lineHeight = compact ? 18 : 19;

  return (
    <View
      style={{
        padding: compact ? space.sm + 2 : space.md,
        gap: space.sm,
        borderRadius: radius.lg,
        borderWidth: hairline,
        borderColor: toneColor(theme, "accent", "line"),
        backgroundColor: colors.surface1,
      }}
    >
      {showHeader ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="Sparkles" size={iconSize.md} color={toneColor(theme, "accent", "mark")} />
          <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
            {t("peek.telemetryTitle")}
          </Text>
          {snapshot?.updatedAt ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {relativeTime(snapshot.updatedAt)}
            </Text>
          ) : null}
        </View>
      ) : null}

      {summaryText ? (
        <View
          style={{
            paddingHorizontal: space.sm + 2,
            paddingVertical: space.xs + 2,
            borderRadius: radius.md,
            backgroundColor: toneColor(theme, "accent", "soft"),
          }}
        >
          <Text selectable style={{ color: colors.foreground, fontSize: bodySize, lineHeight: lineHeight + 1, fontWeight: "500" }}>
            {summaryText}
          </Text>
        </View>
      ) : null}

      {snapshot?.goal?.trim() ? (
        <View style={{ gap: 2 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("cockpit.snapshotGoal")}
          </Text>
          <Text selectable style={{ color: colors.foreground, fontSize: bodySize, lineHeight }}>
            {snapshot.goal.trim()}
          </Text>
        </View>
      ) : null}

      {snapshot?.branch || snapshot?.headCommit ? (() => {
        const gitPillPadH = compact ? 10 : 8;
        return (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {snapshot.branch ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                  minHeight: chipHeight,
                  paddingHorizontal: gitPillPadH,
                  paddingVertical: 3,
                  borderRadius: radius.sm,
                  borderWidth: hairline,
                  borderColor: colors.border,
                  backgroundColor: colors.surface2,
                  maxWidth: "100%",
                }}
              >
                <Icon name="GitBranch" size={iconSize.sm} color={colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 16 }}>
                  {snapshot.branch}
                </Text>
              </View>
            ) : null}
            {snapshot.headCommit ? (
              onOpenCommit ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("peek.commitOpenDiff", { sha: snapshot.headCommit.slice(0, 7) })}
                  onPress={() => onOpenCommit(snapshot.headCommit!)}
                  hitSlop={chipHitSlop}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    return {
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 4,
                      minHeight: chipHeight,
                      paddingHorizontal: gitPillPadH,
                      paddingVertical: 3,
                      borderRadius: radius.sm,
                      borderWidth: hairline,
                      borderColor: toneColor(theme, "info", "line"),
                      backgroundColor: pressed || hovered ? colors.surface2 : toneColor(theme, "info", "soft"),
                    };
                  }}
                >
                  <Icon name="GitCommitHorizontal" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
                  <Text
                    style={{
                      color: toneColor(theme, "info", "text"),
                      fontSize: fontSize.meta,
                      lineHeight: 16,
                      fontWeight: "600",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {snapshot.headCommit.slice(0, 7)}
                  </Text>
                  <Icon name="ArrowUpRight" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
                </Pressable>
              ) : (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                    minHeight: chipHeight,
                    paddingHorizontal: gitPillPadH,
                    paddingVertical: 3,
                    borderRadius: radius.sm,
                    borderWidth: hairline,
                    borderColor: toneColor(theme, "info", "line"),
                    backgroundColor: toneColor(theme, "info", "soft"),
                  }}
                >
                  <Icon name="GitCommitHorizontal" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
                  <Text
                    style={{
                      color: toneColor(theme, "info", "text"),
                      fontSize: fontSize.meta,
                      lineHeight: 16,
                      fontWeight: "600",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {snapshot.headCommit.slice(0, 7)}
                  </Text>
                </View>
              )
            ) : null}
          </View>
        );
      })() : null}

      {snapshot?.completed?.length ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("detail.snapshotCompleted")}
          </Text>
          {snapshot.completed.map((entry, idx) => (
            <View key={`${idx}-${entry}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
              <Icon name="Check" size={iconSize.md} color={toneColor(theme, "success", "mark")} />
              <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: bodySize, lineHeight }}>
                {entry}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {snapshot?.verified?.trim() ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 6,
            paddingHorizontal: space.sm,
            paddingVertical: space.xs + 2,
            borderRadius: radius.md,
            backgroundColor: toneColor(theme, "success", "soft"),
            borderWidth: hairline,
            borderColor: toneColor(theme, "success", "line"),
          }}
        >
          <Icon name="ShieldCheck" size={iconSize.md} color={toneColor(theme, "success", "mark")} />
          <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: bodySize, lineHeight: lineHeight - 1 }}>
            {snapshot.verified.trim()}
          </Text>
        </View>
      ) : null}

      {snapshot?.nextSteps?.length ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("detail.snapshotNext")}
          </Text>
          {snapshot.nextSteps.map((step, idx) => (
            <View key={`${idx}-${step}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
              <Icon name="ArrowRight" size={iconSize.sm} color={toneColor(theme, "info", "mark")} />
              <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: bodySize, lineHeight }}>
                {step}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {snapshot?.pitfalls?.length ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("detail.snapshotPitfalls")}
          </Text>
          {snapshot.pitfalls.map((pitfall, idx) => (
            <Text key={`${idx}-${pitfall}`} selectable style={{ color: colors.foreground, fontSize: bodySize, lineHeight: lineHeight - 1 }}>
              {`• ${pitfall}`}
            </Text>
          ))}
        </View>
      ) : null}

      {snapshot?.authorityRefs?.length ? (
        <View style={{ gap: 4 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("detail.snapshotRefs")}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {snapshot.authorityRefs.map(ref => {
              const local = isLocalPathRef(ref);
              const displayRef = formatAuthorityRefDisplay(ref, { designTitles, designPrefix: t("boot.designLabel") });
              const chipInner = (
                <>
                  <Icon name={local ? "FileCode2" : "Link2"} size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
                  <Text
                    numberOfLines={Platform?.OS === "web" ? undefined : 1}
                    style={{ ...clampedPillLabel(compact ? 220 : 280), color: colors.foreground, fontSize: fontSize.meta }}
                  >
                    {displayRef}
                  </Text>
                </>
              );
              const baseStyle = {
                flexDirection: "row" as const,
                alignItems: "center" as const,
                flexShrink: 0,
                gap: 4,
                minHeight: chipHeight,
                maxWidth: "100%" as const,
                paddingHorizontal: compact ? 10 : 8,
                borderRadius: radius.sm,
                borderWidth: hairline,
                borderColor: colors.border,
              };
              if (!onOpenRef) {
                return (
                  <View key={ref} style={[baseStyle, { backgroundColor: colors.surface0 }]}>
                    {chipInner}
                  </View>
                );
              }
              return (
                <Pressable
                  key={ref}
                  accessibilityRole="button"
                  accessibilityLabel={local ? t("peek.openFileRef", { path: displayRef }) : displayRef}
                  onPress={() => onOpenRef(ref)}
                  hitSlop={chipHitSlop}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    return [baseStyle, { backgroundColor: pressed || hovered ? colors.surface2 : colors.surface0 }];
                  }}
                >
                  {chipInner}
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}
