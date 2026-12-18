import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { listDesigns } from "../shared/canvas/rpc";
import { setTextSource, translator } from "../shared/i18n";
import type { CallRpc } from "../client/design-canvas-view";

type ProbeDesign = { key: string; slug: string; title: string; kind: string; live: boolean; archived: boolean; artboards: string[]; artboardRefs: string[]; workspaceId?: string; folderKey?: string };
const defaultDesigns: ProbeDesign[] = [{ key: "note-task-1", slug: "home", title: "首页", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] }];
const probe = vi.hoisted(() => ({
  views: [] as Array<{ rpc?: CallRpc; entry?: { key: string; slug: string } }>,
  hostRpcContracts: [] as string[],
  designs: [] as ProbeDesign[],
  platform: "web",
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator", ScrollView: "ScrollView", SafeAreaView: "SafeAreaView",
  Platform: { get OS() { return probe.platform; } },
  StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 390, height: 844 }),
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? createElement("RNModal", null, children) : null,
  Animated: { View: "AnimatedView", Value: class { setValue() {} stopAnimation() {} }, spring: () => ({ start() {} }) },
  PanResponder: { create: () => ({ panHandlers: {} }) },
}));
vi.mock("@getpaseo/plugin/client/react-native", () => {
  const Modal = Object.assign(({ open, children }: { open: boolean; children: ReactNode }) => open ? children as never : null,
    { Content: ({ children }: { children: ReactNode }) => children as never });
  return { Icon: "Icon", Modal };
});
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract) => {
    probe.hostRpcContracts.push(contract.name);
    return async (input: unknown) => {
      await contract.input.parseAsync(input);
      if (contract.name === "project-notes.design-library.list") {
        return { designs: probe.designs };
      }
      throw new Error(`unexpected ${contract.name}`);
    };
  },
}));
vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: (props: { rpc?: CallRpc; entry?: { key: string; slug: string } }) => {
    probe.views.push(props);
    return createElement("CanvasView");
  },
}));

const { DesignPopover, TaskDialog } = await import("../client/design-popover");
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground"].map(key => [key, "#000000"])) } as never;
const props = { theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" as const }, itemId: "task-1", close: () => undefined };

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  probe.views.length = 0;
  probe.hostRpcContracts.length = 0;
  probe.designs = [...defaultDesigns];
  probe.platform = "web";
  setTextSource({ ready: () => Promise.resolve(), translator: () => translator(), subscribe: () => () => undefined });
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});
async function mount(element: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const renderer = await act(async () => create(createElement(QueryClientProvider, { client }, element)));
  for (let i = 0; i < 20 && probe.views.length === 0; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
  return renderer;
}

describe("DesignPopover RPC routing", () => {
  it("leaves the canvas RPC to DesignCanvasView on the host path", async () => {
    await mount(createElement(DesignPopover, props));
    expect(probe.views).toHaveLength(1);
    expect(probe.views[0]!.entry?.slug).toBe("home");
    expect(probe.views[0]!.rpc).toBeUndefined();
    expect(probe.hostRpcContracts).toContain("project-notes.design-library.list");
  });

  it("mounts the first design straight away when no design links to the task", async () => {
    probe.designs = [
      { key: "other-task", slug: "home", title: "其他任务设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
      { key: "another-task", slug: "home", title: "第二份设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
    ];
    const tree = await mount(createElement(DesignPopover, props));
    expect(probe.views).toHaveLength(1);
    expect(probe.views[0]!.entry?.key).toBe("other-task");
    // No intermediate list: the switch list opens only from the header arrow.
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "其他任务设计")).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "切换设计").length).toBe(1);
  });

  it("opens the switch list with linked designs first and lets another canvas be picked", async () => {
    probe.designs = [
      { key: "other-task", slug: "home", title: "其他任务设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
      { key: "note-task-1", slug: "home", title: "关联设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
    ];
    const tree = await mount(createElement(DesignPopover, props));
    expect(probe.views[0]!.entry?.key).toBe("note-task-1");
    const arrow = tree.root.findAll(node => node.props.accessibilityLabel === "切换设计")[0]!;
    await act(async () => { await arrow.props.onPress(); });
    const labels = tree.root.findAll(node => typeof node.props.accessibilityLabel === "string" && ["关联设计", "其他任务设计"].includes(node.props.accessibilityLabel))
      .map(node => node.props.accessibilityLabel);
    expect(labels).toEqual(["关联设计", "其他任务设计"]);
    const target = tree.root.findAll(node => node.props.accessibilityLabel === "其他任务设计")[0]!;
    await act(async () => { await target.props.onPress(); });
    await vi.waitFor(() => expect(probe.views.at(-1)?.entry?.key).toBe("other-task"));
  });

  it("keeps the title and switch arrow in one compact row on native and loads the full catalog when a dialog opens", async () => {
    probe.platform = "ios";
    probe.designs = [
      { key: "other-task", slug: "home", title: "其他任务设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
      { key: "another-task", slug: "home", title: "第二份设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
    ];
    const ready = vi.fn(async () => undefined);
    setTextSource({ ready, translator: () => translator(), subscribe: () => () => undefined });
    const tree = await mount(createElement(DesignPopover, { ...props, layout: { compact: true, platform: "ios" as const }, fill: true }));
    expect(probe.views[0]!.entry?.key).toBe("other-task");
    expect(ready).toHaveBeenCalled();
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "切换设计")).toHaveLength(1);
    const arrow = tree.root.findAll(node => node.props.accessibilityLabel === "切换设计")[0]!;
    await act(async () => { await arrow.props.onPress(); });
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "其他任务设计").length).toBeGreaterThan(0);
  });

  it("drops the duplicate 48px header on the native task dialog", async () => {
    probe.platform = "ios";
    const external = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: [{ id: "task-1", projectId: "prj_x", kind: "task", title: "登录页崩溃", body: "点不动", status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null, repoId: null, workType: "bug", completedAt: null, revision: 1, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null }] }] };
      if (contract.name === "project-notes.write") return { unchanged: false, boards: [] };
      throw new Error(`unexpected ${contract.name}: ${JSON.stringify(input)}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = await act(async () => create(createElement(QueryClientProvider, { client },
      createElement(TaskDialog, { ...props, layout: { compact: true, platform: "ios" as const }, rpc: external as unknown as CallRpc }))));
    await vi.waitFor(() => {
      const texts = tree.root.findAllByType("Text" as never).map(node => node.props.children).join("|");
      expect(texts).toContain("登录页崩溃");
      expect(texts).not.toContain("任务详情");
    });
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "关闭").length).toBeGreaterThan(0);
  });

  it("forwards an externally supplied RPC caller to DesignCanvasView for canvas calls", async () => {
    const external = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.design-library.list") {
        return { designs: probe.designs };
      }
      if (contract.name === listDesigns.name) {
        await contract.input.parseAsync(input);
        return { initialized: true, version: "v1", designs: [] };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    await mount(createElement(DesignPopover, { ...props, rpc: external as unknown as CallRpc }));
    expect(probe.hostRpcContracts).toEqual([]);
    expect(probe.views).toHaveLength(1);
    expect(probe.views[0]!.rpc).toBe(external);
    const result = await probe.views[0]!.rpc!(listDesigns, { workspaceId: "pn:key:note-task-1" });
    expect(result.version).toBe("v1");
    expect(external).toHaveBeenCalledWith(listDesigns, { workspaceId: "pn:key:note-task-1" });
  });
});
