import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { Fragment, createContext, useContext, useEffect, useId, useRef, useState, type ComponentType, type ReactElement, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, type DimensionValue, type FlatListProps, type StyleProp, type TextInput as NativeTextInput, type TextProps, type TextStyle, type ViewStyle } from "react-native";
import { addDefaults, currentLanguage, t } from "../shared/i18n";
import { kitTime, kitUi } from "../shared/locales/kit/zh-CN.json";
import {
  AdaptiveModalContext,
  Z_INDEX,
  keyboardAvoidingComponent,
  safeAreaComponent,
  useInsideNativeOverlayBoundary,
  useNativeOverlaySlot,
  type ZIndexLayer,
} from "./platform/overlay-portal";
import { control, fontSize, hairline, iconSize, radius, space } from "./tokens";
import {
  backdropColor,
  contrast,
  contrastForeground,
  hue,
  hueFor,
  isDarkTheme,
  isPaletteHue,
  toneColor,
  toneHues,
  withAlpha,
  type Hue,
  type Tone,
} from "./tone";

/**
 * Paseo-native UI kit. Every plugin in this collection carries an identical copy (plugins install
 * independently). The copies are generated from the collection's `kit/` directory: edit that source and sync,
 * never one plugin's copy.
 * Scales mirror the host app: 4-pt spacing, 12/13/14/16 type, 8 px control radius, 28/32 px controls,
 * regular-weight button text, one primary action per view. Surfaces, text and the primary button come from the
 * host theme; states and categories use the vivid palette below (`hue`, `toneColor`, `hueFor`).
 * Words come from `../shared/i18n` (`kitUi`, `kitTime`): the plugin's language once it binds one, else Chinese.
 */
addDefaults({ kitUi, kitTime });

export { space, fontSize, iconSize, radius, control, hairline } from "./tokens";
export {
  backdropColor,
  contrast,
  contrastForeground,
  hue,
  hueFor,
  isDarkTheme,
  toneColor,
  toneHues,
  withAlpha,
  type Hue,
  type Tone,
} from "./tone";
/** Web-safe single-line label for auto-width buttons/chips/tabs: avoids RNW's `numberOfLines` `max-width: 100%` collapse inside `<button>`. */
export const NO_WRAP_LABEL: TextStyle = Platform?.OS === "web"
  ? ({ whiteSpace: "nowrap", flexShrink: 0 } as unknown as TextStyle)
  : { flexShrink: 0 };
/** Single-line RN `Text` wrapper applying `numberOfLines={1}` + `NO_WRAP_LABEL` consistently across web and native. */
export function SingleLineText({ style, numberOfLines = 1, ...props }: TextProps) {
  return <Text {...props} numberOfLines={numberOfLines} style={[NO_WRAP_LABEL, style]} />;
}

/** Single-line clamped label inside auto-width `<button>` pills: caps at concrete px without collapsing to `...`. */
export function clampedPillLabel(maxWidth: number): TextStyle {
  return Platform?.OS === "web"
    ? ({ maxWidth, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flexShrink: 0 } as unknown as TextStyle)
    : { maxWidth, flexShrink: 1 };
}
/** Extends 28–32 px controls to a comfortable touch target without changing their look. */
const touchSlop = { top: 8, bottom: 8, left: 6, right: 6 };
/** Guarantees a >= 44x44px hit target around compact 32–36px visual controls without inflating their chrome. */
function compactTouchSlop(visualHeight: number, visualWidth?: number) {
  const vertical = Math.max(6, Math.ceil((44 - visualHeight) / 2));
  const horizontal = visualWidth !== undefined ? Math.max(6, Math.ceil((44 - visualWidth) / 2)) : 6;
  return { top: vertical, bottom: vertical, left: horizontal, right: horizontal };
}
/**
 * react-native-web ignores `accessibilityState`, so selected / pressed / expanded / busy never reach the DOM.
 * Pass the matching `aria-*` attribute next to it (React Native's types lack some of them, hence the cast).
 */
export const aria = (attributes: Record<string, boolean | string | undefined>): object =>
  Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined).map(([key, value]) => [`aria-${key}`, value]));

/** Attaches stable `data-dc-id` attributes on Web via RNW `dataSet`; returns an empty object on Native. */
export function dcProps(id: string): Record<string, unknown> {
  return Platform?.OS === "web" ? { dataSet: { dcId: id } } : {};
}

/** Surface visibility context: panels can broadcast hidden state so live loops/tickers pause automatically. */
export const SurfaceVisibilityContext = createContext(true);
export function useSurfaceVisible(): boolean {
  return useContext(SurfaceVisibilityContext);
}

const NOOP_SEPARATORS = { highlight() {}, unhighlight() {}, updateProps() {} };
function renderListSlot(slot: ReactElement | ComponentType<any> | null | undefined): ReactNode {
  if (!slot) return null;
  if (typeof slot === "function") {
    const Slot = slot;
    return <Slot />;
  }
  return slot;
}
function getHostFlatList(): typeof paseoUi.FlatList | undefined {
  try {
    const candidate = (paseoUi as { FlatList?: typeof paseoUi.FlatList }).FlatList;
    return typeof candidate === "function" || (typeof candidate === "object" && candidate !== null) ? candidate : undefined;
  } catch {
    return undefined;
  }
}
/** Uses Paseo's virtualized `FlatList` in production and falls back cleanly to `ScrollView` when partial test mocks omit `FlatList`. */
export function VirtualFlatList<Item>(props: FlatListProps<Item>): ReactElement {
  const HostFlatList = getHostFlatList();
  if (HostFlatList) return <HostFlatList {...props} />;
  const {
    data,
    renderItem,
    keyExtractor,
    ListHeaderComponent,
    ListEmptyComponent,
    ListFooterComponent,
    testID,
    style,
    contentContainerStyle,
    keyboardShouldPersistTaps,
    nestedScrollEnabled,
    showsVerticalScrollIndicator,
  } = props;
  const items = data ? Array.from(data) : [];
  return (
    <ScrollView
      testID={testID}
      style={style}
      contentContainerStyle={contentContainerStyle}
      keyboardShouldPersistTaps={keyboardShouldPersistTaps}
      nestedScrollEnabled={nestedScrollEnabled}
      showsVerticalScrollIndicator={showsVerticalScrollIndicator}
    >
      {renderListSlot(ListHeaderComponent)}
      {items.length > 0
        ? items.map((item, index) => (
            <Fragment key={keyExtractor ? keyExtractor(item, index) : String(index)}>
              {renderItem ? renderItem({ item, index, separators: NOOP_SEPARATORS }) : null}
            </Fragment>
          ))
        : renderListSlot(ListEmptyComponent)}
      {renderListSlot(ListFooterComponent)}
    </ScrollView>
  );
}

