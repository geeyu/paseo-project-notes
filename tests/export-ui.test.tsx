import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  calls: [] as { name: string; input: unknown }[],
  os: "web",
  openURL: (async (_url: string) => undefined) as (url: string) => Promise<void>,
  copied: [] as string[],
  copyImpl: null as null | ((text: string) => Promise<void>),
  toasts: [] as { message: string; variant?: string }[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { get OS() { return host.os; } },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 900, height: 700, scale: 1, fontScale: 1 }),
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: (url: string) => host.openURL(url),
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    const parsed = await contract.input.parseAsync(input);
    host.calls.push({ name: contract.name, input: parsed });
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed));
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? createElement("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async (text: string) => { if (host.copyImpl) return host.copyImpl(text); host.copied.push(text); },
    useToast: () => ({ show: (message: string, options?: { variant?: string }) => { host.toasts.push({ message, ...(options?.variant ? { variant: options.variant } : {}) }); } }) };
});

const { ExportPanel, displayShareUrl } = await import("../client/export");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#111111"])) } as never;
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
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
const servingRecord = (patch: Record<string, unknown> = {}) => ({
  id: "exp-1", url: `http://192.168.1.2:18788/s/${"a".repeat(32)}`, title: "首页改版", scope: "design", designKey: "note-1", designSlug: "home",
  dir: "/tmp/export", createdAt: "2026-12-19T00:00:00.000Z", snapshotAt: "2026-12-19T00:00:00.000Z", shareId: "a".repeat(32), host: "192.168.1.2", port: 18788, status: "serving", ...patch,
});
const defaultCandidates = [
  { address: "192.168.1.2", kind: "lan", label: "局域网 en0" },
  { address: "100.64.0.10", kind: "virtual", label: "虚拟网卡 utun4" },
  { address: "127.0.0.1", kind: "local", label: "本机" },
];
const listResult = (exports: unknown, extra: Record<string, unknown> = {}) => ({ exports, shareConfig: { mode: "lan" }, hostCandidates: defaultCandidates, ...extra });

beforeEach(() => {
  host.handlers.clear(); host.calls.length = 0; host.os = "web"; host.openURL = async () => undefined; host.copied.length = 0; host.copyImpl = null; host.toasts.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.report.list", async () => listResult([]));
  host.handlers.set("project-notes.report.share-config", async input => input);
  host.handlers.set("project-notes.report.stop", async input => ({ id: (input as { id: string }).id, status: "stopped", serverStopped: true }));
  host.handlers.set("project-notes.report.export", async input => {
    const title = input !== null && typeof input === "object" && "title" in input && typeof input.title === "string" ? input.title : undefined;
    const staticMode = input !== null && typeof input === "object" && "mode" in input && input.mode === "static";
    return {
      id: "exp-new", url: staticMode ? "file:///tmp/export/index.html" : `http://192.168.1.2:18788/s/${"a".repeat(32)}`, title: title ?? "首页改版", dir: "/tmp/export",
      createdAt: "2026-12-19T00:00:00.000Z", snapshotAt: "2026-12-19T00:00:00.000Z", shareId: "a".repeat(32), host: "192.168.1.2", port: 18788, status: staticMode ? "exported" : "serving",
    };
  });
});

afterEach(() => { vi.unstubAllGlobals(); });

async function mount(extra: Record<string, unknown> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(createElement(QueryClientProvider, { client }, createElement(ExportPanel, { theme, open: true, onClose: vi.fn(), ...extra } as never))); });
  await flush();
  return renderer;
}

