import type { PluginTheme } from "@getpaseo/plugin";
import { createElement, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { AttachedReportMeta, CompareReportBody } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { describeError } from "./types";
import { toneColor } from "../kit";

export type Translate = (key: string, values?: Record<string, string | number>) => string;
export const FONT = { meta: 12, small: 13, body: 14, title: 16, heading: 18 } as const;

export function reportKindKey(kind: AttachedReportMeta["kind"]): string {
  return kind === "research" ? "reportKind_research" : kind === "review" ? "reportKind_review" : kind === "verify" ? "reportKind_verify" : "reportKind_note";
}

export interface ReportContent {
  meta: AttachedReportMeta;
  markdown?: string;
  html?: string;
  compare?: CompareReportBody;
}

export type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "quote"; text: string }
  | { type: "code"; text: string }
  | { type: "rule" }
  | { type: "list"; ordered: boolean; items: string[] };

export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length === 0) return;
    blocks.push({ type: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index] ?? "")) {
        code.push(lines[index] ?? "");
        index += 1;
      }
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) { flush(); blocks.push({ type: "heading", level: heading[1]!.length, text: heading[2]!.trim() }); continue; }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flush(); blocks.push({ type: "rule" }); continue; }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const quoted: string[] = [quote[1] ?? ""];
      while (index + 1 < lines.length && /^\s*>\s?/.test(lines[index + 1] ?? "")) { index += 1; quoted.push(/^\s*>\s?(.*)$/.exec(lines[index] ?? "")?.[1] ?? ""); }
      blocks.push({ type: "quote", text: quoted.join(" ") });
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flush();
      const isOrdered = ordered !== null;
      const items: string[] = [(bullet?.[1] ?? ordered?.[1] ?? "").trim()];
      while (index + 1 < lines.length) {
        const next = lines[index + 1] ?? "";
        const nextItem = isOrdered ? /^\s*\d+[.)]\s+(.*)$/.exec(next) : /^\s*[-*+]\s+(.*)$/.exec(next);
        if (!nextItem) break;
        index += 1;
        items.push((nextItem[1] ?? "").trim());
      }
      blocks.push({ type: "list", ordered: isOrdered, items });
      continue;
    }
    if (line.trim() === "") { flush(); continue; }
    paragraph.push(line.trim());
  }
  flush();
  return blocks;
}

