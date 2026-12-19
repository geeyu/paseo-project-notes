import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  calls: [] as { name: string; input: unknown }[],
  os: "web",
  openURL: (async (_url: string) => undefined) as (url: string) => Promise<void>,
  toasts: [] as { message: string; variant?: string }[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { get OS() { return host.os; } },
  Linking: { openURL: (url: string) => host.openURL(url) },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 900, height: 700, scale: 1, fontScale: 1 }),
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    const parsed = await contract.input.parseAsync(input);
    host.calls.push({ name: contract.name, input: parsed });
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed));
  },
}));
vi.mock("@getpaseo/plugin/client/react-native", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? createElement("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => undefined,
    useToast: () => ({ show: (message: string, options?: { variant?: string }) => { host.toasts.push({ message, ...(options?.variant ? { variant: options.variant } : {}) }); } }) };
});

const { ExportPanel } = await import("../client/export");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#111111"])) } as never;
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const texts = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((child): child is string => typeof child === "string");
const press = async (renderer: ReactTestRenderer, label: string, role?: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label && (!role || node.props.accessibilityRole === role))[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { await target.props.onPress(); });
};
const flush = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
};

beforeEach(() => {
  host.handlers.clear(); host.calls.length = 0; host.os = "web"; host.openURL = async () => undefined; host.toasts.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.report.list", async () => ({ exports: [] }));
  host.handlers.set("project-notes.design-library.list", async () => ({ designs: [] }));
  host.handlers.set("project-notes.report.export", async input => {
    const title = input !== null && typeof input === "object" && "title" in input && typeof input.title === "string" ? input.title : undefined;
    return {
      id: "exp-1", url: `http://192.168.1.2:18788/s/${"a".repeat(32)}`, title: title ?? "看板", dir: "/tmp/export",
      createdAt: "2026-12-19T00:00:00.000Z", snapshotAt: "2026-12-19T00:00:00.000Z", shareId: "a".repeat(32), host: "192.168.1.2", port: 18788, status: "serving",
    };
  });
});

async function mount(extra: Record<string, unknown> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(createElement(QueryClientProvider, { client }, createElement(ExportPanel, { theme, open: true, onClose: vi.fn(), ...extra } as never))); });
  await flush();
  return renderer;
}

