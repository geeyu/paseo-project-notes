import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import type { DesignStatus } from "../shared/launch";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  calls: [] as Array<{ name: string; input: unknown }>,
  sent: [] as string[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 1200, height: 800, scale: 1, fontScale: 1 }),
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
  usePaseo: () => ({ agents: { ref: () => ({ send: async (text: string) => { host.sent.push(text); } }) } }),
  useAgent: () => null,
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? createElement("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => undefined, useToast: () => ({ show: () => {} }) };
});

const { DesignLine, DesignListCard } = await import("../client/design");
const { NoteDetail, resolveDetailActions } = await import("../client/detail");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#111111"])) } as never;
const statusBase: DesignStatus = {
  branch: null, commit: "abcdef123456", updatedAt: "2026-12-19T00:00:00.000Z", key: "note-task-1", slug: "project-ui",
  title: "项目插件重设计", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0", openDecisions: 2,
  openComments: 3, reportCount: 1, needsDevSync: false,
  stageArtboards: [
    { stageId: "concept", stageTitle: "01 概念与边界", artboards: [{ id: "a1", title: "概念图", changed: true }] },
    { stageId: "flow", stageTitle: "03 完整流程", artboards: [{ id: "a2", title: "主流程" }] },
  ],
  reports: [{ id: "r-verify-1", title: "实现还原验收报告", kind: "verify" }],
};
const item: BoardItem = {
  id: "00000000-0000-4000-8000-000000000001", projectId: "prj_x", kind: "task", title: "项目插件设计稿重构", body: "", status: "doing",
  priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null, repoId: null, workType: "requirement",
  completedAt: null, revision: 1, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null,
};
const config = {
  version: 1 as const,
  space: { mode: "per-pool" as const, isolation: "local" as const, concurrent: 1, title: "{{pool.name}}" },
  roles: { orchestrator: "implementation", designer: "implementation" },
  skills: { roots: [], default: [] },
  workflows: { default: "direct", items: { direct: { name: "通用直接实现", stages: [{ id: "implement", role: "orchestrator" }] }, "design-first": { name: "先设计再实现", stages: [{ id: "design", role: "designer" }, { id: "implement", role: "orchestrator", after: "design" }] } } },
  templates: { task: "{title}", parent: "{title}", syncNote: "", analyze: "{}", designDoc: "" },
};
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const labels = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
const press = async (renderer: ReactTestRenderer, label: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { await target.props.onPress(); });
};
const flush = async () => { await act(async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve(); }); };
const actions = { start: vi.fn(), copy: vi.fn(), update: vi.fn(), status: vi.fn(), edit: vi.fn(), remove: vi.fn(), restore: vi.fn(), open: vi.fn(), startPrompt: vi.fn(), snapshot: vi.fn() };

beforeEach(() => {
  host.handlers.clear();
  host.calls.length = 0;
  host.sent.length = 0;
  actions.start.mockClear();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.workflows.read", async () => ({ revision: 1, config, defaults: config, issues: [] }));
  host.handlers.set("project-notes.orchestrate", async () => ({ launchId: "launch-0001", stage: "started", workspaceId: "ws-1", agentId: "agent-new", error: null, replayed: false }));
  host.handlers.set("project-notes.launches", async input => (input as { itemId?: string }).itemId
    ? { revision: "r-item", records: [{ launchId: "launch-0001", itemId: item.id, stage: "started", workspaceId: "ws-1", agentId: "agent-1", error: null, at: "2026-12-19T00:00:00.000Z" }], agents: [] }
    : { revision: "r-1", records: [] });
  host.handlers.set("project-notes.space-panel", async () => ({ spaces: [], log: [] }));
});