describe("displayShareUrl", () => {
  const share = `http://192.168.1.2:18788/s/${"a".repeat(32)}/`;
  it("rewrites to the remote web host and keeps loopback and native links on the LAN address", () => {
    vi.stubGlobal("location", { hostname: "100.64.0.10" });
    expect(displayShareUrl(share)).toBe(`http://100.64.0.10:18788/s/${"a".repeat(32)}/`);
    vi.stubGlobal("location", { hostname: "localhost" });
    expect(displayShareUrl(share)).toBe(share);
    vi.stubGlobal("location", { hostname: "127.0.0.1" });
    expect(displayShareUrl(share)).toBe(share);
    host.os = "ios";
    vi.stubGlobal("location", { hostname: "100.64.0.10" });
    expect(displayShareUrl(share)).toBe(share);
  });

  it("never turns internal app/file or dotless hostnames into share links", () => {
    for (const hostname of ["app", "file", "internal-host", "localhost"]) {
      vi.stubGlobal("location", { hostname });
      expect(displayShareUrl(share)).not.toContain(`http://${hostname}`);
      if (hostname !== "localhost") expect(displayShareUrl(share)).toBe(share);
    }
    expect(displayShareUrl(`http://app:18788/s/${"a".repeat(32)}/`, { mode: "lan" }, [{ address: "100.64.0.10", kind: "lan", label: "局域网" }]))
      .toBe(`http://100.64.0.10:18788/s/${"a".repeat(32)}/`);
    expect(displayShareUrl(`http://app:18788/s/${"a".repeat(32)}/`, { mode: "local" }))
      .toBe(`http://127.0.0.1:18788/s/${"a".repeat(32)}/`);
  });

  it("formats share links for the configured address mode and candidates", async () => {
    host.handlers.set("project-notes.report.list", async () => listResult([servingRecord()], {
      shareConfig: { mode: "lan" },
      hostCandidates: [{ address: "100.64.0.10", kind: "lan", label: "局域网 en0" }, { address: "127.0.0.1", kind: "local", label: "本机" }],
    }));
    const renderer = await mount();
    expect(textOf(renderer)).toContain(`http://100.64.0.10:18788/s/${"a".repeat(32)}`);
    expect(textOf(renderer)).not.toContain("http://192.168.1.2");
    await act(async () => renderer.unmount());

    const single = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    expect(textOf(single)).toContain(`http://100.64.0.10:18788/s/${"a".repeat(32)}`);
    expect(textOf(single)).not.toContain("http://192.168.1.2");
    expect(textOf(single)).not.toContain("http://app");
    await act(async () => single.unmount());
  });

  it("persists local, quick candidate and custom addresses and updates every link immediately", async () => {
    host.handlers.set("project-notes.report.list", async () => listResult([servingRecord()]));
    const renderer = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    let tree = textOf(renderer);
    expect(tree).toContain("访问地址设置");
    expect(tree).not.toContain("局域网 (192.168.1.2)");
    await press(renderer, "访问地址设置");
    await flush();
    tree = textOf(renderer);
    expect(tree).toContain("访问地址");
    expect(tree).toContain("局域网 (192.168.1.2)");
    expect(tree).toContain("本机 (127.0.0.1)");
    expect(tree).toContain("自定义地址");
    expect(tree).toContain("100.64.0.10");

    await press(renderer, "本机 (127.0.0.1)");
    await flush();
    expect(host.calls.find(call => call.name === "project-notes.report.share-config")!.input).toEqual({ mode: "local" });
    expect(textOf(renderer)).toContain(`http://127.0.0.1:18788/s/${"a".repeat(32)}`);

    await press(renderer, "100.64.0.10");
    await flush();
    expect(host.calls.filter(call => call.name === "project-notes.report.share-config").at(-1)!.input).toEqual({ mode: "custom", customOrigin: "100.64.0.10" });
    expect(textOf(renderer)).toContain(`http://100.64.0.10:18788/s/${"a".repeat(32)}`);

    await press(renderer, "自定义地址");
    await flush();
    const input = renderer.root.findAll(node => is(node, "TextInput") && node.props.accessibilityLabel === "自定义访问地址")[0]!;
    await act(async () => { input.props.onChangeText("https://share.example.com"); });
    await press(renderer, "保存", "button");
    await flush();
    expect(host.calls.filter(call => call.name === "project-notes.report.share-config").at(-1)!.input).toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    tree = textOf(renderer);
    expect(tree).toContain(`https://share.example.com/s/${"a".repeat(32)}`);
    expect(tree).not.toContain("http://app");
    await act(async () => renderer.unmount());
  });
});

