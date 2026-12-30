import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useId, useRef, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { t } from "../shared/text";
import { IconButton, backdropColor, elevationStyle, fontSize, hairline, iconSize, radius, space } from "./kit";
import { isSingleLayerModal, isWeb } from "./platform/capabilities";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "./platform/key-scope";
import {
  NativeOverlayBoundary,
  WebOverlayPortal,
  Z_INDEX,
  hostModalComponent,
  portal,
  safeAreaComponent,
  useInsideNativeOverlayBoundary,
  useNativeOverlaySlot,
  type ZIndexLayer,
} from "./platform/overlay-portal";

export { WebOverlayPortal, portal };

const SIZE_WIDTHS: Record<"md" | "lg" | "canvas", number> = { md: 780, lg: 920, canvas: 1440 };

function escapePriorityForLayer(layer: ZIndexLayer): number {
  switch (layer) {
    case "DRAWER": return KEY_SCOPE_PRIORITY.DRAWER;
    case "PRESENT": return KEY_SCOPE_PRIORITY.SUB_MODAL;
    case "POPOVER": return KEY_SCOPE_PRIORITY.POPOVER;
    case "CONFIRM": return KEY_SCOPE_PRIORITY.CONFIRM;
    default: return KEY_SCOPE_PRIORITY.MODAL;
  }
}

/**
 * Registers a LIFO Escape handler on the shared keyboard scope stack (`KEY_SCOPE_PRIORITY.MODAL`).
 * Higher scopes (Confirm, Popover, Present) consume Escape first; stopping propagation prevents
 * unhandled Escape from reaching Paseo's global interrupt handler.
 */
export function useEscape(close: () => void, enabled = true, priority: number = KEY_SCOPE_PRIORITY.MODAL) {
  const closeRef = useRef(close);
  closeRef.current = close;

  useKeyScope(
    priority,
    event => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
      return true;
    },
    enabled,
  );
}

export interface OverlayModalShellProps {
  theme: PluginTheme;
  title: string;
  icon?: string;
  open: boolean;
  onClose(): void;
  /** md: 780px 任务详情/编辑器；lg: 920px 管理台；canvas: 1440px 设计画布 */
  size?: "md" | "lg" | "canvas";
  layer?: ZIndexLayer;
  compact?: boolean;
  fullscreen?: boolean;
  disabled?: boolean;
  headerActions?: ReactNode;
  onMore?: () => void;
  moreLabel?: string;
  scroll?: boolean;
  /** true 时隐藏默认标题栏（供 DesignCanvas 自绘顶栏使用） */
  bare?: boolean;
  maxWidth?: number;
  testID?: string;
  children: ReactNode;
}

/**
 * Canonical overlay modal shell across the plugin:
 * - Web desktop (`!compact`): centered floating modal via `WebOverlayPortal` with unified backdrop, radius, elevation, and stacked Esc.
 * - Compact / native (`compact || !isWeb()`): single-layer fullscreen `SafeAreaView` with an always-available 48px close bar when `!bare`.
 */
