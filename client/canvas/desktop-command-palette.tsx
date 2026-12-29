import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import { createPaletteSearcher } from "./palette-search";
import type { WorkflowTranslate } from "./use-design-workflow";

export interface CommandPaletteItem {
  id: string;
  group: "mode" | "artboard" | "report" | "decision" | "comment" | "action";
  title: string;
  subtitle?: string;
  badge?: string;
  keywords?: string;
  icon: string;
  onSelect(): void;
}

export interface DesktopCommandPaletteProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  items: readonly CommandPaletteItem[];
  onClose(): void;
}

/**
 * Global Cmd/Ctrl+K command palette: Fuse.js-powered search over artboards, attached reports,
 * decisions, comments, workspace modes, and quick actions with ArrowUp/ArrowDown + Enter control.
 */
export function DesktopCommandPalette({ theme, t, items, onClose }: DesktopCommandPaletteProps) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<TextInput | null>(null);
  const executedRef = useRef(false);

  const searcher = useMemo(() => createPaletteSearcher(items), [items]);
  const filtered = useMemo(() => searcher.search(query), [searcher, query]);

  const visible = useMemo(() => filtered.slice(0, 60), [filtered]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, visible.length]);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const id = window.setTimeout(() => inputRef.current?.focus?.(), 0);
    return () => window.clearTimeout(id);
  }, []);

  const execute = (item: CommandPaletteItem | undefined) => {
    if (!item || executedRef.current) return;
    executedRef.current = true;
    onClose();
    item.onSelect();
  };

  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setActiveIndex((prev) => (visible.length > 0 ? (prev + 1) % visible.length : 0));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((prev) => (visible.length > 0 ? (prev - 1 + visible.length) % visible.length : 0));
      } else if (event.key === "Enter") {
        if (visible.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        execute(visible[activeIndex] ?? visible[0]);
      }
    };
    document.addEventListener("keydown", onKeyDown, false);
    return () => document.removeEventListener("keydown", onKeyDown, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeIndex, visible]);

  const webScrollY = { overflowY: "auto", overflowX: "hidden" } as object;

  return (
    <View
      testID="command-palette"
      style={{
        position: "absolute" as never,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 90,
        alignItems: "center",
        paddingTop: 64,
        backgroundColor: "rgba(15, 23, 42, 0.42)",
      }}
    >
      <Pressable
        testID="command-palette-backdrop"
        accessibilityRole="button"
        accessibilityLabel={t("close")}
        onPress={onClose}
        style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0 }}
      />
      <View
        style={
          {
            width: 560,
            maxWidth: "92%",
            maxHeight: "74%",
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
            boxShadow: "0px 18px 48px rgba(15, 23, 42, 0.28)",
          } as object
        }
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 14,
            minHeight: 46,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <Icon name="Search" size={15} color={muted} />
          <TextInput
            ref={inputRef}
            testID="command-palette-input"
            accessibilityLabel={t("commandPalettePlaceholder")}
            placeholder={t("commandPalettePlaceholder")}
            placeholderTextColor={muted}
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={() => execute(visible[activeIndex] ?? visible[0])}
            style={{
              flex: 1,
              minHeight: 34,
              color: colors.foreground,
              fontSize: FONT.body,
              outlineStyle: "none" as never,
            }}
          />
          {query ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cancel")}
              onPress={() => setQuery("")}
              style={{ width: 24, height: 24, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="X" size={13} color={muted} />
            </Pressable>
          ) : null}
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <Text style={{ color: muted, fontSize: 12, fontWeight: "600" }}>ESC</Text>
          </View>
        </View>

        <View style={{ maxHeight: 420, padding: 6, gap: 2, ...webScrollY }}>
          {visible.length === 0 ? (
            <View style={{ paddingVertical: 28, alignItems: "center" }}>
              <Text style={{ color: muted, fontSize: FONT.small }}>{t("commandPaletteEmpty")}</Text>
            </View>
          ) : (
            visible.map((item, idx) => {
              const active = idx === activeIndex;
              return (
                <Pressable
                  key={item.id}
                  testID={`command-item-${item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={item.title}
                  accessibilityState={{ selected: active }}
                  onPress={() => execute(item)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    minHeight: 38,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: active ? accentLine : "transparent",
                    backgroundColor: active ? accentSoft : pressed ? colors.surface2 : "transparent",
                  })}
                >
                  <Icon name={item.icon} size={15} color={active ? accentText : muted} />
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text
                      numberOfLines={1}
                      style={{
                        color: active ? accentText : colors.foreground,
                        fontSize: FONT.small,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {item.title}
                    </Text>
                    {item.subtitle ? (
                      <Text numberOfLines={1} style={{ color: muted, fontSize: FONT.meta }}>
                        {item.subtitle}
                      </Text>
                    ) : null}
                  </View>
                  {item.badge ? (
                    <View
                      style={{
                        paddingHorizontal: 6,
                        paddingVertical: 2,
                        borderRadius: 6,
                        backgroundColor: colors.surface2,
                      }}
                    >
                      <Text style={{ color: muted, fontSize: 12, fontWeight: "600" }}>{item.badge}</Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })
          )}
        </View>
      </View>
    </View>
  );
}
