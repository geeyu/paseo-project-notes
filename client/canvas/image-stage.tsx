import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import {
  Animated,
  Image,
  PanResponder,
  View,
  type GestureResponderEvent,
  type NativeTouchEvent,
  type ViewStyle,
} from "react-native";
import { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN } from "../../shared/canvas/runtime-protocol";
import { isWeb } from "../platform/capabilities";
import { fitScale } from "./preview";

export interface ImageStageHandle {
  /** The zoom pill asks for a scale; `center` puts the picture in the middle of the viewer. */
  zoomTo(scale: number, center?: boolean): void;
}

export interface ImageStageProps {
  /** The picture as a data URI the service read out of the design folder. */
  source: string;
  /** The artboard's designed size: the picture is drawn to it and scaled cleanly inside the viewport. */
  frame: { width: number; height: number };
  /** The visible area under the chrome, in screen pixels. */
  viewport: { width: number; height: number };
  /** The scale the reader left this artboard at, before it was remounted. */
  initialScale: number;
  /** Optional minimum zoom floor (defaults to `PAGE_ZOOM_MIN`). */
  minZoom?: number;
  label: string;
  onScale(scale: number, center?: boolean): void;
  /** Optional single-tap callback (debounced against double-tap) for immersive mode toggle. */
  onTap?(): void;
  /** Optional edge horizontal swipe callback to navigate between artboards. */
  onSwipe?(delta: -1 | 1): void;
}

export type StagePoint = { x: number; y: number };
export type StageTransform = { scale: number; x: number; y: number };

type PanMode = "pending" | "pan" | "x-edge";

type StageGesture =
  | {
      mode: "pan";
      /** Screen-space start coordinates (`pageX`/`pageY`) — completely immune to child transforms. */
      from: StagePoint;
      last: StagePoint;
      /** Stage-local image top-left position at gesture start. */
      startPos: StagePoint;
      /** Screen-space tap point for double-tap anchor calculation. */
      originHint: StagePoint | null;
      moved: boolean;
      panMode: PanMode;
      /** True when transitioned from a 2-finger pinch (suppresses accidental edge-swipe navigation). */
      fromPinch?: boolean;
    }
  | {
      mode: "pinch";
      scale: number;
      distance: number;
      /** Snapshotted stage screen origin so async layout measures cannot shift midpoint mid-pinch. */
      origin: StagePoint;
      /** Content-space point (unscaled image pixels) anchored under the fingers' midpoint. */
      anchor: StagePoint;
    };

/** How far a finger travels before the gesture is a pan and no longer a tap. */
const TAP_SLOP = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
const SWIPE_MIN_DX = 56;
const SWIPE_AXIS_RATIO = 1.8;
const RUBBER_BAND_SLACK = 24;

const clampValue = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

/** Clamps image zoom between the lower floor (`PAGE_ZOOM_MIN` or `minZoom`) and `PAGE_ZOOM_MAX`. */
export function clampImageScale(scale: number, minZoom = PAGE_ZOOM_MIN): number {
  const floor = Math.max(PAGE_ZOOM_MIN, Math.min(1, Number.isFinite(minZoom) ? minZoom : PAGE_ZOOM_MIN));
  const safe = Number.isFinite(scale) && scale > 0 ? scale : floor;
  return Math.min(PAGE_ZOOM_MAX, Math.max(floor, safe));
}

/**
 * Converts a desired viewport-relative top-left coordinate `(screenX, screenY)` into the
 * center-origin `translateX`/`translateY` required by React Native's standard
 * `[{ translateX }, { translateY }, { scale }]` matrix (which scales around `(frameWidth/2, frameHeight/2)`).
 *
 * Eliminates every platform discrepancy around CSS `transformOrigin: "left top"` across iOS UIKit,
 * iOS Fabric, Android, and Web.
 */
export function centerOriginTranslate(
  screenX: number,
  screenY: number,
  scale: number,
  frameWidth: number,
  frameHeight: number,
): { tx: number; ty: number } {
  return {
    tx: screenX - (frameWidth * (1 - scale)) / 2,
    ty: screenY - (frameHeight * (1 - scale)) / 2,
  };
}

/**
 * Clamps or centers the scaled image's top-left viewport coordinates `(x, y)`.
 * - When a scaled axis fits inside the viewport, it stays centered (zero wobble).
 * - When wider/taller than the viewport, it clamps to `[viewSize - scaledSize, 0]`,
 *   with optional subtle rubber-band damping during active drag (`rubberBand = true`).
 */
