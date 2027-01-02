import type { PluginTheme } from "@getpaseo/plugin";
import { HtmlFrame, Icon, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef } from "react";
import { Image, Pressable, Text, View } from "react-native";
import type { Comment } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN } from "../../shared/canvas/runtime-protocol";
import { ImageStage, type ImageStageHandle } from "./image-stage";
import { pinStatusColor } from "./mobile-dialogs";
import { canvasTouch } from "./shared-views";
import { contrastForeground, SingleLineText, toneColor } from "../kit";

/** How the phone viewer lays out an artboard: at its designed desktop width, or reflowed to the phone. */
export type ViewMode = "desktop" | "phone";

/** The phone's zoom pill drives the page through this handle, since only the page owns its fit. */
export interface PageCanvasControl {
  toggleFit(): void;
  resetView(): void;
  zoomIn(): void;
  zoomOut(): void;
}

const FALLBACK_ZOOM_STOPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.85, 1, 1.25, 1.5, 2, 2.5, 3, 4] as const;

function stepFallbackZoom(current: number, direction: 1 | -1, minZoom: number, fit: number): number {
  const stops = new Set<number>([minZoom, PAGE_ZOOM_MAX]);
  if (fit >= minZoom && fit <= PAGE_ZOOM_MAX) stops.add(Number(fit.toFixed(3)));
  for (const s of FALLBACK_ZOOM_STOPS) {
    if (s >= minZoom - 0.001 && s <= PAGE_ZOOM_MAX + 0.001) {
      stops.add(Math.min(PAGE_ZOOM_MAX, Math.max(minZoom, s)));
    }
  }
  const sorted = [...stops].sort((a, b) => a - b);
  const eps = 0.015;
  if (direction > 0) return sorted.find((s) => s > current + eps) ?? PAGE_ZOOM_MAX;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i]! < current - eps) return sorted[i]!;
  }
  return minZoom;
}

export interface PageCanvasProps {
  artboard: ArtboardView;
  html: string | null;
  /** The visible area under the top bar, in screen pixels: the page pans and fits inside it. */
  viewport: { width: number; height: number };
  viewMode: ViewMode;
  /** True when the user manually locked `"phone"` or `"desktop"` instead of `"auto"`. */
  isViewModeLocked?: boolean;
  /** True while fingers are actively pinching/panning inside the frame; freezes `scrollEnabled` to prevent iOS `touchcancel`. */
  gesturing?: boolean;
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
  /** Lowest reachable zoom for `−` button disabled state. */
  minZoom?: number;
  /** The bar asks for a scale; `center` puts the content in the middle of the viewer. */
  onScale(scale: number, center?: boolean): void;
  /** Optional host-bridged zoom-in command (`+` button). */
  onZoomIn?(): void;
  /** Optional host-bridged zoom-out command (`−` button). */
  onZoomOut?(): void;
  /** Optional host-bridged zoom-reset command (tapping `{pct}%` when offset). */
  onZoomReset?(): void;
  /** 1-tap phone/desktop toggle for HTML artboards. */
  onToggleViewMode?(): void;
  /** 0-based index of the active artboard in reading order (for the compact capsule pager). */
  pageIndex?: number;
  /** Total count of artboards in reading order (capsule pager renders when `showPager && pageTotal > 1`). */
  pageTotal?: number;
  /** Shows the compact `‹ n/m ›` pager inside the floating capsule (only when `MobileBottomBar` is not providing paging). */
  showPager?: boolean;
  /** Single tap on image artboard background (for immersive toggle). */
  onTapStage?(): void;
  /** Horizontal edge swipe or capsule pager step for artboard navigation. */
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
    zoomIn?: string;
    zoomOut?: string;
    modePhone?: string;
    modeDesktop?: string;
    switchToPhone?: string;
    switchToDesktop?: string;
    prevPage?: string;
    nextPage?: string;
    compareOff?: string;
    compareLabel?(pct: number): string;
  };
}

/**
 * One artboard filling the viewer: the `<HtmlFrame>` stays strictly bounded to `viewport.width × viewport.height`
 * (never allocating a giant `1440×6000` WebView backing surface), `scrollEnabled` stays frozen throughout active
 * pinch gestures to prevent iOS WKWebView `touchcancel`, and pins + paired screenshots track the page transform 1:1.
 */
