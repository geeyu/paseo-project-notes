import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract, PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import { t } from "../shared/text";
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
  const scrollToCalls: Array<{ y: number; animated?: boolean }> = [];
  const canvasEntries: Array<{ key?: string; slug?: string; title?: string; live?: boolean; onRenameDesign?: () => void }> = [];
  return {
    platform: "web" as string,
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
    scrollToCalls,
    canvasEntries,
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
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? createElement("RNModal", null, children) : null,
  Platform: { get OS() { return harness.platform; }, select: (spec: Record<string, unknown>) => spec[harness.platform] ?? spec.default },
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
  const ScrollView = forwardRef((props: Record<string, unknown>, ref) => {
    useImperativeHandle(ref, () => ({
      scrollTo: (opts: { y: number; animated?: boolean }) => { harness.scrollToCalls.push(opts); },
    }), []);
    return createElement("ScrollView", props, props.children as ReactNode);
  });
  return {
    Icon: "Icon",
    Modal,
    ScrollView,
    TextInput: "TextInput",
    AgentChat,
    Markdown,
    copyText: (value: string) => harness.copyText(value),
    useToast: () => harness.stableToast,
  };
});

vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: (props: { entry?: { key?: string; slug?: string; title?: string; live?: boolean }; onRenameDesign?: () => void }) => {
    harness.canvasEntries.push({
      key: props.entry?.key,
      slug: props.entry?.slug,
      title: props.entry?.title,
      live: props.entry?.live,
      ...(props.onRenameDesign ? { onRenameDesign: props.onRenameDesign } : {}),
    });
    return createElement("MockDesignCanvas", {
      testID: "mock-design-canvas",
      designKey: props.entry?.key,
      designSlug: props.entry?.slug,
      onRenameDesign: props.onRenameDesign,
    });
  },
}));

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
const { DesignDialog, DesignPopover, TaskDialog } = await import("../client/design-popover");
const { TaskCreateSheet, TaskInlineEditor } = await import("../client/task-create-sheet");
const { ProjectTreeSidebarView } = await import("../client/sidebar-view");
const { EmbeddedNativeModalHost } = await import("../client/platform/overlay-portal");
const { ReparentPicker } = await import("../client/primitives/reparent-picker");
const { queryKeys, useWorkspaceStateInvalidation } = await import("../client/queries/keys");
const { ChatNoteFooterBase, disposeDialogQueryClient, mergeTaskAndSpaceDesigns } = await import("../client/chat-footer-base");
const { closeDesignDialog } = await import("../client/design-popover-bus");
const { NewDesignDialog } = await import("../client/design-gallery-dialogs");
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
        authorityRefs: ["docs/space-cockpit.md", "https://example.com/spec"],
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
    summaryDigest: { text: "已完成树形模型与设计稿映射", at: "2026-12-25T10:00:00.000Z" },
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
    summaryDigest: { text: "实验分流已上线灰度", at: "2026-12-25T09:30:00.000Z" },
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
  harness.platform = "web";
  harness.rpcCalls.length = 0;
  harness.rpcHandler = null;
  harness.toastShow.mockReset();
  harness.toastError.mockReset();
  harness.copyText.mockClear();
  harness.openExternalUrl.mockClear();
  harness.wsLayoutOpen.mockReset();
  harness.wsLayoutClose.mockReset();
  harness.scrollToCalls.length = 0;
  harness.canvasEntries.length = 0;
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

