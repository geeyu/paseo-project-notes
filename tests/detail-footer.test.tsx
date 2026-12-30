import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem, BoardSnapshot, DashboardUpdate } from "../shared/board";
import type { QuickEntry } from "../shared/quick";
import { liteAgent, type AgentDirectory, type AgentLite } from "../client/agent-directory";
import type { QuickStore } from "../client/quick-store";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: any) => Promise<unknown>>(),
  calls: [] as { method: string; input: any }[],
  toasts: [] as string[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator",
  SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 1, fontScale: 1 }),
}));
vi.mock("../client/motion", () => ({ Ping: () => null, Breathe: ({ children }: { children: unknown }) => children, Flash: () => null, useChangeCount: () => 0 }));
vi.mock("@getpaseo/plugin/client", () => {
  const cache = new Map<string, unknown>();
  return {
    usePaseo: () => ({ agents: { ref: () => ({ send: async () => undefined }) } }),
    useWorkspace: () => null,
    useAgent: () => null,
    useRpc: (contract: PluginRpcContract) => {
      if (!cache.has(contract.name)) cache.set(contract.name, async (input: unknown) => {
        const parsed = await contract.input.parseAsync(input);
        host.calls.push({ method: contract.name, input: parsed });
        const handler = host.handlers.get(contract.name); if (!handler) throw new Error(`unexpected ${contract.name}`);
        return contract.output.parseAsync(await handler(parsed));
      });
      return cache.get(contract.name);
    },
  };
});
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const { createElement: h } = await import("react");
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? h("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  const FlatList = ({ data, renderItem, ListEmptyComponent, ...props }: any) => h("FlatList", props, data.length ? data.slice(0, props.initialNumToRender ?? data.length).map((item: any, index: number) => h("Row", { key: index }, renderItem({ item, index }))) : ListEmptyComponent);
  return { Icon: "Icon", Modal, FlatList, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => undefined, useToast: () => ({ show: (message: string) => host.toasts.push(message), error: (message: string) => host.toasts.push(message) }) };
});

const { NotesSurface } = await import("../client/board");
const { resolveDetailActions } = await import("../client/detail");
const { TaskSnapshotCard, cleanSummaryDisplay, parseAuthorityRefRow } = await import("../client/primitives/task-snapshot-card");
const { LaunchChip, LaunchHistory } = await import("../client/launch-ui");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#000000"])) } as never;
const now = "2026-10-15T08:00:00.000Z";
const taskId = "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", promptId = "7a1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const projects = [{ id: "__inbox__", name: "随手记", path: "暂不归入项目的想法" }, { id: "prj_git", name: "Git 项目", path: "/repo/git" }];
const task = (patch: Partial<BoardItem> = {}): BoardItem => ({
  id: taskId, projectId: "prj_git", revision: 1, kind: "task", title: "修复登录超时", body: "", status: "doing", priority: "normal", pinned: false,
  createdAt: now, updatedAt: now, deletedAt: null, ...patch,
});
let serverBoard: BoardSnapshot;
function dashboard(input: { revision?: string }): DashboardUpdate {
  const revision = `rev-${serverBoard.revision}`;
  return input.revision === revision ? { unchanged: true, revision } : { revision, projects, boards: [serverBoard] };
}
function fakeDirectory(initial: AgentLite[]) {
  const agents = new Map(initial.map(agent => [agent.id, agent]));
  const directory: AgentDirectory = {
    ready: () => true, get: id => agents.get(id), list: () => [...agents.values()], version: () => 0, dispose() {},
    subscribe: () => () => undefined,
  };
  return directory;
}
function fakeQuick(initial: QuickEntry[]): QuickStore {
  let entries = initial, revision = "rev-q1";
  return {
    entries: () => entries, revision: () => revision, ready: () => true, version: () => 0, refresh: async () => {}, dispose() {}, subscribe: () => () => undefined,
    adopt(values, next) { entries = (values as { prompts: QuickEntry[] }).prompts; revision = next; },
  };
}
const liveAgent = (patch: Record<string, unknown> = {}) => liteAgent({
  id: "agent-1", workspaceId: "ws-1", provider: "omp", status: "running", pendingPermissions: [], title: "修复登录超时",
  createdAt: now, updatedAt: now, labels: { "project-notes.item-id": taskId, "project-notes.launch-id": "launch-0001" }, ...patch,
} as never)!;
const launchesHandler = async (input: { itemId?: string; revision?: string }) => {
  if (input.itemId) return { revision: "r-item", records: [{ launchId: "launch-0001", itemId: taskId, stage: "started", workspaceId: "ws-1", agentId: "agent-1", error: null, at: now }], agents: [] };
  return input.revision === "r-1" ? { unchanged: true, revision: "r-1" } : { revision: "r-1", records: [{ launchId: "launch-0001", itemId: taskId, stage: "started", workspaceId: "ws-1", agentId: "agent-1", error: null, at: now }] };
};
const workflowConfig = { version: 1, space: { mode: "per-pool", isolation: "local", concurrent: 1, title: "{{pool.name}}" }, roles: {}, skills: { roots: [], default: [] }, workflows: { default: "direct", items: { direct: { name: "direct", stages: [{ id: "implement", role: "orchestrator", skills: [], syncNote: true }] } } }, templates: { task: "{title}", syncNote: "", analyze: "" } };