/** Cross-platform shadow/elevation tokens; web `boxShadow` is strictly gated on `Platform.OS === "web"`. */
export function elevationStyle(level: "sm" | "md" | "lg", theme: PluginTheme): ViewStyle {
  const dark = isDarkTheme(theme);
  if (Platform?.OS === "web") {
    if (level === "sm") {
      return {
        boxShadow: dark ? "0px 1px 3px rgba(0, 0, 0, 0.28)" : "0px 1px 3px rgba(15, 23, 42, 0.08)",
      } as ViewStyle;
    }
    if (level === "md") {
      return {
        boxShadow: dark ? "0px 8px 24px rgba(0, 0, 0, 0.36)" : "0px 8px 24px rgba(15, 23, 42, 0.14)",
      } as ViewStyle;
    }
    return {
      boxShadow: dark ? "0px 20px 56px rgba(0, 0, 0, 0.44)" : "0px 20px 56px rgba(15, 23, 42, 0.24)",
    } as ViewStyle;
  }
  if (level === "sm") {
    return {
      shadowColor: "#000000",
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: dark ? 0.28 : 0.08,
      shadowRadius: 2,
      elevation: 2,
    };
  }
  if (level === "md") {
    return {
      shadowColor: "#000000",
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: dark ? 0.36 : 0.14,
      shadowRadius: 10,
      elevation: 6,
    };
  }
  return {
    shadowColor: "#000000",
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: dark ? 0.44 : 0.22,
    shadowRadius: 24,
    elevation: 14,
  };
}

/** Unified single-layer subtle elevation for cards on web; no-op on native. */
export function cardElevation(theme: PluginTheme, hovered = false): ViewStyle {
  if (Platform?.OS !== "web") return {};
  const dark = isDarkTheme(theme);
  return {
    boxShadow: dark
      ? (hovered ? "0 6px 18px rgba(0, 0, 0, 0.34)" : "0 1px 2px rgba(0, 0, 0, 0.22)")
      : (hovered ? "0 6px 16px rgba(15, 23, 42, 0.08)" : "0 1px 2px rgba(15, 23, 42, 0.05)"),
  } as ViewStyle;
}
/** Formats unknown thrown values into a human-readable message with an optional fallback. */
export function errorMessage(error: unknown, fallback = ""): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object" && "message" in error) {
    const raw = (error as { message?: unknown }).message;
    if (typeof raw === "string" && raw.trim()) return raw;
  }
  if (fallback) return fallback;
  return error === null || error === undefined ? "" : String(error);
}

/**
 * Linear gradient background. Native (new architecture) uses `experimental_backgroundImage`, web a CSS `backgroundImage`.
 * `stops` are palette hues or colours; `alpha` fades hue stops. An opaque gradient keeps its first stop as the
 * `backgroundColor` fallback; a translucent wash falls back to transparent (a solid first stop would tint the whole
 * view wherever the image does not draw). `fallback` overrides either choice.
 */
export function gradient(theme: PluginTheme, stops: readonly (Hue | string)[], options: { angle?: number; alpha?: number; fallback?: string } = {}): ViewStyle {
  const colors = stops.map(stop => { const color = isPaletteHue(stop) ? hue(theme, stop) : stop; return options.alpha === undefined ? color : withAlpha(color, options.alpha); });
  const css = `linear-gradient(${options.angle ?? 135}deg, ${colors.join(", ")})`;
  const translucent = colors.some(color => /^#[0-9a-f]{8}$/i.test(color) && !/ff$/i.test(color) || color === "transparent");
  const fallback = options.fallback ?? (translucent ? "transparent" : colors[0]);
  return { backgroundColor: fallback, ...(Platform.OS === "web" ? { backgroundImage: css } : { experimental_backgroundImage: css }) } as ViewStyle;
}
/** Soft coloured glow around a mark or card (dark themes glow more). */
export function glow(theme: PluginTheme, color: string, radius = 14): ViewStyle {
  const opacity = isDarkTheme(theme) ? 0.45 : 0.3;
  if (Platform?.OS === "web") {
    return { boxShadow: `0px 0px ${radius}px ${withAlpha(color, opacity)}` } as ViewStyle;
  }
  return {
    shadowColor: color,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: opacity,
    shadowRadius: radius,
    elevation: Math.max(2, Math.round(radius / 3)),
  };
}

type Interaction = { pressed: boolean; hovered?: boolean };
export function hoverable(state: unknown): { pressed: boolean; hovered?: boolean } {
  return state as Interaction;
}

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
/** `grow` fills the free space of a row from the label's own width; a basis of 0 would collapse it inside a column on native. */
export function Button({ theme, label, icon, onPress, variant = "secondary", size = "md", compact = false, disabled = false, busy = false, grow = false, tone, accessibilityLabel, testID }: {
  theme: PluginTheme; label: string; icon?: string; onPress: () => void; variant?: ButtonVariant; size?: "sm" | "md" | "lg"; compact?: boolean;
  disabled?: boolean; busy?: boolean; grow?: boolean; accessibilityLabel?: string; testID?: string;
  /** Colors a secondary/ghost button (tinted ground, colored label) — e.g. 跳过评审 amber, 合并 green. */ tone?: Tone;
}) {
  const { colors } = theme;
  const tint = variant === "danger" ? "danger" as const : tone && tone !== "neutral" && variant !== "primary" ? tone : null;
  const background = variant === "primary" ? colors.accent : tint ? toneColor(theme, tint, "soft") : variant === "secondary" ? colors.surface2 : "transparent";
  const foreground = variant === "primary" ? colors.accentForeground : tint ? toneColor(theme, tint, "text") : variant === "ghost" ? colors.foregroundMuted : colors.foreground;
  const inactive = disabled || busy;
  const height = compact
    ? (size === "sm" ? control.compactSm : size === "lg" ? control.compactLg : control.compactMd)
    : (size === "sm" ? control.sm : size === "lg" ? control.lg : control.md);
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} accessibilityState={{ disabled: inactive, busy }} {...aria({ busy: busy || undefined })} disabled={inactive} onPress={onPress} hitSlop={compact ? compactTouchSlop(height) : touchSlop}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return [{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.xs + 2, minHeight: height, paddingHorizontal: size === "sm" ? 10 : size === "lg" ? space.lg : space.md, borderRadius: radius.md, backgroundColor: background, borderWidth: tint ? hairline : 0, borderColor: tint ? toneColor(theme, tint, "line") : colors.border, opacity: disabled ? 0.45 : pressed ? 0.8 : 1 },
        hovered && !inactive && variant !== "primary" && !tint ? { backgroundColor: variant === "secondary" ? colors.surface2 : colors.surface1 } : null,
        grow ? { flexGrow: 1, flexShrink: 1, minWidth: 0 } : { flexShrink: 0 }];
    }}>
    {busy ? <ActivityIndicator size="small" color={foreground} /> : icon ? <Icon name={icon} size={size === "sm" ? iconSize.md : iconSize.lg} color={foreground} /> : null}
    {grow
      ? <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: foreground, fontSize: size === "sm" ? fontSize.small : fontSize.body, fontWeight: size === "lg" ? "600" : variant === "primary" ? "500" : "400" }}>{label}</Text>
      : <Text style={{ ...NO_WRAP_LABEL, color: foreground, fontSize: size === "sm" ? fontSize.small : fontSize.body, fontWeight: size === "lg" ? "600" : variant === "primary" ? "500" : "400" }}>{label}</Text>}
  </Pressable>;
}

