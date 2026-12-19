import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  calls: [] as Array<{ name: string; input: unknown }>,
  copies: [] as string[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", Platform: { OS: "web" },
  SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 1200, height: 800, scale: 1, fontScale: 1 }),
}));
vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: (props: { entry: { slug: string }; initialReportId?: string | null }) => createElement("CanvasView", { slug: props.entry.slug, initialReportId: props.initialReportId }),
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
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? createElement("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  return { Icon: "Icon", Modal, TextInput: "TextInput", ScrollView: "ScrollView", copyText: async (text: string) => { host.copies.push(text); }, useToast: () => ({ show: () => {} }) };
});

const { DesignsPanel, DesignsScreen } = await import("../client/designs");
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground"].map(key => [key, "#000000"])) } as never;

const design = (patch: Record<string, unknown>) => ({
  key: "ws-f43a8826ecf9", slug: "delivery", title: "投放系统 · 两块结构", commit: "abcdef1234", createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z",
  archived: false, artboards: ["0 总览", "1 规则"], artboardRefs: [{ id: "a", title: "0 总览", file: "a.html", group: "00 总览" }, { id: "b", title: "1 规则", file: "b.html", group: "01 规则" }],
  folderKey: "ws-f43a8826ecf9", folderTitle: "运营工作区", ...patch,
});
const report = (patch: Record<string, unknown>) => ({
  id: "r-research-1", title: "前期调研报告", kind: "research", format: "markdown", file: "reports/research.md",
  createdBy: "agent", createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z",
  designKey: "ws-f43a8826ecf9", designSlug: "delivery", designTitle: "投放系统 · 两块结构", ...patch,
});
const exportRecord = {
  id: "exp-1", url: "http://192.168.1.10:8788/s/abcdef", dir: "/tmp/export-1", title: "运营看板导出", scope: "board",
  createdAt: "2026-12-18T01:00:00.000Z", snapshotAt: "2026-12-18T01:00:00.000Z", shareId: "a".repeat(32), host: "192.168.1.10", port: 8788,
  status: "serving", itemIds: ["t1"],
};

const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const labels = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const press = async (renderer: ReactTestRenderer, label: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { target.props.onPress(); });
};
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 60 && !check(); i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}
async function mount() {
  const renderer: ReactTestRenderer = await act(async () => create(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    createElement(DesignsPanel, { theme, open: true, onClose: () => undefined }))));
  await waitFor(() => labels(renderer).includes("打开文件夹 运营工作区"));
  return renderer;
}
function seed(stopped = new Set<string>()) {
  host.handlers.set("project-notes.design-library.list", async () => ({
    designs: [
      design({ slug: "delivery", title: "投放系统 · 两块结构", lifecycleState: "in_review", openDecisions: 2, reportCount: 2 }),
      design({ key: "ws-archived", slug: "old", title: "已归档设计", folderKey: "ws-archived", folderTitle: "历史项目", archived: true, lifecycleState: "approved", activeBaseline: "v1.0", reportCount: 0 }),
      design({ key: "reports", slug: "legacy", title: "旧版报告", kind: "report", folderKey: "reports", folderTitle: "报告", folderNote: "历史报告", artboardRefs: [], artboards: [] }),
    ],
    folders: [{ key: "reports", title: "报告", note: "历史报告" }, { key: "ws-empty", title: "空项目", note: "" }],
    attachedReports: [
      report({}),
      report({ id: "r-verify-1", title: "实现还原验收报告", kind: "verify", format: "compare", file: "reports/verify.json" }),
    ],
  }));
  host.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [], filters: [] }));
  host.handlers.set("project-notes.report.list", async () => ({ exports: [{ ...exportRecord, status: stopped.has("exp-1") ? "stopped" : "serving" }] }));
  host.handlers.set("project-notes.report.stop", async (input: unknown) => {
    const id = (input as { id: string }).id;
    stopped.add(id);
    return { id, status: "stopped", serverStopped: true };
  });
  host.handlers.set("project-notes.report.export", async () => ({
    id: "exp-2", url: "http://192.168.1.10:8788/s/bbbb", title: "运营看板导出", dir: "/tmp/export-2",
    createdAt: "2026-12-19T01:00:00.000Z", snapshotAt: "2026-12-19T01:00:00.000Z", shareId: "b".repeat(32), host: "192.168.1.10", port: 8788, status: "serving",
  }));
}

