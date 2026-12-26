import { describe, expect, it, vi } from "vitest";
import vm from "node:vm";
import { act, createElement, forwardRef, useImperativeHandle } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { PROTOCOL_MARK } from "../shared/canvas/runtime-constants";
import { PREVIEW_SOURCE } from "../client/canvas/generated/preview-source";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Image: "Image",
  ActivityIndicator: "ActivityIndicator",
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  Platform: { OS: "ios" },
  StyleSheet: { hairlineWidth: 1 },
  PanResponder: { create: () => ({ panHandlers: {} }) },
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

const { MobileBottomBar } = await import("../client/canvas/mobile-bottom-bar");
const { PageCanvas } = await import("../client/canvas/mobile-page-canvas");

interface FakeTouch {
  clientX: number;
  clientY: number;
}

class FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  parentElement: FakeNode | null = null;
  children: FakeNode[] = [];
  isConnected = true;
  private _offsetWidth = 0;
  private _offsetHeight = 0;
  private _scrollWidth = 0;
  private _scrollHeight = 0;
  layoutReads = 0;
  clientWidth = 0;
  clientHeight = 0;
  scrollTop = 0;
  private _scrollLeft = 0;
  style: Record<string, string> & { setProperty(name: string, val: string): void } = Object.assign(
    {} as Record<string, string>,
    {
      setProperty(this: Record<string, string>, name: string, val: string) {
        this[name] = val;
      },
    },
  );
  computedOverflowX = "visible";

  constructor(tagName: string, parent: FakeNode | null = null) {
    this.tagName = tagName.toUpperCase();
    this.parentElement = parent;
    if (parent) parent.children.push(this);
  }

  setLayout(w: number, h: number, sw = w, sh = h) {
    this._offsetWidth = w;
    this._offsetHeight = h;
    this._scrollWidth = sw;
    this._scrollHeight = sh;
  }

  get offsetWidth(): number {
    this.layoutReads += 1;
    return this._offsetWidth;
  }
  set offsetWidth(v: number) {
    this._offsetWidth = v;
  }

  get offsetHeight(): number {
    this.layoutReads += 1;
    return this._offsetHeight;
  }
  set offsetHeight(v: number) {
    this._offsetHeight = v;
  }

  get scrollWidth(): number {
    this.layoutReads += 1;
    return this._scrollWidth;
  }
  set scrollWidth(v: number) {
    this._scrollWidth = v;
  }

  get scrollHeight(): number {
    this.layoutReads += 1;
    return this._scrollHeight;
  }
  set scrollHeight(v: number) {
    this._scrollHeight = v;
  }

  get scrollLeft(): number {
    return this._scrollLeft;
  }

  set scrollLeft(v: number) {
    const max = Math.max(0, this._scrollWidth - this.clientWidth);
    this._scrollLeft = Math.max(0, Math.min(max, v));
  }

  hasAttribute(): boolean {
    return false;
  }
  getAttribute(): string | null {
    return null;
  }
  closest(): FakeNode | null {
    return null;
  }
  querySelectorAll(): FakeNode[] {
    return [];
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: this._offsetWidth, height: this._offsetHeight, right: this._offsetWidth, bottom: this._offsetHeight };
  }
}

interface ListenerRecord {
  fn: (ev: Record<string, unknown>) => void;
  capture: boolean;
  passive: boolean;
}

