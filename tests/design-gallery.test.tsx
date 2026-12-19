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
vi.mock("@getpaseo/plugin/client/react-native", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? createElement("Modal", { title }, children) : null,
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
const poolNameOf = (design: { poolId?: string | null; poolName?: string }) => design.poolName ?? (design.poolId === "prj_web" ? "AI 伴学" : design.poolId === "prj_checkout" ? "教研云" : "");
const design = (patch: Record<string, unknown>) => ({
  key: "note-task-1", slug: "home", title: "首页改版", commit: "", createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z",
  archived: false, live: true, artboards: ["结果页", "诊断页"], artboardRefs: [{ id: "a", title: "结果页", file: "a.html" }, { id: "b", title: "诊断页", file: "b.html" }],
  poolId: "prj_web", poolName: "AI 伴学", ...patch,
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
    expect(designMatchesSearch(entry, "信息层级", "AI 伴学")).toBe(true);
    await act(async () => renderer.unmount());
  });
  it("filters by status and project with live counts and opens the canvas in one tap", async () => {
    const opened: string[] = [];
    const designs = [
      design({ slug: "home", title: "首页改版", lifecycleState: "in_review" }),
      design({ key: "note-task-2", slug: "flow", title: "拍照诊断核心链路架构", lifecycleState: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", poolId: "prj_checkout", poolName: "教研云", artboards: ["业务流程图"], artboardRefs: [{ id: "f", title: "业务流程图", file: "f.html" }], stageTitles: ["业务流程图", "数据模型"] }),
      design({ key: "note-task-3", slug: "old", title: "已归档设计", archived: true }),
      design({ key: "reports", slug: "legacy", title: "历史报告", kind: "report" }),
      design({ key: "ws-7", slug: "solo", title: "独立探索", lifecycleState: "drafting", poolId: null, poolName: undefined, artboards: [], artboardRefs: [] }),
    ];
    const props = { theme, designs, poolFilterId: null, needle: "", searchText: "", width: 390, poolNameOf, onOpen: (entry: { slug: string }) => opened.push(entry.slug), onMore: () => undefined, onShare: () => undefined, onCreate: () => undefined, onClearFilters: () => undefined };
    const renderer = await render(createElement(DesignGallery, props));
    expect(labels(renderer)).toEqual(expect.arrayContaining(["全部 3", "待确认 1", "已确认 1", "修订中 0", "草稿 1"]));
    expect(labels(renderer)).toContain("打开设计白板：首页改版");
    expect(labels(renderer)).toContain("打开设计白板：拍照诊断核心链路架构");
    expect(labels(renderer)).not.toContain("打开设计白板：已归档设计");
    expect(labels(renderer)).not.toContain("打开设计白板：历史报告");
    expect(JSON.stringify(renderer.toJSON())).toContain("随手记");

    await press(renderer, "待确认 1");
    expect(labels(renderer)).toContain("打开设计白板：首页改版");
    expect(labels(renderer)).not.toContain("打开设计白板：拍照诊断核心链路架构");
    await press(renderer, "打开设计白板：首页改版");
    expect(opened).toEqual(["home"]);
    await act(async () => renderer.unmount());

    const projectFiltered = await render(createElement(DesignGallery, { ...props, poolFilterId: "prj_checkout" }));
    expect(labels(projectFiltered)).toEqual(expect.arrayContaining(["全部 1", "已确认 1", "待确认 0"]));
    expect(labels(projectFiltered)).toContain("打开设计白板：拍照诊断核心链路架构");
    expect(labels(projectFiltered)).not.toContain("打开设计白板：首页改版");
    await act(async () => projectFiltered.unmount());
  });

  it("searches titles, projects, linked tasks and all artboard/stage titles, and clears filters from the empty state", async () => {
    const cleared = vi.fn();
    const designs = [design({ title: "首页改版", noteTitle: "拍照诊断接口重构", stageTitles: ["业务流程图"] })];
    expect(designMatchesSearch(designs[0] as never, "业务流程图", "AI 伴学")).toBe(true);
    expect(designMatchesSearch(design({ summary: "一句话真实概要" }) as never, "一句话", "AI 伴学")).toBe(true);
    expect(designMatchesSearch(designs[0] as never, "拍照诊断接口重构", "AI 伴学")).toBe(true);
    expect(designMatchesSearch(designs[0] as never, "支付", "AI 伴学")).toBe(false);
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
    await press(renderer, "+ 新建第一份设计");
    expect(create).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());

    const second = await render(createElement(DesignGallery, { theme, designs: [design({ title: "首页改版" })], poolFilterId: null, needle: "", searchText: "", width: 390, poolNameOf,
      onOpen: () => undefined, onMore: more, onShare: () => undefined, onCreate: create, onClearFilters: () => undefined }));
    await press(second, "更多操作：首页改版");
    expect(more).toHaveBeenCalledTimes(1);
    await act(async () => second.unmount());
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
      { id: "prj_web", name: "AI 伴学", color: "blue", order: 0, createdAt: "" }, { id: "prj_checkout", name: "教研云", color: "violet", order: 1, createdAt: "" },
    ] as never, tasks: [], poolNameOf, onClose, onOpenCanvas: () => undefined, onExport: () => undefined }));
    expect(labels(renderer)).toEqual(expect.arrayContaining(["打开画布", "重命名", "更改归属项目", "关联任务", "分享", "删除设计"]));
    await press(renderer, "更改归属项目");
    await press(renderer, "教研云");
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
});

