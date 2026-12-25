import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { IconButton, Spacer, fontSize, hairline, radius, space } from "./kit";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";

/**
 * Wide centered dialog for long-form surfaces (task detail) that need more room than the host's 520px Modal.
 * Renders inside the plugin surface with a backdrop, header close button and Esc handling.
 */
export function WideSheet({ theme, title, open, onClose, onMore, moreLabel, actions, maxWidth = 860, scroll = true, children }: {
  theme: PluginTheme; title: string; open: boolean; onClose(): void; onMore?: () => void; moreLabel?: string; actions?: ReactNode; maxWidth?: number; scroll?: boolean; children: ReactNode;
}) {
  const { colors } = theme;
  const dialogRef = useRef<unknown>(null);
  useEffect(() => {
    if (!open || Platform?.OS !== "web" || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // If a nested modal or dialog sits above this sheet, let that topmost layer handle Escape first.
      if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
        const dialogs = document.querySelectorAll('[role="dialog"], [aria-modal="true"]');
        if (dialogs.length > 0 && dialogRef.current && dialogs[dialogs.length - 1] !== dialogRef.current) return;
      }
      // Capture phase so one Escape closes only this sheet, never a modal stacked underneath it.
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("keydown", onKey, true);
      }
    };
  }, [open, onClose]);
  if (!open) return null;
  return <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 40, alignItems: "center", justifyContent: "center", padding: space.lg }}>
    <Pressable accessibilityRole="button" accessibilityLabel={t("spacePanelUi.close")} onPress={onClose}
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: "rgba(0,0,0,0.55)" }} />
    <View ref={dialogRef as never} role="dialog" aria-label={title} style={{ width: "100%", maxWidth, ...(scroll ? { maxHeight: "90%" } : { height: "86%" }), overflow: "hidden", borderRadius: radius.lg, borderWidth: hairline,
      borderColor: colors.border, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 48, paddingHorizontal: space.lg,
        borderBottomWidth: hairline, borderBottomColor: colors.border }}>
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{title}</Text>
        <Spacer />
        {actions}
        {onMore ? <IconButton theme={theme} icon="Ellipsis" label={moreLabel ?? t("detail.more")} onPress={onMore} /> : null}
        <IconButton theme={theme} icon="X" label={t("spacePanelUi.close")} onPress={onClose} />
      </View>
      {scroll ? <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={{ padding: space.xl, gap: space.lg }}>
        {children}
      </ScrollView> : <View style={{ flex: 1, minHeight: 0 }}>{children}</View>}
    </View>
  </View>;
}