function createRuntimeHarness(opts: {
  bodyWidth?: number;
  bodyScrollWidth?: number;
  bodyHeight?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  nativeScroll?: boolean;
} = {}) {
  const vw = opts.viewportWidth ?? 390;
  const vh = opts.viewportHeight ?? 700;
  const body = new FakeNode("body");
  body.setLayout(opts.bodyWidth ?? 390, opts.bodyHeight ?? 3200, opts.bodyScrollWidth ?? (opts.bodyWidth ?? 390), opts.bodyHeight ?? 3200);
  body.clientWidth = opts.bodyWidth ?? 390;
  body.clientHeight = opts.bodyHeight ?? 3200;

  const htmlEl = new FakeNode("html");
  body.parentElement = htmlEl;
  htmlEl.children.push(body);

  const diagramBox = new FakeNode("div", body);
  diagramBox.clientWidth = 358;
  diagramBox.setLayout(358, 240, 680, 240);
  diagramBox.computedOverflowX = "auto";
  const svgChild = new FakeNode("svg", diagramBox);
  svgChild.setLayout(680, 220);

  const paragraph = new FakeNode("p", body);
  paragraph.setLayout(358, 80);

  const docListeners = new Map<string, ListenerRecord[]>();
  const winListeners = new Map<string, ListenerRecord[]>();
  const posted: Array<Record<string, unknown>> = [];
  let now = 1000;
  let scrollY = 0;
  let nextFrameId = 1;
  const rafQueue = new Map<number, (t: number) => void>();
  let nextTimerId = 1;
  const timers = new Map<number, () => void>();

  const parseOpts = (o: unknown) => {
    if (typeof o === "boolean") return { capture: o, passive: false };
    if (o && typeof o === "object") {
      const rec = o as { capture?: boolean; passive?: boolean };
      return { capture: Boolean(rec.capture), passive: Boolean(rec.passive) };
    }
    return { capture: false, passive: false };
  };

  const parentObj = {
    postMessage(msg: Record<string, unknown>) {
      posted.push(msg);
    },
  };

  const docObj = {
    readyState: "complete",
    hidden: false,
    documentElement: htmlEl,
    body,
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void, options?: unknown) {
      const { capture, passive } = parseOpts(options);
      const list = docListeners.get(type) ?? [];
      list.push({ fn, capture, passive });
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: Record<string, unknown>) => void, options?: unknown) {
      const { capture } = parseOpts(options);
      const list = docListeners.get(type);
      if (!list) return;
      docListeners.set(
        type,
        list.filter((entry) => !(entry.fn === fn && entry.capture === capture)),
      );
    },
    querySelector: () => null,
    elementFromPoint: () => paragraph,
  };

  const winObj: Record<string, unknown> = {
    innerWidth: vw,
    innerHeight: vh,
    get scrollX() {
      return 0;
    },
    get scrollY() {
      return scrollY;
    },
    scrollTo(_x: number, y: number) {
      scrollY = Math.max(0, y);
      htmlEl.scrollTop = scrollY;
    },
    parent: parentObj,
    document: docObj,
    Element: FakeNode,
    HTMLElement: FakeNode,
    Node: FakeNode,
    performance: { now: () => now },
    Date: { now: () => now },
    requestAnimationFrame(cb: (t: number) => void) {
      const id = nextFrameId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafQueue.delete(id);
    },
    setTimeout(fn: () => void) {
      const id = nextTimerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
    getComputedStyle(node: FakeNode) {
      return { overflowX: node.computedOverflowX, cursor: "auto" };
    },
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void, options?: unknown) {
      const { capture, passive } = parseOpts(options);
      const list = winListeners.get(type) ?? [];
      list.push({ fn, capture, passive });
      winListeners.set(type, list);
    },
    location: { hash: "" },
    CSS: { escape: (s: string) => s },
  };
  winObj.window = winObj;

  const ctx = vm.createContext({
    ...winObj,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    Promise,
    queueMicrotask,
  });
  vm.runInContext(PREVIEW_SOURCE, ctx);

  const sendHost = (msg: Record<string, unknown>) => {
    for (const rec of [...(winListeners.get("message") ?? [])]) {
      rec.fn({ source: parentObj, data: { mark: PROTOCOL_MARK, ...msg } });
    }
  };

  const dispatchTouch = (
    type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
    touches: FakeTouch[],
    changed: FakeTouch[],
    target: FakeNode = paragraph,
  ) => {
    const ev = {
      type,
      touches,
      changedTouches: changed,
      target,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    for (const rec of [...(docListeners.get(type) ?? [])]) rec.fn(ev);
    return ev;
  };

  const simulateNativeScroll = (nextY: number) => {
    scrollY = Math.max(0, nextY);
    htmlEl.scrollTop = scrollY;
    for (const rec of [...(winListeners.get("scroll") ?? [])]) rec.fn({ type: "scroll" });
  };

  const flushTimers = () => {
    const entries = [...timers.entries()];
    timers.clear();
    for (const [, fn] of entries) fn();
  };

  const parseTransform = () => {
    const raw = body.style.transform || "";
    const m = raw.match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px,\s*0\)\s*scale\(([-\d.]+)\)/);
    if (!m) throw new Error(`Unexpected transform: ${raw}`);
    return { x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]) };
  };

  const stepFrames = (count: number, dt = 16) => {
    for (let i = 0; i < count; i += 1) {
      now += dt;
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(now);
    }
  };

  const advance = (ms: number) => {
    now += ms;
  };

  // Complete initial handshake + viewport setup.
  sendHost({ type: "welcome", rev: 2, caps: ["page-zoom"] });
  sendHost({
    type: "page-zoom",
    scale: 1,
    viewport: { width: vw, height: vh },
    nativeScroll: opts.nativeScroll === true,
    center: true,
  });

  return {
    body,
    htmlEl,
    diagramBox,
    svgChild,
    paragraph,
    posted,
    docListeners,
    sendHost,
    dispatchTouch,
    simulateNativeScroll,
    flushTimers,
    parseTransform,
    stepFrames,
    advance,
    getScrollY: () => scrollY,
    rafCount: () => rafQueue.size,
  };
}