describe("NewDesignDialog", () => {
  it("centers on wide web and docks near the top on phones and native", async () => {
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [], agents: [] }));
    const layoutOf = (renderer: ReactTestRenderer) => {
      const node = renderer.root.findAll(candidate => is(candidate, "KeyboardAvoidingView"))[0]!;
      return Object.assign({}, ...[node.props.style].flat(Infinity).filter(Boolean));
    };
    const props = { theme, open: true, defaultPoolId: null, pools: [], tasks: [], onClose: () => undefined };
    const desktop = await render(createElement(NewDesignDialog, props));
    expect(layoutOf(desktop)).toMatchObject({ justifyContent: "center", paddingTop: 0 });
    await act(async () => desktop.unmount());

    host.width = 390;
    const phone = await render(createElement(NewDesignDialog, props));
    expect(layoutOf(phone)).toMatchObject({ justifyContent: "flex-start", paddingTop: 48 });
    await act(async () => phone.unmount());

    host.width = 1200; host.os = "ios";
    const native = await render(createElement(NewDesignDialog, props));
    expect(layoutOf(native)).toMatchObject({ justifyContent: "flex-start", paddingTop: 48 });
    await act(async () => native.unmount());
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
      { id: "prj_web", name: "AI 伴学", repoIds: ["prj_web"], color: "blue", order: 0, createdAt: "" },
    ] as never, tasks: [{ id: "task-1", projectId: "prj_web", kind: "task", title: "拍照诊断接口重构", body: "", status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "prj_web", repoId: null, workType: "requirement", completedAt: null, revision: 1, createdAt: "", updatedAt: "", deletedAt: null }] as never,
    openAgent, onClose }));
    const brief = renderer.root.findAll(node => is(node, "TextInput") && node.props.accessibilityLabel === "你想让 Agent 设计什么？")[0]!;
    await act(async () => { brief.props.onChangeText("设计错题本导出 PDF 的手机端流程"); });
    const submit = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "让 Agent 开始设计")[0]!;
    expect(submit.props.accessibilityState?.disabled ?? false).toBe(false);
    await act(async () => { await submit.props.onPress(); });
    expect(host.calls.find(call => call.name === "project-notes.design-library.start-design")!.input).toEqual({
      brief: "设计错题本导出 PDF 的手机端流程", poolId: "prj_web", noteId: null, profileId: null,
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
        { id: "implementation", name: "实现", provider: "omp", model: "xwv5/deepseek-v4.1-flash", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
        { id: "review", name: "审查", provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "high", notes: "用于代码审查与方案复核" },
      ],
    }));
    host.handlers.set("project-notes.design-library.start-design", async () => ({ agentId: "agent-2", workspaceId: "wks-2" }));
    const renderer = await render(createElement(NewDesignDialog, { theme, open: true, defaultPoolId: null, pools: [], tasks: [], openAgent: vi.fn(), onClose }));
    const brief = renderer.root.findAll(node => is(node, "TextInput") && node.props.accessibilityLabel === "你想让 Agent 设计什么？")[0]!;
    await act(async () => { brief.props.onChangeText("设计移动端首页"); });
    const tree = () => JSON.stringify(renderer.toJSON());
    expect(tree()).toContain("默认 Agent");
    await press(renderer, "执行 Agent");
    expect(tree()).toContain("默认（跟随 Paseo）");
    expect(tree()).toContain("自动使用 Paseo 默认配置");
    expect(tree()).toContain("deepseek-v4.1-flash · Oh My Pi · Full access · Max");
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

  it("renders a centered desktop dialog with safe top clearance, backdrop close and capture Esc", async () => {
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
      expect(dialog.props.style).toMatchObject({ maxWidth: 1440, height: "100%", minHeight: 520, borderRadius: 14 });
      const backdrop = renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.paddingTop === 44)[0]!;
      expect(backdrop.props.style).toMatchObject({ position: "fixed", paddingTop: 44, paddingBottom: 20, paddingHorizontal: 24 });
      const closeBackdrop = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "关闭")[0]!;
      await act(async () => { closeBackdrop.props.onPress(); });
      expect(onClose).toHaveBeenCalledTimes(1);
      const keyListener = listeners.find(item => item.type === "keydown" && item.capture);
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

  it("keeps the compact mobile overlay full-screen without the desktop dialog shell", async () => {
    const renderer = await render(createElement(DesignCanvasOverlayHost, { theme, pending: false, compact: true, onClose: () => undefined,
      focus: { noteId: "task-1", slug: "home" }, designs: [design({ noteId: "task-1", slug: "home" })] }));
    expect(renderer.root.findAll(node => node.props.role === "dialog")).toHaveLength(0);
    expect(renderer.root.findAll(node => is(node, "SafeAreaView")).length).toBeGreaterThan(0);
    expect(renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.paddingTop === 44)).toHaveLength(0);
    await act(async () => renderer.unmount());
  });
});
