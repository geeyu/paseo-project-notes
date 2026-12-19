import { describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";

// The library home is folders first: designs sharing a workspace/task folder sit behind one folder card,
// and only opening that folder lists its designs.
const host = vi.hoisted(() => ({ handlers: new Map<string, (input: unknown) => Promise<unknown>>(), canvasProps: [] as Array<Record<string, unknown>> }));
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", Platform: { OS: "web" },
  SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 1200, height: 800, scale: 1, fontScale: 1 }),
}));
vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: (props: { entry: { slug: string } } & Record<string, unknown>) => {
    host.canvasProps.push(props);
    return createElement("CanvasView", { slug: props.entry.slug });
  },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({}),
  useAgent: () => null,
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    const parsed = await contract.input.parseAsync(input);
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed));
  },
}));
vi.mock("@getpaseo/plugin/client/react-native", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? createElement("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  return { Icon: "Icon", Modal, TextInput: "TextInput", ScrollView: "ScrollView", copyText: async () => {}, useToast: () => ({ show: () => {} }) };
});

const { DesignsPanel } = await import("../client/designs");
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground"].map(key => [key, "#000000"])) } as never;
const design = (patch: Record<string, unknown>) => ({
  key: "ws-f43a8826ecf9", slug: "delivery", title: "投放系统 · 两块结构", commit: "", createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
  archived: false, artboards: ["0 总览", "1 规则"], artboardRefs: [{ id: "a", title: "0 总览", file: "a.html", group: "00 总览" }, { id: "b", title: "1 规则", file: "b.html", group: "01 规则" }],
  folderKey: "ws-f43a8826ecf9", folderTitle: "运营工作区", ...patch,
});

describe("DesignsPanel folders", () => {
  it("shows folders first and lists the folder's designs only after opening it", async () => {
    host.handlers.set("project-notes.design-library.list", async () => ({ designs: [
      design({ slug: "delivery", title: "投放系统 · 两块结构" }),
      design({ slug: "ops-home", title: "运营平台首页重设计" }),
      design({ key: "ws-1d5cf2dc12c4", slug: "fengjing", title: "风景设计", folderKey: "ws-1d5cf2dc12c4", folderTitle: "另一个工作区", artboardRefs: [], artboards: [] }),
    ] }));
    host.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [], filters: [] }));
    const renderer: ReactTestRenderer = await act(async () => create(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      createElement(DesignsPanel, { theme, open: true, onClose: () => undefined }))));
    for (let i = 0; i < 20 && !renderer.root.findAll(node => String(node.type) === "Pressable" && String(node.props.accessibilityLabel ?? "").includes("打开文件夹")).length; i += 1) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    }
    const labels = () => renderer.root.findAll(node => String(node.type) === "Pressable").map(node => String(node.props.accessibilityLabel ?? ""));
    expect(labels()).toContain("打开文件夹 运营工作区");
    expect(labels()).toContain("打开文件夹 另一个工作区");
    // Recent designs are one tap away on the home screen; opening a folder narrows the list to that project.
    expect(labels()).toContain("打开设计稿白板：投放系统 · 两块结构");
    const folder = renderer.root.findAll(node => String(node.type) === "Pressable" && node.props.accessibilityLabel === "打开文件夹 运营工作区")[0]!;
    await act(async () => { folder.props.onPress(); });
    expect(labels().some(label => label.includes("打开设计稿白板：投放系统 · 两块结构"))).toBe(true);
    expect(labels().some(label => label.includes("打开设计稿白板：运营平台首页重设计"))).toBe(true);
    expect(labels().some(label => label.includes("风景设计"))).toBe(false);
  });
  it("opens straight into the task's design when opened directly from a task card", async () => {
    host.handlers.set("project-notes.design-library.list", async () => ({ designs: [
      design({ key: "note-task-1", slug: "today-focus", title: "随手记 · 今日一页", noteId: "task-1", folderKey: "note-task-1", folderTitle: "随手记" }),
      design({ key: "ws-f43a8826ecf9", slug: "delivery", title: "投放系统", folderKey: "ws-f43a8826ecf9", folderTitle: "运营工作区" }),
    ] }));
    host.handlers.set("project-notes.taxonomy.read", async () => ({ pools: [], modules: [] }));
    const renderer: ReactTestRenderer = await act(async () => create(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      createElement(DesignsPanel, { theme, open: true, direct: true, focusNoteId: "task-1", onClose: () => undefined }))));
    for (let i = 0; i < 30 && !renderer.root.findAll(node => String(node.type) === "CanvasView").length; i += 1) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    }
    const canvases = renderer.root.findAll(node => String(node.type) === "CanvasView");
    expect(canvases).toHaveLength(1);
    expect(canvases[0]!.props.slug).toBe("today-focus");
    const labels = renderer.root.findAll(node => String(node.type) === "Pressable").map(node => String(node.props.accessibilityLabel ?? ""));
    expect(labels.some(label => label.includes("打开文件夹"))).toBe(false);
  });
  it("renders only the canvas itself when a design is selected and forwards close, rename and storage actions", async () => {
    host.canvasProps.length = 0;
    host.handlers.set("project-notes.design-library.list", async () => ({ designs: [
      design({ key: "note-task-1", slug: "today-focus", title: "随手记 · 今日一页", noteId: "task-1", folderKey: "note-task-1", folderTitle: "随手记" }),
    ] }));
    host.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [], modules: [] }));
    const onClose = vi.fn();
    const renderer: ReactTestRenderer = await act(async () => create(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      createElement(DesignsPanel, { theme, open: true, direct: true, focusNoteId: "task-1", onClose }))));
    for (let i = 0; i < 30 && host.canvasProps.length === 0; i += 1) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    }
    const tree = JSON.stringify(renderer.toJSON());
    expect(tree).not.toContain("存储与保留");
    expect(tree).not.toContain("返回看板");
    expect(renderer.root.findAll(node => String(node.type) === "SafeAreaView")).toHaveLength(1);
    const props = host.canvasProps.at(-1)!;
    expect(typeof props.onClose).toBe("function");
    expect(typeof props.onRenameDesign).toBe("function");
    expect(typeof props.onOpenStorage).toBe("function");
    await act(async () => { (props.onClose as () => void)(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });
});