describe("SpaceCockpitPanel (focused Current Space cockpit)", () => {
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
      if (contract.name === "project-notes.task-context") {
        const req = input as { itemId: string };
        const allBoardItems = toBoardItems(inbox.spaces.flatMap(sp => sp.linkedTasks));
        const found = allBoardItems.find(item => item.id === req.itemId) ?? null;
        return {
          task: found,
          ancestors: [],
          descendants: [],
          linkedSpaces: [{ workspaceId: "ws-current", title: "当前工作窗口", archived: false, agentStatus: "idle", poolId: "pool-core", poolName: "核心平台" }],
          linkedDesigns: inbox.spaces[0]?.linkedDesigns ?? [],
        };
      }
      if (contract.name === "project-notes.file.read") {
        const req = input as { path: string };
        return { kind: "text", name: req.path.split("/").at(-1) ?? req.path, path: req.path, size: 12, mime: "text/plain", text: "file content", truncated: false };
      }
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

  function renderCockpit(extra?: { openDesignDialog?: ReturnType<typeof vi.fn>; openLatestDesignDialog?: ReturnType<typeof vi.fn>; openTaskDialog?: ReturnType<typeof vi.fn> }) {
    const openScreen = vi.fn();
    const setTitle = vi.fn();
    const openAgent = vi.fn();
    const openWorkspace = vi.fn();
    const services = {
      directory: { ready: () => true, get: () => undefined, list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined },
      openDesignDialog: extra?.openDesignDialog ?? vi.fn(() => true),
      openLatestDesignDialog: extra?.openLatestDesignDialog ?? vi.fn(() => true),
      openTaskDialog: extra?.openTaskDialog ?? vi.fn(() => true),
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
    // Deep L4 node renders with indentation guides instead of engineering L4 badges; Rollup progress pills still render accurately.
    expect(shown).toContain("四级任务：补充零冗余回归门禁");
    expect(shown).not.toContain("L4");
    expect(shown).toContain("1/3 · 33%");
    expect(shown).toContain("1/2 · 50%");
    // Highlighted autoSummary on task nodes.
    expect(shown).toContain("已完成核心树形模型与设计稿双向关联，正在补齐侧栏与单测");
    expect(shown).toContain("已拆离 designRefreshTick，准备验证前景恢复");
    // Bidirectional design pills: Space design section ("系统架构图" + linked task pill) and task row design micro-pill.
    expect(shown).toContain("会话设计稿");
    expect(shown).toContain("系统架构图");
    expect(shown).toContain("1 待拍板");

    // Clicking the design micro-pill on the task opens in-place DesignDialog directly (never dropping explicit key/slug into openLatestDesignDialog).
    await pressByLabel(tree.root, "系统架构图");
    await flush();
    const openedDesignDialog = tree.root.findByType(DesignDialog);
    expect(openedDesignDialog.props).toMatchObject({
      designKey: `note-${ID_ROOT}`,
      slug: "arch-v1",
      itemId: ID_ROOT,
      workspaceId: "ws-current",
    });
    expect(openLatestDesignDialog).not.toHaveBeenCalled();
    await act(async () => { openedDesignDialog.props.onClose?.(); });
    await flush();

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

    // Open ID_CHILD's row overflow menu (whose parentId is ID_ROOT) and click "升级" -> parentId becomes null.
    await pressByTestId(tree.root, `cockpit-task-more-${ID_CHILD}`);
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

    // Open ID_SIBLING's row overflow menu (second root task after ID_ROOT) and click "降级" -> parentId becomes ID_ROOT.
    await pressByTestId(tree.root, `cockpit-task-more-${ID_SIBLING}`);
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

  it("opens TaskCreateSheet inheriting parent hierarchy, clean human body, and structured design refs without leaking L3 snapshot into body on spinoff", async () => {
    setupCockpitRpc();
    const { tree } = renderCockpit();
    await flush();

    // Open root task's row overflow menu (which has autoSummary, full snapshot, body, and designRefs) and trigger spinoff.
    await pressByTestId(tree.root, `cockpit-task-more-${ID_ROOT}`);
    await pressByLabel(tree.root, "摘出到新会话");
    await flush();

    const modal = tree.root.findByType("Modal" as never);
    expect(modal.props.title).toBe("摘出独立任务");
    const modalText = collectText(modal);
    expect(modalText).toContain("已继承原任务层级、人工正文与关联设计稿，默认不硬绑旧会话。");
    expect(modalText).toContain("系统架构图");
    expect(modal.findAll(node => node.props.accessibilityLabel === "上级任务：顶层需求：重构工作区闭环").length).toBeGreaterThan(0);

    const inputs = modal.findAllByType("TextInput" as never);
    const titleInput = inputs.find(node => node.props.defaultValue === "顶层需求：重构工作区闭环");
    expect(titleInput).toBeDefined();
    const bodyInput = inputs.find(node => node.props.defaultValue === "需要完成树形任务、侧栏预览与时间线确认卡。");
    expect(bodyInput).toBeDefined();
    const bodyText = String(bodyInput!.props.defaultValue);
    expect(bodyText).toBe("需要完成树形任务、侧栏预览与时间线确认卡。");
    expect(bodyText).not.toContain("打通 Space Cockpit 与 Page Peek 端到端闭环");
    expect(bodyText).not.toContain("已完成核心树形模型与设计稿双向关联，正在补齐侧栏与单测");
    expect(bodyText).not.toContain("feat/cockpit-v2@abc1234");
    expect(bodyText).not.toContain("核心树结构单测全部通过");
    expect(bodyText).not.toContain("补齐 PagePeek 遥测卡单测");
    expect(bodyText).not.toContain("docs/space-cockpit.md");
    expect(bodyText).not.toContain(`note-${ID_ROOT}/arch-v1`);
  });

  it("stays focused on Current Space, opens Global Workbench via header button, and opens centered TaskDialog on task click", async () => {
    setupCockpitRpc();
    const openTaskDialog = vi.fn(() => true);
    const { tree, openScreen } = renderCockpit({ openTaskDialog });
    await flush();

    // Header shows Current Space title + needs-you badge + direct jump to fullscreen Global Workbench.
    const shown = collectText(tree.root);
    expect(shown).toContain("当前会话");
    expect(shown).toContain("全局工作台");
    expect(tree.root.findAll(node => node.props.testID === "cockpit-needs-you-badge")).toHaveLength(1);
    expect(tree.root.findAll(node => node.props.testID === "cockpit-tab-global")).toHaveLength(0);

    await pressByTestId(tree.root, "cockpit-open-global-workbench");
    expect(openScreen).toHaveBeenCalledWith({ screenId: "notes", params: { view: "spaces" } });

    // Clicking the task row directly opens SpaceCockpit's unified TaskDialog in 1 step with pools/repos & wsLayout (no 3rd mini-card or renderEditor glue).
    expect(tree.root.findAll(node => node.props.testID === "task-snapshot-card")).toHaveLength(0);
    await pressByTestId(tree.root, `cockpit-open-task-${ID_ROOT}`);
    await flush();
    const openedTaskDialog = tree.root.findByType(TaskDialog);
    expect(openedTaskDialog.props).toMatchObject({
      itemId: ID_ROOT,
      wsLayout: harness.stableWsLayout,
      pools: POOLS,
    });
    expect(openedTaskDialog.props.renderEditor).toBeUndefined();
    expect(Array.isArray(openedTaskDialog.props.repos)).toBe(true);
    expect(openedTaskDialog.props.allItems).toBeUndefined();
    expect(typeof openedTaskDialog.props.openAgent).toBe("function");
    expect(openTaskDialog).not.toHaveBeenCalled();
    expect(harness.wsLayoutOpen).not.toHaveBeenCalled();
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
    expect(harness.toastShow).toHaveBeenCalledWith("生成摘要不可用：当前未配置可用推理模型", { variant: "warning" });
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
      agentId: "agent-current",
    });
    expect("syncDesigns" in ((bindCall?.input ?? {}) as Record<string, unknown>)).toBe(false);
  });

  it("opens exact design in-place via DesignDialog when a Space has multiple linked designs instead of leaving the Space", async () => {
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
    await flush();

    const designDialog = tree.root.findByType(DesignDialog);
    expect(designDialog.props).toMatchObject({
      designKey: "dsn-11111111",
      slug: "legacy-v1",
      itemId: ID_ROOT,
      workspaceId: "ws-current",
    });
    expect(openScreen).not.toHaveBeenCalled();
    expect(openLatestDesignDialog).not.toHaveBeenCalled();
    expect(openDesignDialog).not.toHaveBeenCalled();
  });

  it("TaskCreateSheet subtask mode shows parentLabel (no contradictory top-level row), filters repos on pool switch, and respects cleared parentId", async () => {
    const inbox = makeSampleInbox();
    const poolsWithRepos = [
      { id: "pool-core", name: "核心平台", color: "blue" as const, repoIds: ["repo-1"], createdAt: "2026-12-01T00:00:00.000Z" },
      { id: "pool-growth", name: "增长中台", color: "green" as const, repoIds: ["repo-2"], createdAt: "2026-12-02T00:00:00.000Z" },
    ];
    const createdId = "00000000-0000-4000-8000-000000000098";
    harness.rpcHandler = async (contract, input) => {
      if (contract.name === "project-notes.space.inbox") return inbox;
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: poolsWithRepos };
      if (contract.name === "project-notes.projects") {
        return {
          projects: [
            { id: "repo-1", name: "core-repo", path: "/core", retired: false },
            { id: "repo-2", name: "growth-repo", path: "/growth", retired: false },
          ],
        };
      }
      if (contract.name === "project-notes.design-library.list") return { designs: [] };
      if (contract.name === "project-notes.launch-options") return { projects: [], project: null, providers: [], agents: [] };
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string };
        return { board: { projectId: req.projectId, revision: 15, items: [] }, itemId: createdId, replayed: false };
      }
      if (contract.name === "project-notes.bind-workspace") {
        return { launchId: "launch-002", itemId: createdId, stage: "started", workspaceId: "ws-current", agentId: "agent-current", error: null, at: "2026-12-25T10:25:00.000Z" };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    };

    const { tree } = renderCockpit({ openTaskDialog: vi.fn(() => false) });
    await flush();

    // Click ID_ROOT's inline "+" button (cockpit-add-subtask-${id}) to create a subtask directly.
    await pressByTestId(tree.root, `cockpit-add-subtask-${ID_ROOT}`);
    await flush();

    const modal = tree.root.findByType("Modal" as never);
    const parentBanner = modal.findByProps({ testID: "editor-parent-banner" });
    expect(collectText(parentBanner)).toContain("顶层需求：重构工作区闭环");
    // No contradictory disabled "顶层任务" / "顶级任务" parent value while creating a subtask.
    expect(collectText(modal)).not.toContain("顶层任务");
    expect(collectText(modal)).not.toContain("顶级任务");

    // Switch project pool to pool-growth -> repo options dynamically filter to growth-repo.
    await pressByLabel(modal, "更改");
    await pressByLabel(modal, "增长中台");
    await pressByLabel(modal, "选择代码仓库");
    const repoMenuText = collectText(modal);
    expect(repoMenuText).toContain("growth-repo");
    expect(repoMenuText).not.toContain("core-repo");

    // Clear parent via X button on editor-parent-banner, fill title, save -> parentId must stay null (not overwritten back).
    const clearBtn = parentBanner.find(node => typeof node.props.onPress === "function");
    await act(async () => { clearBtn.props.onPress(); });
    const titleInput = modal.findAllByType("TextInput" as never)[0]!;
    await act(async () => { titleInput.props.onChangeText("解除父级后的任务"); });
    await pressByLabel(modal, "创建");
    await flush();

    const writeCall = harness.rpcCalls.find(call => call.name === "project-notes.write");
    expect(writeCall?.input).toMatchObject({
      operation: {
        type: "create",
        fields: {
          title: "解除父级后的任务",
          poolId: "pool-growth",
          repoId: "repo-2",
          parentId: null,
        },
      },
    });
  });

  it("does not silently swallow design:<slug> authority refs and supports TaskDialog in-place edit, image preview, wsLayout, and poolId", async () => {
    const mediaRef = `media/${"b".repeat(64)}.png`;
    const inbox = makeSampleInbox();
    const rootTask = inbox.spaces[0]!.linkedTasks[0]!;
    rootTask.repoId = null;
    rootTask.body = `详见 [规格.md](</tmp/spec.md>)\n![架构预览图](${mediaRef})`;
    rootTask.snapshot = {
      ...rootTask.snapshot!,
      authorityRefs: ["design:solo-spec", "docs/space-cockpit.md"],
    };

    const boardItems = toBoardItems(inbox.spaces[0]!.linkedTasks);
    harness.rpcHandler = async (contract, input) => {
      if (contract.name === "project-notes.space.inbox") return inbox;
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.projects") {
        return { projects: [{ id: "repo-1", name: "paseo-project-notes", path: "/repo", retired: false }] };
      }
      if (contract.name === "project-notes.design-library.list") return { designs: [] };
      if (contract.name === "project-notes.launch-options") return { projects: [], project: null, providers: [], agents: [] };
      if (contract.name === "project-notes.task-context") {
        return {
          task: boardItems[0],
          ancestors: [],
          linkedSpaces: [{ workspaceId: "ws-current", archived: false, agentStatus: "idle", poolId: "pool-core", poolName: "核心平台" }],
          linkedDesigns: [],
        };
      }
      if (contract.name === "project-notes.media.read") {
        return { images: [{ ref: mediaRef, dataUrl: "data:image/png;base64,AAAA", width: 120, height: 80 }] };
      }
      if (contract.name === "project-notes.file.read") {
        return { content: "# spec", path: "/tmp/spec.md", size: 6, truncated: false };
      }
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string; operation: { id: string; fields: Partial<BoardItem> } };
        const updated = { ...boardItems[0]!, ...req.operation.fields, revision: 4 };
        boardItems[0] = updated;
        return { board: { projectId: req.projectId, revision: 11, items: [updated] }, item: updated, itemId: req.operation.id, replayed: false };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    };

    const { tree } = renderCockpit({ openTaskDialog: vi.fn(() => false) });
    await flush();

    // 1) Space Cockpit task row shows clean body + transparent AI summary inline with zero mini-cards or nested fold drawers.
    expect(tree.root.findAll(node => node.props.testID === "snapshot-log-toggle")).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.testID === "task-snapshot-card")).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.testID === "ai-summary-badge").length).toBeGreaterThanOrEqual(1);
    expect(collectText(tree.root)).toContain("AI 摘要");

    // 2) Clicking the task row opens local TaskDialog in 1 step -> passes wsLayout, renders converged metadata & 任务描述, omits NoteFiles noise, supports image preview & in-place Edit.
    await pressByTestId(tree.root, `cockpit-open-task-${ID_ROOT}`);
    await flush(10);
    expect(collectText(tree.root)).toContain("任务描述");

    const taskDialog = tree.root.findByType(TaskDialog);
    expect(taskDialog.props.wsLayout).toBe(harness.stableWsLayout);
    const meta = tree.root.findByProps({ testID: "task-dialog-meta" });
    expect(collectText(meta)).toContain("需求");
    expect(collectText(meta)).toContain("核心平台");

    // Zero automatic NoteFiles file-preview links in TaskDialog (AC-U2).
    expect(tree.root.findAll(node => typeof node.props.accessibilityLabel === "string" && node.props.accessibilityLabel === "预览 规格.md")).toHaveLength(0);

    // Clicking inline image triggers onOpenImage and renders AdaptiveModal image preview.
    const imageWrapper = tree.root.find(node => node.props.accessibilityLabel === "架构预览图");
    const imageBtn = imageWrapper.find(node => typeof node.props.onPress === "function");
    await act(async () => { imageBtn.props.onPress(); });
    await flush();
    expect(tree.root.findAll(node => node.props.title === "查看大图").length).toBeGreaterThan(0);
    await pressByLabel(tree.root, "关闭");
    await flush();

    // Clicking Edit (Pencil) enters in-place edit mode using EditorForm inside the SAME OverlayModalShell, saves, and returns to View mode.
    await pressByTestId(tree.root, "task-dialog-edit");
    await flush();
    const editTitleInput = tree.root.findAllByType("TextInput" as never)[0]!;
    await act(async () => { editTitleInput.props.onChangeText("已原地编辑的标题"); });
    await pressByLabel(tree.root, "保存");
    await flush();

    const editWrite = harness.rpcCalls.find(call => call.name === "project-notes.write");
    expect(editWrite?.input).toMatchObject({
      operation: {
        type: "update",
        id: ID_ROOT,
        fields: { title: "已原地编辑的标题" },
      },
    });
    expect(harness.toastShow).toHaveBeenCalledWith("已保存修改", { variant: "success" });
    // Returned back to View mode showing the updated title.
    expect(collectText(tree.root)).toContain("已原地编辑的标题");
  });

  it("NewDesignDialog honors defaultNoteId on initial mount and submits it to start-design RPC", async () => {
    const tasks = toBoardItems(makeSampleTasks());
    const openAgent = vi.fn();
    const onClose = vi.fn();
    harness.rpcHandler = async (contract) => {
      if (contract.name === "project-notes.launch-options") {
        return { projects: [{ id: "repo-1", name: "paseo-project-notes", path: "/repo" }], project: null, providers: [], agents: [] };
      }
      if (contract.name === "project-notes.design-library.start-design") {
        return { agentId: "agent-design-1", workspaceId: "ws-design-1" };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    };

    const tree = track(mountWithQuery(createElement(NewDesignDialog, {
      theme,
      hostId: "host-1",
      open: true,
      compact: false,
      initialMode: "ai",
      defaultPoolId: "pool-core",
      defaultNoteId: ID_ROOT,
      pools: POOLS.map((pool, order) => ({ ...pool, order })),
      tasks,
      openAgent,
      onClose,
    })));
    await flush();

    // Pre-selected task title is immediately reflected in the task picker trigger.
    expect(collectText(tree.root)).toContain("顶层需求：重构工作区闭环");

    const briefInput = tree.root.findAllByType("TextInput" as never)[0]!;
    await act(async () => { briefInput.props.onChangeText("画一版工作区闭环流程图"); });
    await pressByLabel(tree.root, "让 Agent 开始设计");
    await flush();

    const startCall = harness.rpcCalls.find(call => call.name === "project-notes.design-library.start-design");
    expect(startCall?.input).toMatchObject({
      brief: "画一版工作区闭环流程图",
      poolId: "pool-core",
      noteId: ID_ROOT,
    });
    expect(openAgent).toHaveBeenCalledWith("agent-design-1");
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps compact (390px) controls visually crisp (<= 36px) while preserving >= 44px touch targets via hitSlop", async () => {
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

    const statusBtn = tree.root.findByProps({ testID: `cockpit-task-status-${ID_ROOT}` });
    const style = typeof statusBtn.props.style === "function" ? statusBtn.props.style({ pressed: false }) : statusBtn.props.style;
    const visualH = Number(style?.height ?? style?.minHeight ?? 28);
    const visualW = Number(style?.width ?? style?.minWidth ?? 28);
    const slop = statusBtn.props.hitSlop ?? 0;
    const top = typeof slop === "number" ? slop : Number(slop.top ?? 0);
    const bottom = typeof slop === "number" ? slop : Number(slop.bottom ?? 0);
    const left = typeof slop === "number" ? slop : Number(slop.left ?? 0);
    const right = typeof slop === "number" ? slop : Number(slop.right ?? 0);
    expect(visualH).toBeLessThanOrEqual(36);
    expect(visualH + top + bottom).toBeGreaterThanOrEqual(44);
    expect(visualW + left + right).toBeGreaterThanOrEqual(44);
  });

  it("opens explicit unlinked (designKey, slug) authorityRefs in DesignPopover without itemId/onlyWorkspace pushdown and synthesizes live entry if absent", async () => {
    const listInputs: unknown[] = [];
    const rpc = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.design-library.list") {
        listInputs.push(input);
        return { designs: [] };
      }
      throw new Error(`unexpected ${contract.name}`);
    });

    const tree = track(mountWithQuery(createElement(DesignPopover, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      itemId: ID_ROOT,
      workspaceId: "ws-current",
      mode: "latest",
      designKey: "dsn-dcac466a",
      slug: "can-word-admin-design",
      close: () => undefined,
      rpc: rpc as never,
    })));
    await flush();

    // Explicit target omits itemId and onlyWorkspace pushdown filters so cross-task/unlinked designs are discoverable.
    expect(listInputs).toHaveLength(1);
    expect(listInputs[0]).toEqual({
      filter: "designs",
      includeComments: false,
      workspaceId: "ws-current",
    });
    // Synthesizes live entry even when the library list does not index the design yet.
    expect(harness.canvasEntries.at(-1)).toMatchObject({
      key: "dsn-dcac466a",
      slug: "can-word-admin-design",
      title: "can-word-admin-design",
      live: true,
    });
    expect(tree.root.findAllByProps({ testID: "mock-design-canvas" })).toHaveLength(1);
  });

  it("shares queryKeys.taskContext seamlessly with NoteDetail ({ task } cache shape) and renders raw Markdown body in TaskDialog", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const markdownBody = "## 验收清单\n- **高亮条目**\n- 见 [spec.md](</tmp/spec.md>)";
    const warmedTask: BoardItem = {
      ...toBoardItems(makeSampleTasks())[0]!,
      body: markdownBody,
    };
    // Simulate NoteDetail warming `queryKeys.taskContext` with raw `{ task }` shape (no `.item` key).
    queryClient.setQueryData(queryKeys.taskContext("host-1", ID_ROOT), {
      task: warmedTask,
      ancestors: [],
      descendants: [],
      linkedSpaces: [{ workspaceId: "ws-current", title: "当前工作窗口", archived: false, agentStatus: "idle", poolId: "pool-core", poolName: "核心平台" }],
      linkedDesigns: [],
    });

    const rpc = vi.fn(async (contract: PluginRpcContract) => {
      throw new Error(`should read warmed cache without refetching: ${contract.name}`);
    });

    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = track(create(createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TaskDialog, {
          theme,
          host: { id: "host-1", label: "Paseo" },
          layout: { compact: false, platform: "web" },
          itemId: ID_ROOT,
          rpc: rpc as never,
        }),
      )));
    });
    await flush();

    // Renders warmed task cleanly (no "记录暂时无法读取" collision!).
    const shown = collectText(renderer.root);
    expect(shown).toContain("顶层需求：重构工作区闭环");
    expect(shown).not.toContain("记录暂时无法读取");
    expect(rpc).not.toHaveBeenCalled();

    // Renders raw Markdown via host <Markdown> (not readableBody-stripped!).
    const markdownNodes = renderer.root.findAllByType("Markdown" as never);
    expect(markdownNodes.length).toBeGreaterThan(0);
    const mdText = markdownNodes.map(n => String(n.props.children ?? "")).join("\n");
    expect(mdText).toContain("## 验收清单");
    expect(mdText).toContain("**高亮条目**");
  });

  it("lifts ReparentPicker & FilePreviewDialog into EmbeddedNativeModalHost, stays in localDesignDialog from localTaskDialog, scopes relative file refs by repo, and scrolls immediately for already-expanded subtasks", async () => {
    const inbox = makeSampleInbox();
    // Space is bound to repo-1, while ID_ROOT points to cross-repo repo-2 and design links to an already-expanded subtask ID_CHILD.
    inbox.spaces[0]!.projectId = "repo-1";
    inbox.spaces[0]!.linkedTasks[0]!.repoId = "repo-2";
    inbox.spaces[0]!.linkedDesigns[0]!.taskIds = [ID_ROOT, ID_CHILD];
    setupCockpitRpc({ inbox });
    const openLatestDesignDialog = vi.fn(() => true);
    const { tree } = renderCockpit({ openLatestDesignDialog });
    await flush();

    // 1) localTaskDialog (opened directly in 1 step from task row) -> onOpenDesign stays inside SpaceCockpitPanel's EmbeddedNativeModalHost (never delegates to openLatestDesignDialog).
    await pressByTestId(tree.root, `cockpit-open-task-${ID_ROOT}`);
    await flush();
    const taskDialog = tree.root.findByType(TaskDialog);
    await act(async () => {
      taskDialog.props.onOpenDesign?.({ key: `note-${ID_ROOT}`, slug: "arch-v1", title: "系统架构图" });
    });
    await flush();
    expect(tree.root.findAllByType(TaskDialog)).toHaveLength(0);
    const modalHost = tree.root.findByType(EmbeddedNativeModalHost);
    expect(modalHost.props.open).toBe(true);
    expect(modalHost.findByType(DesignDialog).props).toMatchObject({
      designKey: `note-${ID_ROOT}`,
      slug: "arch-v1",
      itemId: ID_ROOT,
      workspaceId: "ws-current",
    });
    expect(openLatestDesignDialog).not.toHaveBeenCalled();
    await act(async () => { modalHost.findByType(DesignDialog).props.onClose?.(); });
    await flush();

    // 2) Space Cockpit row never renders L3 authorityRefs drawers (zero snapshot-log-toggle).
    expect(tree.root.findAll(node => node.props.testID === "snapshot-log-toggle")).toHaveLength(0);
    expect(tree.root.findAll(node => node.props.testID === "snapshot-refs-list")).toHaveLength(0);

    // 3) Reparent action inside row overflow menu opens ReparentPicker LIFTED inside EmbeddedNativeModalHost.
    await pressByTestId(tree.root, `cockpit-task-more-${ID_ROOT}`);
    await flush();
    await pressByLabel(tree.root, "移动层级");
    await flush();
    expect(modalHost.props.open).toBe(true);
    const liftedReparent = modalHost.findByType(ReparentPicker);
    expect(liftedReparent.props.itemId).toBe(ID_ROOT);
    await act(async () => { liftedReparent.props.onClose(); });
    await flush();

    // 4) locateTask on an ALREADY-EXPANDED subtask (ID_CHILD) immediately scrolls without stalling for a new onLayout.
    const childNode = tree.root.findByProps({ testID: `cockpit-task-node-${ID_CHILD}` });
    await act(async () => {
      childNode.props.onLayout({ nativeEvent: { layout: { y: 320 } } });
    });
    harness.scrollToCalls.length = 0;
    // First button labelled with ID_CHILD's title is the linked-task pill inside the design card.
    await pressByLabel(tree.root, "子任务：重构底栏胶囊", 0);
    expect(harness.scrollToCalls.length).toBeGreaterThan(0);
    expect(harness.scrollToCalls.at(-1)?.y).toBe(308);
  });

  it("TaskInlineEditor forwards kind change when promoting a legacy idea to a task", async () => {
    const legacyIdea: BoardItem = {
      ...toBoardItems(makeSampleTasks())[0]!,
      kind: "idea",
      status: "inbox",
      workType: "requirement",
    };
    const writeCalls: unknown[] = [];
    const rpc = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.write") {
        writeCalls.push(input);
        const req = input as { projectId: string; operation: { id: string; fields: Partial<BoardItem> } };
        const updated = { ...legacyIdea, ...req.operation.fields, revision: legacyIdea.revision + 1 };
        return { board: { projectId: req.projectId, revision: 9, items: [updated] }, item: updated, itemId: req.operation.id, replayed: false };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const onSaved = vi.fn();
    const tree = track(mountWithQuery(createElement(TaskInlineEditor, {
      theme,
      hostId: "host-1",
      compact: false,
      item: legacyIdea,
      pools: POOLS.map((p, order) => ({ ...p, order })),
      repos: [{ id: "repo-1", name: "paseo-project-notes" }],
      callRpc: rpc as never,
      onCancel: vi.fn(),
      onSaved,
    })));
    await flush();

    // Changing status on an idea in EditorForm promotes fields.kind to "task"; saving must forward kind: "task".
    await pressByLabel(tree.root, "待办");
    await pressByLabel(tree.root, "保存");
    await flush();

    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0]).toMatchObject({
      operation: {
        type: "update",
        id: legacyIdea.id,
        fields: expect.objectContaining({ kind: "task", status: "todo" }),
      },
    });
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ kind: "task", status: "todo" }));
  });

  it("ProjectTreeSidebarView dismisses drawer first and defers openTaskPeek on compact native iOS with workspaceId", async () => {
    vi.useFakeTimers();
    try {
      harness.platform = "ios";
      const events: string[] = [];
      const dismiss = vi.fn(() => { events.push("dismiss"); });
      const openTaskDialog = vi.fn(() => { events.push("openTaskDialog"); return true; });
      const inbox = makeSampleInbox();
      const client = {
        rpc: vi.fn(async (contract: PluginRpcContract) => {
          if (contract.name === "project-notes.space.inbox") return inbox;
          if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
          return {};
        }),
        openScreen: vi.fn(),
      };
      const tree = track(mountWithQuery(createElement(ProjectTreeSidebarView, {
        theme,
        layout: { compact: true, platform: "ios" },
        active: { workspace: { id: "ws-current", hostId: "host-1" } },
        navigation: { openWorkspace: vi.fn(), openAgent: vi.fn() },
        dismiss,
        client,
        directory: { ready: () => true, get: () => undefined, list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined },
        services: { openTaskDialog },
      } as never)));
      await flush();

      await pressByLabel(tree.root, "顶层需求：重构工作区闭环");
      // Dismiss happens immediately BEFORE TaskDialog modal presentation on iOS.
      expect(events).toEqual(["dismiss"]);
      expect(openTaskDialog).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(260); });
      expect(events).toEqual(["dismiss", "openTaskDialog"]);
      expect(openTaskDialog).toHaveBeenCalledWith(ID_ROOT, "agent-current", "ws-current");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("paseo-native-hooks toggleSpaceCockpit P0 fix", () => {
  it("closes an already-open project-notes panel even when the workspace has active blockers", () => {
    const close = vi.fn();
    const open = vi.fn();
    let headerButton: { button: { behavior: { kind: string; onPress?: () => void } } } | null = null;
    const directory = {
      ready: () => true,
      get: () => undefined,
      list: () => [{ id: "agent-1", workspaceId: "ws-blocked", status: "running", pending: [{ id: "perm-1" }], attention: "permission" }],
      subscribe: () => () => undefined,
      version: () => 1,
      dispose: () => undefined,
    };
    const client = {
      paseo: {},
      rpc: vi.fn(async () => ({})),
      openScreen: vi.fn(),
      workspaceLayout: vi.fn(() => ({
        get: () => ({ tabs: [{ id: "tab-cockpit", panelId: "project-notes" }] }),
        open,
        close,
      })),
      addHeaderButton: vi.fn((entry: typeof headerButton) => {
        headerButton = entry;
        return { update: vi.fn(), remove: vi.fn() };
      }),
    };
    const stop = contributeNativeHooks(client as unknown as PluginClientContext, {
      services: { directory } as never,
    });
    expect(headerButton).not.toBeNull();
    // Even if blockers exist, pressing the hub button when project-notes is already open MUST close it.
    headerButton!.button.behavior.onPress?.();
    expect(close).toHaveBeenCalledWith("tab-cockpit");
    expect(open).not.toHaveBeenCalled();
    stop();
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

describe("Slice B real-time invalidation, cockpit design freshness, popover rename & ChatFooter space-design preservation", () => {
  it("P0 #1: design push events invalidate space-inbox, task-context, and designs; SpaceDetailView merges fresher extraDesigns metadata & version/branch badges", async () => {
    vi.useFakeTimers();
    try {
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
      let emitEvent: ((ev: { workspaceId: string; reason: string; seq: number; at: string }) => void) | null = null;
      const subscribe = vi.fn((_contract: unknown, _input: unknown, onEvent: typeof emitEvent) => {
        emitEvent = onEvent;
        return () => { emitEvent = null; };
      });
      function Watcher() {
        useWorkspaceStateInvalidation({ queryClient: qc, hostId: "host-rt", workspaceId: "ws-current", subscribe });
        return null;
      }
      await act(async () => {
        track(create(createElement(QueryClientProvider, { client: qc }, createElement(Watcher))));
      });
      expect(subscribe).toHaveBeenCalledTimes(1);
      await act(async () => {
        emitEvent?.({ workspaceId: "ws-current", reason: "design", seq: 1, at: "2026-12-30T12:00:00.000Z" });
        await vi.advanceTimersByTimeAsync(260);
      });
      const invalidatedKeys = invalidateSpy.mock.calls.map(c => c[0]?.queryKey);
      expect(invalidatedKeys).toEqual(expect.arrayContaining([
        ["project-notes", "space-inbox", "host-rt"],
        ["project-notes", "task-context", "host-rt"],
        ["project-notes", "designs", "host-rt"],
        ["project-notes", "chat-footer", "host-rt"],
        ["project-notes", "chat-footer-design", "host-rt"],
      ]));
    } finally {
      vi.useRealTimers();
    }

    // SpaceDetailView merges fresher extraDesigns metadata over stale entry.linkedDesigns & renders version/branch badges.
    const inbox = makeSampleInbox();
    inbox.spaces[0]!.linkedDesigns = [
      {
        key: `note-${ID_ROOT}`,
        slug: "arch-v1",
        title: "旧标题架构图",
        lifecycleState: "drafting",
        openDecisions: 0,
        needsDevSync: false,
        activeBaseline: null,
        workingVersion: "v1.0",
        taskIds: [ID_ROOT],
      },
    ];
    harness.rpcHandler = async (contract) => {
      if (contract.name === "project-notes.space.inbox") return inbox;
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.projects") return { projects: [{ id: "repo-1", name: "paseo-project-notes", path: "/repo", retired: false }] };
      if (contract.name === "project-notes.design-library.list") {
        return {
          designs: [
            {
              key: `note-${ID_ROOT}`,
              slug: "arch-v1",
              title: "最新已审架构图",
              commit: "abc9999",
              createdAt: "2026-12-25T10:00:00.000Z",
              updatedAt: "2026-12-30T12:00:00.000Z",
              archived: false,
              artboards: ["总览", "细节"],
              artboardRefs: [],
              artboardCount: 2,
              lifecycleState: "in_review",
              openDecisions: 3,
              activeBaseline: "v2.0",
              versionCount: 4,
              branchCount: 2,
              workspaceId: "ws-current",
              taskIds: [ID_ROOT],
            },
          ],
        };
      }
      if (contract.name === "project-notes.space-totals") return { needsYouCount: 1, onlyDecisions: false, activeSpaces: 1, activeTasks: 5 };
      throw new Error(`unexpected RPC: ${contract.name}`);
    };

    const tree = track(mountWithQuery(createElement(SpaceCockpitPanel, {
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-current",
      tab: { setTitle: vi.fn() },
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      openScreen: vi.fn(),
      services: {
        directory: { ready: () => true, get: () => undefined, list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined },
      },
    } as never)));
    await flush();

    const shown = collectText(tree.root);
    expect(shown).toContain("最新已审架构图");
    expect(shown).not.toContain("旧标题架构图");
    expect(shown).toContain("3 待拍板");
    expect(shown).toContain("4 版 · 2 分支");
  });

  it("P2 #19: DesignPopover rename uses invalidateProjectNotesQueries to refresh designs, space-inbox, task-context, and chat-footer", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const rpc = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.design-library.list") {
        return {
          designs: [
            {
              key: "dsn-1",
              slug: "main",
              title: "旧设计标题",
              commit: "abc",
              createdAt: "2026-12-30T10:00:00.000Z",
              archived: false,
              artboards: [],
              artboardRefs: [],
              taskIds: [ID_ROOT],
            },
          ],
        };
      }
      if (contract.name === "project-notes.design-library.update-meta") {
        return { key: "dsn-1", slug: "main", title: "重命名后标题" };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const tree = track(create(createElement(
      QueryClientProvider,
      { client: qc },
      createElement(DesignPopover, {
        theme,
        host: { id: "host-ren", label: "Paseo" },
        layout: { compact: false, platform: "web" },
        itemId: ID_ROOT,
        close: vi.fn(),
        rpc: rpc as never,
      }),
    )));
    await flush();
    const canvas = tree.root.findByProps({ testID: "mock-design-canvas" });
    await act(async () => { canvas.props.onRenameDesign(); });
    const input = tree.root.findAllByType("TextInput" as never)[0]!;
    await act(async () => { input.props.onChangeText("重命名后标题"); });
    await pressByLabel(tree.root, "保存");
    await flush();

    const keys = invalidateSpy.mock.calls.map(c => c[0]?.queryKey);
    expect(keys).toEqual(expect.arrayContaining([
      ["project-notes", "designs", "host-ren"],
      ["project-notes", "space-inbox", "host-ren"],
      ["project-notes", "task-context", "host-ren"],
      ["project-notes", "chat-footer", "host-ren"],
      ["project-notes", "chat-footer-design", "host-ren"],
    ]));
  });

  it("P2 #18: ChatNoteFooterBase merges and deduplicates task-linked designs with Space-level standalone designs", async () => {
    closeDesignDialog();
    disposeDialogQueryClient();

    // Pure merge helper checks:
    // 1) Task 0 linked + Space 1 standalone -> preserves Space design & targets latest-design.
    expect(
      mergeTaskAndSpaceDesigns(
        [],
        { key: "dsn-space", slug: "solo", title: "独立设计", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0" },
        1,
      ),
    ).toMatchObject({ count: 1, targetMode: "latest", status: expect.objectContaining({ key: "dsn-space", slug: "solo" }) });
    // 2) Task 1 linked + Space 1 DIFFERENT standalone -> merges count to 2 & targets latest-design.
    expect(
      mergeTaskAndSpaceDesigns(
        [{ key: "dsn-task", slug: "ui", title: "任务稿", lifecycleState: "drafting", openDecisions: 0 }],
        { key: "dsn-space", slug: "solo", title: "独立设计", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0" },
        1,
      ),
    ).toMatchObject({ count: 2, targetMode: "latest" });
    // 3) Task 1 linked + Space SAME 1 design -> deduplicates to count 1.
    expect(
      mergeTaskAndSpaceDesigns(
        [{ key: "dsn-same", slug: "ui", title: "同一稿", lifecycleState: "in_review", openDecisions: 0 }],
        { key: "dsn-same", slug: "ui", title: "同一稿", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0" },
        1,
      ),
    ).toMatchObject({ count: 1, targetMode: "design" });

    // Full component verification: bound single task with 0 linked designs + Space standalone design still renders design pill!
    const boundTask = toBoardItems(makeSampleTasks())[0]!;
    const rpc = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.task-context") {
        return { task: boundTask, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [], summaries: [] };
      }
      if (contract.name === "project-notes.workspace-note") {
        return {
          note: { projectId: "__inbox__", itemId: boundTask.id, title: boundTask.title, status: "doing", workType: "requirement" },
          notes: [{ projectId: "__inbox__", itemId: boundTask.id, title: boundTask.title, status: "doing", workType: "requirement" }],
          spaceDesignCount: 1,
          spaceDesign: { key: "dsn-space", slug: "solo", title: "会话独立设计", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0" },
        };
      }
      return {};
    });
    const tree = track(mountWithQuery(createElement(ChatNoteFooterBase, {
      agentId: "agent-merge-1",
      openScreen: vi.fn(),
      theme,
      host: { id: "host-merge", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      client: { rpc },
      directory: {
        ready: () => true,
        get: () => ({ workspaceId: "ws-merge", itemId: boundTask.id, status: "idle" }),
        list: () => [],
        subscribe: () => () => undefined,
        version: () => 1,
        dispose: () => undefined,
      },
    } as never)));
    await flush(10);

    const shown = collectText(tree.root);
    expect(shown).toContain("顶层需求：重构工作区闭环");
    expect(shown).toContain("设计 · 待确认");
  });

  it("UX P2 #3: ignores stale running agentStatus on archived Spaces for mark-done confirmation in TaskDialog and SpaceDetailView", async () => {
    const doingTask = toBoardItems(makeSampleTasks())[0]!;

    // 1) TaskDialog: archived linked Space with stale agentStatus="running" completes directly without confirmation.
    const archivedWriteCalls: unknown[] = [];
    const archivedRpc = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.task-context") {
        return {
          task: doingTask,
          ancestors: [],
          descendants: [],
          linkedSpaces: [
            { workspaceId: "ws-archived", title: "已归档旧会话", archived: true, agentStatus: "running", poolId: "pool-core", poolName: "核心平台" },
          ],
          linkedDesigns: [],
          summaries: [],
        };
      }
      if (contract.name === "project-notes.write") {
        archivedWriteCalls.push(input);
        const updated = { ...doingTask, status: "done" as const, revision: doingTask.revision + 1 };
        return { board: { projectId: doingTask.projectId, revision: 10, items: [updated] }, item: updated, itemId: doingTask.id, replayed: false };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    });
    const archivedDialogTree = track(mountWithQuery(createElement(TaskDialog, {
      theme,
      host: { id: "host-archived-dialog", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      itemId: ID_ROOT,
      rpc: archivedRpc as never,
    })));
    await flush();
    await pressByTestId(archivedDialogTree.root, "detail-status-trigger");
    await pressByTestId(archivedDialogTree.root, "detail-status-option-done");
    await flush();
    expect(archivedWriteCalls).toHaveLength(1);
    expect(archivedWriteCalls[0]).toMatchObject({
      operation: { type: "update", id: ID_ROOT, fields: { status: "done" } },
    });
    expect(collectText(archivedDialogTree.root)).not.toContain("标记完成不会自动关闭会话");

    // 2) TaskDialog control: active (!archived) linked Space with agentStatus="running" still prompts confirmation.
    const liveWriteCalls: unknown[] = [];
    const liveRpc = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.task-context") {
        return {
          task: doingTask,
          ancestors: [],
          descendants: [],
          linkedSpaces: [
            { workspaceId: "ws-live", title: "运行中会话", archived: false, agentStatus: "running", poolId: "pool-core", poolName: "核心平台" },
          ],
          linkedDesigns: [],
          summaries: [],
        };
      }
      if (contract.name === "project-notes.write") {
        liveWriteCalls.push(input);
        return { board: { projectId: doingTask.projectId, revision: 11, items: [] }, itemId: doingTask.id, replayed: false };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    });
    const liveDialogTree = track(mountWithQuery(createElement(TaskDialog, {
      theme,
      host: { id: "host-live-dialog", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      itemId: ID_ROOT,
      rpc: liveRpc as never,
    })));
    await flush();
    await pressByTestId(liveDialogTree.root, "detail-status-trigger");
    await pressByTestId(liveDialogTree.root, "detail-status-option-done");
    await flush();
    expect(liveWriteCalls).toHaveLength(0);
    expect(collectText(liveDialogTree.root)).toContain("标记完成不会自动关闭会话");

    // 3) SpaceDetailView (via SpaceCockpitPanel): archived Space with stale agentStatus="running" marks doing task done directly.
    const archivedInbox = makeSampleInbox();
    archivedInbox.spaces[0]!.archived = true;
    archivedInbox.spaces[0]!.agentStatus = "running";
    harness.rpcCalls.length = 0;
    harness.rpcHandler = async (contract, input) => {
      if (contract.name === "project-notes.space.inbox") return archivedInbox;
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.projects") {
        return { projects: [{ id: "repo-1", name: "paseo-project-notes", path: "/repo", retired: false }] };
      }
      if (contract.name === "project-notes.design-library.list") return { designs: [] };
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string; operation: { id?: string } };
        return { board: { projectId: req.projectId, revision: 12, items: [] }, itemId: req.operation.id ?? ID_ROOT, replayed: false };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    };
    const cockpitTree = track(mountWithQuery(createElement(SpaceCockpitPanel, {
      theme,
      host: { id: "host-archived-cockpit", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      workspaceId: "ws-current",
      tab: { setTitle: vi.fn() },
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      openScreen: vi.fn(),
      services: {
        directory: { ready: () => true, get: () => undefined, list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined },
      },
    } as never)));
    await flush();
    await pressByTestId(cockpitTree.root, `cockpit-task-status-${ID_ROOT}`);
    await flush();
    expect(cockpitTree.root.findAll(node => node.props.testID === `cockpit-confirm-done-${ID_ROOT}`)).toHaveLength(0);
    const cockpitWrite = harness.rpcCalls.find(call => call.name === "project-notes.write");
    expect(cockpitWrite?.input).toMatchObject({
      operation: { type: "update", id: ID_ROOT, fields: { status: "done" } },
    });
  });

  it("UX #4: TaskCreateSheet spinoff persists sourceDesignRefs by merging taskIds without overwriting existing links and warns on partial failure", async () => {
    const SPINOFF_ID_OK = "00000000-0000-4000-8000-000000000101";
    const SPINOFF_ID_PARTIAL = "00000000-0000-4000-8000-000000000102";
    const poolsForSheet = POOLS.map((pool, order) => ({ ...pool, order }));

    // 1) Happy path: deduplicates sourceDesignRefs, preserves existing taskIds + noteId, and links both designs.
    let nextCreatedId = SPINOFF_ID_OK;
    let failBetaUpdate = false;
    harness.rpcCalls.length = 0;
    harness.rpcHandler = async (contract, input) => {
      if (contract.name === "project-notes.launch-options") return { projects: [], project: null, providers: [], agents: [] };
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string };
        return { board: { projectId: req.projectId, revision: 20, items: [] }, itemId: nextCreatedId, replayed: false };
      }
      if (contract.name === "project-notes.design-library.list") {
        return {
          designs: [
            {
              key: "dsn-1",
              slug: "alpha",
              title: "Alpha 架构稿",
              commit: "111",
              createdAt: "2026-12-25T10:00:00.000Z",
              archived: false,
              artboards: [],
              artboardRefs: [],
              noteId: ID_ROOT,
              taskIds: [ID_ROOT, ID_SIBLING],
            },
            {
              key: "dsn-2",
              slug: "beta",
              title: "Beta 交互稿",
              commit: "222",
              createdAt: "2026-12-25T10:00:00.000Z",
              archived: false,
              artboards: [],
              artboardRefs: [],
              noteId: ID_CHILD,
            },
          ],
        };
      }
      if (contract.name === "project-notes.design-library.update-meta") {
        const req = input as { key: string; slug: string; taskIds?: string[] };
        if (failBetaUpdate && req.slug === "beta") throw new Error("meta write failed");
        return { key: req.key, slug: req.slug, taskIds: req.taskIds ?? [] };
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    };

    const onCreatedOk = vi.fn();
    const onCloseOk = vi.fn();
    const okTree = track(mountWithQuery(createElement(TaskCreateSheet, {
      open: true,
      onClose: onCloseOk,
      theme,
      hostId: "host-spinoff-ok",
      compact: false,
      pools: poolsForSheet,
      repos: [{ id: "repo-1", name: "paseo-project-notes" }],
      mode: "spinoff",
      initialDraft: {
        title: "摘出的独立任务",
        body: "人工正文",
        poolId: "pool-core",
        repoId: "repo-1",
        parentId: ID_ROOT,
        parentTitle: "顶层需求：重构工作区闭环",
        sourceDesignRefs: ["dsn-1/alpha", "dsn-1/alpha", "design:dsn-2/beta"],
      },
      onCreated: onCreatedOk,
    })));
    await flush();

    await pressByLabel(okTree.root, "创建");
    await flush(10);

    const listCalls = harness.rpcCalls.filter(call => call.name === "project-notes.design-library.list");
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0]!.input).toEqual({ filter: "designs", includeComments: false });

    const metaCalls = harness.rpcCalls.filter(call => call.name === "project-notes.design-library.update-meta");
    expect(metaCalls).toHaveLength(2);
    expect(metaCalls[0]!.input).toEqual({
      key: "dsn-1",
      slug: "alpha",
      taskIds: [ID_ROOT, ID_SIBLING, SPINOFF_ID_OK],
    });
    expect(metaCalls[1]!.input).toEqual({
      key: "dsn-2",
      slug: "beta",
      taskIds: [ID_CHILD, SPINOFF_ID_OK],
    });
    expect(onCreatedOk).toHaveBeenCalledWith({ itemId: SPINOFF_ID_OK, projectId: "__inbox__" });
    expect(onCloseOk).toHaveBeenCalledTimes(1);
    expect(harness.toastShow).toHaveBeenCalledWith("已摘出为独立任务", { variant: "success" });

    // 2) Partial failure: task creation still completes and surfaces warning toast without throwing.
    harness.rpcCalls.length = 0;
    harness.toastShow.mockReset();
    nextCreatedId = SPINOFF_ID_PARTIAL;
    failBetaUpdate = true;
    const onCreatedPartial = vi.fn();
    const onClosePartial = vi.fn();
    const partialTree = track(mountWithQuery(createElement(TaskCreateSheet, {
      open: true,
      onClose: onClosePartial,
      theme,
      hostId: "host-spinoff-partial",
      compact: false,
      pools: poolsForSheet,
      repos: [{ id: "repo-1", name: "paseo-project-notes" }],
      mode: "spinoff",
      initialDraft: {
        title: "部分同步失败的摘出任务",
        body: "人工正文",
        poolId: "pool-core",
        repoId: "repo-1",
        sourceDesignRefs: ["dsn-1/alpha", "dsn-2/beta"],
      },
      onCreated: onCreatedPartial,
    })));
    await flush();

    await pressByLabel(partialTree.root, "创建");
    await flush(10);

    expect(onCreatedPartial).toHaveBeenCalledWith({ itemId: SPINOFF_ID_PARTIAL, projectId: "__inbox__" });
    expect(onClosePartial).toHaveBeenCalledTimes(1);
    expect(harness.toastShow).toHaveBeenCalledWith(t("cockpit.spinoffDesignLinkPartialFail"), { variant: "warning" });
  });

  it("UX #6: TaskDialog loads summary allItems in edit mode to enable parent picker, avoids duplicate subtask reparent button, and supports subtask promote/demote", async () => {
    const allBoardItems = toBoardItems(makeSampleTasks());
    const rootItem = allBoardItems.find(item => item.id === ID_ROOT)!;
    const childItem = allBoardItems.find(item => item.id === ID_CHILD)!;
    const siblingItem = allBoardItems.find(item => item.id === ID_SIBLING)!;
    const subA: BoardItem = {
      ...childItem,
      id: "00000000-0000-4000-8000-000000000201",
      parentId: ID_CHILD,
      title: "子步骤 A",
      status: "doing",
      revision: 1,
    };
    const subB: BoardItem = {
      ...childItem,
      id: "00000000-0000-4000-8000-000000000202",
      parentId: ID_CHILD,
      title: "子步骤 B",
      status: "todo",
      revision: 2,
    };

    const calls: Array<{ name: string; input: unknown }> = [];
    const rpc = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      calls.push({ name: contract.name, input });
      if (contract.name === "project-notes.task-context") {
        return {
          task: childItem,
          ancestors: [rootItem],
          descendants: [subA, subB],
          linkedSpaces: [],
          linkedDesigns: [],
          summaries: [],
        };
      }
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: POOLS };
      if (contract.name === "project-notes.projects") return { projects: [{ id: "repo-1", name: "paseo-project-notes", path: "/repo", retired: false }] };
      if (contract.name === "project-notes.dashboard") {
        return {
          unchanged: false,
          projects: [],
          boards: [{ projectId: "__inbox__", revision: 5, items: [rootItem, childItem, siblingItem, subA, subB] }],
        };
      }
      if (contract.name === "project-notes.write") {
        const req = input as { projectId: string; operation: { id: string; fields: Partial<BoardItem> } };
        const base = [rootItem, childItem, siblingItem, subA, subB].find(e => e.id === req.operation.id) ?? childItem;
        const updated = { ...base, ...req.operation.fields, revision: base.revision + 1 };
        return { board: { projectId: req.projectId, revision: 6, items: [updated] }, item: updated, itemId: req.operation.id, replayed: false };
      }
      return {};
    });

    const dialogTree = track(mountWithQuery(createElement(TaskDialog, {
      theme,
      host: { id: "host-dialog-ux6", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      itemId: ID_CHILD,
      rpc: rpc as never,
    })));
    await flush(8);

    // Subtask in TaskDialog renders exactly ONE reparent trigger (top bar) and zero duplicate breadcrumb reparent button.
    expect(dialogTree.root.findAll(node => String(node.type) === "Pressable" && node.props.testID === "task-dialog-set-parent")).toHaveLength(1);
    expect(dialogTree.root.findAll(node => String(node.type) === "Pressable" && node.props.testID === "detail-breadcrumb-reparent")).toHaveLength(0);

    // Subtask rows support Demote (subB under subA) and Promote (subA up under rootItem).
    await pressByLabel(dialogTree.root, "降级为子任务");
    await flush(6);
    expect(calls.some(call =>
      call.name === "project-notes.write"
      && (call.input as { operation: { id: string; fields: { parentId?: string | null } } }).operation.id === subB.id
      && (call.input as { operation: { id: string; fields: { parentId?: string | null } } }).operation.fields.parentId === subA.id,
    )).toBe(true);

    await pressByLabel(dialogTree.root, "升级一层", 0);
    await flush(6);
    expect(calls.some(call =>
      call.name === "project-notes.write"
      && (call.input as { operation: { id: string; fields: { parentId?: string | null } } }).operation.id === subA.id
      && (call.input as { operation: { id: string; fields: { parentId?: string | null } } }).operation.fields.parentId === ID_ROOT,
    )).toBe(true);

    // Enter edit mode -> loads summary dashboard (includeTrash: false) so EditorForm's parent picker is enabled and interactive.
    await pressByTestId(dialogTree.root, "task-dialog-edit");
    await flush(8);

    expect(calls.some(call =>
      call.name === "project-notes.dashboard"
      && JSON.stringify(call.input) === JSON.stringify({ projection: "summary", includeTrash: false }),
    )).toBe(true);

    const parentTrigger = dialogTree.root.findByProps({ testID: "editor-parent-picker-trigger" });
    expect(parentTrigger.props.disabled).toBe(false);

    await act(async () => { parentTrigger.props.onPress(); });
    await flush(4);
    await pressByLabel(dialogTree.root, siblingItem.title);
    await flush(4);
    await pressByTestId(dialogTree.root, "task-dialog-edit-save");
    await flush(8);

    expect(calls.some(call =>
      call.name === "project-notes.write"
      && (call.input as { operation: { id: string; fields: { parentId?: string | null } } }).operation.id === ID_CHILD
      && (call.input as { operation: { id: string; fields: { parentId?: string | null } } }).operation.fields.parentId === ID_SIBLING,
    )).toBe(true);
  });

  it("TaskCreateSheet blocks same-tick double-click on handleSave via synchronous submittingRef and releases the lock on retry", async () => {
    const CREATED_ID = "00000000-0000-4000-8000-000000000301";
    const poolsForSheet = POOLS.map((pool, order) => ({ ...pool, order }));
    let resolveWrite!: (value: unknown) => void;
    let rejectWrite!: (reason: Error) => void;
    harness.rpcCalls.length = 0;
    harness.rpcHandler = async (contract) => {
      if (contract.name === "project-notes.launch-options") return { projects: [], project: null, providers: [], agents: [] };
      if (contract.name === "project-notes.write") {
        return new Promise((resolve, reject) => {
          resolveWrite = resolve;
          rejectWrite = reject;
        });
      }
      throw new Error(`unexpected RPC: ${contract.name}`);
    };

    const onCreated = vi.fn();
    const onClose = vi.fn();
    const tree = track(mountWithQuery(createElement(TaskCreateSheet, {
      open: true,
      onClose,
      theme,
      hostId: "host-create-double-click",
      compact: false,
      pools: poolsForSheet,
      repos: [{ id: "repo-1", name: "paseo-project-notes" }],
      mode: "create",
      initialDraft: {
        title: "防双击并发新建任务",
        body: "测试正文",
        poolId: "pool-core",
        repoId: "repo-1",
      },
      onCreated,
    })));
    await flush();

    // Fire two synchronous clicks in the same tick before React flushes `busy`.
    const createBtn = tree.root.findAll(node => String(node.type) === "Pressable" && node.props.accessibilityLabel === "创建").at(-1)!;
    await act(async () => {
      createBtn.props.onPress();
      createBtn.props.onPress();
      await Promise.resolve();
    });
    await flush(6);

    const firstWrites = harness.rpcCalls.filter(call => call.name === "project-notes.write");
    expect(firstWrites).toHaveLength(1);
    expect((firstWrites[0]!.input as { operation?: { type?: string } }).operation?.type).toBe("create");

    // Failure resets submittingRef so the user can retry cleanly (still guarded against same-tick double-click).
    await act(async () => {
      rejectWrite(new Error("网络超时"));
      await Promise.resolve();
    });
    await flush(6);
    expect(onCreated).not.toHaveBeenCalled();

    const retryBtn = tree.root.findAll(node => String(node.type) === "Pressable" && node.props.accessibilityLabel === "创建").at(-1)!;
    await act(async () => {
      retryBtn.props.onPress();
      retryBtn.props.onPress();
      await Promise.resolve();
    });
    await flush(6);

    expect(harness.rpcCalls.filter(call => call.name === "project-notes.write")).toHaveLength(2);

    await act(async () => {
      resolveWrite({ board: { projectId: "__inbox__", revision: 21, items: [] }, itemId: CREATED_ID, replayed: false });
      await Promise.resolve();
    });
    await flush(8);
    expect(onCreated).toHaveBeenCalledWith({ itemId: CREATED_ID, projectId: "__inbox__" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
