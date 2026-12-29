import type { PluginTheme } from "@getpaseo/plugin";
import { HtmlFrame, type HtmlFrameHandle, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Image, Pressable, Text, View } from "react-native";
import type { AttachedReportMeta, CompareReportBody } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { HOST_CAPS, PROTOCOL_MARK, RUNTIME_REV } from "../../shared/canvas/runtime-protocol";
import { MarkdownTable, parseMarkdown, renderMarkdownInlines, type MarkdownBlock } from "./markdown";
import { parseRuntimeMessage, previewHtml } from "./preview";
import { toneColor } from "../kit";

export { parseMarkdown, type MarkdownBlock };

export interface ReportContent {
  meta: AttachedReportMeta;
  markdown?: string;
  blocks?: MarkdownBlock[];
  html?: string;
  compare?: CompareReportBody;
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface MobileReportProps {
  theme: PluginTheme;
  meta: AttachedReportMeta;
  artboards: ArtboardView[];
  load(): Promise<ReportContent>;
  t: Translate;
}

const space = { xs: 4, sm: 8, md: 12, lg: 16 } as const;
const font = { meta: 12, small: 13, body: 14, title: 16, heading: 20 } as const;
const radius = { sm: 6, md: 8, lg: 12, full: 999 } as const;

/** Native reading view for one attached report: Markdown reader, comparison cards or read-only HTML. */
export function MobileReport({ theme, meta, artboards, load, t }: MobileReportProps) {
  const { colors } = theme;
  const [content, setContent] = useState<ReportContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    load().then(
      (next) => {
        if (!live) return;
        setContent(next);
        setLoading(false);
      },
      (failure: unknown) => {
        if (!live) return;
        setError(failure instanceof Error ? failure.message : String(failure));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
    // The report is fetched once per id/update; a retry bumps attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta.id, meta.updatedAt, attempt]);

  if (loading) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.lg }}>
        <ActivityIndicator size="small" color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>{t("reportLoading")}</Text>
      </View>
    );
  }
  if (error) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.md, padding: space.lg }}>
        <Text style={{ color: colors.statusDanger, fontSize: font.small, textAlign: "center" }}>{t("reportFailed", { error })}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("retry")}
          onPress={() => setAttempt((value) => value + 1)}
          style={{ minHeight: 44, paddingHorizontal: 16, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: colors.accent }}
        >
          <Text style={{ color: colors.accentForeground, fontSize: font.body, fontWeight: "600" }}>{t("retry")}</Text>
        </Pressable>
      </View>
    );
  }
  if (!content) return null;

  if (content.compare) {
    return (
      <CompareReader
        theme={theme}
        content={content.compare}
        artboards={artboards}
        t={t}
        meta={meta}
      />
    );
  }
  if (content.html !== undefined) {
    return (
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: 1, borderBottomColor: colors.border }}>
          <Icon name="ShieldCheck" size={14} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: font.meta }}>{t("reportHtmlHint")}</Text>
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }}>
          <HtmlFrame html={content.html} autoHeight={{ min: 240, max: 12000 }} scrollEnabled />
        </ScrollView>
      </View>
    );
  }
  const markdown = content.markdown ?? "";
  const blocks = content.blocks ?? parseMarkdown(markdown);
  const accent = toneColor(theme, "accent", "text");
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: 96 }}>
      {blocks.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>{t("reportMarkdownEmpty")}</Text>
      ) : (
        blocks.map((block, index) => {
          if (block.type === "heading") {
            const size = block.level <= 1 ? font.heading : block.level === 2 ? font.title : font.body;
            return (
              <Text key={index} selectable style={{ color: colors.foreground, fontSize: size, fontWeight: "700", lineHeight: size + 6 }}>
                {renderMarkdownInlines(block.text, block.inlines, colors.foreground, accent)}
              </Text>
            );
          }
          if (block.type === "paragraph") {
            return (
              <Text key={index} selectable style={{ color: colors.foreground, fontSize: font.body, lineHeight: 22 }}>
                {renderMarkdownInlines(block.text, block.inlines, colors.foreground, accent)}
              </Text>
            );
          }
          if (block.type === "quote") {
            return (
              <View key={index} style={{ borderLeftWidth: 3, borderLeftColor: colors.border, paddingLeft: space.md, paddingVertical: space.xs }}>
                <Text selectable style={{ color: colors.foregroundMuted, fontSize: font.body, lineHeight: 21 }}>
                  {renderMarkdownInlines(block.text, block.inlines, colors.foregroundMuted, accent)}
                </Text>
              </View>
            );
          }
          if (block.type === "rule") {
            return <View key={index} style={{ height: 1, backgroundColor: colors.border }} />;
          }
          if (block.type === "code") {
            return (
              <ScrollView key={index} horizontal showsHorizontalScrollIndicator={false} style={{ borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
                <Text selectable style={{ color: colors.foreground, fontSize: font.meta, lineHeight: 18, fontFamily: "monospace", padding: space.md }}>
                  {block.text}
                </Text>
              </ScrollView>
            );
          }
          if (block.type === "table") {
            return <MarkdownTable key={index} theme={theme} headers={block.headers} rows={block.rows} fontSize={font.small} />;
          }
          return (
            <View key={index} style={{ gap: 4 }}>
              {block.items.map((item, itemIndex) => (
                <View key={itemIndex} style={{ flexDirection: "row", gap: space.sm, alignItems: "flex-start" }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: font.body, lineHeight: 22 }}>
                    {block.ordered ? `${itemIndex + 1}.` : "·"}
                  </Text>
                  <Text selectable style={{ flex: 1, color: colors.foreground, fontSize: font.body, lineHeight: 22 }}>
                    {renderMarkdownInlines(item, block.itemInlines?.[itemIndex], colors.foreground, accent)}
                  </Text>
                </View>
              ))}
            </View>
          );
        })
      )}
    </ScrollView>
  );
}

