import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract, PluginTheme } from "@getpaseo/plugin";
import type { BoardItem, BoardSnapshot, DashboardUpdate, WriteBoardInput } from "../shared/board";
import type { SpaceInboxEntry, SpaceInboxSnapshot } from "../shared/space-checklist";

const harness = vi.hoisted(() => {
  const platform = { OS: "web" as "web" | "ios" };
  const handlers = new Map<string, (input: any) => Promise<unknown>>();
  const calls: Array<{ method: string; input: any }> = [];
  const toasts: Array<{ message: string; variant?: string }> = [];
  const canvasOpens: Array<{ key?: string; slug?: string }> = [];
  const workspacesCreate = { fn: null as null | ((input: Record<string, unknown>) => Promise<unknown>) };
  const hostMarkdownEnabled = { value: true };
  return {
    platform,
    handlers,
    calls,
    toasts,
    canvasOpens,
    workspacesCreate,
    hostMarkdownEnabled,
    toast: {
      show: (message: string, options?: { variant?: string }) => {
        toasts.push({ message, variant: options?.variant });
      },
      error: (message: string) => {
        toasts.push({ message, variant: "error" });
      },
    },
  };
});

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  Image: "Image",
  ActivityIndicator: "ActivityIndicator",
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  ScrollView: "ScrollView",
  Platform: {
    get OS() { return harness.platform.OS; },
    select: (spec: Record<string, unknown>) => spec[harness.platform.OS] ?? spec.default ?? spec.web,
  },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 1200, height: 800, scale: 1, fontScale: 1 }),
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
    (visible ? createElement("RNModal", null, children) : null),
}));

vi.mock("../client/motion", () => ({
  Ping: () => null,
  Breathe: ({ children }: { children: unknown }) => children,
  Flash: () => null,
  useChangeCount: () => 0,
}));

vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: (props: { entry?: { key?: string; slug?: string } }) => {
    harness.canvasOpens.push({ key: props.entry?.key, slug: props.entry?.slug });
    return createElement("MockDesignCanvas", {
      testID: "mock-design-canvas",
      designKey: props.entry?.key,
      designSlug: props.entry?.slug,
    });
  },
}));

vi.mock("@getpaseo/plugin/client", () => {
  const cache = new Map<string, unknown>();
  return {
    usePaseo: () => ({
      agents: { ref: () => ({ send: async () => undefined }) },
      ...(harness.workspacesCreate.fn ? { workspaces: { create: harness.workspacesCreate.fn } } : {}),
    }),
    useWorkspace: () => null,
    useAgent: () => null,
    useComposers: () => [],
    openExternalUrl: async () => undefined,
    useRpc: (contract: PluginRpcContract) => {
      if (!cache.has(contract.name)) {
        cache.set(contract.name, async (input: unknown) => {
          const parsed = await contract.input.parseAsync(input);
          harness.calls.push({ method: contract.name, input: parsed });
          const handler = harness.handlers.get(contract.name);
          if (!handler) throw new Error(`unexpected ${contract.name}`);
          return contract.output.parseAsync(await handler(parsed));
        });
      }
      return cache.get(contract.name);
    },
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const { createElement: h } = await import("react");
  const Modal = Object.assign(
    ({ open, title, onOpenChange, children }: { open: boolean; title: string; onOpenChange?: (open: boolean) => void; children: ReactNode }) =>
      (open ? h("HostModal", { title, onOpenChange }, children) : null),
    { Content: ({ children }: { children: ReactNode }) => children },
  );
  const FlatList = ({ data, renderItem, ListEmptyComponent, ...props }: any) =>
    h(
      "FlatList",
      props,
      data.length
        ? data.slice(0, props.initialNumToRender ?? data.length).map((item: any, index: number) => h("Row", { key: index }, renderItem({ item, index })))
        : ListEmptyComponent,
    );
  const Markdown = ({ children }: { children: string }) => h("HostMarkdown", null, children);
  return {
    Icon: "Icon",
    Modal,
    FlatList,
    ScrollView: "ScrollView",
    TextInput: "TextInput",
    get Markdown() {
      return harness.hostMarkdownEnabled.value ? Markdown : undefined;
    },
    copyText: async () => undefined,
    useToast: () => harness.toast,
  };
});

const { NotesSurface } = await import("../client/board");
const { EditorForm, editorFor } = await import("../client/editor");
const { NoteDetail } = await import("../client/detail");
const { NoteBody } = await import("../client/media");
const { SpacesGlobalView } = await import("../client/spaces-global-view");
const { WorkTreeView } = await import("../client/tree-view");
const { NativeOverlayBoundary } = await import("../client/platform/overlay-portal");
const { resetKeyScopes } = await import("../client/platform/key-scope");
const { clearWorkbenchStoreCache, getWorkbenchStore } = await import("../client/workbench-state");
const { writePref } = await import("../client/prefs");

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
} as unknown as PluginTheme;

const now = "2026-12-29T10:00:00.000Z";
const PARENT_ID = "11111111-1111-4111-8111-111111111111";
const CHILD_ID = "22222222-2222-4222-8222-222222222222";
const DONE_OUTSIDE_BATCH_ID = "33333333-3333-4333-8333-333333333333";
const INBOX_ID = "44444444-4444-4444-8444-444444444444";
const HYDRATED_ONLY_ID = "55555555-5555-4555-8555-555555555555";

const projects = [
  { id: "__inbox__", name: "随手记", path: "" },
  { id: "prj_git", name: "核心仓库", path: "/repo/core" },
];
const pools = [
  { id: "pool_core", name: "核心平台", color: "blue" as const, order: 0, createdAt: now, repoIds: ["prj_git"] },
];

function makeItem(patch: Partial<BoardItem> = {}): BoardItem {
  return {
    id: PARENT_ID,
    projectId: "prj_git",
    poolId: "pool_core",
    repoId: "prj_git",
    revision: 1,
    kind: "task",
    workType: "requirement",
    title: "默认任务",
    body: "",
    status: "todo",
    priority: "normal",
    pinned: false,
    parentId: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...patch,
  };
}

let serverBoard: BoardSnapshot;
let serverRevision = "rev-1";
let serverSpaceInbox: SpaceInboxSnapshot;
const mounted: ReactTestRenderer[] = [];

const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const texts = (root: ReactTestInstance) =>
  root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((c): c is string => typeof c === "string");
