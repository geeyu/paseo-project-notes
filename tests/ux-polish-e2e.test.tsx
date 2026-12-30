import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract, PluginTheme } from "@getpaseo/plugin";
import type { BoardItem, BoardSnapshot, DashboardUpdate, WriteBoardInput } from "../shared/board";
import type { SpaceInboxEntry } from "../shared/space-checklist";
import type { CallRpc } from "../client/canvas/types";

const harness = vi.hoisted(() => {
  const handlers = new Map<string, (input: any) => Promise<unknown>>();
  const calls: Array<{ method: string; input: any }> = [];
  const toasts: Array<{ message: string; variant?: string }> = [];
  const copies: string[] = [];
  const externalUrls: string[] = [];
  const focusCounts = new Map<string, number>();
  const wsLayoutOpen = vi.fn();
  const canvasOpens: Array<{ key?: string; slug?: string }> = [];
  return {
    handlers,
    calls,
    toasts,
    copies,
    externalUrls,
    focusCounts,
    wsLayoutOpen,
    canvasOpens,
    toast: {
      show: (message: string, options?: { variant?: string }) => { toasts.push({ message, variant: options?.variant }); },
      error: (message: string) => { toasts.push({ message, variant: "error" }); },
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
  Platform: { OS: "web", select: (spec: Record<string, unknown>) => spec.default ?? spec.web },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 1200, height: 800, scale: 1, fontScale: 1 }),
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => (visible ? createElement("RNModal", null, children) : null),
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
    usePaseo: () => ({ agents: { ref: () => ({ send: async () => undefined }) } }),
    useWorkspace: () => null,
    useAgent: () => null,
    useComposers: () => [],
    openExternalUrl: async (url: string) => { harness.externalUrls.push(url); },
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
  const { createElement: h, forwardRef: fRef, useImperativeHandle: useHandle } = await import("react");
  const Modal = Object.assign(
    ({ open, title, onOpenChange, children }: { open: boolean; title: string; onOpenChange?: (open: boolean) => void; children: ReactNode }) =>
      (open ? h("Modal", { title, onOpenChange }, children) : null),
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
  const TextInput = fRef((props: Record<string, unknown>, ref) => {
    const id = String(props.testID ?? props.accessibilityLabel ?? "input");
    useHandle(ref, () => ({
      focus: () => { harness.focusCounts.set(id, (harness.focusCounts.get(id) ?? 0) + 1); },
      isFocused: () => false,
    }), [id]);
    return h("TextInput", props);
  });
  return {
    Icon: "Icon",
    Modal,
    FlatList,
    ScrollView: "ScrollView",
    TextInput,
    copyText: async (text: string) => { harness.copies.push(text); },
    useToast: () => harness.toast,
  };
});

const { NotesSurface } = await import("../client/board");
const { DesignPopover, TaskDialog, closeDesignDialog, useSpaceDialog } = await import("../client/design-popover");
const { SpaceDetailView } = await import("../client/space-cockpit-tree");
const { TaskSnapshotCard } = await import("../client/primitives/task-snapshot-card");
const { isLocalPathRef, openTaskAuthorityRef, openTaskCommitDiff } = await import("../client/primitives/host-bridge");
const { clearWorkbenchStoreCache } = await import("../client/workbench-state");
const { writePref } = await import("../client/prefs");
const { activeFilterList } = await import("../client/ui");
const { INBOX_PROJECT_ID } = await import("../shared/board");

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

const now = "2026-12-28T08:00:00.000Z";
const TASK_1 = "11111111-1111-4111-8111-111111111111";
const TASK_2 = "22222222-2222-4222-8222-222222222222";
const projects = [
  { id: "__inbox__", name: "随手记", path: "" },
  { id: "prj_git", name: "核心平台", path: "/repo/core" },
];
const pools = [
  { id: "prj_git", name: "核心平台", color: "blue" as const, order: 0, createdAt: now, repoIds: ["prj_git"] },
];

const richSnapshot = {
  goal: "完成端到端产物直达与快捷键交互升级",
  branch: "feat/ux-polish",
  headCommit: "abc1234567890abcdef",
  completed: ["打通关联产物直达路由", "手机端默认收起筛选条", "落地桌面端键盘快捷键流"],
  verified: "定向回归全部通过，桌面与 390px 手机端零溢出、零报错，覆盖所有交互边界与异常兜底。",
  nextSteps: ["合并主干发布", "补充线上遥测观察"],
  pitfalls: ["禁止未守卫 DOM 调用"],
  authorityRefs: [
    "design:dsn-dcac466a/can-word-admin-design",
    "https://example.com/docs/arch.html",
    "spec/ir/apis/openapi.yaml",
    "viking://user/prefs/owner.md",
  ],
  updatedAt: now,
};

function makeTask(patch: Partial<BoardItem> = {}): BoardItem {
  return {
    id: TASK_1,
    projectId: "prj_git",
    poolId: "prj_git",
    repoId: "prj_git",
    revision: 1,
    kind: "task",
    workType: "requirement",
    title: "重构体验闭环",
    body: "",
    status: "todo",
    priority: "normal",
    pinned: false,
    autoSummary: "已完成 dsn-dcac466a/can-word-admin-design 审校与验收",
    snapshot: richSnapshot,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...patch,
  };
}

let serverBoard: BoardSnapshot;
let serverRevision = "rev-1";
const mounted: ReactTestRenderer[] = [];

const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const texts = (root: ReactTestInstance) =>
  root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((child): child is string => typeof child === "string");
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

async function mountBoard(compact = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
  let r!: ReactTestRenderer;
  await act(async () => {
    r = track(create(
      createElement(
        QueryClientProvider,
        { client },
        createElement(NotesSurface, {
          theme,
          host: { id: "srv-ux", label: "测试主机" },
          layout: { compact, platform: "web" },
          navigation,
        } as never),
      ),
      { unstable_isConcurrent: true } as never,
    ));
  });
  await advance(0);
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
  return r.root;
}

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  vi.useFakeTimers({ now: Date.parse("2026-12-28T09:00:00.000Z") });
  writePref("project-notes.workbench.srv-ux", "");
  writePref("project-notes.view.srv-ux", "");
  clearWorkbenchStoreCache("srv-ux");
  harness.handlers.clear();
  harness.calls.length = 0;
  harness.toasts.length = 0;
  harness.copies.length = 0;
  harness.externalUrls.length = 0;
  harness.focusCounts.clear();
  harness.wsLayoutOpen.mockReset();
  harness.canvasOpens.length = 0;

  serverBoard = {
    projectId: "prj_git",
    revision: 1,
    items: [
      makeTask({ id: TASK_1, title: "重构体验闭环", status: "todo" }),
      makeTask({ id: TASK_2, title: "补齐键盘快捷键流", status: "doing", snapshot: undefined, autoSummary: undefined }),
    ],
  };
  serverRevision = "rev-1";

  harness.handlers.set("project-notes.dashboard", async (input: { revision?: string }): Promise<DashboardUpdate> => {
    if (input.revision === serverRevision) return { unchanged: true, revision: serverRevision };
    return { revision: serverRevision, projects, boards: [serverBoard] };
  });
  harness.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools, filters: [] }));
  harness.handlers.set("project-notes.design-status", async (input: { itemIds: string[] }) =>
    Object.fromEntries(input.itemIds.map(id => [
      id,
      id === TASK_1
        ? {
            branch: "main",
            commit: "abc1234",
            updatedAt: now,
            key: "dsn-dcac466a",
            slug: "can-word-admin-design",
            title: "词啃啃管理后台设计",
            lifecycleState: "in_review",
            activeBaseline: null,
            workingVersion: "v1.0",
            openDecisions: 1,
            openComments: 0,
            reportCount: 0,
            needsDevSync: false,
          }
        : null,
    ])),
  );
  harness.handlers.set("project-notes.design-library.list", async () => ({
    designs: [
      {
        key: "dsn-dcac466a",
        slug: "can-word-admin-design",
        noteId: TASK_1,
        title: "词啃啃管理后台设计",
        kind: "design",
        commit: "abc1234",
        createdAt: now,
        updatedAt: now,
        archived: false,
        artboards: ["总览"],
        artboardRefs: [{ id: "a1", title: "总览", file: "a1.html" }],
        live: true,
        poolId: "prj_git",
      },
    ],
    attachedReports: [],
  }));
  harness.handlers.set("project-notes.file.read", async (input: { path: string }) => ({
    kind: "text",
    name: input.path.split("/").at(-1) ?? input.path,
    path: input.path,
    size: 42,
    mime: "text/yaml",
    text: "openapi: 3.1.0\ninfo:\n  title: Core API",
    truncated: false,
  }));
  harness.handlers.set("project-notes.write", async (input: WriteBoardInput) => {
    const op = input.operation;
    if (op.type === "update") {
      serverBoard = {
        ...serverBoard,
        revision: serverBoard.revision + 1,
        items: serverBoard.items.map(item => (
          item.id === op.id
            ? { ...item, ...op.fields, revision: item.revision + 1, updatedAt: now }
            : item
        )),
      };
      serverRevision = `rev-${serverBoard.revision}`;
      return { board: serverBoard, itemId: op.id, replayed: false };
    }
    return { board: serverBoard, itemId: TASK_1, replayed: false };
  });
  harness.handlers.set("project-notes.space.inbox", async () => ({
    generatedAt: now,
    needsYou: [],
    spaces: [],
    totals: { needsYouCount: 0, activeSpaces: 0, activeTasks: 2, inboxTasks: 0, todoTasks: 1, doingTasks: 1, doneTasks: 0 },
  }));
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
  harness.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [], agents: [] }));
  harness.handlers.set("project-notes.prompts.read", async () => ({ version: 1, revision: 1, prompts: [] }));
});