export function clampImagePosition(
  x: number,
  y: number,
  scale: number,
  frame: { width: number; height: number },
  viewport: { width: number; height: number },
  rubberBand = false,
): StageTransform {
  const sw = Math.max(1, frame.width) * scale;
  const sh = Math.max(1, frame.height) * scale;
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);

  const clampAxis = (offset: number, scaledSize: number, viewSize: number, allowSlack: boolean): number => {
    if (scaledSize <= viewSize + 1) {
      return (viewSize - scaledSize) / 2;
    }
    const min = viewSize - scaledSize;
    if (!allowSlack) return clampValue(offset, min, 0);
    if (offset < min) return min - Math.min(RUBBER_BAND_SLACK, (min - offset) * 0.3);
    if (offset > 0) return Math.min(RUBBER_BAND_SLACK, offset * 0.3);
    return offset;
  };

  return {
    scale,
    x: clampAxis(x, sw, vw, rubberBand),
    y: clampAxis(y, sh, vh, rubberBand),
  };
}

/** Centers the image cleanly at the given scale inside the viewport. */
export function centeredImageTransform(
  scale: number,
  frame: { width: number; height: number },
  viewport: { width: number; height: number },
  minZoom = PAGE_ZOOM_MIN,
): StageTransform {
  const clampedScale = clampImageScale(scale, minZoom);
  const sw = Math.max(1, frame.width) * clampedScale;
  const sh = Math.max(1, frame.height) * clampedScale;
  return clampImagePosition(
    (Math.max(1, viewport.width) - sw) / 2,
    (Math.max(1, viewport.height) - sh) / 2,
    clampedScale,
    frame,
    viewport,
    false,
  );
}

/**
 * Always reads screen-absolute `pageX`/`pageY` (falling back to `locationX`/`locationY` only in
 * synthetic tests that omit `pageX`). Using `pageX`/`pageY` guarantees zero positive-feedback
 * oscillation on iOS when the inner image view translates or scales beneath the user's fingers.
 */
function extractTouches(event: GestureResponderEvent): readonly NativeTouchEvent[] {
  const touches = event.nativeEvent.touches;
  if (touches && touches.length > 0) return touches;
  if (typeof event.nativeEvent.pageX === "number" || typeof event.nativeEvent.locationX === "number") {
    return [event.nativeEvent];
  }
  return [];
}

function touchScreenPoint(touch: NativeTouchEvent): StagePoint {
  const x = typeof touch.pageX === "number" && Number.isFinite(touch.pageX) ? touch.pageX : touch.locationX;
  const y = typeof touch.pageY === "number" && Number.isFinite(touch.pageY) ? touch.pageY : touch.locationY;
  return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 };
}

function inferStageOriginFromTouch(touch: NativeTouchEvent): StagePoint | null {
  if (
    typeof touch.pageX === "number" &&
    Number.isFinite(touch.pageX) &&
    typeof touch.locationX === "number" &&
    Number.isFinite(touch.locationX) &&
    typeof touch.pageY === "number" &&
    Number.isFinite(touch.pageY) &&
    typeof touch.locationY === "number" &&
    Number.isFinite(touch.locationY)
  ) {
    return { x: touch.pageX - touch.locationX, y: touch.pageY - touch.locationY };
  }
  return null;
}

function screenDistance(a: NativeTouchEvent, b: NativeTouchEvent): number {
  const pa = touchScreenPoint(a);
  const pb = touchScreenPoint(b);
  return Math.hypot(pa.x - pb.x, pa.y - pb.y);
}