/** Square icon-only button; `label` is required for screen readers and tooltips. Passing `active` makes it a toggle. */
export function IconButton({ theme, icon, label, onPress, active, disabled = false, tone, size = "md", compact = false, badge, testID }: {
  theme: PluginTheme; icon: string; label: string; onPress: () => void; active?: boolean; disabled?: boolean; tone?: Tone; size?: "sm" | "md"; compact?: boolean; badge?: boolean; testID?: string;
}) {
  const { colors } = theme;
  const edge = compact
    ? (size === "sm" ? control.compactSm : control.compactMd)
    : (size === "sm" ? control.sm : control.md);
  const on = active ?? false;
  const color = tone ? toneColor(theme, tone) : on ? colors.foreground : colors.foregroundMuted;
  return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled, selected: on }} {...aria({ pressed: active })} disabled={disabled} onPress={onPress} hitSlop={compact ? compactTouchSlop(edge, edge) : touchSlop}
    style={state => {
      const { pressed, hovered } = hoverable(state);
      return { width: edge, height: edge, flexShrink: 0, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: on ? colors.surface2 : hovered || pressed ? colors.surface1 : "transparent", opacity: disabled ? 0.4 : pressed ? 0.8 : 1 };
    }}>
    <Icon name={icon} size={size === "sm" ? iconSize.md : iconSize.lg} color={color} />
    {badge ? <View style={{ position: "absolute", top: 5, right: 5, width: 7, height: 7, borderRadius: 4, backgroundColor: toneColor(theme, "accent", "mark"), borderWidth: 1.5, borderColor: colors.surface0 }} /> : null}
  </Pressable>;
}

/** The single top bar of a surface or pane. Never repeat the host title here; put context and actions in it. */
export function Toolbar({ theme, children, border = true, style }: { theme: PluginTheme; children: ReactNode; border?: boolean; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 48, paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: border ? hairline : 0, borderBottomColor: theme.colors.border }, style]}>{children}</View>;
}
export const Spacer = () => <View style={{ flex: 1 }} />;

/** Horizontally scrolling row of chips (filters, scopes); never wraps into several lines on phones. */
export function ChipBar({ children, border = false, theme }: { children: ReactNode; border?: boolean; theme?: PluginTheme }) {
  return <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, flexShrink: 0, ...(border && theme ? { borderBottomWidth: hairline, borderBottomColor: theme.colors.border } : {}) }}
    contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm }}>{children}</ScrollView>;
}

export type Option<Value extends string> = { value: Value; label: string; count?: number; icon?: string; tone?: Tone };
/** 2–4 mutually exclusive views of the same content. */
export function Segmented<Value extends string>({ theme, value, options, onChange, size = "md", compact = false, accessibilityLabel }: {
  theme: PluginTheme; value: Value; options: readonly Option<Value>[]; onChange: (value: Value) => void; size?: "sm" | "md"; compact?: boolean; accessibilityLabel?: string;
}) {
  const { colors } = theme;
  const tabHeight = compact
    ? (size === "sm" ? control.compactSm : control.compactMd) - 2 * space.xxs
    : (size === "sm" ? 24 : control.md - 2 * space.xxs);
  const tabSlop = compact ? compactTouchSlop(tabHeight) : { top: 6, bottom: 6 };
  return <View accessibilityRole="tablist" accessibilityLabel={accessibilityLabel} style={{ flexDirection: "row", alignSelf: "flex-start", flexShrink: 0, padding: space.xxs, gap: space.xxs, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
    {options.map(option => {
      const selected = option.value === value;
      return <Pressable key={option.value} accessibilityRole="tab" accessibilityLabel={option.label} accessibilityState={{ selected }} aria-selected={selected} onPress={() => onChange(option.value)} hitSlop={tabSlop}
        style={state => ({ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs + 1, minHeight: tabHeight, paddingHorizontal: size === "sm" ? space.sm : 10, borderRadius: radius.sm, backgroundColor: selected ? colors.surface0 : hoverable(state).hovered ? colors.surface1 : "transparent", borderWidth: selected ? hairline : 0, borderColor: colors.border })}>
        {option.icon ? <Icon name={option.icon} size={iconSize.md} color={option.tone ? toneColor(theme, option.tone, "mark") : selected ? colors.foreground : colors.foregroundMuted} /> : null}
        <Text style={{ ...NO_WRAP_LABEL, color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "500" : "400" }}>{option.label}</Text>
        {option.count !== undefined ? <Text style={{ ...NO_WRAP_LABEL, color: option.tone && option.count ? toneColor(theme, option.tone) : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: option.tone && option.count ? "600" : "400", fontVariant: ["tabular-nums"] }}>{option.count}</Text> : null}
      </Pressable>;
    })}
  </View>;
}

/** Section tabs inside a detail pane (讨论 / 文件 / 检查 …). */
export function Tabs<Value extends string>({ theme, value, options, onChange }: { theme: PluginTheme; value: Value; options: readonly Option<Value>[]; onChange: (value: Value) => void }) {
  const { colors } = theme;
  return <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: space.lg, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
    {options.map(option => {
      const selected = option.value === value;
      return <Pressable key={option.value} accessibilityRole="tab" accessibilityLabel={option.count === undefined ? option.label : `${option.label} ${option.count}`} accessibilityState={{ selected }} aria-selected={selected} onPress={() => onChange(option.value)}
        style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs + 1, minHeight: 40, marginBottom: -hairline, borderBottomWidth: 2, borderBottomColor: selected ? option.tone ? toneColor(theme, option.tone, "mark") : colors.foreground : "transparent" }}>
        {option.icon ? <Icon name={option.icon} size={14} color={option.tone ? toneColor(theme, option.tone, "mark") : selected ? colors.foreground : colors.foregroundMuted} /> : null}
        <Text style={{ ...NO_WRAP_LABEL, color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.body, fontWeight: selected ? "500" : "400" }}>{option.label}</Text>
        {option.count !== undefined ? <Text style={{ ...NO_WRAP_LABEL, color: option.tone && option.count ? toneColor(theme, option.tone) : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: option.tone && option.count ? "600" : "400", fontVariant: ["tabular-nums"] }}>{option.count}</Text> : null}
      </Pressable>;
    })}
  </View>;
}