afterEach(async () => {
  while (mounted.length) {
    const r = mounted.pop()!;
    await act(async () => { r.unmount(); });
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("1. TaskSnapshotCard 关联产物与提交哈希真实跳转", () => {
  it("routes design refs, external URLs, local files (wsLayout panel vs built-in preview), unknown refs, and commit diffs", async () => {
    // 1A: Fullscreen Board NoteDetail (no wsLayout) -> design opens canvas, https opens externalUrl, local file opens built-in preview Modal, unknown copies, commit copies short SHA.
    const root = await mountBoard(false);
    await press(root, "重构体验闭环");
    await advance(0);

    // Already-linked top design (`can-word-admin-design`) is deduplicated out of TaskSnapshotCard; top Design card opens it.
    const topDesignSection = root.find(node => node.props.testID === "detail-designs");
    expect(topDesignSection).toBeDefined();
    const openDesignBtn = topDesignSection.findAll(node => is(node, "Pressable") && typeof node.props.onPress === "function").at(-1)!;
    await act(async () => { await openDesignBtn.props.onPress(); });
    await advance(0);
    expect(harness.canvasOpens.at(-1)).toEqual({ key: "dsn-dcac466a", slug: "can-word-admin-design" });

    // d-docsplace = folded: reference docs are folded inside the execution log by default.
    expect(root.findAll(node => node.props.testID === "snapshot-refs-list")).toHaveLength(0);
    expect(texts(root).join("\n")).toContain("参考文档 3");

    // Expand execution log to reveal reference docs and commit hash.
    await pressTestId(root, "snapshot-log-toggle");
    await advance(0);

    // Clicking external URL opens via openExternalUrl.
    await pressTestId(root, "snapshot-ref-0");
    await advance(0);
    expect(harness.externalUrls).toEqual(["https://example.com/docs/arch.html"]);

    // Clicking local file without wsLayout opens built-in read-only FilePreviewDialog via readFileRpc.
    await pressTestId(root, "snapshot-ref-1");
    await advance(0);
    expect(harness.calls.some(call => call.method === "project-notes.file.read" && call.input.path === "spec/ir/apis/openapi.yaml")).toBe(true);
    expect(texts(root).join("\n")).toContain("openapi: 3.1.0");
    const previewModal = root.find(node => is(node, "Modal") && node.props.title === "openapi.yaml");
    expect(previewModal).toBeDefined();
    await press(previewModal, "关闭");
    await advance(0);

    // Clicking knowledge URI falls back to copyText + toast.
    await pressTestId(root, "snapshot-ref-2");
    await advance(0);
    expect(harness.copies).toContain("viking://user/prefs/owner.md");
    expect(harness.toasts.some(entry => entry.message === "已复制")).toBe(true);

    // Clicking commit hash without wsLayout copies 7-char short SHA + toast.
    await pressTestId(root, "snapshot-commit-pill");
    await advance(0);
    expect(harness.copies).toContain("abc1234");
    expect(harness.toasts.some(entry => entry.message.includes("abc1234"))).toBe(true);
  });

  it("opens native file panel & commit diff panel when wsLayout is available in SpaceDetailView, and opens design refs directly", async () => {
    const onOpenDesign = vi.fn();
    const entry: SpaceInboxEntry = {
      workspaceId: "ws-1",
      title: "主开发窗口",
      projectId: "prj_git",
      poolId: "prj_git",
      poolName: "核心平台",
      agentId: "agent-1",
      agentStatus: "idle",
      attention: null,
      archived: false,
      summaryDigest: null,
      linkedTasks: [
        {
          projectId: "prj_git",
          itemId: TASK_1,
          parentId: null,
          title: "重构体验闭环",
          body: "",
          status: "doing",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          poolId: "prj_git",
          repoId: "prj_git",
          revision: 1,
          autoSummary: "已完成关键改造",
          snapshot: {
            goal: "验证 Cockpit 直达",
            branch: "feat/ux-polish",
            headCommit: "def5678901234",
            completed: ["完成"],
            verified: "ok",
            nextSteps: ["收口"],
            authorityRefs: [
              "dsn-dcac466a/can-word-admin-design",
              "dsn-abcdef01/secondary-flow",
              "https://example.com/spec",
              "docs/space-cockpit-guide.md",
              "client/space-cockpit-tree.tsx",
            ],
            updatedAt: now,
          },
          lastActor: "user",
          hasUndo: false,
          designRefs: ["dsn-dcac466a/can-word-admin-design"],
          createdAt: now,
          updatedAt: now,
        },
      ],
      linkedDesigns: [
        {
          key: "dsn-dcac466a",
          slug: "can-word-admin-design",
          title: "词啃啃管理后台设计",
          lifecycleState: "in_review",
          openDecisions: 0,
          needsDevSync: false,
          activeBaseline: null,
          workingVersion: "v1.0",
          taskIds: [TASK_1],
        },
      ],
      updatedAt: now,
    };

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(createElement(
        QueryClientProvider,
        { client },
        createElement(SpaceDetailView, {
          theme,
          compact: false,
          hostId: "srv-ux",
          workspaceId: "ws-1",
          entry,
          pools,
          poolIdOverride: undefined,
          extraDesigns: [],
          loading: false,
          organizing: false,
          busyIds: new Set<string>(),
          poolBusy: false,
          undoneTasks: {},
          wsLayout: { open: harness.wsLayoutOpen, close: vi.fn(), get: () => ({ tabs: [] }) } as never,
          onSelectPool: vi.fn(),
          onOrganize: vi.fn(),
          onCreateTask: vi.fn(),
          onAddSubtask: vi.fn(),
          onSpinoffTask: vi.fn(),
          onCycleTaskStatus: vi.fn(),
          onReparentTask: vi.fn(),
          onUndoTask: vi.fn(),
          onOpenTaskDetail: vi.fn(),
          onOpenDesign,
        }),
      )));
    });
    await advance(0);

    // Expand task row to reveal TaskSnapshotCard, then expand folded execution log (d-docsplace=folded).
    const expandRow = r.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "重构体验闭环").at(-1)!;
    await act(async () => { expandRow.props.onPress(); });
    await advance(0);
    expect(r.root.findAll(node => node.props.testID === "snapshot-refs-list")).toHaveLength(0);
    await pressTestId(r.root, "snapshot-log-toggle");
    await advance(0);

    // Already-linked top design (`can-word-admin-design`) is deduplicated and raw `.tsx` source code is hidden.
    const expandedSnapshotTexts = texts(r.root);
    expect(expandedSnapshotTexts).not.toContain("space-cockpit-tree.tsx");

    // Unlinked extra design ref triggers onOpenDesign directly.
    await pressTestId(r.root, "snapshot-ref-0");
    expect(onOpenDesign).toHaveBeenCalledWith(expect.objectContaining({ key: "dsn-abcdef01", slug: "secondary-flow" }));

    // External URL triggers openExternalUrl.
    await pressTestId(r.root, "snapshot-ref-1");
    expect(harness.externalUrls).toContain("https://example.com/spec");

    // Human-readable doc path with wsLayout opens native paseo/file panel.
    await pressTestId(r.root, "snapshot-ref-2");
    expect(harness.wsLayoutOpen).toHaveBeenCalledWith(
      { panelId: "paseo/file", params: { path: "docs/space-cockpit-guide.md" } },
      { placement: { type: "beside" } },
    );

    // Commit hash with wsLayout opens native paseo/commit-diff panel.
    await pressTestId(r.root, "snapshot-commit-pill");
    expect(harness.wsLayoutOpen).toHaveBeenCalledWith(
      { panelId: "paseo/commit-diff", params: { sha: "def5678901234" } },
      { placement: { type: "beside" } },
    );
  });

  it("opens design, external link, and built-in RPC file preview inside TaskDialog", async () => {
    const onOpenDesign = vi.fn();
    const externalRpc = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      if (contract.name === "project-notes.task-context") {
        return {
          task: makeTask(),
          ancestors: [],
          linkedSpaces: [],
          linkedDesigns: [{ key: "dsn-dcac466a", slug: "can-word-admin-design", title: "词啃啃管理后台设计" }],
        };
      }
      if (contract.name === "project-notes.file.read") {
        const req = input as { path: string };
        return {
          kind: "text",
          name: "openapi.yaml",
          path: req.path,
          size: 32,
          mime: "text/yaml",
          text: "openapi: 3.1.0\npaths: {}",
          truncated: false,
        };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(createElement(
        QueryClientProvider,
        { client },
        createElement(TaskDialog, {
          theme,
          host: { id: "srv-ux", label: "Paseo" },
          layout: { compact: false, platform: "web" },
          itemId: TASK_1,
          onOpenDesign,
          rpc: externalRpc as unknown as CallRpc,
        }),
      )));
    });
    await advance(0);

    // Linked design renders at the top of TaskDialog (`task-dialog-designs`) and is deduplicated from TaskSnapshotCard.
    const topDesigns = r.root.find(node => node.props.testID === "task-dialog-designs");
    expect(topDesigns).toBeDefined();
    await press(topDesigns, "词啃啃管理后台设计");
    expect(onOpenDesign).toHaveBeenCalledWith(expect.objectContaining({ key: "dsn-dcac466a", slug: "can-word-admin-design" }));

    // Remaining non-duplicate reference docs/links are folded inside the execution log by default (d-docsplace = folded).
    expect(r.root.findAll(node => node.props.testID === "snapshot-refs-list")).toHaveLength(0);
    await pressTestId(r.root, "snapshot-log-toggle");
    await advance(0);

    await pressTestId(r.root, "snapshot-ref-0");
    expect(harness.externalUrls).toContain("https://example.com/docs/arch.html");

    await pressTestId(r.root, "snapshot-ref-1");
    await advance(0);
    expect(externalRpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "project-notes.file.read" }),
      { path: "spec/ir/apis/openapi.yaml", projectId: "prj_git" },
    );
    expect(texts(r.root).join("\n")).toContain("openapi: 3.1.0");
  });

  it("rejects dangerous URI schemes (javascript://, data:, vbscript:) from local file routing and safely copies instead", () => {
    const openExternalUrl = vi.fn();
    const onPreviewFile = vi.fn();
    const wsOpen = vi.fn();
    const copyText = vi.fn();

    for (const dangerous of [
      "javascript://alert(1)",
      "data:text/html,<script>1</script>",
      "vbscript:msgbox(1)",
    ]) {
      expect(isLocalPathRef(dangerous)).toBe(false);
      expect(
        openTaskAuthorityRef(dangerous, {
          wsLayout: { open: wsOpen },
          onPreviewFile,
          openExternalUrl,
          copyText,
          toast: harness.toast,
        }),
      ).toBe("copied");
    }

    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(wsOpen).not.toHaveBeenCalled();
    expect(onPreviewFile).not.toHaveBeenCalled();
    expect(copyText).toHaveBeenCalledWith("javascript://alert(1)");
    expect(copyText).toHaveBeenCalledWith("data:text/html,<script>1</script>");
    expect(copyText).toHaveBeenCalledWith("vbscript:msgbox(1)");

    // Legitimate Windows drive paths and file: URIs remain recognized.
    expect(isLocalPathRef("C:\\repo\\docs\\spec.md")).toBe(true);
    expect(isLocalPathRef("D:/repo/app.ts")).toBe(true);
    expect(isLocalPathRef("file:///Users/demo/spec.md")).toBe(true);
  });

  it("preserves target design slug and key when TaskDialog falls back to openDesignDialog without external onOpenDesign", async () => {
    closeDesignDialog();
    let capturedDialog: { kind: string; itemId?: string; slug?: string; designKey?: string } | null = null;
    function DialogHostProbe() {
      capturedDialog = useSpaceDialog("agent-1", "ws-1") as typeof capturedDialog;
      return null;
    }

    const externalRpc = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.task-context") {
        return {
          task: makeTask({
            snapshot: {
              ...richSnapshot,
              authorityRefs: ["design:dsn-dcac466a/second-target-slug"],
            },
          }),
          ancestors: [],
          linkedSpaces: [],
          linkedDesigns: [
            { key: "dsn-dcac466a", slug: "first-design", title: "第一个设计" },
          ],
        };
      }
      if (contract.name === "project-notes.design-library.list") {
        return {
          designs: [
            {
              key: "dsn-dcac466a",
              slug: "first-design",
              title: "第一个设计",
              kind: "design",
              noteId: TASK_1,
              live: true,
              archived: false,
              artboards: [],
              artboardRefs: [],
              updatedAt: "2026-12-29T00:00:00.000Z",
            },
            {
              key: "dsn-dcac466a",
              slug: "second-target-slug",
              title: "目标第二个设计",
              kind: "design",
              noteId: TASK_1,
              live: true,
              archived: false,
              artboards: [],
              artboardRefs: [],
              updatedAt: "2026-12-28T00:00:00.000Z",
            },
          ],
        };
      }
      throw new Error(`unexpected ${contract.name}`);
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(createElement(
        QueryClientProvider,
        { client },
        createElement("View", null,
          createElement(DialogHostProbe),
          createElement(TaskDialog, {
            theme,
            host: { id: "srv-ux", label: "Paseo" },
            layout: { compact: false, platform: "web" },
            itemId: TASK_1,
            currentAgentId: "agent-1",
            rpc: externalRpc as unknown as CallRpc,
          }),
        ),
      )));
    });
    await advance(0);

    // d-docsplace = folded: unlinked extra design ref lives inside the folded execution log.
    await pressTestId(r.root, "snapshot-log-toggle");
    await advance(0);
    await pressTestId(r.root, "snapshot-ref-0");
    expect(capturedDialog).toMatchObject({
      kind: "design",
      itemId: TASK_1,
      slug: "second-target-slug",
      designKey: "dsn-dcac466a",
    });

    // Opening DesignPopover with the forwarded slug/designKey opens second-target-slug instead of first-design.
    harness.canvasOpens.length = 0;
    const popClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      track(create(createElement(
        QueryClientProvider,
        { client: popClient },
        createElement(DesignPopover, {
          theme,
          host: { id: "srv-ux", label: "Paseo" },
          layout: { compact: false, platform: "web" },
          itemId: TASK_1,
          slug: capturedDialog!.slug,
          designKey: capturedDialog!.designKey,
          close: closeDesignDialog,
          rpc: externalRpc as unknown as CallRpc,
        }),
      )));
    });
    await advance(0);
    expect(harness.canvasOpens.at(-1)).toEqual({ key: "dsn-dcac466a", slug: "second-target-slug" });
    closeDesignDialog();
  });

  it("unit-verifies openTaskAuthorityRef and openTaskCommitDiff priority order directly", async () => {
    const onOpenDesign = vi.fn();
    const onPreviewFile = vi.fn();
    const wsOpen = vi.fn();

    expect(openTaskAuthorityRef("design:my-slug", { onOpenDesign })).toBe("design");
    expect(onOpenDesign).toHaveBeenLastCalledWith(expect.objectContaining({ key: null, slug: "my-slug" }));

    expect(openTaskAuthorityRef("my-slug", { designs: [{ key: "dsn-123456", slug: "my-slug" }], onOpenDesign })).toBe("design");
    expect(onOpenDesign).toHaveBeenLastCalledWith(expect.objectContaining({ key: "dsn-123456", slug: "my-slug" }));

    expect(openTaskAuthorityRef("docs/plan.md", { wsLayout: { open: wsOpen }, onPreviewFile })).toBe("file-panel");
    expect(wsOpen).toHaveBeenCalledWith({ panelId: "paseo/file", params: { path: "docs/plan.md" } }, { placement: { type: "beside" } });
    expect(onPreviewFile).not.toHaveBeenCalled();

    expect(openTaskAuthorityRef("docs/plan.md", { onPreviewFile })).toBe("file-preview");
    expect(onPreviewFile).toHaveBeenCalledWith("docs/plan.md");

    expect(openTaskCommitDiff("9876543210", { wsLayout: { open: wsOpen } })).toBe("commit-panel");
    expect(openTaskCommitDiff("9876543210", { toast: harness.toast })).toBe("copied");
  });
});