describe("share manager", () => {
  it("lists only active shares, shows the count and stops a share immediately", async () => {
    host.handlers.set("project-notes.report.list", async () => listResult([
      servingRecord(),
      servingRecord({ id: "exp-old", title: "旧导出记录", status: "stopped", scope: "board", url: `http://192.168.1.2:18788/s/${"b".repeat(32)}` }),
    ]));
    const renderer = await mount();
    const tree = textOf(renderer);
    expect(tree).toContain("分享管理");
    expect(tree).toContain("1 个进行中");
    expect(tree).toContain("首页改版");
    expect(tree).toContain("分享中");
    expect(tree).toContain("复制链接");
    expect(tree).toContain("打开");
    expect(tree).toContain("停止分享");
    expect(tree).toContain("只读局域网分享，关闭后链接立即失效，不保留过期历史");
    expect(tree).not.toContain("旧导出记录");
    expect(tree).not.toContain("整个看板");
    expect(tree).not.toContain("单个设计");
    expect(tree).not.toContain("包含内容");
    expect(tree).not.toContain("导出标题");
    expect(tree).not.toContain("最近导出");
    expect(tree).not.toContain("已停止");
    expect(tree).not.toContain("生成分享链接");
    await press(renderer, "停止分享", "button");
    await flush();
    expect(host.calls.find(call => call.name === "project-notes.report.stop")!.input).toEqual({ id: "exp-1" });
    expect(textOf(renderer)).toContain("当前没有正在分享的设计");
    expect(textOf(renderer)).not.toContain("首页改版");
    expect(host.toasts.at(-1)).toEqual({ message: "已停止分享，链接已失效", variant: "success" });
    await act(async () => renderer.unmount());
  });

  it("shows a clean empty state when nothing is being shared", async () => {
    const renderer = await mount();
    const tree = textOf(renderer);
    expect(tree).toContain("当前没有正在分享的设计");
    expect(tree).toContain("在任意设计横条或画布菜单点击「分享」即可生成只读链接");
    expect(tree).not.toContain("最近导出");
    await act(async () => renderer.unmount());
  });

  it("shows the existing share directly for one design without creating a second one", async () => {
    host.handlers.set("project-notes.report.list", async () => listResult([servingRecord()]));
    const renderer = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    const tree = textOf(renderer);
    expect(tree).toContain("分享设计");
    expect(tree).toContain("首页改版");
    expect(tree).toContain(`http://192.168.1.2:18788/s/${"a".repeat(32)}`);
    expect(tree).toContain("复制链接");
    expect(tree).toContain("打开");
    expect(tree).toContain("停止分享");
    expect(tree).not.toContain("生成分享链接");
    expect(host.calls.some(call => call.name === "project-notes.report.export")).toBe(false);
    await press(renderer, "停止分享", "button");
    await flush();
    expect(host.calls.find(call => call.name === "project-notes.report.stop")!.input).toEqual({ id: "exp-1" });
    expect(textOf(renderer)).toContain("生成分享链接");
    await act(async () => renderer.unmount());
  });

  it("creates a single-design LAN link or local export from the minimal card", async () => {
    const renderer = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    const tree = textOf(renderer);
    expect(tree).toContain("分享页为只读视图，不含密钥与 Agent 配置");
    expect(tree).toContain("局域网链接");
    expect(tree).toContain("导出本地文件");
    expect(tree).not.toContain("范围");
    expect(tree).not.toContain("包含内容");
    expect(tree).not.toContain("导出标题");
    await press(renderer, "生成分享链接", "button");
    await flush();
    expect(host.calls.find(call => call.name === "project-notes.report.export")!.input).toEqual({
      scope: { kind: "design", key: "note-1", slug: "home" },
      include: { notes: true, designs: true, comments: true, spacePages: false, launches: false },
      mode: "lan",
    });
    expect(textOf(renderer)).toContain(`http://192.168.1.2:18788/s/${"a".repeat(32)}`);
    expect(textOf(renderer)).not.toContain("生成分享链接");
    expect(host.copied).toEqual([`http://192.168.1.2:18788/s/${"a".repeat(32)}/`]);
    expect(host.toasts.at(-1)).toEqual({ message: "分享链接已生成并复制到剪贴板", variant: "success" });
    await act(async () => renderer.unmount());

    const second = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    await press(second, "导出本地文件", "tab");
    await press(second, "导出到本地", "button");
    await flush();
    expect(host.calls.filter(call => call.name === "project-notes.report.export").at(-1)!.input).toMatchObject({ mode: "static" });
    expect(textOf(second)).toContain("file:///tmp/export/index.html");
    await act(async () => second.unmount());
  });

  it("puts the single design first, collapses address settings below it, shows the live bind host and toggles allowAllInterfaces", async () => {
    let config: Record<string, unknown> = { mode: "lan" };
    host.handlers.set("project-notes.report.list", async () => listResult([], { shareConfig: config, hubBindHost: "192.168.1.2" }));
    host.handlers.set("project-notes.report.share-config", async input => { config = input as Record<string, unknown>; return config; });
    const renderer = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    const tree = () => textOf(renderer);
    expect(tree().indexOf("首页改版")).toBeLessThan(tree().indexOf("访问地址设置"));
    expect(tree()).toContain("分享页为只读视图，不含密钥与 Agent 配置");
    expect(tree()).not.toContain("当前监听：192.168.1.2");
    await press(renderer, "访问地址设置");
    await flush();
    expect(tree()).toContain("当前监听：192.168.1.2");
    const toggle = () => renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "允许跨网卡监听 (0.0.0.0)")[0]!;
    expect(toggle().props.accessibilityState).toMatchObject({ checked: false });
    await act(async () => { await toggle().props.onPress(); });
    await flush();
    expect(host.calls.filter(call => call.name === "project-notes.report.share-config").at(-1)!.input).toEqual({ mode: "lan", allowAllInterfaces: true });
    expect(toggle().props.accessibilityState).toMatchObject({ checked: true });
    await act(async () => { await toggle().props.onPress(); });
    await flush();
    expect(host.calls.filter(call => call.name === "project-notes.report.share-config").at(-1)!.input).toEqual({ mode: "lan", allowAllInterfaces: false });
    await act(async () => renderer.unmount());
  });

  it("opens a share link with Paseo openExternalUrl and toasts when it fails", async () => {
    host.handlers.set("project-notes.report.list", async () => listResult([servingRecord()]));
    const renderer = await mount();
    const opened: string[] = [];
    host.os = "ios";
    host.openURL = async url => { opened.push(url); };
    await press(renderer, "打开", "button");
    await flush();
    expect(opened).toEqual([`http://192.168.1.2:18788/s/${"a".repeat(32)}/`]);
    host.openURL = async () => { throw new Error("denied"); };
    await press(renderer, "打开", "button");
    await flush();
    expect(host.toasts.at(-1)).toEqual({ message: "打开结果失败：denied", variant: "error" });
    await act(async () => renderer.unmount());
  });

  it("shows an error toast when copying a share link fails", async () => {
    host.handlers.set("project-notes.report.list", async () => listResult([servingRecord()]));
    host.copyImpl = async () => { throw new Error("clipboard denied"); };
    const renderer = await mount();
    await press(renderer, "复制链接", "button");
    await flush();
    expect(host.toasts.at(-1)).toEqual({ message: "复制失败，请手动复制上方链接", variant: "error" });
    await act(async () => renderer.unmount());
  });

  it("refreshes the snapshot and exports a local offline package from the single-design serving card", async () => {
    host.handlers.set("project-notes.report.list", async () => listResult([servingRecord()]));
    const renderer = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    expect(textOf(renderer)).toContain("刷新快照");
    expect(textOf(renderer)).toContain("导出本地离线包");

    await press(renderer, "刷新快照", "button");
    await flush();
    expect(host.calls.filter(call => call.name === "project-notes.report.export").at(-1)!.input).toMatchObject({
      scope: { kind: "design", key: "note-1", slug: "home" },
      mode: "lan",
    });
    expect(host.toasts.at(-1)).toEqual({ message: "分享快照已刷新", variant: "success" });

    await press(renderer, "导出本地离线包", "button");
    await flush();
    expect(host.calls.filter(call => call.name === "project-notes.report.export").at(-1)!.input).toMatchObject({
      scope: { kind: "design", key: "note-1", slug: "home" },
      mode: "static",
    });
    expect(textOf(renderer)).toContain(`http://192.168.1.2:18788/s/${"a".repeat(32)}`);
    expect(textOf(renderer)).toContain("file:///tmp/export/index.html");
    expect(host.toasts.at(-1)).toEqual({ message: "已导出本地离线包", variant: "success" });
    await act(async () => renderer.unmount());
  });

  it("keeps the error banner outside the scrolling body", async () => {
    host.handlers.set("project-notes.report.export", async () => { throw new Error("boom"); });
    const renderer = await mount({ singleDesign: { key: "note-1", slug: "home", title: "首页改版" } });
    await press(renderer, "生成分享链接", "button");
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
