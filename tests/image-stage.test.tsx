import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, createRef } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

const probe = vi.hoisted(() => ({
  panCallbacks: null as Record<string, (...args: any[]) => unknown> | null,
}));

class MockAnimatedValue {
  value: number;
  constructor(initial: number) {
    this.value = initial;
  }
  setValue(next: number) {
    this.value = next;
  }
}

vi.mock("react-native", () => ({
  View: "View",
  Image: "Image",
  Platform: { OS: "ios" },
  Animated: {
    View: "AnimatedView",
    Value: MockAnimatedValue,
  },
  PanResponder: {
    create: (config: Record<string, (...args: any[]) => unknown>) => {
      probe.panCallbacks = config;
      return { panHandlers: { testPanHandlers: true } };
    },
  },
}));

const {
  ImageStage,
  centerOriginTranslate,
  clampImagePosition,
  centeredImageTransform,
} = await import("../client/canvas/image-stage");
import type { ImageStageHandle } from "../client/canvas/image-stage";

const mounted: ReactTestRenderer[] = [];
afterEach(() => {
  while (mounted.length > 0) {
    const r = mounted.pop()!;
    act(() => r.unmount());
  }
  probe.panCallbacks = null;
});

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.filter(Boolean).map(flattenStyle));
  }
  return style as Record<string, unknown>;
}

function readTransform(renderer: ReactTestRenderer) {
  const content = renderer.root.findByProps({ testID: "image-stage-content" });
  const flat = flattenStyle(content.props.style);
  const list = flat.transform as Array<Record<string, MockAnimatedValue | number>>;
  const getNum = (entry: MockAnimatedValue | number) =>
    entry instanceof MockAnimatedValue ? entry.value : entry;
  const tx = getNum(list.find(t => "translateX" in t)!.translateX!);
  const ty = getNum(list.find(t => "translateY" in t)!.translateY!);
  const scale = getNum(list.find(t => "scale" in t)!.scale!);
  return { tx, ty, scale };
}

/** Reconstructs the real on-screen top-left coordinate produced by RN center-origin matrix math. */
function renderedTopLeft(tx: number, ty: number, scale: number, frameWidth: number, frameHeight: number) {
  return {
    left: tx + (frameWidth * (1 - scale)) / 2,
    top: ty + (frameHeight * (1 - scale)) / 2,
  };
}

