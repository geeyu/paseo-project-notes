import { forwardRef, useImperativeHandle, useMemo, useRef, useState } from "react";
import {
  Image,
  PanResponder,
  View,
  type GestureResponderEvent,
  type NativeTouchEvent,
} from "react-native";
import { PAGE_ZOOM_MAX, PAGE_ZOOM_MIN } from "../../shared/canvas/runtime-protocol";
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
}

type StagePoint = { x: number; y: number };

type StageGesture =
  | { mode: "pan"; from: StagePoint; pan: StagePoint; moved: boolean }
  | { mode: "pinch"; scale: number; distance: number; anchor: StagePoint };

/** The runtime's pan limit, so a transform stays well inside what engines can draw. */
const PAN_LIMIT = 1e7;
/** How far a finger travels before the gesture is a pan and no longer a tap. */
const TAP_SLOP = 6;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;

const stagePoint = (touch: NativeTouchEvent): StagePoint => ({ x: touch.locationX, y: touch.locationY });

function stageMidpoint(a: NativeTouchEvent, b: NativeTouchEvent): StagePoint {
  return { x: (a.locationX + b.locationX) / 2, y: (a.locationY + b.locationY) / 2 };
}

function stageDistance(a: NativeTouchEvent, b: NativeTouchEvent): number {
  const dx = a.locationX - b.locationX;
  const dy = a.locationY - b.locationY;
  return Math.sqrt(dx * dx + dy * dy);
}

const clampPan = (value: number): number => (value < -PAN_LIMIT ? -PAN_LIMIT : value > PAN_LIMIT ? PAN_LIMIT : value);
const clampImageScale = (scale: number): number => Math.min(PAGE_ZOOM_MAX, Math.max(PAGE_ZOOM_MIN, scale));

/**
 * A picture artboard in the phone's viewer: it has no page and therefore no runtime, so the same
 * gestures — one finger pans, two zoom around their midpoint, a double tap toggles 100% and fitted
 * — are done here on a transform of the designed-size frame.
 */
export const ImageStage = forwardRef<ImageStageHandle, ImageStageProps>(function ImageStage(
  { source, frame, viewport, initialScale, label, onScale },
  ref,
) {
  const offsetX = frame.width < viewport.width ? (viewport.width - frame.width) / 2 : 0;
  const offsetY = frame.height < viewport.height ? (viewport.height - frame.height) / 2 : 0;
  const [view, setView] = useState(() => ({ scale: clampImageScale(initialScale), x: 0, y: 0 }));
  // Gesture handlers live for the component's whole life; everything they read lives in refs.
  const latest = useRef(view);
  latest.current = view;
  const box = useRef({ frame, viewport, offsetX, offsetY });
  box.current = { frame, viewport, offsetX, offsetY };
  const gesture = useRef<StageGesture | null>(null);
  const lastTap = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastReport = useRef(0);
  const report = useRef(onScale);
  report.current = onScale;

  function apply(next: { scale: number; x: number; y: number }): void {
    latest.current = next;
    setView(next);
  }

  function reportScale(active: boolean, center = false): void {
    const now = Date.now();
    if (active && now - lastReport.current < 60) return;
    lastReport.current = now;
    report.current(latest.current.scale, center);
  }

  function beginPinch(touches: NativeTouchEvent[]): void {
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
    const base = latest.current;
    if (touches.length >= 2) {
      beginPinch(touches);
      return;
    }
    if (touches.length !== 1) return;
    gesture.current = { mode: "pan", from: stagePoint(touches[0]!), pan: { x: base.x, y: base.y }, moved: false };
  }

  function move(touches: NativeTouchEvent[]): void {
    if (touches.length >= 2) {
      if (gesture.current?.mode !== "pinch") beginPinch(touches);
      const pinch = gesture.current;
      if (pinch?.mode !== "pinch") return;
      const spread = stageDistance(touches[0]!, touches[1]!);
      const scale = clampImageScale(pinch.scale * (pinch.distance > 0 && spread > 0 ? spread / pinch.distance : 1));
      const mid = stageMidpoint(touches[0]!, touches[1]!);
      apply({
        scale,
        x: clampPan(mid.x - pinch.anchor.x * scale),
        y: clampPan(mid.y - pinch.anchor.y * scale),
      });
      reportScale(true);
      return;
    }
    const pan = gesture.current;
    if (pan?.mode !== "pan" || touches.length !== 1) return;
    const point = stagePoint(touches[0]!);
    const dx = point.x - pan.from.x;
    const dy = point.y - pan.from.y;
    if (!pan.moved && dx * dx + dy * dy < TAP_SLOP * TAP_SLOP) return;
    pan.moved = true;
    apply({ scale: latest.current.scale, x: clampPan(pan.pan.x + dx), y: clampPan(pan.pan.y + dy) });
    reportScale(true);
  }

  /** Double tap: 100% around the tapped point, or the whole picture centered when it is fitted. */
  function toggleAt(point: StagePoint): void {
    const { frame: area, viewport: visible, offsetX: shiftX, offsetY: shiftY } = box.current;
    const fit = fitScale(area.width, area.height, visible.width, visible.height);
    const base = latest.current;
    if (fit < 1 && Math.abs(base.scale - fit) < 0.005) {
      const anchorX = (point.x - base.x) / base.scale;
      const anchorY = (point.y - base.y) / base.scale;
      const scale = 1;
      apply({ scale, x: point.x - anchorX * scale, y: point.y - anchorY * scale });
    } else {
      apply({
        scale: fit,
        x: (visible.width - area.width * fit) / 2 - shiftX,
        y: (visible.height - area.height * fit) / 2 - shiftY,
      });
    }
    reportScale(false);
  }

  function end(event: GestureResponderEvent | null): void {
    const done = gesture.current;
    gesture.current = null;
    if (!done) return;
    reportScale(false);
    if (done.mode !== "pan" || done.moved) return;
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
      toggleAt(point);
    } else {
      lastTap.current = { time: now, x: point.x, y: point.y };
    }
  }

  function zoomTo(scale: number, center = false): void {
    const { frame: area, viewport: visible, offsetX: shiftX, offsetY: shiftY } = box.current;
    const next = clampImageScale(scale);
    apply({
      scale: next,
      x: center ? (visible.width - area.width * next) / 2 - shiftX : 0,
      y: center ? (visible.height - area.height * next) / 2 - shiftY : 0,
    });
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
        onPanResponderRelease: (event) => end(event),
        onPanResponderTerminate: () => end(null),
      }),
    [],
  );

  return (
    <View
      style={{ position: "absolute", left: offsetX, top: offsetY, width: frame.width, height: frame.height }}
      {...responder.panHandlers}
    >
      <View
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
