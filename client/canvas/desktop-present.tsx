import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { DesignView } from "../../shared/canvas/rpc";
import { changeMarkKey, groupArtboardsByStage, pendingChangeOf } from "../../shared/canvas/view";
import { injectDesignShareFrameScript } from "../../shared/design-share-html";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";

type Translate = (key: string, values?: Record<string, string | number>) => string;
type ArtboardItem = DesignView["artboards"][number];

interface PresentSlide {
  artboard: ArtboardItem;
  stageTitle: string | null;
  index: number;
}

export interface DesktopPresentProps {
  theme: PluginTheme;
  view: DesignView;
  t: Translate;
  openByArtboard: ReadonlyMap<string, number>;
  /** Target artboard to smoothly scroll into view (triggered by clicking the left outline). */
  focusArtboardId: string | null;
  focusSeq: number;
  /** Called as the user scrolls so the left outline follows the active slide. */
  onActiveArtboardChange?(artboardId: string): void;
  /** Jumps straight into the 2D canvas focused on this artboard for pinning comments. */
  onAnnotateArtboard(artboardId: string): void;
}

function SlideFrame({
  theme,
  artboard,
  zoom,
}: {
  theme: PluginTheme;
  artboard: ArtboardItem;
  zoom: "fit" | "actual";
}) {
  const { colors } = theme;
  const boardWidth = artboard.width && artboard.width > 0 ? artboard.width : 1280;
  const isPhone = boardWidth <= 520;
  const defaultHeight = isPhone ? 844 : 760;
  const [measuredHeight, setMeasuredHeight] = useState<number>(defaultHeight);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const srcDoc = useMemo(
    () => (artboard.html ? injectDesignShareFrameScript(artboard.html) : null),
    [artboard.html],
  );

  // Track available card width so every artboard scales cleanly without horizontal overflow.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const node = wrapRef.current;
    if (!node) return;
    const update = () => {
      const next = Math.floor(node.getBoundingClientRect().width);
      if (next > 0) setContainerWidth(next);
    };
    update();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(update);
      observer.observe(node);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  // Listen for measured document height from the injected design-share/1 frame script.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined" || !srcDoc) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const payload = event.data as { mark?: string; type?: string; height?: unknown } | null;
      if (!payload || payload.mark !== "design-share/1") return;
      if (payload.type === "size" && typeof payload.height === "number" && Number.isFinite(payload.height) && payload.height > 0) {
        const next = Math.min(24000, Math.max(240, Math.ceil(payload.height)));
        setMeasuredHeight(previous => (Math.abs(previous - next) < 2 ? previous : next));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [srcDoc]);

  const requestSize = useCallback(() => {
    try {
      iframeRef.current?.contentWindow?.postMessage({ mark: "design-share/1", type: "ping" }, "*");
    } catch { /* ignore opaque frame timing */ }
  }, []);

  if (artboard.error) {
    return (
      <View style={{ padding: 24, alignItems: "center", justifyContent: "center" }}>
        <Text style={{ color: colors.statusDanger ?? colors.foregroundMuted, fontSize: FONT.small }}>{artboard.error}</Text>
      </View>
    );
  }

  if (artboard.image && !srcDoc) {
    if (Platform.OS !== "web" || typeof document === "undefined") {
      return <View style={{ padding: 20 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{artboard.title}</Text></View>;
    }
    return createElement("div", {
      style: { width: "100%", padding: isPhone ? "20px 16px" : "0", display: "flex", justifyContent: "center", backgroundColor: colors.surface0 },
    }, createElement("img", {
      src: artboard.image,
      alt: artboard.title,
      style: { maxWidth: "100%", height: "auto", display: "block", borderRadius: isPhone ? 20 : 0 },
    }));
  }

  if (!srcDoc || Platform.OS !== "web" || typeof document === "undefined") {
    return (
      <View style={{ padding: 24, alignItems: "center" }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: FONT.small }}>{artboard.title}</Text>
      </View>
    );
  }

  const availW = containerWidth > 0 ? Math.max(280, containerWidth - (isPhone ? 48 : 0)) : boardWidth;
  // Responsive desktop pages (!height) expand smoothly to fill wide cards at native 1:1 sharpness;
  // narrower viewports scale down cleanly without horizontal overflow; fixed slides & phones stay centered.
  const expandToFill = zoom === "fit" && !isPhone && !artboard.height && availW > boardWidth;
  const renderWidth = expandToFill ? availW : boardWidth;
  const scale = zoom === "actual" ? 1 : Math.min(1, availW / renderWidth);
  const scaledW = Math.round(renderWidth * scale);
  const scaledH = Math.round(measuredHeight * scale);

  return createElement(
    "div",
    {
      ref: wrapRef,
      style: {
        width: "100%",
        overflowX: zoom === "actual" ? "auto" : "hidden",
        display: "flex",
        justifyContent: zoom === "actual" && renderWidth > availW ? "flex-start" : "center",
        padding: isPhone ? "24px 16px" : "0",
        backgroundColor: isPhone ? colors.surface0 : "#ffffff",
        borderRadius: "0 0 13px 13px",
      },
    },
    createElement(
      "div",
      {
        style: {
          position: "relative",
          width: `${scaledW}px`,
          height: `${scaledH}px`,
          flexShrink: 0,
          overflow: "hidden",
          ...(isPhone ? {
            borderRadius: "24px",
            border: `6px solid ${colors.surface2}`,
            boxShadow: "0 12px 36px rgba(15, 23, 42, 0.16)",
          } : {}),
        },
      },
      createElement("iframe", {
        ref: iframeRef,
        title: artboard.title,
        sandbox: "allow-scripts",
        srcDoc,
        onLoad: requestSize,
        style: {
          position: "absolute",
          top: 0,
          left: 0,
          width: `${renderWidth}px`,
          height: `${measuredHeight}px`,
          border: 0,
          display: "block",
          background: "#ffffff",
          transformOrigin: "top left",
          transform: scale === 1 ? "none" : `scale(${scale})`,
        },
      }),
    ),
  );
}

function isNearDuplicateStage(stageTitle: string, boardTitle: string): boolean {
  const a = stageTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  const b = boardTitle.replace(/^\d{2}[\s.、·:-]+/, "").trim();
  if (!a || !b) return true;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const prefix = Math.min(a.length, b.length, 6);
  return prefix >= 4 && a.slice(0, prefix) === b.slice(0, prefix);
}

/**
 * Continuous top-to-bottom presentation deck: renders every artboard sequentially as full-height
 * interactive cards with responsive width scaling, ScrollSpy outline sync, and one-click canvas jump.
 */
export function DesktopPresent({
  theme,
  view,
  t,
  openByArtboard,
  focusArtboardId,
  focusSeq,
  onActiveArtboardChange,
  onAnnotateArtboard,
}: DesktopPresentProps) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [showBackTop, setShowBackTop] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const activeRef = useRef<string | null>(null);
  const suppressSpyUntil = useRef<number>(0);

  const slides = useMemo<PresentSlide[]>(() => {
    const { groups, other } = groupArtboardsByStage(view.stages, view.artboards);
    const ordered: PresentSlide[] = [];
    for (const group of groups) {
      for (const artboard of group.artboards) {
        ordered.push({
          artboard,
          stageTitle: !isNearDuplicateStage(group.stage.title, artboard.title) ? group.stage.title : null,
          index: ordered.length,
        });
      }
    }
    for (const artboard of other) {
      ordered.push({ artboard, stageTitle: null, index: ordered.length });
    }
    return ordered;
  }, [view.stages, view.artboards]);

  const scrollToSlide = useCallback((artboardId: string) => {
    if (Platform.OS !== "web") return;
    const node = cardRefs.current.get(artboardId);
    if (!node || typeof node.scrollIntoView !== "function") return;
    suppressSpyUntil.current = Date.now() + 650;
    activeRef.current = artboardId;
    node.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  // Scroll cleanly to the requested slide whenever the user picks a chapter from the sidebar.
  useEffect(() => {
    if (!focusArtboardId || focusSeq <= 0) return;
    scrollToSlide(focusArtboardId);
  }, [focusArtboardId, focusSeq, scrollToSlide]);

  // Keep the left outline highlighted with whichever card is currently at the top of the reading viewport.
  useEffect(() => {
    if (Platform.OS !== "web" || !onActiveArtboardChange || slides.length === 0) return;
    const container = scrollRef.current;
    if (!container) return;
    let raf = 0;
    const updateActive = () => {
      raf = 0;
      const shouldShowTop = container.scrollTop > 480;
      setShowBackTop(prev => (prev === shouldShowTop ? prev : shouldShowTop));
      if (Date.now() < suppressSpyUntil.current) return;
      const topLine = container.getBoundingClientRect().top + 88;
      let current = slides[0]!.artboard.id;
      for (const slide of slides) {
        const el = cardRefs.current.get(slide.artboard.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= topLine) current = slide.artboard.id;
        else break;
      }
      if (activeRef.current !== current) {
        activeRef.current = current;
        onActiveArtboardChange(current);
      }
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(updateActive); };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [onActiveArtboardChange, slides]);

  // Keyboard ← / → steps smoothly between presentation cards (outside text inputs).
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined" || slides.length === 0) return;
    const stepBy = (delta: -1 | 1) => {
      const currentId = activeRef.current ?? focusArtboardId ?? slides[0]!.artboard.id;
      const currentIndex = Math.max(0, slides.findIndex(slide => slide.artboard.id === currentId));
      const next = slides[Math.max(0, Math.min(slides.length - 1, currentIndex + delta))];
      if (!next || next.artboard.id === currentId) return;
      scrollToSlide(next.artboard.id);
      onActiveArtboardChange?.(next.artboard.id);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      event.preventDefault();
      stepBy(event.key === "ArrowRight" ? 1 : -1);
    };
    const onMessage = (event: MessageEvent) => {
      const payload = event.data as { mark?: string; type?: string; delta?: unknown } | null;
      if (!payload || payload.mark !== "design-share/1" || payload.type !== "nav") return;
      if (payload.delta === -1 || payload.delta === 1) stepBy(payload.delta);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("message", onMessage);
    };
  }, [focusArtboardId, onActiveArtboardChange, scrollToSlide, slides]);

  const markBadge = (kind: "added" | "modified" | "deprecated") => {
    const tone = kind === "added" ? "success" : kind === "deprecated" ? "danger" : "info";
    return (
      <View style={{ height: 20, paddingHorizontal: 6, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, tone, "soft"), borderWidth: 1, borderColor: toneColor(theme, tone, "line") }}>
        <Text style={{ color: toneColor(theme, tone, "text"), fontSize: 11, fontWeight: "600" }}>{t(changeMarkKey(kind))}</Text>
      </View>
    );
  };

  const goal = view.manifest?.overview?.goal ?? view.manifest?.overview?.summary ?? view.manifest?.description ?? "";

  const content = (
    <View style={{ width: "100%", paddingHorizontal: 24, paddingTop: 20, paddingBottom: 64, gap: 24 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12, paddingHorizontal: 18, paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <View style={{ flex: 1, minWidth: 220, gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ color: colors.foreground, fontSize: FONT.title, fontWeight: "700" }}>{view.manifest?.title ?? view.slug}</Text>
            <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: accentSoft, borderWidth: 1, borderColor: accentLine }}>
              <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{t("desktopPresentCount", { count: slides.length })}</Text>
            </View>
          </View>
          {goal ? <Text numberOfLines={2} style={{ color: muted, fontSize: FONT.small, lineHeight: 19 }}>{goal}</Text> : null}
          <Text style={{ color: muted, fontSize: 11 }}>{t("desktopPresentHint")}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, padding: 3, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          {(["fit", "actual"] as const).map(option => {
            const selected = zoom === option;
            const label = option === "fit" ? t("desktopPresentFit") : t("desktopPresentActual");
            return (
              <Pressable key={option} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }}
                onPress={() => setZoom(option)}
                style={{ minHeight: 26, paddingHorizontal: 10, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: selected ? accentSoft : "transparent" }}>
                <Text style={{ color: selected ? accentText : muted, fontSize: FONT.meta, fontWeight: selected ? "600" : "500" }}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {slides.length === 0 ? (
        <View style={{ padding: 40, alignItems: "center", borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text style={{ color: muted, fontSize: FONT.small }}>{t("overviewNoStages")}</Text>
        </View>
      ) : slides.map(({ artboard, stageTitle, index }) => {
        const change = view.workflow ? pendingChangeOf(artboard.id, view.workflow.pendingChanges) : undefined;
        const comments = openByArtboard.get(artboard.id) ?? 0;
        const pageNum = `${String(index + 1).padStart(2, "0")} / ${String(slides.length).padStart(2, "0")}`;
        const card = (
          <View
            testID={`present-card-${artboard.id}`}
            style={{
              borderRadius: 14,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              overflow: Platform.OS === "web" ? ("visible" as never) : "hidden",
              ...(Platform.OS === "web" ? { boxShadow: "0px 8px 28px rgba(15, 23, 42, 0.08)" } : {}),
            } as object}
          >
            <View style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              minHeight: 46,
              paddingHorizontal: 16,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
              borderTopLeftRadius: 13,
              borderTopRightRadius: 13,
              backgroundColor: colors.surface1,
              ...(Platform.OS === "web" ? { position: "sticky", top: 0, zIndex: 8, backdropFilter: "blur(10px)" } : {}),
            } as object}>
              <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 6, backgroundColor: accentSoft, borderWidth: 1, borderColor: accentLine }}>
                <Text style={{ color: accentText, fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] }}>{pageNum}</Text>
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{artboard.title}</Text>
                {stageTitle ? <Text numberOfLines={1} style={{ color: muted, fontSize: 11 }}>{stageTitle}</Text> : null}
              </View>
              {change ? markBadge(change.kind) : null}
              {comments > 0 ? (
                <View style={{ height: 20, paddingHorizontal: 6, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, "warning", "soft") }}>
                  <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: 11, fontWeight: "600" }}>{t("desktopCommentBadge", { count: comments })}</Text>
                </View>
              ) : null}
              <Pressable accessibilityRole="button" accessibilityLabel={t("desktopPresentAnnotateFor", { title: artboard.title })}
                onPress={() => onAnnotateArtboard(artboard.id)}
                style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 28, paddingHorizontal: 10, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
                <Icon name="MessageSquarePlus" size={13} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopPresentAnnotate")}</Text>
              </Pressable>
            </View>
            <SlideFrame theme={theme} artboard={artboard} zoom={zoom} />
          </View>
        );
        if (Platform.OS === "web" && typeof document !== "undefined") {
          return createElement("div", {
            key: artboard.id,
            "data-present-board": artboard.id,
            style: { scrollMarginTop: "20px" },
            ref: (node: HTMLDivElement | null) => {
              if (node) cardRefs.current.set(artboard.id, node);
              else cardRefs.current.delete(artboard.id);
            },
          }, card);
        }
        return <View key={artboard.id}>{card}</View>;
      })}
    </View>
  );

  if (Platform.OS === "web" && typeof document !== "undefined") {
    return createElement(
      "div",
      {
        style: { position: "relative", flex: 1, minHeight: 0, width: "100%", height: "100%", display: "flex", flexDirection: "column" },
      },
      createElement(
        "div",
        {
          ref: scrollRef,
          style: { flex: 1, minHeight: 0, width: "100%", height: "100%", overflowY: "auto", overflowX: "hidden", backgroundColor: colors.surface0 },
        },
        createElement(
          "div",
          {
            style: { width: "100%", maxWidth: "1680px", margin: "0 auto", boxSizing: "border-box" },
          },
          content,
        ),
      ),
      showBackTop
        ? createElement(
          "button",
          {
            type: "button",
            "aria-label": t("desktopPresentBackTop"),
            onClick: () => scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" }),
            style: {
              position: "absolute",
              right: "22px",
              bottom: "22px",
              zIndex: 20,
              height: "34px",
              padding: "0 13px",
              borderRadius: "999px",
              border: `1px solid ${colors.border}`,
              backgroundColor: colors.surface1,
              color: colors.foreground,
              fontSize: "12.5px",
              fontWeight: 600,
              cursor: "pointer",
              boxShadow: "0 8px 24px rgba(15, 23, 42, 0.14)",
            },
          },
          t("desktopPresentBackTop"),
        )
        : null,
    );
  }
  return <View style={{ flex: 1, minHeight: 0, overflow: "scroll" as never, alignItems: "center", backgroundColor: colors.surface0 }}><View style={{ width: "100%", maxWidth: 1680 }}>{content}</View></View>;
}
