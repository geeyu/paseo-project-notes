import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";

const host = vi.hoisted(() => ({ handlers: new Map<string, (input: unknown) => Promise<unknown>>(), calls: [] as { name: string; input: unknown }[] }));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 900, height: 700, scale: 1, fontScale: 1 }),
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("../client/motion", () => ({ Ping: () => null, Breathe: ({ children }: { children: unknown }) => children, Flash: () => null, useChangeCount: () => 0 }));
vi.mock("@getpaseo/plugin/client", () => ({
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
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => undefined, useToast: () => ({ show: () => {} }) };
});

const { EditorForm } = await import("../client/editor");
const { FilterPanel } = await import("../client/ui");
const { NotesUiProvider, createNotesUiStore } = await import("../client/store");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#111111"])) } as never;
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const labels = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
const press = async (renderer: ReactTestRenderer, label: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { await target.props.onPress(); });
};
const item: BoardItem = {
  id: "00000000-0000-4000-8000-000000000001", projectId: "prj_x", kind: "task", title: "任务", body: "", status: "todo",
  priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null, repoId: "repo_1", workType: "requirement",
  completedAt: null, revision: 1, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null,
};

beforeEach(() => {
  host.handlers.clear(); host.calls.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.launch-options", async () => ({
    projects: [], project: null, providers: [],
    agents: [
      { id: "implementation", name: "实现", provider: "omp", model: "m", modeId: "full", thinkingOptionId: null },
      { id: "review", name: "审查", provider: "omp", model: "m", modeId: "plan", thinkingOptionId: null },
    ],
  }));
});

async function mount(element: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(createElement(QueryClientProvider, { client }, element) as never); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return renderer;
}

