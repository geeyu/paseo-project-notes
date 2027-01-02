import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  calls: [] as Array<{ name: string; input: unknown }>,
  toasts: [] as string[],
  canvas: [] as Array<Record<string, unknown>>,
  width: 1200,
  os: "web",
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator",
  Platform: { get OS() { return host.os; } },
  SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: host.width, height: 800, scale: 1, fontScale: 1 }),
}));
vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: (props: Record<string, unknown>) => {
    host.canvas.push(props);
    return createElement("CanvasView", { slug: (props.entry as { slug: string }).slug });
  },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({}),
  useAgent: () => null,
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    const parsed = await contract.input.parseAsync(input);
    host.calls.push({ name: contract.name, input: parsed });
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed));
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ open, title, children, onOpenChange }: { open: boolean; title: string; children: ReactNode; onOpenChange?: (open: boolean) => void }) => open ? createElement("Modal", { title, onOpenChange }, children) : null,
    { Content: ({ children }: { children: ReactNode }) => children });
  return {
    Icon: "Icon", Modal, TextInput: "TextInput", ScrollView: "ScrollView",
    copyText: async () => undefined,
    useToast: () => ({
      show: (message: string) => { host.toasts.push(message); },
      error: (message: string) => { host.toasts.push(message); },
    }),
  };
});

const { DesignGallery, designMatchesSearch } = await import("../client/design-gallery");
const { DesignCanvasOverlayHost, DesignCardMenu, NewDesignDialog } = await import("../client/design-gallery-dialogs");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground"].map(key => [key, "#000000"])) } as never;
const poolNameOf = (design: { poolId?: string | null; poolName?: string }) => design.poolName ?? (design.poolId === "prj_web" ? "Web 应用" : design.poolId === "prj_checkout" ? "管理平台" : "");
const design = (patch: Record<string, unknown>) => ({
  key: "note-task-1", slug: "home", title: "首页改版", commit: "", createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z",
  archived: false, live: true, artboards: ["结果页", "诊断页"], artboardRefs: [{ id: "a", title: "结果页", file: "a.html" }, { id: "b", title: "诊断页", file: "b.html" }],
  poolId: "prj_web", poolName: "Web 应用", ...patch,
});
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const labels = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
const press = async (renderer: ReactTestRenderer, label: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { target.props.onPress(); });
};
async function render(element: ReactNode) {
  return act(async () => create(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, element)));
}

beforeEach(() => {
  host.handlers.clear(); host.calls.length = 0; host.toasts.length = 0; host.canvas.length = 0; host.width = 1200; host.os = "web";
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.report.list", async () => ({ exports: [], shareConfig: { mode: "lan" }, hostCandidates: [] }));
});