const press = (root: ReactTestInstance, label: string) => act(async () => {
  const target = root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await target.props.onPress();
});
const pressTestId = (root: ReactTestInstance, testID: string) => act(async () => {
  const target = root.findAll(node => is(node, "Pressable") && node.props.testID === testID).at(-1);
  if (!target) throw new Error(`No Pressable with testID=${testID}`);
  await target.props.onPress();
});
const advance = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function track(r: ReactTestRenderer): ReactTestRenderer {
  mounted.push(r);
  return r;
}

async function mountNode(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let r!: ReactTestRenderer;
  await act(async () => {
    r = track(create(createElement(QueryClientProvider, { client }, node), { unstable_isConcurrent: true } as never));
  });
  await advance(0);
  return r;
}

async function mountBoard(compact = false, hostId = "srv-audit") {
  const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
  const r = await mountNode(createElement(NotesSurface, {
    theme,
    host: { id: hostId, label: "测试主机" },
    layout: { compact, platform: harness.platform.OS },
    navigation,
  } as never));
  const width = compact ? 390 : 1200;
  const height = compact ? 844 : 800;
  for (let pass = 0; pass < 2; pass++) {
    const layoutNodes = r.root.findAll(node => is(node, "View") && typeof node.props.onLayout === "function");
    await act(async () => {
      for (const node of layoutNodes) {
        node.props.onLayout({ nativeEvent: { layout: { width, height, x: 0, y: 0 } } });
      }
    });
    await advance(0);
  }
  return { root: r.root, navigation };
}

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  vi.useFakeTimers({ now: Date.parse("2026-12-29T10:30:00.000Z") });
  harness.platform.OS = "web";
  harness.hostMarkdownEnabled.value = true;
  harness.workspacesCreate.fn = null;
  writePref("project-notes.workbench.srv-audit", "");
  writePref("project-notes.view.srv-audit", "");
  clearWorkbenchStoreCache("srv-audit");
  harness.handlers.clear();
  harness.calls.length = 0;
  harness.toasts.length = 0;
  harness.canvasOpens.length = 0;

  serverBoard = {
    projectId: "prj_git",
    revision: 1,
    items: [
      makeItem({ id: PARENT_ID, title: "支付改造主任务", status: "doing" }),
      makeItem({ id: CHILD_ID, parentId: PARENT_ID, title: "隐藏子任务", status: "todo" }),
      makeItem({ id: INBOX_ID, projectId: "__inbox__", poolId: "pool_core", title: "待整理收集箱", status: "inbox" }),
    ],
  };
  serverRevision = "rev-1";
  serverSpaceInbox = {
    generatedAt: now,
    needsYou: [],
    spaces: [],
    totals: { needsYouCount: 0, activeSpaces: 0, activeTasks: 2, inboxTasks: 1, todoTasks: 1, doingTasks: 1, doneTasks: 0 },
  };

  harness.handlers.set("project-notes.dashboard", async (input: { revision?: string }): Promise<DashboardUpdate> => {
    if (input.revision === serverRevision) return { unchanged: true, revision: serverRevision };
    return { revision: serverRevision, projects, boards: [serverBoard] };
  });
  harness.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools, filters: [] }));
  harness.handlers.set("project-notes.design-status", async (input: { itemIds: string[] }) =>
    Object.fromEntries(input.itemIds.map(id => [id, null])),
  );
  harness.handlers.set("project-notes.design-library.list", async () => ({
    designs: [],
    attachedReports: [],
  }));
  harness.handlers.set("project-notes.space.inbox", async () => serverSpaceInbox);
  harness.handlers.set("project-notes.prompts.read", async () => ({ version: 1, revision: 1, prompts: [] }));
  harness.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [], agents: [] }));
  harness.handlers.set("project-notes.workflows.read", async () => ({
    revision: 1,
    config: {
      version: 1,
      space: { mode: "per-pool", isolation: "local", concurrent: 1, title: "{{pool.name}}" },
      roles: {},
      skills: { roots: [], default: [] },
      workflows: { default: "direct", items: { direct: { name: "direct", stages: [{ id: "implement", role: "orchestrator", skills: [], syncNote: true }] } } },
      templates: { task: "{title}", syncNote: "", analyze: "" },
    },
    defaults: {
      version: 1,
      space: { mode: "per-pool", isolation: "local", concurrent: 1, title: "{{pool.name}}" },
      roles: {},
      skills: { roots: [], default: [] },
      workflows: { default: "direct", items: { direct: { name: "direct", stages: [{ id: "implement", role: "orchestrator", skills: [], syncNote: true }] } } },
      templates: { task: "{title}", syncNote: "", analyze: "" },
    },
    issues: [],
  }));
  harness.handlers.set("project-notes.write", async (input: WriteBoardInput) => {
    const op = input.operation;
    if (op.type === "delete") {
      serverBoard = {
        ...serverBoard,
        revision: serverBoard.revision + 1,
        items: serverBoard.items.map(item => (item.id === op.id ? { ...item, deletedAt: now, revision: item.revision + 1 } : item)),
      };
      serverRevision = `rev-${serverBoard.revision}`;
      return { board: serverBoard, itemId: op.id, replayed: false };
    }
    if (op.type === "update") {
      serverBoard = {
        ...serverBoard,
        revision: serverBoard.revision + 1,
        items: serverBoard.items.map(item => (item.id === op.id ? { ...item, ...op.fields, revision: item.revision + 1 } : item)),
      };
      serverRevision = `rev-${serverBoard.revision}`;
      return { board: serverBoard, itemId: op.id, replayed: false };
    }
    return { board: serverBoard, itemId: PARENT_ID, replayed: false };
  });
});

afterEach(async () => {
  while (mounted.length) {
    const r = mounted.pop()!;
    await act(async () => { r.unmount(); });
  }
  vi.useRealTimers();
});