let renderer: ReactTestRenderer;
const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const texts = (root: ReactTestInstance) => root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((child): child is string => typeof child === "string");
const labels = (root: ReactTestInstance) => root.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string").map(node => node.props.accessibilityLabel as string);
const press = (root: ReactTestInstance, label: string) => act(async () => {
  const target = root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  target.props.onPress();
});
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const calls = (method: string) => host.calls.filter(call => call.method === method).map(call => call.input);
async function mount(options: { compact?: boolean; services?: { directory: AgentDirectory; quick: QuickStore }; params?: Record<string, string> } = {}) {
  await act(async () => {
    renderer = create(createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(NotesSurface, { theme, host: { id: "srv-1", label: "测试主机" }, layout: { compact: Boolean(options.compact), platform: "web" }, navigation, ...(options.services ? { services: options.services } : {}), ...(options.params ? { params: options.params } : {}) } as never)), { unstable_isConcurrent: true } as never);
  });
  await advance(0);
  const root = renderer.root;
  if (options.compact) {
    const layoutNodes = root.findAll(node => is(node, "View") && typeof node.props.onLayout === "function");
    await act(async () => { for (const node of layoutNodes) node.props.onLayout({ nativeEvent: { layout: { width: 390, height: 844, x: 0, y: 0 } } }); });
    const lateLayoutNodes = root.findAll(node => is(node, "View") && typeof node.props.onLayout === "function");
    await act(async () => { for (const node of lateLayoutNodes) node.props.onLayout({ nativeEvent: { layout: { width: 390, height: 844, x: 0, y: 0 } } }); });
    await advance(0);
  }
  return root;
}

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  vi.useFakeTimers({ now: Date.parse("2026-10-15T08:33:00.000Z") });
  host.calls.length = 0; host.handlers.clear(); host.toasts.length = 0; navigation.openAgent.mockReset(); navigation.openWorkspace.mockReset();
  serverBoard = { projectId: "prj_git", revision: 1, items: [task()] };
  host.handlers.set("project-notes.dashboard", async input => dashboard(input));
  host.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [{ id: "prj_git", name: "Git 项目", color: "blue", order: 0, createdAt: now, repoIds: ["prj_git"] }], filters: [] }));
  host.handlers.set("project-notes.workflows.read", async () => ({ revision: 1, config: workflowConfig, defaults: workflowConfig, issues: [] }));
  host.handlers.set("project-notes.design-status", async (input: { itemIds: string[] }) => Object.fromEntries(input.itemIds.map(id => [id, null])));
  host.handlers.set("project-notes.space-panel", async () => ({ spaces: [], log: [] }));
  host.handlers.set("project-notes.launches", launchesHandler);
  host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "started", workspaceId: "ws-1", agentId: "agent-new", error: null, replayed: false }));
  host.handlers.set("project-notes.launch-cancel-queued", async () => ({ ok: true }));
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("detail action state machine", () => {
  it("opens the session while running instead of starting another one, and handles queued, done and failed states", () => {
    const running = resolveDetailActions({ item: task(), phase: "running", hasSession: true, hasChooseAgent: true, hasDesignAction: true });
    expect(running.actions[0]).toMatchObject({ id: "session", label: "进入会话", variant: "primary" });
    expect(running.actions.some(action => action.id === "start")).toBe(false);

    const queued = resolveDetailActions({
      item: task(), phase: "queued", launchId: "launch-q1",
      pages: [{ launchId: "launch-q1", stage: "queued", itemId: taskId, at: now } as never],
    });
    expect(queued.actions.map(action => action.id)).toEqual(["queued", "cancelQueued", "edit"]);
    expect(queued.actions[0]!.label).toContain("#1");

    const done = resolveDetailActions({ item: task({ status: "done" }), phase: "idle", hasSession: true });
    expect(done.actions[0]).toMatchObject({ id: "reopen", label: "重新打开" });

    for (const phase of ["failed", "rejected"] as const) {
      const failed = resolveDetailActions({ item: task(), phase });
      expect(failed.actions[0]).toMatchObject({ id: "wake", label: "继续会话" });
    }

    const idle = resolveDetailActions({ item: task(), phase: "idle", hasSession: true });
    expect(idle.actions[0]).toMatchObject({ id: "session", label: "进入会话" });
    const fresh = resolveDetailActions({ item: task(), phase: null, hasChooseAgent: true });
    expect(fresh.actions.find(action => action.id === "choose")).toMatchObject({ icon: "Bot" });
  });
});