describe("DesignGallery", () => {
  it("renders full-width row cards with the real summary, readable artboard pills, report badge and sharing state", async () => {
    const onShare = vi.fn();
    host.handlers.set("project-notes.report.list", async () => ({ exports: [
      { id: "exp-1", url: "http://192.168.1.2:18788/s/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", title: "首页改版", scope: "design", designKey: "note-task-1", designSlug: "home",
        dir: "/tmp/e", createdAt: "2026-12-18T00:00:00.000Z", snapshotAt: "2026-12-18T00:00:00.000Z", shareId: "a".repeat(32), host: "192.168.1.2", port: 18788, status: "serving" },
      { id: "exp-2", url: "http://192.168.1.2:18788/s/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", title: "首页改版", scope: "design", designKey: "note-task-1", designSlug: "home",
        dir: "/tmp/e", createdAt: "2026-12-18T00:00:00.000Z", snapshotAt: "2026-12-18T00:00:00.000Z", shareId: "b".repeat(32), host: "192.168.1.2", port: 18788, status: "stopped" },
    ], shareConfig: { mode: "lan" }, hostCandidates: [] }));
    const entry = design({ title: "首页改版", summary: "梳理首页信息层级与核心操作入口", reportCount: 2,
      artboards: ["首页 · 默认", "首页 · 异常", "筛选抽屉", "结果页", "设置页"], artboardRefs: [] });
    const renderer = await render(createElement(DesignGallery, { theme, designs: [entry], poolFilterId: null, needle: "", searchText: "", width: 390, poolNameOf,
      onOpen: () => undefined, onMore: () => undefined, onShare, onCreate: () => undefined, onClearFilters: () => undefined }));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); for (let i = 0; i < 8; i += 1) await Promise.resolve(); });
    const tree = JSON.stringify(renderer.toJSON());
    expect(tree).toContain("梳理首页信息层级与核心操作入口");
    expect(tree).toContain("首页 · 默认");
    expect(tree).toContain("筛选抽屉");
    expect(tree).toContain("结果页");
    expect(tree).toContain("+1 页");
    expect(tree).toContain("含报告");
    expect(tree).toContain("分享中");
    expect(tree).not.toContain("设置页");
    const share = renderer.root.findAll(node => is(node, "Pressable") && node.props.testID === "design-share-note-task-1-home")[0]!;
    expect(share.props.accessibilityLabel).toBe("分享中：首页改版");
    await act(async () => { share.props.onPress(); });
    expect(onShare).toHaveBeenCalledWith(entry);
    expect(designMatchesSearch(entry, "信息层级", "Web 应用")).toBe(true);
    await act(async () => renderer.unmount());
  });
  it("filters by status and project with live counts and opens the canvas in one tap", async () => {
    const opened: string[] = [];
    const designs = [
      design({ slug: "home", title: "首页改版", lifecycleState: "in_review" }),
      design({ key: "note-task-2", slug: "flow", title: "核心链路架构", lifecycleState: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", poolId: "prj_checkout", poolName: "管理平台", artboards: ["业务流程图"], artboardRefs: [{ id: "f", title: "业务流程图", file: "f.html" }], stageTitles: ["业务流程图", "数据模型"] }),
      design({ key: "note-task-3", slug: "old", title: "已归档设计", archived: true }),
      design({ key: "reports", slug: "legacy", title: "历史报告", kind: "report" }),
      design({ key: "ws-7", slug: "solo", title: "独立探索", lifecycleState: "drafting", poolId: null, poolName: undefined, artboards: [], artboardRefs: [] }),
    ];
    const props = { theme, designs, poolFilterId: null, needle: "", searchText: "", width: 390, poolNameOf, onOpen: (entry: { slug: string }) => opened.push(entry.slug), onMore: () => undefined, onShare: () => undefined, onCreate: () => undefined, onClearFilters: () => undefined };
    const renderer = await render(createElement(DesignGallery, props));
    expect(labels(renderer)).toEqual(expect.arrayContaining(["全部 3", "草稿 1", "待确认 1", "已确认 1", "已归档 1", "报告 1"]));
    expect(labels(renderer)).not.toContain("修订中 0");
    expect(labels(renderer)).not.toContain("施工中 0");
    expect(labels(renderer)).not.toContain("已落地 0");
    expect(labels(renderer)).toContain("打开设计白板：首页改版");
    expect(labels(renderer)).toContain("打开设计白板：核心链路架构");
    expect(labels(renderer)).not.toContain("打开设计白板：已归档设计");
    expect(labels(renderer)).not.toContain("打开设计白板：历史报告");
    expect(JSON.stringify(renderer.toJSON())).toContain("未归属项目");

    await press(renderer, "待确认 1");
    expect(labels(renderer)).toContain("打开设计白板：首页改版");
    expect(labels(renderer)).not.toContain("打开设计白板：核心链路架构");
    await press(renderer, "打开设计白板：首页改版");
    expect(opened).toEqual(["home"]);
    await act(async () => renderer.unmount());

    const projectFiltered = await render(createElement(DesignGallery, { ...props, poolFilterId: "prj_checkout" }));
    expect(labels(projectFiltered)).toEqual(expect.arrayContaining(["全部 1", "已确认 1", "待确认 0"]));
    expect(labels(projectFiltered)).toContain("打开设计白板：核心链路架构");
    expect(labels(projectFiltered)).not.toContain("打开设计白板：首页改版");
    await act(async () => projectFiltered.unmount());
  });

  it("searches titles, projects, linked tasks and all artboard/stage titles, and clears filters from the empty state", async () => {
    const cleared = vi.fn();
    const designs = [design({ title: "首页改版", noteTitle: "核心接口重构", stageTitles: ["业务流程图"] })];
    expect(designMatchesSearch(designs[0] as never, "业务流程图", "Web 应用")).toBe(true);
    expect(designMatchesSearch(design({ summary: "一句话真实概要" }) as never, "一句话", "Web 应用")).toBe(true);
    expect(designMatchesSearch(designs[0] as never, "核心接口重构", "Web 应用")).toBe(true);
    expect(designMatchesSearch(designs[0] as never, "支付", "Web 应用")).toBe(false);
    const renderer = await render(createElement(DesignGallery, { theme, designs, poolFilterId: null, needle: "支付", searchText: "支付", width: 390, poolNameOf,
      onOpen: () => undefined, onMore: () => undefined, onShare: () => undefined, onCreate: () => undefined, onClearFilters: cleared }));
    expect(JSON.stringify(renderer.toJSON())).toContain("没有匹配「支付」的设计");
    await press(renderer, "清空搜索与筛选");
    expect(cleared).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });

  it("shows the first-run empty state and the card more button", async () => {
    const more = vi.fn();
    const create = vi.fn();
    const renderer = await render(createElement(DesignGallery, { theme, designs: [], poolFilterId: null, needle: "", searchText: "", width: 390, poolNameOf,
      onOpen: () => undefined, onMore: more, onShare: () => undefined, onCreate: create, onClearFilters: () => undefined }));
    expect(JSON.stringify(renderer.toJSON())).toContain("当前项目还没有设计");
    await press(renderer, "新建第一份设计");
    expect(create).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());

    const second = await render(createElement(DesignGallery, { theme, designs: [design({ title: "首页改版" })], poolFilterId: null, needle: "", searchText: "", width: 390, poolNameOf,
      onOpen: () => undefined, onMore: more, onShare: () => undefined, onCreate: create, onClearFilters: () => undefined }));
    await press(second, "更多操作：首页改版");
    expect(more).toHaveBeenCalledTimes(1);
    await act(async () => second.unmount());
  });

  it("renders a 3-column kanban board on wide viewports when layout='board', degrades to single column on narrow phones, and lets status badges trigger manual status change", async () => {
    const onStatus = vi.fn();
    const onOpen = vi.fn();
    const designs = [
      design({ key: "note-1", slug: "draft-a", title: "探索草稿", lifecycleState: "drafting" }),
      design({ key: "note-2", slug: "rev-b", title: "修订方案", lifecycleState: "revising", workingVersion: "v1.1" }),
      design({ key: "note-3", slug: "review-c", title: "待审原型", lifecycleState: "in_review" }),
      design({ key: "note-4", slug: "done-d", title: "已定稿设计", lifecycleState: "approved", activeBaseline: "v1.0" }),
      design({ key: "note-5", slug: "old-e", title: "旧归档设计", archived: true }),
    ];
    const renderer = await render(createElement(DesignGallery, {
      theme, designs, poolFilterId: null, needle: "", searchText: "", width: 1200, layout: "board", poolNameOf,
      onOpen, onMore: () => undefined, onShare: () => undefined, onStatus, onCreate: () => undefined, onClearFilters: () => undefined,
    }));
    expect(renderer.root.findAll(node => node.props.testID === "design-gallery-board")).toHaveLength(1);
    const colDraft = renderer.root.findAll(node => node.props.testID === "design-column-drafting")[0]!;
    const colReview = renderer.root.findAll(node => node.props.testID === "design-column-in_review")[0]!;
    const colApproved = renderer.root.findAll(node => node.props.testID === "design-column-approved")[0]!;
    const textOf = (node: ReactTestInstance) => node.findAll(item => is(item, "Text")).map(item => String(item.props.children ?? "")).join(" ");
    expect(textOf(colDraft)).toContain("探索草稿");
    expect(textOf(colDraft)).toContain("修订方案");
    expect(textOf(colReview)).toContain("待审原型");
    expect(textOf(colApproved)).toContain("已定稿设计");
    expect(textOf(colApproved)).not.toContain("旧归档设计");

    // Clicking a status badge triggers manual status adjustment without opening the canvas.
    const statusBadge = renderer.root.findAll(node => is(node, "Pressable") && node.props.testID === "design-status-badge-note-3-review-c")[0]!;
    await act(async () => { statusBadge.props.onPress(); });
    expect(onStatus).toHaveBeenCalledWith(designs[2]);
    expect(onOpen).not.toHaveBeenCalled();

    // Switching to 已归档 exits the 3-column kanban into the archived list; returning to 全部 restores the board.
    await press(renderer, "已归档 1");
    expect(renderer.root.findAll(node => node.props.testID === "design-gallery-board")).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).toContain("旧归档设计");
    await press(renderer, "全部 4");
    expect(renderer.root.findAll(node => node.props.testID === "design-gallery-board")).toHaveLength(1);
    await act(async () => renderer.unmount());

    // Compact mobile width falls back to single-column list even when layout='board'.
    const narrow = await render(createElement(DesignGallery, {
      theme, designs, poolFilterId: null, needle: "", searchText: "", width: 390, layout: "board", poolNameOf,
      onOpen, onMore: () => undefined, onShare: () => undefined, onStatus, onCreate: () => undefined, onClearFilters: () => undefined,
    }));
    expect(narrow.root.findAll(node => node.props.testID === "design-gallery-board")).toHaveLength(0);
    await act(async () => narrow.unmount());
  });

  it("surfaces actionable review signals, version/branch badges, and multi-task link count on design cards, and maps legacy states into 3 core columns", async () => {
    const designs = [
      design({ key: "note-a", slug: "s1", title: "待拍板设计", lifecycleState: "in_review", openDecisions: 3, commentCount: 4, versionCount: 3, branchCount: 2, taskIds: ["t-1", "t-2", "t-3"] }),
      design({ key: "note-b", slug: "s2", title: "待同步设计", lifecycleState: "approved", activeBaseline: "v2.0", needsDevSync: true, versionCount: 1, branchCount: 1 }),
      design({ key: "note-c", slug: "s3", title: "老数据落地稿", lifecycleState: "delivered" }),
      design({ key: "note-d", slug: "s4", title: "老数据施工稿", lifecycleState: "implementing" }),
    ];
    const renderer = await render(createElement(DesignGallery, {
      theme, designs, poolFilterId: null, needle: "", searchText: "", width: 1200, layout: "board", poolNameOf,
      onOpen: () => undefined, onMore: () => undefined, onShare: () => undefined, onCreate: () => undefined, onClearFilters: () => undefined,
    }));
    const tree = JSON.stringify(renderer.toJSON());
    expect(tree).toContain("3 待拍板");
    expect(tree).toContain("待同步");
    expect(tree).toContain("4 条批注");
    expect(tree).toContain("3 版 · 2 分支");
    expect(tree).toContain("1 版");
    expect(tree).toContain("已关联 3 个任务");
    // Strictly 3 core columns (no delivered column); legacy implementing/delivered map into approved.
    expect(renderer.root.findAll(node => node.props.testID === "design-column-delivered")).toHaveLength(0);
    const colApproved = renderer.root.findAll(node => node.props.testID === "design-column-approved")[0]!;
    const approvedText = colApproved.findAll(item => is(item, "Text")).map(item => String(item.props.children ?? "")).join(" ");
    expect(approvedText).toContain("老数据落地稿");
    expect(approvedText).toContain("老数据施工稿");
    await act(async () => renderer.unmount());
  });

  it("renders a visible high-contrast zero-shift focus ring for focusedDesignKey across kanban and list views", async () => {
    const designs = [
      design({ key: "note-1", slug: "alpha", title: "设计甲", lifecycleState: "drafting" }),
      design({ key: "note-2", slug: "beta", title: "设计乙", lifecycleState: "in_review" }),
    ];
    const lightTheme = {
      colors: {
        surface0: "#ffffff",
        surface1: "#f5f5f5",
        surface2: "#eeeeee",
        border: "#d4d4d8",
        foreground: "#111827",
        foregroundMuted: "#6b7280",
        accent: "#2563eb",
        accentForeground: "#ffffff",
      },
    } as never;

    const boardRenderer = await render(createElement(DesignGallery, {
      theme: lightTheme, designs, poolFilterId: null, needle: "", searchText: "", width: 1200, layout: "board",
      focusedDesignKey: "design:note-1/alpha", poolNameOf,
      onOpen: () => undefined, onMore: () => undefined, onShare: () => undefined, onCreate: () => undefined, onClearFilters: () => undefined,
    }));
    const focusRing = boardRenderer.root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-1-alpha");
    expect(focusRing).toHaveLength(1);
    const ringStyles = Array.isArray(focusRing[0]!.props.style) ? Object.assign({}, ...focusRing[0]!.props.style) : focusRing[0]!.props.style;
    expect(ringStyles).toMatchObject({ position: "absolute", borderWidth: 2, borderColor: "#2563eb", pointerEvents: "none" });
    expect(boardRenderer.root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-2-beta")).toHaveLength(0);
    const focusedCard = boardRenderer.root.find(node => is(node, "Pressable") && node.props.testID === "design-card-note-1-alpha");
    const unfocusedCard = boardRenderer.root.find(node => is(node, "Pressable") && node.props.testID === "design-card-note-2-beta");
    expect(focusedCard.props.accessibilityState).toMatchObject({ selected: true });
    expect(unfocusedCard.props.accessibilityState).toMatchObject({ selected: false });
    await act(async () => boardRenderer.unmount());

    // Also highlights cleanly on dark theme in list mode.
    const listRenderer = await render(createElement(DesignGallery, {
      theme, designs, poolFilterId: null, needle: "", searchText: "", width: 390, layout: "list",
      focusedDesignKey: "design:note-2/beta", poolNameOf,
      onOpen: () => undefined, onMore: () => undefined, onShare: () => undefined, onCreate: () => undefined, onClearFilters: () => undefined,
    }));
    expect(listRenderer.root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-2-beta")).toHaveLength(1);
    expect(listRenderer.root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-1-alpha")).toHaveLength(0);
    await act(async () => listRenderer.unmount());
  });
});

describe("DesignGallery archived and reports", () => {
  it("keeps active designs in 全部 and surfaces archived designs and report entries in their own filters", async () => {
    const onOpenReport = vi.fn();
    const active = design({ slug: "home", title: "首页改版", lifecycleState: "in_review", reportCount: 1 });
    const archived = design({ key: "note-task-3", slug: "old", title: "已归档设计", archived: true });
    const legacy = design({ key: "reports", slug: "legacy", title: "历史报告", kind: "report" });
    const attached = [{
      id: "r-verify-1", title: "验收报告", kind: "verify" as const, format: "markdown" as const, file: "reports/verify.md",
      createdBy: "agent" as const, createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z",
      designKey: "note-task-1", designSlug: "home", designTitle: "首页改版", poolId: "prj_web",
    }];
    const renderer = await render(createElement(DesignGallery, { theme, designs: [active, archived, legacy], attachedReports: attached, poolFilterId: null, needle: "", searchText: "", width: 390, poolNameOf,
      onOpen: () => undefined, onMore: () => undefined, onShare: () => undefined, onCreate: () => undefined, onClearFilters: () => undefined, onOpenReport }));
    expect(labels(renderer)).toEqual(expect.arrayContaining(["全部 1", "待确认 1", "已归档 1", "报告 3"]));
    expect(labels(renderer)).toContain("打开设计白板：首页改版");
    expect(labels(renderer)).not.toContain("打开设计白板：已归档设计");
    expect(labels(renderer)).not.toContain("打开设计白板：历史报告");

    await press(renderer, "已归档 1");
    expect(labels(renderer)).toContain("打开设计白板：已归档设计");
    expect(labels(renderer)).not.toContain("打开设计白板：首页改版");
    expect(JSON.stringify(renderer.toJSON())).toContain("已归档");

    await press(renderer, "报告 3");
    expect(labels(renderer)).toContain("打开报告：验收报告");
    expect(labels(renderer)).toContain("打开设计白板：首页改版");
    expect(labels(renderer)).toContain("打开设计白板：历史报告");
    await press(renderer, "打开报告：验收报告");
    expect(onOpenReport).toHaveBeenCalledWith(attached[0], active);
    await act(async () => renderer.unmount());
  });

  it("resets the internal status filter back to 全部 when the empty state clears filters", async () => {
    const cleared = vi.fn();
    const renderer = await render(createElement(DesignGallery, { theme, designs: [design({ title: "首页改版", lifecycleState: "in_review" })], poolFilterId: null, needle: "", searchText: "", width: 390, poolNameOf,
      onOpen: () => undefined, onMore: () => undefined, onShare: () => undefined, onCreate: () => undefined, onClearFilters: cleared }));
    await press(renderer, "已确认 0");
    expect(JSON.stringify(renderer.toJSON())).toContain("没有符合条件的设计");
    await press(renderer, "清空搜索与筛选");
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(labels(renderer)).toContain("打开设计白板：首页改版");
    const allTab = renderer.root.findAll(node => is(node, "Pressable") && node.props.testID === "design-status-all")[0]!;
    expect(allTab.props.accessibilityState?.selected).toBe(true);
    await act(async () => renderer.unmount());
  });
});

describe("DesignCardMenu", () => {
  it("updates ownership project and deletes inline inside one modal", async () => {
    const onClose = vi.fn();
    host.handlers.set("project-notes.design-library.update-meta", async (input: unknown) => ({ key: "note-task-1", slug: "home", ...(input as object) }));
    host.handlers.set("project-notes.design-list.clean", async () => ({ removed: [], commit: null }));
    host.handlers.set("project-notes.design-library.clean", async () => ({ removed: ["note-task-1/home"], commit: null }));
    const renderer = await render(createElement(DesignCardMenu, { theme, design: design({ lifecycleState: "in_review" }), pools: [
      { id: "prj_web", name: "Web 应用", color: "blue", order: 0, createdAt: "" }, { id: "prj_checkout", name: "管理平台", color: "violet", order: 1, createdAt: "" },
    ] as never, tasks: [], poolNameOf, onClose, onOpenCanvas: () => undefined, onExport: () => undefined }));
    expect(labels(renderer)).toEqual(expect.arrayContaining(["打开画布", "重命名", "更改归属项目", "关联任务", "分享", "删除设计"]));
    await press(renderer, "更改归属项目");
    await press(renderer, "管理平台");
    expect(host.calls.find(call => call.name === "project-notes.design-library.update-meta")!.input).toMatchObject({ key: "note-task-1", slug: "home", poolId: "prj_checkout" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());

    const second = await render(createElement(DesignCardMenu, { theme, design: design({}), pools: [], tasks: [], poolNameOf, onClose, onOpenCanvas: () => undefined, onExport: () => undefined }));
    await press(second, "删除设计");
    expect(second.root.findAll(node => is(node, "Modal"))).toHaveLength(1);
    expect(JSON.stringify(second.toJSON())).toContain("确认删除");
    await press(second, "确认删除");
    expect(host.calls.find(call => call.name === "project-notes.design-library.clean")!.input).toEqual({ key: "note-task-1", slug: "home", confirm: true });
    await act(async () => second.unmount());
  });

  it("changes design lifecycle state and archive status manually without launching implementation or agents", async () => {
    const onClose = vi.fn();
    host.handlers.set("project-notes.design-library.update-meta", async (input: unknown) => ({ key: "note-task-1", slug: "home", ...(input as object) }));
    const renderer = await render(createElement(DesignCardMenu, {
      theme, design: design({ lifecycleState: "in_review", archived: false }), pools: [], tasks: [], poolNameOf,
      onClose, onOpenCanvas: () => undefined, onExport: () => undefined,
    }));
    expect(labels(renderer)).toContain("调整状态");
    await press(renderer, "调整状态");
    expect(labels(renderer)).toContain("返回菜单");
    await press(renderer, "返回菜单");
    expect(labels(renderer)).toContain("打开画布");
    await press(renderer, "调整状态");
    expect(JSON.stringify(renderer.toJSON())).toContain("不触发实施");
    // Converged status menu exposes strictly 4 legal options: drafting, in_review, approved, archived.
    const statusTestIds = renderer.root
      .findAll(node => is(node, "Pressable") && typeof node.props.testID === "string" && node.props.testID.startsWith("design-status-option-"))
      .map(node => node.props.testID);
    expect(statusTestIds).toEqual([
      "design-status-option-drafting",
      "design-status-option-in_review",
      "design-status-option-approved",
      "design-status-option-archived",
    ]);
    const approveOpt = renderer.root.findAll(node => is(node, "Pressable") && node.props.testID === "design-status-option-approved")[0]!;
    await act(async () => { approveOpt.props.onPress(); });
    expect(host.calls).toEqual([{
      name: "project-notes.design-library.update-meta",
      input: { key: "note-task-1", slug: "home", lifecycleState: "approved" },
    }]);
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());

    // Opening directly via status badge (initialStep="status") lets the user archive an old design in one tap without a back button.
    host.calls.length = 0;
    const direct = await render(createElement(DesignCardMenu, {
      theme, design: design({ lifecycleState: "drafting", archived: false }), initialStep: "status", pools: [], tasks: [], poolNameOf,
      onClose, onOpenCanvas: () => undefined, onExport: () => undefined,
    }));
    expect(labels(direct)).not.toContain("返回菜单");
    const archiveOpt = direct.root.findAll(node => is(node, "Pressable") && node.props.testID === "design-status-option-archived")[0]!;
    await act(async () => { archiveOpt.props.onPress(); });
    expect(host.calls).toEqual([{
      name: "project-notes.design-library.update-meta",
      input: { key: "note-task-1", slug: "home", archived: true },
    }]);
    await act(async () => direct.unmount());

    // Archived designs hide Rename in the main menu and keep status options read-only until unarchived.
    host.calls.length = 0;
    const archivedMenu = await render(createElement(DesignCardMenu, {
      theme, design: design({ lifecycleState: "approved", archived: true }), pools: [], tasks: [], poolNameOf,
      onClose, onOpenCanvas: () => undefined, onExport: () => undefined,
    }));
    expect(labels(archivedMenu)).not.toContain("重命名");
    await press(archivedMenu, "调整状态");
    expect(archivedMenu.root.findAll(node => node.props?.testID === "design-status-archived-hint")).toHaveLength(1);
    expect(JSON.stringify(archivedMenu.toJSON())).toContain("已归档为只读");
    const draftOpt = archivedMenu.root.findAll(node => is(node, "Pressable") && node.props.testID === "design-status-option-drafting")[0]!;
    expect(draftOpt.props.disabled).toBe(true);
    await act(async () => { draftOpt.props.onPress(); });
    expect(host.calls).toHaveLength(0);
    await act(async () => archivedMenu.unmount());
  });

  it("supports multi-select task linking without a 30-item truncation cap", async () => {
    const onClose = vi.fn();
    host.handlers.set("project-notes.design-library.update-meta", async (input: unknown) => ({ key: "note-task-1", slug: "home", ...(input as object) }));
    const manyTasks = Array.from({ length: 35 }, (_, i) => ({
      id: `task-${i + 1}`, projectId: "prj_web", kind: "task", title: `任务条目 ${i + 1}`, body: "", status: "doing",
      priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "prj_web", repoId: null,
      workType: "requirement", completedAt: null, revision: 1, createdAt: "", updatedAt: `2026-12-${String(35 - i).padStart(2, "0")}`, deletedAt: null,
    }));
    const renderer = await render(createElement(DesignCardMenu, {
      theme, design: design({ taskIds: ["task-1"], noteId: "task-1" }), pools: [], tasks: manyTasks as never, poolNameOf,
      onClose, onOpenCanvas: () => undefined, onExport: () => undefined,
    }));
    await press(renderer, "关联任务");
    // Task list lives in a height-capped ScrollView while Cancel/Save stay sticky outside it with a top divider.
    const taskScroll = renderer.root.find(node => is(node, "ScrollView") && node.props.testID === "design-card-task-list");
    expect(taskScroll.props.keyboardShouldPersistTaps).toBe("handled");
    expect(taskScroll.props.style).toMatchObject({ maxHeight: 340 });
    const footer = renderer.root.find(node => is(node, "View") && node.props.testID === "design-card-task-footer");
    expect(footer.props.style).toMatchObject({ borderTopWidth: 1 });
    let cursor: ReactTestInstance | null = footer;
    while (cursor) {
      expect(cursor).not.toBe(taskScroll);
      cursor = cursor.parent;
    }
    // Item #35 is visible without being truncated at 30.
    expect(labels(renderer)).toContain("任务条目 35");
    await press(renderer, "任务条目 35");
    await press(renderer, "保存");
    const updateCall = host.calls.find(call => call.name === "project-notes.design-library.update-meta");
    expect(updateCall?.input).toMatchObject({
      key: "note-task-1",
      slug: "home",
      taskIds: ["task-1", "task-35"],
      noteId: "task-1",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());

    // On 390px compact mobile viewports, task list caps at 300px so sticky footer stays visible in one screen.
    host.width = 390;
    const compactMenu = await render(createElement(DesignCardMenu, {
      theme, design: design({ taskIds: ["task-1"], noteId: "task-1" }), pools: [], tasks: manyTasks as never, poolNameOf,
      onClose, onOpenCanvas: () => undefined, onExport: () => undefined,
    }));
    await press(compactMenu, "关联任务");
    const compactScroll = compactMenu.root.find(node => is(node, "ScrollView") && node.props.testID === "design-card-task-list");
    expect(compactScroll.props.style).toMatchObject({ maxHeight: 300 });
    expect(compactMenu.root.findAll(node => is(node, "View") && node.props.testID === "design-card-task-footer")).toHaveLength(1);
    await act(async () => compactMenu.unmount());
  });
});

describe("NewDesignDialog", () => {
  it("uses the standard Modal shell, forwards dismiss and keeps no hand-written fixed overlay", async () => {
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [], agents: [] }));
    const onClose = vi.fn();
    const renderer = await render(createElement(NewDesignDialog, { theme, open: true, defaultPoolId: null, pools: [], tasks: [], onClose }));
    const modals = renderer.root.findAll(node => is(node, "Modal"));
    expect(modals).toHaveLength(1);
    expect(modals[0]!.props.title).toBe("新建设计");
    expect(renderer.root.findAll(node => is(node, "KeyboardAvoidingView"))).toHaveLength(0);
    expect(JSON.stringify(renderer.toJSON())).not.toContain('"position":"fixed"');
    await act(async () => { modals[0]!.props.onOpenChange(false); });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });

  it("submits the brief with ownership, optional task and agent profile, then opens the started chat", async () => {
    const onClose = vi.fn();
    const openAgent = vi.fn();
    host.handlers.set("project-notes.launch-options", async () => ({
      projects: [], project: null, providers: [],
      agents: [{ id: "implementation", name: "实现", provider: "claude", model: "opus-5.5", modeId: null, thinkingOptionId: null, notes: "用于代码实现与问题修复" }],
    }));
    host.handlers.set("project-notes.design-library.start-design", async () => ({ agentId: "agent-1", workspaceId: "wks-1", noteId: "task-1" }));
    const renderer = await render(createElement(NewDesignDialog, { theme, open: true, defaultPoolId: "prj_web", pools: [
      { id: "prj_web", name: "Web 应用", repoIds: ["prj_web"], color: "blue", order: 0, createdAt: "" },
    ] as never, tasks: [{ id: "task-1", projectId: "prj_web", kind: "task", title: "核心接口重构", body: "", status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "prj_web", repoId: null, workType: "requirement", completedAt: null, revision: 1, createdAt: "", updatedAt: "", deletedAt: null }] as never,
    openAgent, onClose }));
    await press(renderer, "AI 辅助起稿");
    const brief = renderer.root.findAll(node => is(node, "TextInput") && node.props.accessibilityLabel === "你想让 Agent 设计什么？")[0]!;
    await act(async () => { brief.props.onChangeText("设计错题本导出 PDF 的手机端流程"); });
    const submit = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "让 Agent 开始设计")[0]!;
    expect(submit.props.accessibilityState?.disabled ?? false).toBe(false);
    await act(async () => { await submit.props.onPress(); });
    expect(host.calls.find(call => call.name === "project-notes.design-library.start-design")!.input).toEqual({
      brief: "设计错题本导出 PDF 的手机端流程", poolId: "prj_web", noteId: null, profileId: null, archetype: "ui", focus: "app-demo",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(openAgent).toHaveBeenCalledWith("agent-1");
    expect(host.toasts).toContain("已启动设计会话，进度看这条会话");
    await act(async () => renderer.unmount());
  });

  it("opens the execution Agent list inline, shows model metadata and notes, and submits the picked profile", async () => {
    const onClose = vi.fn();
    host.handlers.set("project-notes.launch-options", async () => ({
      projects: [], project: null, providers: [],
      agents: [
        { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
        { id: "review", name: "审查", provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "high", notes: "用于代码审查与方案复核" },
      ],
    }));
    host.handlers.set("project-notes.design-library.start-design", async () => ({ agentId: "agent-2", workspaceId: "wks-2" }));
    const renderer = await render(createElement(NewDesignDialog, { theme, open: true, defaultPoolId: null, pools: [], tasks: [], openAgent: vi.fn(), onClose }));
    await press(renderer, "AI 辅助起稿");
    const brief = renderer.root.findAll(node => is(node, "TextInput") && node.props.accessibilityLabel === "你想让 Agent 设计什么？")[0]!;
    await act(async () => { brief.props.onChangeText("设计移动端首页"); });
    const tree = () => JSON.stringify(renderer.toJSON());
    expect(tree()).toContain("默认 Agent");
    await press(renderer, "执行 Agent");
    expect(tree()).toContain("默认（跟随 Paseo）");
    expect(tree()).toContain("自动使用 Paseo 默认配置");
    expect(tree()).toContain("model-fast · Oh My Pi · Full access · Max");
    expect(tree()).toContain("用于写代码、改代码、修 bug");
    expect(tree()).toContain("composer-2.5 · Cursor · Agent · High");
    await press(renderer, "审查");
    expect(tree()).toContain("审查");
    const submit = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "让 Agent 开始设计")[0]!;
    await act(async () => { await submit.props.onPress(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.calls.find(call => call.name === "project-notes.design-library.start-design")!.input).toMatchObject({ profileId: "review" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });

  it("supports zero-AI manual blank canvas creation with multi-task links and invokes onCreatedDesign", async () => {
    const onClose = vi.fn();
    const onCreatedDesign = vi.fn();
    const createdPayload = {
      key: "dsn-123456",
      slug: "blank-spec",
      title: "手动架构草图",
      directory: "/tmp/design/dsn-123456/blank-spec",
      poolId: "prj_web",
      taskIds: ["task-1", "task-2"],
      versionId: "v1",
    };
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [], agents: [] }));
    host.handlers.set("project-notes.design-library.create-blank", async () => createdPayload);
    const tasks = [
      { id: "task-1", projectId: "prj_web", kind: "task", title: "核心接口重构", body: "", status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "prj_web", repoId: null, workType: "requirement", completedAt: null, revision: 1, createdAt: "", updatedAt: "2026-12-19", deletedAt: null },
      { id: "task-2", projectId: "prj_web", kind: "task", title: "权限矩阵梳理", body: "", status: "todo", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "prj_web", repoId: null, workType: "requirement", completedAt: null, revision: 1, createdAt: "", updatedAt: "2026-12-18", deletedAt: null },
    ];
    const renderer = await render(createElement(NewDesignDialog, {
      theme,
      open: true,
      defaultPoolId: "prj_web",
      pools: [{ id: "prj_web", name: "Web 应用", color: "blue", order: 0, createdAt: "" }] as never,
      tasks: tasks as never,
      onCreatedDesign,
      onClose,
    }));
    // Manual blank canvas mode is active by default without switching tabs.
    const titleInput = renderer.root.findAll(node => is(node, "TextInput") && node.props.accessibilityLabel === "设计稿标题")[0]!;
    const boardInput = renderer.root.findAll(node => is(node, "TextInput") && node.props.accessibilityLabel === "初始画板名称（可选）")[0]!;
    await act(async () => { titleInput.props.onChangeText("手动架构草图"); });
    await act(async () => { boardInput.props.onChangeText("主流程画板"); });
    await press(renderer, "流程图/架构图");
    await press(renderer, "选择关联任务");
    await press(renderer, "核心接口重构");
    await press(renderer, "权限矩阵梳理");
    await press(renderer, "立即创建并打开");

    const blankCall = host.calls.find(call => call.name === "project-notes.design-library.create-blank");
    expect(blankCall?.input).toEqual({
      title: "手动架构草图",
      archetype: "diagram",
      poolId: "prj_web",
      taskIds: ["task-1", "task-2"],
      initialArtboardTitle: "主流程画板",
    });
    expect(host.toasts).toContain("已创建设计稿并生成 v1 版本");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCreatedDesign).toHaveBeenCalledWith(createdPayload);
    await act(async () => renderer.unmount());
  });

  it("wraps NewDesignDialog in iOS KeyboardAvoidingView (behavior=padding) with keyboardShouldPersistTaps=handled on 390px phones", async () => {
    host.os = "ios";
    host.width = 390;
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [], agents: [] }));
    const renderer = await render(createElement(NewDesignDialog, {
      theme, open: true, compact: true, defaultPoolId: null, pools: [], tasks: [], onClose: vi.fn(),
    }));
    const kavs = renderer.root.findAll(node => is(node, "KeyboardAvoidingView"));
    expect(kavs).toHaveLength(1);
    expect(kavs[0]!.props.behavior).toBe("padding");
    const scrolls = kavs[0]!.findAll(node => is(node, "ScrollView"));
    expect(scrolls.length).toBeGreaterThan(0);
    expect(scrolls[0]!.props.keyboardShouldPersistTaps).toBe("handled");
    // Sticky submit button stays inside KAV so it lifts above the iOS keyboard.
    expect(kavs[0]!.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "立即创建并打开")).toHaveLength(1);
    await act(async () => renderer.unmount());
  });

  it("shares project, linked task selection, and title/brief draft when switching between manual and AI modes", async () => {
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [], agents: [] }));
    host.handlers.set("project-notes.design-library.start-design", async () => ({ agentId: "agent-sync", workspaceId: "wks-sync" }));
    host.handlers.set("project-notes.design-library.create-blank", async () => ({
      key: "dsn-sync", slug: "sync-draft", title: "审批流弹窗改版", directory: "/tmp/design/dsn-sync/sync-draft",
      poolId: "prj_checkout", taskIds: ["task-1"], versionId: "v1",
    }));
    const pools = [
      { id: "prj_web", name: "Web 应用", repoIds: ["prj_web"], color: "blue", order: 0, createdAt: "" },
      { id: "prj_checkout", name: "管理平台", repoIds: ["prj_checkout"], color: "violet", order: 1, createdAt: "" },
    ];
    const tasks = [
      { id: "task-1", projectId: "prj_web", kind: "task", title: "核心接口重构", body: "", status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "prj_web", repoId: null, workType: "requirement", completedAt: null, revision: 1, createdAt: "", updatedAt: "2026-12-19", deletedAt: null },
      { id: "task-2", projectId: "prj_checkout", kind: "task", title: "权限矩阵梳理", body: "", status: "todo", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "prj_checkout", repoId: null, workType: "requirement", completedAt: null, revision: 1, createdAt: "", updatedAt: "2026-12-18", deletedAt: null },
    ];

    // 1. Manual -> AI carries poolId, first selected manual task -> noteId, and manualTitle -> empty brief.
    const manualToAi = await render(createElement(NewDesignDialog, {
      theme, open: true, defaultPoolId: "prj_web", pools: pools as never, tasks: tasks as never, onClose: vi.fn(),
    }));
    await press(manualToAi, "管理平台");
    const manualTitleInput = manualToAi.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "设计稿标题");
    await act(async () => { manualTitleInput.props.onChangeText("订单导出交互设计"); });
    await press(manualToAi, "选择关联任务");
    await press(manualToAi, "权限矩阵梳理");
    await press(manualToAi, "核心接口重构");
    await press(manualToAi, "AI 辅助起稿");

    const aiBriefInput = manualToAi.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "你想让 Agent 设计什么？");
    expect(aiBriefInput.props.defaultValue).toBe("订单导出交互设计");
    const poolChipInAi = manualToAi.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "管理平台");
    expect(poolChipInAi.props.accessibilityState).toMatchObject({ selected: true });
    await press(manualToAi, "让 Agent 开始设计");
    expect(host.calls.find(call => call.name === "project-notes.design-library.start-design")?.input).toMatchObject({
      brief: "订单导出交互设计",
      poolId: "prj_checkout",
      noteId: "task-2",
    });
    await act(async () => manualToAi.unmount());

    // 2. AI -> Manual carries poolId, merges noteId into manualTaskIds, and carries short single-line brief -> empty manualTitle.
    host.calls.length = 0;
    const aiToManual = await render(createElement(NewDesignDialog, {
      theme, open: true, initialMode: "ai", defaultPoolId: "prj_web", pools: pools as never, tasks: tasks as never, onClose: vi.fn(),
    }));
    await press(aiToManual, "管理平台");
    const briefInput = aiToManual.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "你想让 Agent 设计什么？");
    await act(async () => { briefInput.props.onChangeText("审批流弹窗改版"); });
    await press(aiToManual, "选择关联任务");
    await press(aiToManual, "核心接口重构");
    await press(aiToManual, "手动创建空白画板");

    const carriedTitleInput = aiToManual.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "设计稿标题");
    expect(carriedTitleInput.props.defaultValue).toBe("审批流弹窗改版");
    await press(aiToManual, "立即创建并打开");
    expect(host.calls.find(call => call.name === "project-notes.design-library.create-blank")?.input).toMatchObject({
      title: "审批流弹窗改版",
      poolId: "prj_checkout",
      taskIds: ["task-1"],
    });
    await act(async () => aiToManual.unmount());
  });
});