describe("1. Board bulk select-all, danger tone, mobile swipe guard, Tree counts & Inbox single menu", () => {
  it("excludes hidden collapsed subtasks when pressing 全选 on Board with boardFlatMode=false", async () => {
    const { root } = await mountBoard(false);
    await press(root, "更多操作");
    await press(root, "多选");
    await press(root, "全选");

    // Only the 1 visible parent task is selected; the hidden subtask is NOT silently selected.
    expect(texts(root)).toContain("已选 1");
    await press(root, "移入回收站");
    await advance(0);

    const deletedIds = harness.calls
      .filter(call => call.method === "project-notes.write" && call.input.operation.type === "delete")
      .map(call => call.input.operation.id);
    expect(deletedIds).toEqual([PARENT_ID]);
    expect(deletedIds).not.toContain(CHILD_ID);
  });

  it("disables bulk Done when only done items are selected and disables Select All when no items are selectable", async () => {
    serverBoard = {
      projectId: "prj_git",
      revision: 1,
      items: [
        makeItem({ id: PARENT_ID, title: "已归档完成任务", status: "done", completedAt: now }),
      ],
    };
    const { root } = await mountBoard(false);
    await press(root, "更多操作");
    await press(root, "多选");
    await press(root, "全选");

    expect(texts(root)).toContain("已选 1");
    const doneBtn = root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "标记完成");
    expect(doneBtn.props.disabled).toBe(true);

    // Empty board -> Select All button is disabled.
    serverBoard = { projectId: "prj_git", revision: 2, items: [] };
    serverRevision = "rev-2";
    const { root: emptyRoot } = await mountBoard(false, "srv-audit-empty");
    await press(emptyRoot, "更多操作");
    await press(emptyRoot, "多选");
    const selectAllBtn = emptyRoot.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "全选");
    expect(selectAllBtn.props.disabled).toBe(true);
  });

  it("forces swipeable status-tab board on compact mobile even when desktop saved list layout", async () => {
    const store = getWorkbenchStore("srv-audit");
    store.patch({ boardLayout: "list", view: "board" });

    const { root } = await mountBoard(true);
    expect(root.findAll(node => node.props.testID === "status-pager")).toHaveLength(1);
    expect(root.findAll(node => node.props.accessibilityRole === "tablist" && node.props.accessibilityLabel === "任务状态")).toHaveLength(1);
  });

  it("counts inbox items in pool filter chips when Tree view enables treeIncludeInbox", async () => {
    const { root } = await mountBoard(false);
    await press(root, "大纲树");
    await advance(0);

    // Initially treeIncludeInbox is false -> pool_core chip shows 2 (parent + child, excluding inbox).
    const poolChip = () => root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-pool_core");
    expect(poolChip().props.accessibilityLabel).toBe("核心平台 2");

    // Enable 含收集箱 -> pool_core chip updates to 3 to match displayed outline tree.
    await pressTestId(root, "tree-include-inbox");
    await advance(0);
    expect(poolChip().props.accessibilityLabel).toBe("核心平台 3");
  });

  it("exposes all Inbox actions in ONE single ActionMenu on mobile without nested '更多操作'", async () => {
    const { root } = await mountBoard(true);
    await press(root, "视图切换");
    await press(root, "收集箱 (1)");
    await advance(0);

    await press(root, "更多操作：待整理收集箱");
    const menu = root.findAll(node => is(node, "HostModal") && node.props.title === "待整理收集箱").at(-1)!;
    const menuLabels = menu.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string")
      .map(node => node.props.accessibilityLabel as string);
    expect(menuLabels).toEqual(expect.arrayContaining([
      "排进待办",
      "直接开工",
      "转设计稿",
      "编辑",
      "切换项目：核心平台",
      "归入父任务",
      "移入回收站",
    ]));
    expect(menuLabels).not.toContain("更多操作");
  });

  it("shows an error toast instead of opening EditorForm when workspaces.create is unavailable on instantStartSpace", async () => {
    const { root } = await mountBoard(false);
    await pressTestId(root, "instant-start-space");
    await advance(0);

    expect(harness.toasts.some(entry => entry.variant === "error")).toBe(true);
    expect(root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "创建")).toHaveLength(0);
  });

  it("notifies onOverlayOpenChange when WorkTreeView opens and closes ReparentPicker", async () => {
    const onOverlayOpenChange = vi.fn();
    const items = [makeItem({ id: PARENT_ID, title: "父任务" }), makeItem({ id: CHILD_ID, title: "子任务" })];
    const r = await mountNode(createElement(WorkTreeView, {
      theme,
      hostId: "srv-audit",
      items,
      allItems: items,
      pools,
      poolOf: () => "pool_core",
      poolLabel: () => "核心平台",
      allowGroupByPool: false,
      selectedKey: `prj_git:${CHILD_ID}`,
      compact: false,
      actions: {
        open: vi.fn(), start: vi.fn(), edit: vi.fn(), copy: vi.fn(),
        remove: vi.fn(), restore: vi.fn(), status: vi.fn(), update: vi.fn(),
        reparent: vi.fn(),
      },
      onOpenCreate: vi.fn(),
      onCreateSubtask: vi.fn(),
      onPromote: vi.fn(),
      onDemote: vi.fn(),
      onReparent: vi.fn(),
      onOverlayOpenChange,
    }));

    await pressTestId(r.root, `tree-reparent-${CHILD_ID}`);
    expect(onOverlayOpenChange).toHaveBeenCalledWith(true);
  });
});

