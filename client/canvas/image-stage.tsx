import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import {
  Image,
  PanResponder,
  View,
  type GestureResponderEvent,
  type NativeTouchEvent,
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
  /** The artboard's designed size: the picture is drawn to it and scales from its top-left corner. */
  frame: { width: number; height: number };
  /** The visible area under the chips, in screen pixels. */
  viewport: { width: number; height: number };
  /** The scale the reader left this artboard at, before it was remounted. */
  initialScale: number;
  label: string;
  onScale(scale: number, center?: boolean): void;
  /** Optional single-tap callback (debounced against double-tap) for immersive mode toggle. */
  onTap?(): void;
  /** Optional edge horizontal swipe callback to navigate between artboards. */
  onSwipe?(delta: -1 | 1): void;
}

type StagePoint = { x: number; y: number };

type PanAxis = "pending" | "y" | "x" | "free" | "x-edge";

type StageGesture =
  | { mode: "pan"; from: StagePoint; last: StagePoint; pan: StagePoint; moved: boolean; axis: PanAxis }
  | { mode: "pinch"; scale: number; distance: number; anchor: StagePoint };

/** How far a finger travels before the gesture is a pan and no longer a tap. */
const TAP_SLOP = 8;
const AXIS_LOCK_RATIO = 1.5;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
const SWIPE_MIN_DX = 56;
const SWIPE_AXIS_RATIO = 1.8;

const stagePoint = (touch: NativeTouchEvent): StagePoint => ({ x: touch.locationX, y: touch.locationY });

function stageMidpoint(a: NativeTouchEvent, b: NativeTouchEvent): StagePoint {
  return { x: (a.locationX + b.locationX) / 2, y: (a.locationY + b.locationY) / 2 };
}

function stageDistance(a: NativeTouchEvent, b: NativeTouchEvent): number {
  const dx = a.locationX - b.locationX;
  const dy = a.locationY - b.locationY;
  return Math.sqrt(dx * dx + dy * dy);
}

const clampValue = (value: number, min: number, max: number): number =>
  value < min ? min : value > max ? max : value;

const clampImageScale = (scale: number): number => Math.min(PAGE_ZOOM_MAX, Math.max(PAGE_ZOOM_MIN, scale));

/**
 * Viewport boundary clamp:
 * - X locks centered when the scaled image fits the viewport width (zero sideways wobble),
 *   and clamps cleanly to `[viewSize - scaledSize, 0]` when zoomed wider.
 * - Y clamps tightly when shorter than viewport and allows subtle 36px damped rubber-band slack when taller.
 */
function clampHorizontal(screenOffset: number, scaledSize: number, viewSize: number): number {
  if (!(scaledSize > 0) || !(viewSize > 0)) return 0;
  if (scaledSize <= viewSize + 2) {
    return scaledSize < viewSize ? (viewSize - scaledSize) / 2 : 0;
  }
  return clampValue(screenOffset, viewSize - scaledSize, 0);
}

function clampVertical(screenOffset: number, scaledSize: number, viewSize: number): number {
  if (!(scaledSize > 0) || !(viewSize > 0)) return 0;
  if (scaledSize <= viewSize) {
    return (viewSize - scaledSize) / 2;
  }
  const min = viewSize - scaledSize;
  const slack = 36;
  if (screenOffset < min) return min - Math.min(slack, (min - screenOffset) * 0.35);
  if (screenOffset > 0) return Math.min(slack, screenOffset * 0.35);
  return screenOffset;
}

/**
 * A picture artboard in the phone's viewer: it has no page and therefore no runtime, so the same
 * gestures — one finger pans, two zoom around their midpoint, a double tap toggles 100%/200% and fitted
 * — are done here on a transform of the designed-size frame.
 */
