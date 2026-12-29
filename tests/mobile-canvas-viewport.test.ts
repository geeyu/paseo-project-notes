import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, forwardRef, useImperativeHandle } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import type { Manifest } from "../shared/canvas/design";
import type { ArtboardView } from "../shared/canvas/rpc";
import { PROTOCOL_MARK } from "../shared/canvas/runtime-protocol";

const platformState = vi.hoisted(() => ({
  os: "web" as "web" | "ios" | "android",
  width: 1200,
  height: 800,
}));

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Image: "Image",
  ActivityIndicator: "ActivityIndicator",
  ScrollView: "ScrollView",
  Platform: {
    get OS() {
      return platformState.os;
    },
  },
  StyleSheet: { hairlineWidth: 1 },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  useWindowDimensions: () => ({ width: platformState.width, height: platformState.height }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const HtmlFrame = forwardRef((props: Record<string, unknown>, ref) => {
    useImperativeHandle(ref, () => ({ postMessage() {} }));
    return createElement("HtmlFrame", props);
  });
  return {
    Icon: "Icon",
    HtmlFrame,
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => async () => undefined,
}));

const {
  minZoomForBoard,
  resolveEffectiveViewMode,
  stepZoomScale,
  useMobileCanvasViewport,
} = await import("../client/canvas/mobile-viewport");
const { PageCanvas } = await import("../client/canvas/mobile-page-canvas");
const { designChunkVariant, MOBILE_VIEWPORT_BREAKPOINT } = await import("../client/design-canvas-view");

function makeBoard(overrides: Partial<ArtboardView> & { id: string }): ArtboardView {
  return {
    title: overrides.id,
    file: `${overrides.id}.html`,
    width: 1440,
    kind: "html",
    html: `<main>${overrides.id}</main>`,
    image: null,
    error: null,
    version: "v1",
    source: "s1",
    ...overrides,
  };
}

const FLOW_BOARD = makeBoard({ id: "flow-page", layout: "flow" });
const DIAGRAM_BOARD = makeBoard({ id: "arch-diagram", layout: "diagram", width: 1440 });
const FIXED_BOARD = makeBoard({ id: "fixed-screen", width: 1440, height: 900 });
const IMAGE_BOARD = makeBoard({
  id: "ref-shot",
  file: "references/ref-shot.webp",
  kind: "image",
  html: null,
  image: "data:image/webp;base64,AAAA",
  width: 1440,
  height: 900,
});

const MANIFEST: Manifest = {
  version: 1,
  title: "Viewport Test",
  kind: "prototype",
  artboards: [
    { id: "flow-page", title: "Flow", file: "flow-page.html", width: 1440, layout: "flow" },
    { id: "arch-diagram", title: "Diagram", file: "arch-diagram.html", width: 1440, layout: "diagram" },
    { id: "fixed-screen", title: "Fixed", file: "fixed-screen.html", width: 1440, height: 900 },
    { id: "ref-shot", title: "Image", file: "references/ref-shot.webp", kind: "image", width: 1440, height: 900 },
  ],
};

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  platformState.os = "web";
  platformState.width = 1200;
  platformState.height = 800;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveEffectiveViewMode, zoom math, and narrow-web chunk routing", () => {
  it("resolves 3-state viewMode synchronously with zero initial desktop flash and strict image guard", () => {
    expect(resolveEffectiveViewMode("auto", null, MANIFEST)).toBe("phone");
    expect(resolveEffectiveViewMode("desktop", null, MANIFEST)).toBe("phone");
    expect(resolveEffectiveViewMode("auto", FLOW_BOARD, MANIFEST)).toBe("phone");
    expect(resolveEffectiveViewMode("auto", DIAGRAM_BOARD, MANIFEST)).toBe("desktop");
    expect(resolveEffectiveViewMode("auto", FIXED_BOARD, MANIFEST)).toBe("desktop");
    expect(resolveEffectiveViewMode("auto", IMAGE_BOARD, MANIFEST)).toBe("desktop");

    // Manual preference persists across HTML artboards (including diagram & fixed-height HTML artboards).
    expect(resolveEffectiveViewMode("desktop", FLOW_BOARD, MANIFEST)).toBe("desktop");
    expect(resolveEffectiveViewMode("phone", DIAGRAM_BOARD, MANIFEST)).toBe("phone");
    expect(resolveEffectiveViewMode("phone", FIXED_BOARD, MANIFEST)).toBe("phone");

    // Image artboards always stay in desktop mode regardless of manual preference.
    expect(resolveEffectiveViewMode("phone", IMAGE_BOARD, MANIFEST)).toBe("desktop");

    // Null height on legacy mock objects does not erroneously classify as fixed desktop.
    const nullHeightBoard = makeBoard({ id: "legacy", height: null as unknown as undefined });
    expect(resolveEffectiveViewMode("auto", nullHeightBoard, null)).toBe("phone");
  });

  it("allows zooming out below 100% in phone mode and cleanly steps through desktop fit stops", () => {
    const phoneMin = minZoomForBoard("phone", 1);
    expect(phoneMin).toBe(0.5);
    expect(stepZoomScale(1, -1, phoneMin, 4, 1)).toBeLessThan(1);
    expect(stepZoomScale(0.67, -1, phoneMin, 4, 1)).toBe(0.5);
    expect(stepZoomScale(0.85, 1, phoneMin, 4, 1)).toBe(1);

    const desktopFit = 390 / 1440; // ~0.2708
    const desktopMin = minZoomForBoard("desktop", desktopFit);
    expect(desktopMin).toBeLessThan(desktopFit);
    expect(stepZoomScale(desktopFit, 1, desktopMin, 4, desktopFit)).toBe(0.33);
    expect(stepZoomScale(0.33, -1, desktopMin, 4, desktopFit)).toBeCloseTo(desktopFit, 2);
  });

  it("routes narrow mobile web browsers (< 840px) to the mobile chunk unless compact is explicitly false", () => {
    expect(MOBILE_VIEWPORT_BREAKPOINT).toBe(840);
    platformState.os = "web";
    expect(designChunkVariant(undefined, 390)).toBe("mobile");
    expect(designChunkVariant(undefined, 839)).toBe("mobile");
    expect(designChunkVariant(undefined, 840)).toBe("desktop");
    expect(designChunkVariant(undefined, 1440)).toBe("desktop");
    expect(designChunkVariant(false, 390)).toBe("desktop");
    expect(designChunkVariant(true, 1440)).toBe("mobile");

    platformState.os = "ios";
    expect(designChunkVariant(false, 1440)).toBe("mobile");
    expect(designChunkVariant(undefined, 1440)).toBe("mobile");
  });
});