describe("2. detail-status-trigger 状态下拉胶囊 4 态完整切换", () => {
  it("switches across todo -> doing -> done -> inbox -> todo via detail-status-trigger", async () => {
    const root = await mountBoard(false);
    await press(root, "重构体验闭环");
    await advance(0);

    const statusTrigger = () => root.find(node => is(node, "Pressable") && node.props.testID === "detail-status-trigger");
    expect(statusTrigger().props.accessibilityLabel).toBe("切换状态：待办");

    const transitions = [
      { option: "detail-status-option-doing", status: "doing", label: "切换状态：进行中" },
      { option: "detail-status-option-done", status: "done", label: "切换状态：已完成" },
      { option: "detail-status-option-inbox", status: "inbox", label: "切换状态：收集箱" },
      { option: "detail-status-option-todo", status: "todo", label: "切换状态：待办" },
    ] as const;

    for (const step of transitions) {
      await pressTestId(root, "detail-status-trigger");
      expect(root.findAll(node => node.props.testID === "detail-status-picker")).toHaveLength(1);
      await pressTestId(root, step.option);
      await advance(0);
      expect(root.findAll(node => node.props.testID === "detail-status-picker")).toHaveLength(0);
      const lastWrite = harness.calls.filter(call => call.method === "project-notes.write").at(-1);
      expect(lastWrite?.input.operation).toMatchObject({ type: "update", id: TASK_1, fields: { status: step.status } });
      expect(statusTrigger().props.accessibilityLabel).toBe(step.label);
    }
  });
});