async function mountDetail(design: DesignStatus | null, onOpenDesign = vi.fn(), onOpenDesignReport = vi.fn(), launches?: unknown, onOpenSession?: (agentId: string) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const element = createElement(QueryClientProvider, { client },
    createElement(NoteDetail, {
      theme, item, project: { id: "prj_x", name: "项目", path: "/repo" }, actions: actions as never, busy: false, compact: false, hostId: "host-1",
      design, onOpenDesign, onOpenDesignReport, launches, onOpenSession,
    } as never));
  const renderer = await act(async () => create(element as never));
  return { renderer, onOpenDesign, onOpenDesignReport };
}

describe("board card design pill and detail design list", () => {
  it("shows one business signal per design, in priority order, and falls back to branch/commit for legacy designs", async () => {
    const cases: Array<[DesignStatus, string]> = [
      [{ ...statusBase, lifecycleState: "approved", activeBaseline: "v1.1", needsDevSync: true }, "待同步 v1.1"],
      [{ ...statusBase, lifecycleState: "in_review", openDecisions: 2 }, "设计待确认 · 2 待拍板"],
      [{ ...statusBase, lifecycleState: "in_review", openDecisions: 0 }, "设计待确认"],
      [{ ...statusBase, lifecycleState: "revising", activeBaseline: "v1.0", workingVersion: "v1.1" }, "修订中 v1.1"],
      [{ ...statusBase, lifecycleState: "approved", activeBaseline: "v1.0", needsDevSync: false }, "设计已确认 v1.0"],
      [{ ...statusBase, lifecycleState: "drafting" }, "设计草稿"],
      [{ branch: "works", commit: "abcdef1234567890", updatedAt: null, title: "旧设计" }, "设计 · works · abcdef1"],
    ];
    for (const [status, expected] of cases) {
      let renderer!: ReactTestRenderer;
      await act(async () => { renderer = create(createElement(DesignLine, { theme, status })); });
      expect(textOf(renderer)).toContain(expected);
      await act(async () => renderer.unmount());
    }
  });

  it("renders a compact design row without artboard pills, with non-zero stats and direct report links", async () => {
    const onOpen = vi.fn();
    const onOpenReport = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(DesignListCard, {
        theme,
        status: { ...statusBase, lifecycleState: "revising", activeBaseline: "v1.0", workingVersion: "v1.1" },
        onOpen, onOpenReport,
      }));
    });
    const tree = textOf(renderer);
    expect(tree).toContain("项目插件重设计");
    expect(tree).toContain("修订中 v1.1");
    expect(tree).toContain("2 张画板");
    expect(tree).toContain("基线：v1.0");
    expect(tree).toContain("工作版 v1.1");
    expect(tree).toContain("2 项待拍板");
    expect(tree).toContain("3 条未解决批注");
    expect(tree).toContain("实现还原验收报告");
    expect(tree).not.toContain("01 概念与边界");
    expect(tree).not.toContain("03 完整流程");
    expect(tree).not.toContain("概念图");
    await press(renderer, "打开设计（项目插件重设计）");
    expect(onOpen).toHaveBeenCalledWith("project-ui");
    await press(renderer, "打开报告：实现还原验收报告");
    expect(onOpenReport).toHaveBeenCalledWith("r-verify-1", "project-ui");
    await act(async () => renderer.unmount());
  });

  it("omits zero-count stats from the design row", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(DesignListCard, {
        theme,
        status: { ...statusBase, openDecisions: 0, openComments: 0, reportCount: 0 },
        onOpen: vi.fn(),
      }));
    });
    const tree = textOf(renderer);
    expect(tree).not.toContain("0 项待拍板");
    expect(tree).not.toContain("0 条未解决批注");
    expect(tree).not.toContain("0 张画板");
    await act(async () => renderer.unmount());
  });

  it("drives the detail primary action from lifecycle state", async () => {
    const inReview = await mountDetail(statusBase);
    expect(labels(inReview.renderer)).toContain("审阅并确认设计");
    await press(inReview.renderer, "审阅并确认设计");
    expect(inReview.onOpenDesign).toHaveBeenCalledTimes(1);
    await act(async () => inReview.renderer.unmount());

    const revising = await mountDetail({ ...statusBase, lifecycleState: "revising", activeBaseline: "v1.0", workingVersion: "v1.1" });
    expect(labels(revising.renderer)).toContain("查看并确认修订");
    await press(revising.renderer, "查看并确认修订");
    expect(revising.onOpenDesign).toHaveBeenCalledTimes(1);
    await act(async () => revising.renderer.unmount());

    const needsSync = await mountDetail({ ...statusBase, lifecycleState: "approved", activeBaseline: "v1.1", workingVersion: "v1.1", needsDevSync: true });
    expect(labels(needsSync.renderer)).toContain("同步变更给开发");
    await act(async () => needsSync.renderer.unmount());

    const ready = await mountDetail({ ...statusBase, lifecycleState: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", needsDevSync: false });
    expect(labels(ready.renderer)).toContain("按设计进入开发");
    await press(ready.renderer, "按设计进入开发");
    expect(actions.start).toHaveBeenCalledWith(item);
    await act(async () => ready.renderer.unmount());
  });

  it("splits the detail into 概览 and 设计稿 tabs: overview has no design cards, the designs tab lists them cleanly", async () => {
    const { renderer, onOpenDesign, onOpenDesignReport } = await mountDetail(statusBase);
    expect(labels(renderer)).toEqual(expect.arrayContaining(["概览", "设计 (1)"]));
    // Overview keeps the body and the minimal action row, but no design card or artboard pills.
    const overview = textOf(renderer);
    expect(overview).toContain("项目插件设计稿重构");
    expect(overview).not.toContain("2 张画板");
    expect(overview).not.toContain("01 概念与边界");
    expect(overview).not.toContain("概念图");
    expect(overview).not.toContain("截止");
    expect(overview).not.toContain("没有标签");
    // The old mixed action box is gone: ownership and time sit in the meta line, secondary actions live in the board's ⋯ menu.
    expect(renderer.root.findAll(node => node.props.testID === "detail-properties")).toHaveLength(0);
    expect(textOf(renderer)).toContain("项目");

    await press(renderer, "设计 (1)");
    expect(textOf(renderer)).toContain("本任务设计 · 1 份");
    expect(textOf(renderer)).toContain("项目插件重设计");
    expect(textOf(renderer)).toContain("2 张画板");
    expect(textOf(renderer)).toContain("实现还原验收报告");
    expect(textOf(renderer)).not.toContain("01 概念与边界");
    expect(textOf(renderer)).not.toContain("概念图");
    await press(renderer, "打开设计（项目插件重设计）");
    expect(onOpenDesign).toHaveBeenLastCalledWith("project-ui");
    await press(renderer, "打开报告：实现还原验收报告");
    expect(onOpenDesignReport).toHaveBeenCalledWith("r-verify-1", "project-ui");
    await press(renderer, "新建设计");
    expect(textOf(renderer)).toContain("新建设计");
    const starts = () => renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "让 Agent 开始设计");
    expect(starts()[0]?.props.disabled).toBe(true);
    const briefInput = renderer.root.find(node => is(node, "TextInput") && node.props.testID === "new-design-brief");
    await act(async () => { briefInput.props.onChangeText("登录页与注册流程"); });
    expect(starts()[0]?.props.disabled).toBe(false);
    await press(renderer, "让 Agent 开始设计");
    await flush();
    expect(host.calls.find(call => call.name === "project-notes.orchestrate")?.input).toMatchObject({
      itemId: item.id, projectId: item.projectId, workflow: "design-first", brief: "登录页与注册流程",
    });
    expect(host.calls.some(call => call.name === "project-notes.design-library.create")).toBe(false);
    await act(async () => renderer.unmount());
  });

  it("shows a clean empty state on the designs tab when the task has none", async () => {
    const { renderer } = await mountDetail(null);
    expect(labels(renderer)).toEqual(expect.arrayContaining(["概览", "设计"]));
    await press(renderer, "设计");
    expect(textOf(renderer)).toContain("还没有设计");
    await press(renderer, "新建设计");
    expect(renderer.root.findAll(node => is(node, "Modal"))).toHaveLength(1);
    expect(textOf(renderer)).toContain("让 Agent 开始设计");
    await press(renderer, "取消");
    expect(renderer.root.findAll(node => is(node, "Modal"))).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("routes the design brief through orchestrate even when an open conversation exists, never a raw agent send", async () => {
    const open = vi.fn();
    const onOpenSession = vi.fn();
    const links = {
      directory: { ready: () => true, get: () => undefined, list: () => [], version: () => 0, dispose() {}, subscribe: () => () => undefined },
      records: () => [{ launchId: "launch-0001", itemId: item.id, stage: "started", workspaceId: "ws-1", agentId: "agent-1", error: null, at: "2026-12-19T00:00:00.000Z" }],
      open,
    };
    const { renderer } = await mountDetail(statusBase, vi.fn(), vi.fn(), links, onOpenSession);
    await press(renderer, "设计 (1)");
    await press(renderer, "新建设计");
    const briefInput = renderer.root.find(node => is(node, "TextInput") && node.props.testID === "new-design-brief");
    await act(async () => { briefInput.props.onChangeText("改版后的筛选抽屉"); });
    await press(renderer, "让 Agent 开始设计");
    await flush();
    expect(host.sent).toHaveLength(0);
    const call = host.calls.find(entry => entry.name === "project-notes.orchestrate");
    expect(call?.input).toMatchObject({ itemId: item.id, projectId: item.projectId, workflow: "design-first", brief: "改版后的筛选抽屉" });
    expect(onOpenSession).toHaveBeenCalledWith("agent-new");
    expect(host.calls.some(entry => entry.name === "project-notes.design-library.create")).toBe(false);
    await act(async () => renderer.unmount());
  });

  it("renders parent breadcrumbs and subtasks, opens them on press and creates a child", async () => {
    const parent = { ...item, id: "00000000-0000-4000-8000-000000000010", title: "父任务" };
    const grand = { ...item, id: "00000000-0000-4000-8000-000000000011", title: "总任务" };
    const childDone = { ...item, id: "00000000-0000-4000-8000-000000000020", title: "子任务甲", status: "done" as const, parentId: item.id };
    const childDoing = { ...item, id: "00000000-0000-4000-8000-000000000021", title: "子任务乙", status: "doing" as const, priority: "high" as const, parentId: item.id };
    const onOpenItem = vi.fn(), onCreateChild = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const element = createElement(QueryClientProvider, { client },
      createElement(NoteDetail, {
        theme, item, project: { id: "prj_x", name: "项目", path: "/repo" }, actions: actions as never, busy: false, compact: false, hostId: "host-1",
        parentChain: [parent, grand], children: [childDoing, childDone], onOpenItem, onCreateChild,
      } as never));
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(element as never); });
    await flush();
    expect(renderer.root.findAll(node => node.props.testID === "detail-parent-chain")).toHaveLength(1);
    expect(renderer.root.findAll(node => node.props.testID === "detail-subtasks")).toHaveLength(1);
    expect(textOf(renderer)).toContain("父任务");
    expect(textOf(renderer)).toContain("总任务");
    expect(textOf(renderer)).toContain("已完成 1/2");
    expect(textOf(renderer)).toContain("子任务甲");
    expect(textOf(renderer)).toContain("子任务乙");
    expect(textOf(renderer)).toContain("重点");
    await press(renderer, "打开父任务：父任务");
    expect(onOpenItem).toHaveBeenCalledWith(parent);
    await press(renderer, "打开子任务：子任务乙");
    expect(onOpenItem).toHaveBeenCalledWith(childDoing);
    await press(renderer, "新建子任务");
    expect(onCreateChild).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });

  it("lists every design of a task in the designs tab and opens the chosen one", async () => {
    const second = { slug: "second-design", title: "第二份设计", lifecycleState: "drafting" as const, openDecisions: 0, openComments: 0, reportCount: 0, needsDevSync: false };
    const { renderer, onOpenDesign } = await mountDetail({
      ...statusBase,
      designs: [
        { slug: "project-ui", title: statusBase.title, lifecycleState: statusBase.lifecycleState, activeBaseline: statusBase.activeBaseline, workingVersion: statusBase.workingVersion, openDecisions: 2, openComments: 3, reportCount: 1, needsDevSync: false, stageArtboards: statusBase.stageArtboards, reports: statusBase.reports },
        second,
      ],
    });
    expect(labels(renderer)).toEqual(expect.arrayContaining(["设计 (2)"]));
    await press(renderer, "设计 (2)");
    expect(textOf(renderer)).toContain("本任务设计 · 2 份");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["打开设计（项目插件重设计）", "打开设计（第二份设计）"]));
    await press(renderer, "打开设计（第二份设计）");
    expect(onOpenDesign).toHaveBeenLastCalledWith("second-design");
    await act(async () => renderer.unmount());
  });

  it("puts a 设计稿 button on every launch card that opens the design directly even when several exist", async () => {
    const open = vi.fn();
    const links = {
      directory: { ready: () => true, get: () => undefined, list: () => [], version: () => 0, dispose() {}, subscribe: () => () => undefined },
      records: () => [{ launchId: "launch-0001", itemId: item.id, stage: "started", workspaceId: "ws-1", agentId: "agent-1", error: null, at: "2026-12-19T00:00:00.000Z" }],
      open,
    };
    const single = await mountDetail(statusBase, vi.fn(), vi.fn(), links);
    let target = single.renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "设计")[0];
    for (let i = 0; !target && i < 30; i += 1) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      target = single.renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "设计")[0];
    }
    expect(target).toBeDefined();
    await act(async () => { target!.props.onPress(); });
    expect(single.onOpenDesign).toHaveBeenCalledWith("project-ui");
    await act(async () => single.renderer.unmount());

    const second = { ...statusBase, slug: "second-design", title: "第二份设计" };
    const many = await mountDetail({ ...statusBase, designs: [statusBase, second] }, vi.fn(), vi.fn(), links);
    let multi = many.renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "设计 · 2 份")[0];
    for (let i = 0; !multi && i < 30; i += 1) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      multi = many.renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "设计 · 2 份")[0];
    }
    expect(multi).toBeDefined();
    await act(async () => { multi!.props.onPress(); });
    expect(many.onOpenDesign).toHaveBeenCalledWith("project-ui");
    expect(textOf(many.renderer)).not.toContain("本任务设计 · 2 份");
    await act(async () => many.renderer.unmount());
  });

  it("recognizes inbox-stored pooled tasks for design actions and lets ideas switch project via the project pill", async () => {
    const pooledInInbox: BoardItem = { ...item, projectId: "__inbox__", poolId: "pool-1" };
    const resolved = resolveDetailActions({
      item: pooledInInbox,
      phase: null,
      design: { ...statusBase, lifecycleState: "approved", activeBaseline: "v1.0", needsDevSync: false },
    });
    expect(resolved.actions[0]).toMatchObject({ id: "start", label: "按设计进入开发" });

    const onFiling = vi.fn();
    const idea: BoardItem = { ...item, id: "00000000-0000-4000-8000-000000000088", kind: "idea", projectId: "__inbox__", poolId: "pool-1", title: "新想法" };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const element = createElement(QueryClientProvider, { client },
      createElement(NoteDetail, {
        theme, item: idea, project: { id: "pool-1", name: "Web 应用", path: "" }, poolName: "Web 应用",
        pools: [{ id: "pool-1", name: "Web 应用" }, { id: "pool-2", name: "管理平台" }],
        actions: actions as never, busy: false, compact: false, hostId: "host-1", onFiling,
      } as never));
    const renderer = await act(async () => create(element as never));
    expect(textOf(renderer)).toContain("Web 应用");
    await press(renderer, "归属项目：Web 应用");
    await press(renderer, "管理平台");
    expect(onFiling).toHaveBeenCalledWith("pool-2");
    await act(async () => renderer.unmount());
  });
});
