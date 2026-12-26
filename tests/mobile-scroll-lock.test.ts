import { describe, expect, it, vi } from "vitest";
import vm from "node:vm";
import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { PROTOCOL_MARK } from "../shared/canvas/runtime-constants";
import { PREVIEW_SOURCE } from "../client/canvas/generated/preview-source";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  ActivityIndicator: "ActivityIndicator",
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  Platform: { OS: "ios" },
  StyleSheet: { hairlineWidth: 1 },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
}));

const { MobileBottomBar } = await import("../client/canvas/mobile-bottom-bar");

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
  offsetWidth = 0;
  offsetHeight = 0;
  scrollWidth = 0;
  scrollHeight = 0;
  clientWidth = 0;
  clientHeight = 0;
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

  get scrollLeft(): number {
    return this._scrollLeft;
  }

  set scrollLeft(v: number) {
    const max = Math.max(0, this.scrollWidth - this.clientWidth);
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
    return { left: 0, top: 0, width: this.offsetWidth, height: this.offsetHeight, right: this.offsetWidth, bottom: this.offsetHeight };
  }
}

function createRuntimeHarness(opts: {
  bodyWidth?: number;
  bodyScrollWidth?: number;
  bodyHeight?: number;
  viewportWidth?: number;
  viewportHeight?: number;
} = {}) {
  const vw = opts.viewportWidth ?? 390;
  const vh = opts.viewportHeight ?? 700;
  const body = new FakeNode("body");
  body.offsetWidth = opts.bodyWidth ?? 390;
  body.scrollWidth = opts.bodyScrollWidth ?? body.offsetWidth;
  body.offsetHeight = opts.bodyHeight ?? 3200;
  body.scrollHeight = body.offsetHeight;
  body.clientWidth = body.offsetWidth;
  body.clientHeight = body.offsetHeight;

  const htmlEl = new FakeNode("html");
  body.parentElement = htmlEl;
  htmlEl.children.push(body);

  const diagramBox = new FakeNode("div", body);
  diagramBox.clientWidth = 358;
  diagramBox.scrollWidth = 680;
  diagramBox.offsetWidth = 358;
  diagramBox.offsetHeight = 240;
  diagramBox.computedOverflowX = "auto";
  const svgChild = new FakeNode("svg", diagramBox);
  svgChild.offsetWidth = 680;
  svgChild.offsetHeight = 220;

  const paragraph = new FakeNode("p", body);
  paragraph.offsetWidth = 358;
  paragraph.offsetHeight = 80;

  const docListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
  const winListeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
  const posted: Array<Record<string, unknown>> = [];
  let now = 1000;
  let nextFrameId = 1;
  const rafQueue = new Map<number, (t: number) => void>();
  let nextTimerId = 1;
  const timers = new Map<number, () => void>();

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
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    querySelector: () => null,
    elementFromPoint: () => paragraph,
  };

  const winObj: Record<string, unknown> = {
    innerWidth: vw,
    innerHeight: vh,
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
    addEventListener(type: string, fn: (ev: Record<string, unknown>) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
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
    for (const fn of winListeners.get("message") ?? []) {
      fn({ source: parentObj, data: { mark: PROTOCOL_MARK, ...msg } });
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
    for (const fn of docListeners.get(type) ?? []) fn(ev);
    return ev;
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
  sendHost({ type: "page-zoom", scale: 1, viewport: { width: vw, height: vh }, center: true });

  return {
    body,
    htmlEl,
    diagramBox,
    svgChild,
    paragraph,
    posted,
    sendHost,
    dispatchTouch,
    parseTransform,
    stepFrames,
    advance,
    rafCount: () => rafQueue.size,
  };
}

describe("mobile canvas vertical scroll lock, inertia, inner scrollers, and iOS bottom bar", () => {
  it("locks panX to 0 during diagonal-ish vertical drags on phone flow pages even with clipped scrollWidth overflow", () => {
    const h = createRuntimeHarness({ bodyWidth: 390, bodyScrollWidth: 520, bodyHeight: 3200, viewportWidth: 390, viewportHeight: 700 });
    expect(h.parseTransform()).toEqual({ x: 0, y: 0, scale: 1 });

    // Simulate natural messy thumb scroll down: 45px sideways drift while scrolling 180px vertically.
    h.dispatchTouch("touchstart", [{ clientX: 200, clientY: 500 }], [{ clientX: 200, clientY: 500 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 214, clientY: 460 }], [{ clientX: 214, clientY: 460 }]);
    expect(h.parseTransform().x).toBe(0);
    expect(h.parseTransform().y).toBe(-40);

    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 245, clientY: 320 }], [{ clientX: 245, clientY: 320 }]);
    expect(h.parseTransform().x).toBe(0);
    expect(h.parseTransform().y).toBe(-180);

    // Pause before lifting so no momentum launches; panX stays strictly 0.
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 245, clientY: 320 }]);
    expect(h.parseTransform()).toEqual({ x: 0, y: -180, scale: 1 });
  });

  it("glides vertically with smooth inertia on fast thumb flicks while keeping panX locked at 0, and arrests cleanly on tap", () => {
    const h = createRuntimeHarness({ bodyWidth: 390, bodyHeight: 4000, viewportWidth: 390, viewportHeight: 700 });

    h.dispatchTouch("touchstart", [{ clientX: 195, clientY: 520 }], [{ clientX: 195, clientY: 520 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 205, clientY: 440 }], [{ clientX: 205, clientY: 440 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 218, clientY: 340 }], [{ clientX: 218, clientY: 340 }]);
    h.advance(16);
    h.dispatchTouch("touchend", [], [{ clientX: 218, clientY: 340 }]);

    const afterLiftY = h.parseTransform().y;
    expect(afterLiftY).toBe(-180);
    expect(h.parseTransform().x).toBe(0);
    expect(h.rafCount()).toBe(1);

    h.stepFrames(10, 16);
    expect(h.parseTransform().x).toBe(0);
    expect(h.parseTransform().y).toBeLessThan(afterLiftY - 120);

    // Tap while gliding catches the scroll without firing a tap (immersive toggle).
    const beforeCatchTaps = h.posted.filter((m) => m.type === "tap").length;
    const stopEv = h.dispatchTouch("touchstart", [{ clientX: 195, clientY: 300 }], [{ clientX: 195, clientY: 300 }]);
    void stopEv;
    expect(h.rafCount()).toBe(0);
    const endEv = h.dispatchTouch("touchend", [], [{ clientX: 195, clientY: 300 }]);
    expect(endEv.preventDefault).toHaveBeenCalled();
    expect(h.posted.filter((m) => m.type === "tap").length).toBe(beforeCatchTaps);
  });

  it("lets inner overflow-x containers scroll horizontally while keeping vertical scrolls over them straight", () => {
    const h = createRuntimeHarness({ bodyWidth: 390, bodyHeight: 3200, viewportWidth: 390, viewportHeight: 700 });

    // 1. Vertical swipe starting directly on the wide SVG inside .diagram-box scrolls page straight down.
    h.dispatchTouch("touchstart", [{ clientX: 180, clientY: 500 }], [{ clientX: 180, clientY: 500 }], h.svgChild);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 194, clientY: 410 }], [{ clientX: 194, clientY: 410 }], h.svgChild);
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 194, clientY: 410 }], h.svgChild);
    expect(h.parseTransform()).toEqual({ x: 0, y: -90, scale: 1 });
    expect(h.diagramBox.scrollLeft).toBe(0);

    // 2. Deliberate horizontal swipe left inside .diagram-box pans the diagram without shifting panX or firing page swipe.
    h.dispatchTouch("touchstart", [{ clientX: 300, clientY: 300 }], [{ clientX: 300, clientY: 300 }], h.svgChild);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 200, clientY: 304 }], [{ clientX: 200, clientY: 304 }], h.svgChild);
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 200, clientY: 304 }], h.svgChild);
    expect(h.diagramBox.scrollLeft).toBe(100);
    expect(h.parseTransform().x).toBe(0);
    expect(h.posted.filter((m) => m.type === "swipe")).toHaveLength(0);

    // 3. Reset inner scroller to left edge: swiping right now falls through to artboard edge-swipe without shifting panX.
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
    const h = createRuntimeHarness({ bodyWidth: 390, bodyHeight: 2400, viewportWidth: 390, viewportHeight: 700 });
    h.sendHost({ type: "page-zoom", scale: 2, viewport: { width: 390, height: 700 }, center: false });
    // Pan diagonally (|dx|=120, |dy|=140, ratio 1.17 < 1.5 -> free 2D pan) to mid-page horizontally (-120px) and vertically (-140px).
    h.dispatchTouch("touchstart", [{ clientX: 260, clientY: 400 }], [{ clientX: 260, clientY: 400 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 140, clientY: 260 }], [{ clientX: 140, clientY: 260 }]);
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 140, clientY: 260 }]);
    expect(h.parseTransform()).toEqual({ x: -120, y: -140, scale: 2 });

    // Vertical swipe (|dy| >= 1.5 * |dx|) keeps panX frozen at -120.
    h.dispatchTouch("touchstart", [{ clientX: 200, clientY: 400 }], [{ clientX: 200, clientY: 400 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 215, clientY: 280 }], [{ clientX: 215, clientY: 280 }]);
    h.advance(140);
    h.dispatchTouch("touchend", [], [{ clientX: 215, clientY: 280 }]);
    expect(h.parseTransform()).toEqual({ x: -120, y: -260, scale: 2 });

    // Horizontal swipe past the left edge clamps cleanly to 0 (no +48px blank void).
    h.dispatchTouch("touchstart", [{ clientX: 100, clientY: 400 }], [{ clientX: 100, clientY: 400 }]);
    h.advance(16);
    h.dispatchTouch("touchmove", [{ clientX: 340, clientY: 408 }], [{ clientX: 340, clientY: 408 }]);
    expect(h.parseTransform().x).toBe(0);
    expect(h.parseTransform().y).toBe(-260);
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
