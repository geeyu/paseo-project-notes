import type { PluginTheme } from "@getpaseo/plugin";
import { HtmlFrame, HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef } from "react";
import { Image, Pressable, Text, View } from "react-native";
import type { Comment } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { ImageStage, type ImageStageHandle } from "./image-stage";
import { pinStatusColor } from "./mobile-dialogs";
import { contrastForeground, toneColor } from "../kit";

/** How the phone viewer lays out an artboard: at its designed desktop width, or reflowed to the phone. */
export type ViewMode = "desktop" | "phone";

/** The phone's zoom pill drives the page through this handle, since only the page owns its fit. */
export interface PageCanvasControl {
  toggleFit(): void;
  resetView(): void;
}


export interface PageCanvasProps {
  artboard: ArtboardView;
  html: string | null;
  /** The visible area under the top bar, in screen pixels: the page pans and fits inside it. */
  viewport: { width: number; height: number };
  viewMode: ViewMode;
  grayscale?: boolean;
  /** True when the reader is in immersive full-screen reading mode (hides the regular floating pill). */
  immersive?: boolean;
  measuredHeight: number | undefined;
  /** The page's own scale, as it last reported it; undefined until it first says. */
  zoom: number | undefined;
  /** The page's own translate inside the frame, so pins and the overlay ride along with it. */
  pan: { x: number; y: number };
  /** A tap names an element for a comment instead of following the page. */
  annotate: boolean;
  /** Comments anchored to this artboard, drawn as numbered pins. */
  pins: Comment[];
  /** The paired screenshot laid over the page, at its opacity; null when the artboard has none. */
  compare: { source: string; opacity: number } | null;
  /** Cycles paired screenshot overlay opacity (0 -> 50% -> 30% -> 70%) when a paired screenshot exists. */
  onCycleCompare?(): void;
  onOpenComment(comment: Comment): void;
  /** The scale that shows the whole artboard; the readout falls back to 100% before the page reports. */
  fit: number;
  /** The bar asks for a scale; `center` puts the content in the middle of the viewer. */
  onScale(scale: number, center?: boolean): void;
  /** Single tap on image artboard background (for immersive toggle). */
  onTapStage?(): void;
  /** Horizontal edge swipe on image artboard (for artboard paging). */
  onSwipeStage?(delta: -1 | 1): void;
  /** The page's fit control, since only the page owns its picture stage. */
  controlRef?: { current: PageCanvasControl | null };
  onRefresh(): void;
  onMessage(message: unknown): void;
  onFrame(handle: HtmlFrameHandle | null): void;
  theme?: PluginTheme;
  colors: PluginTheme["colors"];
  size: { meta: number; small: number; body: number; title: number; lg?: number };
  labels: {
    pageMissing: string;
    retry: string;
    annotateHint: string;
    commentPin(number: number): string;
    zoomFit?: string;
    zoomActual?: string;
    zoomReset?: string;
    compareOff?: string;
    compareLabel?(pct: number): string;
  };
}

/**
 * One artboard filling the viewer at its designed size: the page moves itself with one finger and
 * zooms with two, so this only sizes the frame, clips it to the visible area and reports the zoom
 * the page settled on. Pins and the paired screenshot ride along with the page transform.
 */