/** Filter / quick-scope pill. With `onRemove` it becomes an applied-filter token. */
export function Chip({ theme, label, icon, count, tone, selected = false, compact = false, onPress, onRemove, testID }: {
  theme: PluginTheme; label: string; icon?: string; count?: number; tone?: Tone; selected?: boolean; compact?: boolean; onPress?: () => void; onRemove?: () => void; testID?: string;
}) {
  const { colors } = theme, color = tone ? toneColor(theme, tone, "mark") : selected ? colors.foreground : colors.foregroundMuted;
  const pillHeight = compact ? control.compactSm : control.sm;
  const pillSlop = compact ? compactTouchSlop(pillHeight) : { top: 6, bottom: 6 };
  const body = <>
    {tone && !icon ? <StatusDot theme={theme} tone={tone} size={7} /> : icon ? <Icon name={icon} size={13} color={color} /> : null}
    <Text style={{ ...NO_WRAP_LABEL, color: selected || tone ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: selected ? "500" : "400" }}>{label}</Text>
    {count !== undefined ? <Text style={{ ...NO_WRAP_LABEL, color: tone && tone !== "neutral" && count ? toneColor(theme, tone) : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: tone && count ? "600" : "400", fontVariant: ["tabular-nums"] }}>{count}</Text> : null}
  </>;
  const remove = onRemove ? <Pressable accessibilityRole="button" accessibilityLabel={t("kitUi.remove", { label })} onPress={onRemove} hitSlop={compact ? 16 : 8} style={{ flexShrink: 0 }}><Icon name="X" size={iconSize.sm} color={colors.foregroundMuted} /></Pressable> : null;
  const tinted = tone && tone !== "neutral";
  const style = (hovered = false): ViewStyle => ({ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs + 1, minHeight: pillHeight, paddingHorizontal: 10, borderRadius: radius.full, borderWidth: hairline,
    borderColor: selected ? tinted ? toneColor(theme, tone, "mark") : colors.foregroundMuted : tinted ? toneColor(theme, tone, "line") : colors.border,
    backgroundColor: selected ? tinted ? toneColor(theme, tone, "soft") : colors.surface2 : hovered ? colors.surface1 : "transparent" });
  const pressLabel = count === undefined ? label : `${label} ${count}`;
  if (!onPress) return <View testID={testID} style={style()}>{body}{remove}</View>;
  if (!remove) return <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={pressLabel} accessibilityState={{ selected }} {...aria({ pressed: selected })} onPress={onPress} hitSlop={pillSlop} style={state => [style(hoverable(state).hovered), { opacity: hoverable(state).pressed ? 0.8 : 1 }]}>{body}</Pressable>;
  // Both actions: two sibling buttons inside one pill, so the web never renders a <button> inside a <button>.
  return <View testID={testID} style={[style(), { paddingHorizontal: 0, gap: 0 }]}>
    <Pressable accessibilityRole="button" accessibilityLabel={pressLabel} accessibilityState={{ selected }} {...aria({ pressed: selected })} onPress={onPress} hitSlop={pillSlop}
      style={state => ({ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs + 1, minHeight: pillHeight, paddingLeft: 10, paddingRight: space.xs, opacity: hoverable(state).pressed ? 0.8 : 1 })}>{body}</Pressable>
    <View style={{ paddingRight: 10, flexShrink: 0 }}>{remove}</View>
  </View>;
}

/** Small label: state, count or category, on a ground tinted with its tone (`solid` for the loudest ones). */
export function Badge({ theme, label, tone = "neutral", icon, solid = false, maxWidth }: { theme: PluginTheme; label: string; tone?: Tone; icon?: string; solid?: boolean; maxWidth?: DimensionValue }) {
  const loud = solid && tone !== "neutral";
  const loudBackground = loud ? toneColor(theme, tone, "mark") : null;
  const loudForeground = loudBackground ? contrastForeground(loudBackground) : null;
  const color = loudForeground ?? toneColor(theme, tone);
  const textColor = tone === "neutral" ? theme.colors.foregroundMuted : color;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, alignSelf: "flex-start", flexShrink: 0, minHeight: 20, paddingHorizontal: space.xs + 2, borderRadius: radius.sm - 2, backgroundColor: loudBackground ?? toneColor(theme, tone, "soft"), ...(maxWidth !== undefined ? { maxWidth } : {}) }}>
    {icon ? <Icon name={icon} size={iconSize.sm} color={loud ? color : toneColor(theme, tone, "mark")} /> : null}
    {maxWidth !== undefined
      ? <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: textColor, fontSize: fontSize.meta, fontWeight: "500" }}>{label}</Text>
      : <Text style={{ ...NO_WRAP_LABEL, color: textColor, fontSize: fontSize.meta, fontWeight: "500" }}>{label}</Text>}
  </View>;
}

export function StatusDot({ theme, tone, size = 8 }: { theme: PluginTheme; tone: Tone; size?: number }) {
  return <View accessibilityElementsHidden importantForAccessibility="no" style={{ width: size, height: size, flexShrink: 0, borderRadius: size / 2, backgroundColor: tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, tone, "mark"), opacity: tone === "neutral" ? 0.6 : 1 }} />;
}