describe("phone detail footer", () => {
  it("picks an Agent inline in the phone detail and starts the task with that profile", async () => {
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [],
      agents: [
        { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
        { id: "review", name: "审查", provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "high", notes: "用于代码审查与方案复核" },
      ] }));
    const root = await mount({ compact: true, services: { directory: fakeDirectory([]), quick: fakeQuick([]) } });
    await press(root, "修复登录超时");
    await advance(0);
    expect(root.findAll(node => is(node, "Modal") && node.props.title === "选择执行 Agent")).toHaveLength(0);
    await press(root, "选 Agent");
    await advance(0);
    expect(texts(root)).toContain("model-fast · Oh My Pi · Full access · Max");
    expect(texts(root)).toContain("用于写代码、改代码、修 bug");
    expect(texts(root)).toContain("composer-2.5 · Cursor · Agent · High");
    expect(texts(root)).toContain("用于代码审查与方案复核");
    await press(root, "审查");
    await advance(0);
    expect(texts(root)).toContain("审查");
    expect(root.findAll(node => is(node, "Modal") && node.props.title === "选择执行 Agent")).toHaveLength(0);
    await press(root, "开始处理");
    await advance(0);
    const call = calls("project-notes.orchestrate")[0];
    expect(call).toMatchObject({ profileId: "review" });
  });

  it("lets a failed task switch Agent and passes the chosen profile to 继续会话", async () => {
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [],
      agents: [
        { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
        { id: "review", name: "审查", provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "high", notes: "用于代码审查与方案复核" },
      ] }));
    const root = await mount({ compact: true, services: { directory: fakeDirectory([liveAgent({ status: "error" })]), quick: fakeQuick([]) } });
    await press(root, "修复登录超时");
    await advance(0);
    expect(labels(root)).toContain("继续会话");
    await press(root, "选 Agent");
    await advance(0);
    await press(root, "审查");
    await advance(0);
    await press(root, "继续会话");
    await advance(0);
    expect(calls("project-notes.orchestrate")[0]).toMatchObject({ profileId: "review" });
  });

  it("moves low-frequency pin and priority into the more menu on compact phone headers to keep the title bar roomy", async () => {
    host.handlers.set("project-notes.write", async (input: { operation: { type: string; id: string; fields?: Record<string, unknown> } }) => {
      serverBoard = { ...serverBoard, revision: serverBoard.revision + 1,
        items: serverBoard.items.map(item => item.id === input.operation.id ? { ...item, ...(input.operation.fields ?? {}), revision: item.revision + 1 } : item) };
      return { board: serverBoard, itemId: input.operation.id, replayed: false };
    });
    const root = await mount({ compact: true, services: { directory: fakeDirectory([]), quick: fakeQuick([]) } });
    await press(root, "修复登录超时");
    await advance(0);
    const detail = () => root.findAll(node => (is(node, "SafeAreaView") || is(node, "View")) && node.props.testID === "compact-detail")[0]!;
    // Pin and Flag stay out of the compact top header so the task title has room.
    expect(labels(detail())).not.toContain("置顶");
    expect(labels(detail())).not.toContain("标为重点");
    expect(labels(detail())).toEqual(expect.arrayContaining(["编辑", "更多", "关闭"]));
    // Both actions remain completely accessible from the More menu.
    await press(root, "更多");
    let modal = root.findAll(node => is(node, "Modal") && node.props.title === "更多").at(-1)!;
    let menuLabels = modal.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string").map(node => node.props.accessibilityLabel as string);
    expect(menuLabels).toEqual(expect.arrayContaining(["复制内容", "置顶", "标为重点", "移入回收站"]));
    await press(modal, "置顶");
    await advance(0);
    expect(calls("project-notes.write").at(-1)).toMatchObject({ operation: { type: "update", fields: { pinned: true } } });
    await press(root, "更多");
    modal = root.findAll(node => is(node, "Modal") && node.props.title === "更多").at(-1)!;
    await press(modal, "标为重点");
    await advance(0);
    expect(calls("project-notes.write").at(-1)).toMatchObject({ operation: { type: "update", fields: { priority: "high" } } });
    await press(root, "更多");
    modal = root.findAll(node => is(node, "Modal") && node.props.title === "更多").at(-1)!;
    menuLabels = modal.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string").map(node => node.props.accessibilityLabel as string);
    expect(menuLabels).toEqual(expect.arrayContaining(["取消置顶", "取消重点"]));
  });

  it("wraps compact detail footer cleanly on 390px when 3 actions appear and keeps 2 actions on one row", async () => {
    // 2 actions: primary ("开始处理") + "标记完成" -> single row without full-width primary wrapper.
    host.handlers.set("project-notes.launches", async () => ({ revision: "r-empty", records: [] }));
    const twoRoot = await mount({ compact: true, services: { directory: fakeDirectory([]), quick: fakeQuick([]) } });
    await press(twoRoot, "修复登录超时");
    await advance(0);
    const twoFooter = twoRoot.find(node => node.props.testID === "compact-detail-footer");
    expect(twoFooter.props.style).toMatchObject({ flexDirection: "row", flexWrap: "wrap" });
    expect(twoFooter.findAll(node => node.props.testID === "compact-detail-footer-primary-row")).toHaveLength(0);
    expect(labels(twoFooter)).toEqual(["开始处理", "标记完成"]);
    await act(async () => renderer.unmount());

    // 3 actions: design review primary + "标记完成" + "进入会话" -> primary gets its own 100% row so nothing squishes.
    host.handlers.set("project-notes.launches", launchesHandler);
    host.handlers.set("project-notes.design-status", async () => ({
      [taskId]: {
        branch: "main", commit: "abcdef1", updatedAt: now, key: "dsn-dcac466a", slug: "review-flow",
        title: "审阅设计", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0",
        openDecisions: 1, openComments: 0, reportCount: 0, needsDevSync: false,
      },
    }));
    const threeRoot = await mount({ compact: true, services: { directory: fakeDirectory([liveAgent()]), quick: fakeQuick([]) } });
    await press(threeRoot, "修复登录超时");
    await advance(0);
    const threeFooter = threeRoot.find(node => node.props.testID === "compact-detail-footer");
    expect(threeFooter.props.style).toMatchObject({ flexDirection: "row", flexWrap: "wrap" });
    const primaryRow = threeFooter.find(node => node.props.testID === "compact-detail-footer-primary-row");
    expect(primaryRow.props.style).toMatchObject({ flexBasis: "100%" });
    expect(labels(threeFooter)).toEqual(["审阅并确认设计", "标记完成", "进入会话"]);
  });

  it("shows 进入会话 for a running task, opens the existing agent and never starts a duplicate session", async () => {
    const root = await mount({ compact: true, services: { directory: fakeDirectory([liveAgent()]), quick: fakeQuick([]) } });
    await press(root, "修复登录超时");
    await advance(0);
    const footerLabels = labels(root);
    expect(footerLabels).toContain("进入会话");
    expect(footerLabels).not.toContain("开始处理");
    await press(root, "进入会话");
    expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "agent-1", serverId: "srv-1" });
    expect(calls("project-notes.orchestrate")).toHaveLength(0);
  });

  it("lets startNote reuse a live session instead of orchestrating again", async () => {
    const root = await mount({ services: { directory: fakeDirectory([liveAgent()]), quick: fakeQuick([]) } });
    await press(root, "修复登录超时");
    await advance(0);
    // Activity fold collapses LaunchHistory by default; 1-click expands it cleanly.
    expect(root.findAll(node => node.props.testID === "launch-history")).toHaveLength(0);
    await press(root, "会话与工程记录");
    await advance(0);
    const history = root.find(node => node.props.testID === "launch-history");
    await press(history, "新建会话");
    await advance(0);
    expect(calls("project-notes.orchestrate")).toHaveLength(0);
    expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "agent-1", serverId: "srv-1" });
  });

  it("exposes single canonical designs block (with Link Existing & New Design), removes header/history design duplication, and renders transparent AI summaries", async () => {
    host.handlers.set("project-notes.launches", async () => ({ revision: "r-1", records: [] }));
    const root = await mount({ compact: true, services: { directory: fakeDirectory([]), quick: fakeQuick([]) } });
    await press(root, "修复登录超时");
    await advance(0);
    const detail = root.findAll(node => (is(node, "SafeAreaView") || is(node, "View")) && node.props.testID === "compact-detail")[0]!;
    expect(detail.findAll(node => node.props.testID === "detail-tabs")).toHaveLength(0);
    // Even with 0 linked designs, shows concise header with Link Existing & New Design actions (AC-G2 / AC-H1).
    expect(detail.findAll(node => node.props.testID === "detail-designs")).toHaveLength(1);
    expect(labels(detail)).toEqual(expect.arrayContaining(["关联已有设计", "新建设计", "开始处理", "标记完成"]));
    await act(async () => renderer.unmount());

    host.handlers.set("project-notes.design-status", async () => ({
      [taskId]: {
        branch: "main", commit: "abcdef1", updatedAt: now, key: "dsn-dcac466a", slug: "can-word-admin-design",
        title: "词啃啃管理后台设计", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0",
        openDecisions: 1, openComments: 0, reportCount: 0, needsDevSync: false,
      },
    }));
    serverBoard = {
      projectId: "prj_git",
      revision: 1,
      items: [task({
        body: "",
        autoSummary: "已完成 dsn-dcac466a/can-word-admin-design 审校与验收",
        snapshot: {
          goal: "完成管理后台改造",
          completed: ["落地接口", "完成单测", "完成真机截图"],
          verified: "vitest 全部 80 项用例通过，且桌面与 390px 手机端零溢出、对比度达标，已经过完整联调验证。",
          nextSteps: ["合并主干并发布", "观察线上错误率"],
          branch: "feat/admin-v2",
          headCommit: "d06e6c7890",
          authorityRefs: [
            "can-word-admin/00-总览.md",
            "spec/ir/apis/openapi.yaml",
            "design:dsn-dcac466a/can-word-admin-design",
            "client/detail.tsx",
            "matey-server d06e6c78",
          ],
          updatedAt: now,
        },
      })],
    };
    const richRoot = await mount({ compact: true, services: { directory: fakeDirectory([]), quick: fakeQuick([]) } });
    await press(richRoot, "修复登录超时");
    await advance(0);
    const richDetail = richRoot.findAll(node => (is(node, "SafeAreaView") || is(node, "View")) && node.props.testID === "compact-detail")[0]!;
    expect(richDetail.findAll(node => node.props.testID === "detail-tabs")).toHaveLength(0);
    expect(richDetail.findAll(node => node.props.testID === "detail-designs")).toHaveLength(1);
    // Top modal header no longer duplicates the Palette icon button (AC-U2).
    expect(labels(richDetail)).not.toContain("打开画布");
    const shown = texts(richDetail);
    expect(shown).toContain("关联设计 · 1");
    expect(shown).toContain("词啃啃管理后台设计");
    expect(shown).toContain("查看画布");
    expect(shown).not.toContain("没有正文");
    // Internal dsn-xxxxxxxx/ prefix is cleaned out of displayed AI summary, with explicit AI 摘要 badge.
    expect(shown.some(text => text.includes("dsn-dcac466a/"))).toBe(false);
    expect(shown.some(text => text.includes("已完成 词啃啃管理后台设计 审校与验收"))).toBe(true);
    expect(richDetail.findAll(node => node.props.testID === "ai-summary-badge")).toHaveLength(1);
    expect(shown).toContain("AI 摘要");
    expect(shown).toContain("feat/admin-v2 @ d06e6c7");
    // Zero L3 engineering boilerplate or authorityRefs lists rendered.
    expect(richDetail.findAll(node => node.props.testID === "snapshot-log-body")).toHaveLength(0);
    expect(richDetail.findAll(node => node.props.testID === "snapshot-log-toggle")).toHaveLength(0);
    expect(richDetail.findAll(node => node.props.testID === "snapshot-refs-list")).toHaveLength(0);
    expect(shown).not.toContain("完成管理后台改造");
    expect(shown).not.toContain("00-总览.md");
  });

  it("keeps multi-select delete and exit reachable in the compact layout and opts the pager into nested scrolling", async () => {
    const root = await mount({ compact: true, services: { directory: fakeDirectory([]), quick: fakeQuick([]) } });
    const pager = root.find(node => node.props.testID === "status-pager");
    expect(pager.props.nestedScrollEnabled).toBe(true);
    expect(pager.props.directionalLockEnabled).toBe(true);
    expect(root.findAll(node => is(node, "FlatList")).some(node => node.props.nestedScrollEnabled === true)).toBe(true);
    await press(root, "更多操作");
    await press(root, "多选");
    await press(root, "选择：修复登录超时");
    expect(labels(root)).toEqual(expect.arrayContaining(["移入回收站", "取消选择"]));
    const selectionBar = root.findAll(node => is(node, "View")).find(node => node.findAll(child => is(child, "Text") && child.children.includes("已选 1")).length > 0);
    expect(selectionBar).toBeDefined();
    expect(selectionBar!.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "移入回收站")).toHaveLength(1);
    expect(selectionBar!.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "取消选择")).toHaveLength(1);
  });
});