export function OverlayModalShell({
  theme,
  title,
  icon,
  open,
  onClose,
  size = "md",
  layer = "MODAL",
  compact = false,
  fullscreen = false,
  disabled = false,
  headerActions,
  onMore,
  moreLabel,
  scroll = true,
  bare = false,
  maxWidth,
  testID,
  children,
}: OverlayModalShellProps) {
  const slotId = useId();
  const web = isWeb();
  const insideBoundary = useInsideNativeOverlayBoundary();
  const useInTreeSlot = !web && insideBoundary;
  const innerDismissTopRef = useRef<(() => boolean) | null>(null);
  const registerInnerDismiss = useCallback((fn: (() => boolean) | null) => {
    innerDismissTopRef.current = fn;
  }, []);
  useEscape(onClose, open && !disabled, escapePriorityForLayer(layer));

  const { colors } = theme;
  const isCompactLayer = isSingleLayerModal(compact);
  const resolvedMaxWidth = maxWidth ?? SIZE_WIDTHS[size];
  const SafeContainer = safeAreaComponent();

  const header = !open || bare ? null : (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 48,
        paddingHorizontal: isCompactLayer ? space.md : space.lg,
        borderBottomWidth: hairline,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {icon ? <Icon name={icon} size={iconSize.lg} color={colors.foregroundMuted} /> : null}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
        {title}
      </Text>
      {headerActions}
      {onMore ? (
        <IconButton
          theme={theme}
          icon="Ellipsis"
          compact={isCompactLayer}
          label={moreLabel ?? t("boot.moreActions")}
          onPress={onMore}
        />
      ) : null}
      <IconButton
        theme={theme}
        icon="X"
        compact={isCompactLayer}
        disabled={disabled}
        label={t("spacePanelUi.close")}
        onPress={() => { if (!disabled) onClose(); }}
      />
    </View>
  );

  const body = !open ? null : bare ? (
    children
  ) : scroll ? (
    <ScrollView
      nestedScrollEnabled
      style={isCompactLayer ? { flex: 1, minHeight: 0 } : { flexGrow: 0, flexShrink: 1, minHeight: 0 }}
      contentContainerStyle={{ padding: isCompactLayer ? space.md : space.xl, gap: space.lg }}
    >
      {children}
    </ScrollView>
  ) : (
    <View style={{ flex: 1, minHeight: 0 }}>{children}</View>
  );

  const compactContent = open && isCompactLayer ? (
    <SafeContainer
      testID={testID}
      {...({ role: "dialog", "aria-modal": "true", "aria-label": title, "data-fullscreen": "true" } as object)}
      style={{ flex: 1, backgroundColor: colors.surface0 }}
    >
      {header}
      {body}
    </SafeContainer>
  ) : null;

  const fullScreenInTreeLayer = open && useInTreeSlot ? (
    <View
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: Z_INDEX[layer],
        backgroundColor: colors.surface0,
      }}
    >
      {compactContent}
    </View>
  ) : null;

  useNativeOverlaySlot(slotId, open && useInTreeSlot, layer, fullScreenInTreeLayer, {
    onDismiss: () => { if (!disabled) onClose(); },
    dismissible: !disabled,
  });

  if (!open || useInTreeSlot) return null;

  if (isCompactLayer) {
    if (web) {
      return portal(
        <View
          style={{
            position: "fixed" as never,
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: Z_INDEX[layer],
            backgroundColor: colors.surface0,
          }}
        >
          {compactContent}
        </View>,
        layer,
      );
    }
    const HostModal = hostModalComponent();
    if (!HostModal) return <NativeOverlayBoundary>{compactContent}</NativeOverlayBoundary>;
    return (
      <HostModal
        visible
        animationType="slide"
        transparent={false}
        onRequestClose={() => {
          if (innerDismissTopRef.current?.()) return;
          if (!disabled) onClose();
        }}
      >
        <NativeOverlayBoundary onRegisterDismiss={registerInnerDismiss}>{compactContent}</NativeOverlayBoundary>
      </HostModal>
    );
  }

  const modalElevation = elevationStyle("lg", theme);
  const scrim = backdropColor(theme);
  const isCanvas = size === "canvas";
  const outerPadding = fullscreen
    ? { paddingTop: 0, paddingBottom: 0, paddingHorizontal: 0 }
    : isCanvas
      ? { paddingTop: 44, paddingBottom: 20, paddingHorizontal: 24 }
      : { padding: space.lg };
  const sizeFrameStyle = fullscreen
    ? { width: "100%", maxWidth: "100%", height: "100%", minHeight: 0, borderRadius: 0, borderWidth: 0 }
    : isCanvas
      ? { width: "100%", maxWidth: resolvedMaxWidth, height: "100%", minHeight: 520, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, ...modalElevation }
      : {
          width: "100%",
          maxWidth: resolvedMaxWidth,
          maxHeight: "88vh",
          ...(scroll ? {} : { height: "88vh" }),
          borderRadius: radius.lg,
          borderWidth: hairline,
          borderColor: colors.border,
          ...modalElevation,
        };

  return portal(
    <View
      style={{
        position: "fixed" as never,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: Z_INDEX[layer],
        alignItems: "center",
        justifyContent: "center",
        ...outerPadding,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("spacePanelUi.close")}
        onPress={() => { if (!disabled) onClose(); }}
        style={{
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          backgroundColor: fullscreen ? colors.surface0 : scrim,
          ...(web ? { outlineStyle: "none" as never } : {}),
        }}
      />
      <View
        testID={testID}
        {...({ role: "dialog", "aria-modal": "true", "aria-label": title, "data-fullscreen": fullscreen ? "true" : "false" } as object)}
        style={{ backgroundColor: colors.surface0, overflow: "hidden", ...sizeFrameStyle } as object}
      >
        {header}
        {body}
      </View>
    </View>,
    layer,
  );
}

/** Centered desktop modal shell with optional edge-to-edge fullscreen expansion and LIFO Esc scope. */
export function DesktopDesignModalShell({ theme, title, onClose, disabled = false, fullscreen = false, maxWidth = 1440, children }: {
  theme: PluginTheme;
  title: string;
  onClose(): void;
  /** Pause backdrop and Esc dismissal while a nested dialog is open. */
  disabled?: boolean;
  /** Expand edge-to-edge across the Paseo window instead of the centered floating frame. */
  fullscreen?: boolean;
  maxWidth?: number;
  children: ReactNode;
}) {
  const { colors } = theme;
  const web = isWeb();
  const scrim = backdropColor(theme);
  const modalElevation = elevationStyle("lg", theme);
  useEscape(onClose, !disabled);
  const outerPadding = fullscreen
    ? { paddingTop: 0, paddingBottom: 0, paddingHorizontal: 0 }
    : { paddingTop: 44, paddingBottom: 20, paddingHorizontal: 24 };
  const frameStyle = fullscreen
    ? { width: "100%", maxWidth: "100%", height: "100%", minHeight: 0, borderRadius: 0, borderWidth: 0, backgroundColor: colors.surface0, overflow: "hidden" }
    : {
        width: "100%",
        maxWidth,
        height: "100%",
        minHeight: 520,
        borderRadius: radius.lg,
        borderWidth: hairline,
        borderColor: colors.border,
        backgroundColor: colors.surface0,
        overflow: "hidden",
        ...modalElevation,
      };
  return portal(
    <View style={{ position: "fixed" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: Z_INDEX.MODAL, alignItems: "center", justifyContent: "center", ...outerPadding }}>
      <Pressable accessibilityRole="button" accessibilityLabel={t("spacePanelUi.close")} onPress={() => { if (!disabled) onClose(); }}
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: fullscreen ? colors.surface0 : scrim, ...(web ? { outlineStyle: "none" as never } : {}) }} />
      <View {...({ role: "dialog", "aria-modal": "true", "aria-label": title, "data-fullscreen": fullscreen ? "true" : "false" } as object)}
        style={frameStyle as object}>
        {children}
      </View>
    </View>,
    "MODAL",
  );
}
