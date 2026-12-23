import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { t } from "../shared/text";
import { hairline } from "./kit";

declare const require: ((id: string) => unknown) | undefined;

/** Mounts an overlay on document.body when the host exposes react-dom, so it stays above the composer and chat chrome. */
export function portal(node: ReactNode): ReactNode {
  if (Platform.OS !== "web" || typeof document === "undefined") return node;
  try {
    // Keep the specifier indirect so Paseo's client compiler (which does not externalize react-dom) never bundles it into native/mobile stubs.
    const reactDomModule = "react-dom";
    const rd = typeof require === "function" ? require(reactDomModule) as { createPortal?: (child: ReactNode, container: Element) => ReactNode } | null : null;
    if (rd?.createPortal) return rd.createPortal(node, document.body);
  } catch { /* host without react-dom: fall back to the fixed overlay */ }
  return node;
}

export function useEscape(close: () => void, enabled = true) {
  useEffect(() => {
    if (!enabled || Platform.OS !== "web" || typeof window === "undefined") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Let inner confirmation overlays handle Escape first without closing the outer modal.
      if (typeof document !== "undefined" && document.querySelector?.('[data-testid="confirm-backdrop"]')) return;
      // Closing the dialog must not reach Paseo's global Esc handler (which interrupts the running task).
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [close, enabled]);
}

/** Centered desktop modal shell with optional edge-to-edge fullscreen expansion and capture-phase Esc. */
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
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: fullscreen ? colors.surface0 : "rgba(15, 23, 42, 0.48)" }} />
    <View {...({ role: "dialog", "aria-modal": "true", "aria-label": title, "data-fullscreen": fullscreen ? "true" : "false" } as object)}
      style={frameStyle as object}>
      {children}
    </View>
  </View>);
}
