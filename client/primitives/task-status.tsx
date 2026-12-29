import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import type { TaskStatus } from "../../shared/board";
import { t as translateKey } from "../../shared/i18n";
import { t, type MessageId } from "../../shared/text";
import { contrastForeground, control, fontSize, hairline, hoverable, iconSize, radius, toneColor, type Tone } from "../kit";

export type Status = TaskStatus;

/** Canonical status cycle: inbox -> todo -> doing -> done -> todo (reopening never drops back to inbox). */
export const TASK_STATUS_CYCLE: Record<Status, Status> = {
  inbox: "todo",
  todo: "doing",
  doing: "done",
  done: "todo",
};

const ALL_STATUSES: readonly Status[] = ["inbox", "todo", "doing", "done"];

const STATUS_FALLBACK_KEYS: Record<Status, MessageId> = {
  inbox: "boot.chatFooterInboxStatus",
  todo: "boot.chatFooterTodo",
  doing: "boot.chatFooterDoing",
  done: "boot.chatFooterDone",
};

const STATUS_TONES: Record<Status, Tone> = {
  inbox: "warning",
  todo: "neutral",
  doing: "info",
  done: "success",
};

/** Returns the next status in the canonical cycle (`done` reopens to `todo`). */
export function nextTaskStatus(status: Status): Status {
  return TASK_STATUS_CYCLE[status] ?? "todo";
}

/** Returns the canonical i18n message key for a task status. */
export function statusLabelKey(status: Status): string {
  switch (status) {
    case "inbox":
      return "status.inbox";
    case "doing":
      return "status.doing";
    case "done":
      return "status.done";
    default:
      return "status.todo";
  }
}

/** Resolves the localized display label for a task status, falling back cleanly to boot status copy if needed. */
export function statusLabel(status: Status): string {
  const key = statusLabelKey(status);
  const resolved = translateKey(key);
  return resolved !== key ? resolved : t(STATUS_FALLBACK_KEYS[status]);
}

/** Returns the semantic theme color token for a task status mark/indicator. */
export function statusColorToken(status: Status, theme: PluginTheme): string {
  if (status === "done") return toneColor(theme, "success", "mark");
  if (status === "doing") return toneColor(theme, "info", "mark");
  if (status === "inbox") return toneColor(theme, "warning", "mark");
  return theme.colors.foregroundMuted;
}

/**
 * Pure React Native status indicator glyph.
 * Renders as a non-interactive `<View>` unless `onPress` is provided, preventing nested `<button>` issues on web.
 * Keeps a crisp 28–32px visual footprint while expanding hitSlop to >= 44px for touch ergonomics.
 */
export function StatusGlyph({
  status,
  theme,
  size = 16,
  onPress,
  accessibilityLabel,
  disabled = false,
  testID,
  minTouchSize,
}: {
  status: Status;
  theme: PluginTheme;
  size?: number;
  onPress?: () => void;
  accessibilityLabel?: string;
  disabled?: boolean;
  testID?: string;
  minTouchSize?: number;
}): React.ReactElement {
  const color = statusColorToken(status, theme);
  const ring = Math.max(10, size - 2);
  const stroke = size >= 14 ? 1.5 : 1.25;
  const inner = Math.max(4, ring - 2 * stroke - 3);
  const disc: ViewStyle = {
    width: ring,
    height: ring,
    borderRadius: ring / 2,
    alignItems: "center",
    justifyContent: "center",
  };

  const glyph = (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
    >
      {status === "done" ? (
        <View style={[disc, { backgroundColor: color }]}>
          <Icon name="Check" size={Math.max(8, Math.round(ring * 0.72))} color={contrastForeground(color)} />
        </View>
      ) : status === "inbox" ? (
        <View style={[disc, { borderWidth: stroke, borderStyle: "dashed", borderColor: color }]}>
          <View
            style={{
              width: Math.max(3, Math.round(size * 0.24)),
              height: Math.max(3, Math.round(size * 0.24)),
              borderRadius: radius.full,
              backgroundColor: color,
              opacity: 0.85,
            }}
          />
        </View>
      ) : (
        <View style={[disc, { borderWidth: stroke, borderColor: color }]}>
          {status === "doing" ? (
            <View
              style={{
                width: inner / 2,
                height: inner,
                marginLeft: inner / 2,
                borderTopRightRadius: inner / 2,
                borderBottomRightRadius: inner / 2,
                backgroundColor: color,
              }}
            />
          ) : null}
        </View>
      )}
    </View>
  );

  if (!onPress) {
    return testID ? <View testID={testID}>{glyph}</View> : glyph;
  }

  const visual = Math.min(control.compactSm, Math.max(control.sm, minTouchSize ?? size + 12));
  const targetHit = Math.max(44, minTouchSize ?? 44);
  const slop = Math.max(6, Math.ceil((targetHit - visual) / 2));

  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? statusLabel(status)}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={slop}
      style={state => {
        const { pressed, hovered } = hoverable(state);
        return {
          minWidth: visual,
          minHeight: visual,
          width: visual,
          height: visual,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.full,
          backgroundColor: hovered || pressed ? theme.colors.surface2 : "transparent",
          opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
        };
      }}
    >
      {glyph}
    </Pressable>
  );
}

/**
 * Pure React Native segmented status switcher (zero nested pressables, wraps safely at 390px).
 * Uses refined 28–32px pill height with >= 44px touch hitSlop on compact viewports.
 */
export function StatusSegmented({
  value,
  theme,
  onChange,
  disabled = false,
  compact = false,
  statuses = ALL_STATUSES,
}: {
  value: Status;
  theme: PluginTheme;
  onChange: (next: Status) => void;
  disabled?: boolean;
  compact?: boolean;
  statuses?: readonly Status[];
}): React.ReactElement {
  const { colors } = theme;
  const visualHeight = compact ? control.compactSm : control.sm;
  const verticalSlop = Math.max(6, Math.ceil((44 - visualHeight) / 2));
  const hitSlop = { top: verticalSlop, bottom: verticalSlop, left: 6, right: 6 };

  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      {statuses.map(status => {
        const selected = value === status;
        const tone = STATUS_TONES[status];
        const label = statusLabel(status);
        const textColor = selected
          ? tone === "neutral"
            ? colors.foreground
            : toneColor(theme, tone, "text")
          : colors.foregroundMuted;
        const borderColor = selected
          ? tone === "neutral"
            ? colors.foregroundMuted
            : toneColor(theme, tone, "line")
          : colors.border;
        const backgroundColor = selected
          ? tone === "neutral"
            ? colors.surface2
            : toneColor(theme, tone, "soft")
          : colors.surface0;

        return (
          <Pressable
            key={status}
            accessibilityRole="tab"
            accessibilityLabel={label}
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            onPress={() => {
              if (!selected && !disabled) onChange(status);
            }}
            hitSlop={hitSlop}
            style={state => {
              const { pressed, hovered } = hoverable(state);
              return {
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                minHeight: visualHeight,
                paddingHorizontal: 10,
                borderRadius: radius.full,
                borderWidth: hairline,
                borderColor,
                backgroundColor: (pressed || hovered) && !selected ? colors.surface1 : backgroundColor,
                opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
              };
            }}
          >
            <StatusGlyph status={status} theme={theme} size={iconSize.md} />
            <Text
              numberOfLines={1}
              style={{
                color: textColor,
                fontSize: fontSize.meta,
                fontWeight: selected ? "600" : "400",
              }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