export function PageCanvas({
  artboard,
  html,
  viewport,
  viewMode,
  isViewModeLocked = false,
  gesturing = false,
  grayscale: _grayscale = false,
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
  minZoom,
  onScale,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onToggleViewMode,
  pageIndex,
  pageTotal,
  showPager = false,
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
  const isImage = artboard.kind === "image";
  // Only image artboards force desktop layout; an HTML artboard explicitly switched to "phone" reflows to viewport width.
  const desktopLayout = isImage || viewMode === "desktop";
  const phoneLayout = !desktopLayout;
  const contentWidth = Math.max(1, desktopLayout ? artboard.width : viewport.width);
  const contentHeight = Math.max(
    1,
    desktopLayout
      ? (artboard.height ?? measuredHeight ?? viewport.height)
      : (measuredHeight ?? artboard.height ?? viewport.height),
  );
  // Keep HtmlFrame strictly bounded to the visible viewport on every platform (zero giant 1440×6000 backing surfaces).
  const stageWidth = Math.max(1, viewport.width);
  const stageHeight = Math.max(1, viewport.height);
  const scale = zoom ?? (phoneLayout ? 1 : fit);
  const effectiveMinZoom =
    minZoom ?? (phoneLayout ? Math.max(PAGE_ZOOM_MIN, Math.min(0.5, fit)) : Math.max(PAGE_ZOOM_MIN, Math.min(0.25, fit * 0.85)));

  // Native 120Hz UIScrollView scroll applies at 100% phone reflow, and stays frozen while fingers are pinching
  // so WKWebView never receives a mid-gesture `scrollEnabled` mutation that fires `touchcancel`.
  const nativeScroll = phoneLayout && Math.abs(scale - 1) < 0.02;
  const frameKey = `${artboard.id}:${viewMode}`;
  const prevFrameKeyRef = useRef(frameKey);
  const scrollEnabledRef = useRef(nativeScroll);
  if (prevFrameKeyRef.current !== frameKey || !gesturing) {
    prevFrameKeyRef.current = frameKey;
    scrollEnabledRef.current = nativeScroll;
  }
  const effectiveScrollEnabled = scrollEnabledRef.current;

  const fitted = fit < 0.97 && Math.abs(scale - fit) < 0.02;
  const accentText = toneColor(resolvedTheme, "accent", "text");
  const pill = { minHeight: 26, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 13, backgroundColor: colors.surface1 };
  const pillText = { color: colors.foregroundMuted, fontSize: size.meta };

  const baseScale = phoneLayout ? 1 : (fit < 0.97 ? fit : 1);
  const expectedCenterX = contentWidth * scale < stageWidth ? (stageWidth - contentWidth * scale) / 2 : 0;
  const isOffset =
    Math.abs(scale - baseScale) > 0.03 ||
    (!isImage && (Math.abs(pan.x - expectedCenterX) > 10 || Math.abs(pan.y) > 10));

  const resetView = useCallback(() => {
    if (image) {
      imageRef.current?.zoomTo(baseScale, true);
      return;
    }
    if (onZoomReset) {
      onZoomReset();
      return;
    }
    onScale(baseScale, true);
  }, [baseScale, image, onScale, onZoomReset]);

  const toggleFit = useCallback(() => {
    if (fit >= 0.97) {
      const next = scale < 0.95 ? 1 : scale < 1.5 ? 2 : 1;
      if (image) imageRef.current?.zoomTo(next, true);
      else onScale(next, true);
      return;
    }
    const next = fitted ? 1 : fit;
    const center = !fitted;
    if (image) imageRef.current?.zoomTo(next, center);
    else onScale(next, center);
  }, [fit, fitted, image, onScale, scale]);

  const handlePercentPress = useCallback(() => {
    if (isOffset) {
      resetView();
      return;
    }
    toggleFit();
  }, [isOffset, resetView, toggleFit]);

  const handleZoomIn = useCallback(() => {
    if (image) {
      const next = stepFallbackZoom(scale, 1, effectiveMinZoom, fit);
      imageRef.current?.zoomTo(next, false);
      return;
    }
    if (onZoomIn) {
      onZoomIn();
      return;
    }
    onScale(stepFallbackZoom(scale, 1, effectiveMinZoom, fit), false);
  }, [effectiveMinZoom, fit, image, onScale, onZoomIn, scale]);

  const handleZoomOut = useCallback(() => {
    if (image) {
      const next = stepFallbackZoom(scale, -1, effectiveMinZoom, fit);
      imageRef.current?.zoomTo(next, false);
      return;
    }
    if (onZoomOut) {
      onZoomOut();
      return;
    }
    onScale(stepFallbackZoom(scale, -1, effectiveMinZoom, fit), false);
  }, [effectiveMinZoom, fit, image, onScale, onZoomOut, scale]);

  useEffect(() => {
    if (!controlRef) return;
    controlRef.current = { toggleFit, resetView, zoomIn: handleZoomIn, zoomOut: handleZoomOut };
    return () => {
      controlRef.current = null;
    };
  }, [controlRef, handleZoomIn, handleZoomOut, resetView, toggleFit]);

  const showQuickCapsule = !annotate && !immersive && Boolean(image || html) && Boolean(labels.zoomFit && labels.zoomActual);
  const scalePct = Math.round(scale * 100);
  const zoomText = `${scalePct}%`;
  const zoomA11y = isOffset
    ? (labels.zoomReset ?? labels.zoomFit ?? "Reset")
    : fit < 0.97
      ? fitted
        ? (labels.zoomActual ?? "100%")
        : (labels.zoomFit ?? "Fit")
      : scale < 1.5
        ? (labels.zoomActual ?? "100%")
        : (labels.zoomFit ?? "Fit");
  const canZoomOut = scale > effectiveMinZoom + 0.005;
  const canZoomIn = scale < PAGE_ZOOM_MAX - 0.005;
  const comparePct = Math.round((compare?.opacity ?? 0) * 100);
  const showModeToggle = !isImage && Boolean(onToggleViewMode) && Boolean(labels.modePhone && labels.modeDesktop);
  const resolvedPageTotal = pageTotal ?? 0;
  const resolvedPageIndex = pageIndex ?? 0;
  const showCapsulePager = showPager && resolvedPageTotal > 1 && Boolean(onSwipeStage);
  const atFirstPage = resolvedPageIndex <= 0;
  const atLastPage = resolvedPageIndex >= resolvedPageTotal - 1;
  const capsuleGroup = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    borderRadius: 17,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
    opacity: 0.95,
  };
  const capsuleDivider = { width: 1, height: 16, backgroundColor: colors.border };
  const capsuleStepStyle = (side: "left" | "right", disabled: boolean) => ({ pressed }: { pressed: boolean }) => ({
    minWidth: 32,
    minHeight: 34,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    ...(side === "left"
      ? { borderTopLeftRadius: 16, borderBottomLeftRadius: 16 }
      : { borderTopRightRadius: 16, borderBottomRightRadius: 16 }),
    backgroundColor: pressed ? colors.surface2 : "transparent",
    opacity: disabled ? 0.35 : 1,
  });

  return (
    <View style={{ flex: 1, overflow: "hidden", backgroundColor: colors.surface0 }}>
      {image ? (
        <ImageStage
          key={`${artboard.id}:${artboard.version}`}
          ref={imageRef}
          source={image}
          label={artboard.title}
          frame={{ width: contentWidth, height: contentHeight }}
          viewport={viewport}
          initialScale={zoom ?? baseScale}
          minZoom={effectiveMinZoom}
          onScale={onScale}
          onTap={onTapStage}
          onSwipe={onSwipeStage}
        />
      ) : html ? (
        <View
          testID="mobile-html-stage"
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: stageWidth,
            height: stageHeight,
          }}
        >
          <HtmlFrame
            key={`${artboard.id}:${artboard.version}:${viewMode}`}
            ref={onFrame}
            html={html}
            autoHeight={false}
            height={stageHeight}
            scrollEnabled={effectiveScrollEnabled}
            onMessage={onMessage}
          />
          {/* The page moves its own body inside the viewport-sized frame; this layer repeats that transform 1:1. */}
          <View
            style={[
              canvasTouch.boxNone,
              {
                position: "absolute",
                left: 0,
                top: 0,
                width: contentWidth,
                height: contentHeight,
                transformOrigin: "left top",
                transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale }],
              },
            ]}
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
                  width: contentWidth,
                  height: contentHeight,
                  opacity: compare.opacity,
                }}
              >
                <Image source={{ uri: compare.source }} resizeMode="stretch" style={{ width: contentWidth, height: contentHeight }} />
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
          style={[
            canvasTouch.boxNone,
            {
              position: "absolute",
              left: 10,
              right: 10,
              bottom: 10,
              flexDirection: "row",
              flexWrap: "wrap",
              justifyContent: "flex-end",
              alignItems: "center",
              gap: 6,
            },
          ]}
        >
          {compare && onCycleCompare ? (
            <Pressable
              testID="mobile-compare-toggle"
              accessibilityRole="button"
              accessibilityLabel={comparePct > 0 ? (labels.compareLabel?.(comparePct) ?? `${comparePct}%`) : (labels.compareOff ?? "Compare")}
              hitSlop={5}
              onPress={onCycleCompare}
              style={({ pressed }) => ({
                ...capsuleGroup,
                minHeight: 34,
                paddingHorizontal: 9,
                justifyContent: "center",
                borderColor: comparePct > 0 ? colors.accent : colors.border,
                backgroundColor: comparePct > 0 ? colors.accent : pressed ? colors.surface2 : colors.surface1,
                opacity: pressed ? 0.85 : 0.95,
              })}
            >
              <SingleLineText
                style={{
                  color: comparePct > 0 ? colors.accentForeground : colors.foreground,
                  fontSize: size.meta,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {comparePct > 0 ? (labels.compareLabel?.(comparePct) ?? `${comparePct}%`) : (labels.compareOff ?? "Compare")}
              </SingleLineText>
            </Pressable>
          ) : null}

          {showModeToggle ? (
            <Pressable
              testID="mobile-view-mode-toggle"
              accessibilityRole="button"
              accessibilityLabel={viewMode === "phone" ? (labels.switchToDesktop ?? labels.modeDesktop!) : (labels.switchToPhone ?? labels.modePhone!)}
              accessibilityState={{ selected: isViewModeLocked }}
              hitSlop={5}
              onPress={onToggleViewMode}
              style={({ pressed }) => ({
                ...capsuleGroup,
                minHeight: 34,
                paddingHorizontal: 9,
                justifyContent: "center",
                gap: 4,
                borderColor: isViewModeLocked ? colors.accent : colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
                opacity: pressed ? 0.85 : 0.95,
              })}
            >
              <Icon
                name={viewMode === "phone" ? "Smartphone" : "Monitor"}
                size={13}
                color={isViewModeLocked ? accentText : colors.foregroundMuted}
              />
              <SingleLineText
                style={{
                  color: isViewModeLocked ? accentText : colors.foreground,
                  fontSize: size.meta,
                  fontWeight: "600",
                }}
              >
                {viewMode === "phone" ? labels.modePhone : labels.modeDesktop}
              </SingleLineText>
              {isViewModeLocked ? (
                <View
                  testID="mobile-view-mode-locked-dot"
                  style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: colors.accent }}
                />
              ) : null}
            </Pressable>
          ) : null}

          {showCapsulePager ? (
            <View testID="mobile-capsule-pager" style={capsuleGroup}>
              <Pressable
                testID="mobile-capsule-prev"
                accessibilityRole="button"
                accessibilityLabel={labels.prevPage ?? "Previous"}
                accessibilityState={{ disabled: atFirstPage }}
                disabled={atFirstPage}
                hitSlop={{ top: 5, bottom: 5, left: 6, right: 2 }}
                onPress={() => onSwipeStage?.(-1)}
                style={capsuleStepStyle("left", atFirstPage)}
              >
                <Icon name="ChevronLeft" size={14} color={colors.foreground} />
              </Pressable>
              <SingleLineText
                style={{
                  paddingHorizontal: 3,
                  color: colors.foregroundMuted,
                  fontSize: size.meta,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {`${resolvedPageIndex + 1}/${resolvedPageTotal}`}
              </SingleLineText>
              <Pressable
                testID="mobile-capsule-next"
                accessibilityRole="button"
                accessibilityLabel={labels.nextPage ?? "Next"}
                accessibilityState={{ disabled: atLastPage }}
                disabled={atLastPage}
                hitSlop={{ top: 5, bottom: 5, left: 2, right: 6 }}
                onPress={() => onSwipeStage?.(1)}
                style={capsuleStepStyle("right", atLastPage)}
              >
                <Icon name="ChevronRight" size={14} color={colors.foreground} />
              </Pressable>
            </View>
          ) : null}

          <View testID="mobile-zoom-controls" style={capsuleGroup}>
            <Pressable
              testID="mobile-zoom-out"
              accessibilityRole="button"
              accessibilityLabel={labels.zoomOut ?? "Zoom out"}
              accessibilityState={{ disabled: !canZoomOut }}
              disabled={!canZoomOut}
              hitSlop={{ top: 5, bottom: 5, left: 6, right: 2 }}
              onPress={handleZoomOut}
              style={capsuleStepStyle("left", !canZoomOut)}
            >
              <Icon name="Minus" size={13} color={colors.foreground} />
            </Pressable>
            <View style={capsuleDivider} />
            <Pressable
              testID="mobile-zoom-toggle"
              accessibilityRole="button"
              accessibilityLabel={zoomA11y}
              hitSlop={{ top: 5, bottom: 5, left: 2, right: 2 }}
              onPress={handlePercentPress}
              style={({ pressed }) => ({
                minWidth: 46,
                minHeight: 34,
                paddingHorizontal: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? colors.surface2 : "transparent",
              })}
            >
              <SingleLineText
                style={{
                  color: isOffset ? accentText : colors.foreground,
                  fontSize: size.meta,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {zoomText}
              </SingleLineText>
            </Pressable>
            <View style={capsuleDivider} />
            <Pressable
              testID="mobile-zoom-in"
              accessibilityRole="button"
              accessibilityLabel={labels.zoomIn ?? "Zoom in"}
              accessibilityState={{ disabled: !canZoomIn }}
              disabled={!canZoomIn}
              hitSlop={{ top: 5, bottom: 5, left: 2, right: 6 }}
              onPress={handleZoomIn}
              style={capsuleStepStyle("right", !canZoomIn)}
            >
              <Icon name="Plus" size={13} color={colors.foreground} />
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}
