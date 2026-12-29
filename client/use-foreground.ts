import { useSyncExternalStore } from "react";
import * as ReactNative from "react-native";
import type { AppStateStatus } from "react-native";

/** iOS reports `inactive` for the notification shade, calls and the app switcher; it hides the view like `background`. */
export const isForeground = (state: AppStateStatus | null | undefined) => state !== "background" && state !== "inactive";

function readAppState(): typeof ReactNative.AppState | undefined {
  try { return ReactNative.AppState; } catch { return undefined; }
}

// One AppState subscription shared by every poller and animation of the plugin, instead of one per hook.
let current = isForeground(readAppState()?.currentState);
const listeners = new Set<() => void>();
let subscription: { remove?: () => void } | undefined;

function getSnapshot(): boolean {
  if (!subscription) {
    current = isForeground(readAppState()?.currentState);
  }
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!subscription) {
    const appState = readAppState();
    current = isForeground(appState?.currentState);
    if (typeof appState?.addEventListener === "function") {
      subscription = appState.addEventListener("change", state => {
        const next = isForeground(state);
        if (next !== current) { current = next; for (const notify of listeners) notify(); }
      }) ?? {};
    }
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { subscription?.remove?.(); subscription = undefined; }
  };
}

/** True while the app is in the foreground. On web, React Native Web maps page visibility onto AppState. */
export function useForeground(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
