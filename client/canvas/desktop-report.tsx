import type { PluginTheme } from "@getpaseo/plugin";
import { createElement } from "react";
import { Image, Text, View } from "react-native";
import type { AttachedReportMeta } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { fontSize, radius, space, toneColor } from "../kit";
import { isWeb } from "../platform/capabilities";
import { parseMarkdown, type MarkdownBlock } from "./markdown";
import {
  ReportReader,
  reportKindKey,
  type CanvasTranslate,
  type ReportContent,
} from "./shared-views";

export { parseMarkdown, reportKindKey, type MarkdownBlock, type ReportContent };
export type Translate = CanvasTranslate;

/** Attached report reader for desktop: delegates Markdown/Compare/loading to shared ReportReader. */
export function DesktopReport({
  theme,
  meta,
  artboards,
  load,
  t,
}: {
  theme: PluginTheme;
  meta: AttachedReportMeta;
  artboards: readonly ArtboardView[];
  load(): Promise<ReportContent>;
  t: Translate;
}) {
  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  return (
    <ReportReader
      theme={theme}
      meta={meta}
      artboards={artboards}
      load={load}
      t={t}
      density="desktop"
      renderHtml={(html, reportMeta) => (
        <View style={{ flex: 1, minHeight: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.lg, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("reportHtmlHint")}</Text>
          </View>
          <View
            style={{
              height: 720,
              borderWidth: 1,
              borderColor: colors.border,
              ...(isWeb() ? {} : { alignItems: "center", justifyContent: "center", padding: space.lg }),
            }}
          >
            {isWeb() ? (
              createElement("iframe", {
                title: reportMeta.title,
                sandbox: "allow-scripts",
                srcDoc: html,
                style: { border: 0, width: "100%", height: "100%", background: "#fff" },
              } as never)
            ) : (
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, textAlign: "center" }}>
                {t("reportHtmlHint")}
              </Text>
            )}
          </View>
        </View>
      )}
      renderComparePair={(pair, index, boards) => {
        const design = boards.find((artboard) => artboard.id === pair.artboardId) ?? null;
        const reference = boards.find((artboard) => artboard.file === pair.referenceFile) ?? null;
        return (
          <View key={index} style={{ gap: space.sm, padding: space.md, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{pair.title}</Text>
              <Text style={{ color: pair.matched ? (colors.statusSuccess ?? accentText) : (colors.statusWarning ?? accentText), fontSize: fontSize.meta, fontWeight: "600" }}>
                {pair.matched ? t("reportPairMatched") : t("reportPairUnmatched")}
              </Text>
            </View>
            {pair.note ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{pair.note}</Text> : null}
            <View style={{ flexDirection: "row", gap: 10 }}>
              <View style={{ flex: 1, height: 260, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, overflow: "hidden", alignItems: "center", justifyContent: "center", backgroundColor: colors.surface0 }}>
                {design?.image ? (
                  <View style={{ width: "100%", height: "100%" }}>
                    {isWeb() ? (
                      createElement("img", { src: design.image, alt: pair.title, style: { width: "100%", height: "100%", objectFit: "contain" } } as never)
                    ) : (
                      <Image
                        source={{ uri: design.image }}
                        accessibilityLabel={pair.title}
                        resizeMode="contain"
                        style={{ width: "100%", height: "100%" }}
                      />
                    )}
                  </View>
                ) : design?.html ? (
                  isWeb() ? (
                    createElement("iframe", { title: pair.title, sandbox: "allow-scripts", srcDoc: design.html, style: { border: 0, width: "100%", height: "100%", background: "#fff" } } as never)
                  ) : (
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, padding: space.sm, textAlign: "center" }}>
                      {t("reportHtmlHint")}
                    </Text>
                  )
                ) : (
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("reportShowDesign")}</Text>
                )}
              </View>
              <View style={{ flex: 1, height: 260, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, overflow: "hidden", alignItems: "center", justifyContent: "center", backgroundColor: colors.surface0 }}>
                {reference?.image ? (
                  <View style={{ width: "100%", height: "100%" }}>
                    {isWeb() ? (
                      createElement("img", { src: reference.image, alt: pair.title, style: { width: "100%", height: "100%", objectFit: "contain" } } as never)
                    ) : (
                      <Image
                        source={{ uri: reference.image }}
                        accessibilityLabel={pair.title}
                        resizeMode="contain"
                        style={{ width: "100%", height: "100%" }}
                      />
                    )}
                  </View>
                ) : (
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("reportPairNoImage")}</Text>
                )}
              </View>
            </View>
          </View>
        );
      }}
    />
  );
}