describe("DesignCanvasOverlayHost", () => {
  it("resolves a task's design, forwards report/artboard focus and close", async () => {
    const onClose = vi.fn();
    const renderer = await render(createElement(DesignCanvasOverlayHost, { theme, pending: false, compact: true, onClose,
      focus: { noteId: "task-1", slug: "home", reportId: "r-1", artboardId: "a-1" }, designs: [design({ noteId: "task-1", slug: "home" })] }));
    expect(host.canvas).toHaveLength(1);
    expect(host.canvas[0]).toMatchObject({ compact: true, initialReportId: "r-1", initialArtboardId: "a-1" });
    expect(typeof host.canvas[0]!.onClose).toBe("function");
    expect(typeof host.canvas[0]!.onRenameDesign).toBe("function");
    expect(host.canvas[0]!.onOpenStorage).toBeUndefined();
    await act(async () => { (host.canvas[0]!.onClose as () => void)(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });

  it("shows the no-design state when the task has no matching design", async () => {
    const renderer = await render(createElement(DesignCanvasOverlayHost, { theme, pending: false, onClose: () => undefined,
      focus: { noteId: "missing-task" }, designs: [] }));
    expect(JSON.stringify(renderer.toJSON())).toContain("这条任务还没有启动记录，无法打开设计");
    expect(host.canvas).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("renders a centered desktop dialog with safe top clearance, backdrop close and bubble Esc", async () => {
    const onClose = vi.fn();
    const listeners: Array<{ type: string; capture: boolean; handler: (event: KeyboardEvent) => void }> = [];
    const fakeWindow = {
      addEventListener: (type: string, handler: (event: KeyboardEvent) => void, capture?: boolean) => { listeners.push({ type, handler, capture: Boolean(capture) }); },
      removeEventListener: (type: string, handler: (event: KeyboardEvent) => void, capture?: boolean) => {
        const index = listeners.findIndex(item => item.type === type && item.handler === handler && item.capture === Boolean(capture));
        if (index >= 0) listeners.splice(index, 1);
      },
    };
    const previousWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = fakeWindow;
    try {
      const renderer = await render(createElement(DesignCanvasOverlayHost, { theme, pending: false, onClose,
        focus: { noteId: "task-1", slug: "home" }, designs: [design({ noteId: "task-1", slug: "home" })] }));
      const dialog = renderer.root.findAll(node => node.props.role === "dialog")[0]!;
      expect(dialog.props["aria-modal"]).toBe("true");
      expect(dialog.props["aria-label"]).toBe("首页改版");
      expect(dialog.props.style).toMatchObject({ maxWidth: 1440, height: "100%", minHeight: 520, borderRadius: 12 });
      const backdrop = renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.paddingTop === 44)[0]!;
      expect(backdrop.props.style).toMatchObject({ position: "fixed", paddingTop: 44, paddingBottom: 20, paddingHorizontal: 24 });
      const closeBackdrop = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "关闭")[0]!;
      await act(async () => { closeBackdrop.props.onPress(); });
      expect(onClose).toHaveBeenCalledTimes(1);
      const keyListener = listeners.find(item => item.type === "keydown" && !item.capture);
      expect(keyListener).toBeTruthy();
      const prevented = { value: false };
      const event = { key: "Escape", preventDefault: () => { prevented.value = true; }, stopPropagation: () => undefined, stopImmediatePropagation: () => undefined } as unknown as KeyboardEvent;
      await act(async () => { keyListener!.handler(event); });
      expect(prevented.value).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(host.canvas[0]).toMatchObject({ compact: false });
      expect(typeof host.canvas[0]!.onEscape).toBe("function");
      await act(async () => renderer.unmount());
      expect(listeners).toHaveLength(0);
    } finally {
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = previousWindow;
    }
  });

  it("keeps the compact mobile overlay full-screen without the desktop dialog frame", async () => {
    const renderer = await render(createElement(DesignCanvasOverlayHost, { theme, pending: false, compact: true, onClose: () => undefined,
      focus: { noteId: "task-1", slug: "home" }, designs: [design({ noteId: "task-1", slug: "home" })] }));
    const dialogs = renderer.root.findAll(node => node.props.role === "dialog");
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]!.props["data-fullscreen"]).toBe("true");
    expect(renderer.root.findAll(node => is(node, "SafeAreaView")).length).toBeGreaterThan(0);
    expect(renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.paddingTop === 44)).toHaveLength(0);
    await act(async () => renderer.unmount());
  });
});