describe("minimal task editor", () => {
  const pools = [{ id: "pool_a", name: "Web 应用", repoIds: ["repo_1"] }];
  const repos = [{ id: "repo_1", name: "web-app" }];

  it("creates a task with an inline Agent picker and no deadline, tags, fold or locked-project bar", async () => {
    const onStart = vi.fn();
    const renderer = await mount(createElement(EditorForm, {
      theme, hostId: "host-1", compact: true, busy: false, error: null, changedElsewhere: false,
      editor: { original: null, projectId: "pool_a", fields: { kind: "task", title: "", body: "", status: "todo", priority: "normal", pinned: false, parentId: null, poolId: "pool_a", workType: "requirement", repoId: "repo_1" } },
      pools, repos, onCancel: vi.fn(), onSave: vi.fn(), onStart, onCopyDraft: vi.fn(), onLoadLatest: vi.fn(),
    } as never));
    const tree = textOf(renderer);
    expect(tree).not.toContain("截止日期");
    expect(tree).not.toContain("标签");
    expect(tree).not.toContain("更多选项");
    expect(tree).not.toContain("所属项目");
    expect(tree).toContain("执行 Agent");
    expect(tree).toContain("默认（跟随 Paseo）");
    expect(tree).toContain("Web 应用");

    await act(async () => { renderer.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文").props.onChangeText("补证书下载入口"); });
    await press(renderer, "执行 Agent");
    await press(renderer, "审查");
    expect(textOf(renderer)).toContain("审查");
    await act(async () => {
      const start = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "创建并开始")[0];
      start!.props.onPress();
    });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart.mock.calls[0]![2]).toBe("review");
    await act(async () => renderer.unmount());
  });

  it("lists every Paseo agent profile in the execution agent picker and falls back to the id when unnamed", async () => {
    host.handlers.set("project-notes.launch-options", async () => ({
      projects: [], project: null, providers: [],
      agents: [
        { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
        { id: "review", name: "审查", provider: "omp", model: "m", modeId: "plan", thinkingOptionId: null, notes: "用于代码审查" },
        { id: "gemini-hydrogen", name: "Gemini 4 Hydrogen", provider: "gemini", model: "m", modeId: null, thinkingOptionId: null },
        { id: "gemini-neon", name: "Gemini 4 Neon", provider: "gemini", model: "m", modeId: null, thinkingOptionId: null },
        { id: "nameless", name: "", provider: "omp", model: "m", modeId: null, thinkingOptionId: null },
      ],
    }));
    const renderer = await mount(createElement(EditorForm, {
      theme, hostId: "host-1", compact: true, busy: false, error: null, changedElsewhere: false,
      editor: { original: null, projectId: "pool_a", fields: { kind: "task", title: "", body: "", status: "todo", priority: "normal", pinned: false, parentId: null, poolId: "pool_a", workType: "requirement", repoId: "repo_1" } },
      pools, repos, onCancel: vi.fn(), onSave: vi.fn(), onStart: vi.fn(), onCopyDraft: vi.fn(), onLoadLatest: vi.fn(),
    } as never));
    await press(renderer, "执行 Agent");
    const tree = textOf(renderer);
    expect(tree).toContain("默认（跟随 Paseo）");
    expect(tree).toContain("自动使用 Paseo 默认配置");
    expect(tree).toContain("model-fast · Oh My Pi · Full access · Max");
    expect(tree).toContain("用于写代码、改代码、修 bug");
    expect(tree).toContain("用于代码审查");
    for (const name of ["实现", "审查", "Gemini 4 Hydrogen", "Gemini 4 Neon", "nameless"]) expect(tree).toContain(name);
    await act(async () => renderer.unmount());
  });

  it("offers pool management at the bottom of the filing list for both filled and empty pools", async () => {
    for (const list of [pools, []]) {
      const onManage = vi.fn();
      const renderer = await mount(createElement(EditorForm, {
        theme, hostId: "host-1", compact: true, busy: false, error: null, changedElsewhere: false,
        editor: { original: null, projectId: "pool_a", fields: { kind: "task", title: "", body: "", status: "todo", priority: "normal", pinned: false, parentId: null, poolId: "pool_a", workType: "requirement", repoId: "repo_1" } },
        pools: list, repos, onManage, onCancel: vi.fn(), onSave: vi.fn(), onStart: vi.fn(), onCopyDraft: vi.fn(), onLoadLatest: vi.fn(),
      } as never));
      await press(renderer, "更改");
      expect(textOf(renderer)).toContain("新建 / 管理归属项目");
      await press(renderer, "新建 / 管理归属项目");
      expect(onManage).toHaveBeenCalledTimes(1);
      await act(async () => renderer.unmount());
    }
  });

  it("passes no profileId when the default Agent is kept", async () => {
    const onStart = vi.fn();
    const renderer = await mount(createElement(EditorForm, {
      theme, hostId: "host-1", compact: false, busy: false, error: null, changedElsewhere: false,
      editor: { original: null, projectId: "pool_a", fields: { kind: "task", title: "", body: "", status: "todo", priority: "normal", pinned: false, parentId: null, poolId: "pool_a", workType: "requirement", repoId: "repo_1" } },
      pools, repos, onCancel: vi.fn(), onSave: vi.fn(), onStart, onCopyDraft: vi.fn(), onLoadLatest: vi.fn(),
    } as never));
    await act(async () => { renderer.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文").props.onChangeText("写周报"); });
    await act(async () => {
      const start = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "创建并开始")[0];
      start!.props.onPress();
    });
    expect(onStart.mock.calls[0]![2]).toBeUndefined();
    await act(async () => renderer.unmount());
  });

  it("shows the real pool through the repository binding in edit mode and exposes status, priority and pin", async () => {
    const renderer = await mount(createElement(EditorForm, {
      theme, hostId: "host-1", compact: false, busy: false, error: null, changedElsewhere: false,
      editor: { original: item, projectId: "prj_x", fields: { ...item, status: "doing", priority: "high", pinned: true } },
      pools, repos, onCancel: vi.fn(), onSave: vi.fn(), onCopyDraft: vi.fn(), onLoadLatest: vi.fn(),
    } as never));
    const tree = textOf(renderer);
    expect(tree).toContain("Web 应用");
    expect(tree).not.toContain("未命名项目");
    expect(tree).not.toContain("截止日期");
    expect(tree).not.toContain("标签");
    expect(tree).not.toContain("所属项目");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["待办", "进行中", "已完成", "重点", "置顶"]));
    expect(textOf(renderer)).toContain("状态");
    expect(textOf(renderer)).toContain("标记");
    expect(tree).not.toContain("执行 Agent");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["需求", "缺陷", "杂项"]));
    await act(async () => renderer.unmount());
  });

  it("exposes optional title input and workType selector when creating a task", async () => {
    const onSave = vi.fn();
    const renderer = await mount(createElement(EditorForm, {
      theme, hostId: "host-1", compact: false, busy: false, error: null, changedElsewhere: false,
      editor: { original: null, projectId: "pool_a", fields: { kind: "task", title: "", body: "", status: "todo", priority: "normal", pinned: false, parentId: null, poolId: "pool_a", workType: "requirement", repoId: "repo_1" } },
      pools, repos, onCancel: vi.fn(), onSave, onStart: vi.fn(), onCopyDraft: vi.fn(), onLoadLatest: vi.fn(),
    } as never));
    const titleInput = renderer.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "标题");
    expect(titleInput.props.placeholder).toContain("留空");
    await act(async () => { titleInput.props.onChangeText("修复弱网重试"); });
    await act(async () => { renderer.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文").props.onChangeText("超时后自动退避"); });
    await press(renderer, "缺陷");
    await press(renderer, "创建");
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]![0]).toMatchObject({ title: "修复弱网重试", body: "超时后自动退避", workType: "bug" });
    await act(async () => renderer.unmount());
  });
});

describe("minimal filter panel", () => {
  it("only offers pool, work type and priority — no content, status, Space or tag wall", async () => {
    const store = createNotesUiStore();
    const onManagePools = vi.fn();
    const renderer = await mount(createElement(NotesUiProvider, { store, children: createElement(FilterPanel, { theme, pools: [{ id: "pool_a", name: "Web 应用" }, { id: "pool_b", name: "web-app" }], onManagePools }) }));
    const tree = textOf(renderer);
    expect(tree).toContain("归属项目");
    expect(tree).toContain("类型");
    expect(tree).toContain("优先级");
    expect(tree).toContain("Web 应用");
    expect(tree).toContain("web-app");
    expect(tree).not.toContain("内容");
    expect(tree).not.toContain("任务状态");
    expect(tree).not.toContain("Space");
    expect(tree).not.toContain("标签");
    expect(tree).not.toContain("截止");
    const ids = renderer.root.findAll(node => typeof node.props.testID === "string").map(node => node.props.testID as string);
    expect(ids).toEqual(expect.arrayContaining(["filter-pool-all", "filter-worktype-all", "filter-priority-all"]));
    expect(ids.some(id => id.startsWith("filter-tag") || id.startsWith("filter-status") || id.startsWith("filter-kind"))).toBe(false);
    await press(renderer, "Web 应用");
    expect(store.getState().filters.poolId).toBe("pool_a");
    await press(renderer, "缺陷");
    expect(store.getState().filters.workType).toBe("bug");
    await press(renderer, "重点");
    expect(store.getState().filters.priority).toBe("high");
    await press(renderer, "管理");
    expect(onManagePools).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });
});