describe("useMobileCanvasViewport session persistence, gesturing freeze, and PageCanvas reflow", () => {
  it("persists manual viewMode across artboards, remembers per-board (scale, pan), and resets only on design slug change", async () => {
    const artboards = [FLOW_BOARD, DIAGRAM_BOARD, FIXED_BOARD, IMAGE_BOARD];
    const postedByBoard = new Map<string, Array<Record<string, unknown>>>();
    let latest!: ReturnType<typeof useMobileCanvasViewport>;
    const observedFirstRenderModes: string[] = [];

    function Harness({ slug, board }: { slug: string; board: ArtboardView | null }) {
      const vp = useMobileCanvasViewport({
        activeSlug: slug,
        viewingVersion: null,
        manifest: MANIFEST,
        artboards,
        activeBoard: board,
        annotate: false,
        onNavigateIndex: () => undefined,
        onStepArtboard: () => undefined,
        onTapStage: () => undefined,
        onPickElement: () => undefined,
        onWarn: () => undefined,
        t: (key) => key,
      });
      latest = vp;
      observedFirstRenderModes.push(vp.viewMode);
      return null;
    }

    const attachFrame = (boardId: string) => {
      const list: Array<Record<string, unknown>> = [];
      postedByBoard.set(boardId, list);
      latest.frames.current.set(boardId, {
        postMessage(msg: unknown) {
          list.push(msg as Record<string, unknown>);
        },
      });
      return list;
    };

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(Harness, { slug: "design-1", board: null }));
    });
    // First render with null board never flashes desktop.
    expect(observedFirstRenderModes[0]).toBe("phone");
    expect(latest.viewModePreference).toBe("auto");
    expect(latest.isViewModeLocked).toBe(false);

    // Mount FLOW_BOARD -> resolves immediately to "phone" in auto mode.
    await act(async () => {
      renderer.update(createElement(Harness, { slug: "design-1", board: FLOW_BOARD }));
    });
    expect(latest.viewMode).toBe("phone");
    await act(async () => {
      latest.setCanvasWidth(390);
      latest.setCanvasHeight(700);
    });
    const flowMsgs = attachFrame(FLOW_BOARD.id);
    const diagMsgs = attachFrame(DIAGRAM_BOARD.id);

    // User zooms & pans FLOW_BOARD, then switches to DIAGRAM_BOARD.
    await act(async () => {
      latest.handleMessage(FLOW_BOARD, {
        mark: PROTOCOL_MARK,
        type: "page-scale",
        scale: 1.5,
        pan: { x: -80, y: -240 },
        active: true,
        gesturing: true,
      });
    });
    expect(latest.gesturing).toBe(true);
    await act(async () => {
      latest.handleMessage(FLOW_BOARD, {
        mark: PROTOCOL_MARK,
        type: "page-scale",
        scale: 1.5,
        pan: { x: -80, y: -240 },
        gesturing: false,
      });
    });
    expect(latest.gesturing).toBe(false);
    expect(latest.boardTransforms.current.get("flow-page:phone")).toEqual({ scale: 1.5, pan: { x: -80, y: -240 } });

    // Switch to DIAGRAM_BOARD while still in "auto" -> resolves to "desktop".
    await act(async () => {
      renderer.update(createElement(Harness, { slug: "design-1", board: DIAGRAM_BOARD }));
    });
    expect(latest.viewMode).toBe("desktop");

    // Lock viewMode manually to "phone" on DIAGRAM_BOARD.
    await act(async () => {
      latest.toggleViewMode();
    });
    expect(latest.viewModePreference).toBe("phone");
    expect(latest.viewMode).toBe("phone");
    expect(latest.isViewModeLocked).toBe(true);

    // Switching to FIXED_BOARD keeps manual "phone" preference intact!
    await act(async () => {
      renderer.update(createElement(Harness, { slug: "design-1", board: FIXED_BOARD }));
    });
    expect(latest.viewMode).toBe("phone");
    expect(latest.isViewModeLocked).toBe(true);

    // Switching to IMAGE_BOARD forces "desktop" for image while retaining user preference for HTML boards!
    await act(async () => {
      renderer.update(createElement(Harness, { slug: "design-1", board: IMAGE_BOARD }));
    });
    expect(latest.viewMode).toBe("desktop");
    expect(latest.viewModePreference).toBe("phone");

    // Returning to FLOW_BOARD restores manual "phone" AND restores saved (scale: 1.5, pan: -80, -240) on frame ready!
    flowMsgs.length = 0;
    await act(async () => {
      renderer.update(createElement(Harness, { slug: "design-1", board: FLOW_BOARD }));
    });
    expect(latest.viewMode).toBe("phone");
    await act(async () => {
      latest.handleMessage(FLOW_BOARD, { mark: PROTOCOL_MARK, type: "ready", height: 2400 });
    });
    expect(flowMsgs.find((m) => m.type === "page-zoom")).toMatchObject({
      type: "page-zoom",
      scale: 1.5,
      pan: { x: -80, y: -240 },
      viewMode: "phone",
      viewport: { width: 390, height: 700 },
    });

    // Zoom commands post exact host protocol messages.
    flowMsgs.length = 0;
    await act(async () => {
      latest.zoomOut(FLOW_BOARD);
      latest.zoomIn(FLOW_BOARD);
      latest.zoomReset(FLOW_BOARD);
    });
    expect(flowMsgs.map((m) => m.type)).toEqual(["zoom-out", "zoom-in", "zoom-reset"]);

    // Resetting viewMode back to "auto" restores DIAGRAM_BOARD to "desktop".
    await act(async () => {
      renderer.update(createElement(Harness, { slug: "design-1", board: DIAGRAM_BOARD }));
    });
    expect(latest.viewMode).toBe("phone");
    await act(async () => {
      latest.resetViewModeAuto();
    });
    expect(latest.viewModePreference).toBe("auto");
    expect(latest.isViewModeLocked).toBe(false);
    expect(latest.viewMode).toBe("desktop");
    expect(diagMsgs.some((m) => m.type === "page-zoom" && m.viewMode === "desktop" && m.designWidth === 1440)).toBe(true);

    // Lock to desktop, then switch design slug -> resets preference to "auto" and clears per-board transform Map!
    await act(async () => {
      latest.setViewMode("desktop");
    });
    expect(latest.isViewModeLocked).toBe(true);
    await act(async () => {
      renderer.update(createElement(Harness, { slug: "design-2", board: FLOW_BOARD }));
    });
    expect(latest.viewModePreference).toBe("auto");
    expect(latest.isViewModeLocked).toBe(false);
    expect(latest.viewMode).toBe("phone");
    expect(latest.boardTransforms.current.has("flow-page:phone")).toBe(true); // initialized freshly for design-2
    expect(latest.boardTransforms.current.get("flow-page:phone")?.scale).toBe(1);

    await act(async () => renderer.unmount());
  });

  it("reflows a fixed-height HTML artboard to viewport width when user explicitly picks phone mode", async () => {
    const colors = {
      surface0: "#ffffff",
      surface1: "#f8fafc",
      surface2: "#e2e8f0",
      border: "#cbd5e1",
      foreground: "#0f172a",
      foregroundMuted: "#64748b",
      accent: "#2563eb",
      accentForeground: "#ffffff",
      statusDanger: "#dc2626",
    } as never;

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(PageCanvas as never, {
          artboard: FIXED_BOARD,
          html: "<main>Fixed height HTML</main>",
          viewport: { width: 390, height: 700 },
          viewMode: "phone",
          isViewModeLocked: true,
          gesturing: false,
          measuredHeight: 1600,
          zoom: 1,
          pan: { x: 0, y: 0 },
          annotate: false,
          pins: [],
          compare: null,
          onOpenComment: () => undefined,
          fit: 1,
          onScale: () => undefined,
          onRefresh: () => undefined,
          onMessage: () => undefined,
          onFrame: () => undefined,
          colors,
          size: { meta: 12, small: 13, body: 14, title: 16, lg: 18 },
          labels: { pageMissing: "missing", retry: "retry", annotateHint: "hint", commentPin: String },
        } as never),
      );
    });

    const frame = renderer.root.find((n) => (n.type as unknown) === "HtmlFrame");
    // In explicit phone mode, even a fixed-height HTML artboard gets native scroll & 390px reflow instead of forcing 1440px desktop!
    expect(frame.props.scrollEnabled).toBe(true);
    expect(frame.props.height).toBe(700);
    expect(frame.props.autoHeight).toBe(false);
    await act(async () => renderer.unmount());
  });

  it("defers viewport page-zoom sync while gesturing and sends scale/designHeight/fitScale for fixed-height 390x844 boards", async () => {
    const mobileFixed = makeBoard({ id: "phone-frame", width: 390, height: 844 });
    const artboards = [FLOW_BOARD, mobileFixed];
    let latest!: ReturnType<typeof useMobileCanvasViewport>;

    function Harness({ board }: { board: ArtboardView }) {
      const vp = useMobileCanvasViewport({
        activeSlug: "design-fixed",
        viewingVersion: null,
        manifest: {
          version: 1,
          title: "Fixed",
          kind: "prototype",
          artboards: [
            { id: "flow-page", title: "Flow", file: "flow-page.html", width: 1440, layout: "flow" },
            { id: "phone-frame", title: "Phone", file: "phone-frame.html", width: 390, height: 844 },
          ],
        },
        artboards,
        activeBoard: board,
        annotate: false,
        onNavigateIndex: () => undefined,
        onStepArtboard: () => undefined,
        onTapStage: () => undefined,
        onPickElement: () => undefined,
        onWarn: () => undefined,
        t: (key) => key,
      });
      latest = vp;
      return null;
    }

    const posted: Array<Record<string, unknown>> = [];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(Harness, { board: FLOW_BOARD }));
    });
    latest.frames.current.set(FLOW_BOARD.id, { postMessage: (m) => posted.push(m as Record<string, unknown>) });
    latest.frames.current.set(mobileFixed.id, { postMessage: (m) => posted.push(m as Record<string, unknown>) });
    await act(async () => {
      latest.setCanvasWidth(390);
      latest.setCanvasHeight(700);
    });
    posted.length = 0;

    // Start active pinch gesture (gesturing: true), then trigger a mid-pinch height change.
    await act(async () => {
      latest.handleMessage(FLOW_BOARD, {
        mark: PROTOCOL_MARK,
        type: "page-scale",
        scale: 1.6,
        pan: { x: -40, y: -120 },
        active: true,
        gesturing: true,
      });
    });
    expect(latest.gesturing).toBe(true);
    await act(async () => {
      latest.handleMessage(FLOW_BOARD, { mark: PROTOCOL_MARK, type: "size", height: 2900 });
    });
    // Mid-pinch height update MUST NOT post page-zoom!
    expect(posted.filter((m) => m.type === "page-zoom")).toHaveLength(0);

    // Once gesture finishes, deferred sync flushes cleanly with the latest scale.
    await act(async () => {
      latest.handleMessage(FLOW_BOARD, {
        mark: PROTOCOL_MARK,
        type: "page-scale",
        scale: 1.6,
        pan: { x: -40, y: -120 },
        gesturing: false,
      });
    });
    expect(posted.filter((m) => m.type === "page-zoom")).toHaveLength(1);
    expect(posted.find((m) => m.type === "page-zoom")).toMatchObject({ scale: 1.6, preservePan: true });

    // Switch to fixed-height 390x844 mobile frame: fitScale = 700/844, zoomReset passes explicit scale.
    posted.length = 0;
    await act(async () => {
      renderer.update(createElement(Harness, { board: mobileFixed }));
    });
    const expectedFit = 700 / 844;
    expect(posted.find((m) => m.type === "page-zoom")).toMatchObject({
      viewMode: "desktop",
      designWidth: 390,
      designHeight: 844,
      fitScale: expectedFit,
    });
    posted.length = 0;
    await act(async () => {
      latest.zoomReset(mobileFixed);
    });
    expect(posted).toEqual([
      expect.objectContaining({ type: "zoom-reset", scale: expectedFit }),
    ]);
    await act(async () => renderer.unmount());
  });
});