/** Colored initial for a project / repository / workspace; the color is stable per name (`hueFor`). */
export function ProjectMark({ theme, name, size = 18 }: { theme: PluginTheme; name: string; size?: number }) {
  const initial = Array.from(name.trim().replace(/^[^\p{L}\p{N}]+/u, ""))[0]?.toUpperCase() ?? "#";
  return <View accessibilityElementsHidden importantForAccessibility="no" style={{ width: size, height: size, flexShrink: 0, borderRadius: Math.round(size * 0.3), alignItems: "center", justifyContent: "center", backgroundColor: hue(theme, hueFor(name)) }}>
    <Text style={{ color: "#ffffff", fontSize: Math.round(size * 0.6), lineHeight: size, fontWeight: "600", textAlign: "center" }}>{initial}</Text>
  </View>;
}

/** Group header inside a list. Collapsible when `open`/`onToggle` are given. */
export function SectionHeader({ theme, title, count, action, open, onToggle, icon, tone }: { theme: PluginTheme; title: string; count?: number; action?: ReactNode; open?: boolean; onToggle?: () => void; icon?: string; tone?: Tone }) {
  const { colors } = theme;
  const tinted = tone && tone !== "neutral" ? toneColor(theme, tone) : null;
  const label = <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flex: 1, minWidth: 0 }}>
    {onToggle ? <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} /> : null}
    {icon ? <Icon name={icon} size={13} color={tone ? toneColor(theme, tone, "mark") : colors.foregroundMuted} /> : null}
    <Text style={{ flexShrink: 1, minWidth: 0, color: tinted ?? colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: tinted ? "600" : "500" }}>{title}</Text>
    {count !== undefined ? <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"], opacity: 0.8 }}>{count}</Text> : null}
  </View>;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 32, paddingHorizontal: space.md, paddingTop: space.sm }}>
    {onToggle ? <Pressable accessibilityRole="button" accessibilityLabel={t(open ? "kitUi.collapse" : "kitUi.expand", { title })} accessibilityState={{ expanded: open }} {...aria({ expanded: open })} onPress={onToggle} style={{ flex: 1, minWidth: 0 }}>{label}</Pressable> : label}
    {action}
  </View>;
}

/** One-line inline message. Use for errors and states that need a decision; prefer toasts for confirmations. */
export function Banner({ theme, tone = "neutral", message, icon, action, onDismiss }: {
  theme: PluginTheme; tone?: Tone; message: string; icon?: string; action?: { label: string; onPress: () => void }; onDismiss?: () => void;
}) {
  const { colors } = theme, color = toneColor(theme, tone);
  // Message text stays foreground: red text on a red-tinted ground falls under 4.5:1 on dark themes.
  const glyph = icon ?? (tone === "danger" ? "CircleAlert" : tone === "warning" ? "TriangleAlert" : tone === "success" ? "CircleCheck" : "Info");
  const tinted = tone !== "neutral";
  return <View accessibilityRole={tone === "danger" ? "alert" : undefined} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.sm, paddingLeft: space.md, paddingRight: action || onDismiss ? space.xs : space.md, borderRadius: radius.md, backgroundColor: tinted ? toneColor(theme, tone, "soft") : colors.surface1, borderWidth: hairline, borderColor: tinted ? toneColor(theme, tone, "line") : colors.border }}>
    <Icon name={glyph} size={16} color={tinted ? toneColor(theme, tone, "mark") : color} />
    <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19, fontWeight: tone === "danger" ? "500" : "400" }}>{message}</Text>
    {action ? <Button theme={theme} label={action.label} size="sm" variant="ghost" onPress={action.onPress} /> : null}
    {onDismiss ? <IconButton theme={theme} icon="X" label={t("kitUi.dismiss")} size="sm" onPress={onDismiss} /> : null}
  </View>;
}

export function EmptyState({ theme, icon, title, message, action, tone = "info" }: { theme: PluginTheme; icon: string; title: string; message?: string; action?: { label: string; onPress: () => void; icon?: string }; tone?: Tone }) {
  const { colors } = theme;
  return <View style={{ alignItems: "center", justifyContent: "center", gap: space.sm, paddingHorizontal: space.xl, paddingVertical: 40 }}>
    <View style={{ width: 44, height: 44, borderRadius: radius.lg, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, tone, "soft"), marginBottom: space.xs }}><Icon name={icon} size={22} color={tone === "neutral" ? colors.foregroundMuted : toneColor(theme, tone, "mark")} /></View>
    <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500", textAlign: "center" }}>{title}</Text>
    {message ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19, textAlign: "center", maxWidth: 300 }}>{message}</Text> : null}
    {action ? <View style={{ marginTop: space.xs }}><Button theme={theme} label={action.label} icon={action.icon} size="sm" onPress={action.onPress} /></View> : null}
  </View>;
}

/** First-load placeholder shaped like `Row`s. Background refreshes must not show it. */
export function Skeleton({ theme, rows = 4 }: { theme: PluginTheme; rows?: number }) {
  const bar = (width: `${number}%`, height: number) => <View style={{ width, height, borderRadius: 4, backgroundColor: theme.colors.surface2 }} />;
  return <View accessibilityRole="progressbar" accessibilityLabel={t("kitUi.loading")} style={{ gap: space.xs, paddingVertical: space.xs }}>
    {Array.from({ length: rows }, (_, index) => <View key={index} style={{ flexDirection: "row", gap: 10, paddingVertical: 10, paddingHorizontal: space.md, opacity: 1 - index * 0.15 }}>
      <View style={{ width: 8, height: 8, marginTop: 6, borderRadius: 4, backgroundColor: theme.colors.surface2 }} />
      <View style={{ flex: 1, gap: 7 }}>{bar(`${88 - (index % 3) * 14}%`, 12)}{bar(`${46 + (index % 2) * 12}%`, 9)}</View>
    </View>)}
  </View>;
}

