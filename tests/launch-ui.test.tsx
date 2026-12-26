import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import { DEFAULT_WORKFLOW_CONFIG } from "../server/workflows";

const host = vi.hoisted(() => ({ handlers: new Map<string, (input: any) => Promise<unknown>>(), calls: [] as { method: string; input: any }[], toasts: [] as string[] }));
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@getpaseo/plugin/client", () => {
  const cache = new Map<string, unknown>();
  return { useRpc: (contract: PluginRpcContract) => {
    if (!cache.has(contract.name)) cache.set(contract.name, async (input: unknown) => {
      const parsed = await contract.input.parseAsync(input);
      host.calls.push({ method: contract.name, input: parsed });
      const handler = host.handlers.get(contract.name); if (!handler) throw new Error(`unexpected ${contract.name}`);
      return contract.output.parseAsync(await handler(parsed));
    });
    return cache.get(contract.name);
  } };
});
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const { createElement: h } = await import("react");
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? h("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  const ScrollView = ({ children }: { children: ReactNode }) => h("ScrollView", {}, children);
  return { Icon: "Icon", Modal, ScrollView, TextInput: "TextInput", copyText: vi.fn(), useToast: () => ({ show: (message: string) => host.toasts.push(message) }) };
});
const { LaunchDialog } = await import("../client/launch");
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#000"])) } as never;
const project = { id: "prj_demo", name: "示例项目", path: "/repo/demo", kind: "git" };
const projects = [project, { id: "prj_other", name: "另一个仓库", path: "/repo/other", kind: "git" }];
const now = "2026-10-12T00:00:00.000Z";
let sequence = 0, item: BoardItem, renderer: ReactTestRenderer, client: QueryClient;
const onOpenChange = vi.fn(), openAgent = vi.fn();
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const texts = () => renderer.root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((child): child is string => typeof child === "string");
const buttons = (label: string) => renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label);
const press = (label: string) => act(async () => { const button = buttons(label)[0]!; expect(button.props.disabled).not.toBe(true); button.props.onPress(); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const orchestrations = () => host.calls.filter(call => call.method === "project-notes.orchestrate");
const options = { projects, project, providers: [], agents: [
  { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
  { id: "review", name: "审查", provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "high", notes: "用于代码审查与方案复核" },
  { id: "nameless", name: "", provider: "omp", model: "m", modeId: null, thinkingOptionId: null },
] };
const element = () => createElement(QueryClientProvider, { client }, createElement(LaunchDialog, {
  theme, host: { id: "test-host", label: "测试主机" }, layout: { compact: false, platform: "web" },
  navigation: { openAgent }, item, open: true, onOpenChange, repoIds: projects.map(entry => entry.id), defaultRepoId: project.id,
} as never));
async function mount() { client = new QueryClient(); await act(async () => { renderer = create(element(), { unstable_isConcurrent: true } as never); }); await advance(0); }

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  vi.useFakeTimers(); host.calls.length = 0; host.handlers.clear(); host.toasts.length = 0; onOpenChange.mockReset(); openAgent.mockReset();
  item = { id: `00000000-0000-4000-8000-${(++sequence).toString().padStart(12, "0")}`, projectId: project.id, revision: 1, kind: "task", title: "原始标题", body: "原始任务", status: "todo", priority: "normal", pinned: false, createdAt: now, updatedAt: now, deletedAt: null };
  host.handlers.set("project-notes.launch-options", async () => options);
  host.handlers.set("project-notes.workflows.read", async () => ({ revision: 1, config: DEFAULT_WORKFLOW_CONFIG, defaults: DEFAULT_WORKFLOW_CONFIG, issues: [] }));
  host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-new", error: null, replayed: false }));
});
afterEach(async () => { await act(async () => renderer?.unmount()); client?.clear(); vi.useRealTimers(); });

describe("minimal execution Agent picker", () => {
  it("shows the task summary, default option and every configured Paseo agent without the old form", async () => {
    await mount();
    expect(renderer.root.find(node => is(node, "Modal")).props.title).toBe("选择执行 Agent");
    expect(texts()).toEqual(expect.arrayContaining(["原始标题", "执行 Agent", "默认（跟随 Paseo）", "自动使用 Paseo 默认配置", "实现", "审查", "nameless", "直接开始", "先出设计稿", "取消", "开始处理"]));
    expect(texts()).toContain("model-fast · Oh My Pi · Full access · Max");
    expect(texts()).toContain("用于写代码、改代码、修 bug");
    expect(texts()).toContain("composer-2.5 · Cursor · Agent · High");
    expect(texts()).toContain("用于代码审查与方案复核");
    expect(renderer.root.findAll(node => is(node, "TextInput"))).toEqual([]);
    for (const old of ["工作流", "基础分支", "任务说明", "Space", "Provider", "模型"]) expect(texts()).not.toContain(old);
  });

  it("submits the picked agent and design-first workflow, then closes and opens the new conversation", async () => {
    await mount();
    await press("审查");
    await press("先出设计稿");
    await press("开始设计");
    await advance(0);
    expect(orchestrations()).toHaveLength(1);
    expect(orchestrations()[0]!.input).toMatchObject({ sourceProjectId: project.id, itemId: item.id, projectId: project.id, repoId: project.id, profileId: "review", workflow: "design-first" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(openAgent).toHaveBeenCalledWith({ agentId: "agent-new" });
    expect(host.toasts).toContain("已开始处理，进度看这条会话");
  });

  it("omits profileId for the default agent and omits workflow for direct start", async () => {
    await mount();
    await press("开始处理");
    await advance(0);
    expect(orchestrations()[0]!.input).not.toHaveProperty("profileId");
    expect(orchestrations()[0]!.input).not.toHaveProperty("workflow");
  });

  it("lets bound repositories be switched and keeps projectless option reachable for a single bound repository", async () => {
    await mount();
    expect(texts()).toContain("代码仓库");
    await press("另一个仓库");
    await press("开始处理");
    await advance(0);
    expect(orchestrations()[0]!.input).toMatchObject({ repoId: "prj_other" });

    await act(async () => renderer.unmount());
    item = { ...item, repoId: project.id };
    host.handlers.set("project-notes.launch-options", async () => ({ ...options, projects: [project] }));
    await mount();
    expect(texts()).toContain("代码仓库");
    expect(texts()).toContain("无项目（独立工作区）");
  });

  it("shows the repository row for an unbound task and hides design-first for non-task notes", async () => {
    await act(async () => renderer.unmount());
    host.handlers.set("project-notes.launch-options", async () => ({ ...options, projects: [project] }));
    item = { ...item, projectId: "__inbox__" };
    await mount();
    expect(texts()).toContain("代码仓库");
    expect(texts()).toContain("示例项目");

    await act(async () => renderer.unmount());
    item = { ...item, kind: "prompt" };
    await mount();
    expect(texts()).not.toContain("直接开始");
    expect(texts()).not.toContain("先出设计稿");
  });

  it("keeps the dialog open with a retryable error banner when starting fails", async () => {
    host.handlers.set("project-notes.orchestrate", async () => { throw new Error("上游服务暂时不可用"); });
    await mount();
    await press("开始处理");
    await advance(0);
    expect(texts()).toContain("上游服务暂时不可用");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(buttons("开始处理")).toHaveLength(1);
    host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-new", error: null, replayed: false }));
    await press("开始处理");
    await advance(0);
    expect(orchestrations()).toHaveLength(2);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("resets design-first, repository and agent state when the task switches", async () => {
    await mount();
    await press("审查");
    await press("先出设计稿");
    await press("另一个仓库");
    expect(texts()).toContain("开始设计");
    item = { ...item, id: `00000000-0000-4000-8000-${(++sequence).toString().padStart(12, "0")}`, repoId: null };
    await act(async () => { renderer.update(element()); });
    await advance(0);
    expect(texts()).toContain("开始处理");
    expect(texts()).not.toContain("开始设计");
    await press("开始处理");
    await advance(0);
    const call = orchestrations().at(-1)!.input;
    expect(call).toMatchObject({ itemId: item.id, repoId: project.id });
    expect(call).not.toHaveProperty("profileId");
    expect(call).not.toHaveProperty("workflow");
  });

  it("shows an error when the launch receipt is rejected", async () => {
    await mount();
    host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "rejected", workspaceId: null, agentId: null, error: "所选 Agent 不可用", replayed: false }));
    await mount();
    await press("开始处理");
    await advance(0);
    expect(texts()).toContain("所选 Agent 不可用");
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("supports selecting projectless launch (__none__) and defaults to it when 0 repos exist", async () => {
    await mount();
    await press("无项目（独立工作区）");
    await press("开始处理");
    await advance(0);
    expect(orchestrations().at(-1)!.input).toMatchObject({ repoId: "__none__" });

    await act(async () => renderer.unmount());
    host.handlers.set("project-notes.launch-options", async () => ({ ...options, projects: [], project: null }));
    item = { ...item, projectId: "__inbox__", repoId: null };
    await mount();
    expect(texts()).toContain("无项目（独立工作区）");
    await press("开始处理");
    await advance(0);
    expect(orchestrations().at(-1)!.input).toMatchObject({ repoId: "__none__" });
  });
});
