import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { Platform, Pressable, View } from "react-native";
import { t } from "../shared/text";
import { hairline } from "./kit";

type HostModalProps = {
  visible?: boolean;
  transparent?: boolean;
  animationType?: "none" | "slide" | "fade";
  children?: ReactNode;
};

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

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

export function useEscape(close: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled || Platform.OS !== "web" || typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Let inner confirmation overlays and active Paseo #overlay-root dialogs/menus handle Escape first.
      if (typeof document !== "undefined" && document.querySelector?.('[data-testid="confirm-backdrop"], #overlay-root [role="dialog"], #overlay-root [aria-modal="true"], #overlay-root [role="menu"], #overlay-root [role="listbox"]')) return;
      // Bubble phase lets inner layers (Demo / Present / Workspace / Whiteboard) consume Esc first;
      // stopping propagation here prevents unhandled Esc from reaching Paseo's global interrupt handler.
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      close();
    };
    window.addEventListener("keydown", onKey, false);
    return () => window.removeEventListener("keydown", onKey, false);
  }, [close, enabled]);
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
    : { width: "100%", maxWidth, height: "100%", minHeight: 520, borderRadius: 14, borderWidth: hairline, borderColor: colors.border,
      backgroundColor: colors.surface0, overflow: "hidden", boxShadow: "0px 24px 64px rgba(15, 23, 42, 0.28)" };
  return portal(<View style={{ position: "fixed" as never, top: 0, right: 0, bottom: 0, left: 0, zIndex: 2147483000, alignItems: "center", justifyContent: "center", ...outerPadding }}>
    <Pressable accessibilityRole="button" accessibilityLabel={t("spacePanelUi.close")} onPress={() => { if (!disabled) onClose(); }}
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: fullscreen ? colors.surface0 : "rgba(15, 23, 42, 0.48)", ...(Platform.OS === "web" ? { outlineStyle: "none" as never } : {}) }} />
    <View {...({ role: "dialog", "aria-modal": "true", "aria-label": title, "data-fullscreen": fullscreen ? "true" : "false" } as object)}
      style={frameStyle as object}>
      {children}
    </View>
  </View>);
}
