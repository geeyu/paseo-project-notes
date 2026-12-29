import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { Platform, Pressable, Text, View, type ViewProps } from "react-native";
import { t } from "../shared/text";
import { IconButton, backdrop, fontSize, hairline, iconSize, radius, space } from "./kit";

type HostModalProps = {
  visible?: boolean;
  transparent?: boolean;
  animationType?: "none" | "slide" | "fade";
  onRequestClose?: () => void;
  children?: ReactNode;
};

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;
const MODAL_SHADOW = "0px 20px 56px rgba(0, 0, 0, 0.28)";
const OVERLAY_Z_INDEX = 2147483000;
const SIZE_WIDTHS: Record<"md" | "lg" | "canvas", number> = { md: 780, lg: 920, canvas: 1440 };

/** Resolves React Native's Modal (a forwardRef object on react-native-web) safely even under minimal test mocks. */
function hostModalComponent(): ComponentType<HostModalProps> | null {
  try {
    const candidate = (ReactNative as { Modal?: unknown }).Modal;
    if (typeof candidate === "function" || (typeof candidate === "object" && candidate !== null)) {
      return candidate as ComponentType<HostModalProps>;
    }
  } catch { /* test doubles that omit Modal */ }
  return null;
}

/** Resolves React Native's SafeAreaView safely with a View fallback for minimal unit-test mocks. */
function safeAreaComponent(): ComponentType<ViewProps> {
  try {
    const candidate = (ReactNative as { SafeAreaView?: unknown }).SafeAreaView;
    if (typeof candidate === "function" || typeof candidate === "string" || (typeof candidate === "object" && candidate !== null)) {
      return candidate as ComponentType<ViewProps>;
    }
  } catch { /* test doubles that omit SafeAreaView */ }
  return View;
}

/** Walks up from the portal's anchor view to the direct document.body child created by react-native-web's ModalPortal. */
function findBodyPortalHost(node: unknown): HTMLElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  let current = node as HTMLElement | null;
  while (current && current.parentElement && current.parentElement !== document.body) {
    current = current.parentElement;
  }
  if (!current || current.parentElement !== document.body) return null;
  if (current.id === "root" || current.id === "overlay-root") return null;
  return current;
}

/**
 * Mounts a web overlay through React Native's host Modal so Paseo's own react-dom portal attaches it directly
 * to document.body (outside chat timeline / pane stacking contexts), while keeping the portal host layered
 * cleanly below Paseo's #overlay-root so nested host Modals, toasts and Command Center still paint on top.
 */
export function WebOverlayPortal({ children }: { children: ReactNode }) {
  const anchorRef = useRef<View>(null);
  const HostModal = hostModalComponent();

  useIsomorphicLayoutEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const portalHost = findBodyPortalHost(anchorRef.current);
    if (!portalHost) return;
    portalHost.setAttribute("data-paseo-plugin-portal", "true");
    portalHost.style.position = "fixed";
    portalHost.style.inset = "0";
    portalHost.style.fontFamily = "var(--paseo-ui-font, inherit)";
    const overlayRoot = document.getElementById("overlay-root");
    if (overlayRoot && overlayRoot.parentElement === document.body) {
      const overlayZ = overlayRoot.style.zIndex || (typeof getComputedStyle === "function" ? getComputedStyle(overlayRoot).zIndex : "");
      portalHost.style.zIndex = overlayZ && overlayZ !== "auto" ? overlayZ : "1";
      // Keep portalHost as a direct child of document.body (so ModalPortal's unmount removeChild stays valid)
      // positioned right before #overlay-root once on initial mount (never moving live iframes later).
      if (portalHost.nextElementSibling !== overlayRoot) {
        document.body.insertBefore(portalHost, overlayRoot);
      }
    } else {
      portalHost.style.zIndex = "1";
    }
    const onFocus = (event: FocusEvent) => {
      const target = event.target;
      if (typeof Element === "undefined" || !(target instanceof Element)) return;
      if (portalHost.contains(target)) return;
      // Let Paseo's #overlay-root (rename modals, file preview modals, Command Center) and sibling top-level
      // dialogs keep focus instead of letting react-native-web's ModalFocusTrap steal it back.
      if (target.closest("#overlay-root") || target.closest('[role="dialog"], [aria-modal="true"]')) {
        event.stopPropagation();
      }
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("focus", onFocus, true);
      return () => window.removeEventListener("focus", onFocus, true);
    }
  }, []);

  if (Platform.OS !== "web" || typeof document === "undefined" || !HostModal) {
    return <>{children}</>;
  }
  return <HostModal visible transparent animationType="none">
    <View ref={anchorRef} style={{ flex: 1, width: "100%", height: "100%" }}>{children}</View>
  </HostModal>;
}

/** Mounts an overlay on document.body on web via react-native's Modal portal so it stays above the composer and chat chrome. */
export function portal(node: ReactNode): ReactNode {
  if (Platform.OS !== "web" || typeof document === "undefined") return node;
  return <WebOverlayPortal>{node}</WebOverlayPortal>;
}

// Module-level LIFO Escape stack so only the topmost open modal consumes Esc without leaking to Paseo's global interrupt.
let nextEscapeId = 1;
const escapeStack: number[] = [];

