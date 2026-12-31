import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { listDesigns } from "../shared/canvas/rpc";
import { setTextSource, translator } from "../shared/i18n";
import type { CallRpc } from "../client/canvas/types";

type ProbeDesign = { key: string; slug: string; title: string; kind: string; live: boolean; archived: boolean; artboards: string[]; artboardRefs: string[]; workspaceId?: string; workspaceIds?: string[]; folderKey?: string; noteId?: string; updatedAt?: string; createdAt?: string };
const defaultDesigns: ProbeDesign[] = [{ key: "note-task-1", slug: "home", title: "首页", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] }];
const probe = vi.hoisted(() => ({
  views: [] as Array<{ rpc?: CallRpc; entry?: { key: string; slug: string }; compact?: boolean; onClose?: () => void }>,
  hostRpcContracts: [] as string[],
  designs: [] as ProbeDesign[],
  workspaceDesignKey: null as string | null,
  platform: "web",
  animatedValues: [] as Array<{ current: number; setValue: (v: number) => void }>,
  panCallbacks: null as null | Record<string, (...args: any[]) => unknown>,
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", ScrollView: "ScrollView", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { get OS() { return probe.platform; } },
  StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 390, height: 844 }),
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? createElement("RNModal", null, children) : null,
  Animated: {
    View: "AnimatedView",
    Value: class {
      current: number;
      constructor(initial: number) { this.current = initial; probe.animatedValues.push(this); }
      setValue(value: number) { this.current = value; }
      stopAnimation() {}
    },
    spring: () => ({ start() {} }),
  },
  PanResponder: { create: (config: Record<string, (...args: any[]) => unknown>) => { probe.panCallbacks = config; return { panHandlers: {} }; } },
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ open, children }: { open: boolean; children: ReactNode }) => open ? children as never : null,
    { Content: ({ children }: { children: ReactNode }) => children as never });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({ show: () => undefined, error: () => undefined }) };
});
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract) => {
    probe.hostRpcContracts.push(contract.name);
    return async (input: unknown) => {
      await contract.input.parseAsync(input);
      if (contract.name === "project-notes.design-library.list") {
        return { designs: probe.designs, ...(probe.workspaceDesignKey ? { workspaceDesignKey: probe.workspaceDesignKey } : {}) };
      }
      if (contract.name === "project-notes.media.read") {
        const refs = (input as { refs: string[] }).refs;
        return { images: refs.map(ref => ({ ref, dataUrl: "data:image/png;base64,AAAA", width: 10, height: 10 })) };
      }
      throw new Error(`unexpected ${contract.name}`);
    };
  },
}));
vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: (props: { rpc?: CallRpc; entry?: { key: string; slug: string }; compact?: boolean; onClose?: () => void }) => {
    probe.views.push(props);
    return createElement("CanvasView");
  },
}));