describe("3. snapshot-log-toggle 展开与收起执行记录明细", () => {
  it("starts collapsed when summary exists, expands to reveal full engineering log, and collapses cleanly", async () => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(createElement(TaskSnapshotCard, {
        theme,
        snapshot: richSnapshot,
        autoSummary: "已完成关键改造并验收",
      })));
    });

    // Collapsed by default because summary is present.
    expect(r.root.findAll(node => node.props.testID === "snapshot-log-body")).toHaveLength(0);
    expect(texts(r.root)).toContain("已完成关键改造并验收");
    expect(texts(r.root)).toContain("合并主干发布");

    // Expand -> full log details become visible.
    await pressTestId(r.root, "snapshot-log-toggle");
    expect(r.root.findAll(node => node.props.testID === "snapshot-log-body")).toHaveLength(1);
    const expandedText = texts(r.root).join("\n");
    expect(expandedText).toContain("完成端到端产物直达与快捷键交互升级");
    expect(expandedText).toContain("feat/ux-polish");
    expect(expandedText).toContain("abc1234");
    expect(expandedText).toContain("打通关联产物直达路由");
    expect(expandedText).toContain("补充线上遥测观察");

    // Collapse again -> log body unmounts.
    await pressTestId(r.root, "snapshot-log-toggle");
    expect(r.root.findAll(node => node.props.testID === "snapshot-log-body")).toHaveLength(0);
  });
});