function CompareReader({
  theme,
  content,
  artboards,
  t,
  meta,
}: {
  theme: PluginTheme;
  content: CompareReportBody;
  artboards: ArtboardView[];
  t: Translate;
  meta: AttachedReportMeta;
}) {
  const { colors } = theme;
  const [tab, setTab] = useState<"pairs" | "checklist">("pairs");
  const verdictLabel =
    content.verdict === "pass"
      ? t("reportVerdictPass")
      : content.verdict === "pass_with_notes"
        ? t("reportVerdictPassWithNotes")
        : t("reportVerdictBlocked");
  const verdictColor =
    content.verdict === "pass" ? colors.statusSuccess : content.verdict === "blocked" ? colors.statusDanger : colors.statusWarning;
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: 96 }}>
      <View style={{ gap: space.sm, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, padding: space.md }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
          <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
            <Text style={{ color: verdictColor, fontSize: font.meta, fontWeight: "700" }}>{verdictLabel}</Text>
          </View>
          {content.baselineVersion ?? meta.baselineVersion ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: font.meta }}>{content.baselineVersion ?? meta.baselineVersion}</Text>
          ) : null}
        </View>
        <Text selectable style={{ color: colors.foreground, fontSize: font.body, lineHeight: 21 }}>{content.summary}</Text>
      </View>

      <View style={{ flexDirection: "row", gap: space.xs, padding: 3, borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
        {(["pairs", "checklist"] as const).map((key) => {
          const on = tab === key;
          const label = key === "pairs" ? t("reportTabCompare") : t("reportTabChecklist");
          return (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{ selected: on }}
              onPress={() => setTab(key)}
              style={{ flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.sm, backgroundColor: on ? colors.surface0 : "transparent" }}
            >
              <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: font.small, fontWeight: on ? "600" : "400" }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>

      {tab === "pairs" ? (
        content.pairs.length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>{t("reportPairsEmpty")}</Text>
        ) : (
          content.pairs.map((pair, index) => (
            <PairCard key={index} theme={theme} pair={pair} artboards={artboards} t={t} />
          ))
        )
      ) : content.checklist.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>{t("reportChecklistEmpty")}</Text>
      ) : (
        <View style={{ gap: space.sm }}>
          {content.checklist.map((item) => (
            <View key={item.id} style={{ minHeight: 48, flexDirection: "row", alignItems: "flex-start", gap: space.sm, padding: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <View style={{ paddingTop: 2 }}>
                <Icon
                  name={item.checked ? "Check" : "Circle"}
                  size={16}
                  color={item.checked ? colors.statusSuccess : colors.foregroundMuted}
                />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text style={{ color: colors.foreground, fontSize: font.body, fontWeight: "600" }}>{item.label}</Text>
                <Text style={{ color: item.checked ? colors.statusSuccess : colors.foregroundMuted, fontSize: font.meta }}>
                  {item.checked ? t("reportChecklistChecked") : t("reportChecklistUnchecked")}
                </Text>
                {item.evidence ? <Text selectable style={{ color: colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>{item.evidence}</Text> : null}
              </View>
            </View>
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function scaledCompareHtml(html: string, artboardWidth: number, scale: number): string {
  const safeWidth = Math.max(1, Math.round(artboardWidth));
  const safeScale = Math.max(0.1, Math.min(1, scale)).toFixed(4);
  const inject =
    `<meta name="viewport" content="width=${safeWidth}, initial-scale=${safeScale}, maximum-scale=${safeScale}">` +
    `<style data-dc-compare-fit="1">html,body{margin:0;overflow:hidden!important;}body{width:${safeWidth}px;transform-origin:0 0;transform:scale(${safeScale});}</style>`;
  const base = previewHtml(html);
  const headClose = base.indexOf("</head>");
  return headClose >= 0 ? `${base.slice(0, headClose)}${inject}${base.slice(headClose)}` : `${inject}${base}`;
}

function PairCard({
  theme,
  pair,
  artboards,
  t,
}: {
  theme: PluginTheme;
  pair: CompareReportBody["pairs"][number];
  artboards: ArtboardView[];
  t: Translate;
}) {
  const { colors } = theme;
  const design = artboards.find((artboard) => artboard.id === pair.artboardId) ?? null;
  const reference = artboards.find((artboard) => artboard.file === pair.referenceFile) ?? null;
  const referenceImage = reference?.image ?? null;
  const hasDesign = Boolean(design && (design.html || design.image));
  const [mode, setMode] = useState<"design" | "reference" | "overlay">(referenceImage ? "reference" : "design");
  const [containerWidth, setContainerWidth] = useState(320);
  const frameRef = useRef<HtmlFrameHandle | null>(null);
  const height = 300;
  const artboardWidth = Math.max(1, design?.width || 1440);
  const scale = Math.max(0.1, Math.min(1, containerWidth / artboardWidth));

  const postFitZoom = useCallback(() => {
    frameRef.current?.postMessage({
      mark: PROTOCOL_MARK,
      type: "page-zoom",
      scale,
      center: true,
      nativeScroll: false,
      viewport: { width: containerWidth, height },
    });
  }, [containerWidth, height, scale]);

  useEffect(() => {
    postFitZoom();
  }, [postFitZoom]);

  const handleFrameMessage = useCallback(
    (raw: unknown) => {
      const msg = parseRuntimeMessage(raw);
      if (!msg) return;
      if (msg.type === "hello") {
        frameRef.current?.postMessage({ mark: PROTOCOL_MARK, type: "welcome", rev: RUNTIME_REV, caps: [...HOST_CAPS] });
        return;
      }
      if (msg.type === "ready" || msg.type === "size") {
        postFitZoom();
      }
    },
    [postFitZoom],
  );

  const fittedHtml = useMemo(
    () => (design?.html ? scaledCompareHtml(design.html, artboardWidth, scale) : null),
    [artboardWidth, design?.html, scale],
  );

  const renderDesign = () => {
    if (!design) return null;
    if (design.kind === "image" && design.image) {
      return <Image source={{ uri: design.image }} resizeMode="contain" style={{ width: "100%", height }} />;
    }
    if (fittedHtml) {
      return (
        <View style={{ width: "100%", height, overflow: "hidden" }}>
          <HtmlFrame
            ref={frameRef}
            html={fittedHtml}
            height={height}
            autoHeight={false}
            scrollEnabled={false}
            onMessage={handleFrameMessage}
          />
        </View>
      );
    }
    return null;
  };
  const renderReference = () =>
    referenceImage ? <Image source={{ uri: referenceImage }} resizeMode="contain" style={{ width: "100%", height }} /> : null;
  const content = (() => {
    if (mode === "design") return hasDesign ? renderDesign() : null;
    if (mode === "reference") return renderReference();
    if (!hasDesign && !referenceImage) return null;
    return (
      <View style={{ width: "100%", height }}>
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0 }}>{renderDesign()}</View>
        {referenceImage ? (
          <Image source={{ uri: referenceImage }} resizeMode="contain" style={{ position: "absolute", left: 0, top: 0, width: "100%", height, opacity: 0.5 }} />
        ) : null}
      </View>
    );
  })();
  const modes: Array<{ key: "design" | "reference" | "overlay"; label: string }> = [
    { key: "design", label: t("reportShowDesign") },
    { key: "reference", label: t("reportShowReference") },
    { key: "overlay", label: t("reportShowOverlay") },
  ];
  return (
    <View style={{ gap: space.sm, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, padding: space.md }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text style={{ flex: 1, color: colors.foreground, fontSize: font.body, fontWeight: "600" }}>{pair.title}</Text>
        <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
          <Text style={{ color: pair.matched ? colors.statusSuccess : colors.statusWarning, fontSize: font.meta, fontWeight: "600" }}>
            {pair.matched ? t("reportPairMatched") : t("reportPairUnmatched")}
          </Text>
        </View>
      </View>
      {pair.note ? <Text style={{ color: colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>{pair.note}</Text> : null}
      <View style={{ flexDirection: "row", gap: space.xs }}>
        {modes.map((item) => {
          const on = mode === item.key;
          return (
            <Pressable
              key={item.key}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              accessibilityState={{ selected: on }}
              onPress={() => setMode(item.key)}
              style={{ flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.sm, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.surface2 : colors.surface0 }}
            >
              <Text numberOfLines={1} style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: font.meta, fontWeight: on ? "600" : "400" }}>{item.label}</Text>
            </Pressable>
          );
        })}
      </View>
      <View
        onLayout={(event) => {
          const nextW = Math.round(event.nativeEvent.layout.width);
          if (nextW > 0 && Math.abs(nextW - containerWidth) >= 2) setContainerWidth(nextW);
        }}
        style={{ height, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, overflow: "hidden", alignItems: "center", justifyContent: "center" }}
      >
        {content ?? <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>{t("reportPairNoImage")}</Text>}
      </View>
    </View>
  );
}
