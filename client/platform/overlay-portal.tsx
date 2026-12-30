import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ComponentType,
  type Context,
  type ReactNode,
} from "react";
import * as ReactNative from "react-native";
import { View, type ViewProps } from "react-native";
import { isWeb } from "./capabilities";

/** Standard cross-surface Z-index ladder for all plugin overlays. */
export const Z_INDEX = {
  STICKY: 10,
  DRAWER: 40,
  MODAL: 50,
  PRESENT: 60,
  POPOVER: 65,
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

function getPlatformOs(): string | undefined {
  try {
    return (ReactNative as { Platform?: { OS?: string } }).Platform?.OS;
  } catch {
    return undefined;
  }
}

function getBackHandler(): {
  addEventListener: (
    eventName: "hardwareBackPress",
    handler: () => boolean,
  ) => { remove?: () => void } | void;
} | null {
  try {
    const candidate = (ReactNative as { BackHandler?: { addEventListener?: unknown } }).BackHandler;
    if (candidate && typeof candidate.addEventListener === "function") {
      return candidate as {
        addEventListener: (
          eventName: "hardwareBackPress",
          handler: () => boolean,
        ) => { remove?: () => void } | void;
      };
    }
  } catch {
    // Test doubles that omit BackHandler.
  }
  return null;
}

const runtimePlatformOs = getPlatformOs();
const useIsomorphicLayoutEffect =
  typeof document !== "undefined" || runtimePlatformOs === "ios" || runtimePlatformOs === "android"
    ? useLayoutEffect
    : useEffect;

const FILL_ABS = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

function resolveRnComponent<T>(key: "Modal" | "SafeAreaView" | "KeyboardAvoidingView", fallback: T): T {
  try {
    const candidate = (ReactNative as Record<string, unknown>)[key];
    if (typeof candidate === "function" || typeof candidate === "string" || (typeof candidate === "object" && candidate !== null)) {
      return candidate as T;
    }
  } catch {
    // Test doubles that omit optional RN primitives.
  }
  return fallback;
}

/** Resolves React Native's Modal (a forwardRef object on react-native-web) safely even under minimal test mocks. */
export function hostModalComponent(): ComponentType<HostModalProps> | null {
  return resolveRnComponent<ComponentType<HostModalProps> | null>("Modal", null);
}

/** Resolves React Native's SafeAreaView safely with a View fallback for minimal unit-test mocks. */
export function safeAreaComponent(): ComponentType<ViewProps> {
  return resolveRnComponent<ComponentType<ViewProps>>("SafeAreaView", View);
}

/** Resolves React Native's KeyboardAvoidingView safely with a View fallback for minimal unit-test mocks. */
export function keyboardAvoidingComponent(): ComponentType<ViewProps & { behavior?: "height" | "position" | "padding" }> {
  return resolveRnComponent<ComponentType<ViewProps & { behavior?: "height" | "position" | "padding" }>>("KeyboardAvoidingView", View);
}

export interface NativeOverlaySlotOptions {
  onDismiss?: () => void;
  dismissible?: boolean;
}

interface NativeOverlayEntry {
  readonly id: string;
  readonly layer: ZIndexLayer;
  readonly order: number;
  readonly node: ReactNode;
  readonly onDismiss?: () => void;
  readonly dismissible?: boolean;
}

interface NativeOverlayStore {
  upsert(id: string, layer: ZIndexLayer, node: ReactNode, options?: NativeOverlaySlotOptions): void;
  remove(id: string): void;
  dismissTop(): boolean;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly NativeOverlayEntry[];
}

function createNativeOverlayStore(): NativeOverlayStore {
  const entries = new Map<string, NativeOverlayEntry>();
  const listeners = new Set<() => void>();
  let seq = 0;
  let snapshot: readonly NativeOverlayEntry[] = [];

  const notify = () => {
    snapshot = [...entries.values()].sort(
      (a, b) => (Z_INDEX[a.layer] - Z_INDEX[b.layer]) || (a.order - b.order),
    );
    for (const listener of listeners) listener();
  };

  return {
    upsert(id, layer, node, options) {
      const existing = entries.get(id);
      const onDismiss = options?.onDismiss;
      const dismissible = options?.dismissible;
      if (
        existing
        && existing.layer === layer
        && existing.node === node
        && existing.onDismiss === onDismiss
        && existing.dismissible === dismissible
      ) {
        return;
      }
      entries.set(id, {
        id,
        layer,
        order: existing ? existing.order : ++seq,
        node,
        ...(onDismiss !== undefined ? { onDismiss } : {}),
        ...(dismissible !== undefined ? { dismissible } : {}),
      });
      notify();
    },
    remove(id) {
      if (!entries.delete(id)) return;
      notify();
    },
    dismissTop() {
      if (snapshot.length === 0) return false;
      const top = snapshot[snapshot.length - 1]!;
      if (top.dismissible === false) return true;
      top.onDismiss?.();
      return true;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
  };
}

// Shared globally across the resident boot bundle and all lazy chunks (`ui`, `dialogs`, `cockpit`, `design-mobile`)
// so React Context identity matches regardless of which chunk mounts the boundary vs. the overlay slot.
const NATIVE_OVERLAY_CONTEXT_KEY = "__paseoNativeOverlayContextV1";
const ADAPTIVE_MODAL_CONTEXT_KEY = "__paseoAdaptiveModalContextV1";

function getNativeOverlayContext(): Context<NativeOverlayStore | null> {
  const host = globalThis as unknown as Record<string, Context<NativeOverlayStore | null> | undefined>;
  if (!host[NATIVE_OVERLAY_CONTEXT_KEY]) {
    host[NATIVE_OVERLAY_CONTEXT_KEY] = createContext<NativeOverlayStore | null>(null);
  }
  return host[NATIVE_OVERLAY_CONTEXT_KEY]!;
}

function getAdaptiveModalContext(): Context<boolean> {
  const host = globalThis as unknown as Record<string, Context<boolean> | undefined>;
  if (!host[ADAPTIVE_MODAL_CONTEXT_KEY]) {
    host[ADAPTIVE_MODAL_CONTEXT_KEY] = createContext<boolean>(false);
  }
  return host[ADAPTIVE_MODAL_CONTEXT_KEY]!;
}

export const NativeOverlayContext = getNativeOverlayContext();
export const AdaptiveModalContext = getAdaptiveModalContext();

/** True when rendered inside an in-tree `<AdaptiveModal>` that already handles iOS keyboard avoidance. */
export function useInsideAdaptiveModal(): boolean {
  return useContext(AdaptiveModalContext);
}

const NativeOverlaySlotItem = memo(function NativeOverlaySlotItem({ layer, node }: { layer: ZIndexLayer; node: ReactNode }) {
  return <View pointerEvents="box-none" style={{ ...FILL_ABS, zIndex: Z_INDEX[layer] }}>{node}</View>;
});

const NativeOverlayHost = memo(function NativeOverlayHost({ store }: { store: NativeOverlayStore }) {
  const entries = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  if (entries.length === 0) return null;
  return (
    <View pointerEvents="box-none" style={{ ...FILL_ABS, zIndex: 1000 }}>
      {entries.map(entry => <NativeOverlaySlotItem key={entry.id} layer={entry.layer} node={entry.node} />)}
    </View>
  );
});

export interface NativeOverlayBoundaryProps {
  children: ReactNode;
  /** Registers the boundary's LIFO `dismissTop()` callback with an enclosing native `<Modal>`. */
  onRegisterDismiss?: (dismissTop: (() => boolean) | null) => void;
}

/**
 * Pure-React native overlay boundary:
 * - On Web: transparent pass-through `<>{children}</>` (zero DOM overhead).
 * - On Native: wraps children in a relative container with a root-level overlay host painted in `(zIndex, order)`
 *   so nested overlays pop out cleanly above `<ScrollView>`s without ever stacking UIKit `<Modal>`s.
 */
export function NativeOverlayBoundary({ children, onRegisterDismiss }: NativeOverlayBoundaryProps) {
  const storeRef = useRef<NativeOverlayStore | null>(null);
  const web = isWeb();
  const platformOs = getPlatformOs();
  if (!web && !storeRef.current) storeRef.current = createNativeOverlayStore();
  const store = web ? null : storeRef.current;

  useIsomorphicLayoutEffect(() => {
    if (!store || !onRegisterDismiss) return;
    onRegisterDismiss(() => store.dismissTop());
    return () => {
      onRegisterDismiss(null);
    };
  }, [store, onRegisterDismiss]);

  useEffect(() => {
    if (!store || platformOs !== "android" || onRegisterDismiss) return;
    const backHandler = getBackHandler();
    if (!backHandler) return;
    const subscription = backHandler.addEventListener("hardwareBackPress", () => store.dismissTop());
    return () => {
      subscription?.remove?.();
    };
  }, [store, platformOs, onRegisterDismiss]);

  if (web || !store) return <>{children}</>;
  return (
    <NativeOverlayContext.Provider value={store}>
      <View style={{ flex: 1, position: "relative" }}>
        {children}
        <NativeOverlayHost store={store} />
      </View>
    </NativeOverlayContext.Provider>
  );
}

/** True on native platforms when mounted inside a `<NativeOverlayBoundary>`. */
export function useInsideNativeOverlayBoundary(): boolean {
  const store = useContext(NativeOverlayContext);
  return !isWeb() && store !== null;
}

/**
 * Registers `node` into the nearest `<NativeOverlayBoundary>` when on native and `active` is true.
 * Returns `true` when hosted by a boundary (caller should return `null` in-place), or `false` on Web / standalone.
 */
export function useNativeOverlaySlot(
  id: string,
  active: boolean,
  layer: ZIndexLayer,
  node: ReactNode,
  options?: NativeOverlaySlotOptions,
): boolean {
  const store = useContext(NativeOverlayContext);
  const enabled = !isWeb() && store !== null;
  const onDismissRef = useRef(options?.onDismiss);
  onDismissRef.current = options?.onDismiss;
  const stableOnDismissRef = useRef<() => void>(() => {
    onDismissRef.current?.();
  });
  const hasOnDismiss = options?.onDismiss !== undefined;
  const dismissible = options?.dismissible;

  useIsomorphicLayoutEffect(() => {
    if (!enabled || !store) return;
    if (active) {
      store.upsert(id, layer, node, {
        ...(hasOnDismiss ? { onDismiss: stableOnDismissRef.current } : {}),
        ...(dismissible !== undefined ? { dismissible } : {}),
      });
    } else {
      store.remove(id);
    }
  }, [store, enabled, id, active, layer, node, hasOnDismiss, dismissible]);

  useIsomorphicLayoutEffect(() => {
    if (!enabled || !store) return;
    return () => {
      store.remove(id);
    };
  }, [store, enabled, id]);

  return enabled;
}

/**
 * Persistent single-`<Modal>` host for embedded narrow surfaces (Chat Footer, Space Cockpit) on native iOS.
 * Provides a `<NativeOverlayBoundary>` inside ONE native `<HostModal>` so all child dialogs switch and stack
 * cleanly in-tree with zero nested or same-tick `<HostModal>` swaps. Pass-through on Web.
 */
export function EmbeddedNativeModalHost({
  open,
  onRequestClose,
  children,
}: {
  open: boolean;
  onRequestClose?: () => void;
  children: ReactNode;
}) {
  const insideBoundary = useInsideNativeOverlayBoundary();
  const dismissTopRef = useRef<(() => boolean) | null>(null);
  const registerDismiss = useCallback((fn: (() => boolean) | null) => {
    dismissTopRef.current = fn;
  }, []);

  if (isWeb()) return <>{children}</>;
  if (insideBoundary) return open ? <>{children}</> : null;
  const HostModal = hostModalComponent();
  if (!HostModal) return open ? <NativeOverlayBoundary>{children}</NativeOverlayBoundary> : null;
  return (
    <HostModal
      visible={open}
      animationType="slide"
      transparent={false}
      onRequestClose={() => {
        if (dismissTopRef.current?.()) return;
        onRequestClose?.();
      }}
    >
      {open ? <NativeOverlayBoundary onRegisterDismiss={registerDismiss}>{children}</NativeOverlayBoundary> : null}
    </HostModal>
  );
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
