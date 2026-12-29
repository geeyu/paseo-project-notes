import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import type { MarkdownBlock, MarkdownInline } from "../../shared/canvas/markdown-schema";
import { toneColor } from "../kit";

export type { MarkdownBlock, MarkdownInline };

const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)*\s*\|?\s*$/;

/** Lightweight zero-dependency inline Markdown fallback when pre-parsed server inlines are absent. */
export function parseInline(text: string): MarkdownInline[] {
  if (!text) return [];
  const out: MarkdownInline[] = [];
  let cursor = 0;
  INLINE_RE.lastIndex = 0;
  for (let match = INLINE_RE.exec(text); match; match = INLINE_RE.exec(text)) {
    if (match.index > cursor) out.push({ type: "text", text: text.slice(cursor, match.index) });
    if (match[1] !== undefined) out.push({ type: "code", text: match[1] });
    else if (match[2] !== undefined) out.push({ type: "strong", text: match[2] });
    else if (match[3] !== undefined) out.push({ type: "del", text: match[3] });
    else if (match[4] !== undefined) out.push({ type: "em", text: match[4] });
    else if (match[5] !== undefined && match[6] !== undefined) out.push({ type: "link", text: match[5] || match[6], href: match[6] });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) out.push({ type: "text", text: text.slice(cursor) });
  return out;
}

function splitTableCells(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

/** Lightweight zero-dependency Markdown block fallback when legacy payloads omit server pre-parsed `blocks`. */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) { i += 1; continue; }
    const fence = /^```([^\s`]*)/.exec(trimmed);
    if (fence) {
      const codeLines: string[] = [];
      for (i += 1; i < lines.length && !lines[i]!.trim().startsWith("```"); i += 1) codeLines.push(lines[i]!);
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", text: codeLines.join("\n"), ...(fence[1] ? { lang: fence[1] } : {}) });
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const text = heading[2]!.trim();
      blocks.push({ type: "heading", level: heading[1]!.length, text, inlines: parseInline(text) });
      i += 1;
      continue;
    }
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) { blocks.push({ type: "rule" }); i += 1; continue; }
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      for (; i < lines.length && lines[i]!.trim().startsWith(">"); i += 1) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
      }
      const text = quoteLines.join(" ").trim();
      blocks.push({ type: "quote", text, inlines: parseInline(text) });
      continue;
    }
    if (trimmed.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      const headers = splitTableCells(trimmed);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.trim().includes("|"); i += 1) rows.push(splitTableCells(lines[i]!));
      blocks.push({
        type: "table",
        headers,
        rows,
        headerInlines: headers.map(parseInline),
        rowInlines: rows.map((row) => row.map(parseInline)),
      });
      continue;
    }
    const listMatch = /^([-*+]|\d+\.)\s+(.*)$/.exec(trimmed);
    if (listMatch) {
      const ordered = /\d+\./.test(listMatch[1]!);
      const items: string[] = [];
      const itemInlines: MarkdownInline[][] = [];
      const itemRe = ordered ? /^\d+\.\s+(.*)$/ : /^[-*+]\s+(.*)$/;
      while (i < lines.length) {
        const m = itemRe.exec(lines[i]!.trim());
        if (!m) break;
        const body = m[1]!.replace(/^\[([ xX])\]\s+/, (_, check: string) => (check === " " ? "☐ " : "☑ "));
        items.push(body);
        itemInlines.push(parseInline(body));
        i += 1;
      }
      blocks.push({ type: "list", ordered, items, itemInlines });
      continue;
    }
    const para: string[] = [trimmed];
    for (i += 1; i < lines.length; i += 1) {
      const next = lines[i]!.trim();
      if (!next || /^(?:```|#{1,6}\s|>|[-*+]\s|\d+\.\s|(?:[-*_]\s*){3,}$)/.test(next)) break;
      if (next.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) break;
      para.push(next);
    }
    const text = para.join(" ").trim();
    blocks.push({ type: "paragraph", text, inlines: parseInline(text) });
  }
  return blocks;
}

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
  headerInlines,
  rowInlines,
  fontSize,
}: {
  theme: PluginTheme;
  headers: readonly string[];
  rows: readonly (readonly string[])[];
  headerInlines?: readonly (readonly MarkdownInline[])[];
  rowInlines?: readonly (readonly (readonly MarkdownInline[])[])[];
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
                {renderMarkdownInlines(header, headerInlines?.[cellIndex], colors.foreground, accent)}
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
                  {renderMarkdownInlines(row[cellIndex] ?? "", rowInlines?.[rowIndex]?.[cellIndex], colors.foreground, accent)}
                </Text>
              </View>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}