/** Quiet sync state for toolbars: a dot plus optional short label ("同步中", "3 分钟前"). */
export function SyncStatus({ theme, state, label }: { theme: PluginTheme; state: "live" | "syncing" | "stale" | "error"; label?: string }) {
  const tone: Tone = state === "live" ? "success" : state === "error" ? "danger" : state === "stale" ? "warning" : "neutral";
  const spoken = label ?? t(state === "live" ? "kitUi.syncLive" : state === "syncing" ? "kitUi.syncSyncing" : state === "stale" ? "kitUi.syncStale" : "kitUi.syncError");
  return <View accessibilityLabel={spoken} style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: space.xs + 2 }}>
    {state === "syncing" ? <ActivityIndicator size="small" color={theme.colors.foregroundMuted} /> : <StatusDot theme={theme} tone={tone} size={6} />}
    {label ? <Text style={{ ...NO_WRAP_LABEL, color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{label}</Text> : null}
  </View>;
}

/**
 * Autofocus once the host sheet has finished opening (about 300 ms): focusing during the opening animation makes
 * web scroll the half-laid-out form, and on phones the keyboard pushes a sheet that is still moving.
 */
/**
 * Text a person is typing belongs to the native field, not to a controlled `value`: a round trip through React state
 * destroys CJK composition and makes fast typing wait for a parent render. External rewrites are pushed into the field.
 */
export function useOwnedText(value: string, onChangeText: (value: string) => void, autoFocus = false) {
  const input = useRef<NativeTextInput>(null);
  const typed = useRef(value), incoming = useRef(value);
  const [seed, setSeed] = useState(value);
  const [generation, setGeneration] = useState(0);
  const onType = (next: string) => { typed.current = next; onChangeText(next); };
  useEffect(() => {
    if (value === incoming.current) return;
    incoming.current = value;
    if (value === typed.current) return;
    typed.current = value; setSeed(value);
    const node = input.current;
    if (node?.setNativeProps) node.setNativeProps({ text: value });
    else setGeneration(current => current + 1);
  }, [value]);
  useEffect(() => {
    if (!autoFocus) return;
    const timer = setTimeout(() => { if (!input.current?.isFocused?.()) input.current?.focus(); }, 350);
    return () => clearTimeout(timer);
  }, [autoFocus]);
  return { input, seed, generation, onType };
}

/** Always >= 16px on inputs to prevent iOS Safari/WebView auto-zoom on focus across desktop and 390px mobile. */
function inputFontSize(): number {
  return 16;
}

/** 内联输入：原生输入框自持文本，宿主 TextInput 让键盘避让弹层。单行用于新建/重命名，多行用于正文。 */
export function InlineInput({ theme, value, onChangeText, placeholder, onSubmitEditing, autoFocus = false, maxLength, accessibilityLabel, minHeight = 34, maxHeight, multiline = false, style }: {
  theme: PluginTheme; value: string; onChangeText: (value: string) => void; placeholder?: string; onSubmitEditing?: () => void; autoFocus?: boolean;
  maxLength?: number; accessibilityLabel?: string; minHeight?: number; maxHeight?: number; multiline?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const { colors } = theme, { input, seed, generation, onType } = useOwnedText(value, onChangeText, autoFocus);
  return <TextInput key={generation} ref={input} accessibilityLabel={accessibilityLabel ?? placeholder} defaultValue={seed} onChangeText={onType} placeholder={placeholder} placeholderTextColor={colors.foregroundMuted}
    onSubmitEditing={onSubmitEditing} maxLength={maxLength} multiline={multiline}
    returnKeyType={multiline ? "default" : "done"} blurOnSubmit={!multiline} textAlignVertical={multiline ? "top" : undefined}
    style={[{ minHeight, maxHeight, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, color: colors.foreground, fontSize: inputFontSize() }, style]} />;
}

/** `grow` fills a row. It keeps the content-sized basis: `flex: 1` (basis 0) collapses the field's parent on native, so whatever follows overlaps it. */
export function SearchField({ theme, value, onChangeText, placeholder = t("kitUi.search"), onSubmit, autoFocus = false, accessibilityLabel, grow = true }: {
  theme: PluginTheme; value: string; onChangeText: (value: string) => void; placeholder?: string; onSubmit?: () => void; autoFocus?: boolean; accessibilityLabel?: string; grow?: boolean;
}) {
  const { colors } = theme, { input, seed, generation, onType } = useOwnedText(value, onChangeText, autoFocus);
  return <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: control.md, paddingLeft: 10, paddingRight: value ? space.xxs : 10, borderRadius: radius.md, backgroundColor: colors.surface2, ...(grow ? { flexGrow: 1, flexShrink: 1, minWidth: 0 } : {}) }}>
    <Icon name="Search" size={14} color={colors.foregroundMuted} />
    <TextInput key={generation} ref={input} accessibilityLabel={accessibilityLabel ?? placeholder} defaultValue={seed} onChangeText={onType} onSubmitEditing={onSubmit} placeholder={placeholder} placeholderTextColor={colors.foregroundMuted}
      autoCapitalize="none" autoCorrect={false} returnKeyType="search" style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: inputFontSize(), paddingVertical: 6 }} />
    {value ? <IconButton theme={theme} icon="X" label={t("kitUi.clearSearch")} size="sm" onPress={() => onChangeText("")} /> : null}
  </View>;
}

