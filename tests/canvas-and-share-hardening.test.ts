import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, forwardRef, useImperativeHandle } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import { computeStoryOrder, renderEdgesSvg, routeConnection } from "../client/canvas/spatial-flow";
import { computeFloatingPopoverPosition } from "../client/canvas/canvas-popover";
import { createCanvasHistory } from "../client/canvas/canvas-history";
import {
  invalidateDesignSession,
  updateDesignCommentsCache,
  useDesignSession,
} from "../client/canvas/use-design-session";
import { invalidateProjectNotesQueries, queryKeys } from "../client/queries/keys";
import { resetKeyScopes } from "../client/platform/key-scope";
import { renderDemoRedirectHtml, renderDesignShareHtml } from "../shared/design-share-html";
import { renderShareHubHtml } from "../shared/share-hub-html";
import type { ArtboardConnection } from "../shared/canvas/design";
import type { DesignView } from "../shared/canvas/rpc";
import type { ExportSnapshot, ReportDesign } from "../shared/report";
import canvasEn from "../client/canvas/locales/en.json";
import canvasZh from "../client/canvas/locales/zh-CN.json";

const testState = vi.hoisted(() => ({
  toasts: [] as Array<{ message: string; variant?: string }>,
  sentMessages: [] as Array<{ agentId: string; text: string; options?: unknown }>,
  rpcCalls: [] as Array<{ name: string; input: unknown }>,
  appState: "active" as "active" | "background" | "inactive",
  appStateListeners: new Set<(state: "active" | "background" | "inactive") => void>(),
}));

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  ScrollView: "ScrollView",
  Image: "Image",
  ActivityIndicator: "ActivityIndicator",
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { OS: "web" },
  StyleSheet: { hairlineWidth: 1 },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  useWindowDimensions: () => ({ width: 1440, height: 900 }),
  AppState: {
    get currentState() {
      return testState.appState;
    },
    addEventListener(_type: string, listener: (state: "active" | "background" | "inactive") => void) {
      testState.appStateListeners.add(listener);
      return {
        remove() {
          testState.appStateListeners.delete(listener);
        },
      };
    },
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const HtmlFrame = forwardRef((props: Record<string, unknown>, ref) => {
    useImperativeHandle(ref, () => ({ postMessage() {} }));
    return createElement("HtmlFrame", props);
  });
  return {
    Icon: "Icon",
    ScrollView: "ScrollView",
    HtmlFrame,
    copyText: async () => undefined,
    useToast: () => ({
      show: (message: string, options?: { variant?: string }) => {
        testState.toasts.push({ message, ...(options?.variant ? { variant: options.variant } : {}) });
      },
      error: (message: string) => {
        testState.toasts.push({ message, variant: "error" });
      },
    }),
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: async () => undefined,
  usePaseo: () => ({
    agents: {
      list: async () => ({ entries: [] }),
      ref: (agentId: string) => ({
        send: async (text: string, options?: unknown) => {
          testState.sentMessages.push({ agentId, text, options });
        },
      }),
    },
  }),
  useAgent: () => ({ status: "idle" }),
  useRpc: () => async () => {
    throw new Error("unexpected host rpc");
  },
}));

const { DesktopDemo } = await import("../client/canvas/desktop-demo");
const { DesktopWorkspace } = await import("../client/canvas/desktop-workspace");
const { DesktopTweaksTab } = await import("../client/canvas/desktop-drawer-history");
const { DesktopCompare } = await import("../client/canvas/desktop-compare");
const { PresentCommentPopover } = await import("../client/canvas/present-popover");
const { MobileCanvasPanel } = await import("../client/canvas/mobile");
const { MobileMoreMenu } = await import("../client/canvas/mobile-drawer");
const { MobileCommentDialog, MobilePendingCommentsSheet } = await import("../client/canvas/mobile-dialogs");
const { MobileBottomBar } = await import("../client/canvas/mobile-bottom-bar");
const { MobileOverview } = await import("../client/canvas/mobile-overview");
const { buildMobileMoreActions } = await import("../client/canvas/mobile-chrome");
const { PageCanvas } = await import("../client/canvas/mobile-page-canvas");
const { MarkdownTable } = await import("../client/canvas/markdown");
const sharedViews = await import("../client/canvas/shared-views");
const { formatShareDate, LABELS_EN, LABELS_ZH, statusOf } = await import("../shared/design-share/payload");
const { createShareRouter } = await import("../client/canvas/share-runtime/router");
const { sendAgentQueued } = await import("../client/design-canvas-view-impl");

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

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

