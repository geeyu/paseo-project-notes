import type { PluginTheme } from "@getpaseo/plugin";
import { HtmlFrame, type HtmlFrameHandle, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, Text, View } from "react-native";
import type { AttachedReportMeta, CompareReportBody } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { HOST_CAPS, PROTOCOL_MARK, RUNTIME_REV } from "../../shared/canvas/runtime-protocol";
import { fontSize, radius, space } from "../kit";
import { parseMarkdown, type MarkdownBlock } from "./markdown";
import { parseRuntimeMessage, previewHtml } from "./preview";
import { ReportReader, type CanvasTranslate, type ReportContent } from "./shared-views";

export { parseMarkdown, type MarkdownBlock, type ReportContent };

export interface MobileReportProps {
  theme: PluginTheme;
  meta: AttachedReportMeta;
  artboards: ArtboardView[];
  load(): Promise<ReportContent>;
  t: CanvasTranslate;
}

/** Native reading view for one attached report: delegates shared Markdown/Compare chrome to ReportReader. */
export function MobileReport({ theme, meta, artboards, load, t }: MobileReportProps) {
  const { colors } = theme;
  return (
    <ReportReader
      theme={theme}
      meta={meta}
      artboards={artboards}
      load={load}
      t={t}
      density="mobile"
      renderHtml={(html) => (
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <Icon name="ShieldCheck" size={14} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportHtmlHint")}</Text>
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space.xl }}>
            <HtmlFrame html={html} autoHeight={{ min: 240, max: 12000 }} scrollEnabled />
          </ScrollView>
        </View>
      )}
      renderComparePair={(pair, index, boards) => (
        <PairCard key={index} theme={theme} pair={pair} artboards={boards} t={t} />
      )}
    />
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
  artboards: readonly ArtboardView[];
  t: CanvasTranslate;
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
        <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{pair.title}</Text>
        <View style={{ paddingHorizontal: 6, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
          <Text style={{ color: pair.matched ? colors.statusSuccess : colors.statusWarning, fontSize: fontSize.meta, fontWeight: "600" }}>
            {pair.matched ? t("reportPairMatched") : t("reportPairUnmatched")}
          </Text>
        </View>
      </View>
      {pair.note ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{pair.note}</Text> : null}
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
              <Text numberOfLines={1} style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: on ? "600" : "400" }}>{item.label}</Text>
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
        {content ?? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("reportPairNoImage")}</Text>}
      </View>
    </View>
  );
}