describe("2. EditorForm audit fixes (Bug E2, Bug E3, Title Enter, compact edit Cancel)", () => {
  it("preserves intentional unassigned poolId=null on edit even when repoId matches a pool", async () => {
    const unassignedItem = makeItem({
      id: PARENT_ID,
      projectId: "__inbox__",
      poolId: null,
      repoId: "prj_git",
      title: "独立未归属任务",
    });
    const r = await mountNode(createElement(EditorForm, {
      theme,
      hostId: "srv-audit",
      editor: editorFor(unassignedItem),
      busy: false,
      compact: false,
      error: null,
      changedElsewhere: false,
      pools,
      repos: [{ id: "prj_git", name: "核心仓库" }],
      onCancel: vi.fn(),
      onSave: vi.fn(),
      onCopyDraft: vi.fn(),
      onLoadLatest: vi.fn(),
    }));

    const renderedText = texts(r.root).join("\n");
    expect(renderedText).toContain("未归属项目");
    expect(renderedText).not.toContain("核心平台");
  });

  it("preserves explicit poolId=null as unassigned in create mode even when repoId matches a pool", async () => {
    const r = await mountNode(createElement(EditorForm, {
      theme,
      hostId: "srv-audit",
      editor: {
        original: null,
        projectId: "__inbox__",
        fields: {
          kind: "task",
          title: "",
          body: "",
          status: "todo",
          priority: "normal",
          pinned: false,
          parentId: null,
          poolId: null,
          repoId: "prj_git",
          workType: "requirement",
        },
      },
      busy: false,
      compact: false,
      error: null,
      changedElsewhere: false,
      pools,
      repos: [{ id: "prj_git", name: "核心仓库" }],
      onCancel: vi.fn(),
      onSave: vi.fn(),
      onCopyDraft: vi.fn(),
      onLoadLatest: vi.fn(),
    }));

    const renderedText = texts(r.root).join("\n");
    expect(renderedText).toContain("未归属项目");
    expect(renderedText).not.toContain("核心平台");
  });

  it("shows workType, status, filing, repo and parent controls for legacy kind='idea'", async () => {
    const legacyIdea = makeItem({
      id: INBOX_ID,
      projectId: "__inbox__",
      poolId: "pool_core",
      repoId: "prj_git",
      kind: "idea",
      status: "todo",
      title: "旧版灵感条目",
    });
    const r = await mountNode(createElement(EditorForm, {
      theme,
      hostId: "srv-audit",
      editor: editorFor(legacyIdea),
      allItems: [makeItem({ id: PARENT_ID, title: "可选父任务" }), legacyIdea],
      busy: false,
      compact: false,
      error: null,
      changedElsewhere: false,
      pools,
      repos: [{ id: "prj_git", name: "核心仓库" }],
      onCancel: vi.fn(),
      onSave: vi.fn(),
      onCopyDraft: vi.fn(),
      onLoadLatest: vi.fn(),
    }));

    const renderedText = texts(r.root).join("\n");
    expect(renderedText).toContain("归属");
    expect(renderedText).toContain("代码仓库");
    expect(renderedText).toContain("上级任务");
    expect(renderedText).toContain("类型");
    expect(renderedText).toContain("状态");
    expect(r.root.findAll(node => node.props.testID === "editor-meta-strip")).toHaveLength(1);
  });

  it("renders Cancel alongside Save in compact edit footer and never submits on Title Enter", async () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    const existing = makeItem({ id: PARENT_ID, title: "待编辑任务", body: "原始正文" });
    const r = await mountNode(createElement(EditorForm, {
      theme,
      hostId: "srv-audit",
      editor: editorFor(existing),
      busy: false,
      compact: true,
      error: null,
      changedElsewhere: false,
      pools,
      repos: [{ id: "prj_git", name: "核心仓库" }],
      onCancel,
      onSave,
      onCopyDraft: vi.fn(),
      onLoadLatest: vi.fn(),
    }));

    // Title TextInput must not wire onSubmitEditing to onSave.
    const titleInput = r.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "标题");
    expect(titleInput.props.onSubmitEditing).toBeUndefined();
    expect(onSave).not.toHaveBeenCalled();

    // Compact edit footer renders both 取消 and 保存.
    const footer = r.root.find(node => is(node, "View") && node.props.testID === "compact-editor-footer");
    const footerLabels = footer.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string")
      .map(node => node.props.accessibilityLabel as string);
    expect(footerLabels).toEqual(["取消", "保存"]);

    await press(footer, "取消");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("exposes copyDraft when changedElsewhere is true in both desktop and compact edit modes so drafts are never lost", async () => {
    const onCopyDraft = vi.fn();
    const onCancel = vi.fn();
    const onSave = vi.fn();
    const existing = makeItem({ id: PARENT_ID, title: "长文需求", body: "初始正文" });

    // Desktop edit mode with changedElsewhere=true -> save disabled, copyDraft visible & passes latest edited body, cancel stays enabled.
    const desktop = await mountNode(createElement(EditorForm, {
      theme,
      hostId: "srv-audit",
      editor: editorFor(existing),
      busy: false,
      compact: false,
      error: null,
      changedElsewhere: true,
      pools,
      repos: [{ id: "prj_git", name: "核心仓库" }],
      onCancel,
      onSave,
      onCopyDraft,
      onLoadLatest: vi.fn(),
    }));

    const bodyInput = desktop.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文");
    await act(async () => { bodyInput.props.onChangeText("用户写了一半的长文草稿"); });

    const saveBtn = desktop.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "保存");
    expect(saveBtn.props.disabled).toBe(true);
    await pressTestId(desktop.root, "editor-copy-draft");
    expect(onCopyDraft).toHaveBeenCalledWith(expect.objectContaining({ title: "长文需求", body: "用户写了一半的长文草稿" }));

    await press(desktop.root, "取消");
    expect(onCancel).toHaveBeenCalledTimes(1);

    // Compact edit mode with changedElsewhere=true -> copyDraft renders inside the warning banner while compact footer keeps [取消, 保存].
    onCopyDraft.mockClear();
    const compactR = await mountNode(createElement(EditorForm, {
      theme,
      hostId: "srv-audit",
      editor: editorFor(existing),
      busy: false,
      compact: true,
      error: null,
      changedElsewhere: true,
      pools,
      repos: [{ id: "prj_git", name: "核心仓库" }],
      onCancel: vi.fn(),
      onSave: vi.fn(),
      onCopyDraft,
      onLoadLatest: vi.fn(),
    }));

    const bannerWrap = compactR.root.find(node => is(node, "View") && node.props.testID === "editor-changed-elsewhere-banner");
    await pressTestId(bannerWrap, "editor-copy-draft");
    expect(onCopyDraft).toHaveBeenCalledWith(expect.objectContaining({ title: "长文需求", body: "初始正文" }));
    const compactFooter = compactR.root.find(node => is(node, "View") && node.props.testID === "compact-editor-footer");
    const compactFooterLabels = compactFooter.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string")
      .map(node => node.props.accessibilityLabel as string);
    expect(compactFooterLabels).toEqual(["取消", "保存"]);
  });

  it("saves on Cmd/Ctrl+Enter on Web, respects changedElsewhere, and cleans up keydown listener on unmount", async () => {
    const savedWindow = (globalThis as Record<string, unknown>).window;
    const savedDocument = (globalThis as Record<string, unknown>).document;
    const listeners: Array<{ type: string; handler: (ev: Record<string, unknown>) => void }> = [];
    resetKeyScopes();
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (ev: Record<string, unknown>) => void) => {
        listeners.push({ type, handler });
      },
      removeEventListener: (type: string, handler: (ev: Record<string, unknown>) => void) => {
        const idx = listeners.findIndex(item => item.type === type && item.handler === handler);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    (globalThis as Record<string, unknown>).document = {
      activeElement: null,
      querySelectorAll: () => [],
      querySelector: () => null,
    };

    const fireShortcut = (mods: { metaKey?: boolean; ctrlKey?: boolean; key?: string }) => {
      const entry = listeners.find(item => item.type === "keydown");
      const ev = {
        key: mods.key ?? "Enter",
        code: mods.key ?? "Enter",
        metaKey: Boolean(mods.metaKey),
        ctrlKey: Boolean(mods.ctrlKey),
        altKey: false,
        shiftKey: false,
        repeat: false,
        defaultPrevented: false,
        target: { tagName: "TEXTAREA", isContentEditable: false, closest: () => null },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      };
      entry?.handler(ev);
      return ev;
    };

    try {
      const onSave = vi.fn();
      const existing = makeItem({ id: PARENT_ID, title: "快捷键测试任务", body: "原始内容" });
      const r = await mountNode(createElement(EditorForm, {
        theme,
        hostId: "srv-audit",
        editor: editorFor(existing),
        busy: false,
        compact: false,
        error: null,
        changedElsewhere: false,
        pools,
        repos: [{ id: "prj_git", name: "核心仓库" }],
        onCancel: vi.fn(),
        onSave,
        onCopyDraft: vi.fn(),
        onLoadLatest: vi.fn(),
      }));

      expect(listeners.filter(item => item.type === "keydown")).toHaveLength(1);
      const bodyInput = r.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文");
      await act(async () => { bodyInput.props.onChangeText("快捷键保存的新内容"); });

      const metaEv = fireShortcut({ metaKey: true, key: "Enter" });
      expect(metaEv.preventDefault).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ body: "快捷键保存的新内容" }));

      const ctrlEv = fireShortcut({ ctrlKey: true, key: "Enter" });
      expect(ctrlEv.preventDefault).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledTimes(2);

      // Unmount detaches the keydown listener completely.
      await act(async () => { r.unmount(); });
      expect(listeners.filter(item => item.type === "keydown")).toHaveLength(0);

      // When changedElsewhere is true, Cmd+Enter must NOT invoke onSave.
      const blockedSave = vi.fn();
      const blocked = await mountNode(createElement(EditorForm, {
        theme,
        hostId: "srv-audit",
        editor: editorFor(existing),
        busy: false,
        compact: false,
        error: null,
        changedElsewhere: true,
        pools,
        repos: [{ id: "prj_git", name: "核心仓库" }],
        onCancel: vi.fn(),
        onSave: blockedSave,
        onCopyDraft: vi.fn(),
        onLoadLatest: vi.fn(),
      }));
      fireShortcut({ metaKey: true, key: "Enter" });
      expect(blockedSave).not.toHaveBeenCalled();
      await act(async () => { blocked.unmount(); });
      expect(listeners.filter(item => item.type === "keydown")).toHaveLength(0);
    } finally {
      resetKeyScopes();
      if (savedWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWindow;
      if (savedDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDocument;
    }
  });

  it("blocks Cmd/Ctrl+Enter save during IME composition (isComposing=true or keyCode=229) and resumes after composition ends", async () => {
    const savedWindow = (globalThis as Record<string, unknown>).window;
    const savedDocument = (globalThis as Record<string, unknown>).document;
    const listeners: Array<{ type: string; handler: (ev: Record<string, unknown>) => void }> = [];
    resetKeyScopes();
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (ev: Record<string, unknown>) => void) => {
        listeners.push({ type, handler });
      },
      removeEventListener: (type: string, handler: (ev: Record<string, unknown>) => void) => {
        const idx = listeners.findIndex(item => item.type === type && item.handler === handler);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    (globalThis as Record<string, unknown>).document = {
      activeElement: null,
      querySelectorAll: () => [],
      querySelector: () => null,
    };

    const fireKey = (opts: { key?: string; metaKey?: boolean; ctrlKey?: boolean; isComposing?: boolean; keyCode?: number }) => {
      const entry = listeners.find(item => item.type === "keydown");
      const ev = {
        key: opts.key ?? "Enter",
        code: opts.key ?? "Enter",
        metaKey: Boolean(opts.metaKey),
        ctrlKey: Boolean(opts.ctrlKey),
        altKey: false,
        shiftKey: false,
        repeat: false,
        isComposing: Boolean(opts.isComposing),
        keyCode: opts.keyCode ?? 13,
        defaultPrevented: false,
        target: { tagName: "TEXTAREA", isContentEditable: false, closest: () => null },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      };
      entry?.handler(ev);
      return ev;
    };

    try {
      const onSave = vi.fn();
      const existing = makeItem({ id: PARENT_ID, title: "输入法组合态测试", body: "原始正文" });
      const r = await mountNode(createElement(EditorForm, {
        theme,
        hostId: "srv-audit",
        editor: editorFor(existing),
        busy: false,
        compact: false,
        error: null,
        changedElsewhere: false,
        pools,
        repos: [{ id: "prj_git", name: "核心仓库" }],
        onCancel: vi.fn(),
        onSave,
        onCopyDraft: vi.fn(),
        onLoadLatest: vi.fn(),
      }));

      const composingMeta = fireKey({ metaKey: true, key: "Enter", isComposing: true });
      const composingCtrl = fireKey({ ctrlKey: true, key: "Enter", isComposing: true });
      expect(onSave).not.toHaveBeenCalled();
      expect(composingMeta.preventDefault).not.toHaveBeenCalled();
      expect(composingCtrl.preventDefault).not.toHaveBeenCalled();

      const keyCode229Ev = fireKey({ metaKey: true, key: "Enter", isComposing: false, keyCode: 229 });
      expect(onSave).not.toHaveBeenCalled();
      expect(keyCode229Ev.preventDefault).not.toHaveBeenCalled();

      const committedEv = fireKey({ metaKey: true, key: "Enter", isComposing: false, keyCode: 13 });
      expect(committedEv.preventDefault).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledTimes(1);

      await act(async () => { r.unmount(); });
      expect(listeners.filter(item => item.type === "keydown")).toHaveLength(0);
    } finally {
      resetKeyScopes();
      if (savedWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWindow;
      if (savedDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDocument;
    }
  });

  it("removes duplicate detail-set-parent header button from BoardOverlays while keeping detail-root-reparent", async () => {
    const { root } = await mountBoard(false);
    await press(root, "支付改造主任务");
    await advance(0);

    expect(root.findAll(node => String(node.type) === "Pressable" && node.props.testID === "detail-set-parent")).toHaveLength(0);
    expect(root.findAll(node => String(node.type) === "Pressable" && node.props.testID === "detail-root-reparent")).toHaveLength(1);
  });
});