describe("4. 手机 390px 看板默认折叠筛选条 + 点击展开 + 底部双入口", () => {
  it("collapses filter bar on 390px first paint, expands on toggle, shows active-filter-bar when collapsed with filters, and keeps bottom actions", async () => {
    const root = await mountBoard(true);

    // Collapsed on first paint -> reclaims vertical space; funnel toggle & bottom actions remain visible.
    expect(root.findAll(node => node.props.testID === "filter-bar")).toHaveLength(0);
    expect(root.findAll(node => node.props.testID === "active-filter-bar")).toHaveLength(0);
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-bar-toggle")).toBeDefined();
    expect(root.findAll(node => node.props.testID === "filter-bar-badge")).toHaveLength(0);
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "instant-start-space").props.accessibilityLabel).toBe("新建会话");
    expect(root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "新建任务")).toHaveLength(1);

    // Click funnel button -> expands full 2-row filter bar.
    await pressTestId(root, "filter-bar-toggle");
    expect(root.findAll(node => node.props.testID === "filter-bar")).toHaveLength(1);

    // Apply pool + high-priority filters, then collapse filter bar -> active-filter-bar + blue badge dot appear.
    await pressTestId(root, "filter-pool-prj_git");
    await pressTestId(root, "filter-priority-high");
    await pressTestId(root, "filter-bar-toggle");
    expect(root.findAll(node => is(node, "View") && node.props.testID === "filter-bar")).toHaveLength(0);
    expect(root.findAll(node => is(node, "View") && node.props.testID === "active-filter-bar")).toHaveLength(1);
    expect(root.findAll(node => is(node, "View") && node.props.testID === "active-filter-pool")).toHaveLength(1);
    expect(root.findAll(node => is(node, "View") && node.props.testID === "active-filter-priority")).toHaveLength(1);
    expect(root.findAll(node => is(node, "View") && node.props.testID === "filter-bar-badge")).toHaveLength(1);
    // Bottom bar still preserves 新建会话 + 新建任务.
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "instant-start-space")).toBeDefined();
    expect(root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "新建任务")).toHaveLength(1);

    // INBOX_PROJECT_ID pool filter is never dropped by activeFilterList and remains clearable.
    expect(activeFilterList({ poolId: INBOX_PROJECT_ID, workType: "all", priority: "all" }, pools)).toEqual([
      { key: "pool", label: "归属项目：未归属项目", clear: { poolId: null } },
    ]);
  });

  it("resets boardFlatMode along with all other filters when clearing filters", async () => {
    const root = await mountBoard(false);
    await pressTestId(root, "filter-include-subtasks");
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-include-subtasks").props.accessibilityState).toMatchObject({ selected: true });
    await pressTestId(root, "quick-clear");
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-include-subtasks").props.accessibilityState).toMatchObject({ selected: false });
  });
});