const { ChatNoteFooter } = await import("../client/chat-footer");
const { DesignDialog, DesignPopover, TaskDialog, closeDesignDialog, hasSpaceDialogHost, openLatestDesignDialog, useSpaceDialog } = await import("../client/design-popover");
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground"].map(key => [key, "#000000"])) } as never;
const props = { theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" as const }, itemId: "task-1", close: () => undefined };

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  closeDesignDialog();
  probe.views.length = 0;
  probe.hostRpcContracts.length = 0;
  probe.designs = [...defaultDesigns];
  probe.platform = "web";
  probe.animatedValues.length = 0;
  probe.panCallbacks = null;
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

  it("shows an empty state and never opens another task's design or a report entry", async () => {
    probe.designs = [
      { key: "other-task", slug: "home", title: "其他任务设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
      { key: "note-task-1", slug: "report-home", title: "任务日报", kind: "report", live: true, archived: false, artboards: [], artboardRefs: [] },
    ];
    const tree = await mount(createElement(DesignPopover, props));
    await act(async () => { await Promise.resolve(); });
    expect(probe.views).toHaveLength(0);
    const texts = JSON.stringify(tree.toJSON());
    expect(texts).toContain("这个任务还没有设计");
    expect(texts).not.toContain("其他任务设计");
    expect(texts).not.toContain("任务日报");
  });

  it("keeps the switch list to designs linked to this task", async () => {
    probe.designs = [
      { key: "other-task", slug: "home", title: "其他任务设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
      { key: "note-task-1", slug: "home", title: "关联设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
      { key: "note-task-1", slug: "flow", title: "关联流程", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] },
    ];
    const tree = await mount(createElement(DesignPopover, props));
    expect(probe.views[0]!.entry?.slug).toBe("home");
    const arrow = tree.root.findAll(node => node.props.accessibilityLabel === "切换设计")[0]!;
    await act(async () => { await arrow.props.onPress(); });
    const labels = tree.root.findAll(node => typeof node.props.accessibilityLabel === "string" && ["关联设计", "关联流程", "其他任务设计"].includes(node.props.accessibilityLabel))
      .map(node => node.props.accessibilityLabel);
    expect(labels).toEqual(["关联设计", "关联流程"]);
    const target = tree.root.findAll(node => node.props.accessibilityLabel === "关联流程")[0]!;
    await act(async () => { await target.props.onPress(); });
    await vi.waitFor(() => expect(probe.views.at(-1)?.entry?.slug).toBe("flow"));
  });

  it("renders a single-layer full-screen modal on native and compact, with no extra header stacked above the canvas", async () => {
    probe.platform = "ios";
    probe.designs = [{ key: "note-task-1", slug: "home", title: "关联设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [] }];
    const ready = vi.fn(async () => undefined);
    setTextSource({ ready, translator: () => translator(), subscribe: () => () => undefined });
    const tree = await mount(createElement(DesignDialog, { ...props, layout: { compact: true, platform: "ios" as const } }));
    expect(ready).toHaveBeenCalled();
    expect(probe.views).toHaveLength(1);
    expect(probe.views[0]!.compact).toBe(true);
    expect(typeof probe.views[0]!.onClose).toBe("function");
    expect(tree.root.findAllByType("RNModal" as never)).toHaveLength(1);
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "切换设计")).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "关闭")).toHaveLength(0);
  });

  it("wraps the desktop design dialog in the centered shell without a second top bar", async () => {
    const tree = await mount(createElement(DesignDialog, { ...props, layout: { compact: false, platform: "web" as const } }));
    const dialogs = tree.root.findAll(node => node.props.role === "dialog");
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]!.props.style).toMatchObject({ maxWidth: 1440, height: "100%", minHeight: 520, borderRadius: 12 });
    const shell = tree.root.findAll(node => (node.props.style as Record<string, unknown> | undefined)?.paddingTop === 44)[0]!;
    expect(shell.props.style).toMatchObject({ paddingTop: 44, paddingBottom: 20, paddingHorizontal: 24 });
    // The old outer "设计稿 ×" header and the inner title/switch bar are gone for a single design.
    const texts = JSON.stringify(tree.toJSON());
    expect(texts).not.toContain("设计稿");
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "切换设计")).toHaveLength(0);
    await act(async () => tree.unmount());
  });

  it("uses unified single-layer fullscreen shell with task title (no generic header) on native task dialog", async () => {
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
    // Native TaskDialog uses OverlayModalShell's single-layer nested-scrollable ScrollView.
    expect(tree.root.findAll(node => (node.type as unknown) === "ScrollView" && node.props.nestedScrollEnabled === true && (node.props.style as { flex?: number } | undefined)?.flex === 1)).toHaveLength(1);
    await act(async () => tree.unmount());
  });

  it("shows an error Banner when TaskDialog status write fails and notifies onTaskUpdated when it succeeds", async () => {
    probe.platform = "web";
    let shouldFail = true;
    const onTaskUpdated = vi.fn();
    const external = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.dashboard") {
        return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: [{ id: "task-1", projectId: "prj_x", kind: "task", title: "登录页崩溃", body: "点不动", status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null, repoId: null, workType: "bug", completedAt: null, revision: 1, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null }] }] };
      }
      if (contract.name === "project-notes.write") {
        if (shouldFail) throw new Error("版本冲突");
        return { board: { projectId: "prj_x", revision: 2, items: [{ id: "task-1", projectId: "prj_x", kind: "task", title: "登录页崩溃", body: "点不动", status: "todo", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null, repoId: null, workType: "bug", completedAt: null, revision: 2, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null }] }, itemId: "task-1", replayed: false };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = await act(async () => create(createElement(QueryClientProvider, { client },
      createElement(TaskDialog, { ...props, layout: { compact: false, platform: "web" as const }, rpc: external as unknown as CallRpc, onTaskUpdated }))));
    await vi.waitFor(() => {
      expect(tree.root.findAll(node => node.props.testID === "detail-status-trigger").length).toBeGreaterThan(0);
    });
    await act(async () => { tree.root.find(node => node.props.testID === "detail-status-trigger").props.onPress(); });
    await act(async () => { await tree.root.find(node => node.props.testID === "detail-status-option-todo").props.onPress(); });
    expect(JSON.stringify(tree.toJSON())).toContain("版本冲突");
    expect(onTaskUpdated).not.toHaveBeenCalled();

    shouldFail = false;
    await act(async () => { tree.root.find(node => node.props.testID === "detail-status-trigger").props.onPress(); });
    await act(async () => { await tree.root.find(node => node.props.testID === "detail-status-option-todo").props.onPress(); });
    expect(onTaskUpdated).toHaveBeenCalledTimes(1);
    expect(onTaskUpdated).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1", status: "todo" }));
    await act(async () => tree.unmount());
  });

  it("scrolls long task bodies on desktop and renders markdown, file links and inline images", async () => {
    probe.platform = "web";
    const media = `media/${"a".repeat(64)}.png`;
    const body = `## 验收步骤\n**重点** 见 [规格.md](</tmp/spec.md>)\n![截图](${media})`;
    const external = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: [{ id: "task-1", projectId: "prj_x", kind: "task", title: "登录页崩溃", body, status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null, repoId: null, workType: "bug", completedAt: null, revision: 1, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null }] }] };
      if (contract.name === "project-notes.write") return { unchanged: false, boards: [] };
      throw new Error(`unexpected ${contract.name}: ${JSON.stringify(input)}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = await act(async () => create(createElement(QueryClientProvider, { client },
      createElement(TaskDialog, { ...props, layout: { compact: false, platform: "web" as const }, rpc: external as unknown as CallRpc }))));
    await vi.waitFor(() => {
      const shown = tree.root.findAllByType("Text" as never).map(node => node.props.children).join("|");
      expect(shown).toContain("验收步骤");
      expect(shown).toContain("重点");
      expect(shown).not.toContain("##");
      expect(shown).not.toContain("**");
      expect(shown).not.toContain("](<");
    });
    expect(tree.root.findAll(node => {
      const style = node.props.style as { flex?: number; flexShrink?: number; minHeight?: number } | undefined;
      return (node.type as unknown) === "ScrollView" && style?.minHeight === 0 && (style?.flex === 1 || style?.flexShrink === 1);
    }).length).toBeGreaterThan(0);
    // AC-U2: NoteFiles auto-scanned file list is removed; markdown text and inline images stay intact.
    expect(tree.root.findAll(node => node.props.accessibilityLabel === "预览 规格.md")).toHaveLength(0);
    expect(tree.root.findAll(node => (node.type as unknown) === "Text" && String(node.props.children ?? "").includes("图片")).length + tree.root.findAll(node => node.props.accessibilityLabel === "截图").length).toBeGreaterThan(0);
    await act(async () => tree.unmount());
  });

  it("asks for confirmation in TaskDialog before marking a task done when a linked session is running", async () => {
    probe.platform = "web";
    const writes: unknown[] = [];
    const taskItem = {
      id: "task-1", projectId: "prj_x", kind: "task", title: "登录页崩溃", body: "点不动", status: "doing",
      priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null,
      repoId: null, workType: "bug", completedAt: null, revision: 1,
      createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null,
    };
    const external = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.task-context") {
        return {
          task: taskItem,
          ancestors: [],
          descendants: [],
          linkedSpaces: [{
            workspaceId: "wks-running-1",
            title: "运行中会话",
            agentId: "agent-running-1",
            agentStatus: "running",
            archived: false,
          }],
          linkedDesigns: [],
          summaries: [],
        };
      }
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: [taskItem] }] };
      if (contract.name === "project-notes.write") { writes.push(input); return { board: { projectId: "prj_x", revision: 2, items: [] }, itemId: "task-1", replayed: false }; }
      throw new Error(`unexpected ${contract.name}: ${JSON.stringify(input)}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = await act(async () => create(createElement(QueryClientProvider, { client },
      createElement(TaskDialog, { ...props, layout: { compact: false, platform: "web" as const }, rpc: external as unknown as CallRpc }))));
    await vi.waitFor(() => {
      expect(tree.root.findAll(node => node.props.testID === "detail-status-trigger").length).toBeGreaterThan(0);
    });
    await act(async () => tree.root.find(node => node.props.testID === "detail-status-trigger").props.onPress());
    await act(async () => tree.root.find(node => node.props.testID === "detail-status-option-done").props.onPress());
    expect(writes).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.testID === "task-dialog-confirm-done")).toHaveLength(1);
    const confirmText = tree.root.findAllByType("Text" as never).map(node => String(node.props.children ?? "")).join("|");
    expect(confirmText).toContain("标记完成不会自动关闭会话");
    expect(confirmText).not.toContain("会自动结束并归档关联会话");
    await act(async () => tree.root.find(node => node.props.testID === "confirm-done-cancel").props.onPress());
    expect(writes).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.testID === "task-dialog-confirm-done")).toHaveLength(0);
    await act(async () => tree.root.find(node => node.props.testID === "detail-status-trigger").props.onPress());
    await act(async () => tree.root.find(node => node.props.testID === "detail-status-option-done").props.onPress());
    await act(async () => tree.root.find(node => node.props.testID === "confirm-done-submit").props.onPress());
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ projectId: "prj_x", operation: { type: "update", id: "task-1", fields: { status: "done" } } });
    await act(async () => tree.unmount());
  });

  it("hides meaningless no-body placeholder in TaskDialog when snapshot, autoSummary, or linkedDesigns exist", async () => {
    probe.platform = "web";
    probe.designs = [];
    const external = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.dashboard") {
        return {
          unchanged: false,
          projects: [],
          boards: [{
            projectId: "prj_x",
            revision: 1,
            items: [{
              id: "task-1", projectId: "prj_x", kind: "task", title: "仅含快照的任务", body: "   \n ",
              status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null,
              parentId: null, poolId: null, repoId: null, workType: "requirement", completedAt: null,
              autoSummary: "已完成关键验收", revision: 1,
              createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null,
            }],
          }],
        };
      }
      if (contract.name === "project-notes.design-library.list") return { designs: probe.designs };
      throw new Error(`unexpected ${contract.name}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = await act(async () => create(createElement(QueryClientProvider, { client },
      createElement(TaskDialog, { ...props, layout: { compact: false, platform: "web" as const }, rpc: external as unknown as CallRpc }))));
    await vi.waitFor(() => {
      const shown = tree.root.findAllByType("Text" as never).map(node => node.props.children).join("|");
      expect(shown).toContain("仅含快照的任务");
      expect(shown).toContain("已完成关键验收");
      expect(shown).not.toContain("没有正文");
    });
    await act(async () => tree.unmount());
  });

  it("stays strictly scoped to the current task or Space in latest mode and never crosses Spaces", async () => {
    probe.workspaceDesignKey = null;
    probe.designs = [
      { key: "note-task-1", slug: "old-task", title: "当前任务设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [], noteId: "task-1", workspaceId: "ws-newer", workspaceIds: ["ws-bound-earlier", "ws-newer"], updatedAt: "2026-12-15T00:00:00.000Z", createdAt: "2026-12-15T00:00:00.000Z" },
      { key: "note-task-1", slug: "report-home", title: "任务日报", kind: "report", live: true, archived: false, artboards: [], artboardRefs: [], noteId: "task-1", updatedAt: "2026-12-19T00:00:00.000Z", createdAt: "2026-12-19T00:00:00.000Z" },
      { key: "ws-other", slug: "newer", title: "其他空间新设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [], workspaceId: "ws-2", updatedAt: "2026-12-18T00:00:00.000Z", createdAt: "2026-12-18T00:00:00.000Z" },
      { key: "ws-dir-hash", slug: "space-newest", title: "本空间独立设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [], updatedAt: "2026-12-17T00:00:00.000Z", createdAt: "2026-12-17T00:00:00.000Z" },
    ];
    probe.views.length = 0;
    const byTask = await mount(createElement(DesignPopover, { ...props, mode: "latest", workspaceId: "ws-1", itemId: "task-1" }));
    expect(probe.views.at(-1)?.entry?.slug).toBe("old-task");
    await act(async () => byTask.unmount());
    probe.views.length = 0;
    // An earlier Space bound to the task still matches via workspaceIds even after a newer Space launched for the same task.
    const byEarlierBoundSpace = await mount(createElement(DesignPopover, { ...props, mode: "latest", workspaceId: "ws-bound-earlier", itemId: undefined }));
    expect(probe.views.at(-1)?.entry?.slug).toBe("old-task");
    await act(async () => byEarlierBoundSpace.unmount());
    probe.views.length = 0;
    // An unbound Space matches its own standalone design directory via workspaceDesignKey.
    probe.workspaceDesignKey = "ws-dir-hash";
    const byDirKey = await mount(createElement(DesignPopover, { ...props, mode: "latest", workspaceId: "ws-standalone", itemId: undefined }));
    expect(probe.views.at(-1)?.entry?.slug).toBe("space-newest");
    await act(async () => byDirKey.unmount());
    probe.workspaceDesignKey = null;
    probe.views.length = 0;
    // A Space with no design of its own shows an honest empty state instead of opening another Space's design.
    const emptySpace = await mount(createElement(DesignPopover, { ...props, mode: "latest", workspaceId: "ws-empty", itemId: undefined }));
    expect(probe.views).toHaveLength(0);
    expect(JSON.stringify(emptySpace.toJSON())).toContain("当前会话还没有设计");
    await act(async () => emptySpace.unmount());
  });

  it("passes the bound task itemId from ChatNoteFooter to latest-design and isolates unbound Spaces", async () => {
    probe.platform = "ios";
    probe.designs = [
      { key: "note-task-1", slug: "bound-v6", title: "当前任务设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [], noteId: "task-1", workspaceId: "wks_other_child", updatedAt: "2026-12-18T00:00:00.000Z", createdAt: "2026-12-18T00:00:00.000Z" },
      { key: "note-other", slug: "foreign-latest", title: "别的空间最新设计", kind: "design", live: true, archived: false, artboards: [], artboardRefs: [], noteId: "other", workspaceId: "wks_foreign", updatedAt: "2026-12-20T00:00:00.000Z", createdAt: "2026-12-20T00:00:00.000Z" },
    ];
    // Bound Space clicking the header palette button without itemId still resolves its bound task's design (never foreign-latest).
    openLatestDesignDialog("wks_1");
    const boundClient = {
      rpc: vi.fn(async (contract: { name: string }) => {
        if (contract.name === "project-notes.workspace-note") return { note: { projectId: "__inbox__", itemId: "task-1", title: "重构项目插件", status: "doing", workType: "requirement" } };
        if (contract.name === "project-notes.design-library.list") return { designs: probe.designs };
        return {};
      }),
    };
    const directory = { ready: () => true, get: () => ({ workspaceId: "wks_1" }), list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined };
    const boundTree = await act(async () => create(createElement(ChatNoteFooter, {
      agentId: "agent-1", openScreen: () => undefined, theme, host: { id: "host", label: "Paseo" }, layout: { compact: true, platform: "ios" }, client: boundClient, directory,
    } as never)));
    for (let i = 0; i < 20 && probe.views.length === 0; i += 1) await act(async () => { await Promise.resolve(); });
    expect(probe.views.at(-1)?.entry?.slug).toBe("bound-v6");
    await act(async () => boundTree.unmount());

    // Unbound Space with no designs of its own mounts the modal with the Space empty state, never foreign-latest.
    probe.views.length = 0;
    openLatestDesignDialog("wks_empty", "agent-2");
    const unboundClient = {
      rpc: vi.fn(async (contract: { name: string }) => contract.name === "project-notes.design-library.list" ? { designs: probe.designs } : { note: null }),
    };
    const unboundDirectory = { ready: () => true, get: () => ({ workspaceId: "wks_empty" }), list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined };
    const unboundTree = await act(async () => create(createElement(ChatNoteFooter, {
      agentId: "agent-2", openScreen: () => undefined, theme, host: { id: "host", label: "Paseo" }, layout: { compact: true, platform: "ios" }, client: unboundClient, directory: unboundDirectory,
    } as never)));
    for (let i = 0; i < 10; i += 1) await act(async () => { await Promise.resolve(); });
    const unboundJson = JSON.stringify(unboundTree.toJSON());
    expect(unboundJson).toContain("绑定任务");
    expect(unboundJson).not.toContain("项目舱");
    expect(unboundJson).toContain("当前会话还没有设计");
    expect(probe.views).toHaveLength(0);
    expect(unboundTree.root.findAllByType("RNModal" as never)).toHaveLength(1);
    await act(async () => unboundTree.unmount());
  });

  it("forwards an externally supplied RPC caller to DesignCanvasView for canvas calls", async () => {
    const external = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.design-library.list") {
        return { designs: probe.designs, ...(probe.workspaceDesignKey ? { workspaceDesignKey: probe.workspaceDesignKey } : {}) };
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

  it("matches mounted Space dialog hosts by target agentId/workspaceId so other Spaces never swallow clicks", async () => {
    function HostProbe({ agentId, workspaceId }: { agentId: string; workspaceId: string }) {
      useSpaceDialog(agentId, workspaceId);
      return null;
    }
    expect(hasSpaceDialogHost({ kind: "task", agentId: "agent-a" })).toBe(false);
    const tree = await act(async () => create(createElement(HostProbe, { agentId: "agent-a", workspaceId: "ws-a" })));
    try {
      expect(hasSpaceDialogHost({ kind: "task", agentId: "agent-a" })).toBe(true);
      expect(hasSpaceDialogHost({ kind: "task", agentId: "agent-b" })).toBe(false);
      expect(hasSpaceDialogHost({ kind: "design", agentId: "agent-b" })).toBe(false);
      expect(hasSpaceDialogHost({ kind: "latest-design", workspaceId: "ws-a" })).toBe(true);
      expect(hasSpaceDialogHost({ kind: "latest-design", workspaceId: "ws-b" })).toBe(false);
      expect(hasSpaceDialogHost({ kind: "latest-design", workspaceId: "ws-a", agentId: "agent-b" })).toBe(false);
    } finally {
      await act(async () => tree.unmount());
    }
    expect(hasSpaceDialogHost({ kind: "task", agentId: "agent-a" })).toBe(false);
  });
});
