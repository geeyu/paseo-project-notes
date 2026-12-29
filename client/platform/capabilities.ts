import * as PaseoClient from "@getpaseo/plugin/client";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import * as ReactNative from "react-native";
import { Linking, Platform, type TextStyle, type ViewStyle } from "react-native";
import { registerStoragePlatformGetter } from "./storage";

registerStoragePlatformGetter(() => Platform?.OS);

/** True when running on React Native Web (`Platform.OS === "web"`). */
export function isWeb(): boolean {
  return Platform?.OS === "web";
}

/** True when running on iOS native. */
export function isIos(): boolean {
  return Platform?.OS === "ios";
}

/** True when running on a non-web native platform (iOS / Android). */
export function isNative(): boolean {
  return Platform?.OS !== "web";
}

/** True when modals should render as single-layer fullscreen sheets (native or compact viewport). */
export function isSingleLayerModal(compact?: boolean): boolean {
  return !isWeb() || compact === true;
}

/** Canonical single-line non-wrapping text style token (mirrors `NO_WRAP_LABEL` without importing `kit.tsx`). */
export const webNowrapTextStyle: TextStyle = Platform?.OS === "web"
  ? ({ whiteSpace: "nowrap", flexShrink: 0 } as unknown as TextStyle)
  : { flexShrink: 0 };

/** Dynamic version of `webNowrapTextStyle` that tracks live `Platform.OS` changes in tests. */
export function getWebNowrapTextStyle(): TextStyle {
  return isWeb()
    ? ({ whiteSpace: "nowrap", flexShrink: 0 } as unknown as TextStyle)
    : { flexShrink: 0 };
}

/** Web-only pointer hover handlers; empty object on native platforms. */
export function webHoverProps(onHoverChange: (hovered: boolean) => void): Record<string, unknown> {
  return isWeb()
    ? { onPointerEnter: () => onHoverChange(true), onPointerLeave: () => onHoverChange(false) }
    : {};
}

/** Cross-platform max-height style for modal scroll containers (`vh` on web, numeric px on native). */
export function webViewportMaxHeight(windowHeight: number, ratio = 0.85, minHeight = 320): ViewStyle {
  if (isWeb()) {
    return { maxHeight: `${Math.round(ratio * 100)}vh` as never };
  }
  return { maxHeight: Math.max(minHeight, Math.round(windowHeight * ratio)) };
}

/** Reads `location.hostname` on web; returns `null` on native or when unavailable. */
export function readWebLocationHostname(): string | null {
  if (!isWeb()) return null;
  try {
    const hostname = globalThis.location?.hostname;
    return typeof hostname === "string" && hostname ? hostname : null;
  } catch {
    return null;
  }
}

/** Synchronously opens a URL in a new tab on web when `window.open` is available; returns false on native or if blocked. */
export function tryOpenWebUrlSync(url: string): boolean {
  if (!isWeb()) return false;
  if (typeof window === "undefined" || typeof window.open !== "function") return false;
  try {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens an external URL across Paseo desktop, web, and mobile:
 * prefers an injected/host `openExternalUrl`, falls back to guarded `window.open` on web,
 * and `Linking.openURL` on native platforms.
 */
export async function openExternalUrl(
  url: string,
  hostOpen?: (target: string) => Promise<void> | void,
): Promise<boolean> {
  const trimmed = url.trim();
  if (!trimmed) return false;
  const nativeOpen = hostOpen ?? (PaseoClient as { openExternalUrl?: (target: string) => Promise<void> }).openExternalUrl;
  if (typeof nativeOpen === "function") {
    await nativeOpen(trimmed);
    return true;
  }
  if (isWeb()) {
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(trimmed, "_blank", "noopener,noreferrer");
      return true;
    }
    return false;
  }
  if (typeof Linking?.openURL === "function") {
    await Linking.openURL(trimmed);
    return true;
  }
  return false;
}

/** Copies text via Paseo's clipboard helper with a web-guarded `navigator.clipboard` fallback. */
export async function copyTextToClipboard(
  text: string,
  hostCopy?: (value: string) => Promise<void> | void,
): Promise<boolean> {
  if (!text) return false;
  const copyFn = hostCopy ?? (PaseoUi as { copyText?: (value: string) => Promise<void> }).copyText;
  if (typeof copyFn === "function") {
    try {
      await copyFn(text);
      return true;
    } catch {
      // Fall through to web clipboard fallback when available.
    }
  }
  if (isWeb()) {
    try {
      const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (clipboard?.writeText) {
        await clipboard.writeText(text);
        return true;
      }
    } catch {
      // Clipboard API blocked or unavailable.
    }
  }
  return false;
}

/** True when running on web and the browser tab is currently hidden. */
export function isDocumentHidden(): boolean {
  if (!isWeb()) return false;
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/**
 * Cross-platform visibility subscription:
 * - Web: listens to `document` `visibilitychange` (guarded on `Platform.OS === "web"`).
 * - Native: listens to React Native `AppState` `change`.
 */
export function subscribeVisibility(listener: (visible: boolean) => void): () => void {
  if (isWeb()) {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
      return () => undefined;
    }
    const onChange = () => {
      listener(document.visibilityState !== "hidden");
    };
    document.addEventListener("visibilitychange", onChange);
    return () => {
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onChange);
      }
    };
  }
  let appState: typeof ReactNative.AppState | undefined;
  try {
    appState = ReactNative.AppState;
  } catch {
    appState = undefined;
  }
  if (typeof appState?.addEventListener !== "function") return () => undefined;
  const sub = appState.addEventListener("change", state => {
    listener(state !== "background" && state !== "inactive");
  });
  return () => {
    sub?.remove?.();
  };
}