const t = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${JSON.stringify(values)}` : key;

const isType = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;

function makeFakeSvgNode(tag: string) {
  const attrs = new Map<string, string>();
  const children: FakeSvgNode[] = [];
  const listeners = new Map<string, Array<(ev: { stopPropagation(): void }) => void>>();
  const classes = new Set<string>();
  const styleProps = new Map<string, string>();
  const node: FakeSvgNode = {
    tag,
    attrs,
    children,
    textContent: "",
    style: {
      display: "",
      cursor: "",
      left: "",
      top: "",
      width: "",
      height: "",
      setProperty(name: string, value: string) {
        styleProps.set(name, value);
      },
      getPropertyValue(name: string) {
        return styleProps.get(name) ?? "";
      },
    },
    classList: {
      add(name: string) {
        classes.add(name);
      },
      contains(name: string) {
        return classes.has(name);
      },
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    append(...items: FakeSvgNode[]) {
      children.push(...items);
    },
    replaceChildren(...items: FakeSvgNode[]) {
      children.length = 0;
      children.push(...items);
    },
    addEventListener(type: string, fn: (ev: { stopPropagation(): void }) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    dispatchClick(ev: { stopPropagation(): void }) {
      for (const fn of listeners.get("click") ?? []) fn(ev);
    },
  };
  return node;
}

interface FakeSvgNode {
  tag: string;
  attrs: Map<string, string>;
  children: FakeSvgNode[];
  textContent: string;
  style: {
    display: string;
    cursor: string;
    left: string;
    top: string;
    width: string;
    height: string;
    setProperty(name: string, value: string): void;
    getPropertyValue(name: string): string;
  };
  classList: {
    add(name: string): void;
    contains(name: string): boolean;
  };
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  append(...items: FakeSvgNode[]): void;
  replaceChildren(...items: FakeSvgNode[]): void;
  addEventListener(type: string, fn: (ev: { stopPropagation(): void }) => void): void;
  dispatchClick(ev: { stopPropagation(): void }): void;
}

function makeFakeSvgDoc() {
  return {
    createElementNS(_ns: string, tag: string) {
      return makeFakeSvgNode(tag);
    },
  } as unknown as Document;
}

function makeDemoView(): DesignView {
  return {
    slug: "flow-app",
    directory: "/tmp/designs/flow-app",
    version: "v1",
    error: null,
    commentsError: null,
    tweakValues: {},
    manifest: {
      version: 1,
      title: "交互演示应用",
      kind: "prototype",
      stages: [{ id: "main", title: "01 主流程", kind: "flow", order: 0 }],
      artboards: [
        { id: "home", title: "首页", file: "home.html", width: 1440, stageId: "main" },
        { id: "detail", title: "详情页", file: "detail.html", width: 1440, stageId: "main" },
        { id: "checkout", title: "结算页", file: "checkout.html", width: 1440, stageId: "main" },
      ],
    },
    stages: [{ id: "main", title: "01 主流程", kind: "flow", order: 0 }],
    workflow: {
      version: 1,
      state: "in_review",
      activeBaseline: null,
      workingVersion: "v1.0",
      pendingChanges: [],
      baselines: [],
      decisions: [],
      updatedAt: "2026-12-25T00:00:00.000Z",
    },
    reports: [],
    devAgents: [],
    revisions: [],
    comments: [],
    artboards: [
      { id: "home", title: "首页", file: "home.html", width: 1440, kind: "html", html: "<main>Home</main>", image: null, error: null, version: "v1", source: "s1" },
      { id: "detail", title: "详情页", file: "detail.html", width: 1440, kind: "html", html: "<main>Detail</main>", image: null, error: null, version: "v1", source: "s1" },
      { id: "checkout", title: "结算页", file: "checkout.html", width: 1440, kind: "html", html: "<main>Checkout</main>", image: null, error: null, version: "v1", source: "s1" },
    ],
  };
}

beforeEach(() => {
  testState.toasts.length = 0;
  testState.sentMessages.length = 0;
  testState.rpcCalls.length = 0;
  testState.appState = "active";
  for (const listener of testState.appStateListeners) listener("active");
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("spatial-flow geometry, topology, and SVG edge rendering", () => {
  it("computes implicit topological story order, handles cycles cleanly, and appends isolated nodes", () => {
    const dag: ArtboardConnection[] = [
      { id: "e1", from: "b", to: "c" },
      { id: "e2", from: "a", to: "b" },
    ];
    expect(computeStoryOrder(["c", "b", "a", "isolated"], dag)).toEqual(["a", "isolated", "b", "c"]);

    // Cycle with no zero-in-degree root still visits every node once without hanging.
    const cycle: ArtboardConnection[] = [
      { id: "c1", from: "n1", to: "n2" },
      { id: "c2", from: "n2", to: "n3" },
      { id: "c3", from: "n3", to: "n1" },
    ];
    expect(computeStoryOrder(["n1", "n2", "n3"], cycle)).toEqual(["n1", "n2", "n3"]);

    // Explicit storyOrder ignores invalid ids and appends any remaining valid boards.
    expect(computeStoryOrder(["n1", "n2", "n3"], cycle, ["n3", "ghost", "n3", "n1"])).toEqual(["n3", "n1", "n2"]);
  });

  it("routes cubic Bézier edges across all auto directions and explicit port overrides", () => {
    const origin = { x: 0, y: 0, width: 200, height: 100 };
    const right = { x: 400, y: 0, width: 200, height: 100 };
    const left = { x: -400, y: 0, width: 200, height: 100 };
    const below = { x: 0, y: 400, width: 200, height: 100 };
    const above = { x: 0, y: -400, width: 200, height: 100 };

    const r1 = routeConnection({ id: "r", from: "o", to: "r" }, origin, right);
    expect(r1.d.startsWith("M 200.0 50.0 C ")).toBe(true);
    expect(r1.d.endsWith("400.0 50.0")).toBe(true);
    expect(r1.labelX).toBeCloseTo(300, 1);

    const r2 = routeConnection({ id: "l", from: "o", to: "l" }, origin, left);
    expect(r2.d.startsWith("M 0.0 50.0 C ")).toBe(true);
    expect(r2.d.endsWith("-200.0 50.0")).toBe(true);

    const r3 = routeConnection({ id: "b", from: "o", to: "b" }, origin, below);
    expect(r3.d.startsWith("M 100.0 100.0 C ")).toBe(true);
    expect(r3.d.endsWith("100.0 400.0")).toBe(true);

    const r4 = routeConnection({ id: "t", from: "o", to: "t" }, origin, above);
    expect(r4.d.startsWith("M 100.0 0.0 C ")).toBe(true);
    expect(r4.d.endsWith("100.0 -300.0")).toBe(true);

    const explicit = routeConnection({ id: "x", from: "o", to: "r", fromPort: "bottom", toPort: "top" }, origin, right);
    expect(explicit.d.startsWith("M 100.0 100.0 C ")).toBe(true);
    expect(explicit.d.endsWith("500.0 0.0")).toBe(true);
    expect(explicit.lengthEstimate).toBeGreaterThanOrEqual(120);
  });

  it("renders light and high-contrast dark edge palettes, story visibility, and clickable targets", () => {
    const svg = makeFakeSvgNode("svg");
    const doc = makeFakeSvgDoc();
    const rects = new Map([
      ["a", { x: 0, y: 0, width: 200, height: 120 }],
      ["b", { x: 400, y: 0, width: 200, height: 120 }],
      ["c", { x: 800, y: 0, width: 200, height: 120 }],
    ]);
    const connections: ArtboardConnection[] = [
      { id: "e1", from: "a", to: "b", label: "下一步", color: "accent", style: "emphasis" },
      { id: "e2", from: "b", to: "c", label: "分支", color: "success" },
    ];
    const selected: Array<{ to: string; edgeId: string }> = [];

    // Empty connections hides SVG.
    renderEdgesSvg({
      svg: svg as unknown as SVGSVGElement,
      doc,
      rects,
      connections: [],
      storyActive: false,
      revealedIds: new Set(),
      activeBoardId: null,
      newestEdgeId: null,
      onSelectTarget: () => undefined,
    });
    expect(svg.style.display).toBe("none");

    // Light palette + story mode: e1 is revealed (newest), e2 is next hint (dashed + opacity 0.52).
    renderEdgesSvg({
      svg: svg as unknown as SVGSVGElement,
      doc,
      rects,
      connections,
      storyActive: true,
      revealedIds: new Set(["a", "b"]),
      activeBoardId: "b",
      newestEdgeId: "e1",
      dark: false,
      onSelectTarget: (to, edgeId) => selected.push({ to, edgeId }),
    });
    expect(svg.style.display).toBe("block");
    expect(svg.getAttribute("viewBox")).toBe("-320 -320 1640 760");
    expect(svg.style.width).toBe("1640px");
    expect(svg.style.height).toBe("760px");
    const lightGroups = svg.children.filter((c) => c.tag === "g");
    expect(lightGroups).toHaveLength(2);
    const e1Path = lightGroups[0]!.children[1]!;
    expect(e1Path.getAttribute("stroke")).toBe("#2563eb");
    expect(e1Path.classList.contains("dc-edge-draw")).toBe(true);
    const e2Path = lightGroups[1]!.children[1]!;
    expect(e2Path.getAttribute("stroke")).toBe("#16a34a");
    expect(e2Path.getAttribute("stroke-dasharray")).toBe("8 6");
    expect(e2Path.getAttribute("opacity")).toBe("0.52");

    // Clicking edge forwards target and stops propagation.
    const stopPropagation = vi.fn();
    lightGroups[1]!.dispatchClick({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(selected).toEqual([{ to: "c", edgeId: "e2" }]);

    // Dark palette lifts stroke contrast and label pill fallback fill.
    renderEdgesSvg({
      svg: svg as unknown as SVGSVGElement,
      doc,
      rects,
      connections,
      storyActive: false,
      revealedIds: new Set(),
      activeBoardId: null,
      newestEdgeId: null,
      dark: true,
      onSelectTarget: () => undefined,
    });
    const darkGroups = svg.children.filter((c) => c.tag === "g");
    expect(darkGroups[0]!.children[1]!.getAttribute("stroke")).toBe("#60a5fa");
    expect(darkGroups[1]!.children[1]!.getAttribute("stroke")).toBe("#4ade80");
    const darkPill = darkGroups[0]!.children.find((c) => c.tag === "rect")!;
    expect(darkPill.getAttribute("fill")).toContain("#1e293b");

    // Non-empty connections whose boards are all missing hide the SVG cleanly.
    renderEdgesSvg({
      svg: svg as unknown as SVGSVGElement,
      doc,
      rects: new Map(),
      connections,
      storyActive: false,
      revealedIds: new Set(),
      activeBoardId: null,
      newestEdgeId: null,
      onSelectTarget: () => undefined,
    });
    expect(svg.style.display).toBe("none");
  });
});

describe("desktop-demo atomic history, Escape layering, slow motion, and accessibility", () => {
  it("tracks atomic history navigation, slow-motion speeds, Esc propagation stop, and localized labels", async () => {
    const keyListeners: Array<(ev: KeyboardEvent) => void> = [];
    const posted: unknown[] = [];
    const previousWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, fn: (ev: never) => void) => {
        if (type === "keydown") keyListeners.push(fn as never);
      },
      removeEventListener: (type: string, fn: (ev: never) => void) => {
        if (type === "keydown") {
          const idx = keyListeners.indexOf(fn as never);
          if (idx >= 0) keyListeners.splice(idx, 1);
        }
      },
    };
    resetKeyScopes();

    const onExit = vi.fn();
    const onCopyDemoLink = vi.fn();
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => {
        renderer = create(
          createElement(DesktopDemo, {
            theme,
            view: makeDemoView(),
            t,
            onCopyDemoLink,
            onExit,
          }),
          {
            createNodeMock: (el: { type: unknown }) => {
              if (el.type === "iframe") {
                return { contentWindow: { postMessage: (msg: unknown) => posted.push(msg) } };
              }
              return {};
            },
          },
        );
      });

      // Zero empty accessibilityLabel="" on Pressables.
      const pressables = renderer.root.findAll((node) => isType(node, "Pressable"));
      for (const btn of pressables) {
        expect(typeof btn.props.accessibilityLabel).toBe("string");
        expect((btn.props.accessibilityLabel as string).trim().length).toBeGreaterThan(0);
      }
      expect(pressables.some((n) => n.props.accessibilityLabel === "demoHistoryBack")).toBe(true);
      expect(pressables.some((n) => n.props.accessibilityLabel === "demoHistoryForward")).toBe(true);
      expect(pressables.some((n) => n.props.accessibilityLabel === "demoCollapseBar")).toBe(true);

      // Navigate home -> detail -> checkout via picker, then Back -> Forward -> branch to home.
      const openPicker = () =>
        renderer.root.findAll((n) => isType(n, "Pressable") && ["首页", "详情页", "结算页"].includes(String(n.props.accessibilityLabel)))[0]!;
      const findByLabel = (label: string) =>
        renderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === label);

      expect(findByLabel("demoHistoryBack").props.disabled).toBe(true);
      await act(async () => { openPicker().props.onPress(); });
      // Picker container must not use overflow: "scroll".
      const scrollViolations = renderer.root.findAll((n) => n.props?.style?.overflow === "scroll");
      expect(scrollViolations).toHaveLength(0);

      // Esc closes picker first without calling onExit and stops propagation.
      expect(keyListeners.length).toBeGreaterThan(0);
      const escPicker = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
      await act(async () => { keyListeners[0]!(escPicker as unknown as KeyboardEvent); });
      expect(escPicker.preventDefault).toHaveBeenCalledTimes(1);
      expect(escPicker.stopPropagation).toHaveBeenCalledTimes(1);
      expect(onExit).not.toHaveBeenCalled();

      // Re-open picker and navigate to detail, then checkout.
      await act(async () => { openPicker().props.onPress(); });
      await act(async () => { findByLabel("详情页").props.onPress(); });
      expect(findByLabel("demoHistoryBack").props.disabled).toBe(false);
      expect(findByLabel("demoHistoryForward").props.disabled).toBe(true);

      await act(async () => { openPicker().props.onPress(); });
      await act(async () => { findByLabel("结算页").props.onPress(); });
      expect(renderer.root.find((n) => isType(n, "iframe")).props.title).toBe("结算页");

      // Back -> detail, Back -> home, Forward -> detail.
      await act(async () => { findByLabel("demoHistoryBack").props.onPress(); });
      expect(renderer.root.find((n) => isType(n, "iframe")).props.title).toBe("详情页");
      expect(findByLabel("demoHistoryForward").props.disabled).toBe(false);

      await act(async () => { findByLabel("demoHistoryBack").props.onPress(); });
      expect(renderer.root.find((n) => isType(n, "iframe")).props.title).toBe("首页");
      expect(findByLabel("demoHistoryBack").props.disabled).toBe(true);

      await act(async () => { findByLabel("demoHistoryForward").props.onPress(); });
      expect(renderer.root.find((n) => isType(n, "iframe")).props.title).toBe("详情页");

      // 0.25x and 0.1x slow-motion buttons send live motion commands.
      posted.length = 0;
      await act(async () => { findByLabel("0.25×").props.onPress(); });
      expect(posted.at(-1)).toMatchObject({ type: "motion", speed: 0.25, reduced: false });
      await act(async () => { findByLabel("0.1×").props.onPress(); });
      expect(posted.at(-1)).toMatchObject({ type: "motion", speed: 0.1, reduced: false });
      await act(async () => { findByLabel("1×").props.onPress(); });
      expect(posted.at(-1)).toMatchObject({ type: "motion", speed: 1, reduced: false });

      // Esc with no overlay calls onExit AND stops propagation so outer modal stays open.
      const escExit = { key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
      await act(async () => { keyListeners[0]!(escExit as unknown as KeyboardEvent); });
      expect(escExit.preventDefault).toHaveBeenCalledTimes(1);
      expect(escExit.stopPropagation).toHaveBeenCalledTimes(1);
      expect(onExit).toHaveBeenCalledTimes(1);

      await act(async () => renderer.unmount());
    } finally {
      resetKeyScopes();
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = previousWindow;
    }
  });
});

describe("mobile canvas hardening: scrollable menu, slug cache reset, quality gate sheet, comment CRUD, pins, and tables", () => {
  it("wraps MobileMoreMenu in a ScrollView and provides a localized backdrop label", async () => {
    const actions = Array.from({ length: 12 }, (_, idx) => ({
      key: `act-${idx}`,
      label: `Action ${idx}`,
      onPress: () => undefined,
    }));
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(MobileMoreMenu, {
          open: true,
          theme,
          title: "更多操作",
          closeLabel: "关闭",
          actions,
          onClose: () => undefined,
        }),
      );
    });
    const scroll = renderer.root.find((n) => isType(n, "ScrollView"));
    expect(scroll.props.style).toMatchObject({ flexShrink: 1 });
    expect(scroll.props.contentContainerStyle).toMatchObject({ gap: 2, paddingBottom: 8 });
    // Sheet outer positioning container must anchor top: 0 + bottom: 0 so maxHeight: "84%" resolves properly.
    const sheetWrap = renderer.root.find((n) => n.props?.testID === "mobile-overlay-sheet");
    expect(sheetWrap.props.style).toMatchObject({ top: 0, right: 0, bottom: 0, left: 0, justifyContent: "flex-end" });
    const backdrop = renderer.root.find((n) => n.props?.testID === "mobile-overlay-backdrop");
    expect(backdrop.props.accessibilityLabel).toBe("关闭 更多操作");
    await act(async () => renderer.unmount());
  });

  it("clears cached artboard documents when activeSlug switches and opens quality gate report sheet on mobile", async () => {
    const designs = new Map<string, DesignView>([
      [
        "design-a",
        {
          ...makeDemoView(),
          slug: "design-a",
          workflow: { ...makeDemoView().workflow, state: "drafting" },
          artboards: [{ id: "home", title: "设计A首页", file: "home.html", width: 390, kind: "html", html: "<main>DESIGN-A-BODY</main>", image: null, error: null, version: "v1", source: "a" }],
        },
      ],
      [
        "design-b",
        {
          ...makeDemoView(),
          slug: "design-b",
          workflow: { ...makeDemoView().workflow, state: "drafting" },
          artboards: [{ id: "home", title: "设计B首页", file: "home.html", width: 390, kind: "html", html: "<main>DESIGN-B-BODY</main>", image: null, error: null, version: "v1", source: "b" }],
        },
      ],
    ]);

    const rpc = (async (contract: { name: string }, input: { slug?: string }) => {
      testState.rpcCalls.push({ name: contract.name, input });
      if (contract.name === "project-notes.canvas.list_designs") {
        return {
          initialized: true,
          designs: [
            { slug: "design-a", title: "设计 A", kind: "prototype", artboards: 1, openComments: 0, error: null },
            { slug: "design-b", title: "设计 B", kind: "prototype", artboards: 1, openComments: 0, error: null },
          ],
          version: "v1",
        };
      }
      if (contract.name === "project-notes.canvas.get_design_version") return { version: "v1" };
      if (contract.name === "project-notes.canvas.get_design") return designs.get(input.slug ?? "design-a");
      if (contract.name === "project-notes.canvas.run_gate") {
        return {
          passed: false,
          errors: 1,
          warnings: 1,
          artboardCount: 1,
          summary: "1 阻断 · 1 告警",
          checkedAt: "2026-12-25T00:00:00.000Z",
          externalUiGate: { status: "skipped", message: "未配置外部 ui-gate" },
          issues: [
            { severity: "error", source: "design-check", code: "contrast-low", artboardId: "home", message: "主按钮对比度不足" },
            { severity: "warning", source: "design-check", code: "font-small", artboardId: "home", message: "副标题字号偏小" },
          ],
        };
      }
      throw new Error(`unexpected ${contract.name}`);
    }) as never;

    const flush = async () => {
      await act(async () => {
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
    };

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(MobileCanvasPanel, {
          theme,
          workspaceId: "pn:key:note-1",
          initialSlug: "design-a",
          agentId: "agent-1",
          sendDisabledReason: null,
          t,
          rpc,
        }),
      );
    });
    await flush();

    const frameA = renderer.root.find((n) => isType(n, "HtmlFrame"));
    expect(String(frameA.props.html)).toContain("DESIGN-A-BODY");

    // Trigger mobile quality gate -> keeps result and opens lightweight report overlay.
    const more = renderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "more");
    await act(async () => { more.props.onPress(); });
    const runGate = renderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "desktopGateShort");
    await act(async () => { runGate.props.onPress(); });
    await flush();
    expect(renderer.root.findAll((n) => n.props?.testID === "mobile-gate-report")).toHaveLength(1);
    expect(JSON.stringify(renderer.toJSON())).toContain("主按钮对比度不足");

    // Switch initialSlug to design-b (same artboard id "home" and version "v1") -> cache cleared, renders Design B HTML.
    await act(async () => {
      renderer.update(
        createElement(MobileCanvasPanel, {
          theme,
          workspaceId: "pn:key:note-1",
          initialSlug: "design-b",
          agentId: "agent-1",
          sendDisabledReason: null,
          t,
          rpc,
        }),
      );
    });
    await flush();
    const frameB = renderer.root.find((n) => isType(n, "HtmlFrame"));
    expect(String(frameB.props.html)).toContain("DESIGN-B-BODY");
    expect(String(frameB.props.html)).not.toContain("DESIGN-A-BODY");
    expect(renderer.root.findAll((n) => n.props?.testID === "mobile-gate-report")).toHaveLength(0);

    await act(async () => renderer.unmount());
  });

  it("supports edit (16px input), resolve, and delete in MobileCommentDialog, compact pending badge in MobileBottomBar, proportional pin hitSlop, and horizontal MarkdownTable", async () => {
    const onUpdate = vi.fn();
    const onDelete = vi.fn();
    const comment = {
      id: "c-1",
      number: 3,
      body: "按钮文字太长",
      status: "pending" as const,
      createdAt: 1,
      anchor: { artboardId: "home", path: "body > button", tag: "button", text: "提交", html: "<button>", rect: { x: 10, y: 10, width: 60, height: 30 } },
    };

    let dialogRenderer!: ReactTestRenderer;
    await act(async () => {
      dialogRenderer = create(
        createElement(MobileCommentDialog, {
          theme,
          t,
          comment,
          onUpdate,
          onDelete,
          onClose: () => undefined,
        }),
      );
    });
    await act(async () => {
      dialogRenderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "edit").props.onPress();
    });
    const editInput = dialogRenderer.root.find((n) => n.props?.testID === "comment-edit-input");
    expect(editInput.props.style.fontSize).toBe(16);
    await act(async () => { editInput.props.onChangeText("缩短按钮文案"); });
    await act(async () => {
      dialogRenderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "save").props.onPress();
    });
    expect(onUpdate).toHaveBeenCalledWith("c-1", { body: "缩短按钮文案" });

    await act(async () => {
      dialogRenderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "resolve").props.onPress();
    });
    expect(onUpdate).toHaveBeenCalledWith("c-1", { status: "resolved" });

    await act(async () => {
      dialogRenderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "delete").props.onPress();
    });
    expect(onDelete).not.toHaveBeenCalled();
    await act(async () => {
      dialogRenderer.root.find((n) => n.props?.testID === "mobile-comment-delete-confirm").props.onPress();
    });
    expect(onDelete).toHaveBeenCalledWith("c-1");
    await act(async () => dialogRenderer.unmount());

    // MobileBottomBar 4-slot pending mode uses flexShrink: 1 and compact badge on narrow phones.
    const view = makeDemoView();
    let barRenderer!: ReactTestRenderer;
    await act(async () => {
      barRenderer = create(
        createElement(MobileBottomBar, {
          theme,
          t,
          current: view,
          workflow: view.workflow,
          mode: { kind: "artboard", id: "home" },
          activeBoard: view.artboards[0]!,
          orderedArtboards: view.artboards,
          activeOrder: 0,
          directoryTitle: "1/3",
          showCatalogWord: false,
          pagePosition: "1/3",
          openTotal: 4,
          annotate: false,
          isReadOnly: false,
          agentId: "agent-1",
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
    const pendingSlot = barRenderer.root.find((n) => n.props?.testID === "canvas-annotate");
    const slotStyle = typeof pendingSlot.props.style === "function" ? pendingSlot.props.style({ pressed: false }) : pendingSlot.props.style;
    expect(slotStyle.flexShrink).toBe(1);
    expect(barRenderer.root.findAll((n) => n.props?.testID === "canvas-pending-badge")).toHaveLength(1);
    await act(async () => barRenderer.unmount());

    // PageCanvas pins scale hitSlop proportionally to guarantee >= 44px touch target.
    for (const scale of [0.5, 1, 2]) {
      let pinRenderer!: ReactTestRenderer;
      await act(async () => {
        pinRenderer = create(
          createElement(PageCanvas, {
            artboard: view.artboards[0]!,
            html: "<main>ok</main>",
            viewport: { width: 390, height: 700 },
            viewMode: "phone",
            measuredHeight: 700,
            zoom: scale,
            pan: { x: 0, y: 0 },
            annotate: false,
            pins: [comment],
            compare: null,
            onOpenComment: () => undefined,
            fit: 1,
            onScale: () => undefined,
            onRefresh: () => undefined,
            onMessage: () => undefined,
            onFrame: () => undefined,
            colors: (theme as { colors: never }).colors,
            size: { meta: 12, small: 13, body: 14, title: 16, lg: 18 },
            labels: { pageMissing: "missing", retry: "retry", annotateHint: "hint", commentPin: (n) => `pin-${n}` },
          }),
        );
      });
      const pin = pinRenderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "pin-3");
      const effectiveSize = (pin.props.style.width + 2 * (pin.props.hitSlop as number)) * scale;
      expect(effectiveSize).toBeGreaterThanOrEqual(44);
      await act(async () => pinRenderer.unmount());
    }

    // MarkdownTable uses horizontal ScrollView and minWidth: 110 per column.
    let tableRenderer!: ReactTestRenderer;
    await act(async () => {
      tableRenderer = create(
        createElement(MarkdownTable, {
          theme,
          headers: ["Col1", "Col2", "Col3", "Col4"],
          rows: [["A", "B", "C", "D"]],
          fontSize: 13,
        }),
      );
    });
    const tableScroll = tableRenderer.root.find((n) => isType(n, "ScrollView"));
    expect(tableScroll.props.horizontal).toBe(true);
    const cells = tableRenderer.root.findAll((n) => isType(n, "View") && n.props?.style?.minWidth === 110);
    expect(cells.length).toBe(8);
    await act(async () => tableRenderer.unmount());
  });
});

describe("controller teardown, host-scoped design session, queued agent send, and read-only desktop workspace hardening", () => {
  it("isolates canvas design session query keys and invalidations per hostId", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const keyA = queryKeys.canvasDesign("host-a", "pn:key:note-1", "flow-app");
    const keyB = queryKeys.canvasDesign("host-b", "pn:key:note-1", "flow-app");
    const verA = queryKeys.canvasDesignVersion("host-a", "pn:key:note-1", "flow-app", "v1.0");
    expect(keyA).toEqual(["project-notes", "canvas-design", "host-a", "pn:key:note-1", "flow-app"]);
    expect(verA).toEqual(["project-notes", "canvas-design-version", "host-a", "pn:key:note-1", "flow-app", "v1.0"]);

    client.setQueryData(keyA, makeDemoView());
    client.setQueryData(keyB, makeDemoView());
    client.setQueryData(queryKeys.designs("host-a"), []);
    client.setQueryData(queryKeys.designs("host-b"), []);
    client.setQueryData(queryKeys.reportExports("host-a"), []);
    client.setQueryData(queryKeys.reportExports("host-b"), []);

    const sampleComment = {
      id: "c-host-a",
      number: 1,
      body: "仅更新 Host A",
      status: "pending" as const,
      createdAt: 1,
      anchor: { artboardId: "home", path: "body", tag: "body", text: "", html: "", rect: { x: 0, y: 0, width: 10, height: 10 } },
    };
    updateDesignCommentsCache(client, "host-a", "pn:key:note-1", "flow-app", (list) => [...list, sampleComment]);
    expect(client.getQueryData<DesignView>(keyA)?.comments.map((c) => c.id)).toEqual(["c-host-a"]);
    expect(client.getQueryData<DesignView>(keyB)?.comments).toEqual([]);

    await invalidateDesignSession(client, "host-a", "pn:key:note-1", "flow-app", { includeLibrary: true, includeReports: true });
    expect(client.getQueryState(keyA)?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.designs("host-a"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(queryKeys.reportExports("host-a"))?.isInvalidated).toBe(true);
    expect(client.getQueryState(keyB)?.isInvalidated).toBe(false);
    expect(client.getQueryState(queryKeys.designs("host-b"))?.isInvalidated).toBe(false);
    expect(client.getQueryState(queryKeys.reportExports("host-b"))?.isInvalidated).toBe(false);

    await invalidateProjectNotesQueries(client, "host-b", { includeDesigns: true });
    expect(client.getQueryState(keyB)?.isInvalidated).toBe(true);

    // Mount useDesignSession inside QueryClientProvider and confirm live + version queries populate canonical host-scoped keys.
    const rpc = (async (_contract: { name: string }, input: { baselineVersion?: string }) =>
      input.baselineVersion ? { ...makeDemoView(), version: `snap-${input.baselineVersion}` } : makeDemoView()) as never;
    const captured: { view: DesignView | null; versionView: DesignView | null } = { view: null, versionView: null };
    function Probe({ hostId }: { hostId: string }) {
      const session = useDesignSession({
        hostId,
        workspaceId: "pn:key:note-2",
        slug: "flow-app",
        callRpc: rpc,
        version: "v1.0",
      });
      captured.view = session.view;
      captured.versionView = session.versionView;
      return null;
    }
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client }, createElement(Probe, { hostId: "host-c" })));
    });
    await act(async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    });
    expect(captured.view).not.toBeNull();
    expect(captured.versionView?.version).toBe("snap-v1.0");
    expect(client.getQueryData<DesignView>(queryKeys.canvasDesign("host-c", "pn:key:note-2", "flow-app"))?.slug).toBe("flow-app");
    expect(client.getQueryData<DesignView>(queryKeys.canvasDesignVersion("host-c", "pn:key:note-2", "flow-app", "v1.0"))?.version).toBe("snap-v1.0");
    await act(async () => renderer.unmount());
  });

  it("clears pending move timer in CanvasHistoryController.flushAll() and skips loadDesign when destroyed", async () => {
    vi.useFakeTimers();
    let destroyed = false;
    const moveElement = vi.fn(async () => {
      throw new Error("write failed");
    });
    const loadDesign = vi.fn(async () => undefined);
    const toast = vi.fn();
    const post = vi.fn();
    const history = createCanvasHistory({
      api: { moveElement } as never,
      t,
      boards: new Map(),
      getSlug: () => "demo",
      post,
      toast,
      loadDesign,
      setBoardPosition: () => undefined,
      isDestroyed: () => destroyed,
    });
    const fakeBoard = {
      view: { id: "home", file: "home.html", source: "s1" },
      writing: Promise.resolve(),
      selfVersion: null,
    } as never;

    history.queueMove(fakeBoard, "btn", { left: "0px" }, { left: "10px" });
    destroyed = true;
    history.flushAll();
    await vi.runAllTimersAsync();
    // Flush fired once and cleared timer (no second fire), and skipped loadDesign/toast/revert because destroyed.
    expect(moveElement).toHaveBeenCalledTimes(1);
    expect(loadDesign).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("sends agent messages with activeTurnBehavior: queue and falls back safely on legacy hosts", async () => {
    const modernCalls: Array<[string, unknown]> = [];
    await sendAgentQueued(
      {
        agents: {
          ref: () => ({
            send: async (text, options) => {
              modernCalls.push([text, options]);
            },
          }),
        },
      },
      "agent-1",
      "hello",
    );
    expect(modernCalls).toEqual([["hello", { activeTurnBehavior: "queue" }]]);

    const legacyCalls: Array<[string, unknown]> = [];
    await sendAgentQueued(
      {
        agents: {
          ref: () => ({
            send: async (text, options) => {
              legacyCalls.push([text, options]);
              if (options) {
                throw new Error("Update the Paseo host to queue a message behind a running turn without an agent sender.");
              }
            },
          }),
        },
      },
      "agent-1",
      "hello legacy",
    );
    expect(legacyCalls).toEqual([
      ["hello legacy", { activeTurnBehavior: "queue" }],
      ["hello legacy", undefined],
    ]);

    const failingCalls: Array<[string, unknown]> = [];
    await expect(
      sendAgentQueued(
        {
          agents: {
            ref: () => ({
              send: async (text, options) => {
                failingCalls.push([text, options]);
                throw new Error("agent disconnected");
              },
            }),
          },
        },
        "agent-1",
        "hello fail",
      ),
    ).rejects.toThrow("agent disconnected");
    expect(failingCalls).toHaveLength(1);
  });

  it("disables version polling for read-only snapshots and renders goResolveDecisions jump button in DesktopWorkspace", async () => {
    vi.useFakeTimers();
    let versionPolls = 0;
    const blockingView = makeDemoView();
    blockingView.workflow.decisions = [
      {
        id: "d-1",
        title: "确定主导航位置",
        blocking: true,
        options: [{ id: "top", label: "顶部", recommended: true }],
        status: "open",
        createdAt: "2026-12-25T00:00:00.000Z",
      },
    ];
    const callRpc = (async (contract: { name: string }) => {
      if (contract.name === "project-notes.canvas.get_design_version") {
        versionPolls += 1;
        return { version: "v1" };
      }
      if (contract.name === "project-notes.canvas.get_design") return blockingView;
      throw new Error(`unexpected ${contract.name}`);
    }) as never;

    const entry = {
      key: "note-1",
      slug: "flow-app",
      title: "交互演示应用",
      commit: "abc1234",
      createdAt: "2026-12-25T00:00:00.000Z",
      archived: false,
      artboards: ["首页"],
      artboardRefs: [],
      live: true,
      agentId: "agent-1",
      workspaceId: "wks-1",
    };

    // 1. Read-only snapshot disables 4s version polling.
    const roClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let roRenderer!: ReactTestRenderer;
    await act(async () => {
      roRenderer = create(
        createElement(
          QueryClientProvider,
          { client: roClient },
          createElement(DesktopWorkspace, {
            theme,
            workspaceId: "pn:snap:note-1",
            entry: { ...entry, live: false },
            callRpc,
            translate: t,
            hostRef: { current: null },
            readOnly: true,
            agentId: null,
            sendDisabledReason: "snapshot",
          }),
        ),
      );
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    expect(versionPolls).toBe(0);
    await act(async () => roRenderer.unmount());

    // 2. Live workspace renders goResolveDecisions on blocking approve confirm and zero overflow: "scroll".
    const liveClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let liveRenderer!: ReactTestRenderer;
    await act(async () => {
      liveRenderer = create(
        createElement(
          QueryClientProvider,
          { client: liveClient },
          createElement(DesktopWorkspace, {
            theme,
            workspaceId: "pn:key:note-1",
            entry,
            callRpc,
            translate: t,
            hostRef: { current: null },
            readOnly: false,
            agentId: "agent-1",
            sendDisabledReason: null,
          }),
        ),
      );
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    const scrollNodes = liveRenderer.root.findAll((n) => n.props?.style?.overflow === "scroll");
    expect(scrollNodes).toHaveLength(0);
    const confirmBtn = liveRenderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "actionConfirmDesign");
    await act(async () => { confirmBtn.props.onPress(); });
    const goResolve = liveRenderer.root.findAll((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "goResolveDecisions");
    expect(goResolve).toHaveLength(1);
    await act(async () => liveRenderer.unmount());
  });
});

describe("offline share HTML & hub hardening (S key, spatial iframes, image artboards, clipboard errors, i18n)", () => {
  const sampleDesign: ReportDesign = {
    key: "dsn-sample",
    slug: "sample",
    title: "Checkout Flow",
    snapshotPath: "designs/sample",
    exportPath: "designs/sample",
    stages: [{ id: "s1", title: "01 Flow", order: 0 }],
    artboards: [
      { id: "flow", title: "01 Flow Page", file: "flow.html", relPath: "designs/sample/flow.html", kind: "html", width: 1280, stageId: "s1" },
      { id: "shot", title: "02 Reference Shot", file: "shot.png", relPath: "data:image/png;base64,iVBORw0KGgo=", kind: "image", width: 800, stageId: "s1" },
    ],
    connections: [{ id: "e1", from: "flow", to: "shot", label: "Next" }],
    storyOrder: ["flow", "shot"],
    comments: [],
    reports: [],
  };
  const snapshot: ExportSnapshot = {
    version: 1,
    id: "exp-sample",
    scope: "design",
    title: "Checkout Flow",
    generatedAt: "2026-12-25T00:00:00.000Z",
    snapshotAt: "2026-12-25T00:00:00.000Z",
    include: { notes: false, designs: true, comments: true, spacePages: false, launches: false },
    notes: [],
    designs: [sampleDesign],
  };

  it("binds S shortcut, covers .spatial-node iframe in findSourceFrame & dynamic height, and renders image artboards with <img>", () => {
    const html = renderDesignShareHtml(snapshot, sampleDesign);
    expect(html).toContain('<html lang="zh-CN">');
    // S shortcut triggers storytelling mode.
    expect(html).toContain('event.key === "s" || event.key === "S"');
    // findSourceFrame includes .spatial-node iframe and layoutSpatialNode handles dynamic sizing.
    expect(html).toContain('document.querySelectorAll("iframe.deck-frame, .spatial-node iframe")');
    expect(html).toContain("layoutSpatialNode(boardId)");
    expect(html).toContain('else if (state.view === "spatial")');
    // Image artboard renders <img> instead of <iframe> in Deck, Single, Demo, and Spatial views.
    expect(html).toContain('<img class="deck-image" alt="02 Reference Shot" src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).not.toContain('<iframe class="deck-frame" title="02 Reference Shot"');
    expect(html).toContain('id="stage-image"');
    expect(html).toContain('id="demo-image"');
    expect(html).toContain("spatial-node-img");
    // Clipboard errors are not masked by .then(done, done).
    expect(html).not.toContain(".then(done, done)");
    expect(html).not.toContain(".then(finishCopy, finishCopy)");
    // Escape in handleKey exits ink, spatial story, and demo instead of returning early.
    const escapeBlock = /if \(event\.key === "Escape"\) \{[\s\S]*?\n    \}/.exec(html)?.[0] ?? "";
    expect(escapeBlock).toContain('setShareInk("off")');
    expect(escapeBlock).toContain("exitSpatialStory()");
    expect(escapeBlock).toContain('state.view === "demo"');
  });

  it("keeps MobileCommentDialog in edit mode when onUpdate fails (returns false)", async () => {
    const onUpdate = vi.fn().mockResolvedValue(false);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(MobileCommentDialog, {
          theme,
          t: (key) => key,
          comment: {
            id: "c-fail",
            number: 1,
            anchor: {
              artboardId: "home",
              path: "main > button",
              tag: "button",
              text: "提交",
              html: "<button>提交</button>",
              rect: { x: 10, y: 10, width: 80, height: 32 },
            },
            body: "原批注",
            status: "pending",
            createdAt: 1_735_084_800_000,
          },
          error: "网络超时",
          onUpdate,
          onDelete: vi.fn(),
          onClose: vi.fn(),
        }),
      );
    });
    const editBtn = renderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "edit");
    await act(async () => { editBtn.props.onPress(); });
    const input = renderer.root.find((n) => isType(n, "TextInput"));
    await act(async () => { input.props.onChangeText("新草稿内容"); });
    const saveBtn = renderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "save");
    await act(async () => { await saveBtn.props.onPress(); });
    expect(onUpdate).toHaveBeenCalledWith("c-fail", { body: "新草稿内容" });
    // Must stay in edit mode with user's draft intact on failure.
    const stillEditingInput = renderer.root.find((n) => isType(n, "TextInput"));
    expect(stillEditingInput.props.value).toBe("新草稿内容");
    await act(async () => renderer.unmount());
  });

  it("supports English localization via lang: 'en' on design share, demo redirect, and share hub HTML", () => {
    const designEn = renderDesignShareHtml(snapshot, sampleDesign, { lang: "en" });
    expect(designEn).toContain('<html lang="en">');
    expect(designEn).toContain("Overview & decisions");
    expect(designEn).toContain("Copy demo link");
    expect(designEn).toContain("Copy failed");
    expect(designEn).toContain("Story (S)");

    const redirectEn = renderDemoRedirectHtml("Checkout Flow", { lang: "en" });
    expect(redirectEn).toContain('<html lang="en">');
    expect(redirectEn).toContain("Interactive Demo");
    expect(redirectEn).toContain("Opening interactive demo");

    const hubEn = renderShareHubHtml([], { baseUrl: "http://127.0.0.1:18788", lang: "en" });
    expect(hubEn).toContain('<html lang="en">');
    expect(hubEn).toContain("Share Hub");
    expect(hubEn).toContain("No active shared designs yet");
    expect(hubEn).toContain("Copy failed");
    expect(hubEn).toContain("copyText(url).then(function (ok)");

    const hubDefault = renderShareHubHtml([], { baseUrl: "http://127.0.0.1:18788" });
    expect(hubDefault).toContain('<html lang="zh-CN">');
    expect(hubDefault).toContain("复制失败");
    expect(hubDefault).toContain("copyText(url).then(function (ok)");
  });

  it("keeps canvas en.json and zh-CN.json 100% aligned with unused keys removed", () => {
    const enKeys = Object.keys(canvasEn).sort();
    const zhKeys = Object.keys(canvasZh).sort();
    expect(enKeys).toEqual(zhKeys);
    expect(enKeys).not.toContain("actionSendPending");
    expect(enKeys).not.toContain("shortcutInteractTip");
    for (const orphan of [
      "sectionTweaks",
      "agentBusy",
      "tweaksAsked",
      "tweakUnused",
      "tweaksSaveFailed",
      "tweaksApplying",
      "elements_one",
      "elements_other",
      "artboards_one",
      "artboards_other",
      "openComments_one",
      "openComments_other",
    ]) {
      expect(enKeys).not.toContain(orphan);
    }

    const placeholders = (text: string) =>
      [...text.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)].map((m) => m[1]).sort();
    for (const key of enKeys) {
      const enVal = (canvasEn as Record<string, string>)[key]!;
      const zhVal = (canvasZh as Record<string, string>)[key]!;
      expect(enVal).not.toMatch(/[\u4e00-\u9fff]/);
      expect(placeholders(enVal)).toEqual(placeholders(zhVal));
    }
  });
});

describe("canvas floating popover collision-flip & viewport safe-area clamping", () => {
  it("auto-flips on all four placement axes when primary side lacks space", () => {
    // bottom -> top near bottom edge
    const bottomFlip = computeFloatingPopoverPosition({
      anchor: { x: 120, y: 560, width: 140, height: 40 },
      popoverSize: { width: 320, height: 180 },
      viewport: { width: 1024, height: 640 },
      margin: 8,
      gap: 8,
      preferredPlacement: "bottom",
    });
    expect(bottomFlip.placement).toBe("top");
    expect(bottomFlip.flipped).toBe(true);
    expect(bottomFlip.top).toBe(560 - 8 - 180);
    expect(bottomFlip.left).toBe(120);

    // top -> bottom near top edge
    const topFlip = computeFloatingPopoverPosition({
      anchor: { x: 120, y: 20, width: 140, height: 40 },
      popoverSize: { width: 320, height: 180 },
      viewport: { width: 1024, height: 640 },
      margin: 8,
      gap: 8,
      preferredPlacement: "top",
    });
    expect(topFlip.placement).toBe("bottom");
    expect(topFlip.flipped).toBe(true);
    expect(topFlip.top).toBe(20 + 40 + 8);

    // right -> left near right edge
    const rightFlip = computeFloatingPopoverPosition({
      anchor: { left: 760, top: 180, width: 140, height: 40 },
      popoverSize: { width: 320, height: 200 },
      viewport: { width: 1024, height: 700 },
      margin: 12,
      gap: 12,
      preferredPlacement: "right",
    });
    expect(rightFlip.placement).toBe("left");
    expect(rightFlip.flipped).toBe(true);
    expect(rightFlip.left).toBe(760 - 12 - 320);
    expect(rightFlip.top).toBe(180);

    // left -> right near left edge
    const leftFlip = computeFloatingPopoverPosition({
      anchor: { left: 40, top: 180, width: 120, height: 40 },
      popoverSize: { width: 320, height: 200 },
      viewport: { width: 1024, height: 700 },
      margin: 12,
      gap: 12,
      preferredPlacement: "left",
    });
    expect(leftFlip.placement).toBe("right");
    expect(leftFlip.flipped).toBe(true);
    expect(leftFlip.left).toBe(40 + 120 + 12);
  });

  it("falls back across axes and clamps inside the safe area on 390px narrow screens and cramped windows", () => {
    // 390px narrow phone: preferred right cannot fit right OR left -> flips to bottom and shifts horizontally into safe area.
    const narrowBottom = computeFloatingPopoverPosition({
      anchor: { left: 260, top: 100, width: 100, height: 36 },
      popoverSize: { width: 320, height: 220 },
      viewport: { width: 390, height: 844 },
      margin: 12,
      gap: 12,
      preferredPlacement: "right",
    });
    expect(narrowBottom.placement).toBe("bottom");
    expect(narrowBottom.flipped).toBe(true);
    expect(narrowBottom.shifted).toBe(true);
    expect(narrowBottom.left).toBeGreaterThanOrEqual(12);
    expect(narrowBottom.left + 320).toBeLessThanOrEqual(390 - 12);
    expect(narrowBottom.top).toBe(100 + 36 + 12);
    expect(narrowBottom.maxWidth).toBe(366);
    expect(narrowBottom.maxHeight).toBe(820);

    // 390px narrow phone near bottom edge -> flips to top cleanly.
    const narrowTop = computeFloatingPopoverPosition({
      anchor: { left: 260, top: 680, width: 100, height: 36 },
      popoverSize: { width: 320, height: 220 },
      viewport: { width: 390, height: 844 },
      margin: 12,
      gap: 12,
      preferredPlacement: "right",
    });
    expect(narrowTop.placement).toBe("top");
    expect(narrowTop.flipped).toBe(true);
    expect(narrowTop.left).toBeGreaterThanOrEqual(12);
    expect(narrowTop.left + 320).toBeLessThanOrEqual(390 - 12);
    expect(narrowTop.top).toBe(680 - 12 - 220);

    // Cramped small desktop window where popover is taller than viewport -> enforces maxHeight/maxWidth & never clips.
    const cramped = computeFloatingPopoverPosition({
      anchor: { x: 20, y: 120, width: 280, height: 40 },
      popoverSize: { width: 320, height: 420 },
      viewport: { width: 300, height: 260 },
      margin: 10,
      gap: 8,
      preferredPlacement: "bottom",
    });
    expect(cramped.maxWidth).toBe(280);
    expect(cramped.maxHeight).toBe(240);
    expect(cramped.left).toBe(10);
    expect(cramped.top).toBe(10);
    expect(cramped.left + Math.min(320, cramped.maxWidth)).toBeLessThanOrEqual(300 - 10);
    expect(cramped.top + Math.min(420, cramped.maxHeight)).toBeLessThanOrEqual(260 - 10);

    // Off-screen anchors still clamp strictly into viewport safe area.
    const offscreen = computeFloatingPopoverPosition({
      anchor: { x: 4000, y: -600, width: 80, height: 32 },
      popoverSize: { width: 320, height: 180 },
      viewport: { width: 640, height: 480 },
      margin: 8,
      gap: 8,
      preferredPlacement: "bottom",
    });
    expect(offscreen.left).toBeGreaterThanOrEqual(8);
    expect(offscreen.left + 320).toBeLessThanOrEqual(640 - 8);
    expect(offscreen.top).toBeGreaterThanOrEqual(8);
    expect(offscreen.top + 180).toBeLessThanOrEqual(480 - 8);
  });

  it("renders PresentCommentPopover strictly inside viewport safe area on 390px narrow viewports", async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 390,
      innerHeight: 420,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    (globalThis as Record<string, unknown>).document = {};
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => {
        renderer = create(
          createElement(PresentCommentPopover, {
            theme,
            t,
            popover: {
              kind: "new",
              artboardId: "home",
              picked: {
                path: "body > button",
                tag: "button",
                text: "提交",
                html: "<button>提交</button>",
                rect: { x: 300, y: 310, width: 70, height: 32 },
              },
              anchorRect: { left: 300, top: 310, width: 70, height: 32 },
              canExpand: false,
              canShrink: false,
            },
            activeExistingComment: null,
            draftText: "",
            submitting: false,
            popoverError: null,
            textareaRef: { current: null },
            canUpdate: true,
            canDelete: true,
            onChangeDraft: () => undefined,
            onClose: () => undefined,
            onStepPick: () => undefined,
            onSubmitNew: () => undefined,
            onSubmitEdit: () => undefined,
            onToggleStatus: () => undefined,
            onDelete: () => undefined,
            onSetEditing: () => undefined,
          }),
        );
      });
      const card = renderer.root.find((n) => n.props?.["data-testid"] === "present-comment-popover");
      const left = parseFloat(String(card.props.style.left));
      const top = parseFloat(String(card.props.style.top));
      const width = parseFloat(String(card.props.style.width));
      const maxHeight = parseFloat(String(card.props.style.maxHeight));
      expect(left).toBeGreaterThanOrEqual(12);
      expect(left + width).toBeLessThanOrEqual(390 - 12);
      expect(top).toBeGreaterThanOrEqual(12);
      expect(top + Math.min(240, maxHeight)).toBeLessThanOrEqual(420 - 12);
      expect(card.props.style.overflowY).toBe("auto");
      expect(["top", "bottom", "left", "right"]).toContain(card.props["data-placement"]);
      await act(async () => renderer.unmount());
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDocument;
    }
  });
});

describe("Slice F4 hardening: mobile overview/menu, share mobile & timezone, terminology/anchors, and useDesignSession perf", () => {
  it("defaults MobileBottomBar on overview to 开始看图 (reading mode) instead of hijacking into annotate mode", async () => {
    const view = makeDemoView();
    const onOpenArtboard = vi.fn();
    const onQuickAnnotate = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(MobileBottomBar, {
          theme,
          t,
          current: view,
          workflow: view.workflow,
          mode: { kind: "overview" },
          activeBoard: null,
          orderedArtboards: view.artboards,
          activeOrder: -1,
          directoryTitle: "directoryOverview",
          showCatalogWord: false,
          pagePosition: null,
          openTotal: 0,
          annotate: false,
          isReadOnly: false,
          agentId: "agent-1",
          sendDisabledReason: null,
          starter: false,
          devAgents: [],
          needsSync: false,
          publishing: false,
          actionBusy: null,
          onOpenOverview: () => undefined,
          onOpenDrawer: () => undefined,
          onToggleAnnotate: () => undefined,
          onOpenComments: () => undefined,
          onDeliver: () => undefined,
          onAskAgentDraft: () => undefined,
          onConfirm: () => undefined,
          onStartImplementation: () => undefined,
          onOpenDevPage: () => undefined,
          onOpenArtboard,
          onQuickAnnotate,
        }),
      );
    });
    const middleBtn = renderer.root.find((n) => n.props?.testID === "canvas-annotate");
    expect(middleBtn.props.accessibilityLabel).toBe("mobileStartReading");
    await act(async () => { middleBtn.props.onPress(); });
    expect(onOpenArtboard).toHaveBeenCalledWith("home");
    expect(onQuickAnnotate).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
  });

  it("collapses legacy revising onto 3-state drafting in MobileOverview without rendering the legacy revising banner", async () => {
    const base = makeDemoView();
    const revisingView: DesignView = {
      ...base,
      workflow: {
        ...base.workflow,
        state: "drafting",
        activeBaseline: "v1.0",
        workingVersion: "v1.1",
        pendingChanges: [{ artboardId: "detail", kind: "modified", summary: "优化详情页信息层级" }],
      },
    };
    const onOpenCompare = vi.fn();
    const onOpenArtboard = vi.fn();
    const onOpenStage = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(MobileOverview, {
          theme,
          view: revisingView,
          readOnly: false,
          t,
          onOpenArtboard,
          onOpenStage,
          onOpenReport: () => undefined,
          onOpenCompare,
          onResolveDecision: async () => undefined,
        }),
      );
    });
    // Per AC-G4 (3-state convergence), legacy `revising` maps to `drafting` so no standalone revising banner is shown.
    expect(renderer.root.findAll((n) => n.props?.testID === "mobile-overview-view-changes")).toHaveLength(0);
    const renderedText = renderer.root
      .findAll((n) => isType(n, "Text"))
      .flatMap((n) => n.children)
      .filter((c): c is string => typeof c === "string")
      .join("|");
    expect(renderedText).not.toContain("overviewRevising");
    expect(renderedText).toContain("01 主流程");
    expect(renderedText).toContain("markModified");

    // Stage rows remain interactive and open the chapter's first artboard directly.
    const stageBtn = renderer.root.find((n) => isType(n, "Pressable") && n.props?.accessibilityLabel === "01 主流程");
    await act(async () => { stageBtn.props.onPress(); });
    expect(onOpenArtboard).toHaveBeenCalledWith("home");
    expect(onOpenCompare).not.toHaveBeenCalled();
    expect(onOpenStage).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
  });

  it("fixes mobile overflow menu labels, checkmark selection without disabled graying, and merges duplicate gate items", () => {
    const view = makeDemoView();
    const onOpenGateResult = vi.fn();
    const onRunGate = vi.fn();
    const actions = buildMobileMoreActions({
      t,
      mode: { kind: "artboard", id: "home" },
      activeBoard: view.artboards[0]!,
      viewMode: "phone",
      grayscale: false,
      motionSlow: false,
      motionReduced: true,
      gateBusy: false,
      gateResult: {
        passed: true,
        errors: 0,
        warnings: 0,
        artboardCount: 3,
        summary: "全部通过",
        checkedAt: "2026-12-25T00:00:00.000Z",
        externalUiGate: { status: "skipped", message: "skipped" },
        issues: [],
      },
      hasManifest: true,
      isReadOnly: false,
      workflow: view.workflow,
      starter: false,
      actionBusy: null,
      publishing: false,
      refreshing: false,
      onSwitchViewMode: () => undefined,
      onToggleGrayscale: () => undefined,
      onToggleMotionSlow: () => undefined,
      onToggleMotionReduced: () => undefined,
      onOpenComments: () => undefined,
      onRunGate,
      onOpenGateResult,
      onOpenHistory: () => undefined,
      onConfirmApprove: () => undefined,
      onConfirmDiscard: () => undefined,
      onDeliverDemo: () => undefined,
      onDeliver: () => undefined,
      onRefresh: () => undefined,
    });
    const phoneItem = actions.find((a) => a.key === "view-phone")!;
    const desktopItem = actions.find((a) => a.key === "view-desktop")!;
    const slowItem = actions.find((a) => a.key === "toggle-motion-slow")!;
    expect(phoneItem.label).toBe("menuViewPhone ✓");
    expect(phoneItem.disabled).toBeUndefined();
    expect(desktopItem.label).toBe("menuViewDesktop");
    expect(desktopItem.disabled).toBeUndefined();
    expect(slowItem.label).toBe("motionSlowRate · 0.25×");
    expect(slowItem.label).not.toContain("motionReplay");
    // Gate run and result items are merged into a single entry when gateResult exists.
    expect(actions.filter((a) => a.key === "run-gate" || a.key === "view-gate-result")).toHaveLength(1);
    actions.find((a) => a.key === "run-gate")!.onPress();
    expect(onOpenGateResult).toHaveBeenCalledTimes(1);
    expect(onRunGate).not.toHaveBeenCalled();
  });

  it("fixes share page mobile topbar/spatial bottom bar, Chinese +08:00 date formatting, and reader-friendly copy", () => {
    expect(formatShareDate("2026-12-25T06:00:00.000Z", "zh-CN")).toBe("2026-12-25 14:00 (+08:00)");
    expect(formatShareDate("2026-12-25T06:00:00.000Z", "zh-CN")).not.toContain("UTC");
    expect(formatShareDate("2026-12-25T06:00:00.000Z", "en")).toBe("2026-12-25 06:00 UTC");
    expect(LABELS_ZH.actorAgent).toBe("执行记录");
    expect(LABELS_ZH.baselinePrefix).toBe("正式版 ");

    const deliveredDesign: ReportDesign = {
      key: "dsn-mobile-share",
      slug: "mobile-share",
      title: "移动外发分享测试长标题",
      snapshotPath: "designs/mobile-share",
      exportPath: "designs/mobile-share",
      stages: [{ id: "s1", title: "01 主流程", order: 0 }],
      artboards: [
        { id: "home", title: "01 首页", file: "home.html", relPath: "designs/mobile-share/home.html", kind: "html", width: 1280, stageId: "s1" },
      ],
      workflow: {
        state: "approved",
        activeBaseline: "v1.0",
        decisions: [],
        delivery: {
          deliveredAt: "2026-12-25T06:00:00.000Z",
          summary: "已上线",
          actor: "agent",
        },
      },
      comments: [{ id: "c1", number: 1, body: "微调边距", status: "pending", artboardId: "home" }],
      reports: [],
    };
    const snap: ExportSnapshot = {
      version: 1,
      id: "exp-mobile-share",
      scope: "design",
      title: "移动外发分享测试长标题",
      generatedAt: "2026-12-25T06:00:00.000Z",
      snapshotAt: "2026-12-25T06:00:00.000Z",
      include: { notes: false, designs: true, comments: true, spacePages: false, launches: false },
      notes: [],
      designs: [deliveredDesign],
    };
    const htmlZh = renderDesignShareHtml(snap, deliveredDesign, { lang: "zh-CN" });
    expect(htmlZh).toContain("2026-12-25 14:00 (+08:00)");
    expect(htmlZh).not.toContain("2026-12-25 06:00 UTC");
    expect(htmlZh).toContain("执行记录");
    expect(htmlZh).not.toContain("代理记录");
    // Mobile topbar drops horizontal scroll clipping, enlarges touch targets >= 38px, and moves mode switcher to mobile-bar.
    expect(htmlZh).toContain('class="segmented top-modes hide-mobile"');
    expect(htmlZh).toContain('class="mobile-bar-nav"');
    expect(htmlZh).toContain(".topbar .btn-sec { min-height: 38px; height: 38px;");
    expect(htmlZh).toContain(".topbar .icon-btn { min-width: 38px; width: 38px; min-height: 38px; height: 38px; }");
    expect(htmlZh).not.toContain('body[data-view="spatial"] .mobile-bar { display: none !important; }');
    expect(htmlZh).toContain('body[data-view="spatial"] .mobile-bar-pager { display: none; }');
    // Scripts parse cleanly.
    for (const m of htmlZh.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)) {
      expect(() => new Function(m[1]!)).not.toThrow();
    }
  });

  it("removes dead exports, eliminates hardcoded English/jargon, and renders human-readable anchors", async () => {
    expect("CanvasDecisionStatusBadge" in sharedViews).toBe(false);

    // zh-CN catalog has zero legacy jargon or mixed comment terms.
    const zhValues = Object.values(canvasZh).join("\n");
    expect(zhValues).not.toMatch(/评论|标注|审阅流|质量门禁|质检|基线/);

    // CanvasGateIssueRow uses i18n severity labels instead of hardcoded ERR/WARN.
    let gateRowRenderer!: ReactTestRenderer;
    await act(async () => {
      gateRowRenderer = create(
        createElement(sharedViews.CanvasGateIssueRow, {
          theme,
          t,
          issue: { severity: "error", source: "design-check", code: "c1", message: "对比度不足" },
          density: "desktop",
        }),
      );
    });
    const gateRowJson = JSON.stringify(gateRowRenderer.toJSON());
    expect(gateRowJson).toContain("gateSeverityError");
    expect(gateRowJson).not.toContain('"ERR"');
    await act(async () => gateRowRenderer.unmount());

    // DesktopTweaksTab uses i18n tweakToggleOn/tweakToggleOff instead of ON/OFF.
    let tweaksRenderer!: ReactTestRenderer;
    await act(async () => {
      tweaksRenderer = create(
        createElement(DesktopTweaksTab, {
          theme,
          t,
          tweaks: [{ id: "dense", label: "紧凑模式", type: "toggle", var: "--dense", on: "1", off: "0", default: true }],
          tweakDraft: {},
          changedTweaks: 0,
          isReadOnly: false,
          actionBusy: null,
          onChangeTweakDraft: () => undefined,
          onCommitTweak: () => undefined,
          onResetTweaks: () => undefined,
        }),
      );
    });
    const tweaksJson = JSON.stringify(tweaksRenderer.toJSON());
    expect(tweaksJson).toContain("tweakToggleOn");
    expect(tweaksJson).not.toContain('"ON"');
    await act(async () => tweaksRenderer.unmount());

    // MobilePendingCommentsSheet prefers human-readable text/selectedArea over raw dcId/DOM path.
    let sheetRenderer!: ReactTestRenderer;
    await act(async () => {
      sheetRenderer = create(
        createElement(MobilePendingCommentsSheet, {
          open: true,
          theme,
          t,
          pendingComments: [
            {
              id: "c-text",
              number: 1,
              body: "改大字号",
              status: "pending",
              createdAt: 1,
              anchor: { artboardId: "home", dcId: "hero_cta_v2", path: "body > main > div > button", tag: "button", text: "立即开始", html: "<button>", rect: { x: 0, y: 0, width: 80, height: 32 } },
            },
            {
              id: "c-empty",
              number: 2,
              body: "换张图",
              status: "pending",
              createdAt: 2,
              anchor: { artboardId: "home", dcId: "icon_slot_03", path: "body > header > svg", tag: "svg", text: "", html: "<svg>", rect: { x: 0, y: 0, width: 24, height: 24 } },
            },
          ],
          artboards: makeDemoView().artboards,
          activeBoard: makeDemoView().artboards[0]!,
          openTotal: 2,
          agentId: "agent-1",
          sendDisabledReason: null,
          isReadOnly: false,
          sending: false,
          error: null,
          onClose: () => undefined,
          onLocate: () => undefined,
          onAddAnother: () => undefined,
          onSend: () => undefined,
        }),
      );
    });
    const sheetJson = JSON.stringify(sheetRenderer.toJSON());
    expect(sheetJson).toContain("立即开始");
    expect(sheetJson).toContain("selectedArea");
    expect(sheetJson).not.toContain("hero_cta_v2");
    expect(sheetJson).not.toContain("icon_slot_03");
    expect(sheetJson).not.toContain("body > header > svg");
    await act(async () => sheetRenderer.unmount());

    // DesktopCompare overlay header uses i18n compareVs instead of hardcoded "vs".
    const view = makeDemoView();
    let compareRenderer!: ReactTestRenderer;
    await act(async () => {
      compareRenderer = create(
        createElement(DesktopCompare, {
          theme,
          t,
          workspaceId: "pn:key:note-1",
          slug: "flow-app",
          baselineVersion: "v1.0",
          availableBaselines: ["v1.0"],
          workingView: view,
          callRpc: (async () => view) as never,
          onChangeBaseline: () => undefined,
          onExit: () => undefined,
        }),
      );
    });
    await act(async () => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); });
    const overlayBtn = compareRenderer.root.find((n) => isType(n, "Pressable") && n.props.accessibilityLabel === "compareOverlay");
    await act(async () => { overlayBtn.props.onPress(); });
    expect(JSON.stringify(compareRenderer.toJSON())).toContain("compareVs");
    await act(async () => compareRenderer.unmount());
  });

  it("stabilizes useDesignSession return & callback identities, skips t=0 version poll, and pauses polling in background", async () => {
    vi.useFakeTimers();
    let designCalls = 0;
    let versionCalls = 0;
    const remote = makeDemoView();
    const callRpc = (async (contract: { name: string }) => {
      if (contract.name === "project-notes.canvas.get_design") {
        designCalls += 1;
        return remote;
      }
      if (contract.name === "project-notes.canvas.get_design_version") {
        versionCalls += 1;
        return { version: remote.version };
      }
      throw new Error(`unexpected ${contract.name}`);
    }) as never;

    const snapshots: Array<ReturnType<typeof useDesignSession>> = [];
    function Probe({ tick }: { tick: number }) {
      const session = useDesignSession({
        hostId: "host-perf",
        workspaceId: "pn:key:note-perf",
        slug: "flow-app",
        callRpc,
        poll: true,
        pollIntervalMs: 4000,
      });
      snapshots.push(session);
      return createElement("View", { testID: `probe-${tick}` });
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client }, createElement(Probe, { tick: 0 })));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    // t=0 initial load must only fetch getDesign, not a concurrent redundant getDesignVersion.
    expect(designCalls).toBe(1);
    expect(versionCalls).toBe(0);

    // Unrelated parent re-render preserves referential identity of the session object and callbacks.
    const beforeRerender = snapshots.at(-1)!;
    await act(async () => {
      renderer.update(createElement(QueryClientProvider, { client }, createElement(Probe, { tick: 1 })));
    });
    const afterRerender = snapshots.at(-1)!;
    expect(afterRerender).toBe(beforeRerender);
    expect(afterRerender.refetch).toBe(beforeRerender.refetch);
    expect(afterRerender.refreshLive).toBe(beforeRerender.refreshLive);
    expect(afterRerender.refetchVersion).toBe(beforeRerender.refetchVersion);

    // Advancing past one poll interval executes the first version poll.
    await act(async () => { await vi.advanceTimersByTimeAsync(4100); });
    expect(versionCalls).toBe(1);

    // Moving app to background pauses polling completely.
    await act(async () => {
      testState.appState = "background";
      for (const listener of testState.appStateListeners) listener("background");
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(versionCalls).toBe(1);

    // Returning to foreground resumes interval polling without an immediate duplicate burst.
    await act(async () => {
      testState.appState = "active";
      for (const listener of testState.appStateListeners) listener("active");
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(versionCalls).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(4100); });
    expect(versionCalls).toBe(2);

    await act(async () => renderer.unmount());
  });

  it("converges offline share SSR statusOf() and router applyLangDom() to 3 states with synced badge tone classes", () => {
    const baseDesign: ReportDesign = {
      key: "dsn-share-3state",
      slug: "checkout",
      title: "Checkout",
      snapshotPath: "designs/checkout",
      exportPath: "designs/checkout",
      artboards: [{ id: "home", title: "Home", file: "home.html", relPath: "designs/checkout/home.html", width: 1440 }],
    };
    const makeDesign = (state: "drafting" | "in_review" | "approved" | "implementing" | "delivered" | "revising"): ReportDesign => ({
      ...baseDesign,
      workflow: { state: state as "drafting" | "in_review" | "approved", activeBaseline: "v1.0", workingVersion: "v1.1", decisions: [] },
    });

    expect(statusOf(makeDesign("delivered"), LABELS_ZH)).toEqual({ label: "已确认 v1.0", tone: "success" });
    expect(statusOf(makeDesign("implementing"), LABELS_ZH)).toEqual({ label: "已确认 v1.0", tone: "success" });
    expect(statusOf(makeDesign("revising"), LABELS_ZH)).toEqual({ label: "草稿", tone: "neutral" });
    expect(statusOf(makeDesign("in_review"), LABELS_EN)).toEqual({ label: "In review", tone: "warning" });

    const implDesign = makeDesign("implementing");
    const snap: ExportSnapshot = {
      version: 1,
      id: "exp-3state",
      scope: "design",
      title: "Checkout",
      generatedAt: "2026-12-30T00:00:00.000Z",
      snapshotAt: "2026-12-30T00:00:00.000Z",
      include: { notes: false, designs: true, comments: false, spacePages: false, launches: false },
      notes: [],
      designs: [implDesign],
    };
    const htmlZh = renderDesignShareHtml(snap, implDesign, { lang: "zh-CN" });
    expect(htmlZh).toContain('<span id="status-badge" class="badge success" data-status-badge>已确认 v1.0</span>');
    expect(htmlZh).not.toContain("class=\"badge info\"");
    expect(htmlZh).not.toContain(">施工中");

    // Verify share-runtime router applyLangDom syncs both label text AND badge tone classes on language toggle.
    const makeBadgeEl = (initialClasses: string[]) => {
      const cls = new Set(initialClasses);
      return {
        textContent: "",
        className: initialClasses.join(" "),
        classList: {
          add: (...items: string[]) => { for (const c of items) cls.add(c); },
          remove: (...items: string[]) => { for (const c of items) cls.delete(c); },
          toggle: (c: string, force?: boolean) => { if (force === undefined ? !cls.has(c) : force) cls.add(c); else cls.delete(c); },
          has: (c: string) => cls.has(c),
          toArray: () => [...cls],
        },
        getAttribute: () => null,
        setAttribute: () => undefined,
      };
    };
    const staleBadge = makeBadgeEl(["badge", "info", "extra-cls"]);
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevLoc = (globalThis as Record<string, unknown>).location;
    try {
      const fakeWindow: Record<string, unknown> = {
        addEventListener: () => undefined,
        localStorage: { getItem: () => null, setItem: () => undefined },
      };
      fakeWindow.self = fakeWindow;
      fakeWindow.top = fakeWindow;
      (globalThis as Record<string, unknown>).window = fakeWindow;
      (globalThis as Record<string, unknown>).location = { protocol: "file:", href: "file:///share/index.html", hash: "", search: "", pathname: "/share/index.html", origin: "null" };
      (globalThis as Record<string, unknown>).document = {
        documentElement: { lang: "zh-CN", classList: { add: () => undefined } },
        body: { setAttribute: () => undefined },
        getElementById: () => null,
        querySelectorAll: (sel: string) => (sel === "[data-status-badge]" ? [staleBadge] : []),
      };

      const router = createShareRouter({
        data: {
          title: "Checkout",
          lang: "zh-CN",
          statusState: "implementing",
          statusVersion: "v1.0",
          statusLabel: "已确认 v1.0",
          statusTone: "success",
          labels: { "zh-CN": LABELS_ZH, en: LABELS_EN },
          boards: [],
          reports: [],
        },
        boards: [],
        reports: [],
        connections: [],
        state: { view: "overview", boardId: null, reportId: null, zoom: "fit" },
        onBeforeShowView: () => undefined,
        onSelectOverview: () => undefined,
        onSelectDeck: () => undefined,
        onSelectBoard: () => undefined,
        onSelectDemo: () => undefined,
        onSelectSpatial: () => undefined,
        onSelectReport: () => undefined,
        onLangApplied: () => undefined,
      });
      router.setLang("en", false);
      expect(staleBadge.textContent).toBe("Approved v1.0");
      expect(staleBadge.classList.has("badge")).toBe(true);
      expect(staleBadge.classList.has("success")).toBe(true);
      expect(staleBadge.classList.has("info")).toBe(false);
      expect(staleBadge.classList.has("extra-cls")).toBe(true);
    } finally {
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window; else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document; else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevLoc === undefined) delete (globalThis as Record<string, unknown>).location; else (globalThis as Record<string, unknown>).location = prevLoc;
    }
  });
});