export function TextField({ theme, label, value, onChangeText, placeholder, multiline = false, minHeight, maxLength, autoFocus = false, editable = true, hint }: {
  theme: PluginTheme; label: string; value: string; onChangeText: (value: string) => void; placeholder?: string; multiline?: boolean; minHeight?: number; maxLength?: number; autoFocus?: boolean; editable?: boolean; hint?: string;
}) {
  const { colors } = theme, { input, seed, generation, onType } = useOwnedText(value, onChangeText, autoFocus && editable);
  return <View style={{ gap: space.xs + 2 }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{label}</Text>
    <TextInput key={generation} ref={input} accessibilityLabel={label} defaultValue={seed} onChangeText={onType} placeholder={placeholder} placeholderTextColor={colors.foregroundMuted} multiline={multiline} maxLength={maxLength} editable={editable}
      textAlignVertical={multiline ? "top" : "center"} style={{ color: colors.foreground, backgroundColor: colors.surface2, borderRadius: radius.md, minHeight: minHeight ?? (multiline ? 120 : 36), paddingHorizontal: space.md, paddingVertical: space.sm, fontSize: inputFontSize(), lineHeight: 20, opacity: editable ? 1 : 0.6 }} />
    {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{hint}</Text> : null}
  </View>;
}

export interface AdaptiveModalProps {
  theme: PluginTheme;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  scrollable?: boolean;
  layer?: ZIndexLayer;
  dismissible?: boolean;
  testID?: string;
  contentContainerStyle?: StyleProp<ViewStyle>;
  children: ReactNode;
}

/**
 * Cross-platform modal primitive:
 * - On Web or outside a `<NativeOverlayBoundary>`: delegates directly to Paseo's host `<Modal>`.
 * - On Native inside a `<NativeOverlayBoundary>`: renders an in-tree sheet via `useNativeOverlaySlot` so nested
 *   modals (`ActionMenu`, `ReparentPicker`, `FilePreviewDialog`, etc.) never stack UIKit `<Modal>` instances.
 */
const FILL_OVERLAY = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

export function AdaptiveModal({
  theme, title, open, onOpenChange, scrollable = true, layer = "CONFIRM", dismissible = true, testID, contentContainerStyle, children,
}: AdaptiveModalProps) {
  const slotId = useId();
  const useInTree = useInsideNativeOverlayBoundary();
  const { colors } = theme;
  const close = (next: boolean) => { if (next || dismissible) onOpenChange(next); };

  let sheetNode: ReactNode = null;
  if (open && useInTree) {
    const KAV = keyboardAvoidingComponent();
    const SafeContainer = safeAreaComponent();
    const kavProps = KAV !== View ? { behavior: Platform?.OS === "ios" ? ("padding" as const) : undefined } : {};
    sheetNode = (
      <KAV {...kavProps} style={{ ...FILL_OVERLAY, zIndex: Z_INDEX[layer] }}>
        <Pressable accessibilityRole="button" accessibilityLabel={t("kitUi.dismiss")} disabled={!dismissible} onPress={() => close(false)}
          style={{ ...FILL_OVERLAY, backgroundColor: backdropColor(theme) }} />
        <SafeContainer pointerEvents="box-none" style={{ flex: 1 }}>
          <View pointerEvents="box-none" style={{ flex: 1, justifyContent: "center", alignItems: "center", padding: space.lg }}>
            <View testID={testID} {...({ role: "dialog", "aria-modal": "true", "aria-label": title } as object)}
              style={{ maxWidth: 480, width: "100%", maxHeight: "86%", ...(scrollable === false ? { height: "80%" } : {}), borderRadius: radius.lg, backgroundColor: colors.surface0, borderWidth: hairline, borderColor: colors.border, overflow: "hidden", ...elevationStyle("lg", theme) }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 48, paddingLeft: space.lg, paddingRight: space.sm, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{title}</Text>
                <IconButton theme={theme} icon="X" compact disabled={!dismissible} label={t("kitUi.dismiss")} onPress={() => close(false)} />
              </View>
              <AdaptiveModalContext.Provider value={true}>
                {scrollable === false
                  ? <View style={[{ flex: 1, minHeight: 0 }, contentContainerStyle]}>{children}</View>
                  : <ScrollView nestedScrollEnabled keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, flexShrink: 1, minHeight: 0 }} contentContainerStyle={contentContainerStyle}>{children}</ScrollView>}
              </AdaptiveModalContext.Provider>
            </View>
          </View>
        </SafeContainer>
      </KAV>
    );
  }

  useNativeOverlaySlot(slotId, open && useInTree, layer, sheetNode, {
    onDismiss: () => { if (dismissible) onOpenChange(false); },
    dismissible,
  });
  if (!open || useInTree) return null;
  return (
    <Modal title={title} open={open} onOpenChange={close}>
      <Modal.Content scrollable={scrollable} contentContainerStyle={contentContainerStyle}>
        {testID ? <View testID={testID} style={scrollable === false ? { flex: 1, minHeight: 0 } : undefined}>{children}</View> : children}
      </Modal.Content>
    </Modal>
  );
}

export type MenuAction = { key: string; label: string; icon?: string; onPress: () => void; tone?: Tone; disabled?: boolean; hint?: string; section?: string; divider?: boolean };
/** Overflow ("···") actions. Keep frequent actions out of here — they belong in the toolbar. */
export function ActionMenu({ theme, title, open, onClose, actions }: { theme: PluginTheme; title: string; open: boolean; onClose: () => void; actions: readonly MenuAction[] }) {
  if (!open) return null;
  const { colors } = theme;
  return (
    <AdaptiveModal
      theme={theme}
      title={title}
      open={open}
      onOpenChange={next => { if (!next) onClose(); }}
      layer="POPOVER"
      contentContainerStyle={{ paddingHorizontal: space.sm, paddingVertical: space.sm, gap: 0 }}
    >
      {actions.map((action, index) => {
        const color = action.tone === "danger" ? toneColor(theme, "danger") : colors.foreground;
        const firstInSection = action.section !== actions[index - 1]?.section;
        const heading = action.section && firstInSection ? <View style={{ paddingHorizontal: space.md, paddingTop: index === 0 ? 0 : space.sm, paddingBottom: 2,
          marginTop: index === 0 ? 0 : space.xs, borderTopWidth: index === 0 ? 0 : hairline, borderTopColor: colors.border }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{action.section}</Text>
        </View> : null;
        const divider = action.divider && index > 0 ? <View style={{ height: hairline, backgroundColor: colors.border, marginVertical: space.xs }} /> : null;
        return <View key={action.key}>{divider}{heading}<Pressable accessibilityRole="button" accessibilityLabel={action.label} accessibilityState={{ disabled: !!action.disabled }} disabled={action.disabled} onPress={() => { onClose(); action.onPress(); }}
          style={state => ({ width: "100%", flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface1 : "transparent", opacity: action.disabled ? 0.45 : 1 })}>
          {action.icon ? <Icon name={action.icon} size={16} color={action.tone && action.tone !== "neutral" ? toneColor(theme, action.tone, "mark") : colors.foregroundMuted} /> : null}
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color, fontSize: fontSize.body }}>{action.label}</Text>
            {action.hint ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{action.hint}</Text> : null}
          </View>
        </Pressable></View>;
      })}
    </AdaptiveModal>
  );
}

export interface UndoToastProps {
  theme: PluginTheme;
  visible: boolean;
  message: string;
  undoLabel: string;
  onUndo: () => void | Promise<void>;
  onDismiss: () => void;
  busy?: boolean;
  /** Auto-dismiss timeout in milliseconds (defaults to 5000ms). */
  durationMs?: number;
  /** Change key to reset the timer when a newer undoable action replaces an active toast. */
  toastKey?: string | number;
  /** Bottom floating offset in px (defaults to space.lg). */
  bottomOffset?: number;
  testID?: string;
}

/**
 * Floating bottom soft-delete undo bar: auto-dismisses after 5s, clears/replaces timers cleanly,
 * uses >= 44px touch targets, and stays free of horizontal overflow on 390px viewports.
 */
