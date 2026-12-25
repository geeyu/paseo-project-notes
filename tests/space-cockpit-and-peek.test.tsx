import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract, PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import type { BoardItem } from "../shared/board";
import {
  PROJECT_ACTION_TIMELINE_KIND,
  type ProjectActionTimelineData,
  type SpaceInboxEntry,
  type SpaceInboxSnapshot,
  type SpaceInboxTask,
} from "../shared/space-checklist";

const harness = vi.hoisted(() => {
  const rpcCalls: Array<{ name: string; input: unknown }> = [];
  const toastShow = vi.fn();
  const toastError = vi.fn();
  const wsLayoutOpen = vi.fn();
  const wsLayoutClose = vi.fn();
  return {
    rpcHandler: null as null | ((contract: PluginRpcContract, input: unknown) => Promise<unknown>),
    rpcCalls,
    rpcCache: new Map<string, (input: unknown) => Promise<unknown>>(),
    toastShow,
    toastError,
    stableToast: {
      show: (...args: unknown[]) => toastShow(...args),
      error: (...args: unknown[]) => toastError(...args),
    },
    copyText: vi.fn(async (_value: string) => undefined),
    openExternalUrl: vi.fn(async (_url: string) => undefined),
    wsLayoutOpen,
    wsLayoutClose,
    stableWsLayout: {
      open: (...args: unknown[]) => wsLayoutOpen(...args),
      close: (...args: unknown[]) => wsLayoutClose(...args),
      get: () => ({ tabs: [] }),
    },
    workspaceMeta: {} as Record<string, Record<string, unknown>>,
    subscriptionCallbacks: [] as Array<() => void>,
    agentChatMounts: [] as Array<{ agentId: string; hostId?: string }>,
  };
});

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  Image: "Image",
  ActivityIndicator: "ActivityIndicator",
  ScrollView: "ScrollView",
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { OS: "web" },
  Dimensions: { get: () => ({ width: 1280, height: 800 }), addEventListener: () => ({ remove: () => undefined }) },
  useWindowDimensions: () => ({ width: 1280, height: 800 }),
  StyleSheet: { hairlineWidth: 1, create: <T,>(styles: T) => styles },
  Easing: {
    linear: (x: number) => x,
    quad: (x: number) => x * x,
    sin: (x: number) => x,
    out: (fn: (x: number) => number) => fn,
    inOut: (fn: (x: number) => number) => fn,
  },
  Animated: {
    View: "AnimatedView",
    Value: class {
      value: number;
      constructor(v: number) { this.value = v; }
      setValue(v: number) { this.value = v; }
      interpolate() { return 0; }
    },
    timing: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    spring: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    sequence: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    parallel: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    loop: () => ({ start: () => undefined, stop: () => undefined }),
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(
    ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
      open ? createElement("Modal", { title }, children) : null,
    { Content: ({ children }: { children: ReactNode }) => createElement("ModalContent", null, children) },
  );
  const AgentChat = (props: { agentId: string; hostId?: string }) => {
    harness.agentChatMounts.push(props);
    return createElement("AgentChat", { testID: `embedded-agent-chat-${props.agentId}`, agentId: props.agentId, hostId: props.hostId });
  };
  const Markdown = ({ children }: { children?: ReactNode }) => createElement("Markdown", null, children);
  return {
    Icon: "Icon",
    Modal,
    ScrollView: "ScrollView",
    TextInput: "TextInput",
    AgentChat,
    Markdown,
    copyText: (value: string) => harness.copyText(value),
    useToast: () => harness.stableToast,
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract) => {
    let fn = harness.rpcCache.get(contract.name);
    if (!fn) {
      fn = async (input: unknown) => {
        harness.rpcCalls.push({ name: contract.name, input });
        if (!harness.rpcHandler) throw new Error(`Missing rpcHandler for ${contract.name}`);
        return harness.rpcHandler(contract, input);
      };
      harness.rpcCache.set(contract.name, fn);
    }
    return fn;
  },
  useSubscription: (_contract: unknown, _input: unknown, cb: () => void) => {
    harness.subscriptionCallbacks.push(cb);
  },
  useWorkspace: (workspaceId: string, selector: (w: { metadata?: Record<string, unknown> }) => unknown) =>
    selector({ metadata: harness.workspaceMeta[workspaceId] ?? {} }),
  useWorkspaceLayout: () => harness.stableWsLayout,
  openExternalUrl: (url: string) => harness.openExternalUrl(url),
}));

const { SpaceCockpitPanel } = await import("../client/space-cockpit");
const { PagePeekPanel } = await import("../client/page-peek");
const { contributeNativeHooks } = await import("../client/paseo-native-hooks");