function screenMidpoint(a: NativeTouchEvent, b: NativeTouchEvent): StagePoint {
  const pa = touchScreenPoint(a);
  const pb = touchScreenPoint(b);
  return { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
}

const supportsAnimated = (): boolean => Boolean(Animated && typeof Animated.Value === "function" && Animated.View);

/**
 * Picture artboard viewer for mobile/compact layouts:
 * - Full-viewport stationary gesture container with `pointerEvents="none"` on the inner image so
 *   iOS/Android/Web touches never bounce against a moving child coordinate system.
 * - All drag/pinch math operates in screen-space `pageX`/`pageY` and maps viewport top-left `(x, y)`
 *   through center-origin transform math — zero `transformOrigin` drift, zero 60Hz oscillation.
 * - Drives live 120Hz gestures directly through React Native `Animated.Value` (no `setNativeProps`
 *   style clobbering and no per-frame React re-renders).
 */
export const ImageStage = forwardRef<ImageStageHandle, ImageStageProps>(function ImageStage(
  { source, frame, viewport, initialScale, minZoom, label, onScale, onTap, onSwipe },
  ref,
) {
  const safeFrame = { width: Math.max(1, frame.width), height: Math.max(1, frame.height) };
  const safeViewport = { width: Math.max(1, viewport.width), height: Math.max(1, viewport.height) };
  const effectiveMinZoom = minZoom ?? Math.min(PAGE_ZOOM_MIN, fitScale(safeFrame.width, safeFrame.height, safeViewport.width, safeViewport.height));

  const useAnimatedDriver = useRef(supportsAnimated()).current;

  const initialTransform = useMemo(
    () => centeredImageTransform(initialScale, safeFrame, safeViewport, effectiveMinZoom),
    // Computed once at mount; subsequent viewport/initialScale adjustments happen in effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [view, setView] = useState<StageTransform>(initialTransform);
  const latest = useRef<StageTransform>(initialTransform);
  const userInteracted = useRef(false);
  const lastSource = useRef(source);
  if (lastSource.current !== source) {
    lastSource.current = source;
    userInteracted.current = false;
  }
  const stageRef = useRef<View | null>(null);
  const stageOrigin = useRef<StagePoint>({ x: 0, y: 0 });
  const stageOriginMeasured = useRef(false);

  const [animValues] = useState(() => {
    if (!useAnimatedDriver) return null;
    const initialTx = centerOriginTranslate(
      initialTransform.x,
      initialTransform.y,
      initialTransform.scale,
      safeFrame.width,
      safeFrame.height,
    );
    return {
      tx: new Animated.Value(initialTx.tx),
      ty: new Animated.Value(initialTx.ty),
      scale: new Animated.Value(initialTransform.scale),
    };
  });

  const box = useRef({ frame: safeFrame, viewport: safeViewport, minZoom: effectiveMinZoom });
  box.current = { frame: safeFrame, viewport: safeViewport, minZoom: effectiveMinZoom };

  const gesture = useRef<StageGesture | null>(null);
  const lastTap = useRef<{ time: number; x: number; y: number } | null>(null);
  const tapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReport = useRef(0);
  const report = useRef(onScale);
  report.current = onScale;
  const tapHandler = useRef(onTap);
  tapHandler.current = onTap;
  const swipeHandler = useRef(onSwipe);
  swipeHandler.current = onSwipe;

  useEffect(() => () => {
    if (tapTimer.current) clearTimeout(tapTimer.current);
  }, []);

  function syncAnimatedValues(next: StageTransform, area: { width: number; height: number }): void {
    if (!animValues) return;
    const { tx, ty } = centerOriginTranslate(next.x, next.y, next.scale, area.width, area.height);
    animValues.tx.setValue(tx);
    animValues.ty.setValue(ty);
    animValues.scale.setValue(next.scale);
  }

  function applyLive(next: StageTransform): void {
    const { frame: area, viewport: visible, minZoom: floor } = box.current;
    const clamped = clampImagePosition(
      next.x,
      next.y,
      clampImageScale(next.scale, floor),
      area,
      visible,
      true,
    );
    latest.current = clamped;
    if (useAnimatedDriver) {
      syncAnimatedValues(clamped, area);
    } else {
      setView(clamped);
    }
  }

  function commit(next: StageTransform, rubberBand = false): void {
    const { frame: area, viewport: visible, minZoom: floor } = box.current;
    const clamped = clampImagePosition(
      next.x,
      next.y,
      clampImageScale(next.scale, floor),
      area,
      visible,
      rubberBand,
    );
    latest.current = clamped;
    syncAnimatedValues(clamped, area);
    setView(clamped);
  }

  // Re-fit or re-clamp cleanly once the real viewport layout arrives (or on orientation/immersive change).
  useEffect(() => {
    if (gesture.current) return;
    refreshStageOrigin();
    const ready = safeViewport.width > 1 && safeViewport.height > 1;
    if (!ready) return;
    if (!userInteracted.current) {
      const next = centeredImageTransform(initialScale, safeFrame, safeViewport, effectiveMinZoom);
      latest.current = next;
      syncAnimatedValues(next, safeFrame);
      setView(next);
    } else {
      const next = clampImagePosition(
        latest.current.x,
        latest.current.y,
        clampImageScale(latest.current.scale, effectiveMinZoom),
        safeFrame,
        safeViewport,
        false,
      );
      latest.current = next;
      syncAnimatedValues(next, safeFrame);
      setView(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, safeViewport.width, safeViewport.height, safeFrame.width, safeFrame.height, initialScale, effectiveMinZoom]);

  function refreshStageOrigin(): void {
    const node = stageRef.current as unknown as {
      measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void;
      getBoundingClientRect?: () => { left: number; top: number };
    } | null;
    if (!node) return;
    if (isWeb() && typeof node.getBoundingClientRect === "function") {
      const rect = node.getBoundingClientRect();
      if (Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
        const g = globalThis as unknown as { scrollX?: number; scrollY?: number };
        const scrollX = typeof g.scrollX === "number" && Number.isFinite(g.scrollX) ? g.scrollX : 0;
        const scrollY = typeof g.scrollY === "number" && Number.isFinite(g.scrollY) ? g.scrollY : 0;
        stageOrigin.current = { x: rect.left + scrollX, y: rect.top + scrollY };
        stageOriginMeasured.current = true;
      }
      return;
    }
    if (typeof node.measureInWindow === "function") {
      node.measureInWindow((x, y) => {
        if (gesture.current?.mode === "pinch") return;
        if (Number.isFinite(x) && Number.isFinite(y)) {
          stageOrigin.current = { x, y };
          stageOriginMeasured.current = true;
        }
      });
    }
  }

  function toStageLocal(screenPt: StagePoint, originHint?: StagePoint | null): StagePoint {
    const origin = stageOriginMeasured.current ? stageOrigin.current : (originHint ?? stageOrigin.current);
    return { x: screenPt.x - origin.x, y: screenPt.y - origin.y };
  }

  function cancelTapTimer(): void {
    if (!tapTimer.current) return;
    clearTimeout(tapTimer.current);
    tapTimer.current = null;
  }

  function reportScale(active: boolean, center = false): void {
    const now = Date.now();
    if (active && now - lastReport.current < 60) return;
    lastReport.current = now;
    report.current(latest.current.scale, center);
  }

  function beginPinch(touches: readonly NativeTouchEvent[]): void {
    cancelTapTimer();
    userInteracted.current = true;
    const a = touches[0]!;
    const b = touches[1]!;
    const hint = inferStageOriginFromTouch(a);
    if (hint && !stageOriginMeasured.current) stageOrigin.current = hint;
    const origin = stageOriginMeasured.current ? { ...stageOrigin.current } : { ...(hint ?? stageOrigin.current) };
    const base = latest.current;
    const rawMid = screenMidpoint(a, b);
    const mid = { x: rawMid.x - origin.x, y: rawMid.y - origin.y };
    gesture.current = {
      mode: "pinch",
      scale: base.scale,
      distance: Math.max(1, screenDistance(a, b)),
      origin,
      anchor: {
        x: (mid.x - base.x) / base.scale,
        y: (mid.y - base.y) / base.scale,
      },
    };
    lastTap.current = null;
  }

  function begin(touches: readonly NativeTouchEvent[]): void {
    cancelTapTimer();
    if (touches.length >= 2) {
      beginPinch(touches);
      return;
    }
    refreshStageOrigin();
    if (touches.length !== 1) return;
    const touch = touches[0]!;
    const pt = touchScreenPoint(touch);
    const hint = inferStageOriginFromTouch(touch);
    if (hint && !stageOriginMeasured.current) stageOrigin.current = hint;
    const base = latest.current;
    gesture.current = {
      mode: "pan",
      from: pt,
      last: pt,
      startPos: { x: base.x, y: base.y },
      originHint: hint,
      moved: false,
      panMode: "pending",
    };
  }

  function move(touches: readonly NativeTouchEvent[]): void {
    if (touches.length >= 2) {
      if (gesture.current?.mode !== "pinch") beginPinch(touches);
      const pinch = gesture.current;
      if (pinch?.mode !== "pinch") return;
      const a = touches[0]!;
      const b = touches[1]!;
      const spread = screenDistance(a, b);
      const { minZoom: floor } = box.current;
      const ratio = pinch.distance > 0 && spread > 0 ? spread / pinch.distance : 1;
      const scale = clampImageScale(pinch.scale * ratio, floor);
      const rawMid = screenMidpoint(a, b);
      const mid = { x: rawMid.x - pinch.origin.x, y: rawMid.y - pinch.origin.y };
      applyLive({
        scale,
        x: mid.x - pinch.anchor.x * scale,
        y: mid.y - pinch.anchor.y * scale,
      });
      reportScale(true);
      return;
    }
    if (touches.length !== 1) return;

    // Seamless transition when lifting one finger out of a pinch: re-anchor as a free 2D pan without jumping.
    if (gesture.current?.mode === "pinch") {
      const pt = touchScreenPoint(touches[0]!);
      const base = latest.current;
      gesture.current = {
        mode: "pan",
        from: pt,
        last: pt,
        startPos: { x: base.x, y: base.y },
        originHint: null,
        moved: true,
        panMode: "pan",
        fromPinch: true,
      };
      return;
    }

    const pan = gesture.current;
    if (pan?.mode !== "pan") return;
    const pt = touchScreenPoint(touches[0]!);
    pan.last = pt;
    const dx = pt.x - pan.from.x;
    const dy = pt.y - pan.from.y;

    if (!pan.moved) {
      if (dx * dx + dy * dy < TAP_SLOP * TAP_SLOP) return;
      pan.moved = true;
      const { frame: area, viewport: visible } = box.current;
      const canPanX = area.width * latest.current.scale > visible.width + 2;
      const canPanY = area.height * latest.current.scale > visible.height + 2;
      const adx = Math.abs(dx);
      const ady = Math.abs(dy);
      pan.panMode = !canPanX && adx > ady * SWIPE_AXIS_RATIO ? "x-edge" : "pan";
      if (pan.panMode === "pan" && (canPanX || canPanY)) {
        userInteracted.current = true;
      }
    }

    if (pan.panMode === "x-edge") return;
    applyLive({
      scale: latest.current.scale,
      x: pan.startPos.x + dx,
      y: pan.startPos.y + dy,
    });
  }

  /** Double tap: when fit >= 0.97 toggles 100% <-> 200%; when fit < 0.97 toggles fit <-> 100% around tap point. */
  function toggleAt(localPoint: StagePoint): void {
    userInteracted.current = true;
    const { frame: area, viewport: visible, minZoom: floor } = box.current;
    const fit = fitScale(area.width, area.height, visible.width, visible.height);
    const base = latest.current;
    if (fit >= 0.97) {
      if (base.scale < 1.5) {
        const anchorX = (localPoint.x - base.x) / base.scale;
        const anchorY = (localPoint.y - base.y) / base.scale;
        const nextScale = clampImageScale(2, floor);
        commit({
          scale: nextScale,
          x: localPoint.x - anchorX * nextScale,
          y: localPoint.y - anchorY * nextScale,
        });
      } else {
        commit(centeredImageTransform(1, area, visible, floor));
      }
    } else if (Math.abs(base.scale - fit) < 0.03) {
      const anchorX = (localPoint.x - base.x) / base.scale;
      const anchorY = (localPoint.y - base.y) / base.scale;
      const nextScale = clampImageScale(1, floor);
      commit({
        scale: nextScale,
        x: localPoint.x - anchorX * nextScale,
        y: localPoint.y - anchorY * nextScale,
      });
    } else {
      commit(centeredImageTransform(fit, area, visible, floor));
    }
    reportScale(false);
  }

  function end(event: GestureResponderEvent | null, cancelled = false): void {
    const done = gesture.current;
    gesture.current = null;
    if (!done) return;
    if (cancelled) {
      cancelTapTimer();
      lastTap.current = null;
      commit(latest.current, false);
      if (done.mode === "pinch" || done.fromPinch) reportScale(false);
      return;
    }
    if (done.mode === "pinch" || done.moved) {
      lastTap.current = null;
      if (done.mode === "pan" && done.moved && !done.fromPinch && swipeHandler.current) {
        const dx = done.last.x - done.from.x;
        const dy = done.last.y - done.from.y;
        if (Math.abs(dx) > SWIPE_MIN_DX && Math.abs(dx) > Math.abs(dy) * SWIPE_AXIS_RATIO) {
          const { frame: area, viewport: visible } = box.current;
          const sw = area.width * latest.current.scale;
          const atLeftEdge = sw <= visible.width + 2 || done.startPos.x >= -4;
          const atRightEdge = sw <= visible.width + 2 || done.startPos.x <= visible.width - sw + 4;
          if (dx < 0 && atRightEdge) swipeHandler.current(1);
          else if (dx > 0 && atLeftEdge) swipeHandler.current(-1);
        }
      }
      commit(latest.current, false);
      if (done.mode === "pinch" || done.fromPinch) reportScale(false);
      return;
    }

    // Pure tap: never reportScale() here so untouched image artboards still auto-refit on immersive/resize.
    const touch = (event?.nativeEvent.changedTouches?.[0] ?? event?.nativeEvent) as NativeTouchEvent | undefined;
    if (!touch) return;
    const screenPt = touchScreenPoint(touch);
    const localPt = toStageLocal(screenPt, done.originHint);
    const now = Date.now();
    const previous = lastTap.current;
    const close =
      previous !== null &&
      now - previous.time < DOUBLE_TAP_MS &&
      Math.abs(screenPt.x - previous.x) < DOUBLE_TAP_PX &&
      Math.abs(screenPt.y - previous.y) < DOUBLE_TAP_PX;
    if (close) {
      lastTap.current = null;
      cancelTapTimer();
      toggleAt(localPt);
    } else {
      lastTap.current = { time: now, x: screenPt.x, y: screenPt.y };
      if (tapHandler.current) {
        cancelTapTimer();
        tapTimer.current = setTimeout(() => {
          tapTimer.current = null;
          tapHandler.current?.();
        }, DOUBLE_TAP_MS);
      }
    }
  }

  function zoomTo(scale: number, center = false): void {
    const { frame: area, viewport: visible, minZoom: floor } = box.current;
    const nextScale = clampImageScale(scale, floor);
    const fit = fitScale(area.width, area.height, visible.width, visible.height);
    userInteracted.current = !(center && Math.abs(nextScale - fit) < 0.02);
    if (center) {
      commit(centeredImageTransform(nextScale, area, visible, floor));
      reportScale(false, true);
      return;
    }
    // Zoom smoothly around the viewport's visual center so +/- buttons never snap back to top-left.
    const base = latest.current;
    const cx = visible.width / 2;
    const cy = visible.height / 2;
    const anchorX = (cx - base.x) / base.scale;
    const anchorY = (cy - base.y) / base.scale;
    commit({
      scale: nextScale,
      x: cx - anchorX * nextScale,
      y: cy - anchorY * nextScale,
    });
    reportScale(false, false);
  }

  useImperativeHandle(ref, () => ({ zoomTo }), []);

  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => true,
        onMoveShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponderCapture: () => true,
        onPanResponderTerminationRequest: () => false,
        onShouldBlockNativeResponder: () => true,
        onPanResponderGrant: (event) => begin(extractTouches(event)),
        onPanResponderMove: (event) => move(extractTouches(event)),
        onPanResponderRelease: (event) => end(event, false),
        onPanResponderTerminate: () => end(null, true),
      }),
    // Gesture handlers read exclusively from stable refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const fallbackTx = centerOriginTranslate(view.x, view.y, view.scale, safeFrame.width, safeFrame.height);
  const contentBaseStyle: ViewStyle = {
    pointerEvents: "none",
    position: "absolute",
    left: 0,
    top: 0,
    width: safeFrame.width,
    height: safeFrame.height,
  };
  const webViewportStyle = isWeb()
    ? ({ touchAction: "none", userSelect: "none" } as unknown as ViewStyle)
    : undefined;
  const imageNode = (
    <Image
      source={{ uri: source }}
      resizeMode="contain"
      accessible
      accessibilityLabel={label}
      style={{ width: safeFrame.width, height: safeFrame.height }}
    />
  );

  return (
    <View
      ref={stageRef}
      testID="image-stage-viewport"
      collapsable={false}
      onLayout={refreshStageOrigin}
      style={[
        {
          position: "absolute",
          left: 0,
          top: 0,
          width: safeViewport.width,
          height: safeViewport.height,
          overflow: "hidden",
        },
        webViewportStyle,
      ]}
      {...responder.panHandlers}
    >
      {animValues ? (
        <Animated.View
          testID="image-stage-content"
          style={[
            contentBaseStyle,
            {
              transform: [
                { translateX: animValues.tx },
                { translateY: animValues.ty },
                { scale: animValues.scale },
              ],
            },
          ]}
        >
          {imageNode}
        </Animated.View>
      ) : (
        <View
          testID="image-stage-content"
          style={[
            contentBaseStyle,
            {
              transform: [
                { translateX: fallbackTx.tx },
                { translateY: fallbackTx.ty },
                { scale: view.scale },
              ],
            },
          ]}
        >
          {imageNode}
        </View>
      )}
    </View>
  );
});
