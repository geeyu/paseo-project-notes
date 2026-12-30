import type { PluginTheme } from "@getpaseo/plugin";
import { TextInput } from "@getpaseo/plugin/client/ui";
import type React from "react";
import { useEffect, useRef } from "react";
import { Text, View } from "react-native";
import { t } from "../../shared/text";
import { fontSize, radius, space, useOwnedText, type Hue, type Tone } from "../kit";
import { isWeb } from "../platform/capabilities";

/** 重点 is red and 置顶 amber: attention colors, which the kit keeps out of project marks. */
export const MARK_HUES = { high: "red", pinned: "amber" } as const satisfies Record<string, Hue>;

export const WORK_TYPES = ["requirement", "bug", "chore"] as const;
export const WORK_TYPE_TONES: Record<(typeof WORK_TYPES)[number], Tone> = { requirement: "info", bug: "warning", chore: "neutral" };
export const WORK_TYPE_LABELS = {
  get requirement() { return t("workType.requirement"); },
  get bug() { return t("workType.bug"); },
  get chore() { return t("workType.chore"); },
};

/** Small uppercase-free label above a group of controls. */
export function FieldLabel({ theme, children }: { theme: PluginTheme; children: string }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{children}</Text>;
}

/** Like the kit TextField, plus length limits, a bounded or filling (grow) multiline height and submit-on-enter. */
export function FormField({ theme, label, value, onChangeText, placeholder, multiline = false, grow = false, compact = false, minHeight, maxHeight, maxLength, autoFocus = false, editable = true, onSubmitEditing, accessibilityLabel, onPasteImages, onPasteFiles, corner, below, footer, onSelectionChange }: {
  theme: PluginTheme; label: string; value: string; onChangeText: (value: string) => void; placeholder?: string; multiline?: boolean; grow?: boolean; compact?: boolean; minHeight?: number; maxHeight?: number;
  maxLength?: number; autoFocus?: boolean; editable?: boolean; onSubmitEditing?: () => void; accessibilityLabel?: string;
  /* Web only: image files pasted into this field. The default paste is cancelled so no filename text lands in the body. */
  onPasteImages?: (files: File[]) => void;
  /* Web only: any pasted files plus the clipboard text, so the field can insert a reference. Return true to consume the paste. */
  onPasteFiles?: (files: File[], text: string) => boolean;
  /** A small control pinned to the field's bottom-right corner, e.g. the attach button. */
  corner?: React.ReactNode;
  /** Content glued under the input itself and above the footer, e.g. thumbnails of what the field now holds. */
  below?: React.ReactNode;
  /** One line under the field: paste progress, a rejection, or how to embed an image. */
  footer?: { text: string; tone?: "muted" | "danger" } | null;
  /** Caret position, so a pasted image lands where the cursor is. */
  onSelectionChange?: (start: number, end: number) => void;
}) {
  const { colors } = theme;
  // The native field owns the typed text; external rewrites (AI, paste, 载入最新) are pushed into it.
  const { input, seed, generation, onType } = useOwnedText(value, onChangeText, autoFocus);
  const wrapper = useRef<View>(null);
  const paste = useRef(onPasteImages); paste.current = onPasteImages;
  const pasteFiles = useRef(onPasteFiles); pasteFiles.current = onPasteFiles;
  // React Native Web has no onPaste prop; the DOM node behind the field is the only place to hear the clipboard.
  useEffect(() => {
    if (!isWeb() || (!onPasteImages && !onPasteFiles)) return;
    const node = wrapper.current as unknown as HTMLElement | null;
    if (!node || typeof node.addEventListener !== "function") return;
    const handler = (event: ClipboardEvent) => {
      const clipboard = event.clipboardData;
      if (pasteFiles.current) {
        const files = Array.from(clipboard?.files ?? []);
        const text = clipboard?.getData("text/plain") ?? "";
        if (files.length === 0 && !text.trim()) return;
        if (pasteFiles.current(files, text)) event.preventDefault();
        return;
      }
      const files = Array.from(clipboard?.files ?? []).filter(file => file.type.startsWith("image/"));
      if (files.length === 0 || !paste.current) return;
      event.preventDefault();
      paste.current(files);
    };
    node.addEventListener("paste", handler, true);
    return () => node.removeEventListener("paste", handler, true);
  }, [onPasteImages, onPasteFiles]);
  return <View ref={wrapper} style={{ gap: space.xs + 2, ...(grow ? { flexGrow: 1 } : {}) }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{label}</Text>
    {/* The corner control hangs off the input alone, so content passed as `below` cannot drag it down. */}
    <View style={{ position: "relative", ...(grow ? { flexGrow: 1 } : {}) }}>
      <TextInput key={generation} ref={input} accessibilityLabel={accessibilityLabel ?? label} defaultValue={seed} onChangeText={onType} placeholder={placeholder} placeholderTextColor={colors.foregroundMuted} multiline={multiline} editable={editable}
        maxLength={maxLength} onSubmitEditing={onSubmitEditing} returnKeyType={multiline ? "default" : "done"} blurOnSubmit={!multiline} textAlignVertical={multiline ? "top" : "center"}
        onSelectionChange={onSelectionChange ? event => onSelectionChange(event.nativeEvent.selection.start, event.nativeEvent.selection.end) : undefined}
        style={{ color: colors.foreground, backgroundColor: colors.surface2, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, minHeight: minHeight ?? (multiline ? 120 : 36), ...(maxHeight ? { maxHeight } : {}), ...(grow ? { flexGrow: 1 } : {}), paddingHorizontal: space.md, paddingVertical: space.sm, fontSize: 16, lineHeight: 20, opacity: editable ? 1 : 0.6 }} />
      {corner ? <View style={{ position: "absolute", right: space.xs + 2, bottom: 4 }}>{corner}</View> : null}
    </View>
    {below ?? null}
    {footer ? <Text style={{ color: footer.tone === "danger" ? colors.statusDanger : colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{footer.text}</Text> : null}
  </View>;
}