const theme: PluginTheme = {
  colors: {
    surface0: "#0d1117",
    surface1: "#161b22",
    surface2: "#21262d",
    border: "#30363d",
    foreground: "#f0f6fc",
    foregroundMuted: "#8b949e",
    accent: "#2f81f7",
    accentForeground: "#ffffff",
    statusSuccess: "#3fb950",
    statusWarning: "#d29922",
    statusDanger: "#f85149",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as unknown as PluginTheme;

const ID_ROOT = "00000000-0000-4000-8000-000000000001";
const ID_CHILD = "00000000-0000-4000-8000-000000000002";
const ID_GRANDCHILD = "00000000-0000-4000-8000-000000000003";
const ID_DEEP = "00000000-0000-4000-8000-000000000004";
const ID_SIBLING = "00000000-0000-4000-8000-000000000005";
const ID_OTHER_TASK = "00000000-0000-4000-8000-000000000006";

const POOLS = [
  { id: "pool-core", name: "核心平台", color: "blue" as const, repoIds: ["repo-1"], createdAt: "2026-12-01T00:00:00.000Z" },
  { id: "pool-growth", name: "增长中台", color: "green" as const, repoIds: [], createdAt: "2026-12-02T00:00:00.000Z" },
];

function makeSampleTasks(): SpaceInboxTask[] {
  return [
    {
      projectId: "__inbox__",
      itemId: ID_ROOT,
      parentId: null,
      title: "顶层需求：重构工作区闭环",
      body: "需要完成树形任务、侧栏预览与时间线确认卡。",
      status: "doing",
      workType: "requirement",
      priority: "high",
      pinned: true,
      poolId: "pool-core",
      repoId: "repo-1",
      revision: 3,
      autoSummary: "已完成核心树形模型与设计稿双向关联，正在补齐侧栏与单测",
      snapshot: {
        goal: "打通 Space Cockpit 与 Page Peek 端到端闭环",
        branch: "feat/cockpit-v2",
        headCommit: "abc1234567890",
        completed: ["完成 buildWorkTree 与 Rollup 统计", "接入 designRefs 双向映射"],
        verified: "核心树结构单测全部通过",
        nextSteps: ["补齐 PagePeek 遥测卡单测", "验证时间线卡片交互"],
        pitfalls: ["禁止启动期多发 prompts.read"],
        authorityRefs: ["client/space-cockpit.tsx", "https://example.com/spec"],
        source: "reconciler",
        updatedAt: "2026-12-25T10:00:00.000Z",
      },
      lastActor: "reconciler",
      hasUndo: true,
      designRefs: [`note-${ID_ROOT}/arch-v1`],
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-25T10:00:00.000Z",
    },
    {
      projectId: "__inbox__",
      itemId: ID_CHILD,
      parentId: ID_ROOT,
      title: "子任务：重构底栏胶囊",
      body: "修复多 Agent 锚定与状态即时刷新。",
      status: "doing",
      workType: "bug",
      priority: "normal",
      pinned: false,
      poolId: "pool-core",
      repoId: "repo-1",
      revision: 2,
      autoSummary: "已拆离 designRefreshTick，准备验证前景恢复",
      snapshot: null,
      lastActor: "user",
      hasUndo: false,
      designRefs: [],
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-25T09:00:00.000Z",
    },
    {
      projectId: "__inbox__",
      itemId: ID_GRANDCHILD,
      parentId: ID_CHILD,
      title: "孙任务：消除启动冗余 RPC",
      body: "移除 quick-store 启动期 prompts.read。",
      status: "done",
      workType: "chore",
      priority: "normal",
      pinned: false,
      poolId: "pool-core",
      repoId: "repo-1",
      revision: 4,
      autoSummary: "quick-store 已改为按需拉取",
      snapshot: null,
      lastActor: "reconciler",
      hasUndo: false,
      designRefs: [],
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-25T08:00:00.000Z",
    },
    {
      projectId: "__inbox__",
      itemId: ID_DEEP,
      parentId: ID_GRANDCHILD,
      title: "四级任务：补充零冗余回归门禁",
      body: "覆盖 quick-pills 与 composer-registration。",
      status: "todo",
      workType: "chore",
      priority: "normal",
      pinned: false,
      poolId: "pool-core",
      repoId: "repo-1",
      revision: 1,
      snapshot: null,
      lastActor: "user",
      hasUndo: false,
      designRefs: [],
      createdAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-25T07:00:00.000Z",
    },
    {
      projectId: "__inbox__",
      itemId: ID_SIBLING,
      parentId: null,
      title: "同级任务：补齐全局收件箱",
      body: "支持按项目筛选与下钻窗口。",
      status: "todo",
      workType: "requirement",
      priority: "normal",
      pinned: false,
      poolId: "pool-core",
      repoId: "repo-1",
      revision: 5,
      snapshot: null,
      lastActor: "user",
      hasUndo: false,
      designRefs: [],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-25T06:00:00.000Z",
    },
  ];
}

function makeSampleInbox(tasks = makeSampleTasks()): SpaceInboxSnapshot {
  const currentSpace: SpaceInboxEntry = {
    workspaceId: "ws-current",
    title: "当前工作窗口",
    projectId: "__inbox__",
    poolId: "pool-core",
    poolName: "核心平台",
    agentId: "agent-current",
    agentStatus: "idle",
    attention: null,
    archived: false,
    checklistOpen: 0,
    checklistDone: 0,
    checklistSuggested: 0,
    summaryDigest: { text: "已完成树形模型与设计稿映射", at: "2026-12-25T10:00:00.000Z" },
    items: [],
    linkedTasks: tasks,
    linkedDesigns: [
      {
        key: `note-${ID_ROOT}`,
        slug: "arch-v1",
        title: "系统架构图",
        lifecycleState: "in_review",
        openDecisions: 1,
        needsDevSync: false,
        activeBaseline: null,
        workingVersion: "v1.0",
        taskIds: [ID_ROOT],
      },
    ],
    updatedAt: "2026-12-25T10:00:00.000Z",
  };
  const otherSpace: SpaceInboxEntry = {
    workspaceId: "ws-other",
    title: "增长实验窗口",
    projectId: "__inbox__",
    poolId: "pool-growth",
    poolName: "增长中台",
    agentId: "agent-other",
    agentStatus: "running",
    attention: null,
    archived: false,
    checklistOpen: 0,
    checklistDone: 0,
    checklistSuggested: 0,
    summaryDigest: { text: "实验分流已上线灰度", at: "2026-12-25T09:30:00.000Z" },
    items: [],
    linkedTasks: [
      {
        projectId: "__inbox__",
        itemId: ID_OTHER_TASK,
        parentId: null,
        title: "增长实验：AB 漏斗埋点",
        body: "补充漏斗关键节点上报。",
        status: "doing",
        workType: "requirement",
        priority: "normal",
        pinned: false,
        poolId: "pool-growth",
        repoId: null,
        revision: 1,
        autoSummary: "已完成曝光与点击埋点对齐",
        snapshot: null,
        lastActor: "reconciler",
        hasUndo: false,
        designRefs: [],
        createdAt: "2026-12-24T00:00:00.000Z",
        updatedAt: "2026-12-25T09:30:00.000Z",
      },
    ],
    linkedDesigns: [],
    updatedAt: "2026-12-25T09:30:00.000Z",
  };
  return {
    generatedAt: "2026-12-25T10:05:00.000Z",
    needsYou: [
      {
        id: "ny-design-1",
        kind: "decision",
        title: "系统架构图 · 待拍板",
        subtitle: "1 项架构方案待确认",
        workspaceId: "ws-current",
        agentId: "agent-current",
        designKey: `note-${ID_ROOT}`,
        designSlug: "arch-v1",
        itemId: ID_ROOT,
        poolId: "pool-core",
        count: 1,
        at: "2026-12-25T10:00:00.000Z",
      },
    ],
    spaces: [currentSpace, otherSpace],
    totals: {
      needsYouCount: 1,
      activeSpaces: 2,
      activeTasks: 5,
      activeSpacesWithChecklist: 0,
      openChecklistItems: 0,
      inboxTasks: 0,
      todoTasks: 2,
      doingTasks: 3,
      doneTasks: 1,
    },
  };
}

function toBoardItems(tasks: readonly SpaceInboxTask[]): BoardItem[] {
  return tasks.map(task => ({
    id: task.itemId,
    projectId: task.projectId,
    kind: "task",
    title: task.title,
    body: task.body,
    status: task.status,
    priority: task.priority,
    pinned: task.pinned,
    tags: [],
    due: null,
    source: null,
    parentId: task.parentId ?? null,
    poolId: task.poolId ?? null,
    repoId: task.repoId ?? null,
    workType: task.workType,
    autoSummary: task.autoSummary,
    snapshot: task.snapshot ?? undefined,
    lastActor: task.lastActor,
    completedAt: task.status === "done" ? "2026-12-25T08:00:00.000Z" : null,
    revision: task.revision,
    createdAt: task.createdAt || "2026-12-20T00:00:00.000Z",
    updatedAt: task.updatedAt || "2026-12-25T10:00:00.000Z",
    deletedAt: null,
  }));
}

function collectText(root: ReactTestInstance): string {
  return root
    .findAllByType("Text" as never)
    .map(node => {
      const children = node.props.children;
      return Array.isArray(children) ? children.join("") : String(children ?? "");
    })
    .join("|");
}

async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function pressByLabel(root: ReactTestInstance, label: string, index = -1): Promise<void> {
  const matches = root.findAll(node => node.props.accessibilityLabel === label && typeof node.props.onPress === "function");
  if (!matches.length) throw new Error(`No pressable with accessibilityLabel="${label}"`);
  const target = index < 0 ? matches.at(index)! : matches[index]!;
  await act(async () => {
    await target.props.onPress();
  });
}

async function pressByTestId(root: ReactTestInstance, testID: string): Promise<void> {
  const target = root.findAll(node => node.props.testID === testID && typeof node.props.onPress === "function").at(-1);
  if (!target) throw new Error(`No pressable with testID="${testID}"`);
  await act(async () => {
    await target.props.onPress();
  });
}

function mountWithQuery(element: ReactNode): ReactTestRenderer {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(createElement(QueryClientProvider, { client: queryClient }, element));
  });
  return renderer;
}

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