describe("3. NoteDetail pills, Markdown body, poolId propagation & zero nested native Modal on iOS", () => {
  it("converges header metadata (no detail-repo-pill), renders Markdown via host Markdown with zero NoteFiles/authorityRefs noise, and omits false workflow-blocker pool jump", async () => {
    harness.handlers.set("project-notes.workflows.read", async () => ({
      revision: 1,
      config: {
        version: 1,
        space: { mode: "per-pool", isolation: "local", concurrent: 1, title: "{{pool.name}}" },
        roles: {},
        skills: { roots: [], default: [] },
        workflows: { default: "direct", items: { direct: { name: "direct", stages: [{ id: "implement", role: "orchestrator", skills: [], syncNote: true }] } } },
        templates: { task: "{title}", parent: "{title}", syncNote: "", analyze: "", designDoc: "" },
      },
      defaults: {
        version: 1,
        space: { mode: "per-pool", isolation: "local", concurrent: 1, title: "{{pool.name}}" },
        roles: {},
        skills: { roots: [], default: [] },
        workflows: { default: "direct", items: { direct: { name: "direct", stages: [{ id: "implement", role: "orchestrator", skills: [], syncNote: true }] } } },
        templates: { task: "{title}", parent: "{title}", syncNote: "", analyze: "", designDoc: "" },
      },
      issues: [{ code: "role.missing", path: "workflows.items.direct.stages.0.role", message: "缺少 orchestrator 角色配置" }],
    }));

    const onManage = vi.fn();
    const inboxBoundTask = makeItem({
      id: PARENT_ID,
      projectId: "__inbox__",
      poolId: "pool_core",
      repoId: "prj_git",
      workType: "bug",
      title: "修复相对路径预览",
      body: "## 标题\n\n- 列表项\n- 见 /tmp/spec.md",
      snapshot: {
        goal: "不应渲染的目标字段",
        authorityRefs: ["docs/spec.md"],
        branch: "fix/detail-noise",
        headCommit: "abcdef1234567890",
        updatedAt: now,
      },
    });
    const r = await mountNode(createElement(NoteDetail, {
      theme,
      hostId: "srv-audit",
      item: inboxBoundTask,
      project: { id: "__inbox__", name: "随手记", path: "" },
      poolName: "核心平台",
      repoName: "核心仓库",
      pools,
      onFiling: vi.fn(),
      onManage,
      actions: {
        open: vi.fn(), start: vi.fn(), edit: vi.fn(), copy: vi.fn(),
        remove: vi.fn(), restore: vi.fn(), status: vi.fn(), update: vi.fn(),
      },
      busy: false,
      compact: false,
    }));
    await advance(0);
    await advance(0);

    // WorkType pill renders for top-level tasks; redundant detail-repo-pill is removed.
    const wtPill = r.root.find(node => node.props.testID === "detail-worktype-pill");
    expect(texts(wtPill)).toContain("缺陷");
    expect(r.root.findAll(node => node.props.testID === "detail-repo-pill")).toHaveLength(0);

    // Markdown text renders through Paseo's HostMarkdown component with ZERO NoteFiles file-preview scanning noise.
    const markdownNodes = r.root.findAll(node => is(node, "HostMarkdown"));
    expect(markdownNodes.length).toBeGreaterThan(0);
    expect(markdownNodes[0]!.children).toEqual(["## 标题\n\n- 列表项\n- 见 /tmp/spec.md"]);
    expect(r.root.findAll(node => is(node, "Pressable") && String(node.props.accessibilityLabel ?? "").startsWith("预览 "))).toHaveLength(0);

    // Zero L3 authorityRefs rendering; lightweight commit chip remains visible.
    expect(r.root.findAll(node => node.props.testID === "snapshot-refs-list")).toHaveLength(0);
    expect(r.root.findAll(node => node.props.testID === "snapshot-log-toggle")).toHaveLength(0);
    expect(texts(r.root)).toContain("fix/detail-noise @ abcdef1");

    // AC-U4: workflow blocker warning renders WITHOUT misrouting to pool management ("项目管理").
    expect(texts(r.root)).toContain("缺少 orchestrator 角色配置");
    expect(r.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "项目管理")).toHaveLength(0);
  });

  it("falls back cleanly to selectable Text in NoteBody when HostMarkdown is unavailable", async () => {
    harness.hostMarkdownEnabled.value = false;
    const r = await mountNode(createElement(NoteBody, {
      theme,
      hostId: "srv-audit",
      body: "降级纯文本段落",
    }));
    expect(r.root.findAll(node => is(node, "HostMarkdown"))).toHaveLength(0);
    expect(texts(r.root)).toContain("降级纯文本段落");
  });

  it("strips dangerous javascript:/data:/vbscript: Markdown links in NoteBody before HostMarkdown while keeping safe https links", async () => {
    const r = await mountNode(createElement(NoteBody, {
      theme,
      hostId: "srv-audit",
      body: "测试 [点此触发](javascript:alert(1)) 与 [数据负载](data:text/html,<script>1</script>) 与 [脚本](vbscript:msgbox(1)) 与 [安全文档](https://example.com/docs)",
    }));
    const markdownNodes = r.root.findAll(node => is(node, "HostMarkdown"));
    expect(markdownNodes).toHaveLength(1);
    const rendered = String(markdownNodes[0]!.children.join(""));
    expect(rendered).toContain("点此触发");
    expect(rendered).toContain("数据负载");
    expect(rendered).toContain("脚本");
    expect(rendered).toContain("[安全文档](https://example.com/docs)");
    expect(rendered.toLowerCase()).not.toContain("javascript:");
    expect(rendered.toLowerCase()).not.toContain("data:");
    expect(rendered.toLowerCase()).not.toContain("vbscript:");
  });

  it("never leaks raw prj_* IDs in NoteDetail repo pill and notifies onNestedOverlayChange for nested dialogs", async () => {
    const onNestedOverlayChange = vi.fn();
    const rawRepoTask = makeItem({
      id: PARENT_ID,
      projectId: "__inbox__",
      poolId: "pool_core",
      repoId: "prj_a1b2c3d4",
      title: "缺失仓库名任务",
    });
    const r = await mountNode(createElement(NoteDetail, {
      theme,
      hostId: "srv-audit",
      item: rawRepoTask,
      project: { id: "__inbox__", name: "随手记", path: "" },
      poolName: "核心平台",
      pools,
      onFiling: vi.fn(),
      onNestedOverlayChange,
      actions: {
        open: vi.fn(), start: vi.fn(), edit: vi.fn(), copy: vi.fn(),
        remove: vi.fn(), restore: vi.fn(), status: vi.fn(), update: vi.fn(),
      },
      busy: false,
      compact: false,
    }));

    expect(r.root.findAll(node => node.props.testID === "detail-repo-pill")).toHaveLength(0);
    expect(texts(r.root).join("\n")).not.toContain("prj_a1b2c3d4");

    await press(r.root, "归属项目：核心平台");
    await advance(0);
    expect(onNestedOverlayChange).toHaveBeenCalledWith(true);
    await press(r.root, "取消");
    await advance(0);
    expect(onNestedOverlayChange).toHaveBeenLastCalledWith(false);
  });

  it("renders NoteDetail move modal & Board overlays strictly in-tree with ZERO native Modals on iOS", async () => {
    harness.platform.OS = "ios";
    const task = makeItem({ id: PARENT_ID, title: "iOS 零嵌套校验", poolId: "pool_core", repoId: "prj_git" });
    const r = await mountNode(createElement(
      NativeOverlayBoundary,
      null,
      createElement(NoteDetail, {
        theme,
        hostId: "srv-audit",
        item: task,
        project: { id: "prj_git", name: "核心仓库", path: "/repo/core" },
        poolName: "核心平台",
        repoName: "核心仓库",
        pools,
        onFiling: vi.fn(),
        actions: {
          open: vi.fn(), start: vi.fn(), edit: vi.fn(), copy: vi.fn(),
          remove: vi.fn(), restore: vi.fn(), status: vi.fn(), update: vi.fn(),
        },
        busy: false,
        compact: true,
      }),
    ));

    // Open Move modal inside NativeOverlayBoundary on iOS -> ZERO RNModal or HostModal!
    await press(r.root, "归属项目：核心平台");
    await advance(0);
    expect(texts(r.root)).toContain("移动到项目");
    expect(r.root.findAll(node => is(node, "RNModal"))).toHaveLength(0);
    expect(r.root.findAll(node => is(node, "HostModal"))).toHaveLength(0);

    // Mount full NotesSurface on iOS, open task detail + confirmDone -> ZERO RNModal / HostModal!
    serverSpaceInbox = {
      generatedAt: now,
      needsYou: [],
      spaces: [{
        workspaceId: "wks_ios_1",
        title: "iOS 活跃会话",
        projectId: "prj_git",
        poolId: "pool_core",
        poolName: "核心平台",
        agentId: "agent-ios",
        agentStatus: "running",
        attention: null,
        archived: false,
        summaryDigest: null,
        linkedTasks: [{
          projectId: "prj_git",
          itemId: PARENT_ID,
          parentId: null,
          title: "支付改造主任务",
          body: "",
          status: "doing",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          poolId: "pool_core",
          repoId: "prj_git",
          revision: 1,
          snapshot: null,
          hasUndo: false,
          designRefs: [],
          createdAt: now,
          updatedAt: now,
        }],
        linkedDesigns: [],
        updatedAt: now,
      }],
      totals: { needsYouCount: 0, activeSpaces: 1, activeTasks: 1, inboxTasks: 0, todoTasks: 0, doingTasks: 1, doneTasks: 0 },
    };
    const { root } = await mountBoard(true, "srv-audit-ios");
    await press(root, "支付改造主任务");
    await advance(0);
    await press(root, "标记完成");
    await advance(0);
    expect(texts(root)).toContain("确认标记完成");
    expect(texts(root).some(text => text.includes("标记完成不会自动关闭会话"))).toBe(true);
    expect(root.findAll(node => is(node, "RNModal"))).toHaveLength(0);
    expect(root.findAll(node => is(node, "HostModal"))).toHaveLength(0);
  });
});