describe("quick manager edit wiring", () => {
  it("opens the prompt editor from 编辑 and has no dead send-to-space button", async () => {
    const prompt = task({ id: promptId, kind: "prompt", title: "跑测试并修复", body: "运行全部测试，修好失败的用例。", status: "todo" });
    serverBoard = { projectId: "prj_git", revision: 1, items: [prompt] };
    const entry: QuickEntry = { projectId: "prj_git", itemId: promptId, label: prompt.title, template: false, hidden: false, revision: 1 };
    const root = await mount({ services: { directory: fakeDirectory([]), quick: fakeQuick([entry]) }, params: { view: "quick" } });
    expect(texts(root)).toContain("跑测试并修复");
    expect(labels(root)).not.toContain("发送到当前 Space");
    await press(root, "编辑");
    await advance(0);
    expect(root.findAll(node => node.props.testID === "quick-manager-list")).toHaveLength(0);
    const title = root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "标题");
    const body = root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文");
    expect(title.props.defaultValue).toBe("跑测试并修复");
    expect(body.props.defaultValue).toBe("运行全部测试，修好失败的用例。");
  });
});

describe("first-run onboarding", () => {
  it("shows the two real steps on a fresh install and closes the guide before opening project management", async () => {
    const data = new Map<string, string>([["project-notes.onboarded", ""]]);
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
    vi.stubGlobal("window", { localStorage: storage, addEventListener() {}, removeEventListener() {} });
    try {
      serverBoard = { projectId: "prj_git", revision: 1, items: [] };
      host.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [{ id: "pool_empty", name: "空项目", color: "green", order: 0, createdAt: now, repoIds: [] }], filters: [] }));
      const root = await mount();
      await advance(0);
      expect(root.findAll(node => is(node, "Modal") && node.props.title === "首次使用引导").length).toBeGreaterThan(0);
      expect(texts(root)).toEqual(expect.arrayContaining(["项目与仓库", "收集箱与多级任务", "会话面板与 AI 进展同步", "打开项目管理", "先看看板"]));
      const guide = root.find(node => is(node, "Modal") && node.props.title === "首次使用引导");
      // Duplicate dashed empty boxes are gone: each step action appears once inside the guide, not repeated.
      expect(guide.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "打开项目管理")).toHaveLength(1);
      expect(guide.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "新建任务")).toHaveLength(1);
      const dialogText = texts(root).join("\n");
      expect(dialogText).not.toContain("角色");
      expect(dialogText).not.toContain("技能：");
      expect(dialogText).not.toContain("工作流");
      expect(dialogText).not.toContain("模板");
      await press(root, "打开项目管理");
      expect(root.findAll(node => is(node, "Modal") && node.props.title === "首次使用引导")).toHaveLength(0);
      expect(texts(root)).toContain("为任务分类归属，并配置默认关联的代码仓库。");
    } finally {
      await act(async () => renderer.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("silently retires the guide for returning users who already have tasks or bound pools", async () => {
    const data = new Map<string, string>([["project-notes.onboarded", ""]]);
    const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
    vi.stubGlobal("window", { localStorage: storage, addEventListener() {}, removeEventListener() {} });
    try {
      const root = await mount();
      await advance(0);
      expect(root.findAll(node => is(node, "Modal") && node.props.title === "首次使用引导")).toHaveLength(0);
      expect(data.get("project-notes.onboarded")).toBe("1");
    } finally {
      await act(async () => renderer.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("detail ancestor breadcrumbs and subtask tree", () => {
  it("renders nested subtasks with rollup progress, drills down with ancestor breadcrumbs, and opens the subtask editor", async () => {
    const rootTaskId = "11111111-1111-4111-8111-111111111111";
    const childDoneId = "22222222-2222-4222-8222-222222222222";
    const grandChildId = "44444444-4444-4444-8444-444444444444";
    serverBoard = {
      projectId: "prj_git",
      revision: 1,
      items: [
        task({ id: rootTaskId, parentId: null, title: "认证体系升级", status: "doing" }),
        task({ id: taskId, parentId: rootTaskId, title: "修复登录超时", status: "doing" }),
        task({ id: childDoneId, parentId: taskId, title: "补齐弱网重试单测", status: "done" }),
        task({ id: grandChildId, parentId: childDoneId, title: "覆盖断网重连边界", status: "todo" }),
      ],
    };
    const root = await mount({ services: { directory: fakeDirectory([]), quick: fakeQuick([]) } });

    // Open top-level task: no ancestor breadcrumbs, nested subtask tree shows all 3 descendants with 1/3 · 33% rollup.
    await press(root, "认证体系升级");
    await advance(0);
    expect(root.findAll(node => node.props.testID === "detail-breadcrumbs")).toHaveLength(0);
    const subtasksBox = root.find(node => node.props.testID === "detail-subtasks");
    expect(texts(subtasksBox)).toEqual(expect.arrayContaining(["子任务", "1/3 · 33%", "修复登录超时", "补齐弱网重试单测", "覆盖断网重连边界"]));
    expect(subtasksBox.find(node => node.props.testID === `detail-subtask-${taskId}`)).toBeDefined();
    expect(subtasksBox.find(node => node.props.testID === `detail-subtask-${childDoneId}`)).toBeDefined();
    expect(subtasksBox.find(node => node.props.testID === `detail-subtask-${grandChildId}`)).toBeDefined();

    // Drill down into child task: ancestor breadcrumb shows parent "认证体系升级" and navigates back cleanly.
    await press(subtasksBox, "修复登录超时");
    await advance(0);
    const breadcrumbs = root.find(node => node.props.testID === "detail-breadcrumbs");
    expect(texts(breadcrumbs)).toEqual(expect.arrayContaining(["认证体系升级", "修复登录超时"]));
    const midSubtasks = root.find(node => node.props.testID === "detail-subtasks");
    expect(texts(midSubtasks)).toContain("1/2 · 50%");

    // Navigate back up via ancestor breadcrumb.
    await act(async () => {
      breadcrumbs.find(node => is(node, "Pressable") && node.props.testID === `detail-breadcrumb-${rootTaskId}`).props.onPress();
    });
    await advance(0);
    expect(root.findAll(node => node.props.testID === "detail-breadcrumbs")).toHaveLength(0);

    // Clicking 新建子任务 opens the inline quick-create input (<=2 clicks!), while More -> 添加子任务 still opens the full editor.
    await act(async () => {
      root.find(node => is(node, "Pressable") && node.props.testID === "detail-add-subtask-footer").props.onPress();
    });
    await advance(0);
    expect(root.findAll(node => node.props.testID === "subtask-inline-form")).toHaveLength(1);

    await press(root, "更多");
    await advance(0);
    const moreModal = root.findAll(node => is(node, "Modal") && node.props.title === "更多").at(-1)!;
    await press(moreModal, "添加子任务");
    await advance(0);
    const parentBanner = root.find(node => node.props.testID === "editor-parent-banner");
    expect(texts(parentBanner)).toEqual(expect.arrayContaining(["上级任务", "认证体系升级"]));
  });
});

describe("snapshot card & launch ui refinements", () => {
  it("cleans internal prefixes, renders AI summary stream with expand/history toggles, and hides pure L3-only snapshots", async () => {
    expect(cleanSummaryDisplay("  已定稿 dsn-dcac466a/can-word-admin-design  ")).toBe("已定稿 can-word-admin-design");
    expect(parseAuthorityRefRow("spec/ir/apis/openapi.yaml", undefined, "设计")).toMatchObject({
      icon: "FileCode2", title: "openapi.yaml", subtitle: "spec/ir/apis/", local: true,
    });
    expect(parseAuthorityRefRow("can-word-admin/00-总览.md", undefined, "设计")).toMatchObject({
      icon: "FileText", title: "00-总览.md", subtitle: "can-word-admin/", local: true,
    });
    expect(parseAuthorityRefRow("https://example.com/docs/arch.html", undefined, "设计")).toMatchObject({
      icon: "ExternalLink", title: "arch.html", subtitle: "example.com/docs", local: false,
    });

    // Pure L3-only snapshot (completed + verified without summary or code pointer) renders nothing.
    await act(async () => {
      renderer = create(createElement(TaskSnapshotCard, {
        theme,
        snapshot: { completed: ["短记录 1"], verified: "测试通过", updatedAt: now },
      }));
    });
    expect(renderer.toJSON()).toBeNull();
    await act(async () => renderer.unmount());

    // Multi-entry AI summary stream: shows latest 2 by default, supports long-text expand & history toggle.
    const longSummary = "第一行详细进展说明\n第二行关键决策与改造范围\n第三行联调验证记录\n第四行完整回归结论与后续观测点";
    await act(async () => {
      renderer = create(createElement(TaskSnapshotCard, {
        theme,
        summaries: [
          { id: "s1", taskId, summary: "最早会话摘要", source: "agent", createdAt: "2026-10-15T06:00:00.000Z" },
          { id: "s2", taskId, summary: "中间会话摘要", source: "agent", createdAt: "2026-10-15T07:00:00.000Z" },
          { id: "s3", taskId, summary: longSummary, source: "agent", createdAt: "2026-10-15T08:00:00.000Z" },
        ],
        snapshot: { branch: "feat/summary-stream", headCommit: "1234567890", updatedAt: now },
      }));
    });
    expect(renderer.root.findAll(node => node.props.testID === "ai-summary-item")).toHaveLength(2);
    expect(renderer.root.findAll(node => node.props.testID === "ai-summary-badge")).toHaveLength(2);
    expect(texts(renderer.root)).toContain("展开全文");
    expect(texts(renderer.root)).toContain("展开其余 1 条历史摘要");
    expect(texts(renderer.root)).toContain("feat/summary-stream @ 1234567");

    await act(async () => {
      renderer.root.find(node => node.props.testID === "ai-summary-expand-toggle").props.onPress();
    });
    expect(texts(renderer.root)).toContain("收起");

    await act(async () => {
      renderer.root.find(node => node.props.testID === "ai-summary-more-toggle").props.onPress();
    });
    expect(renderer.root.findAll(node => node.props.testID === "ai-summary-item")).toHaveLength(3);
    expect(texts(renderer.root)).toContain("最早会话摘要");
    expect(texts(renderer.root)).toContain("收起历史摘要");
  });

  it("suppresses ended LaunchChip on completed or design-bearing cards and caps LaunchHistory header to 2 actions", async () => {
    const endedLinks = {
      directory: fakeDirectory([]),
      records: () => [{ launchId: "launch-ended", itemId: taskId, stage: "started" as const, workspaceId: "ws-1", agentId: "agent-gone", error: null, at: now }],
      open: vi.fn(),
    };
    await act(async () => {
      renderer = create(createElement(LaunchChip, { theme, links: endedLinks, itemId: taskId, itemStatus: "done", hasDesign: false }));
    });
    expect(renderer.toJSON()).toBeNull();
    await act(async () => renderer.unmount());

    await act(async () => {
      renderer = create(createElement(LaunchChip, { theme, links: endedLinks, itemId: taskId, itemStatus: "doing", hasDesign: true }));
    });
    expect(renderer.toJSON()).toBeNull();
    await act(async () => renderer.unmount());

    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(LaunchHistory, {
          theme, links: endedLinks, itemId: taskId, hostId: "srv-1", sourceProjectId: "prj_git", compact: true,
          onOpenSpace: vi.fn(), onBind: vi.fn(), onNewSession: vi.fn(),
        })));
    });
    await advance(0);
    const header = renderer.root.find(node => node.props.testID === "launch-history-header");
    const headerButtons = header.findAll(node => is(node, "Pressable"));
    expect(headerButtons.length).toBeLessThanOrEqual(2);
    expect(headerButtons.map(btn => btn.props.accessibilityLabel)).toEqual(["进入会话", "新建会话"]);
    expect(texts(header)).toContain("关联会话 · 1");
    // Secondary bind action remains reachable without crowding the header row.
    expect(labels(renderer.root)).toContain("绑定会话");
  });

  it("omits empty meta-badge container on NoteCard when all badge slots are empty", async () => {
    host.handlers.set("project-notes.launches", async () => ({ revision: "r-empty", records: [] }));
    const root = await mount({ services: { directory: fakeDirectory([]), quick: fakeQuick([]) } });
    expect(root.findAll(node => node.props.testID === `note-meta-badges-${taskId}`)).toHaveLength(0);
  });
});