export function useEscape(close: () => void, enabled = true) {
  const closeRef = useRef(close);
  closeRef.current = close;

  useEffect(() => {
    if (!enabled || Platform.OS !== "web" || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const id = nextEscapeId++;
    escapeStack.push(id);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Only the topmost active plugin modal consumes Escape.
      if (escapeStack[escapeStack.length - 1] !== id) return;
      // Let inner confirmation overlays and active Paseo #overlay-root dialogs/menus handle Escape first.
      if (typeof document !== "undefined" && document.querySelector?.('[data-testid="confirm-backdrop"], #overlay-root [role="dialog"], #overlay-root [aria-modal="true"], #overlay-root [role="menu"], #overlay-root [role="listbox"]')) return;
      // Bubble phase lets inner layers (Demo / Present / Workspace / Whiteboard) consume Esc first;
      // stopping propagation here prevents unhandled Esc from reaching Paseo's global interrupt handler.
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, false);
    return () => {
      const idx = escapeStack.lastIndexOf(id);
      if (idx >= 0) escapeStack.splice(idx, 1);
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("keydown", onKey, false);
      }
    };
  }, [enabled]);
}

export interface OverlayModalShellProps {
  theme: PluginTheme;
  title: string;
  icon?: string;
  open: boolean;
  onClose(): void;
  /** md: 780px 任务详情/编辑器；lg: 920px 管理台；canvas: 1440px 设计画布 */
  size?: "md" | "lg" | "canvas";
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
 * - Web desktop (`!compact`): centered floating modal via `WebOverlayPortal` with unified backdrop, radius, shadow, and stacked Esc.
 * - Compact / native (`compact || Platform.OS !== "web"`): single-layer fullscreen `SafeAreaView` with an always-available 48px close bar when `!bare`.
 */
export function OverlayModalShell({
  theme,
  title,
  icon,
  open,
  onClose,
  size = "md",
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
  useEscape(onClose, open && !disabled);
  if (!open) return null;

  const { colors } = theme;
  const isCompactLayer = compact || Platform.OS !== "web";
  const resolvedMaxWidth = maxWidth ?? SIZE_WIDTHS[size];
  const SafeContainer = safeAreaComponent();

  const header = bare ? null : (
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

  const body = bare ? (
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

  if (isCompactLayer) {
    const content = (
      <SafeContainer
        testID={testID}
        {...({ role: "dialog", "aria-modal": "true", "aria-label": title, "data-fullscreen": "true" } as object)}
        style={{ flex: 1, backgroundColor: colors.surface0 }}
      >
        {header}
        {body}
      </SafeContainer>
    );
    if (Platform.OS === "web") {
      return portal(
        <View
          style={{
            position: "fixed" as never,
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            zIndex: OVERLAY_Z_INDEX,
            backgroundColor: colors.surface0,
          }}
        >
          {content}
        </View>,
      );
    }
    const HostModal = hostModalComponent();
    if (!HostModal) return content;
    return (
      <HostModal visible animationType="slide" transparent={false} onRequestClose={() => { if (!disabled) onClose(); }}>
        {content}
      </HostModal>
    );
  }

  const isCanvas = size === "canvas";
  const outerPadding = fullscreen
    ? { paddingTop: 0, paddingBottom: 0, paddingHorizontal: 0 }
    : isCanvas
      ? { paddingTop: 44, paddingBottom: 20, paddingHorizontal: 24 }
      : { padding: space.lg };
  const sizeFrameStyle = fullscreen
    ? { width: "100%", maxWidth: "100%", height: "100%", minHeight: 0, borderRadius: 0, borderWidth: 0 }
    : isCanvas
      ? { width: "100%", maxWidth: resolvedMaxWidth, height: "100%", minHeight: 520, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, boxShadow: MODAL_SHADOW }
      : {
          width: "100%",
          maxWidth: resolvedMaxWidth,
          maxHeight: "88vh",
          ...(scroll ? {} : { height: "88vh" }),
          borderRadius: radius.lg,
          borderWidth: hairline,
          borderColor: colors.border,
          boxShadow: MODAL_SHADOW,
        };

  return portal(
    <View
      style={{
        position: "fixed" as never,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: OVERLAY_Z_INDEX,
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
          backgroundColor: fullscreen ? colors.surface0 : backdrop.modal,
          ...(Platform.OS === "web" ? { outlineStyle: "none" as never } : {}),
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
  );
}

/** Centered desktop modal shell with optional edge-to-edge fullscreen expansion and bubble-phase Esc. */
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
        boxShadow: MODAL_SHADOW,
      };
  return portal(<View style={{ position: "fixed" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: OVERLAY_Z_INDEX, alignItems: "center", justifyContent: "center", ...outerPadding }}>
    <Pressable accessibilityRole="button" accessibilityLabel={t("spacePanelUi.close")} onPress={() => { if (!disabled) onClose(); }}
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: fullscreen ? colors.surface0 : backdrop.modal, ...(Platform.OS === "web" ? { outlineStyle: "none" as never } : {}) }} />
    <View {...({ role: "dialog", "aria-modal": "true", "aria-label": title, "data-fullscreen": fullscreen ? "true" : "false" } as object)}
      style={frameStyle as object}>
      {children}
    </View>
  </View>);
}