const mounted: ReactTestRenderer[] = [];
function track(renderer: ReactTestRenderer): ReactTestRenderer {
  mounted.push(renderer);
  return renderer;
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
  harness.rpcCalls.length = 0;
  harness.rpcHandler = null;
  harness.toastShow.mockReset();
  harness.toastError.mockReset();
  harness.copyText.mockClear();
  harness.openExternalUrl.mockClear();
  harness.wsLayoutOpen.mockReset();
  harness.wsLayoutClose.mockReset();
  harness.workspaceMeta = {};
  harness.subscriptionCallbacks.length = 0;
  harness.agentChatMounts.length = 0;
});

afterEach(async () => {
  while (mounted.length) {
    const renderer = mounted.pop()!;
    await act(async () => {
      renderer.unmount();
    });
  }
});

describe("SpaceCockpitPanel (isomorphic 2-tab cockpit)", () => {
  function setupCockpitRpc(overrides?: {
    inbox?: SpaceInboxSnapshot;
    reconcileResult?: Record<string, unknown>;
  }) {
    const inbox = overrides?.inbox ?? makeSampleInbox();
    harness.rpcHandler = async (contract, input) => {
      if (contract.name === "project-notes.space.inbox") return inbox;
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.projects") {
        return { projects: [{ id: "repo-1", name: "paseo-project-notes", path: "/repo", retired: false }] };
      }
      if (contract.name === "project-notes.design-library.list") return { designs: [] };
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string; operation: { id?: string } };
        return { board: { projectId: req.projectId, revision: 10, items: [] }, itemId: req.operation.id ?? ID_ROOT, replayed: false };
      }
      if (contract.name === "project-notes.space.dismiss-needs-you") {
        const refs = (input as { designRefs: string[] }).designRefs;
        return { ok: true, dismissedCount: refs.length };
      }
      if (contract.name === "project-notes.reconcile-now") {
        return overrides?.reconcileResult ?? {
          scope: "workspace",
          dryRun: false,
          checkedTasks: 5,
          checkedDesigns: 1,
          changedCount: 0,
          aiStatus: "applied",
          actions: [],
          ranAt: "2026-12-25T10:10:00.000Z",
        };
      }
      if (contract.name === "project-notes.launch-options") {
        return { workflows: [], profiles: [] };
      }
      throw new Error(`unexpected RPC in cockpit test: ${contract.name}`);
    };
    return inbox;
  }

  function renderCockpit(extra?: { openDesignDialog?: ReturnType<typeof vi.fn>; openLatestDesignDialog?: ReturnType<typeof vi.fn>; openPagePeek?: ReturnType<typeof vi.fn> }) {
    const openScreen = vi.fn();
    const setTitle = vi.fn();
    const openAgent = vi.fn();
    const openWorkspace = vi.fn();
    const services = {
      directory: { ready: () => true, get: () => undefined, list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined },
      openDesignDialog: extra?.openDesignDialog ?? vi.fn(() => true),
      openLatestDesignDialog: extra?.openLatestDesignDialog ?? vi.fn(() => true),
      openPagePeek: extra?.openPagePeek ?? vi.fn(() => true),
    };
    const tree = track(mountWithQuery(createElement(SpaceCockpitPanel, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-current",
      tab: { setTitle },
      navigation: { openAgent, openWorkspace },
      openScreen,
      services,
    } as never)));
    return { tree, openScreen, setTitle, openAgent, openWorkspace, services };
  }

  it("renders infinite-depth task tree with parent/child indentation, collapse/expand, Rollup pill, highlighted autoSummary, and bidirectional design pills", async () => {
    setupCockpitRpc();
    const openLatestDesignDialog = vi.fn(() => true);
    const { tree } = renderCockpit({ openLatestDesignDialog });
    await flush();

    // Parent/child indentation (0px -> 14px -> 28px -> 42px) and L4 badge for depth >= 3.
    expect(tree.root.findByProps({ testID: `cockpit-task-node-${ID_ROOT}` }).props.style.paddingLeft).toBe(0);
    expect(tree.root.findByProps({ testID: `cockpit-task-node-${ID_CHILD}` }).props.style.paddingLeft).toBe(14);
    expect(tree.root.findByProps({ testID: `cockpit-task-node-${ID_GRANDCHILD}` }).props.style.paddingLeft).toBe(28);
    expect(tree.root.findByProps({ testID: `cockpit-task-node-${ID_DEEP}` }).props.style.paddingLeft).toBe(42);

    const shown = collectText(tree.root);
    // Depth badge L4, Rollup progress pill (ID_ROOT has 3 descendants: 1 done -> 1/3 · 33%; ID_CHILD has 2 descendants: 1 done -> 1/2 · 50%).
    expect(shown).toContain("L4");
    expect(shown).toContain("1/3 · 33%");
    expect(shown).toContain("1/2 · 50%");
    // Highlighted autoSummary on task nodes.
    expect(shown).toContain("已完成核心树形模型与设计稿双向关联，正在补齐侧栏与单测");
    expect(shown).toContain("已拆离 designRefreshTick，准备验证前景恢复");
    // Bidirectional design pills: Space design section ("系统架构图" + linked task pill) and task row design micro-pill.
    expect(shown).toContain("本窗设计稿");
    expect(shown).toContain("系统架构图");
    expect(shown).toContain("1 待拍板");

    // Clicking the design micro-pill on the task opens the interactive design dialog.
    await pressByLabel(tree.root, "系统架构图");
    expect(openLatestDesignDialog).toHaveBeenCalledWith("ws-current", "agent-current", ID_ROOT);

    // Collapse the root node -> hides child, grandchild, and deep nodes; expand again -> restores them.
    const rootButtons = tree.root.findAll(
      node => node.props.accessibilityLabel === "顶层需求：重构工作区闭环" && node.props.accessibilityState && "expanded" in node.props.accessibilityState,
    );
    // First button with accessibilityState.expanded is the chevron collapse toggle.
    await act(async () => {
      rootButtons[0]!.props.onPress();
    });
    expect(tree.root.findAll(node => node.props.testID === `cockpit-task-node-${ID_CHILD}`)).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.testID === `cockpit-task-node-${ID_GRANDCHILD}`)).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.testID === `cockpit-task-node-${ID_DEEP}`)).toHaveLength(0);

    // Expand back.
    const collapsedToggle = tree.root.findAll(
      node => node.props.accessibilityLabel === "顶层需求：重构工作区闭环" && node.props.accessibilityState?.expanded === false,
    )[0]!;
    await act(async () => {
      collapsedToggle.props.onPress();
    });
    expect(tree.root.findAll(node => node.props.testID === `cockpit-task-node-${ID_CHILD}`)).toHaveLength(1);
    expect(tree.root.findAll(node => node.props.testID === `cockpit-task-node-${ID_DEEP}`)).toHaveLength(1);
  });

  it("calls writeBoardRpc with updated parentId when promoting and demoting tasks", async () => {
    setupCockpitRpc();
    const { tree } = renderCockpit();
    await flush();

    // Expand ID_CHILD (whose parentId is ID_ROOT) and click "升级" -> parentId becomes null.
    const childRowBtn = tree.root.findAll(
      node => node.props.accessibilityLabel === "子任务：重构底栏胶囊" && typeof node.props.onPress === "function",
    ).at(-1)!;
    await act(async () => {
      childRowBtn.props.onPress();
    });
    await pressByLabel(tree.root, "升级");
    await flush();

    const promoteCall = harness.rpcCalls.find(
      call => call.name === "project-notes.write" && (call.input as { operation: { id: string } }).operation.id === ID_CHILD,
    );
    expect(promoteCall?.input).toMatchObject({
      projectId: "__inbox__",
      operation: {
        type: "update",
        id: ID_CHILD,
        expectedRevision: 2,
        fields: { parentId: null },
      },
    });

    // Expand ID_SIBLING (second root task after ID_ROOT) and click "降级" -> parentId becomes ID_ROOT.
    const siblingRowBtn = tree.root.findAll(
      node => node.props.accessibilityLabel === "同级任务：补齐全局收件箱" && typeof node.props.onPress === "function",
    ).at(-1)!;
    await act(async () => {
      siblingRowBtn.props.onPress();
    });
    await pressByLabel(tree.root, "降级");
    await flush();

    const demoteCall = harness.rpcCalls.find(
      call => call.name === "project-notes.write" && (call.input as { operation: { id: string } }).operation.id === ID_SIBLING,
    );
    expect(demoteCall?.input).toMatchObject({
      projectId: "__inbox__",
      operation: {
        type: "update",
        id: ID_SIBLING,
        expectedRevision: 5,
        fields: { parentId: ID_ROOT },
      },
    });
  });

  it("opens TaskCreateSheet pre-filled with AI summary, handover snapshot, body, and linked design refs on spinoff", async () => {
    setupCockpitRpc();
    const { tree } = renderCockpit();
    await flush();

    // Expand root task (which has autoSummary, full snapshot, body, and designRefs).
    const rootRowBtn = tree.root.findAll(
      node => node.props.accessibilityLabel === "顶层需求：重构工作区闭环" && typeof node.props.onPress === "function",
    ).at(-1)!;
    await act(async () => {
      rootRowBtn.props.onPress();
    });

    await pressByLabel(tree.root, "摘出到新窗口");
    await flush();

    const modal = tree.root.findByType("Modal" as never);
    expect(modal.props.title).toBe("摘出独立任务");
    const modalText = collectText(modal);
    expect(modalText).toContain("已预填原任务 AI 摘要、交接快照、正文与关联设计稿上下文，默认不硬绑旧窗口。");
    expect(modalText).toContain("arch-v1");

    const inputs = modal.findAllByType("TextInput" as never);
    const titleInput = inputs.find(node => node.props.defaultValue === "顶层需求：重构工作区闭环");
    expect(titleInput).toBeDefined();
    const bodyInput = inputs.find(node => typeof node.props.defaultValue === "string" && node.props.defaultValue.includes("打通 Space Cockpit 与 Page Peek 端到端闭环"));
    expect(bodyInput).toBeDefined();
    const bodyText = String(bodyInput!.props.defaultValue);
    expect(bodyText).toContain("已完成核心树形模型与设计稿双向关联，正在补齐侧栏与单测");
    expect(bodyText).toContain("feat/cockpit-v2@abc1234");
    expect(bodyText).toContain("核心树结构单测全部通过");
    expect(bodyText).toContain("补齐 PagePeek 遥测卡单测");
    expect(bodyText).toContain(`note-${ID_ROOT}/arch-v1`);
    expect(bodyText).toContain("需要完成树形任务、侧栏预览与时间线确认卡。");
  });

  it("switches to Global tab with dismissible NeedsYouStrip, drills into any Space with 100% isomorphic detail, and toggles embedded AgentChat", async () => {
    setupCockpitRpc();
    const { tree } = renderCockpit();
    await flush();

    await pressByTestId(tree.root, "cockpit-tab-global");
    await flush();

    // NeedsYouStrip renders and dismissing calls spaceDismissNeedsYouRpc.
    expect(tree.root.findAll(node => node.props.testID === "needs-you-strip")).toHaveLength(1);
    expect(collectText(tree.root)).toContain("系统架构图 · 待拍板");
    expect(collectText(tree.root)).toContain("当前工作窗口");
    expect(collectText(tree.root)).toContain("增长实验窗口");

    await pressByTestId(tree.root, "needs-you-dismiss-ny-design-1");
    await flush();
    expect(harness.rpcCalls.some(
      call => call.name === "project-notes.space.dismiss-needs-you"
        && JSON.stringify(call.input).includes(`note-${ID_ROOT}/arch-v1`),
    )).toBe(true);

    // Drill into ws-other -> renders 100% isomorphic SpaceDetailView (project picker, task tree, AI organize) + Back header + AgentChat toggle.
    await pressByTestId(tree.root, "cockpit-global-space-ws-other");
    await flush();

    const detailText = collectText(tree.root);
    expect(detailText).toContain("返回全局");
    expect(detailText).toContain("增长实验窗口");
    expect(detailText).toContain("增长中台");
    expect(detailText).toContain("增长实验：AB 漏斗埋点");
    expect(detailText).toContain("已完成曝光与点击埋点对齐");
    expect(tree.root.findAll(node => (node.type as unknown) === "Pressable" && node.props.testID === "cockpit-ai-organize")).toHaveLength(1);
    expect(tree.root.findAll(node => node.props.testID === "embedded-agent-chat-agent-other")).toHaveLength(0);

    // Expand embedded live <AgentChat />.
    await pressByLabel(tree.root, "展开实时对话");
    const chatNode = tree.root.findByProps({ testID: "embedded-agent-chat-agent-other" });
    expect(chatNode.props.agentId).toBe("agent-other");
    expect(chatNode.props.hostId).toBe("host-1");

    // Collapse <AgentChat />.
    await pressByLabel(tree.root, "收起对话");
    expect(tree.root.findAll(node => node.props.testID === "embedded-agent-chat-agent-other")).toHaveLength(0);
  });

  it("shows an honest warning instead of faking success when AI Organize returns aiStatus: unavailable", async () => {
    setupCockpitRpc({
      reconcileResult: {
        scope: "workspace",
        dryRun: false,
        checkedTasks: 5,
        checkedDesigns: 1,
        changedCount: 0,
        aiStatus: "unavailable",
        error: "当前未配置可用推理模型",
        actions: [],
        ranAt: "2026-12-25T10:12:00.000Z",
      },
    });
    const { tree } = renderCockpit();
    await flush();

    await pressByTestId(tree.root, "cockpit-ai-organize");
    await flush();

    const reconcileCall = harness.rpcCalls.find(call => call.name === "project-notes.reconcile-now");
    expect(reconcileCall?.input).toMatchObject({
      scope: "workspace",
      workspaceId: "ws-current",
      dryRun: false,
    });
    expect(harness.toastShow).toHaveBeenCalledWith("AI 整理不可用：当前未配置可用推理模型", { variant: "warning" });
    expect(harness.toastShow).not.toHaveBeenCalledWith("已完成本窗口状态归纳", expect.anything());
  });

  it("filters __inbox__, retired, and pathless entries out of TaskCreateSheet repos and avoids syncDesigns override on bind", async () => {
    const inbox = makeSampleInbox();
    const createdId = "00000000-0000-4000-8000-000000000099";
    harness.rpcHandler = async (contract, input) => {
      if (contract.name === "project-notes.space.inbox") return inbox;
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.projects") {
        return {
          projects: [
            { id: "__inbox__", name: "收集箱", path: "", retired: false },
            { id: "repo-retired", name: "已归档仓库", path: "/retired", retired: true },
            { id: "repo-empty", name: "无路径项目", path: "   ", retired: false },
            { id: "repo-1", name: "paseo-project-notes", path: "/repo", retired: false },
          ],
        };
      }
      if (contract.name === "project-notes.design-library.list") return { designs: [] };
      if (contract.name === "project-notes.launch-options") return { projects: [], project: null, providers: [], agents: [] };
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string };
        return { board: { projectId: req.projectId, revision: 12, items: [] }, itemId: createdId, replayed: false };
      }
      if (contract.name === "project-notes.bind-workspace") {
        return { launchId: "launch-001", itemId: createdId, stage: "started", workspaceId: "ws-current", agentId: null, error: null, at: "2026-12-25T10:20:00.000Z" };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    };

    const { tree } = renderCockpit();
    await flush();

    await pressByTestId(tree.root, "cockpit-new-task");
    await flush();

    const modal = tree.root.findByType("Modal" as never);
    // Open the repository selector inside EditorForm.
    await pressByLabel(modal, "选择代码仓库");
    const modalText = collectText(modal);
    expect(modalText).toContain("paseo-project-notes");
    expect(modalText).not.toContain("收集箱");
    expect(modalText).not.toContain("已归档仓库");
    expect(modalText).not.toContain("无路径项目");

    // Fill title and create task -> verify repoId is not __inbox__ and bindWorkspace omits syncDesigns.
    const titleInput = modal.findAllByType("TextInput" as never)[0]!;
    await act(async () => {
      titleInput.props.onChangeText("新窗口任务");
    });
    await pressByLabel(modal, "创建");
    await flush();

    const writeCall = harness.rpcCalls.find(call => call.name === "project-notes.write");
    expect(writeCall?.input).toMatchObject({
      projectId: "__inbox__",
      operation: {
        type: "create",
        fields: { title: "新窗口任务", repoId: "repo-1" },
      },
    });
    const bindCall = harness.rpcCalls.find(call => call.name === "project-notes.bind-workspace");
    expect(bindCall?.input).toEqual({
      itemId: createdId,
      sourceProjectId: "__inbox__",
      workspaceId: "ws-current",
    });
    expect("syncDesigns" in ((bindCall?.input ?? {}) as Record<string, unknown>)).toBe(false);
  });

  it("opens exact design via openScreen when a Space has multiple linked designs instead of jumping to latest", async () => {
    const inbox = makeSampleInbox();
    inbox.spaces[0]!.linkedDesigns = [
      {
        key: "dsn-11111111",
        slug: "latest-v2",
        title: "最新交互稿",
        lifecycleState: "in_review",
        openDecisions: 0,
        needsDevSync: false,
        activeBaseline: null,
        workingVersion: "v2.0",
        taskIds: [ID_ROOT],
      },
      {
        key: "dsn-11111111",
        slug: "legacy-v1",
        title: "旧版架构图",
        lifecycleState: "delivered",
        openDecisions: 0,
        needsDevSync: false,
        activeBaseline: "v1.0",
        workingVersion: "v1.0",
        taskIds: [ID_ROOT],
      },
    ];
    setupCockpitRpc({ inbox });
    const openDesignDialog = vi.fn(() => true);
    const openLatestDesignDialog = vi.fn(() => true);
    const { tree, openScreen } = renderCockpit({ openDesignDialog, openLatestDesignDialog });
    await flush();

    // There are two "打开画布" buttons (index 0 = latest-v2, index 1 = legacy-v1). Click index 1 (non-latest).
    await pressByLabel(tree.root, "打开画布", 1);

    expect(openScreen).toHaveBeenCalledWith({
      screenId: "notes",
      params: {
        view: "design",
        design: "dsn-11111111/legacy-v1",
        slug: "legacy-v1",
        itemId: ID_ROOT,
      },
    });
    expect(openLatestDesignDialog).not.toHaveBeenCalled();
    expect(openDesignDialog).not.toHaveBeenCalled();
  });

  it("reflows drill-down header cleanly and keeps >=44px touch targets in compact (390px) mode", async () => {
    setupCockpitRpc();
    const tree = track(mountWithQuery(createElement(SpaceCockpitPanel, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: true, platform: "web" },
      workspaceId: "ws-current",
      tab: { setTitle: vi.fn() },
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      openScreen: vi.fn(),
      services: {
        directory: { ready: () => true, get: () => undefined, list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined },
      },
    } as never)));
    await flush();

    // Status cycler meets >= 44px touch target in compact mode.
    const statusBtn = tree.root.findByProps({ testID: `cockpit-task-status-${ID_ROOT}` });
    expect(statusBtn.props.style.minHeight).toBeGreaterThanOrEqual(44);
    expect(statusBtn.props.style.minWidth).toBeGreaterThanOrEqual(44);

    // Drill into ws-other from Global tab -> header stacks cleanly into 2 rows (flexDirection: "column").
    await pressByTestId(tree.root, "cockpit-tab-global");
    await flush();
    await pressByTestId(tree.root, "cockpit-global-space-ws-other");
    await flush();

    const drillHeader = tree.root.findByProps({ testID: "cockpit-drilldown-header" });
    expect(drillHeader.props.style.flexDirection).toBe("column");
  });
});