describe("export and share panel", () => {
  it("exports the current list in one click with no confirmation checkbox and no legacy jargon", async () => {
    const renderer = await mount();
    const tree = textOf(renderer);
    expect(tree).toContain("导出与分享");
    expect(tree).toContain("整个看板");
    expect(tree).toContain("单个设计");
    expect(tree).toContain("任务");
    expect(tree).toContain("设计");
    expect(tree).toContain("评论与详情");
    expect(tree).toContain("局域网分享链接");
    expect(tree).toContain("导出本地文件");
    expect(tree).not.toContain("Space 页面清单");
    expect(tree).not.toContain("启动记录");
    expect(tree).not.toContain("127.0.0.1");
    expect(tree).not.toContain("0.0.0.0");
    expect(tree).not.toContain("我已确认");
    const submit = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "生成分享链接" && node.props.accessibilityRole === "button")[0];
    expect(submit).toBeDefined();
    expect(submit!.props.disabled).not.toBe(true);
    await act(async () => { await submit!.props.onPress(); });
    expect(host.calls.find(call => call.name === "project-notes.report.export")!.input).toEqual({
      scope: { kind: "board" },
      include: { notes: true, designs: true, comments: true, spacePages: false, launches: false },
      mode: "lan",
    });
    expect(textOf(renderer)).toContain("http://192.168.1.2:18788/s/");
    expect(textOf(renderer)).toContain("分享页为只读视图，不含密钥与 Agent 配置");

    await press(renderer, "导出本地文件", "tab");
    await press(renderer, "导出本地文件", "button");
    expect(host.calls.filter(call => call.name === "project-notes.report.export").at(-1)?.input).toMatchObject({ mode: "static" });
    await act(async () => renderer.unmount());
  });

  it("hides task-only content for one design and keeps export disabled until a design is picked", async () => {
    const renderer = await mount();
    await press(renderer, "单个设计", "tab");
    await flush();
    const tree = textOf(renderer);
    expect(tree).toContain("设计库还没有设计快照。");
    expect(tree).not.toContain("评论与详情");
    const submit = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "生成分享链接" && node.props.accessibilityRole === "button")[0];
    expect(submit!.props.disabled).toBe(true);
    expect(texts(renderer)).toContain("请先选择一个设计。");
    await act(async () => renderer.unmount());
  });

  it("opens a share link with Linking.openURL on native and toasts when it fails", async () => {
    const renderer = await mount();
    const submit = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "生成分享链接" && node.props.accessibilityRole === "button")[0];
    await act(async () => { await submit!.props.onPress(); });
    await flush();
    const opened: string[] = [];
    host.os = "ios";
    host.openURL = async url => { opened.push(url); };
    await press(renderer, "在浏览器打开", "button");
    await flush();
    expect(opened).toEqual([`http://192.168.1.2:18788/s/${"a".repeat(32)}`]);
    host.openURL = async () => { throw new Error("denied"); };
    await press(renderer, "在浏览器打开", "button");
    await flush();
    expect(host.toasts.at(-1)).toEqual({ message: "打开结果失败：denied", variant: "error" });
    await act(async () => renderer.unmount());
  });

  it("filters designs with a search field and caps the design list height", async () => {
    host.handlers.set("project-notes.design-library.list", async () => ({
      designs: [
        { key: "design-a", slug: "home", title: "首页设计", commit: "", createdAt: "2026-12-19T00:00:00.000Z", archived: false, artboards: [] },
        { key: "design-b", slug: "settings", title: "设置页设计", commit: "", createdAt: "2026-12-19T00:00:00.000Z", archived: false, artboards: [] },
      ],
    }));
    const renderer = await mount();
    await press(renderer, "单个设计", "tab");
    await flush();
    expect(textOf(renderer)).toContain("首页设计");
    expect(textOf(renderer)).toContain("设置页设计");
    const search = renderer.root.findAll(node => is(node, "TextInput") && node.props.accessibilityLabel === "搜索任务标题、Space、设计描述…")[0];
    expect(search).toBeDefined();
    await act(async () => { search!.props.onChangeText("设置"); });
    expect(textOf(renderer)).toContain("设置页设计");
    expect(textOf(renderer)).not.toContain("首页设计");
    const scrolls = renderer.root.findAll(node => is(node, "ScrollView") && typeof (node.props.style as { maxHeight?: unknown } | undefined)?.maxHeight === "number");
    expect(scrolls.length).toBeGreaterThan(0);
    await act(async () => renderer.unmount());
  });

  it("shows a minimal single-design share card without the global list or export history", async () => {
    host.handlers.set("project-notes.report.list", async () => ({
      exports: [{ id: "exp-1", url: `http://192.168.1.2:18788/s/${"a".repeat(32)}`, title: "旧导出", dir: "/tmp/export", scope: "board",
        createdAt: "2026-12-19T00:00:00.000Z", snapshotAt: "2026-12-19T00:00:00.000Z", shareId: "a".repeat(32), host: "192.168.1.2", port: 18788, status: "serving" }],
    }));
    host.handlers.set("project-notes.design-library.list", async () => ({
      designs: [{ key: "note-1", slug: "home", title: "首页改版", commit: "", createdAt: "2026-12-19T00:00:00.000Z", archived: false, artboards: [] }],
    }));
    const renderer = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    const tree = textOf(renderer);
    expect(tree).toContain("分享设计");
    expect(tree).toContain("首页改版");
    expect(tree).toContain("分享页为只读视图，不含密钥与 Agent 配置");
    expect(tree).toContain("局域网链接");
    expect(tree).not.toContain("范围");
    expect(tree).not.toContain("选择设计");
    expect(tree).not.toContain("包含内容");
    expect(tree).not.toContain("导出标题");
    expect(tree).not.toContain("最近导出");
    expect(tree).not.toContain("旧导出");
    expect(tree).not.toContain("设计库还没有设计快照");
    expect(host.calls.some(call => call.name === "project-notes.design-library.list")).toBe(false);
    expect(host.calls.some(call => call.name === "project-notes.report.list")).toBe(false);
    await press(renderer, "生成分享链接", "button");
    await flush();
    expect(host.calls.find(call => call.name === "project-notes.report.export")!.input).toEqual({
      scope: { kind: "design", key: "note-1", slug: "home" },
      include: { notes: true, designs: true, comments: true, spacePages: false, launches: false },
      mode: "lan",
    });
    expect(textOf(renderer)).toContain("http://192.168.1.2:18788/s/");
    expect(renderer.root.findAll(node => is(node, "Pressable") && ["复制链接", "在浏览器打开", "停止"].includes(node.props.accessibilityLabel ?? ""))).toHaveLength(3);
    await press(renderer, "导出本地文件", "tab");
    await press(renderer, "导出到本地", "button");
    await flush();
    expect(host.calls.filter(call => call.name === "project-notes.report.export").at(-1)?.input).toMatchObject({ mode: "static" });
    await act(async () => renderer.unmount());
  });

  it("keeps the error banner outside the scrolling body", async () => {
    host.handlers.set("project-notes.report.export", async () => { throw new Error("boom"); });
    const renderer = await mount();
    const submit = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "生成分享链接" && node.props.accessibilityRole === "button")[0];
    await act(async () => { await submit!.props.onPress(); });
    await flush();
    const alert = renderer.root.findAll(node => is(node, "View") && node.props.accessibilityRole === "alert")[0];
    expect(alert).toBeDefined();
    expect(textOf(renderer)).toContain("boom");
    let ancestor: ReactTestInstance | null = alert ?? null;
    while (ancestor) {
      expect(ancestor.type).not.toBe("ScrollView");
      ancestor = ancestor.parent;
    }
    expect(renderer.root.findAll(node => is(node, "ScrollView")).length).toBeGreaterThan(0);
    await act(async () => renderer.unmount());
  });
});
