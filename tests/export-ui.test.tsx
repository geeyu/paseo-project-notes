import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";

const host = vi.hoisted(() => ({ handlers: new Map<string, (input: unknown) => Promise<unknown>>(), calls: [] as { name: string; input: unknown }[] }));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", Platform: { OS: "web" },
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
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => undefined, useToast: () => ({ show: () => undefined }) };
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
  host.handlers.clear(); host.calls.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.report.list", async () => ({ exports: [] }));
  host.handlers.set("project-notes.design-library.list", async () => ({ designs: [] }));
  host.handlers.set("project-notes.report.export", async input => {
    const title = input !== null && typeof input === "object" && "title" in input && typeof input.title === "string" ? input.title : undefined;
    return {
      id: "exp-1", url: `http://192.168.1.2:8788/s/${"a".repeat(32)}`, title: title ?? "看板", dir: "/tmp/export",
      createdAt: "2026-12-19T00:00:00.000Z", snapshotAt: "2026-12-19T00:00:00.000Z", shareId: "a".repeat(32), host: "192.168.1.2", port: 8788, status: "serving",
    };
  });
});

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(createElement(QueryClientProvider, { client }, createElement(ExportPanel, { theme, open: true, onClose: vi.fn() } as never))); });
  await flush();
  return renderer;
}

describe("export and share panel", () => {
  it("exports the current list in one click with no confirmation checkbox and no legacy jargon", async () => {
    const renderer = await mount();
    const tree = textOf(renderer);
    expect(tree).toContain("导出与分享");
    expect(tree).toContain("当前列表");
    expect(tree).toContain("单个设计稿");
    expect(tree).toContain("任务");
    expect(tree).toContain("设计稿");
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
    expect(textOf(renderer)).toContain("http://192.168.1.2:8788/s/");
    expect(textOf(renderer)).toContain("分享页为只读视图，不含密钥与 Agent 配置");

    await press(renderer, "导出本地文件", "tab");
    await press(renderer, "导出本地文件", "button");
    expect(host.calls.filter(call => call.name === "project-notes.report.export").at(-1)?.input).toMatchObject({ mode: "static" });
    await act(async () => renderer.unmount());
  });

  it("hides task-only content for one design and keeps export disabled until a design is picked", async () => {
    const renderer = await mount();
    await press(renderer, "单个设计稿", "tab");
    await flush();
    const tree = textOf(renderer);
    expect(tree).toContain("设计库还没有设计稿快照。");
    expect(tree).not.toContain("评论与详情");
    const submit = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "生成分享链接" && node.props.accessibilityRole === "button")[0];
    expect(submit!.props.disabled).toBe(true);
    expect(texts(renderer)).toContain("请先选择一个设计稿。");
    await act(async () => renderer.unmount());
  });
});