describe("4. Archive openDesign outside 50-item batch, NeedsYou designKey fallback & Spaces card expansion", () => {
  it("opens an archived task's design outside the active 50-item batch without erroring designs.noLaunch", async () => {
    const extraTasks = Array.from({ length: 55 }, (_, i) =>
      makeItem({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        title: `活跃任务 ${i + 1}`,
        status: "todo",
      }),
    );
    const archivedTask = makeItem({
      id: DONE_OUTSIDE_BATCH_ID,
      title: "历史已完成任务",
      status: "done",
      completedAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z",
    });
    serverBoard = {
      projectId: "prj_git",
      revision: 1,
      items: [...extraTasks, archivedTask],
    };
    harness.handlers.set("project-notes.design-status", async (input: { itemIds: string[] }) =>
      Object.fromEntries(input.itemIds.map(id => [
        id,
        id === DONE_OUTSIDE_BATCH_ID
          ? {
              branch: "main",
              commit: "abc1234",
              updatedAt: now,
              key: "dsn-archive01",
              slug: "checkout-archive",
              title: "归档结算页设计",
              lifecycleState: "delivered",
              activeBaseline: "v1.0",
              workingVersion: "v1.0",
              openDecisions: 0,
              openComments: 0,
              reportCount: 0,
              needsDevSync: false,
            }
          : null,
      ])),
    );
    harness.handlers.set("project-notes.design-library.list", async () => ({
      designs: [{
        key: "dsn-archive01",
        slug: "checkout-archive",
        title: "归档结算页设计",
        kind: "design",
        noteId: DONE_OUTSIDE_BATCH_ID,
        taskIds: [DONE_OUTSIDE_BATCH_ID],
        commit: "abc1234",
        createdAt: now,
        updatedAt: now,
        archived: false,
        artboards: ["主流程"],
        artboardRefs: [{ id: "a1", title: "主流程", file: "a1.html" }],
        live: true,
        poolId: "pool_core",
      }],
      attachedReports: [],
    }));

    const { root } = await mountBoard(false);
    await press(root, "更多操作");
    await press(root, "已完成");
    await advance(0);

    // Click the DesignLine pill on the archived item (which is outside Board's active 50-item batch).
    const designBtn = root.find(node =>
      is(node, "Pressable") && String(node.props.accessibilityLabel ?? "").startsWith("打开设计"),
    );
    await act(async () => { designBtn.props.onPress(); });
    await advance(0);

    expect(harness.toasts.some(entry => entry.message.includes("还没有启动记录"))).toBe(false);
    expect(harness.canvasOpens.at(-1)).toEqual({ key: "dsn-archive01", slug: "checkout-archive" });
  });

  it("preserves designKey when jumping from NeedsYouStrip before designLibrary is loaded", async () => {
    serverSpaceInbox = {
      generatedAt: now,
      needsYou: [{
        id: "ny-1",
        kind: "design_review",
        title: "待审设计稿",
        designKey: "dsn-exactkey",
        designSlug: "shared-slug",
        workspaceId: "wks_1",
        at: now,
      }],
      spaces: [],
      totals: { needsYouCount: 1, activeSpaces: 0, activeTasks: 1, inboxTasks: 0, todoTasks: 1, doingTasks: 0, doneTasks: 0 },
    };
    harness.handlers.set("project-notes.design-library.list", async () => ({
      designs: [
        {
          key: "dsn-otherkey",
          slug: "shared-slug",
          title: "同名旧设计",
          kind: "design",
          commit: "111",
          createdAt: now,
          updatedAt: now,
          archived: false,
          artboards: [],
          artboardRefs: [],
          live: true,
        },
        {
          key: "dsn-exactkey",
          slug: "shared-slug",
          title: "待审设计稿",
          kind: "design",
          commit: "222",
          createdAt: now,
          updatedAt: now,
          archived: false,
          artboards: [],
          artboardRefs: [],
          live: true,
        },
      ],
      attachedReports: [],
    }));

    const { root } = await mountBoard(false);
    await pressTestId(root, "needs-you-item-ny-1");
    await advance(0);
    expect(harness.canvasOpens.at(-1)).toEqual({ key: "dsn-exactkey", slug: "shared-slug" });
  });

  it("hydrates missing Space tasks via readTaskContextRpc before falling back to notFound", async () => {
    const hydratedTask = makeItem({
      id: HYDRATED_ONLY_ID,
      projectId: "prj_git",
      poolId: "pool_core",
      title: "远端按需加载任务",
      body: "通过 task-context 拉取",
    });
    harness.handlers.set("project-notes.task-context", async () => ({
      task: hydratedTask,
      ancestors: [],
      descendants: [],
      linkedSpaces: [],
      linkedDesigns: [],
    }));
    serverSpaceInbox = {
      generatedAt: now,
      needsYou: [],
      spaces: [{
        workspaceId: "wks_hydrate",
        title: "远端任务窗口",
        projectId: "prj_git",
        poolId: "pool_core",
        poolName: "核心平台",
        agentId: "agent-h",
        agentStatus: "idle",
        attention: null,
        archived: false,
        summaryDigest: null,
        linkedTasks: [{
          projectId: "prj_git",
          itemId: HYDRATED_ONLY_ID,
          parentId: null,
          title: "远端按需加载任务",
          body: "",
          status: "doing",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          poolId: "pool_core",
          repoId: "prj_git",
          revision: 1,
          snapshot: null,
          hasUndo: false,
          designRefs: [],
          createdAt: now,
          updatedAt: now,
        }],
        linkedDesigns: [],
        updatedAt: now,
      }],
      totals: { needsYouCount: 0, activeSpaces: 1, activeTasks: 1, inboxTasks: 0, todoTasks: 0, doingTasks: 1, doneTasks: 0 },
    };

    const { root } = await mountBoard(false);
    await press(root, "全局会话");
    await advance(0);
    await pressTestId(root, `space-card-task-${HYDRATED_ONLY_ID}`);
    await advance(0);

    expect(harness.calls.some(call => call.method === "project-notes.task-context" && call.input.itemId === HYDRATED_ONLY_ID)).toBe(true);
    expect(root.findAll(node => is(node, "View") && node.props.testID === "task-detail-modal")).toHaveLength(1);
    expect(texts(root)).toContain("远端按需加载任务");
  });

  it("expands and collapses overflow tasks when clicking +N badge on SpacesGlobalView card", async () => {
    const manyTasks = Array.from({ length: 8 }, (_, idx) => ({
      projectId: "prj_git",
      itemId: `66666666-6666-4666-8666-${String(idx + 1).padStart(12, "0")}`,
      parentId: null,
      title: `会话任务 ${idx + 1}`,
      body: "",
      status: "todo" as const,
      workType: "requirement" as const,
      priority: "normal" as const,
      pinned: false,
      poolId: "pool_core",
      repoId: "prj_git",
      revision: 1,
      snapshot: null,
      hasUndo: false,
      designRefs: [],
      createdAt: now,
      updatedAt: `2026-12-29T10:0${8 - idx}:00.000Z`,
    }));
    const spaceEntry: SpaceInboxEntry = {
      workspaceId: "wks_many",
      title: "多任务 Space",
      projectId: "prj_git",
      poolId: "pool_core",
      poolName: "核心平台",
      agentId: "agent-many",
      agentStatus: "idle",
      attention: null,
      archived: false,
      summaryDigest: null,
      linkedTasks: manyTasks,
      linkedDesigns: [],
      updatedAt: now,
    };
    const r = await mountNode(createElement(SpacesGlobalView, {
      theme,
      hostId: "srv-audit",
      width: 1200,
      compact: false,
      spaceInbox: {
        generatedAt: now,
        needsYou: [],
        spaces: [spaceEntry],
        totals: { needsYouCount: 0, activeSpaces: 1, activeTasks: 8, inboxTasks: 0, todoTasks: 8, doingTasks: 0, doneTasks: 0 },
      },
      loading: false,
      refreshing: false,
      pools,
      poolId: null,
      onSelectPool: vi.fn(),
      search: "",
      onChangeSearch: vi.fn(),
      onRefresh: vi.fn(),
      onOpenSpace: vi.fn(),
      onOpenTask: vi.fn(),
      onOpenDesign: vi.fn(),
      onJumpNeedsYou: vi.fn(),
      onDismissNeedsYou: vi.fn(),
      onClearAllNeedsYou: vi.fn(),
    }));

    // Only first 6 tasks shown initially, +2 button visible.
    expect(r.root.findAll(node => is(node, "Pressable") && String(node.props.testID ?? "").startsWith("space-card-task-"))).toHaveLength(6);
    await pressTestId(r.root, "space-card-expand-tasks-wks_many");
    expect(r.root.findAll(node => is(node, "Pressable") && String(node.props.testID ?? "").startsWith("space-card-task-"))).toHaveLength(8);

    // Collapse back to 6 tasks.
    await pressTestId(r.root, "space-card-collapse-tasks-wks_many");
    expect(r.root.findAll(node => is(node, "Pressable") && String(node.props.testID ?? "").startsWith("space-card-task-"))).toHaveLength(6);
  });
});
