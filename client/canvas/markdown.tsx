import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { parseInline, parseMarkdown, type MarkdownBlock, type MarkdownInline } from "../../shared/canvas/markdown";
import { toneColor } from "../kit";

export { parseInline, parseMarkdown, type MarkdownBlock, type MarkdownInline };

/** Renders inline Markdown runs uniformly across desktop and mobile report readers. */
export function renderMarkdownInlines(
  text: string,
  inlines: readonly MarkdownInline[] | undefined,
  color: string,
  accentColor: string,
): ReactNode[] {
  const spans = inlines?.length ? inlines : parseInline(text);
  return spans.map((span, index) => {
    if (span.type === "strong") return <Text key={index} style={{ fontWeight: "700", color }}>{span.text}</Text>;
    if (span.type === "em") return <Text key={index} style={{ fontStyle: "italic", color }}>{span.text}</Text>;
    if (span.type === "del") return <Text key={index} style={{ textDecorationLine: "line-through", color }}>{span.text}</Text>;
    if (span.type === "code") return <Text key={index} style={{ color: accentColor, fontFamily: "monospace" }}>{span.text}</Text>;
    if (span.type === "link") return <Text key={index} style={{ color: accentColor, textDecorationLine: "underline" }}>{span.text}</Text>;
    return <Text key={index} style={{ color }}>{span.text}</Text>;
  });
}

/** Renders a parsed GFM table block as a horizontally scrollable native View grid with readable column widths. */
export function MarkdownTable({
  theme,
  headers,
  rows,
  fontSize,
}: {
  theme: PluginTheme;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  fontSize: number;
}) {
  const { colors } = theme;
  const accent = toneColor(theme, "accent", "text");
  const minTableWidth = headers.length * 110;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator
      style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8 }}
      contentContainerStyle={{ minWidth: "100%" }}
    >
      <View style={{ minWidth: minTableWidth, flex: 1 }}>
        <View style={{ flexDirection: "row", backgroundColor: colors.surface1, borderBottomWidth: 1, borderBottomColor: colors.border }}>
          {headers.map((header, cellIndex) => (
            <View key={cellIndex} style={{ flex: 1, minWidth: 110, paddingHorizontal: 10, paddingVertical: 7 }}>
              <Text selectable style={{ color: colors.foreground, fontSize, fontWeight: "700" }}>
                {renderMarkdownInlines(header, undefined, colors.foreground, accent)}
              </Text>
            </View>
          ))}
        </View>
        {rows.map((row, rowIndex) => (
          <View
            key={rowIndex}
            style={{
              flexDirection: "row",
              borderBottomWidth: rowIndex < rows.length - 1 ? 1 : 0,
              borderBottomColor: colors.border,
            }}
          >
            {headers.map((_, cellIndex) => (
              <View key={cellIndex} style={{ flex: 1, minWidth: 110, paddingHorizontal: 10, paddingVertical: 6 }}>
                <Text selectable style={{ color: colors.foreground, fontSize }}>
                  {renderMarkdownInlines(row[cellIndex] ?? "", undefined, colors.foreground, accent)}
                </Text>
              </View>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}