describe("5. 桌面端 Linear 级键盘快捷键流与输入焦点守卫", () => {
  it("supports /, n, j/k/ArrowDown/ArrowUp, Enter, Escape, ignores editable targets & modifier combos, and cleans up on unmount", async () => {
    const listeners: Array<{ type: string; handler: (event: Record<string, unknown>) => void }> = [];
    const savedWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        listeners.push({ type, handler });
      },
      removeEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        const idx = listeners.findIndex(item => item.type === type && item.handler === handler);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };

    const fireKey = async (key: string, extra: Record<string, unknown> = {}) => {
      const entry = listeners.find(item => item.type === "keydown");
      expect(entry, "keydown listener should be registered").toBeDefined();
      const event = {
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        repeat: false,
        defaultPrevented: false,
        target: { tagName: "DIV", isContentEditable: false, closest: () => null },
        preventDefault: vi.fn(),
        ...extra,
      };
      await act(async () => { entry!.handler(event); });
      return event;
    };

    try {
      const root = await mountBoard(false);

      // 1) Editable targets (INPUT / TEXTAREA / contenteditable) and modifier combos must be ignored.
      for (const target of [
        { tagName: "INPUT", isContentEditable: false, closest: () => null },
        { tagName: "TEXTAREA", isContentEditable: false, closest: () => null },
        { tagName: "DIV", isContentEditable: true, closest: () => null },
        { tagName: "DIV", isContentEditable: false, getAttribute: (name: string) => (name === "contenteditable" ? "true" : null), closest: () => null },
      ]) {
        const e1 = await fireKey("n", { target });
        const e2 = await fireKey("j", { target });
        const e3 = await fireKey("/", { target });
        expect(e1.preventDefault).not.toHaveBeenCalled();
        expect(e2.preventDefault).not.toHaveBeenCalled();
        expect(e3.preventDefault).not.toHaveBeenCalled();
      }
      const metaN = await fireKey("n", { metaKey: true });
      const ctrlJ = await fireKey("j", { ctrlKey: true });
      const altSlash = await fireKey("/", { altKey: true });
      expect(metaN.preventDefault).not.toHaveBeenCalled();
      expect(ctrlJ.preventDefault).not.toHaveBeenCalled();
      expect(altSlash.preventDefault).not.toHaveBeenCalled();

      // 2) `/` focuses top search input.
      const slashEvent = await fireKey("/");
      expect(slashEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(harness.focusCounts.get("board-search-input")).toBe(1);

      // 3) `j` / `ArrowDown` & `k` / `ArrowUp` move keyboard highlight smoothly across visible items.
      await fireKey("j");
      expect(root.findAll(node => node.props.testID === `keyboard-focus-${TASK_1}`)).toHaveLength(1);
      expect(root.findAll(node => node.props.testID === `keyboard-focus-${TASK_2}`)).toHaveLength(0);

      await fireKey("ArrowDown");
      expect(root.findAll(node => node.props.testID === `keyboard-focus-${TASK_1}`)).toHaveLength(0);
      expect(root.findAll(node => node.props.testID === `keyboard-focus-${TASK_2}`)).toHaveLength(1);

      await fireKey("k");
      expect(root.findAll(node => node.props.testID === `keyboard-focus-${TASK_1}`)).toHaveLength(1);

      // 4) `Enter` opens centered Task Detail Modal for the highlighted item.
      const enterEvent = await fireKey("Enter");
      expect(enterEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(root.findAll(node => is(node, "View") && node.props.testID === "task-detail-modal")).toHaveLength(1);
      expect(texts(root)).toContain("重构体验闭环");
      // While detail modal is open, board shortcuts (n / j / /) are suspended and never fire behind the dialog.
      for (const listener of [...listeners].filter(item => item.type === "keydown")) {
        const blockedN = { key: "n", metaKey: false, ctrlKey: false, altKey: false, repeat: false, defaultPrevented: false, target: { tagName: "DIV", isContentEditable: false, closest: () => null }, preventDefault: vi.fn() };
        const blockedJ = { key: "j", metaKey: false, ctrlKey: false, altKey: false, repeat: false, defaultPrevented: false, target: { tagName: "DIV", isContentEditable: false, closest: () => null }, preventDefault: vi.fn() };
        await act(async () => { listener.handler(blockedN); listener.handler(blockedJ); });
        expect(blockedN.preventDefault).not.toHaveBeenCalled();
        expect(blockedJ.preventDefault).not.toHaveBeenCalled();
      }
      expect(root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "创建")).toHaveLength(0);

      // Close modal -> listener restores, Escape clears highlight.
      await press(root, "关闭");
      await advance(0);
      expect(listeners.some(item => item.type === "keydown")).toBe(true);
      expect(root.findAll(node => is(node, "View") && node.props.testID === `keyboard-focus-${TASK_1}`)).toHaveLength(1);
      await fireKey("Escape");
      expect(root.findAll(node => is(node, "View") && node.props.testID === `keyboard-focus-${TASK_1}`)).toHaveLength(0);

      // 5) `n` creates the current view's primary entity (task in board, design in designs).
      const nBoard = await fireKey("n");
      expect(nBoard.preventDefault).toHaveBeenCalledTimes(1);
      expect(root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "创建")).toHaveLength(1);
      await press(root, "取消");
      await advance(0);

      await press(root, "设计");
      await advance(0);
      const nDesign = await fireKey("n");
      expect(nDesign.preventDefault).toHaveBeenCalledTimes(1);
      expect(root.findAll(node => is(node, "Modal") && node.props.title === "新建设计")).toHaveLength(1);

      // Unmount cleans up all keydown listeners cleanly.
      while (mounted.length) {
        const r = mounted.pop()!;
        await act(async () => { r.unmount(); });
      }
      expect(listeners.filter(item => item.type === "keydown")).toHaveLength(0);
    } finally {
      while (mounted.length) {
        const r = mounted.pop()!;
        await act(async () => { r.unmount(); });
      }
      if (savedWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWindow;
    }
  });

  it("mutes desktop shortcuts when a [data-paseo-plugin-portal=\"true\"] overlay is open and never hijacks Enter on focused buttons", async () => {
    const listeners: Array<{ type: string; handler: (event: Record<string, unknown>) => void }> = [];
    const savedWindow = (globalThis as Record<string, unknown>).window;
    const savedDocument = (globalThis as Record<string, unknown>).document;
    let portalOpen = false;
    let activeElement: Record<string, unknown> | null = { tagName: "BODY", closest: () => null };

    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        listeners.push({ type, handler });
      },
      removeEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        const idx = listeners.findIndex(item => item.type === type && item.handler === handler);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    (globalThis as Record<string, unknown>).document = {
      get activeElement() {
        return activeElement;
      },
      querySelectorAll: (selector: string) => {
        if (portalOpen && selector.includes('[data-paseo-plugin-portal="true"]')) {
          return [{ hidden: false, getAttribute: () => null, style: {} }];
        }
        return [];
      },
      querySelector: (selector: string) => {
        if (portalOpen && selector.includes('[data-paseo-plugin-portal="true"]')) {
          return { hidden: false, getAttribute: () => null, style: {} };
        }
        return null;
      },
    };

    const fireKey = async (key: string, extra: Record<string, unknown> = {}) => {
      const entry = listeners.find(item => item.type === "keydown");
      expect(entry, "keydown listener should be registered").toBeDefined();
      const event = {
        key,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        repeat: false,
        defaultPrevented: false,
        target: { tagName: "DIV", isContentEditable: false, closest: () => null },
        preventDefault: vi.fn(),
        ...extra,
      };
      await act(async () => { entry!.handler(event); });
      return event;
    };

    try {
      const root = await mountBoard(false);

      // Highlight TASK_1 via `j` first.
      await fireKey("j");
      expect(root.findAll(node => node.props.testID === `keyboard-focus-${TASK_1}`)).toHaveLength(1);

      // (a) When a `[data-paseo-plugin-portal="true"]` portal is mounted, `n` / `j` / `Enter` must be 100% muted.
      portalOpen = true;
      const mutedN = await fireKey("n");
      const mutedJ = await fireKey("j");
      const mutedEnter = await fireKey("Enter");
      expect(mutedN.preventDefault).not.toHaveBeenCalled();
      expect(mutedJ.preventDefault).not.toHaveBeenCalled();
      expect(mutedEnter.preventDefault).not.toHaveBeenCalled();
      expect(root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "创建")).toHaveLength(0);
      expect(root.findAll(node => is(node, "View") && node.props.testID === "task-detail-modal")).toHaveLength(0);
      expect(root.findAll(node => node.props.testID === `keyboard-focus-${TASK_1}`)).toHaveLength(1);
      expect(root.findAll(node => node.props.testID === `keyboard-focus-${TASK_2}`)).toHaveLength(0);

      // Close portal -> shortcuts resume; focus moves onto a `<button>` -> Enter must NOT hijack native button click.
      portalOpen = false;
      activeElement = { tagName: "BUTTON", closest: () => null };
      const buttonEnter = await fireKey("Enter", { target: activeElement });
      expect(buttonEnter.preventDefault).not.toHaveBeenCalled();
      expect(root.findAll(node => is(node, "View") && node.props.testID === "task-detail-modal")).toHaveLength(0);

      // Same guard for ARIA interactive roles (`role="button"`).
      activeElement = { tagName: "DIV", getAttribute: (name: string) => (name === "role" ? "button" : null), closest: () => null };
      const roleButtonEnter = await fireKey("Enter");
      expect(roleButtonEnter.preventDefault).not.toHaveBeenCalled();
      expect(root.findAll(node => is(node, "View") && node.props.testID === "task-detail-modal")).toHaveLength(0);

      // Returning focus to non-interactive BODY allows Enter to open the focused task normally.
      activeElement = { tagName: "BODY", closest: () => null };
      const bodyEnter = await fireKey("Enter");
      expect(bodyEnter.preventDefault).toHaveBeenCalledTimes(1);
      expect(root.findAll(node => is(node, "View") && node.props.testID === "task-detail-modal")).toHaveLength(1);
    } finally {
      while (mounted.length) {
        const r = mounted.pop()!;
        await act(async () => { r.unmount(); });
      }
      if (savedWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWindow;
      if (savedDocument === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDocument;
    }
  });
});