describe("mobile canvas native 120Hz scroll, zero-thrash zoom, axis lock, and iOS bottom bar", () => {
  it("uses native UIScrollView scrolling at 100% phone flow (zero touchmove listeners, passive touch, debounced pan sync, and clean 2x zoom handoff)", () => {
    const h = createRuntimeHarness({ bodyWidth: 390, bodyHeight: 3600, viewportWidth: 390, viewportHeight: 700, nativeScroll: true });

    // Zero JS touchmove listeners and 100% passive touchstart/touchend so iOS runs on hardware 120Hz scroll thread.
    expect(h.docListeners.get("touchmove") ?? []).toHaveLength(0);
    expect((h.docListeners.get("touchstart") ?? []).every((r) => r.passive)).toBe(true);
    expect((h.docListeners.get("touchend") ?? []).every((r) => r.passive)).toBe(true);
    expect(h.htmlEl.style.overflowX).toBe("hidden");
    expect(h.htmlEl.style.overflowY).toBe("auto");
    expect(h.htmlEl.style.overscrollBehaviorX).toBe("none");
    expect(h.htmlEl.style.touchAction).toBe("manipulation");
    expect(h.body.style.transform).toBe("");

    // Scrolling natively emits zero synchronous layout reads and only posts page-scale once settled.
    const readsBefore = h.body.layoutReads;
    const postedBefore = h.posted.length;
    h.simulateNativeScroll(180);
    h.simulateNativeScroll(420);
    expect(h.body.layoutReads).toBe(readsBefore);
    expect(h.posted.length).toBe(postedBefore);

    h.flushTimers();
    expect(h.posted.at(-1)).toMatchObject({ type: "page-scale", scale: 1, pan: { x: 0, y: -420 } });

    // Horizontal edge swipe turns artboard page cleanly in native mode.
    h.dispatchTouch("touchstart", [{ clientX: 300, clientY: 320 }], [{ clientX: 300, clientY: 320 }]);
    h.dispatchTouch("touchend", [], [{ clientX: 180, clientY: 324 }]);
    expect(h.posted.filter((m) => m.type === "swipe")).toEqual([expect.objectContaining({ type: "swipe", delta: 1 })]);

    // Double-tap zooms smoothly into 2x transform mode preserving reading offset, then double-tap returns to native 120Hz scroll.
    h.dispatchTouch("touchstart", [{ clientX: 200, clientY: 300 }], [{ clientX: 200, clientY: 300 }]);
    h.dispatchTouch("touchend", [], [{ clientX: 200, clientY: 300 }]);
    h.advance(120);
    h.dispatchTouch("touchstart", [{ clientX: 200, clientY: 300 }], [{ clientX: 200, clientY: 300 }]);
    h.dispatchTouch("touchend", [], [{ clientX: 200, clientY: 300 }]);

    expect(h.docListeners.get("touchmove")?.length).toBe(1);
    expect(h.getScrollY()).toBe(0);
    expect(h.parseTransform()).toEqual({ x: -200, y: -1140, scale: 2 });

    // Double-tap again zooms back to 100% native scroll near the same vertical reading offset.
    h.advance(400);
    h.dispatchTouch("touchstart", [{ clientX: 200, clientY: 300 }], [{ clientX: 200, clientY: 300 }]);
    h.dispatchTouch("touchend", [], [{ clientX: 200, clientY: 300 }]);
    h.advance(120);
    h.dispatchTouch("touchstart", [{ clientX: 200, clientY: 300 }], [{ clientX: 200, clientY: 300 }]);
    h.dispatchTouch("touchend", [], [{ clientX: 200, clientY: 300 }]);

    expect(h.docListeners.get("touchmove") ?? []).toHaveLength(0);
    expect(h.body.style.transform).toBe("");
    expect(h.getScrollY()).toBe(570);
  });

  it("locks panX to 0 and performs ZERO DOM layout reads during touchmove and momentum in transform mode", () => {
    const h = createRuntimeHarness({ bodyWidth: 390, bodyScrollWidth: 520, bodyHeight: 3200, viewportWidth: 390, viewportHeight: 700, nativeScroll: false });
    expect(h.parseTransform()).toEqual({ x: 0, y: 0, scale: 1 });

    h.dispatchTouch("touchstart", [{ clientX: 200, clientY: 500 }], [{ clientX: 200, clientY: 500 }]);
    const readsAfterStart = h.body.layoutReads;

    // 10 consecutive high-frequency touchmoves with sideways thumb drift must trigger ZERO layout reads and ZERO panX wobble.
    for (let i = 1; i <= 10; i += 1) {
      h.advance(8);
      h.dispatchTouch("touchmove", [{ clientX: 200 + i * 4, clientY: 500 - i * 18 }], [{ clientX: 200 + i * 4, clientY: 500 - i * 18 }]);
      expect(h.parseTransform().x).toBe(0);
    }
    expect(h.body.layoutReads).toBe(readsAfterStart);
    expect(h.parseTransform().y).toBe(-180);

    // Release with fast velocity -> smooth vertical momentum with ZERO layout reads per frame and panX === 0.
    h.advance(8);
    h.dispatchTouch("touchend", [], [{ clientX: 240, clientY: 320 }]);
    expect(h.rafCount()).toBe(1);
    const readsBeforeMomentum = h.body.layoutReads;
    h.stepFrames(12, 16);
    expect(h.body.layoutReads).toBe(readsBeforeMomentum);
    expect(h.parseTransform().x).toBe(0);
    expect(h.parseTransform().y).toBeLessThan(-320);

    // Tap while gliding catches scroll without emitting immersive tap.
    const tapsBefore = h.posted.filter((m) => m.type === "tap").length;
    h.dispatchTouch("touchstart", [{ clientX: 195, clientY: 300 }], [{ clientX: 195, clientY: 300 }]);
    expect(h.rafCount()).toBe(0);
    const endEv = h.dispatchTouch("touchend", [], [{ clientX: 195, clientY: 300 }]);
    expect(endEv.preventDefault).toHaveBeenCalled();
    expect(h.posted.filter((m) => m.type === "tap")).toHaveLength(tapsBefore);
  });

  it("lets inner overflow-x containers scroll horizontally in transform mode while keeping vertical scrolls straight", () => {
    const h = createRuntimeHarness({ bodyWidth: 390, bodyHeight: 3200, viewportWidth: 390, viewportHeight: 700, nativeScroll: false });

    h.dispatchTouch("touchstart", [{ clientX: 180, clientY: 500 }], [{ clientX: 180, clientY: 500 }], h.svgChild);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 194, clientY: 410 }], [{ clientX: 194, clientY: 410 }], h.svgChild);
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 194, clientY: 410 }], h.svgChild);
    expect(h.parseTransform()).toEqual({ x: 0, y: -90, scale: 1 });
    expect(h.diagramBox.scrollLeft).toBe(0);

    h.dispatchTouch("touchstart", [{ clientX: 300, clientY: 300 }], [{ clientX: 300, clientY: 300 }], h.svgChild);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 200, clientY: 304 }], [{ clientX: 200, clientY: 304 }], h.svgChild);
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 200, clientY: 304 }], h.svgChild);
    expect(h.diagramBox.scrollLeft).toBe(100);
    expect(h.parseTransform().x).toBe(0);
    expect(h.posted.filter((m) => m.type === "swipe")).toHaveLength(0);

    h.diagramBox.scrollLeft = 0;
    h.dispatchTouch("touchstart", [{ clientX: 100, clientY: 300 }], [{ clientX: 100, clientY: 300 }], h.svgChild);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 200, clientY: 302 }], [{ clientX: 200, clientY: 302 }], h.svgChild);
    h.advance(16);
    h.dispatchTouch("touchend", [], [{ clientX: 200, clientY: 302 }], h.svgChild);
    expect(h.parseTransform().x).toBe(0);
    expect(h.posted.filter((m) => m.type === "swipe")).toEqual([
      expect.objectContaining({ type: "swipe", delta: -1 }),
    ]);
  });

  it("applies directional axis lock when zoomed wider than viewport and never drifts past left/right edges", () => {
    const h = createRuntimeHarness({ bodyWidth: 390, bodyHeight: 2400, viewportWidth: 390, viewportHeight: 700, nativeScroll: false });
    h.sendHost({ type: "page-zoom", scale: 2, viewport: { width: 390, height: 700 }, center: false });

    h.dispatchTouch("touchstart", [{ clientX: 260, clientY: 400 }], [{ clientX: 260, clientY: 400 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 140, clientY: 260 }], [{ clientX: 140, clientY: 260 }]);
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 140, clientY: 260 }]);
    expect(h.parseTransform()).toEqual({ x: -120, y: -140, scale: 2 });

    h.dispatchTouch("touchstart", [{ clientX: 200, clientY: 400 }], [{ clientX: 200, clientY: 400 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 215, clientY: 280 }], [{ clientX: 215, clientY: 280 }]);
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 215, clientY: 280 }]);
    expect(h.parseTransform()).toEqual({ x: -120, y: -260, scale: 2 });

    h.dispatchTouch("touchstart", [{ clientX: 100, clientY: 400 }], [{ clientX: 100, clientY: 400 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 340, clientY: 408 }], [{ clientX: 340, clientY: 408 }]);
    expect(h.parseTransform().x).toBe(0);
    expect(h.parseTransform().y).toBe(-260);
  });

  it("mounts HtmlFrame at viewport height with native scrollEnabled in 100% phone flow mode and disables it when zoomed", async () => {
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
    const baseProps = {
      artboard: { id: "flow", title: "流程", file: "flow.html", width: 1440, height: null, kind: "html", html: "<main>ok</main>", image: null, error: null, version: "v1", source: "s1" },
      html: "<main>ok</main>",
      viewport: { width: 390, height: 700 },
      viewMode: "phone" as const,
      measuredHeight: 3800,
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
    };

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(PageCanvas as never, { ...baseProps, zoom: 1 } as never));
    });
    const frameAt100 = renderer.root.find((n) => (n.type as unknown) === "HtmlFrame");
    expect(frameAt100.props.height).toBe(700);
    expect(frameAt100.props.autoHeight).toBe(false);
    expect(frameAt100.props.scrollEnabled).toBe(true);

    await act(async () => {
      renderer.update(createElement(PageCanvas as never, { ...baseProps, zoom: 2 } as never));
    });
    const frameAt200 = renderer.root.find((n) => (n.type as unknown) === "HtmlFrame");
    expect(frameAt200.props.height).toBe(700);
    expect(frameAt200.props.scrollEnabled).toBe(false);
    await act(async () => renderer.unmount());
  });

  it("keeps the MobileBottomBar artboard pager compact on iOS Yoga (no flex: 1 inside auto-width pager)", async () => {
    const theme = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f8fafc",
        surface2: "#e2e8f0",
        border: "#cbd5e1",
        foreground: "#0f172a",
        foregroundMuted: "#64748b",
        accent: "#2563eb",
        accentForeground: "#ffffff",
        statusSuccess: "#16a34a",
        statusWarning: "#d97706",
        statusDanger: "#dc2626",
      },
    } as never;
    const board = {
      id: "b1",
      title: "Page 1",
      file: "p1.html",
      width: 1440,
      height: null,
      kind: "html" as const,
      html: "<main/>",
      image: null,
      error: null,
      version: "v1",
      source: "s1",
    };
    const workflow = {
      version: 1 as const,
      state: "in_review" as const,
      activeBaseline: null,
      workingVersion: "v1.0",
      pendingChanges: [],
      baselines: [],
      decisions: [],
      updatedAt: "2026-12-26T00:00:00.000Z",
    };
    const view = {
      slug: "demo",
      directory: "/tmp/demo",
      version: "v1",
      error: null,
      commentsError: null,
      tweakValues: {},
      manifest: { version: 1, title: "Demo", kind: "one-pager", artboards: [{ id: "b1", title: "Page 1", file: "p1.html", width: 1440 }] },
      stages: [],
      workflow,
      reports: [],
      devAgents: [],
      artboards: [board],
      comments: [],
    };
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(MobileBottomBar, {
          theme,
          t: (k: string) => k,
          current: view as never,
          workflow,
          mode: { kind: "artboard", id: "b1" },
          activeBoard: board as never,
          orderedArtboards: [board as never],
          activeOrder: 0,
          directoryTitle: "2/7",
          showCatalogWord: false,
          pagePosition: "2/7",
          openTotal: 0,
          annotate: false,
          isReadOnly: false,
          agentId: "a1",
          sendDisabledReason: null,
          starter: false,
          devAgents: [],
          needsSync: false,
          publishing: false,
          actionBusy: null,
          sendingComments: false,
          onOpenOverview: () => undefined,
          onOpenDrawer: () => undefined,
          onToggleAnnotate: () => undefined,
          onOpenComments: () => undefined,
          onSendPendingComments: () => undefined,
          onDeliver: () => undefined,
          onAskAgentDraft: () => undefined,
          onConfirm: () => undefined,
          onStartImplementation: () => undefined,
          onOpenDevPage: () => undefined,
          onOpenArtboard: () => undefined,
        }),
      );
    });
    const catalogBtn = renderer.root.find((n) => (n.type as unknown) === "Pressable" && n.props.accessibilityLabel === "catalog");
    const style = typeof catalogBtn.props.style === "function" ? catalogBtn.props.style({ pressed: false }) : catalogBtn.props.style;
    expect(style.flex).toBeUndefined();
    expect(style.minWidth).toBeGreaterThanOrEqual(40);
    await act(async () => renderer.unmount());
  });
});