describe("design library dual tabs", () => {
  beforeEach(() => { (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true; });
  it("filters report folders out of the designs tab and shows real business badges on design cards", async () => {
    host.calls.length = 0;
    seed();
    const renderer = await mount();
    expect(labels(renderer)).toContain("打开文件夹 运营工作区");
    expect(labels(renderer)).toContain("打开文件夹 历史项目");
    expect(labels(renderer)).not.toContain("打开文件夹 报告");
    expect(textOf(renderer)).toContain("待确认/修订");
    await press(renderer, "打开文件夹 运营工作区");
    expect(labels(renderer)).toContain("打开设计稿白板：投放系统 · 两块结构");
    expect(textOf(renderer)).toContain("待确认");
    expect(textOf(renderer)).toContain("2 章节 · 2 画板 · 2 报告");
    await act(async () => renderer.unmount());
  });

  it("merges attached and legacy reports with type filters, lists exports, stops a share and re-exports it", async () => {
    host.calls.length = 0;
    const stopped = new Set<string>();
    seed(stopped);
    const renderer = await mount();
    await press(renderer, "报告与导出");
    await waitFor(() => labels(renderer).includes("打开报告：前期调研报告") && textOf(renderer).includes("运营看板导出"));
    expect(labels(renderer)).toEqual(expect.arrayContaining(["打开报告：前期调研报告", "打开报告：实现还原验收报告", "打开报告：旧版报告"]));
    expect(textOf(renderer)).toContain("外发只读分享记录");
    expect(textOf(renderer)).toContain("运行中");

    await press(renderer, "验收对照");
    expect(labels(renderer)).toContain("打开报告：实现还原验收报告");
    expect(labels(renderer)).not.toContain("打开报告：前期调研报告");
    expect(labels(renderer)).not.toContain("打开报告：旧版报告");

    await press(renderer, "停止服务");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.report.stop"));
    expect(host.calls.find(call => call.name === "project-notes.report.stop")!.input).toEqual({ id: "exp-1" });
    await waitFor(() => textOf(renderer).includes("已停止"));

    await press(renderer, "按相同范围重新导出");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.report.export"));
    expect(host.calls.find(call => call.name === "project-notes.report.export")!.input).toMatchObject({ scope: { kind: "board" }, title: "运营看板导出", mode: "lan" });
    await act(async () => renderer.unmount());
  });

  it("shows recently updated designs on the home screen and folds empty folders by default", async () => {
    host.calls.length = 0;
    seed();
    const renderer = await mount();
    expect(textOf(renderer)).toContain("最近更新");
    expect(textOf(renderer)).toContain("按项目分组");
    expect(textOf(renderer)).toContain("空文件夹（1）");
    expect(labels(renderer)).not.toContain("打开文件夹 空项目");
    // One tap on a recent row opens the canvas without first opening its folder.
    await press(renderer, "打开设计稿白板：投放系统 · 两块结构");
    await waitFor(() => renderer.root.findAll(node => String(node.type) === "CanvasView").length > 0);
    expect(renderer.root.findAll(node => String(node.type) === "CanvasView")[0]!.props.slug).toBe("delivery");
    await act(async () => renderer.unmount());
    const second = await mount();
    await press(second, "空文件夹（1）");
    expect(labels(second)).toContain("打开文件夹 空项目");
    await act(async () => second.unmount());
  });

  it("mounts the standalone designs screen without an outer query provider", async () => {
    host.calls.length = 0;
    seed();
    const openScreen = vi.fn();
    const renderer: ReactTestRenderer = await act(async () => create(createElement(DesignsScreen, {
      theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" }, params: {}, openScreen,
    } as never)));
    await waitFor(() => labels(renderer).includes("打开文件夹 运营工作区"));
    expect(textOf(renderer)).toContain("最近更新");
    await act(async () => renderer.unmount());
  });

  it("opens a design directly on the attached report an entry points to", async () => {
    host.calls.length = 0;
    seed();
    const renderer = await mount();
    await press(renderer, "报告与导出");
    await waitFor(() => labels(renderer).includes("打开报告：实现还原验收报告"));
    await press(renderer, "打开报告：实现还原验收报告");
    const canvas = renderer.root.findAll(node => String(node.type) === "CanvasView")[0]!;
    expect(canvas.props.slug).toBe("delivery");
    expect(canvas.props.initialReportId).toBe("r-verify-1");
    await act(async () => renderer.unmount());
  });
});