describe("PagePeekPanel (single-slot Side Peek)", () => {
  it("renders ancestor breadcrumbs, Pinned Properties, AI Telemetry card, subtask tree with Rollup, and Backlinks", async () => {
    const tasks = makeSampleTasks();
    const boardItems = toBoardItems(tasks);
    const inbox = makeSampleInbox(tasks);
    harness.rpcHandler = async (contract, input) => {
      if (contract.name === "project-notes.dashboard") {
        return {
          unchanged: false,
          projects: [{ id: "repo-1", name: "paseo-project-notes", path: "/repo", retired: false }],
          boards: [{ projectId: "__inbox__", revision: 10, items: boardItems }],
        };
      }
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.space.inbox") return inbox;
      if (contract.name === "project-notes.design-status") {
        return {
          [ID_ROOT]: {
            key: `note-${ID_ROOT}`,
            slug: "arch-v1",
            title: "系统架构图",
            lifecycleState: "in_review",
            openDecisions: 1,
            needsDevSync: false,
            activeBaseline: null,
            workingVersion: "v1.0",
          },
        };
      }
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string; operation: { id: string } };
        return { board: { projectId: req.projectId, revision: 11, items: boardItems }, itemId: req.operation.id, replayed: false };
      }
      throw new Error(`unexpected RPC in PagePeek test: ${contract.name}`);
    };

    const setTitle = vi.fn();
    const openScreen = vi.fn();
    const openAgent = vi.fn();
    const openDesignDialog = vi.fn(() => true);

    // 1. Inspect ID_ROOT: renders AI Telemetry card, Subtasks tree, and Backlinks (Designs + Spaces).
    const rootTree = track(mountWithQuery(createElement(PagePeekPanel, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-current",
      params: { entityType: "task", entityId: ID_ROOT, projectId: "__inbox__" },
      revision: 1,
      tab: { setTitle },
      navigation: { openAgent, openWorkspace: vi.fn() },
      openScreen,
      services: { openDesignDialog },
    } as never)));
    await flush();

    expect(setTitle).toHaveBeenCalledWith("顶层需求：重构工作区闭环");
    const rootText = collectText(rootTree.root);
    // Pinned properties: pool, workType, priority, status pills.
    expect(rootText).toContain("核心平台");
    expect(rootText).toContain("需求");
    expect(rootText).toContain("高优先级");
    expect(rootText).toContain("进行中");
    // AI Telemetry card: autoSummary, snapshot goal, branch, headCommit, completed, verified, nextSteps, pitfalls, authorityRefs.
    expect(rootText).toContain("AI 实时遥测");
    expect(rootText).toContain("已完成核心树形模型与设计稿双向关联，正在补齐侧栏与单测");
    expect(rootText).toContain("打通 Space Cockpit 与 Page Peek 端到端闭环");
    expect(rootText).toContain("feat/cockpit-v2");
    expect(rootText).toContain("abc1234");
    expect(rootText).toContain("完成 buildWorkTree 与 Rollup 统计");
    expect(rootText).toContain("核心树结构单测全部通过");
    expect(rootText).toContain("补齐 PagePeek 遥测卡单测");
    expect(rootText).toContain("禁止启动期多发 prompts.read");
    expect(rootText).toContain("client/space-cockpit.tsx");
    // Subtasks tree & Rollup progress (3 descendants, 1 done -> 1/3 · 33%).
    expect(rootText).toContain("子任务树");
    expect(rootText).toContain("1/3 · 33%");
    expect(rootText).toContain("子任务：重构底栏胶囊");
    expect(rootText).toContain("孙任务：消除启动冗余 RPC");
    // Backlinks: linked designs and linked Spaces.
    expect(rootText).toContain("关联实体");
    expect(rootText).toContain("关联设计稿");
    expect(rootText).toContain("系统架构图");
    expect(rootText).toContain("关联会话窗口");
    expect(rootText).toContain("当前工作窗口");

    // Clicking headCommit opens paseo/commit-diff beside; clicking local file opens paseo/file beside.
    await pressByLabel(rootTree.root, "查看提交 abc1234 变更");
    expect(harness.wsLayoutOpen).toHaveBeenCalledWith(
      { panelId: "paseo/commit-diff", params: { sha: "abc1234567890" } },
      { placement: { type: "beside" } },
    );
    await pressByLabel(rootTree.root, "打开文件 client/space-cockpit.tsx");
    expect(harness.wsLayoutOpen).toHaveBeenCalledWith(
      { panelId: "paseo/file", params: { path: "client/space-cockpit.tsx" } },
      { placement: { type: "beside" } },
    );
    // Clicking linked design opens design dialog.
    await pressByLabel(rootTree.root, "系统架构图");
    expect(openDesignDialog).toHaveBeenCalledWith(ID_ROOT);

    // 2. Inspect ID_GRANDCHILD: renders full ancestor breadcrumb chain (核心平台 / 顶层需求 / 子任务 / 孙任务) and retargets in place on click.
    harness.wsLayoutOpen.mockClear();
    const deepTree = track(mountWithQuery(createElement(PagePeekPanel, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-current",
      params: { entityType: "task", entityId: ID_GRANDCHILD, projectId: "__inbox__" },
      revision: 2,
      tab: { setTitle },
      navigation: { openAgent, openWorkspace: vi.fn() },
      openScreen,
      services: { openDesignDialog },
    } as never)));
    await flush();

    const deepText = collectText(deepTree.root);
    expect(deepText).toContain("核心平台");
    expect(deepText).toContain("顶层需求：重构工作区闭环");
    expect(deepText).toContain("子任务：重构底栏胶囊");
    expect(deepText).toContain("孙任务：消除启动冗余 RPC");

    // Clicking ancestor breadcrumb retargets page-peek in the focused slot.
    await pressByLabel(deepTree.root, "顶层需求：重构工作区闭环", 0);
    expect(harness.wsLayoutOpen).toHaveBeenCalledWith(
      { panelId: "page-peek", params: { entityType: "task", entityId: ID_ROOT, projectId: "__inbox__" } },
      { placement: { type: "focused" }, intent: "reveal" },
    );
  });

  it("filters __inbox__ out of repos, renders only one parent banner, inherits parent projectId, and binds parent Space (never host Space) when creating subtasks", async () => {
    const createdSubtaskId = "00000000-0000-4000-8000-000000000088";
    const orphanTaskId = "00000000-0000-4000-8000-000000000077";
    const otherTask: SpaceInboxTask = {
      projectId: "proj-growth",
      itemId: ID_OTHER_TASK,
      parentId: null,
      title: "增长实验：AB 漏斗埋点",
      body: "补充漏斗关键节点上报。",
      status: "doing",
      workType: "requirement",
      priority: "normal",
      pinned: false,
      poolId: "pool-growth",
      repoId: null,
      revision: 1,
      autoSummary: "已完成曝光与点击埋点对齐",
      snapshot: null,
      lastActor: "reconciler",
      hasUndo: false,
      designRefs: [],
      createdAt: "2026-12-24T00:00:00.000Z",
      updatedAt: "2026-12-25T09:30:00.000Z",
    };
    const orphanTask: SpaceInboxTask = {
      ...otherTask,
      projectId: "proj-orphan",
      itemId: orphanTaskId,
      title: "未绑窗口的独立任务",
    };
    const inbox = makeSampleInbox();
    inbox.spaces[1]!.linkedTasks = [otherTask];
    const boardItems = toBoardItems([...makeSampleTasks(), otherTask, orphanTask]);

    harness.rpcHandler = async (contract, input) => {
      if (contract.name === "project-notes.dashboard") {
        return {
          unchanged: false,
          projects: [
            { id: "__inbox__", name: "收集箱", path: "", retired: false },
            { id: "repo-1", name: "paseo-project-notes", path: "/repo", retired: false },
          ],
          boards: [{ projectId: "__inbox__", revision: 10, items: boardItems }],
        };
      }
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.space.inbox") return inbox;
      if (contract.name === "project-notes.design-status") return {};
      if (contract.name === "project-notes.launch-options") return { projects: [], project: null, providers: [], agents: [] };
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string };
        return { board: { projectId: req.projectId, revision: 15, items: boardItems }, itemId: createdSubtaskId, replayed: false };
      }
      if (contract.name === "project-notes.bind-workspace") {
        const req = input as { workspaceId: string };
        return { launchId: "launch-sub-1", itemId: createdSubtaskId, stage: "started", workspaceId: req.workspaceId, agentId: null, error: null, at: "2026-12-25T10:30:00.000Z" };
      }
      throw new Error(`unexpected RPC in PagePeek subtask test: ${contract.name}`);
    };

    // Case A: Host Space is ws-current, peeking task linked to ws-other in projectId="proj-growth".
    const otherTree = track(mountWithQuery(createElement(PagePeekPanel, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-current",
      params: { entityType: "task", entityId: ID_OTHER_TASK, projectId: "proj-growth" },
      revision: 1,
      tab: { setTitle: vi.fn() },
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      openScreen: vi.fn(),
    } as never)));
    await flush();

    await pressByLabel(otherTree.root, "子任务");
    await flush();

    const modal = otherTree.root.findByType("Modal" as never);
    // Deduplicated parent banner: Sheet top banner present, no duplicate editor-parent-banner inside EditorForm.
    expect(collectText(modal)).toContain("上级任务：增长实验：AB 漏斗埋点");
    expect(modal.findAll(node => node.props.testID === "editor-parent-banner")).toHaveLength(0);

    // Repo list excludes __inbox__.
    await pressByLabel(modal, "选择代码仓库");
    const repoText = collectText(modal);
    expect(repoText).toContain("paseo-project-notes");
    expect(repoText).not.toContain("收集箱");

    const titleInput = modal.findAllByType("TextInput" as never)[0]!;
    await act(async () => {
      titleInput.props.onChangeText("跨窗子任务 A");
    });
    await pressByLabel(modal, "创建");
    await flush();

    const writeCall = harness.rpcCalls.find(call => call.name === "project-notes.write");
    expect(writeCall?.input).toMatchObject({
      projectId: "proj-growth",
      operation: {
        type: "create",
        fields: {
          title: "跨窗子任务 A",
          parentId: ID_OTHER_TASK,
          repoId: "repo-1",
        },
      },
    });
    const bindCall = harness.rpcCalls.find(call => call.name === "project-notes.bind-workspace");
    expect(bindCall?.input).toEqual({
      itemId: createdSubtaskId,
      sourceProjectId: "proj-growth",
      workspaceId: "ws-other",
    });

    // Case B: Host Space is ws-current, peeking task NOT linked to any Space -> must NOT call bindWorkspace at all!
    harness.rpcCalls.length = 0;
    const orphanTree = track(mountWithQuery(createElement(PagePeekPanel, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-current",
      params: { entityType: "task", entityId: orphanTaskId, projectId: "proj-orphan" },
      revision: 2,
      tab: { setTitle: vi.fn() },
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      openScreen: vi.fn(),
    } as never)));
    await flush();

    await pressByLabel(orphanTree.root, "子任务");
    await flush();
    const orphanModal = orphanTree.root.findByType("Modal" as never);
    const orphanTitleInput = orphanModal.findAllByType("TextInput" as never)[0]!;
    await act(async () => {
      orphanTitleInput.props.onChangeText("无归属窗口的子任务");
    });
    await pressByLabel(orphanModal, "创建");
    await flush();

    expect(harness.rpcCalls.find(call => call.name === "project-notes.write")?.input).toMatchObject({
      projectId: "proj-orphan",
      operation: {
        type: "create",
        fields: { title: "无归属窗口的子任务", parentId: orphanTaskId },
      },
    });
    expect(harness.rpcCalls.filter(call => call.name === "project-notes.bind-workspace")).toHaveLength(0);
  });

  it("targets exact design via openScreen in entityType=design mode without falling back to host latest design", async () => {
    harness.rpcHandler = async contract => {
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [] };
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.space.inbox") return makeSampleInbox();
      throw new Error(`unexpected RPC: ${contract.name}`);
    };
    const openScreen = vi.fn();
    const openLatestDesignDialog = vi.fn(() => true);
    const tree = track(mountWithQuery(createElement(PagePeekPanel, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-current",
      params: { entityType: "design", entityId: "dsn-11111111/legacy-v1", slug: "legacy-v1" },
      revision: 1,
      tab: { setTitle: vi.fn() },
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      openScreen,
      services: { openLatestDesignDialog },
    } as never)));
    await flush();

    await pressByLabel(tree.root, "打开画布");
    expect(openScreen).toHaveBeenCalledWith({
      screenId: "notes",
      params: {
        view: "design",
        design: "dsn-11111111/legacy-v1",
        slug: "legacy-v1",
      },
    });
    expect(openLatestDesignDialog).not.toHaveBeenCalled();
  });
});

