import { useEffect, useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { View, type ViewProps } from "react-native";
import { isWeb } from "./capabilities";

/** Standard cross-surface Z-index ladder for all plugin overlays. */
export const Z_INDEX = {
  STICKY: 10,
  POPOVER: 30,
  DRAWER: 40,
  MODAL: 50,
  PRESENT: 60,
  CONFIRM: 70,
  TOAST: 80,
} as const;

export type ZIndexLayer = keyof typeof Z_INDEX;

export function zIndexFor(layer: ZIndexLayer): number {
  return Z_INDEX[layer];
}

export type HostModalProps = {
  visible?: boolean;
  transparent?: boolean;
  animationType?: "none" | "slide" | "fade";
  onRequestClose?: () => void;
  children?: ReactNode;
};

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

/** Resolves React Native's Modal (a forwardRef object on react-native-web) safely even under minimal test mocks. */
export function hostModalComponent(): ComponentType<HostModalProps> | null {
  try {
    const candidate = (ReactNative as { Modal?: unknown }).Modal;
    if (typeof candidate === "function" || (typeof candidate === "object" && candidate !== null)) {
      return candidate as ComponentType<HostModalProps>;
    }
  } catch {
    // Test doubles that omit Modal.
  }
  return null;
}

/** Resolves React Native's SafeAreaView safely with a View fallback for minimal unit-test mocks. */
export function safeAreaComponent(): ComponentType<ViewProps> {
  try {
    const candidate = (ReactNative as { SafeAreaView?: unknown }).SafeAreaView;
    if (typeof candidate === "function" || typeof candidate === "string" || (typeof candidate === "object" && candidate !== null)) {
      return candidate as ComponentType<ViewProps>;
    }
  } catch {
    // Test doubles that omit SafeAreaView.
  }
  return View;
}

/** Walks up from the portal's anchor view to the direct document.body child created by react-native-web's ModalPortal. */
function findBodyPortalHost(node: unknown): HTMLElement | null {
  if (!isWeb() || typeof document === "undefined" || !document.body) return null;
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
export function WebOverlayPortal({ children, layer }: { children: ReactNode; layer?: ZIndexLayer }) {
  const anchorRef = useRef<View>(null);
  const HostModal = hostModalComponent();

  useIsomorphicLayoutEffect(() => {
    if (!isWeb() || typeof document === "undefined") return;
    const portalHost = findBodyPortalHost(anchorRef.current);
    if (!portalHost) return;
    portalHost.setAttribute("data-paseo-plugin-portal", "true");
    if (layer) portalHost.setAttribute("data-paseo-overlay-layer", layer);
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
      portalHost.style.zIndex = layer ? String(Z_INDEX[layer]) : "1";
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
      return () => {
        if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
          window.removeEventListener("focus", onFocus, true);
        }
      };
    }
  }, [layer]);

  if (!isWeb() || typeof document === "undefined" || !HostModal) {
    return <>{children}</>;
  }
  return (
    <HostModal visible transparent animationType="none">
      <View ref={anchorRef} style={{ flex: 1, width: "100%", height: "100%" }}>
        {children}
      </View>
    </HostModal>
  );
}

/** Cross-platform overlay portal: uses `WebOverlayPortal` on web and passes children straight through on native. */
export function OverlayPortal({ children, layer }: { children: ReactNode; layer?: ZIndexLayer }) {
  if (!isWeb() || typeof document === "undefined") {
    return <>{children}</>;
  }
  return <WebOverlayPortal layer={layer}>{children}</WebOverlayPortal>;
}

/** Imperative portal helper matching legacy `design-modal-shell.tsx` callers. */
export function portal(node: ReactNode, layer?: ZIndexLayer): ReactNode {
  if (!isWeb() || typeof document === "undefined") return node;
  return <WebOverlayPortal layer={layer}>{node}</WebOverlayPortal>;
}