export function UndoToast({
  theme,
  visible,
  message,
  undoLabel,
  onUndo,
  onDismiss,
  busy = false,
  durationMs = 5000,
  toastKey,
  bottomOffset = space.lg,
  testID = "undo-toast",
}: UndoToastProps) {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    clearTimer();
    if (!visible || busy || durationMs <= 0) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      onDismissRef.current();
    }, durationMs);
    return clearTimer;
  }, [visible, busy, durationMs, message, toastKey]);

  if (!visible) return null;

  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");

  const handleUndo = () => {
    if (busy) return;
    clearTimer();
    void onUndo();
  };

  const handleDismiss = () => {
    if (busy) return;
    clearTimer();
    onDismiss();
  };

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: space.md,
        right: space.md,
        bottom: bottomOffset,
        zIndex: Z_INDEX.POPOVER,
        alignItems: "center",
      }}
    >
      <View
        testID={testID}
        accessibilityRole="alert"
        accessibilityLabel={message}
        style={[
          {
            width: "100%",
            maxWidth: 480,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingLeft: space.md,
            paddingRight: space.xs,
            paddingVertical: space.xs,
            borderRadius: radius.lg,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
          },
          elevationStyle("md", theme),
        ]}
      >
        <Text
          numberOfLines={2}
          style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500", lineHeight: 19 }}
        >
          {message}
        </Text>
        <Pressable
          testID={`${testID}-action`}
          accessibilityRole="button"
          accessibilityLabel={undoLabel}
          accessibilityState={{ disabled: busy, busy }}
          {...aria({ busy: busy || undefined })}
          disabled={busy}
          onPress={handleUndo}
          style={state => {
            const { pressed, hovered } = hoverable(state);
            return {
              flexShrink: 0,
              minHeight: 44,
              paddingHorizontal: space.md,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: radius.md,
              borderWidth: hairline,
              borderColor: accentLine,
              backgroundColor: pressed || hovered ? colors.surface1 : accentSoft,
              opacity: busy ? 0.55 : pressed ? 0.8 : 1,
            };
          }}
        >
          {busy
            ? <ActivityIndicator size="small" color={accentText} />
            : <Text style={{ ...NO_WRAP_LABEL, color: accentText, fontSize: fontSize.small, fontWeight: "600" }}>{undoLabel}</Text>}
        </Pressable>
        <Pressable
          testID={`${testID}-dismiss`}
          accessibilityRole="button"
          accessibilityLabel={t("kitUi.dismiss")}
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={handleDismiss}
          style={state => ({
            flexShrink: 0,
            width: 44,
            height: 44,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface1 : "transparent",
            opacity: busy ? 0.45 : 1,
          })}
        >
          <Icon name="X" size={16} color={colors.foregroundMuted} />
        </Pressable>
      </View>
    </View>
  );
}

const INTL_CACHE_LIMIT = 8;
interface LangFormatters {
  rtf: Intl.RelativeTimeFormat | null;
  clock: Intl.DateTimeFormat | null;
  monthDay: Intl.DateTimeFormat | null;
  yearMonthDay: Intl.DateTimeFormat | null;
}
const intlCache = new Map<string, LangFormatters>();

function getLangFormatters(lang: string): LangFormatters {
  const cached = intlCache.get(lang);
  if (cached) return cached;
  const safe = <T,>(build: () => T): T | null => { try { return build(); } catch { return null; } };
  const hasIntl = typeof Intl !== "undefined";
  const entry: LangFormatters = {
    rtf: hasIntl && typeof Intl.RelativeTimeFormat === "function"
      ? safe(() => new Intl.RelativeTimeFormat(lang, { numeric: "auto" }))
      : null,
    clock: hasIntl && typeof Intl.DateTimeFormat === "function"
      ? safe(() => new Intl.DateTimeFormat(lang, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }))
      : null,
    monthDay: hasIntl && typeof Intl.DateTimeFormat === "function"
      ? safe(() => new Intl.DateTimeFormat(lang, { month: "short", day: "numeric" }))
      : null,
    yearMonthDay: hasIntl && typeof Intl.DateTimeFormat === "function"
      ? safe(() => new Intl.DateTimeFormat(lang, { year: "numeric", month: "short", day: "numeric" }))
      : null,
  };
  if (intlCache.size >= INTL_CACHE_LIMIT) {
    const oldest = intlCache.keys().next().value;
    if (oldest !== undefined) intlCache.delete(oldest);
  }
  intlCache.set(lang, entry);
  return entry;
}

function formatClock(date: Date, lang: string): string {
  const formatter = getLangFormatters(lang).clock;
  if (formatter) {
    try { return formatter.format(date); } catch { /* fall through */ }
  }
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Localized relative timestamp backed by cached `Intl.RelativeTimeFormat` and `Intl.DateTimeFormat`. */
export function relativeTime(value: string | number | Date | null | undefined, now = Date.now()): string {
  if (value === null || value === undefined || value === "") return "";
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time)) return "";
  const seconds = Math.round((now - time) / 1000);
  if (seconds < 45) return t("kitTime.justNow");
  const lang = currentLanguage() || "zh-CN";
  const formatters = getLangFormatters(lang);
  const rtf = formatters.rtf;
  if (seconds < 3600) {
    const count = Math.max(1, Math.round(seconds / 60));
    return rtf ? rtf.format(-count, "minute") : t("kitTime.minutesAgo", { count });
  }
  const today = new Date(now), sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  const clock = formatClock(date, lang);
  if (sameDay(date, today)) {
    if (seconds < 6 * 3600) {
      const count = Math.round(seconds / 3600);
      return rtf ? rtf.format(-count, "hour") : t("kitTime.hoursAgo", { count });
    }
    return t("kitTime.todayAt", { time: clock });
  }
  const yesterday = new Date(now - 86_400_000);
  if (sameDay(date, yesterday)) return t("kitTime.yesterdayAt", { time: clock });
  const dateFormatter = date.getFullYear() === today.getFullYear() ? formatters.monthDay : formatters.yearMonthDay;
  if (dateFormatter) {
    try { return dateFormatter.format(date); } catch { /* fall through */ }
  }
  const month = t("kitTime.months").split("|")[date.getMonth()] ?? String(date.getMonth() + 1);
  return date.getFullYear() === today.getFullYear()
    ? t("kitTime.monthDay", { month, day: date.getDate() })
    : t("kitTime.yearMonthDay", { year: date.getFullYear(), month, day: date.getDate() });
}