/** True when running on web and a browser `window` object is available. */
export function hasWebWindow(): boolean {
  return isWeb() && typeof window !== "undefined";
}

/** True when running on web and a browser `document` object is available. */
export function hasWebDocument(): boolean {
  return isWeb() && typeof document !== "undefined";
}

/** Returns the browser `document` when running on web; `null` on native or when unavailable. */
export function getWebDocument(): Document | null {
  return isWeb() && typeof document !== "undefined" ? document : null;
}

/** Reserves space for macOS traffic-light window controls when fullscreen inside windowed Paseo Desktop. */
export function needsMacTrafficLightPadding(fullscreen: boolean): boolean {
  if (!fullscreen || !isWeb()) return false;
  const g = globalThis as {
    paseoDesktop?: unknown;
    navigator?: { platform?: string; userAgent?: string };
    document?: { fullscreenElement?: unknown };
    screen?: { width?: number; height?: number };
    innerWidth?: number;
    innerHeight?: number;
  };
  if (!g.paseoDesktop || !g.navigator) return false;
  if (!/Mac/i.test(g.navigator.platform || g.navigator.userAgent || "")) return false;
  const nativeFull =
    Boolean(g.document?.fullscreenElement) ||
    (g.screen !== undefined &&
      g.innerWidth === g.screen.width &&
      g.innerHeight === g.screen.height);
  return !nativeFull;
}

/**
 * Subscribes to a browser `window` event when running on web (`Platform.OS === "web"`).
 * Returns a cleanup callback; clean no-op on native platforms or when `window` is unavailable.
 */
export function subscribeWebWindowEvent<K extends keyof WindowEventMap>(
  type: K,
  listener: (event: WindowEventMap[K]) => void,
  options?: boolean | AddEventListenerOptions,
): () => void {
  if (!isWeb()) return () => undefined;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  if (options !== undefined) {
    window.addEventListener(type, listener, options);
  } else {
    window.addEventListener(type, listener);
  }
  return () => {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      if (options !== undefined) {
        window.removeEventListener(type, listener, options);
      } else {
        window.removeEventListener(type, listener);
      }
    }
  };
}

/** Reads browser `window.innerWidth`/`window.innerHeight` on web; returns fallback dimensions on native or when unavailable. */
export function getWebViewportSize(fallback = { width: 1280, height: 800 }): { width: number; height: number } {
  if (isWeb() && typeof window !== "undefined") {
    return {
      width: window.innerWidth || fallback.width,
      height: window.innerHeight || fallback.height,
    };
  }
  return { width: fallback.width, height: fallback.height };
}

/**
 * Schedules a callback on the next browser animation frame when on web and `requestAnimationFrame` is available.
 * When unavailable, runs synchronously if `fallbackSync` is true, and returns a safe cancel callback.
 */
export function requestWebAnimationFrame(
  callback: () => void,
  options?: { fallbackSync?: boolean },
): () => void {
  if (isWeb() && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    const id = window.requestAnimationFrame(() => callback());
    return () => {
      if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(id);
      }
    };
  }
  if (options?.fallbackSync) callback();
  return () => undefined;
}

/** Subscribes to web `pagehide`/`beforeunload` flushes; clean no-op on native platforms. */
export function subscribePageUnload(listener: () => void): () => void {
  if (!isWeb()) return () => undefined;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  window.addEventListener("pagehide", listener);
  window.addEventListener("beforeunload", listener);
  return () => {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", listener);
      window.removeEventListener("beforeunload", listener);
    }
  };
}