export function PageCanvas({
  artboard,
  html,
  viewport,
  viewMode,
  grayscale = false,
  immersive = false,
  measuredHeight,
  zoom,
  pan,
  annotate,
  pins,
  compare,
  onCycleCompare,
  onOpenComment,
  fit,
  onScale,
  onTapStage,
  onSwipeStage,
  controlRef,
  onRefresh,
  onMessage,
  onFrame,
  theme,
  colors,
  size,
  labels,
}: PageCanvasProps) {
  const resolvedTheme = theme ?? ({ colors } as PluginTheme);
  const image = artboard.kind === "image" ? artboard.image : null;
  const imageRef = useRef<ImageStageHandle | null>(null);
  const fixed = artboard.height != null;
  const phoneFlow = !fixed && viewMode === "phone";
  // A fixed artboard keeps its designed size; a reflowing one uses the desktop width in desktop view
  // and the viewer's width in phone view, so the user can read the layout that was actually designed.
  const frameWidth = Math.max(1, fixed || viewMode === "desktop" ? artboard.width : viewport.width);
  const frameHeight = Math.max(1, fixed ? (artboard.height ?? 1) : (measuredHeight ?? viewport.height));
  // Center horizontally when narrower; always start at the top so a short page never floats mid-screen.
  const offsetX = frameWidth < viewport.width ? (viewport.width - frameWidth) / 2 : 0;
  const offsetY = 0;
  const scale = zoom ?? 1;
  // In phone flow view at 100%, let the WebView scroll natively at viewport height (hardware 120Hz UIScrollView,
  // zero giant 4000px offscreen backing surface, zero JS touchmove frame drops).
  const nativeScroll = phoneFlow && Math.abs(scale - 1) < 0.02;
  const stageHeight = phoneFlow ? Math.max(1, viewport.height) : frameHeight;
  // Fitting only ever shrinks, so a page at 100% toggles to it and a page showing it reads as fitted.
  const fitted = fit < 1 && Math.abs(scale - fit) < 0.02;
  const accentText = toneColor(resolvedTheme, "accent", "text");
  const pill = { minHeight: 26, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 13, backgroundColor: colors.surface1 };
  const pillText = { color: colors.foregroundMuted, fontSize: size.meta };

  const toggleFit = useCallback(() => {
    if (fit >= 1) {
      const next = scale < 1.5 ? 2 : 1;
      if (image) imageRef.current?.zoomTo(next, true);
      else onScale(next, true);
      return;
    }
    const next = fitted ? 1 : fit;
    const center = !fitted;
    if (image) imageRef.current?.zoomTo(next, center);
    else onScale(next, center);
  }, [fit, fitted, image, onScale, scale]);

  const resetView = useCallback(() => {
    const base = fit < 1 ? fit : 1;
    if (image) imageRef.current?.zoomTo(base, true);
    else onScale(base, true);
  }, [fit, image, onScale]);

  useEffect(() => {
    if (!controlRef) return;
    controlRef.current = { toggleFit, resetView };
    return () => {
      controlRef.current = null;
    };
  }, [controlRef, resetView, toggleFit]);

  const baseScale = fit < 1 ? fit : 1;
  const expectedCenterX = frameWidth * scale < viewport.width ? (viewport.width - frameWidth * scale) / 2 : 0;
  const isOffset =
    Math.abs(scale - baseScale) > 0.03 ||
    Math.abs(pan.x - expectedCenterX) > 10 ||
    Math.abs(pan.y) > 10;
  const showQuickCapsule = !annotate && !immersive && Boolean(image || html) && Boolean(labels.zoomFit && labels.zoomActual);
  const scalePct = Math.round(scale * 100);
  const zoomText =
    fit < 1
      ? fitted
        ? `${labels.zoomFit} ${scalePct}%`
        : Math.abs(scale - 1) < 0.02
          ? (labels.zoomActual ?? "100%")
          : `${scalePct}%`
      : Math.abs(scale - 1) < 0.02
        ? (labels.zoomActual ?? "100%")
        : `${scalePct}%`;
  const zoomA11y =
    fit < 1
      ? fitted
        ? (labels.zoomActual ?? "100%")
        : (labels.zoomFit ?? "Fit")
      : scale < 1.5
        ? (labels.zoomActual ?? "100%")
        : (labels.zoomFit ?? "Fit");
  const comparePct = Math.round((compare?.opacity ?? 0) * 100);

  return (
    <View style={{ flex: 1, overflow: "hidden", backgroundColor: colors.surface0 }}>
      {image ? (
        <ImageStage
          key={artboard.id}
          ref={imageRef}
          source={image}
          label={artboard.title}
          frame={{ width: frameWidth, height: frameHeight }}
          viewport={viewport}
          initialScale={zoom ?? 1}
          onScale={onScale}
          onTap={onTapStage}
          onSwipe={onSwipeStage}
        />
      ) : html ? (
        <View
          style={{
            position: "absolute",
            left: offsetX,
            top: offsetY,
            width: frameWidth,
            height: stageHeight,
          }}
        >
          <HtmlFrame
            key={`${artboard.id}:${artboard.version}:${viewMode}`}
            ref={onFrame}
            html={html}
            autoHeight={phoneFlow || fixed ? false : { min: 160, max: 6000 }}
            height={stageHeight}
            scrollEnabled={nativeScroll}
            onMessage={onMessage}
          />
          {/* The page moves its own body; this layer repeats that transform for pins and the overlay. */}
          <View
            style={{
              pointerEvents: "box-none",
              position: "absolute",
              left: 0,
              top: 0,
              width: frameWidth,
              height: frameHeight,
              transformOrigin: "left top",
              transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale }],
            }}
          >
            {compare && compare.opacity > 0 ? (
              <View
                testID="compare-overlay"
                accessible={false}
                style={{
                  pointerEvents: "none",
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: frameWidth,
                  height: frameHeight,
                  opacity: compare.opacity,
                }}
              >
                <Image source={{ uri: compare.source }} resizeMode="stretch" style={{ width: frameWidth, height: frameHeight }} />
              </View>
            ) : null}
            {pins.map((comment) => {
              const dot = 24 / scale;
              // Compensate for the parent scale transform so every 24×24 pin exposes a >= 44px touch target.
              const pinHitSlop = Math.ceil(10 / Math.max(scale, 0.1));
              const box = comment.anchor.rect;
              const pinBg = pinStatusColor(resolvedTheme, comment.status);
              return (
                <Pressable
                  key={comment.id}
                  accessibilityRole="button"
                  accessibilityLabel={labels.commentPin(comment.number)}
                  hitSlop={pinHitSlop}
                  onPress={() => onOpenComment(comment)}
                  style={{
                    position: "absolute",
                    left: box.x + box.width - dot / 2,
                    top: box.y - dot / 2,
                    width: dot,
                    height: dot,
                    borderRadius: dot / 2,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: pinBg,
                    borderWidth: 1.5 / scale,
                    borderColor: colors.surface0,
                    opacity: comment.status === "resolved" ? 0.55 : 1,
                  }}
                >
                  <Text style={{ color: contrastForeground(pinBg), fontSize: 12 / scale, fontWeight: "600" }}>{comment.number}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : (
        <View style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>{labels.pageMissing}</Text>
          {artboard.error ? <Text style={{ color: colors.statusDanger, fontSize: size.small }}>{artboard.error}</Text> : null}
          <Pressable accessibilityRole="button" onPress={onRefresh} style={{ minHeight: 44, justifyContent: "center" }}>
            <Text style={{ color: accentText, fontSize: size.small }}>{labels.retry}</Text>
          </Pressable>
        </View>
      )}
      {annotate ? (
        <View style={{ pointerEvents: "none", position: "absolute", left: 0, right: 0, bottom: 12, alignItems: "center" }}>
          <View style={{ ...pill, paddingHorizontal: 10 }}>
            <Text style={pillText}>{labels.annotateHint}</Text>
          </View>
        </View>
      ) : null}
      {showQuickCapsule ? (
        <View
          testID="mobile-reading-capsule"
          style={{
            pointerEvents: "box-none",
            position: "absolute",
            right: 12,
            bottom: 12,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          }}
        >
          {compare && onCycleCompare ? (
            <Pressable
              testID="mobile-compare-toggle"
              accessibilityRole="button"
              accessibilityLabel={comparePct > 0 ? (labels.compareLabel?.(comparePct) ?? `${comparePct}%`) : (labels.compareOff ?? "Compare")}
              hitSlop={4}
              onPress={onCycleCompare}
              style={({ pressed }) => ({
                minHeight: 36,
                paddingHorizontal: 10,
                borderRadius: 18,
                borderWidth: 1,
                borderColor: comparePct > 0 ? colors.accent : colors.border,
                backgroundColor: comparePct > 0 ? colors.accent : pressed ? colors.surface2 : colors.surface1,
                alignItems: "center",
                justifyContent: "center",
                opacity: pressed ? 0.85 : 0.94,
              })}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: comparePct > 0 ? colors.accentForeground : colors.foreground,
                  fontSize: size.meta,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {comparePct > 0 ? (labels.compareLabel?.(comparePct) ?? `${comparePct}%`) : (labels.compareOff ?? "Compare")}
              </Text>
            </Pressable>
          ) : null}
          {isOffset && labels.zoomReset ? (
            <Pressable
              testID="mobile-zoom-reset"
              accessibilityRole="button"
              accessibilityLabel={labels.zoomReset}
              hitSlop={4}
              onPress={resetView}
              style={({ pressed }) => ({
                minHeight: 36,
                paddingHorizontal: 10,
                borderRadius: 18,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                alignItems: "center",
                justifyContent: "center",
                opacity: pressed ? 0.85 : 0.94,
              })}
            >
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>
                {labels.zoomReset}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="mobile-zoom-toggle"
            accessibilityRole="button"
            accessibilityLabel={zoomA11y}
            hitSlop={4}
            onPress={toggleFit}
            style={({ pressed }) => ({
              minHeight: 36,
              paddingHorizontal: 11,
              borderRadius: 18,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface1,
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.85 : 0.94,
            })}
          >
            <Text
              numberOfLines={1}
              style={{
                color: colors.foreground,
                fontSize: size.meta,
                fontWeight: "600",
                fontVariant: ["tabular-nums"],
              }}
            >
              {zoomText}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
