import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { environmentManager, notifyManager } from "@tanstack/react-query";

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

// The phone's design viewer (native branch, not the web canvas) rendered through react-test-renderer:
// the same RPCs the fused plugin registers drive it, and snapshot designs disable sending with a reason.

const host = vi.hoisted(() => {
  const calls: Array<{ name: string; input: unknown }> = [];
  const sent: string[] = [];
  const compiledStyleSymbol = Symbol("compiledStyle");
  const styleSheetCreate = vi.fn(<T extends Record<string, Record<string, unknown>>>(styles: T): T => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(styles)) {
      if (v && typeof v === "object") {
        const copy = { ...v };
        Object.defineProperty(copy, compiledStyleSymbol, { value: true, enumerable: false });
        out[k] = copy;
      } else {
        out[k] = v;
      }
    }
    return out as T;
  });
  return { calls, sent, compiledStyleSymbol, styleSheetCreate };
});

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator",
  SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Image: "Image", ScrollView: "ScrollView",
  Platform: { OS: "ios" },
  StyleSheet: { hairlineWidth: 1, create: host.styleSheetCreate },
  PanResponder: { create: () => ({ panHandlers: {} }) },
}));

vi.mock("@getpaseo/plugin/client", () => {
  const cache = new Map<string, (input: unknown) => Promise<unknown>>();
  return {
    openExternalUrl: async () => undefined,
    usePaseo: () => ({ agents: { ref: () => ({ send: async (text: string) => { host.sent.push(text); }, reload: async () => undefined }) } }),
    useRpc: (contract: { name: string }) => {
      if (!cache.has(contract.name)) cache.set(contract.name, async (input: unknown) => {
        host.calls.push({ name: contract.name, input });
        return handlers[contract.name]?.(input);
      });
      return cache.get(contract.name)!;
    },
  };
});

vi.mock("@getpaseo/plugin/client/ui", () => {
  const HtmlFrame = forwardRef((props: Record<string, unknown>, ref) => {
    useImperativeHandle(ref, () => ({ postMessage() {} }));
    return createElement("HtmlFrame", props);
  });
  const Modal = Object.assign(() => { throw new Error("native Modal must not be rendered"); }, { Content: () => { throw new Error("native Modal.Content must not be rendered"); } });
  return {
    Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput",
    copyText: async () => undefined, useToast: () => ({ show() {}, error() {} }), HtmlFrame,
  };
});

const DESIGN = {
  slug: "result-page",
  directory: "/tmp/designs/result-page",
  version: "v1",
  error: null,
  commentsError: null,
  tweakValues: {},
  manifest: { version: 1, title: "结果页改版", kind: "prototype", artboards: [{ id: "default", title: "结果页 · 默认", file: "default.html", width: 1440 }] },
  stages: [{ id: "pages", title: "04 页面", kind: "screens", order: 0 }],
  workflow: { version: 1, state: "drafting", activeBaseline: null, workingVersion: "v1.0", pendingChanges: [], baselines: [], decisions: [], updatedAt: "2026-12-19T00:00:00.000Z" },
  reports: [],
  devAgents: [],
  artboards: [{ id: "default", title: "结果页 · 默认", file: "default.html", width: 1440, height: null, kind: "html", html: "<main data-dc-id='title'>结果页</main>", image: null, error: null, version: "v1", source: "s1" }],
  comments: [{ id: "c-aaaa", number: 1, body: "按钮太小", status: "pending", createdAt: 1, anchor: { artboardId: "default", dcId: "title", path: "body > main", tag: "main", text: "结果页", html: "<main>", rect: { x: 0, y: 0, width: 10, height: 10 } } }],
};

const handlers: Record<string, (input: unknown) => unknown> = {
  "project-notes.canvas.list_designs": () => ({ initialized: true, designs: [{ slug: "result-page", title: "结果页改版", kind: "prototype", artboards: 1, openComments: 1, error: null }], version: "v1" }),
  "project-notes.canvas.get_design_version": () => ({ version: "v1" }),
  "project-notes.canvas.get_design": () => DESIGN,
  "project-notes.canvas.publish_design": () => ({ url: "http://report", version: 1 }),
  "project-notes.canvas.add_comment": () => ({ comment: { ...DESIGN.comments[0], id: "c-bbbb", number: 2 } }),
  "project-notes.canvas.mark_comments_sent": () => ({}),
};

const { getArtboardSource, saveArtboardContent } = await import("../shared/canvas/rpc");
const { MobileCanvasPanel } = await import("../client/canvas/mobile");
const { MobileEditContentDialog } = await import("../client/canvas/mobile-dialogs");
const { MobileCommentDialog, MobilePendingCommentsSheet } = await import("../client/canvas/mobile-comment-dialogs");
const { MobileReport } = await import("../client/canvas/mobile-report");
const { disposePluginQueryClient } = await import("../client/queries/keys");
const t = (key: string, values?: Record<string, string | number>) => values ? `${key}:${JSON.stringify(values)}` : key;
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusDanger"].map(k => [k, "#111111"])) } as never;
const textOf = (renderer: ReactTestRenderer): string => JSON.stringify(renderer.toJSON());
const isPressable = (node: { type: unknown }) => node.type === "Pressable";
const isType = (node: { type: unknown }, type: string) => node.type === type;
const labels = (renderer: ReactTestRenderer): string[] => renderer.root.findAll((node) => typeof node.props.accessibilityLabel === "string" && isPressable(node)).map(node => node.props.accessibilityLabel as string);

const rpc = (async (contract: { name: string }, input: unknown) => {
  host.calls.push({ name: contract.name, input });
  const handler = handlers[contract.name];
  if (!handler) throw new Error(`unexpected ${contract.name}`);
  return handler(input);
}) as never;

const trackedRenderers = new Set<ReactTestRenderer>();

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const renderer of [...trackedRenderers]) {
    trackedRenderers.delete(renderer);
    await act(async () => { renderer.unmount(); });
  }
  disposePluginQueryClient();
});

async function mount(overrides: Record<string, unknown>) {
  host.calls.length = 0;
  host.sent.length = 0;
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(MobileCanvasPanel, { theme, workspaceId: "pn:key:note-00000000-0000-4000-8000-000000000001", initialSlug: "result-page", agentId: "agent-1", sendDisabledReason: null, t, rpc, ...overrides } as never), { unstable_isConcurrent: true } as never);
  });
  trackedRenderers.add(renderer);
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
  return renderer;
}