describe("ImageStage math & iOS anti-jitter gesture regression", () => {
  it("centerOriginTranslate places scaled top-left & bottom-right pixel-exact with zero transformOrigin", () => {
    const { tx, ty } = centerOriginTranslate(-210, 48, 0.75, 1440, 900);
    const topLeft = renderedTopLeft(tx, ty, 0.75, 1440, 900);
    expect(topLeft.left).toBeCloseTo(-210, 6);
    expect(topLeft.top).toBeCloseTo(48, 6);
    // Bottom-right corner of 1440x900 @ 0.75 => left + 1080, top + 675.
    const bottomRightX = (1440 - 720) * 0.75 + 720 + tx;
    const bottomRightY = (900 - 450) * 0.75 + 450 + ty;
    expect(bottomRightX).toBeCloseTo(-210 + 1440 * 0.75, 6);
    expect(bottomRightY).toBeCloseTo(48 + 900 * 0.75, 6);
  });

  it("centers a 1440x900 image cleanly when fitted onto a 390x700 phone viewport", () => {
    const fit = 390 / 1440;
    const t = centeredImageTransform(fit, { width: 1440, height: 900 }, { width: 390, height: 700 }, 0.1);
    expect(t.scale).toBeCloseTo(fit, 4);
    expect(t.x).toBeCloseTo(0, 4);
    expect(t.y).toBeCloseTo((700 - 900 * fit) / 2, 4);
  });

  it("pans smoothly in 2D using pageX/pageY with ZERO oscillation even if locationX/locationY wildly jitter", () => {
    const onScale = vi.fn();
    const ref = createRef<ImageStageHandle>();
    let r!: ReactTestRenderer;
    act(() => {
      r = create(
        createElement(ImageStage, {
          ref,
          source: "data:image/webp;base64,AAA",
          frame: { width: 1440, height: 900 },
          viewport: { width: 390, height: 640 },
          initialScale: 0.75, // 1080 x 675 > 390 x 640 -> freely pannable in both X and Y
          minZoom: 0.2,
          label: "实拍图",
          onScale,
        }),
      );
      mounted.push(r);
    });

    // Stationary full-viewport container & non-interactive inner image prevent iOS hit-target feedback.
    const vp = r.root.findByProps({ testID: "image-stage-viewport" });
    expect(flattenStyle(vp.props.style)).toMatchObject({ left: 0, top: 0, width: 390, height: 640, overflow: "hidden" });
    const content = r.root.findByProps({ testID: "image-stage-content" });
    expect(flattenStyle(content.props.style).pointerEvents).toBe("none");
    expect(content.props.pointerEvents).toBeUndefined();

    const before = readTransform(r);
    const startTL = renderedTopLeft(before.tx, before.ty, before.scale, 1440, 900);
    // Centered horizontally at 75%: (390 - 1080) / 2 = -345, vertically: (640 - 675) / 2 = -17.5
    expect(startTL.left).toBeCloseTo(-345, 2);
    expect(startTL.top).toBeCloseTo(-17.5, 2);

    // Simulate iOS drag where pageX/pageY advance smoothly by (-20, -10) per frame while locationX/locationY
    // violently jump back and forth (the exact feedback pattern that used to cause 60Hz jitter).
    act(() => {
      probe.panCallbacks!.onPanResponderGrant!({
        nativeEvent: { touches: [{ pageX: 200, pageY: 300, locationX: 200, locationY: 220 }] },
      });
    });

    const leftHistory: number[] = [];
    const steps = [
      { pageX: 180, pageY: 292, locationX: 999, locationY: -500 },
      { pageX: 150, pageY: 280, locationX: 12, locationY: 880 },
      { pageX: 110, pageY: 268, locationX: 777, locationY: 14 },
      { pageX: 70, pageY: 260, locationX: -200, locationY: 600 },
    ];
    for (const s of steps) {
      act(() => {
        probe.panCallbacks!.onPanResponderMove!({ nativeEvent: { touches: [s] } });
      });
      const cur = readTransform(r);
      leftHistory.push(renderedTopLeft(cur.tx, cur.ty, cur.scale, 1440, 900).left);
    }

    // Must monotonically advance left (-365 -> -395 -> -435 -> -475) with ZERO back-and-forth jitter!
    expect(leftHistory[0]).toBeCloseTo(-365, 2);
    expect(leftHistory[1]).toBeCloseTo(-395, 2);
    expect(leftHistory[2]).toBeCloseTo(-435, 2);
    expect(leftHistory[3]).toBeCloseTo(-475, 2);

    act(() => {
      probe.panCallbacks!.onPanResponderRelease!({ nativeEvent: { changedTouches: [] } });
    });
    const settled = readTransform(r);
    const settledTL = renderedTopLeft(settled.tx, settled.ty, settled.scale, 1440, 900);
    expect(settledTL.left).toBeCloseTo(-475, 2);
    // Clamped cleanly inside [640 - 675, 0] = [-35, 0]
    expect(settledTL.top).toBeCloseTo(-35, 2);
  });

  it("pinch-zooms smoothly around fingers' midpoint and hands off cleanly to 1-finger pan without jumping", () => {
    const onScale = vi.fn();
    let r!: ReactTestRenderer;
    act(() => {
      r = create(
        createElement(ImageStage, {
          source: "data:image/webp;base64,AAA",
          frame: { width: 1440, height: 900 },
          viewport: { width: 390, height: 640 },
          initialScale: 0.5,
          minZoom: 0.2,
          label: "实拍图",
          onScale,
        }),
      );
      mounted.push(r);
    });

    // Two fingers 100px apart centered at (195, 320), stage origin = (0, 80)
    act(() => {
      probe.panCallbacks!.onPanResponderGrant!({
        nativeEvent: {
          touches: [
            { pageX: 145, pageY: 400, locationX: 145, locationY: 320 },
            { pageX: 245, pageY: 400, locationX: 245, locationY: 320 },
          ],
        },
      });
    });

    // Spread fingers to 200px apart -> scale doubles 0.5 -> 1.0
    act(() => {
      probe.panCallbacks!.onPanResponderMove!({
        nativeEvent: {
          touches: [
            { pageX: 95, pageY: 400, locationX: 10, locationY: 999 },
            { pageX: 295, pageY: 400, locationX: 888, locationY: -50 },
          ],
        },
      });
    });
    const afterPinch = readTransform(r);
    expect(afterPinch.scale).toBeCloseTo(1.0, 2);
    const tlAfterPinch = renderedTopLeft(afterPinch.tx, afterPinch.ty, afterPinch.scale, 1440, 900);

    // Lift one finger -> first 1-finger move re-anchors without jumping!
    act(() => {
      probe.panCallbacks!.onPanResponderMove!({
        nativeEvent: { touches: [{ pageX: 295, pageY: 400, locationX: 0, locationY: 0 }] },
      });
    });
    const afterHandoff = readTransform(r);
    const tlAfterHandoff = renderedTopLeft(afterHandoff.tx, afterHandoff.ty, afterHandoff.scale, 1440, 900);
    expect(tlAfterHandoff.left).toBeCloseTo(tlAfterPinch.left, 2);
    expect(tlAfterHandoff.top).toBeCloseTo(tlAfterPinch.top, 2);

    // Continue dragging 40px right -> moves cleanly by +40px
    act(() => {
      probe.panCallbacks!.onPanResponderMove!({
        nativeEvent: { touches: [{ pageX: 335, pageY: 400, locationX: 0, locationY: 0 }] },
      });
    });
    const afterContinue = readTransform(r);
    const tlAfterContinue = renderedTopLeft(afterContinue.tx, afterContinue.ty, afterContinue.scale, 1440, 900);
    expect(tlAfterContinue.left).toBeCloseTo(tlAfterPinch.left + 40, 2);
  });

  it("zoomTo(next, false) preserves viewport center instead of snapping back to top-left, and re-fits when viewport arrives", () => {
    const onScale = vi.fn();
    const ref = createRef<ImageStageHandle>();
    let r!: ReactTestRenderer;
    act(() => {
      r = create(
        createElement(ImageStage, {
          ref,
          source: "data:image/webp;base64,AAA",
          frame: { width: 1440, height: 900 },
          viewport: { width: 1, height: 1 },
          initialScale: 0.27,
          minZoom: 0.2,
          label: "实拍图",
          onScale,
        }),
      );
      mounted.push(r);
    });

    // Real 390x700 viewport layout arrives asynchronously -> auto centers at fit scale.
    act(() => {
      r.update(
        createElement(ImageStage, {
          ref,
          source: "data:image/webp;base64,AAA",
          frame: { width: 1440, height: 900 },
          viewport: { width: 390, height: 700 },
          initialScale: 390 / 1440,
          minZoom: 0.2,
          label: "实拍图",
          onScale,
        }),
      );
    });
    const fitted = readTransform(r);
    const fitTL = renderedTopLeft(fitted.tx, fitted.ty, fitted.scale, 1440, 900);
    expect(fitTL.left).toBeCloseTo(0, 2);
    expect(fitTL.top).toBeCloseTo((700 - 900 * (390 / 1440)) / 2, 2);

    // Zoom in via + button (center=false) to 0.75: must remain centered around viewport center (195, 350),
    // NOT snap top-left to (0, 0).
    act(() => {
      ref.current!.zoomTo(0.75, false);
    });
    const zoomed = readTransform(r);
    const zoomedTL = renderedTopLeft(zoomed.tx, zoomed.ty, zoomed.scale, 1440, 900);
    expect(zoomed.scale).toBeCloseTo(0.75, 4);
    expect(zoomedTL.left).toBeCloseTo((390 - 1440 * 0.75) / 2, 2);
    expect(zoomedTL.top).toBeCloseTo((700 - 900 * 0.75) / 2, 2);
  });

  it("triggers edge swipe callback when fitted horizontally and swiped across", () => {
    const onSwipe = vi.fn();
    let r!: ReactTestRenderer;
    act(() => {
      r = create(
        createElement(ImageStage, {
          source: "data:image/webp;base64,AAA",
          frame: { width: 1440, height: 900 },
          viewport: { width: 390, height: 700 },
          initialScale: 390 / 1440,
          minZoom: 0.2,
          label: "实拍图",
          onScale: vi.fn(),
          onSwipe,
        }),
      );
      mounted.push(r);
    });

    act(() => {
      probe.panCallbacks!.onPanResponderGrant!({
        nativeEvent: { touches: [{ pageX: 280, pageY: 320, locationX: 280, locationY: 240 }] },
      });
      probe.panCallbacks!.onPanResponderMove!({
        nativeEvent: { touches: [{ pageX: 160, pageY: 324, locationX: 160, locationY: 244 }] },
      });
      probe.panCallbacks!.onPanResponderRelease!({ nativeEvent: { changedTouches: [] } });
    });
    expect(onSwipe).toHaveBeenCalledWith(1);
    expect(clampImagePosition(50, 50, 1, { width: 1440, height: 900 }, { width: 390, height: 700 }, false)).toEqual({
      scale: 1,
      x: 0,
      y: 0,
    });
  });

  it("does not trigger artboard swipe when drifting >56px after lifting one finger out of a pinch", () => {
    const onSwipe = vi.fn();
    let r!: ReactTestRenderer;
    act(() => {
      r = create(
        createElement(ImageStage, {
          source: "data:image/webp;base64,AAA",
          frame: { width: 1440, height: 900 },
          viewport: { width: 390, height: 700 },
          initialScale: 390 / 1440,
          minZoom: 0.2,
          label: "实拍图",
          onScale: vi.fn(),
          onSwipe,
        }),
      );
      mounted.push(r);
    });

    // Pinch down back to fit, then lift one finger and drift >100px horizontally before lifting the second.
    act(() => {
      probe.panCallbacks!.onPanResponderGrant!({
        nativeEvent: {
          touches: [
            { pageX: 120, pageY: 350, locationX: 120, locationY: 270 },
            { pageX: 260, pageY: 350, locationX: 260, locationY: 270 },
          ],
        },
      });
      probe.panCallbacks!.onPanResponderMove!({
        nativeEvent: {
          touches: [
            { pageX: 140, pageY: 350, locationX: 140, locationY: 270 },
            { pageX: 240, pageY: 350, locationX: 240, locationY: 270 },
          ],
        },
      });
      probe.panCallbacks!.onPanResponderMove!({
        nativeEvent: { touches: [{ pageX: 240, pageY: 350, locationX: 240, locationY: 270 }] },
      });
      probe.panCallbacks!.onPanResponderMove!({
        nativeEvent: { touches: [{ pageX: 100, pageY: 350, locationX: 100, locationY: 270 }] },
      });
      probe.panCallbacks!.onPanResponderRelease!({ nativeEvent: { changedTouches: [] } });
    });
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("does not freeze scale on single-tap and auto-refits on immersive/rotation resize, plus toggles 100%<->200% when 0.97<=fit<1", () => {
    const onScale = vi.fn();
    let r!: ReactTestRenderer;
    act(() => {
      r = create(
        createElement(ImageStage, {
          source: "data:image/webp;base64,AAA",
          frame: { width: 390, height: 856 },
          viewport: { width: 390, height: 700 },
          initialScale: 700 / 856,
          minZoom: 0.2,
          label: "手机实拍图",
          onScale,
        }),
      );
      mounted.push(r);
    });

    // Pure single-tap must NOT call onScale (so immersive toggle can auto-refit cleanly).
    act(() => {
      probe.panCallbacks!.onPanResponderGrant!({
        nativeEvent: { touches: [{ pageX: 195, pageY: 350, locationX: 195, locationY: 270 }] },
      });
      probe.panCallbacks!.onPanResponderRelease!({
        nativeEvent: { changedTouches: [{ pageX: 195, pageY: 350, locationX: 195, locationY: 270 }] },
      });
    });
    expect(onScale).not.toHaveBeenCalled();

    // Immersive mode expands viewport height 700 -> 844 (fit = 844/856 = 0.986 in [0.97, 1.0)).
    act(() => {
      r.update(
        createElement(ImageStage, {
          source: "data:image/webp;base64,AAA",
          frame: { width: 390, height: 856 },
          viewport: { width: 390, height: 844 },
          initialScale: 1,
          minZoom: 0.2,
          label: "手机实拍图",
          onScale,
        }),
      );
    });
    expect(readTransform(r).scale).toBeCloseTo(1, 3);

    // Double-tap near fit=0.986 must zoom cleanly to 200% (no dead-zone stuck at 100%).
    act(() => {
      probe.panCallbacks!.onPanResponderGrant!({
        nativeEvent: { touches: [{ pageX: 195, pageY: 420, locationX: 195, locationY: 420 }] },
      });
      probe.panCallbacks!.onPanResponderRelease!({
        nativeEvent: { changedTouches: [{ pageX: 195, pageY: 420, locationX: 195, locationY: 420 }] },
      });
      probe.panCallbacks!.onPanResponderGrant!({
        nativeEvent: { touches: [{ pageX: 195, pageY: 420, locationX: 195, locationY: 420 }] },
      });
      probe.panCallbacks!.onPanResponderRelease!({
        nativeEvent: { changedTouches: [{ pageX: 195, pageY: 420, locationX: 195, locationY: 420 }] },
      });
    });
    expect(readTransform(r).scale).toBeCloseTo(2, 2);
  });
});