/** Attached report reader: Markdown, comparison report (screenshots + checklist) or read-only HTML. */
export function DesktopReport({ theme, meta, artboards, load, t }: {
  theme: PluginTheme; meta: AttachedReportMeta; artboards: ArtboardView[]; load(): Promise<ReportContent>; t: Translate;
}) {
  const colors = theme.colors;
  const [content, setContent] = useState<ReportContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [compareTab, setCompareTab] = useState<"pairs" | "checklist">("pairs");
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    load().then(next => { if (!live) return; setContent(next); setLoading(false); }, (failure: unknown) => { if (!live) return; setError(describeError(failure)); setLoading(false); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta.id, meta.updatedAt, attempt]);

  if (loading) return <View style={{ padding: 24 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportLoading")}</Text></View>;
  if (error) return <View style={{ padding: 24, gap: 10 }}>
    <Text style={{ color: colors.statusDanger ?? toneColor(theme, "accent", "text"), fontSize: FONT.small }}>{t("reportFailed", { error })}</Text>
    <Pressable accessibilityRole="button" accessibilityLabel={t("retry")} onPress={() => setAttempt(value => value + 1)} style={{ alignSelf: "flex-start", paddingHorizontal: 12, minHeight: 30, justifyContent: "center", borderRadius: 8, backgroundColor: colors.accent }}>
      <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>{t("retry")}</Text>
    </Pressable>
  </View>;
  if (!content) return null;

  if (content.compare) {
    const compare = content.compare;
    const verdictLabel = compare.verdict === "pass" ? t("reportVerdictPass") : compare.verdict === "pass_with_notes" ? t("reportVerdictPassWithNotes") : t("reportVerdictBlocked");
    const verdictColor = compare.verdict === "pass" ? (colors.statusSuccess ?? toneColor(theme, "accent", "text")) : compare.verdict === "blocked" ? (colors.statusDanger ?? toneColor(theme, "accent", "text")) : (colors.statusWarning ?? toneColor(theme, "accent", "text"));
    return <View style={{ padding: 18, gap: 12 }}>
      <View style={{ gap: 6, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ color: verdictColor, fontSize: FONT.meta, fontWeight: "700" }}>{verdictLabel}</Text>
          {content.compare.baselineVersion || meta.baselineVersion ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta }}>{content.compare.baselineVersion ?? meta.baselineVersion}</Text> : null}
        </View>
        <Text selectable style={{ color: colors.foreground, fontSize: FONT.body, lineHeight: 20 }}>{compare.summary}</Text>
      </View>
      <View style={{ flexDirection: "row", gap: 4 }}>
        {(["pairs", "checklist"] as const).map(key => {
          const on = compareTab === key;
          const label = key === "pairs" ? t("reportTabCompare") : t("reportTabChecklist");
          return <Pressable key={key} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: on }} onPress={() => setCompareTab(key)}
            style={{ flex: 1, minHeight: 32, alignItems: "center", justifyContent: "center", borderRadius: 7, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.surface2 : colors.surface0 }}>
            <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: FONT.small, fontWeight: on ? "600" : "400" }}>{label}</Text>
          </Pressable>;
        })}
      </View>
      {compareTab === "pairs" ? (compare.pairs.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportPairsEmpty")}</Text>
        : compare.pairs.map((pair, index) => {
          const design = artboards.find(artboard => artboard.id === pair.artboardId) ?? null;
          const reference = artboards.find(artboard => artboard.file === pair.referenceFile) ?? null;
          return <View key={index} style={{ gap: 8, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{pair.title}</Text>
              <Text style={{ color: pair.matched ? (colors.statusSuccess ?? toneColor(theme, "accent", "text")) : (colors.statusWarning ?? toneColor(theme, "accent", "text")), fontSize: FONT.meta, fontWeight: "600" }}>{pair.matched ? t("reportPairMatched") : t("reportPairUnmatched")}</Text>
            </View>
            {pair.note ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 18 }}>{pair.note}</Text> : null}
            <View style={{ flexDirection: "row", gap: 10 }}>
              <View style={{ flex: 1, height: 260, borderRadius: 8, borderWidth: 1, borderColor: colors.border, overflow: "hidden", alignItems: "center", justifyContent: "center", backgroundColor: colors.surface0 }}>
                {design?.image ? <View style={{ width: "100%", height: "100%" }}>{createElement("img", { src: design.image, alt: pair.title, style: { width: "100%", height: "100%", objectFit: "contain" } } as never)}</View>
                  : design?.html ? createElement("iframe", { title: pair.title, sandbox: "allow-scripts", srcDoc: design.html, style: { border: 0, width: "100%", height: "100%", background: "#fff" } } as never)
                    : <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportShowDesign")}</Text>}
              </View>
              <View style={{ flex: 1, height: 260, borderRadius: 8, borderWidth: 1, borderColor: colors.border, overflow: "hidden", alignItems: "center", justifyContent: "center", backgroundColor: colors.surface0 }}>
                {reference?.image ? <View style={{ width: "100%", height: "100%" }}>{createElement("img", { src: reference.image, alt: pair.title, style: { width: "100%", height: "100%", objectFit: "contain" } } as never)}</View>
                  : <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportPairNoImage")}</Text>}
              </View>
            </View>
          </View>;
        }))
        : compare.checklist.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportChecklistEmpty")}</Text>
          : compare.checklist.map(item => <View key={item.id} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <Text style={{ color: item.checked ? (colors.statusSuccess ?? toneColor(theme, "accent", "text")) : colors.foregroundMuted, fontSize: FONT.title, fontWeight: "700" }}>{item.checked ? "✓" : "○"}</Text>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{item.label}</Text>
              <Text style={{ color: item.checked ? (colors.statusSuccess ?? toneColor(theme, "accent", "text")) : colors.foregroundMuted, fontSize: FONT.meta }}>{item.checked ? t("reportChecklistChecked") : t("reportChecklistUnchecked")}</Text>
              {item.evidence ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small, lineHeight: 18 }}>{item.evidence}</Text> : null}
            </View>
          </View>)}
    </View>;
  }
  if (content.html !== undefined) {
    return <View style={{ flex: 1, minHeight: 0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 16, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta }}>{t("reportHtmlHint")}</Text>
      </View>
      <View style={{ height: 720, borderWidth: 1, borderColor: colors.border }}>
        {createElement("iframe", { title: meta.title, sandbox: "allow-scripts", srcDoc: content.html, style: { border: 0, width: "100%", height: "100%", background: "#fff" } } as never)}
      </View>
    </View>;
  }
  const blocks = parseMarkdown(content.markdown ?? "");
  return <View style={{ padding: 18, gap: 10 }}>
    {blocks.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{t("reportMarkdownEmpty")}</Text>
      : blocks.map((block, index) => {
        if (block.type === "heading") {
          const size = block.level <= 1 ? 20 : block.level === 2 ? FONT.title : FONT.body;
          return <Text key={index} selectable style={{ color: colors.foreground, fontSize: size, fontWeight: "700", lineHeight: size + 6 }}>{block.text}</Text>;
        }
        if (block.type === "paragraph") return <Text key={index} selectable style={{ color: colors.foreground, fontSize: FONT.body, lineHeight: 21 }}>{block.text}</Text>;
        if (block.type === "quote") return <View key={index} style={{ borderLeftWidth: 3, borderLeftColor: colors.border, paddingLeft: 10 }}><Text selectable style={{ color: colors.foregroundMuted, fontSize: FONT.body, lineHeight: 20 }}>{block.text}</Text></View>;
        if (block.type === "rule") return <View key={index} style={{ height: 1, backgroundColor: colors.border }} />;
        if (block.type === "code") return <View key={index} style={{ padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text selectable style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 18, fontFamily: "monospace" }}>{block.text}</Text>
        </View>;
        return <View key={index} style={{ gap: 3 }}>
          {block.items.map((item, itemIndex) => <Text key={itemIndex} selectable style={{ color: colors.foreground, fontSize: FONT.body, lineHeight: 21 }}>{`${block.ordered ? `${itemIndex + 1}.` : "·"} ${item}`}</Text>)}
        </View>;
      })}
  </View>;
}