describe("native mobile canvas viewer", () => {
  it("renders the phone viewer for a live design with one compact top bar, directory and primary action", async () => {
    const renderer = await mount({});
    const tree = textOf(renderer);
    expect(tree).toContain("结果页改版");
    expect(tree).toContain("1/1");
    expect(tree).toContain("directoryCatalog");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["more", "catalog", "comments", "actionConfirmDesign"]));
    // Known initialSlug skips redundant cold-start list_designs directory scan.
    expect(host.calls.find(call => call.name === "project-notes.canvas.list_designs")).toBeUndefined();
    expect(host.calls.find(call => call.name === "project-notes.canvas.get_design")?.input).toMatchObject({ workspaceId: "pn:key:note-00000000-0000-4000-8000-000000000001", slug: "result-page" });
    const more = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "more");
    await act(async () => { more.props.onPress(); });
    expect(labels(renderer)).toEqual(expect.arrayContaining(["menuViewPhone ✓", "menuViewDesktop", "menuHistory", "menuPublish"]));
    const activePhone = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "menuViewPhone ✓");
    expect(Boolean(activePhone.props.disabled)).toBe(false);
    // Floating reading capsule exposes 1-tap mode toggle and zoom − / % / + directly on the artboard.
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-view-mode-toggle")).toHaveLength(1);
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-zoom-out")).toHaveLength(1);
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-zoom-toggle")).toHaveLength(1);
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-zoom-in")).toHaveLength(1);
  });

  it("renders the back button only with an onClose callback and exposes rename in the overflow menu", async () => {
    const onClose = vi.fn();
    const onRenameDesign = vi.fn();
    const plain = await mount({});
    expect(labels(plain)).not.toContain("back");
    await act(async () => plain.unmount());
    const renderer = await mount({ onClose, onRenameDesign });
    expect(labels(renderer)).toContain("back");
    const back = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "back");
    await act(async () => { back.props.onPress(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    const more = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "more");
    await act(async () => { more.props.onPress(); });
    expect(labels(renderer)).toEqual(expect.arrayContaining(["renameDesign"]));
    expect(labels(renderer)).not.toContain("menuOpenStorage");
    const rename = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "renameDesign");
    await act(async () => { rename.props.onPress(); });
    expect(onRenameDesign).toHaveBeenCalledTimes(1);
  });

  it("asks the linked agent to draft a starter placeholder instead of offering confirm as the primary action", async () => {
    const original = handlers["project-notes.canvas.get_design"]!;
    handlers["project-notes.canvas.get_design"] = () => ({
      ...DESIGN,
      comments: [],
      stages: [{ id: "initial", title: "初始", kind: "custom", order: 1 }],
      manifest: { version: 1, title: "新设计稿", kind: "prototype", stages: [{ id: "initial", title: "初始", kind: "custom", order: 1 }], artboards: [{ id: "starter", title: "空白画板", file: "index.html", width: 390, height: 844 }] },
      artboards: [{ ...DESIGN.artboards[0], id: "starter", title: "空白画板", html: '<main data-dc-starter="true">已创建空白设计画板</main>' }],
    });
    try {
      const renderer = await mount({});
      expect(labels(renderer)).toContain("actionAskAgentDraft");
      expect(labels(renderer)).not.toContain("actionConfirmDesign");
      const primary = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "actionAskAgentDraft");
      await act(async () => { primary.props.onPress(); });
      expect(host.sent).toHaveLength(1);
      expect(host.sent[0]).toContain("新设计稿");
      expect(host.sent[0]).toContain("result-page");
      expect(host.sent[0]).toContain('action="submit_review"');
      expect(host.sent[0]).not.toContain("design_submit_review");
      const more = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "more");
      await act(async () => { more.props.onPress(); });
      expect(labels(renderer)).toContain("actionConfirmDesign");
      await act(async () => renderer.unmount());
    } finally {
      handlers["project-notes.canvas.get_design"] = original;
    }
  });

  it("renders confirm, directory and menu as in-container overlays without a native Modal, and confirms the design", async () => {
    const original = handlers["project-notes.canvas.get_design"]!;
    handlers["project-notes.canvas.get_design"] = () => ({ ...DESIGN, comments: [] });
    try {
      const renderer = await mount({});
      expect(renderer.root.findAll(node => isType(node, "Modal"))).toHaveLength(0);
      const confirmButton = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "actionConfirmDesign");
      await act(async () => { confirmButton.props.onPress(); });
      expect(textOf(renderer)).toContain("confirmDesignTitle");
      expect(textOf(renderer)).toContain("confirmDesignBody");
      expect(renderer.root.findAll(node => isType(node, "Modal"))).toHaveLength(0);
      const confirmBackdrop = renderer.root.findAll(node => node.props?.testID === "mobile-overlay-backdrop");
      expect(confirmBackdrop).toHaveLength(1);
      await act(async () => { renderer.root.findAll(node => isPressable(node) && node.props.accessibilityLabel === "cancel")[0]!.props.onPress(); });
      expect(textOf(renderer)).not.toContain("confirmDesignBody");

      const catalog = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "catalog");
      await act(async () => { catalog.props.onPress(); });
      expect(textOf(renderer)).toContain("drawerTitle");
      expect(textOf(renderer)).toContain("catalogOverview");
      expect(renderer.root.findAll(node => isType(node, "Modal"))).toHaveLength(0);
      expect(renderer.root.findAll(node => node.props?.testID === "mobile-overlay-backdrop")).toHaveLength(1);
      await act(async () => { renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "close").props.onPress(); });
      expect(textOf(renderer)).not.toContain("drawerTitle");

      const more = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "more");
      await act(async () => { more.props.onPress(); });
      expect(labels(renderer)).toEqual(expect.arrayContaining(["menuViewPhone ✓", "menuViewDesktop"]));
      expect(renderer.root.findAll(node => isType(node, "Modal"))).toHaveLength(0);
      await act(async () => renderer.unmount());
    } finally {
      handlers["project-notes.canvas.get_design"] = original;
    }
  });

  it("keeps confirm design primary while pending comments, offers direct annotate, and sends pending comments from the sheet", async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const original = handlers["project-notes.canvas.get_design"]!;
    const version = handlers["project-notes.canvas.get_design_version"]!;
    const mark = handlers["project-notes.canvas.mark_comments_sent"]!;
    let sent = false;
    host.sent.length = 0;
    handlers["project-notes.canvas.get_design"] = () => sent ? { ...DESIGN, comments: [] } : DESIGN;
    handlers["project-notes.canvas.get_design_version"] = () => ({ version: sent ? "v2" : "v1" });
    handlers["project-notes.canvas.mark_comments_sent"] = (input) => { sent = true; return mark(input); };
    try {
      const renderer = await mount({});
      // Pending comments no longer displace the unique primary confirm action.
      expect(labels(renderer)).toContain("actionConfirmDesign");
      // The artboard view keeps a direct toggle into annotate mode while comments are pending.
      expect(labels(renderer)).toContain("annotate");
      const toggle = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "annotate");
      await act(async () => { toggle.props.onPress(); });
      expect(textOf(renderer)).toContain("annotateDone");
      const comments = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "comments");
      await act(async () => { comments.props.onPress(); });
      const send = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "send");
      await act(async () => { await send.props.onPress(); await Promise.resolve(); });
      expect(host.sent).toHaveLength(1);
      expect(host.sent[0]).toContain("按钮太小");
      expect(host.calls.some(call => call.name === "project-notes.canvas.mark_comments_sent")).toBe(true);
      await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
      expect(labels(renderer)).toContain("actionConfirmDesign");
      await act(async () => renderer.unmount());
    } finally {
      handlers["project-notes.canvas.get_design"] = original;
      handlers["project-notes.canvas.get_design_version"] = version;
      handlers["project-notes.canvas.mark_comments_sent"] = mark;
    }
  });

  it("pins the comment input to the top of the screen so the iOS keyboard cannot cover it", async () => {
    const original = handlers["project-notes.canvas.get_design"]!;
    handlers["project-notes.canvas.get_design"] = () => ({ ...DESIGN, comments: [] });
    let renderer!: ReactTestRenderer;
    try {
      renderer = await mount({});
      const annotate = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "annotate");
    await act(async () => { annotate.props.onPress(); });
    const frame = renderer.root.find(node => isType(node, "HtmlFrame"));
    await act(async () => {
      frame.props.onMessage({
        mark: "design-canvas/1",
        type: "pick",
        picked: { dcId: "title", path: "body > main", tag: "main", text: "", html: "<main>", rect: { x: 0, y: 0, width: 10, height: 10 } },
        viewport: { x: 0, y: 0, width: 10, height: 10 },
      });
    });
    const position = renderer.root.find(node => node.props?.testID === "mobile-overlay-top");
    expect(position.props.style).toMatchObject({ justifyContent: "flex-start", paddingTop: 52, paddingHorizontal: 14, top: 0, right: 0, bottom: 0, left: 0 });
    const cards = renderer.root.findAll(node => isType(node, "View") && node.props.style?.maxHeight === 340);
    expect(cards).toHaveLength(1);
    expect(cards[0]!.props.style.borderRadius).toBe(16);
    expect(renderer.root.findAll(node => node.props.style?.maxHeight === "52%")).toHaveLength(0);
    const input = renderer.root.find(node => isType(node, "TextInput") && node.props.accessibilityLabel === "commentPlaceholder");
    expect(input.props.style).toMatchObject({ minHeight: 76, maxHeight: 120 });
    expect(textOf(renderer)).toContain("newComment");
    expect(textOf(renderer)).toContain("selectedArea");
    expect(textOf(renderer)).not.toContain("body > main");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["cancel", "addComment"]));
    } finally {
      handlers["project-notes.canvas.get_design"] = original;
      if (renderer) await act(async () => renderer.unmount());
    }
  });

  it("keeps the page number complete in the bottom catalog slot instead of a long stage title", async () => {
    const renderer = await mount({});
    expect(labels(renderer)).toContain("artboardPrev");
    expect(textOf(renderer)).toContain("1/1");
    expect(textOf(renderer)).toContain("directoryCatalog");
    expect(textOf(renderer)).not.toContain("04 页面 · 1/1");
  });

  it("folds the bottom safe area into the bottom bar and leaves no empty placeholder", async () => {
    const renderer = await mount({});
    const safeAreas = renderer.root.findAll(node => isType(node, "SafeAreaView"));
    expect(safeAreas).toHaveLength(1);
    expect(safeAreas[0]!.findAll(node => isPressable(node) && node.props.accessibilityLabel === "catalog").length).toBeGreaterThan(0);
    await act(async () => renderer.unmount());
  });

  it("gives the paging arrows a 44px touch target and drops the catalog word on a 390px viewport", async () => {
    const renderer = await mount({});
    for (const label of ["artboardPrev", "artboardNext"]) {
      const arrow = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === label);
      expect(arrow.props.hitSlop).toBeUndefined();
      expect(arrow.props.style).toMatchObject({ width: 44, height: 44 });
    }
    const layout = renderer.root.find(node => typeof node.props.onLayout === "function");
    await act(async () => { layout.props.onLayout({ nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 700 } } }); });
    const tree = textOf(renderer);
    expect(tree).toContain("1/1");
    expect(tree).not.toContain("directoryCatalog");
    await act(async () => renderer.unmount());
  });

  it("places the annotate-off hint in the layout flow instead of a hardcoded bottom offset", async () => {
    const original = handlers["project-notes.canvas.get_design"]!;
    handlers["project-notes.canvas.get_design"] = () => ({ ...DESIGN, comments: [] });
    try {
      const renderer = await mount({});
      await act(async () => { renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "annotate").props.onPress(); });
      expect(textOf(renderer)).toContain("annotateDone");
      await act(async () => { renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "annotate").props.onPress(); });
      expect(textOf(renderer)).toContain("annotateOffHint");
      const fixedBottom = renderer.root.findAll(node => {
        const style = node.props?.style;
        return style !== null && typeof style === "object" && !Array.isArray(style) && style.bottom === 84;
      });
      expect(fixedBottom).toHaveLength(0);
      await act(async () => renderer.unmount());
    } finally {
      handlers["project-notes.canvas.get_design"] = original;
    }
  });

  it("lets an HTML report scroll instead of clipping it at a fixed height", async () => {
    const meta = { id: "r-html", title: "HTML 报告", kind: "research", format: "html", file: "reports/a.html", createdBy: "agent", createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z" };
    let renderer!: ReactTestRenderer;
    try {
      await act(async () => {
        renderer = create(createElement(MobileReport as never, {
          theme, meta, artboards: [],
          load: async () => ({ meta, html: "<article><h1>长报告</h1></article>" }),
          t,
        }));
      });
      await act(async () => { await Promise.resolve(); });
      const frame = renderer.root.find(node => isType(node, "HtmlFrame"));
      expect(frame.props.scrollEnabled).not.toBe(false);
      expect(renderer.root.findAll(node => isType(node, "ScrollView")).length).toBeGreaterThan(0);
    } finally {
      if (renderer) await act(async () => renderer.unmount());
    }
  });

  it("gives a reflowing artboard an explicit frame height fallback so narrow web pages never render blank", async () => {
    const { PageCanvas } = await import("../client/canvas/mobile-page-canvas");
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(PageCanvas as never, {
        artboard: { id: "flow", title: "流程", file: "flow.html", width: 1440, height: null, kind: "html", html: "<main>结果页</main>", image: null, error: null, version: "v1", source: "s1" },
        html: "<main>结果页</main>",
        viewport: { width: 390, height: 700 },
        viewMode: "phone",
        measuredHeight: undefined,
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
        colors: theme,
        size: { meta: 12, small: 13, body: 14, title: 16, lg: 18 },
        labels: { pageMissing: "missing", retry: "retry", annotateHint: "hint", commentPin: String },
      } as never));
    });
    const frame = renderer.root.find(node => isType(node, "HtmlFrame"));
    expect(frame.props.height).toBe(700);
    const sized = renderer.root.findAll(node => isType(node, "View") && node.props.style?.width === 390 && node.props.style?.height === 700);
    expect(sized.length).toBeGreaterThan(0);
    await act(async () => renderer.unmount());
  });

  it("keeps comments readable but disables sending for a snapshot design and says why", async () => {
    const renderer = await mount({ workspaceId: "pn:snap:note-00000000-0000-4000-8000-000000000009", agentId: null, sendDisabledReason: "这是归档快照，无法发送评论" });
    expect(labels(renderer)).toEqual(expect.arrayContaining(["actionShare"]));
    const comments = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "comments");
    await act(async () => { comments.props.onPress(); });
    const send = renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "send");
    expect(send.length).toBeGreaterThan(0);
    expect(send[0]!.props.disabled).toBe(true);
    expect(textOf(renderer)).toContain("这是归档快照，无法发送评论");
  });

  it("submits a comment in place without reloading the design or remounting the artboard frame", async () => {
    const original = handlers["project-notes.canvas.get_design"]!;
    let getDesignCalls = 0;
    handlers["project-notes.canvas.get_design"] = () => {
      getDesignCalls += 1;
      return { ...DESIGN, comments: [] };
    };
    let renderer!: ReactTestRenderer;
    try {
      renderer = await mount({});
      expect(getDesignCalls).toBe(1);
      await act(async () => {
        renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "annotate").props.onPress();
      });
      const frameBefore = renderer.root.find(node => isType(node, "HtmlFrame"));
      await act(async () => {
        frameBefore.props.onMessage({
          mark: "design-canvas/1",
          type: "pick",
          picked: { dcId: "title", path: "body > main", tag: "main", text: "标题", html: "<main>", rect: { x: 0, y: 0, width: 10, height: 10 } },
          viewport: { x: 0, y: 0, width: 10, height: 10 },
        });
      });
      const input = renderer.root.find(node => isType(node, "TextInput") && node.props.accessibilityLabel === "commentPlaceholder");
      await act(async () => { input.props.onChangeText("二级页间距调整"); });
      const submit = renderer.root.find(node => isPressable(node) && node.props.accessibilityLabel === "addComment");
      await act(async () => { await submit.props.onPress(); });
      expect(host.calls.some(call => call.name === "project-notes.canvas.add_comment")).toBe(true);
      expect(getDesignCalls).toBe(1);
      expect(textOf(renderer)).toContain("pendingSlot");
    } finally {
      handlers["project-notes.canvas.get_design"] = original;
      if (renderer) await act(async () => renderer.unmount());
    }
  });

  it("hides the TopBar more button while loading/error/empty and never pops a stale menu once data loads", async () => {
    const originalList = handlers["project-notes.canvas.list_designs"]!;
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    handlers["project-notes.canvas.list_designs"] = () => ({ initialized: true, designs: [], version: "v1" });
    handlers["project-notes.canvas.get_design"] = () => { throw new Error("boom"); };
    try {
      // Empty state: !showChrome -> TopBar omits `more` button.
      const emptyRenderer = await mount({ initialSlug: null });
      expect(labels(emptyRenderer)).not.toContain("more");
      await act(async () => emptyRenderer.unmount());

      // Error state: !showChrome -> TopBar omits `more` button.
      const errorRenderer = await mount({ initialSlug: "result-page" });
      expect(labels(errorRenderer)).not.toContain("more");
      await act(async () => errorRenderer.unmount());
    } finally {
      handlers["project-notes.canvas.list_designs"] = originalList;
      handlers["project-notes.canvas.get_design"] = originalGet;
    }
  });

  it("disables Add another comment when activeBoard is null and preserves the selected review tab across openTotal polling updates", async () => {
    const comments = [
      DESIGN.comments[0]!,
      { ...DESIGN.comments[0]!, id: "c-sent", number: 2, body: "已发送意见", status: "sent" as const },
      { ...DESIGN.comments[0]!, id: "c-res", number: 3, body: "已解决意见", status: "resolved" as const },
    ];
    const onAddAnother = vi.fn();
    const sheetEl = (props: Record<string, unknown>) =>
      createElement(MobilePendingCommentsSheet as never, {
        open: true,
        theme,
        t,
        pendingComments: comments.filter((c) => c.status === "pending"),
        allComments: comments,
        artboards: DESIGN.artboards,
        activeBoard: null,
        openTotal: 1,
        agentId: "agent-1",
        sendDisabledReason: null,
        isReadOnly: false,
        sending: false,
        error: null,
        onClose: () => undefined,
        onLocate: () => undefined,
        onAddAnother,
        onSend: () => undefined,
        ...props,
      });

    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(sheetEl({})); });
    trackedRenderers.add(renderer);

    // When activeBoard is null (Overview/Report mode), Add another comment is disabled & dimmed.
    const addBtn = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "addAnotherComment");
    expect(addBtn.props.disabled).toBe(true);
    expect(addBtn.props.style).toMatchObject({ opacity: 0.5 });

    // Switch to the Resolved tab; background polling changing openTotal must NOT reset the tab back to Pending.
    const resolvedTab = renderer.root.find((node) => node.props?.testID === "mobile-review-tab-resolved");
    await act(async () => { resolvedTab.props.onPress(); });
    expect(renderer.root.find((node) => node.props?.testID === "mobile-review-tab-resolved").props.accessibilityState).toEqual({ selected: true });

    await act(async () => { renderer.update(sheetEl({ openTotal: 2 })); });
    expect(renderer.root.find((node) => node.props?.testID === "mobile-review-tab-resolved").props.accessibilityState).toEqual({ selected: true });
    expect(textOf(renderer)).toContain("已解决意见");

    // Closing and reopening re-initializes the default tab to pending when openTotal > 0.
    await act(async () => { renderer.update(sheetEl({ open: false, openTotal: 2 })); });
    await act(async () => { renderer.update(sheetEl({ open: true, openTotal: 2 })); });
    expect(renderer.root.find((node) => node.props?.testID === "mobile-review-tab-pending").props.accessibilityState).toEqual({ selected: true });
  });

  it("scrolls MobileCommentDialog body, pins action buttons in overlay footer, and requires 2-tap inline confirmation before delete", async () => {
    const onDelete = vi.fn();
    const onUpdate = vi.fn(async () => true);
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(MobileCommentDialog as never, {
          theme,
          t,
          comment: { ...DESIGN.comments[0]!, body: "很长的批注内容".repeat(40) },
          readOnly: false,
          busy: false,
          error: null,
          onUpdate,
          onDelete,
          onClose: () => undefined,
        }),
      );
    });
    trackedRenderers.add(renderer);

    // Body is wrapped in a ScrollView so long text never clips action buttons off the bottom.
    expect(renderer.root.findAll((node) => isType(node, "ScrollView")).length).toBeGreaterThan(0);

    // First tap on Delete enters inline confirmation without calling onDelete or opening a nested Modal.
    const deleteBtn = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "delete");
    await act(async () => { deleteBtn.props.onPress(); });
    expect(onDelete).not.toHaveBeenCalled();
    expect(renderer.root.findAll((node) => isType(node, "Modal"))).toHaveLength(0);

    // Cancel returns to normal read actions.
    const cancelBtn = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "cancel");
    await act(async () => { cancelBtn.props.onPress(); });
    expect(labels(renderer)).toContain("delete");

    // Second tap on Confirm delete actually deletes the comment.
    await act(async () => {
      renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "delete").props.onPress();
    });
    const confirmDel = renderer.root.find((node) => node.props?.testID === "mobile-comment-delete-confirm");
    await act(async () => { confirmDel.props.onPress(); });
    expect(onDelete).toHaveBeenCalledWith("c-aaaa");
  });

  it("renders a dismissible publishError banner when publishing fails", async () => {
    const original = handlers["project-notes.canvas.publish_design"]!;
    handlers["project-notes.canvas.publish_design"] = () => { throw new Error("disk full"); };
    try {
      const renderer = await mount({});
      const more = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "more");
      await act(async () => { more.props.onPress(); });
      const publish = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "menuPublish");
      await act(async () => { await publish.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });

      expect(renderer.root.findAll((node) => node.props?.testID === "mobile-publish-error")).toHaveLength(1);
      expect(textOf(renderer)).toContain("disk full");

      const dismiss = renderer.root.find((node) => node.props?.testID === "mobile-publish-error-dismiss");
      await act(async () => { dismiss.props.onPress(); });
      expect(renderer.root.findAll((node) => node.props?.testID === "mobile-publish-error")).toHaveLength(0);
    } finally {
      handlers["project-notes.canvas.publish_design"] = original;
    }
  });

  it("shows topbar current version + branch + dirty dot and runs save/fork/switch/setPrimary from MobileHistoryDialog", async () => {
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    const versionNodes = [
      { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaaaaa", approved: false, createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbbbbb", approved: true, createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2-alt", label: "v2-alt", parentId: "v1", branch: "alt-mobile", snapshotRef: "versions/v2-alt", fingerprint: "ccccccc", approved: false, createdAt: "2026-12-19T12:00:00.000Z", createdBy: "user" as const },
    ];
    let currentWorkflow = { ...DESIGN.workflow, versions: versionNodes, currentVersionId: "v2-alt", primaryVersionId: "v1" };
    let dirty = true;
    handlers["project-notes.canvas.get_design"] = () => ({ ...DESIGN, workflow: currentWorkflow, isDirty: dirty });
    handlers["project-notes.canvas.save_version"] = () => {
      const saved = { id: "v3-alt", label: "v3-alt", parentId: "v2-alt", branch: "alt-mobile", snapshotRef: "versions/v3-alt", fingerprint: "ddddddd", approved: false, createdAt: "2026-12-20T10:00:00.000Z", createdBy: "user" as const };
      currentWorkflow = { ...currentWorkflow, versions: [...currentWorkflow.versions, saved], currentVersionId: saved.id };
      dirty = false;
      return { versionNode: saved, workflow: currentWorkflow };
    };
    handlers["project-notes.canvas.fork_version"] = (input) => {
      const req = input as { fromVersionId?: string; branch: string };
      const forked = { id: "v4-exp", label: "v4-exp", parentId: req.fromVersionId ?? "v2-alt", branch: req.branch, snapshotRef: "versions/v4-exp", fingerprint: "eeeeeee", approved: false, createdAt: "2026-12-20T11:00:00.000Z", createdBy: "user" as const };
      currentWorkflow = { ...currentWorkflow, versions: [...currentWorkflow.versions, forked], currentVersionId: forked.id };
      return { versionNode: forked, workflow: currentWorkflow };
    };
    handlers["project-notes.canvas.switch_version"] = (input) => {
      const req = input as { versionId: string };
      const active = currentWorkflow.versions.find(v => v.id === req.versionId)!;
      currentWorkflow = { ...currentWorkflow, currentVersionId: active.id };
      return { activeVersion: active, autoSavedVersion: null, workflow: currentWorkflow };
    };
    handlers["project-notes.canvas.set_primary_version"] = (input) => {
      const req = input as { versionId: string };
      currentWorkflow = { ...currentWorkflow, primaryVersionId: req.versionId };
      return { primaryVersionId: req.versionId, workflow: currentWorkflow };
    };
    try {
      const renderer = await mount({});
      const pill = renderer.root.find(n => n.props?.testID === "mobile-topbar-version-pill");
      expect(textOf(renderer)).toContain("v2-alt (alt-mobile)");
      expect(renderer.root.findAll(n => n.props?.testID === "mobile-version-dirty-dot")).toHaveLength(1);

      // Open version tree dialog via topbar pill
      await act(async () => { pill.props.onPress(); });
      expect(renderer.root.findAll(n => n.props?.testID === "mobile-version-tree")).toHaveLength(1);
      expect(textOf(renderer)).toContain("↳");
      expect(textOf(renderer)).toContain("versionDirty");

      // Quick save current version
      const saveBtn = renderer.root.find(n => n.props?.testID === "mobile-version-save-btn");
      await act(async () => { await saveBtn.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.some(c => c.name === "project-notes.canvas.save_version")).toBe(true);

      // Create new branch inline (fontSize >= 16 to avoid iOS zoom)
      const forkToggle = renderer.root.find(n => n.props?.testID === "mobile-version-fork-toggle");
      await act(async () => { forkToggle.props.onPress(); });
      const branchInput = renderer.root.find(n => n.props?.testID === "mobile-version-branch-input");
      expect(branchInput.props.style.fontSize).toBeGreaterThanOrEqual(16);
      await act(async () => { branchInput.props.onChangeText("alt-compact"); });
      const branchSubmit = renderer.root.find(n => n.props?.testID === "mobile-version-branch-submit");
      await act(async () => { await branchSubmit.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.find(c => c.name === "project-notes.canvas.fork_version")?.input).toMatchObject({ branch: "alt-compact" });

      // Re-open history: switch to v1 and set v2 as primary
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-topbar-version-pill").props.onPress(); });
      const setPrimaryV2 = renderer.root.find(n => n.props?.testID === "mobile-version-primary-v2");
      await act(async () => { await setPrimaryV2.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.find(c => c.name === "project-notes.canvas.set_primary_version")?.input).toMatchObject({ versionId: "v2" });

      const switchV1 = renderer.root.find(n => n.props?.testID === "mobile-version-switch-v1");
      await act(async () => { await switchV1.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.find(c => c.name === "project-notes.canvas.switch_version")?.input).toMatchObject({ versionId: "v1" });
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
      delete handlers["project-notes.canvas.save_version"];
      delete handlers["project-notes.canvas.fork_version"];
      delete handlers["project-notes.canvas.switch_version"];
      delete handlers["project-notes.canvas.set_primary_version"];
    }
  });

  it("supports mobile manual add artboard dialog (390px/1440px presets) and archive/unarchive toggle in overflow menu", async () => {
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    let artboards = [...DESIGN.artboards];
    handlers["project-notes.canvas.get_design"] = () => ({ ...DESIGN, artboards });
    handlers["project-notes.canvas.add_manual_artboard"] = (input) => {
      const req = input as { title: string; layout?: "flow" | "fixed" };
      const added = { ...DESIGN.artboards[0]!, id: "board-2", title: req.title, file: "board-2.html", width: req.layout === "fixed" ? 390 : 1440 };
      artboards = [...artboards, added];
      return { artboard: added, version: "v2" };
    };
    const onToggleArchive = vi.fn(async () => undefined);
    try {
      const renderer = await mount({ isArchived: false, onToggleArchive });
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      expect(labels(renderer)).toEqual(expect.arrayContaining(["mobileAddArtboard", "menuArchive"]));

      // Open Add Artboard dialog, select 1440px desktop preset and submit
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "mobileAddArtboard").props.onPress(); });
      const titleInput = renderer.root.find(n => n.props?.testID === "mobile-add-artboard-title");
      expect(titleInput.props.style.fontSize).toBeGreaterThanOrEqual(16);
      await act(async () => { titleInput.props.onChangeText("详情页"); });
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-add-artboard-preset-desktop").props.onPress(); });
      await act(async () => { await renderer.root.find(n => n.props?.testID === "mobile-add-artboard-submit").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.find(c => c.name === "project-notes.canvas.add_manual_artboard")?.input).toMatchObject({ title: "详情页", layout: "flow" });

      // Trigger archive from More menu
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      await act(async () => { await renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "menuArchive").props.onPress(); });
      expect(onToggleArchive).toHaveBeenCalledTimes(1);

      // Archived read-only design hides mobileAddArtboard but keeps menuUnarchive enabled
      const archivedRenderer = await mount({ readOnly: true, isArchived: true, onToggleArchive });
      await act(async () => { archivedRenderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      expect(labels(archivedRenderer)).not.toContain("mobileAddArtboard");
      expect(labels(archivedRenderer)).toContain("menuUnarchive");
      await act(async () => { await archivedRenderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "menuUnarchive").props.onPress(); });
      expect(onToggleArchive).toHaveBeenCalledTimes(2);
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
      delete handlers["project-notes.canvas.add_manual_artboard"];
    }
  });

  it("splits baseReadOnly vs effectiveReadOnly on snapshot preview, enforces 390px topbar layout + 44px hitSlop, resets annotate on readOnly, and locks double-tap writes (Beta-P1-1/2/3 & P2-2)", async () => {
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    const versionNodes = [
      { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaaaaa", approved: false, createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbbbbb", approved: false, createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
    ];
    let resolveSave!: () => void;
    let saveCalls = 0;
    handlers["project-notes.canvas.get_design"] = () => ({
      ...DESIGN,
      comments: [],
      workflow: { ...DESIGN.workflow, state: "in_review", versions: versionNodes, currentVersionId: "v2", primaryVersionId: "v2" },
    });
    handlers["project-notes.canvas.save_version"] = () => {
      saveCalls += 1;
      return new Promise((resolve) => {
        resolveSave = () => resolve({
          versionNode: { id: "v3", label: "v3", parentId: "v2", branch: "main", snapshotRef: "versions/v3", fingerprint: "ccccccc", approved: false, createdAt: "2026-12-20T10:00:00.000Z", createdBy: "user" as const },
          workflow: { ...DESIGN.workflow, state: "in_review", versions: versionNodes, currentVersionId: "v2", primaryVersionId: "v2" },
        });
      });
    };
    handlers["project-notes.canvas.switch_version"] = () => ({
      activeVersion: versionNodes[0]!,
      workflow: { ...DESIGN.workflow, state: "in_review", versions: versionNodes, currentVersionId: "v1", primaryVersionId: "v2" },
    });

    try {
      const renderer = await mount({});

      // Beta-P1-3: 390px topbar overflow containment, title minWidth >= 72, version pill maxWidth <= 84 + flexShrink: 1 + 44px hitSlop
      const versionPill = renderer.root.find(n => n.props?.testID === "mobile-topbar-version-pill");
      expect(versionPill.props.style).toMatchObject({ maxWidth: 84, flexShrink: 1, minHeight: 24 });
      expect(versionPill.props.hitSlop).toEqual({ top: 10, bottom: 10, left: 4, right: 4 });
      const titleNode = renderer.root.find(n => isType(n, "Text") && n.props.children === "结果页改版");
      expect(titleNode.props.style).toMatchObject({ minWidth: 72, flexShrink: 1 });
      const middleContainer = titleNode.parent!;
      expect(middleContainer.props.style).toMatchObject({ overflow: "hidden", minWidth: 0, flex: 1 });

      // Beta-P2-2: Synchronous double-tap mutex lock prevents duplicate save_version writes
      await act(async () => { versionPill.props.onPress(); });
      const saveBtn = renderer.root.find(n => n.props?.testID === "mobile-version-save-btn");
      await act(async () => {
        saveBtn.props.onPress();
        saveBtn.props.onPress();
      });
      expect(saveCalls).toBe(1);
      await act(async () => { resolveSave(); await Promise.resolve(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });

      // Beta-P1-1 & P1-2: Enable annotate mode on artboard, then preview historical snapshot v1
      const closeHistory = renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "close");
      await act(async () => { closeHistory.props.onPress(); });
      const startReading = renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "mobileStartReading");
      await act(async () => { startReading.props.onPress(); });
      const annotateBtn = renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "annotate");
      await act(async () => { annotateBtn.props.onPress(); });
      expect(textOf(renderer)).toContain("annotateHint");

      // Enter historical version v1 preview
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-topbar-version-pill").props.onPress(); });
      const v1Node = renderer.root.find(n => n.props?.testID === "mobile-version-node-v1");
      await act(async () => { v1Node.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });

      // P1-1: Topbar must NOT mislabel live snapshot preview as statusArchived
      expect(textOf(renderer)).not.toContain("statusArchived");
      expect(textOf(renderer)).toContain("statusInReview");

      // P1-2: Annotate mode is immediately reset and runtime picked message is blocked in snapshot readOnly mode
      expect(textOf(renderer)).not.toContain("annotateHint");
      const frame = renderer.root.find(n => isType(n, "HtmlFrame"));
      await act(async () => {
        frame.props.onMessage?.({
          __dc: "design-canvas-v1",
          type: "picked",
          dcId: "title",
          path: "body > main",
          tag: "main",
          text: "结果页",
          html: "<main>",
          rect: { x: 0, y: 0, width: 10, height: 10 },
        });
      });
      expect(renderer.root.findAll(n => n.props?.testID === "mobile-draft-submit")).toHaveLength(0);
      expect(host.calls.filter(c => c.name === "project-notes.canvas.add_comment")).toHaveLength(0);

      // P1-1: Re-opening MobileHistoryDialog while viewing snapshot v1 disables save-version, but keeps switch/setPrimary/new-branch active
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-topbar-version-pill").props.onPress(); });
      const saveWhileSnapshot = renderer.root.find(n => n.props?.testID === "mobile-version-save-btn");
      expect(saveWhileSnapshot.props.disabled).toBe(true);
      await act(async () => { saveWhileSnapshot.props.onPress(); });
      expect(saveCalls).toBe(1);

      const forkWhileSnapshot = renderer.root.find(n => n.props?.testID === "mobile-version-fork-toggle");
      expect(forkWhileSnapshot.props.disabled).toBe(false);
      const switchV1WhileSnapshot = renderer.root.find(n => n.props?.testID === "mobile-version-switch-v1");
      expect(switchV1WhileSnapshot.props.disabled).toBe(false);
      await act(async () => { await switchV1WhileSnapshot.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.some(c => c.name === "project-notes.canvas.switch_version")).toBe(true);
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
      delete handlers["project-notes.canvas.save_version"];
      delete handlers["project-notes.canvas.switch_version"];
    }
  });

  it("blocks sending pending comments to a live agent when the mobile design is archived/readOnly or previewing a historical snapshot (P1-2)", async () => {
    const renderer = await mount({ readOnly: true, isArchived: true, agentId: "agent-1", sendDisabledReason: null });
    const comments = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "comments");
    await act(async () => { comments.props.onPress(); });
    const send = renderer.root.find((node) => isPressable(node) && node.props.accessibilityLabel === "send");
    expect(send.props.disabled).toBe(true);
    await act(async () => { send.props.onPress(); });
    expect(host.sent).toHaveLength(0);
    expect(host.calls.filter(c => c.name === "project-notes.canvas.mark_comments_sent")).toHaveLength(0);
    await act(async () => renderer.unmount());

    // Historical snapshot preview on a live design with pending comments and an active agent must also block sending
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    const versionNodes = [
      { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaaaaa", approved: false, createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbbbbb", approved: false, createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
    ];
    handlers["project-notes.canvas.get_design"] = () => ({
      ...DESIGN,
      workflow: { ...DESIGN.workflow, state: "in_review", versions: versionNodes, currentVersionId: "v2", primaryVersionId: "v2" },
    });
    try {
      const liveSnap = await mount({ agentId: "agent-1", sendDisabledReason: null });
      await act(async () => { liveSnap.root.find(n => n.props?.testID === "mobile-topbar-version-pill").props.onPress(); });
      await act(async () => { liveSnap.root.find(n => n.props?.testID === "mobile-version-node-v1").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      await act(async () => { liveSnap.root.find(n => isPressable(n) && n.props.accessibilityLabel === "comments").props.onPress(); });
      const snapSend = liveSnap.root.find(n => isPressable(n) && n.props.accessibilityLabel === "send");
      expect(snapSend.props.disabled).toBe(true);
      await act(async () => { snapSend.props.onPress(); });
      expect(host.sent).toHaveLength(0);
      expect(host.calls.filter(c => c.name === "project-notes.canvas.mark_comments_sent")).toHaveLength(0);
      await act(async () => liveSnap.unmount());
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
    }
  });

  it("saves a mobile version with an optional note and forks directly from a non-current historical node v1", async () => {
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    const versionNodes = [
      { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaaaaa", approved: false, createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbbbbb", approved: true, createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2-alt", label: "v2-alt", parentId: "v1", branch: "alt-mobile", snapshotRef: "versions/v2-alt", fingerprint: "ccccccc", approved: false, createdAt: "2026-12-19T12:00:00.000Z", createdBy: "user" as const },
    ];
    let currentWorkflow = { ...DESIGN.workflow, versions: versionNodes, currentVersionId: "v2-alt", primaryVersionId: "v2" };
    handlers["project-notes.canvas.get_design"] = () => ({ ...DESIGN, workflow: currentWorkflow, isDirty: true });
    handlers["project-notes.canvas.save_version"] = (input) => {
      const req = input as { note?: string };
      const saved = { id: "v3-alt", label: "v3-alt", parentId: "v2-alt", branch: "alt-mobile", snapshotRef: "versions/v3-alt", fingerprint: "ddddddd", approved: false, note: req.note, createdAt: "2026-12-20T10:00:00.000Z", createdBy: "user" as const };
      currentWorkflow = { ...currentWorkflow, versions: [...currentWorkflow.versions, saved], currentVersionId: saved.id };
      return { versionNode: saved, workflow: currentWorkflow };
    };
    handlers["project-notes.canvas.fork_version"] = (input) => {
      const req = input as { fromVersionId?: string; branch: string };
      const forked = { id: "v1-exp", label: "v1-exp", parentId: req.fromVersionId ?? "v2-alt", branch: req.branch, snapshotRef: "versions/v1-exp", fingerprint: "eeeeeee", approved: false, createdAt: "2026-12-20T11:00:00.000Z", createdBy: "user" as const };
      currentWorkflow = { ...currentWorkflow, versions: [...currentWorkflow.versions, forked], currentVersionId: forked.id };
      return { versionNode: forked, workflow: currentWorkflow };
    };
    try {
      const renderer = await mount({});
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-topbar-version-pill").props.onPress(); });

      // Save version with optional note (fontSize >= 16 to avoid iOS zoom)
      const noteInput = renderer.root.find(n => n.props?.testID === "mobile-version-note-input");
      expect(noteInput.props.style.fontSize).toBeGreaterThanOrEqual(16);
      await act(async () => { noteInput.props.onChangeText("补充手机端详情排版"); });
      const saveBtn = renderer.root.find(n => n.props?.testID === "mobile-version-save-btn");
      await act(async () => { await saveBtn.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.find(c => c.name === "project-notes.canvas.save_version")?.input).toMatchObject({
        note: "补充手机端详情排版",
      });

      // Fork directly from non-current historical node v1 (not currentVersionId v3-alt)
      const forkV1Btn = renderer.root.find(n => n.props?.testID === "mobile-version-fork-v1");
      await act(async () => { forkV1Btn.props.onPress(); });
      expect(textOf(renderer)).toContain(JSON.stringify('mobileForkFromLabel:{"version":"v1"}'));
      const branchInput = renderer.root.find(n => n.props?.testID === "mobile-version-branch-input");
      expect(branchInput.props.style.fontSize).toBeGreaterThanOrEqual(16);
      await act(async () => { branchInput.props.onChangeText("exp-from-v1"); });
      const branchSubmit = renderer.root.find(n => n.props?.testID === "mobile-version-branch-submit");
      await act(async () => { await branchSubmit.props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.find(c => c.name === "project-notes.canvas.fork_version")?.input).toMatchObject({
        fromVersionId: "v1",
        branch: "exp-from-v1",
      });
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
      delete handlers["project-notes.canvas.save_version"];
      delete handlers["project-notes.canvas.fork_version"];
    }
  });

  it("edits mobile artboard structured content blocks via saveArtboardContent and hides the action when readOnly", async () => {
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    handlers["project-notes.canvas.get_design"] = () => ({
      ...DESIGN,
      artboards: [{
        ...DESIGN.artboards[0]!,
        html: "<main><h1>结果页 · 默认</h1><p data-dc-id='board-description'>旧说明</p><section><h2>旧区块</h2><p>旧正文</p></section></main>",
      }],
    });
    handlers[saveArtboardContent.name] = (input) => {
      const req = input as { artboardId: string; title?: string };
      return {
        artboard: { ...DESIGN.artboards[0]!, id: req.artboardId, title: req.title ?? DESIGN.artboards[0]!.title },
        html: "<main><h1>新版结果页</h1></main>",
      };
    };
    try {
      const renderer = await mount({});
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      expect(labels(renderer)).toContain("editArtboardContent");
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "editArtboardContent").props.onPress(); });

      const titleInput = renderer.root.find(n => n.props?.testID === "mobile-edit-content-title");
      const subInput = renderer.root.find(n => n.props?.testID === "mobile-edit-content-subtitle");
      const heading0 = renderer.root.find(n => n.props?.testID === "mobile-edit-content-block-heading-0");
      const body0 = renderer.root.find(n => n.props?.testID === "mobile-edit-content-block-body-0");
      expect(titleInput.props.style.fontSize).toBeGreaterThanOrEqual(16);
      expect(subInput.props.style.fontSize).toBeGreaterThanOrEqual(16);
      expect(heading0.props.style.fontSize).toBeGreaterThanOrEqual(16);
      expect(body0.props.style.fontSize).toBeGreaterThanOrEqual(16);

      await act(async () => { titleInput.props.onChangeText("新版结果页"); });
      await act(async () => { subInput.props.onChangeText("核心进度说明"); });
      await act(async () => { heading0.props.onChangeText("关键指标"); });
      await act(async () => { body0.props.onChangeText("展示完成率与耗时"); });
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-edit-content-add-block").props.onPress(); });
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-edit-content-block-heading-1").props.onChangeText("下一步"); });
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-edit-content-block-body-1").props.onChangeText("支持一键导出"); });
      await act(async () => { await renderer.root.find(n => n.props?.testID === "mobile-edit-content-submit").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });

      expect(host.calls.find(c => c.name === saveArtboardContent.name)?.input).toMatchObject({
        slug: "result-page",
        artboardId: "default",
        mode: "blocks",
        title: "新版结果页",
        subtitle: "核心进度说明",
        blocks: [
          { heading: "关键指标", body: "展示完成率与耗时" },
          { heading: "下一步", body: "支持一键导出" },
        ],
      });

      // Read-only design hides editArtboardContent from overflow menu
      const roRenderer = await mount({ readOnly: true });
      await act(async () => { roRenderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      expect(labels(roRenderer)).not.toContain("editArtboardContent");
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
      delete handlers[saveArtboardContent.name];
    }
  });

  it("renders read-only project/task pills in mobile overview and keeps standalone/blank no-agent primary CTAs error-free", async () => {
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    try {
      // 1. Mobile overview shows read-only project & linked task pills
      handlers["project-notes.canvas.get_design"] = () => ({
        ...DESIGN,
        comments: [],
        workflow: { ...DESIGN.workflow, state: "in_review" },
      });
      const overviewRenderer = await mount({ poolName: "核心体验", taskLabels: ["登录页改版", "支付闭环"] });
      expect(overviewRenderer.root.findAll(n => n.props?.testID === "mobile-overview-meta-pills")).toHaveLength(1);
      const overviewText = textOf(overviewRenderer);
      expect(overviewText).toContain("核心体验");
      expect(overviewText).toContain("登录页改版");
      expect(overviewText).toContain("支付闭环");
      await act(async () => overviewRenderer.unmount());

      // 2. Standalone blank starter design with no agent -> primary CTA is addArtboardAction (not actionAskAgentDraft)
      handlers["project-notes.canvas.get_design"] = () => ({
        ...DESIGN,
        comments: [],
        workflow: { ...DESIGN.workflow, state: "drafting" },
        artboards: [{ ...DESIGN.artboards[0]!, id: "starter", title: "空白画板", html: '<main data-dc-starter="true">空白</main>' }],
      });
      const blankRenderer = await mount({ workspaceId: "pn:key:dsn-blank1", agentId: null, sendDisabledReason: "noAgent" });
      expect(labels(blankRenderer)).toContain("addArtboardAction");
      expect(labels(blankRenderer)).not.toContain("actionAskAgentDraft");
      await act(async () => { blankRenderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "addArtboardAction").props.onPress(); });
      expect(blankRenderer.root.findAll(n => n.props?.testID === "mobile-add-artboard-title")).toHaveLength(1);
      await act(async () => blankRenderer.unmount());

      // 3. Standalone approved design with no agent & no linked task -> primary CTA is actionShare (not actionStartImplementation)
      handlers["project-notes.canvas.get_design"] = () => ({
        ...DESIGN,
        comments: [],
        devAgents: [],
        workflow: { ...DESIGN.workflow, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0" },
      });
      const approvedRenderer = await mount({ workspaceId: "pn:key:dsn-solo1", agentId: null, sendDisabledReason: "noAgent" });
      expect(labels(approvedRenderer)).toContain("actionShare");
      expect(labels(approvedRenderer)).not.toContain("actionStartImplementation");
      await act(async () => approvedRenderer.unmount());

      // 4. Standalone approved design with linked taskLabels or hasLinkedTask -> primary CTA is actionStartImplementation
      const linkedTaskRenderer = await mount({
        workspaceId: "pn:key:dsn-linked1",
        agentId: null,
        sendDisabledReason: "noAgent",
        poolName: "核心体验",
        taskLabels: ["登录页改版"],
      });
      expect(labels(linkedTaskRenderer)).toContain("actionStartImplementation");
      await act(async () => linkedTaskRenderer.unmount());
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
    }
  });

  it("supports statusSwitchToInReview and statusBackToDraft in mobile overflow menu, omits legacy menuStartRevision, and keeps edit-content draft across background refresh", async () => {
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    let currentWorkflow = { ...DESIGN.workflow, state: "drafting" as "drafting" | "in_review" | "approved", activeBaseline: null as string | null };
    let currentHtml = "<main><h1>初版画板</h1><section><h2>旧标题</h2><p>旧正文</p></section></main>";
    handlers["project-notes.canvas.get_design"] = () => ({
      ...DESIGN,
      comments: [],
      workflow: currentWorkflow,
      artboards: [{ ...DESIGN.artboards[0]!, html: currentHtml }],
    });
    handlers["project-notes.canvas.submit_review"] = () => {
      currentWorkflow = { ...currentWorkflow, state: "in_review" };
      return { workflow: currentWorkflow };
    };
    handlers["project-notes.design-library.update-meta"] = (input) => {
      const req = input as { lifecycleState?: "drafting" | "in_review" | "approved" };
      if (req.lifecycleState) currentWorkflow = { ...currentWorkflow, state: req.lifecycleState };
      return { key: "dsn-mobile-state", slug: "result-page", ...req };
    };
    try {
      // 1. drafting -> in_review -> drafting in mobile overflow menu
      const renderer = await mount({ workspaceId: "pn:key:dsn-mobile-state" });
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      expect(labels(renderer)).toContain("statusSwitchToInReview");
      expect(labels(renderer)).not.toContain("statusBackToDraft");
      expect(labels(renderer)).not.toContain("menuStartRevision");
      await act(async () => { await renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "statusSwitchToInReview").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.some(c => c.name === "project-notes.canvas.submit_review")).toBe(true);

      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      expect(labels(renderer)).toContain("statusBackToDraft");
      expect(labels(renderer)).not.toContain("statusSwitchToInReview");
      await act(async () => { await renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "statusBackToDraft").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(host.calls.find(c => c.name === "project-notes.design-library.update-meta")?.input).toMatchObject({
        key: "dsn-mobile-state",
        slug: "result-page",
        lifecycleState: "drafting",
      });

      // 2. Snapshot edited artboard on open so background refresh never wipes user's in-progress draft
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "editArtboardContent").props.onPress(); });
      const titleInput = renderer.root.find(n => n.props?.testID === "mobile-edit-content-title");
      await act(async () => { titleInput.props.onChangeText("用户正在输入的草稿标题"); });
      // Also verify MobileEditContentDialog itself retains draft when parent re-renders with updated artboard.html
      let dialogRenderer!: ReactTestRenderer;
      await act(async () => {
        dialogRenderer = create(createElement(MobileEditContentDialog, {
          open: true,
          theme,
          t,
          busy: false,
          artboard: { id: "default", title: "初版画板", html: currentHtml },
          onClose: vi.fn(),
          onSubmit: vi.fn(),
        }));
      });
      await act(async () => {
        dialogRenderer.root.find(n => n.props?.testID === "mobile-edit-content-title").props.onChangeText("本地未保存草稿");
      });
      currentHtml = "<main><h1>后台刷新后的标题</h1><section><h2>新区块</h2><p>新正文</p></section></main>";
      await act(async () => {
        dialogRenderer.update(createElement(MobileEditContentDialog, {
          open: true,
          theme,
          t,
          busy: false,
          artboard: { id: "default", title: "后台刷新后的标题", html: currentHtml },
          onClose: vi.fn(),
          onSubmit: vi.fn(),
        }));
      });
      expect(dialogRenderer.root.find(n => n.props?.testID === "mobile-edit-content-title").props.value).toBe("本地未保存草稿");
      await act(async () => dialogRenderer.unmount());
      expect(renderer.root.find(n => n.props?.testID === "mobile-edit-content-title").props.value).toBe("用户正在输入的草稿标题");
      await act(async () => renderer.unmount());

      // 3. Approved design omits legacy menuStartRevision and offers statusBackToDraft; readOnly/archived hides both
      currentWorkflow = { ...currentWorkflow, state: "approved", activeBaseline: "v1.0" };
      const approvedRenderer = await mount({ workspaceId: "pn:key:dsn-mobile-state" });
      await act(async () => { approvedRenderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      expect(labels(approvedRenderer)).toContain("statusBackToDraft");
      expect(labels(approvedRenderer)).not.toContain("menuStartRevision");
      await act(async () => approvedRenderer.unmount());

      const archivedRenderer = await mount({ workspaceId: "pn:key:dsn-mobile-state", readOnly: true, isArchived: true });
      await act(async () => { archivedRenderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      expect(labels(archivedRenderer)).not.toContain("statusBackToDraft");
      expect(labels(archivedRenderer)).not.toContain("statusSwitchToInReview");
      await act(async () => archivedRenderer.unmount());
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
      delete handlers["project-notes.canvas.submit_review"];
      delete handlers["project-notes.design-library.update-meta"];
    }
  });

  it("loads raw disk HTML via getArtboardSource on mobile, defaults complex boards to html, requires confirmation for destructive blocks overwrite, and reloads on 409 conflict", async () => {
    const originalGet = handlers["project-notes.canvas.get_design"]!;
    const rawV1 = '<!doctype html><html><head><link rel="stylesheet" href="tokens.css"><style>.screen{padding:16px}</style></head><body><main><h1>手机原码 V1</h1><button>提交</button></main></body></html>';
    const rawV2 = '<!doctype html><html><head><link rel="stylesheet" href="tokens.css"><style>.screen{padding:20px}</style></head><body><main><h1>手机原码 V2</h1><button>提交</button></main></body></html>';
    let currentRaw = rawV1;
    let currentSource = "mob-src-1";
    let failConflict = true;
    const savedPayloads: Array<Record<string, unknown>> = [];

    handlers["project-notes.canvas.get_design"] = () => ({
      ...DESIGN,
      artboards: [{
        ...DESIGN.artboards[0]!,
        html: "<style>/* INLINED_MOBILE_PREVIEW */</style><main><h1>内联预览</h1></main>",
        source: "preview-src",
      }],
    });
    handlers[getArtboardSource.name] = () => ({
      rawHtml: currentRaw,
      source: currentSource,
      isBlocksTemplate: false,
    });
    handlers[saveArtboardContent.name] = (input) => {
      const req = input as Record<string, unknown>;
      savedPayloads.push(req);
      if (failConflict) {
        failConflict = false;
        currentRaw = rawV2;
        currentSource = "mob-src-2";
        const err = new Error("default.html changed on disk (409)") as Error & { status?: number };
        err.name = "ConflictError";
        err.status = 409;
        throw err;
      }
      return {
        artboard: DESIGN.artboards[0]!,
        html: typeof req.html === "string" ? req.html : "<main><h1>saved</h1></main>",
      };
    };

    try {
      const renderer = await mount({});
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
      await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "editArtboardContent").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });

      // Loaded real disk source and defaulted complex board to HTML mode with hint
      expect(host.calls.some(c => c.name === getArtboardSource.name)).toBe(true);
      const htmlInput = renderer.root.find(n => n.props?.testID === "mobile-edit-content-html");
      expect(htmlInput.props.value).toBe(rawV1);
      expect(htmlInput.props.value).not.toContain("INLINED_MOBILE_PREVIEW");
      expect(renderer.root.findAll(n => n.props?.testID === "mobile-edit-content-complex-hint")).toHaveLength(1);

      // Switch to blocks -> warning banner shown, save disabled until destructive confirmation checked
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-edit-content-tab-blocks").props.onPress(); });
      expect(renderer.root.findAll(n => n.props?.testID === "mobile-edit-content-destructive-warning")).toHaveLength(1);
      expect(renderer.root.find(n => n.props?.testID === "mobile-edit-content-submit").props.disabled).toBe(true);

      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-edit-content-destructive-confirm").props.onPress(); });
      expect(renderer.root.find(n => n.props?.testID === "mobile-edit-content-submit").props.disabled).toBe(false);

      // First submit hits 409 conflict -> stays open, renders conflict banner + reload button, disables submit
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-edit-content-submit").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(savedPayloads).toHaveLength(1);
      expect(savedPayloads[0]).toMatchObject({
        artboardId: "default",
        mode: "blocks",
        expectedSource: "mob-src-1",
        allowDestructiveOverwrite: true,
      });
      expect(renderer.root.findAll(n => n.props?.testID === "mobile-edit-content-conflict-banner")).toHaveLength(1);
      expect(renderer.root.find(n => n.props?.testID === "mobile-edit-content-submit").props.disabled).toBe(true);

      // Reload latest source -> fetches rawV2 + mob-src-2 and clears conflict
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-edit-content-reload-source").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(renderer.root.findAll(n => n.props?.testID === "mobile-edit-content-conflict-banner")).toHaveLength(0);
      expect(renderer.root.find(n => n.props?.testID === "mobile-edit-content-html").props.value).toBe(rawV2);

      // Save updated HTML source with latest expectedSource and without destructive flag
      await act(async () => { renderer.root.find(n => n.props?.testID === "mobile-edit-content-submit").props.onPress(); });
      for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
      expect(savedPayloads).toHaveLength(2);
      expect(savedPayloads[1]).toMatchObject({
        artboardId: "default",
        mode: "html",
        html: rawV2,
        expectedSource: "mob-src-2",
      });
      expect(savedPayloads[1]!.allowDestructiveOverwrite).toBeUndefined();
    } finally {
      handlers["project-notes.canvas.get_design"] = originalGet;
      delete handlers[getArtboardSource.name];
      delete handlers[saveArtboardContent.name];
    }
  });

  it("wraps mobile sheet and center overlays with KeyboardAvoidingView (iOS padding) and sets keyboardShouldPersistTaps='handled' on inner ScrollViews", async () => {
    const renderer = await mount({});

    // 1. Directory drawer (sheet) uses KeyboardAvoidingView + ScrollView keyboardShouldPersistTaps="handled"
    await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "catalog").props.onPress(); });
    const sheetOverlay = renderer.root.find(n => n.props?.testID === "mobile-overlay-sheet");
    expect(sheetOverlay.type).toBe("KeyboardAvoidingView");
    expect(sheetOverlay.props.behavior).toBe("padding");
    const drawerScroll = sheetOverlay.findAll(n => isType(n, "ScrollView"));
    expect(drawerScroll.length).toBeGreaterThan(0);
    expect(drawerScroll.every(s => s.props.keyboardShouldPersistTaps === "handled")).toBe(true);
    await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "close").props.onPress(); });

    // 2. Add artboard dialog (center) uses KeyboardAvoidingView with iOS padding
    await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "more").props.onPress(); });
    await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "mobileAddArtboard").props.onPress(); });
    const centerOverlay = renderer.root.find(n => n.props?.testID === "mobile-overlay-center");
    expect(centerOverlay.type).toBe("KeyboardAvoidingView");
    expect(centerOverlay.props.behavior).toBe("padding");
  });

  it("compiles pointerEvents 'box-none' through StyleSheet.create for MobileOverlay and mobile canvas overlays instead of inline styles", async () => {
    expect(host.styleSheetCreate).toHaveBeenCalled();

    const renderer = await mount({});
    await act(async () => { renderer.root.find(n => isPressable(n) && n.props.accessibilityLabel === "catalog").props.onPress(); });

    const backdrop = renderer.root.find(n => n.props?.testID === "mobile-overlay-backdrop");
    const rootStyle = backdrop.parent?.props?.style as Array<Record<PropertyKey, unknown>>;
    expect(Array.isArray(rootStyle)).toBe(true);
    expect(rootStyle[0]?.[host.compiledStyleSymbol]).toBe(true);
    expect(rootStyle[0]?.pointerEvents).toBe("box-none");
    expect("pointerEvents" in (rootStyle[1] ?? {})).toBe(false);

    const sheetOverlay = renderer.root.find(n => n.props?.testID === "mobile-overlay-sheet");
    const sheetStyle = sheetOverlay.props.style as Record<PropertyKey, unknown>;
    expect(sheetStyle[host.compiledStyleSymbol]).toBe(true);
    expect(sheetStyle.pointerEvents).toBe("box-none");

    const capsule = renderer.root.find(n => n.props?.testID === "mobile-reading-capsule");
    const capsuleStyle = capsule.props.style as Array<Record<PropertyKey, unknown>>;
    expect(Array.isArray(capsuleStyle)).toBe(true);
    expect(capsuleStyle[0]?.[host.compiledStyleSymbol]).toBe(true);
    expect(capsuleStyle[0]?.pointerEvents).toBe("box-none");
    expect("pointerEvents" in (capsuleStyle[1] ?? {})).toBe(false);

    // Every rendered node using pointerEvents: "box-none" must come from StyleSheet.create, never a raw inline style object.
    const allNodes = renderer.root.findAll(() => true);
    for (const node of allNodes) {
      const style = node.props?.style;
      const entries = Array.isArray(style) ? style : [style];
      for (const entry of entries) {
        if (entry && typeof entry === "object" && (entry as Record<string, unknown>).pointerEvents === "box-none") {
          expect((entry as Record<PropertyKey, unknown>)[host.compiledStyleSymbol]).toBe(true);
        }
      }
    }
  });
});