export const ImageStage = forwardRef<ImageStageHandle, ImageStageProps>(function ImageStage(
  { source, frame, viewport, initialScale, label, onScale, onTap, onSwipe },
  ref,
) {
  const offsetX = frame.width < viewport.width ? (viewport.width - frame.width) / 2 : 0;
  const offsetY = frame.height < viewport.height ? (viewport.height - frame.height) / 2 : 0;
  const [view, setView] = useState(() => ({ scale: clampImageScale(initialScale), x: 0, y: 0 }));
  // Gesture handlers live for the component's whole life; everything they read lives in refs.
  const latest = useRef(view);
  latest.current = view;
  const contentRef = useRef<View | null>(null);
  const gestureRaf = useRef(0);
  const box = useRef({ frame, viewport, offsetX, offsetY });
  box.current = { frame, viewport, offsetX, offsetY };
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
    if (gestureRaf.current && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(gestureRaf.current);
      gestureRaf.current = 0;
    }
  }, []);

  function writeDirectTransform(next: { scale: number; x: number; y: number }): boolean {
    const node = contentRef.current as unknown as {
      style?: { transform?: string };
      setNativeProps?: (props: Record<string, unknown>) => void;
    } | null;
    if (!node) return false;
    if (isWeb() && node.style) {
      node.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.scale})`;
      return true;
    }
    if (typeof node.setNativeProps === "function") {
      node.setNativeProps({
        style: { transform: [{ translateX: next.x }, { translateY: next.y }, { scale: next.scale }] },
      });
      return true;
    }
    return false;
  }

  function applyLive(next: { scale: number; x: number; y: number }): void {
    const clamped = clampCoords(next.scale, next.x, next.y);
    latest.current = clamped;
    const flush = () => {
      gestureRaf.current = 0;
      if (!writeDirectTransform(latest.current)) {
        setView(latest.current);
      }
    };
    if (typeof requestAnimationFrame === "function") {
      if (!gestureRaf.current) gestureRaf.current = requestAnimationFrame(flush);
    } else {
      flush();
    }
  }

  function cancelTapTimer(): void {
    if (!tapTimer.current) return;
    clearTimeout(tapTimer.current);
    tapTimer.current = null;
  }

  function clampCoords(scale: number, x: number, y: number): { scale: number; x: number; y: number } {
    const { frame: area, viewport: visible, offsetX: shiftX, offsetY: shiftY } = box.current;
    const clampedX = clampHorizontal(x + shiftX, area.width * scale, visible.width) - shiftX;
    const clampedY = clampVertical(y + shiftY, area.height * scale, visible.height) - shiftY;
    return { scale, x: clampedX, y: clampedY };
  }

  function settleCoords(scale: number, x: number, y: number): { scale: number; x: number; y: number } {
    const { frame: area, viewport: visible, offsetX: shiftX, offsetY: shiftY } = box.current;
    const sw = area.width * scale;
    const sh = area.height * scale;
    const screenX = sw <= visible.width ? (visible.width - sw) / 2 : clampValue(x + shiftX, visible.width - sw, 0);
    const screenY = sh <= visible.height ? (visible.height - sh) / 2 : clampValue(y + shiftY, visible.height - sh, 0);
    return { scale, x: screenX - shiftX, y: screenY - shiftY };
  }

  function apply(next: { scale: number; x: number; y: number }, settle = false): void {
    if (gestureRaf.current && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(gestureRaf.current);
      gestureRaf.current = 0;
    }
    const clamped = settle ? settleCoords(next.scale, next.x, next.y) : clampCoords(next.scale, next.x, next.y);
    latest.current = clamped;
    writeDirectTransform(clamped);
    setView(clamped);
  }

  function reportScale(active: boolean, center = false): void {
    const now = Date.now();
    if (active && now - lastReport.current < 60) return;
    lastReport.current = now;
    report.current(latest.current.scale, center);
  }

  function beginPinch(touches: NativeTouchEvent[]): void {
    cancelTapTimer();
    const base = latest.current;
    const mid = stageMidpoint(touches[0]!, touches[1]!);
    gesture.current = {
      mode: "pinch",
      scale: base.scale,
      distance: stageDistance(touches[0]!, touches[1]!),
      // The content point under the fingers' midpoint, which stays there as they spread.
      anchor: { x: (mid.x - base.x) / base.scale, y: (mid.y - base.y) / base.scale },
    };
    lastTap.current = null;
  }

  function begin(touches: NativeTouchEvent[]): void {
    cancelTapTimer();
    const base = latest.current;
    if (touches.length >= 2) {
      beginPinch(touches);
      return;
    }
    if (touches.length !== 1) return;
    const pt = stagePoint(touches[0]!);
    gesture.current = { mode: "pan", from: pt, last: pt, pan: { x: base.x, y: base.y }, moved: false, axis: "pending" };
  }

  function move(touches: NativeTouchEvent[]): void {
    if (touches.length >= 2) {
      if (gesture.current?.mode !== "pinch") beginPinch(touches);
      const pinch = gesture.current;
      if (pinch?.mode !== "pinch") return;
      const spread = stageDistance(touches[0]!, touches[1]!);
      const scale = clampImageScale(pinch.scale * (pinch.distance > 0 && spread > 0 ? spread / pinch.distance : 1));
      const mid = stageMidpoint(touches[0]!, touches[1]!);
      applyLive({
        scale,
        x: mid.x - pinch.anchor.x * scale,
        y: mid.y - pinch.anchor.y * scale,
      });
      return;
    }
    const pan = gesture.current;
    if (pan?.mode !== "pan" || touches.length !== 1) return;
    const point = stagePoint(touches[0]!);
    pan.last = point;
    const dx = point.x - pan.from.x;
    const dy = point.y - pan.from.y;
    if (!pan.moved) {
      if (dx * dx + dy * dy < TAP_SLOP * TAP_SLOP) return;
      pan.moved = true;
      const adx = Math.abs(dx);
      const ady = Math.abs(dy);
      const { frame: area, viewport: visible } = box.current;
      const canPanX = area.width * latest.current.scale > visible.width + 2;
      if (!canPanX) {
        pan.axis = adx > ady * SWIPE_AXIS_RATIO ? "x-edge" : "y";
      } else if (ady >= adx * AXIS_LOCK_RATIO) {
        pan.axis = "y";
      } else if (adx >= ady * AXIS_LOCK_RATIO) {
        pan.axis = "x";
      } else {
        pan.axis = "free";
      }
    }
    if (pan.axis === "x-edge") return;
    const nextX = pan.axis === "y" ? pan.pan.x : pan.pan.x + dx;
    const nextY = pan.axis === "x" ? pan.pan.y : pan.pan.y + dy;
    applyLive({ scale: latest.current.scale, x: nextX, y: nextY });
  }

  /** Double tap: when fit >= 1 toggles 1.0x <-> 2.0x; when fit < 1 toggles fit <-> 1.0x around tap point. */
  function toggleAt(point: StagePoint): void {
    const { frame: area, viewport: visible, offsetX: shiftX, offsetY: shiftY } = box.current;
    const fit = fitScale(area.width, area.height, visible.width, visible.height);
    const base = latest.current;
    if (fit >= 1) {
      if (base.scale < 1.5) {
        const anchorX = (point.x - base.x) / base.scale;
        const anchorY = (point.y - base.y) / base.scale;
        const scale = clampImageScale(2);
        apply({ scale, x: point.x - anchorX * scale, y: point.y - anchorY * scale }, true);
      } else {
        apply({
          scale: 1,
          x: (visible.width - area.width) / 2 - shiftX,
          y: (visible.height - area.height) / 2 - shiftY,
        }, true);
      }
    } else if (Math.abs(base.scale - fit) < 0.02) {
      const anchorX = (point.x - base.x) / base.scale;
      const anchorY = (point.y - base.y) / base.scale;
      const scale = 1;
      apply({ scale, x: point.x - anchorX * scale, y: point.y - anchorY * scale }, true);
    } else {
      apply({
        scale: fit,
        x: (visible.width - area.width * fit) / 2 - shiftX,
        y: (visible.height - area.height * fit) / 2 - shiftY,
      }, true);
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
      apply(latest.current, true);
      reportScale(false);
      return;
    }
    if (done.mode === "pinch" || done.moved) {
      if (done.mode === "pan" && done.moved && swipeHandler.current) {
        const dx = done.last.x - done.from.x;
        const dy = done.last.y - done.from.y;
        if (Math.abs(dx) > SWIPE_MIN_DX && Math.abs(dx) > Math.abs(dy) * SWIPE_AXIS_RATIO) {
          const { frame: area, viewport: visible, offsetX: shiftX } = box.current;
          const sw = area.width * latest.current.scale;
          const startScreenX = done.pan.x + shiftX;
          const atLeftEdge = sw <= visible.width + 2 || startScreenX >= -4;
          const atRightEdge = sw <= visible.width + 2 || startScreenX <= visible.width - sw + 4;
          if (dx < 0 && atRightEdge) swipeHandler.current(1);
          else if (dx > 0 && atLeftEdge) swipeHandler.current(-1);
        }
      }
      apply(latest.current, true);
      reportScale(false);
      return;
    }
    reportScale(false);
    const touch = (event?.nativeEvent.changedTouches?.[0] ?? event?.nativeEvent) as NativeTouchEvent | undefined;
    if (!touch) return;
    const point = stagePoint(touch);
    const now = Date.now();
    const previous = lastTap.current;
    const close =
      previous !== null &&
      now - previous.time < DOUBLE_TAP_MS &&
      Math.abs(point.x - previous.x) < DOUBLE_TAP_PX &&
      Math.abs(point.y - previous.y) < DOUBLE_TAP_PX;
    if (close) {
      lastTap.current = null;
      cancelTapTimer();
      toggleAt(point);
    } else {
      lastTap.current = { time: now, x: point.x, y: point.y };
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
    const { frame: area, viewport: visible, offsetX: shiftX, offsetY: shiftY } = box.current;
    const next = clampImageScale(scale);
    apply({
      scale: next,
      x: center ? (visible.width - area.width * next) / 2 - shiftX : 0,
      y: center ? (visible.height - area.height * next) / 2 - shiftY : 0,
    }, center);
    reportScale(false, center);
  }

  useImperativeHandle(ref, () => ({ zoomTo }), []);
  const responder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: (event) => begin(event.nativeEvent.touches),
        onPanResponderMove: (event) => move(event.nativeEvent.touches),
        onPanResponderRelease: (event) => end(event, false),
        onPanResponderTerminate: () => end(null, true),
      }),
    [],
  );

  return (
    <View
      style={{ position: "absolute", left: offsetX, top: offsetY, width: frame.width, height: frame.height }}
      {...responder.panHandlers}
    >
      <View
        ref={contentRef}
        style={{
          width: frame.width,
          height: frame.height,
          transformOrigin: "left top",
          transform: [{ translateX: view.x }, { translateY: view.y }, { scale: view.scale }],
        }}
      >
        <Image
          source={{ uri: source }}
          resizeMode="contain"
          accessible
          accessibilityLabel={label}
          style={{ width: frame.width, height: frame.height }}
        />
      </View>
    </View>
  );
});