describe("ProjectActionCard (project-action timeline renderer)", () => {
  function captureProjectActionCard(rpcMock: ReturnType<typeof vi.fn>) {
    let rendererEntry: { kind: string; version: number; Component: React.ComponentType<PluginTimelineItemProps<ProjectActionTimelineData>> } | null = null;
    const directory = {
      ready: () => true,
      get: () => undefined,
      list: () => [],
      subscribe: () => () => undefined,
      version: () => 1,
      dispose: () => undefined,
    };
    const client = {
      paseo: {},
      rpc: rpcMock,
      openScreen: vi.fn(),
      addTimelineRenderer: vi.fn((entry: { kind: string; version: number; Component: React.ComponentType<PluginTimelineItemProps<ProjectActionTimelineData>> }) => {
        if (entry.kind === PROJECT_ACTION_TIMELINE_KIND) rendererEntry = entry;
        return () => undefined;
      }),
    };
    const stop = contributeNativeHooks(client as unknown as PluginClientContext, {
      services: { directory } as never,
    });
    expect(rendererEntry).not.toBeNull();
    expect(rendererEntry!.kind).toBe("project-action");
    expect(rendererEntry!.version).toBe(1);
    return { Card: rendererEntry!.Component, stop };
  }

  it("handles applied mode: undo and switch project both invoke spaceResolveProjectActionRpc accurately", async () => {
    const rpc = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.space.resolve-project-action") {
        const req = input as { operation: string; targetPoolId?: string | null; targetPoolName?: string };
        return {
          ok: true,
          workspaceId: "ws-current",
          poolId: req.operation === "undo" ? "pool-core" : (req.targetPoolId ?? null),
          poolName: req.operation === "undo" ? "核心平台" : (req.targetPoolName ?? null),
          createdPool: false,
          migratedTasks: 2,
        };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    });
    const { Card, stop } = captureProjectActionCard(rpc);

    const appliedData: ProjectActionTimelineData = {
      actionId: "act-applied-1",
      mode: "applied",
      kind: "auto_bind_pool",
      workspaceId: "ws-current",
      title: "已自动归入项目「核心平台」",
      reason: "根据代码仓库与对话内容自动归属",
      targetPoolId: "pool-core",
      targetPoolName: "核心平台",
      previousPoolId: null,
      previousPoolName: null,
      repoId: "repo-1",
      migrateSpaceTasks: true,
      migratedTasks: 2,
      at: "2026-12-25T10:00:00.000Z",
    };

    // Case 1: Undo in applied mode.
    const undoTree = track(mountWithQuery(createElement(Card, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      agentId: "agent-current",
      item: { id: "tl-1", kind: "project-action", version: 1, data: appliedData },
    } as never)));
    const appliedText = collectText(undoTree.root);
    expect(appliedText).toContain("自动归属");
    expect(appliedText).toContain("已同步归属本窗 2 条任务");

    await pressByLabel(undoTree.root, "撤回");
    await flush();
    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "project-notes.space.resolve-project-action" }),
      {
        workspaceId: "ws-current",
        operation: "undo",
        previousPoolId: null,
        migrateSpaceTasks: true,
      },
    );
    expect(collectText(undoTree.root)).toContain("已撤回项目归属");

    // Case 2: Switch project in applied mode.
    rpc.mockClear();
    const switchTree = track(mountWithQuery(createElement(Card, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      agentId: "agent-current",
      item: { id: "tl-2", kind: "project-action", version: 1, data: appliedData },
    } as never)));
    await pressByLabel(switchTree.root, "换绑项目");
    await flush();
    expect(collectText(switchTree.root)).toContain("选择目标项目");
    expect(collectText(switchTree.root)).toContain("增长中台");

    await pressByLabel(switchTree.root, "增长中台");
    await flush();
    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "project-notes.space.resolve-project-action" }),
      {
        workspaceId: "ws-current",
        operation: "switch",
        targetPoolId: "pool-growth",
        targetPoolName: "增长中台",
        migrateSpaceTasks: true,
      },
    );
    expect(collectText(switchTree.root)).toContain("已换绑至「增长中台」");
    stop();
  });

  it("handles proposal mode: confirm and dismiss both invoke spaceResolveProjectActionRpc accurately", async () => {
    const rpc = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.space.resolve-project-action") {
        const req = input as { operation: string; targetPoolName?: string };
        return {
          ok: true,
          workspaceId: "ws-current",
          poolId: req.operation === "confirm" ? "pool-growth" : null,
          poolName: req.operation === "confirm" ? (req.targetPoolName ?? "增长中台") : null,
          createdPool: false,
          migratedTasks: req.operation === "confirm" ? 1 : 0,
        };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    });
    const { Card, stop } = captureProjectActionCard(rpc);

    const proposalData: ProjectActionTimelineData = {
      actionId: "act-prop-1",
      mode: "proposal",
      kind: "switch_pool",
      workspaceId: "ws-current",
      title: "建议将当前窗口切换至项目「增长中台」",
      reason: "近期多轮对话聚焦增长实验漏斗",
      targetPoolId: "pool-growth",
      targetPoolName: "增长中台",
      previousPoolId: "pool-core",
      previousPoolName: "核心平台",
      repoId: "repo-1",
      migrateSpaceTasks: true,
      migratedTasks: 0,
      at: "2026-12-25T10:05:00.000Z",
    };

    // Case 1: One-click confirm.
    const confirmTree = track(mountWithQuery(createElement(Card, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      agentId: "agent-current",
      item: { id: "tl-3", kind: "project-action", version: 1, data: proposalData },
    } as never)));
    expect(collectText(confirmTree.root)).toContain("项目建议");

    await pressByLabel(confirmTree.root, "一键确认");
    await flush();
    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "project-notes.space.resolve-project-action" }),
      {
        workspaceId: "ws-current",
        operation: "confirm",
        targetPoolId: "pool-growth",
        targetPoolName: "增长中台",
        repoId: "repo-1",
        migrateSpaceTasks: true,
      },
    );
    expect(collectText(confirmTree.root)).toContain("已确认归属「增长中台」");

    // Case 2: Dismiss proposal.
    rpc.mockClear();
    const dismissTree = track(mountWithQuery(createElement(Card, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      agentId: "agent-current",
      item: { id: "tl-4", kind: "project-action", version: 1, data: proposalData },
    } as never)));

    await pressByLabel(dismissTree.root, "忽略");
    await flush();
    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "project-notes.space.resolve-project-action" }),
      {
        workspaceId: "ws-current",
        operation: "dismiss",
      },
    );
    expect(collectText(dismissTree.root)).toContain("已忽略该归属建议");
    stop();
  });
});
