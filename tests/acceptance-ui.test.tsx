import type { PluginRpcContract, PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindTranslator, createTranslator } from "../shared/i18n";
import zh from "../shared/locales/zh-CN.json";
import kitZh from "../shared/locales/kit/zh-CN.json";
import type { BoardItem, TaskSummaryEntry } from "../shared/board";
import type { DesignView } from "../shared/canvas/rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";

const env = vi.hoisted(() => ({
  platform: "web" as "web" | "ios",
  hostHandlers: new Map<string, (input: any) => Promise<unknown>>(),
}));

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  ActivityIndicator: "ActivityIndicator",
  ScrollView: "ScrollView",
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: {
    get OS() {
      return env.platform;
    },
  },
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 1,
  },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 1280, height: 900, scale: 1, fontScale: 1 }),
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
    visible ? createElement("RNModal", null, children) : null,
  Animated: {
    View: "AnimatedView",
    Value: class {
      current: number;
      constructor(initial: number) {
        this.current = initial;
      }
      setValue(v: number) {
        this.current = v;
      }
      stopAnimation() {}
    },
    spring: () => ({ start() {} }),
  },
  PanResponder: { create: () => ({ panHandlers: {} }) },
}));

vi.mock("../client/motion", () => ({
  Ping: () => null,
  Breathe: ({ children }: { children: unknown }) => children,
  Flash: () => null,
  useChangeCount: () => 0,
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const { createElement: h } = await import("react");
  const Modal = Object.assign(
    ({ open, title, children }: { open: boolean; title?: string; children: ReactNode }) =>
      open ? h("Modal", { title }, children) : null,
    { Content: ({ children }: { children: ReactNode }) => children },
  );
  const FlatList = ({ data = [], renderItem, ListEmptyComponent, ...props }: any) =>
    h(
      "FlatList",
      props,
      data.length
        ? data.map((item: any, index: number) => h("Row", { key: index }, renderItem({ item, index })))
        : ListEmptyComponent,
    );
  return {
    Icon: "Icon",
    Modal,
    FlatList,
    ScrollView: "ScrollView",
    TextInput: "TextInput",
    copyText: async () => undefined,
    openExternalUrl: async () => undefined,
    useToast: () => ({ show: () => undefined, error: () => undefined }),
  };
});

vi.mock("@getpaseo/plugin/client", () => {
  const cache = new Map<string, unknown>();
  return {
    usePaseo: () => ({ agents: { ref: () => ({ send: async () => undefined }) } }),
    useWorkspace: () => null,
    useAgent: () => null,
    useRpc: (contract: PluginRpcContract) => {
      if (!cache.has(contract.name)) {
        cache.set(contract.name, async (input: unknown) => {
          const handler = env.hostHandlers.get(contract.name);
          if (!handler) return {};
          return handler(input);
        });
      }
      return cache.get(contract.name);
    },
  };
});

vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: () => createElement("CanvasView"),
}));

const { NoteDetail } = await import("../client/detail");
const { TaskDialog } = await import("../client/design-popover");
const { DesignGallery } = await import("../client/design-gallery");
const { DesignCardMenu, NewDesignDialog } = await import("../client/design-gallery-dialogs");
const { DesktopBaselinesTab } = await import("../client/canvas/desktop-drawer-history");
const { DesktopCompare } = await import("../client/canvas/desktop-compare");
const { MobileHistoryDialog } = await import("../client/canvas/mobile-dialogs");
const { TaskSnapshotCard } = await import("../client/primitives/task-snapshot-card");
const { TaskNewDesignModal } = await import("../client/primitives/task-detail-shared");

const theme: PluginTheme = {
  colors: {
    background: "#0f1115",
    surface0: "#14171d",
    surface1: "#1b2028",
    surface2: "#242a35",
    border: "#2f3644",
    foreground: "#f4f6fb",
    foregroundMuted: "#9aa4b2",
    accent: "#4f8cff",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 },
  radii: { sm: 6, md: 10, lg: 14, full: 999 },
} as unknown as PluginTheme;

function textContent(node: ReactTestInstance | ReactTestRenderer): string {
  const root = "root" in node ? node.root : node;
  return root
    .findAll((el) => typeof el.type === "string")
    .flatMap((el) => el.children)
    .filter((child): child is string => typeof child === "string")
    .join(" ");
}

function makeTask(overrides: Partial<BoardItem> = {}): BoardItem {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    projectId: "__inbox__",
    kind: "task",
    title: "核心重构任务",
    body: "用户手写的需求正文，必须置顶可见，绝不能被压到底部或被文件引用噪音淹没。",
    status: "doing",
    workType: "requirement",
    priority: "normal",
    pinned: false,
    poolId: "pool:main",
    repoId: null,
    parentId: null,
    revision: 2,
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T12:00:00.000Z",
    deletedAt: null,
    autoSummary: "已完成数据结构梳理与 23 条验收标准定稿。",
    snapshot: {
      updatedAt: "2026-12-30T12:00:00.000Z",
      goal: "不应该展示的重型 Goal 流水账",
      authorityRefs: ["AGENTS.md", "docs/fake-markdown.md", "/tmp/secret-path.md"],
      completed: ["不应该展示的重型 completed 流水账"],
      nextSteps: ["不应该展示的硬截断 nextStep"],
      pitfalls: ["不应该展示的 pitfall"],
      verified: "不应该展示的长段 verified 流水账",
      branch: "feat/clean-ia",
      headCommit: "a1b2c3d4e5f6",
      source: "agent",
    },
    ...overrides,
  };
}

const sampleSummaries: TaskSummaryEntry[] = [
  {
    id: "sum-1",
    taskId: "11111111-1111-4111-8111-111111111111",
    summary: "第一轮摘要：完成核心实体收敛与数据体检命令。\n第二段：清理任务详情页的 authorityRefs 与 NoteFiles 噪音区。\n第三段：实现设计稿版本分叉树与任意双版本对比能力。\n第四段：详细说明超过两百字并包含多行段落用于验证长摘要一定存在可点击的展开全文按钮而不是无声硬截断，保证用户可以轻松看到全部AI摘要细节。",
    branch: "feat/clean-ia",
    headCommit: "a1b2c3d4e5f6",
    source: "agent",
    createdAt: "2026-12-30T12:00:00.000Z",
  },
  {
    id: "sum-2",
    taskId: "11111111-1111-4111-8111-111111111111",
    summary: "第二轮摘要：清理重复设计入口与 NoteFiles 自动扫文件区。",
    source: "agent",
    createdAt: "2026-12-30T11:30:00.000Z",
  },
  {
    id: "sum-3",
    taskId: "11111111-1111-4111-8111-111111111111",
    summary: "更早的第三轮摘要：完成基线摸底。",
    source: "agent",
    createdAt: "2026-12-30T10:30:00.000Z",
  },
];

const samplePool = {
  id: "pool:main",
  name: "核心项目",
  color: "blue" as const,
  order: 0,
  createdAt: "2026-12-30T00:00:00.000Z",
  repoIds: [] as string[],
};

let queryClient: QueryClient;

beforeEach(() => {
  bindTranslator(createTranslator("zh-CN", [zh, kitZh]));
  env.hostHandlers.clear();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  env.hostHandlers.clear();
  queryClient.clear();
});

describe("Acceptance Criteria UI Structure & Manual CRUD Gate (AC-H1, AC-U1~U4, AC-G2~G4)", () => {
  it("AC-U2 + AC-U3: TaskSnapshotCard removes all authorityRefs/snapshot bloat, labels AI summary explicitly, supports expand-all and history toggle", () => {
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <TaskSnapshotCard
          theme={theme}
          summaries={sampleSummaries}
          autoSummary={makeTask().autoSummary}
          snapshot={makeTask().snapshot}
        />,
      );
    });
    const text = textContent(renderer);
    expect(text).not.toContain("AGENTS.md");
    expect(text).not.toContain("fake-markdown.md");
    expect(text).not.toContain("重型 Goal 流水账");
    expect(text).not.toContain("重型 completed 流水账");
    expect(text).not.toContain("硬截断 nextStep");
    expect(renderer.root.findAllByProps({ testID: "ai-summary-badge" }).length).toBeGreaterThanOrEqual(1);
    expect(renderer.root.findAllByProps({ testID: "ai-summary-item" }).length).toBe(2);
    expect(renderer.root.findAllByProps({ testID: "ai-summary-expand-toggle" }).length).toBeGreaterThanOrEqual(1);
    expect(renderer.root.findAllByProps({ testID: "ai-summary-more-toggle" }).length).toBe(1);
    expect(renderer.root.findAllByProps({ testID: "snapshot-commit-pill" }).length).toBe(1);
  });

  it("AC-U1 + AC-U2 + AC-H1: NoteDetail & TaskDialog stay structurally isomorphic (body visible, 0 NoteFiles, 0 authorityRefs, link-existing-design & inline subtask create)", async () => {
    const task = makeTask({
      body: "用户手写需求正文 [docs/spec.md](/tmp/spec.md)",
    });
    const childTask = makeTask({
      id: "22222222-2222-4222-8222-222222222222",
      parentId: task.id,
      title: "子任务：联调验证",
      status: "todo",
      body: "",
      autoSummary: "等待前后端联调确认。",
      snapshot: null,
    });
    const taskContextReply = {
      task,
      ancestors: [],
      descendants: [childTask],
      linkedSpaces: [],
      linkedDesigns: [],
      summaries: sampleSummaries,
    };
    env.hostHandlers.set("project-notes.task-context", async () => taskContextReply);
    env.hostHandlers.set("project-notes.workflows.read", async () => ({
      config: { version: 1, workflows: { default: "direct", items: {} }, space: { mode: "per-task", concurrent: 1 } },
      issues: [],
    }));
    env.hostHandlers.set("project-notes.design-library.list", async () => ({ designs: [], folders: [], attachedReports: [] }));
    env.hostHandlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [samplePool], filters: [] }));
    env.hostHandlers.set("project-notes.projects", async () => ({ projects: [] }));

    let detailTree!: ReactTestRenderer;
    await act(async () => {
      detailTree = create(
        <QueryClientProvider client={queryClient}>
          <NoteDetail
            theme={theme}
            hostId="test-host"
            compact={false}
            busy={false}
            item={task}
            project={{ id: "__inbox__", name: "核心项目", path: "" }}
            poolName="核心项目"
            pools={[{ id: "pool:main", name: "核心项目" }]}
            allItems={[task, childTask]}
            onQuickCreateSubtask={vi.fn(async () => undefined)}
            actions={{
              open: vi.fn(),
              edit: vi.fn(),
              copy: vi.fn(),
              start: vi.fn(),
              status: vi.fn(),
              update: vi.fn(),
              remove: vi.fn(),
              restore: vi.fn(),
            } as never}
          />
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    const detailText = textContent(detailTree);
    expect(detailText).toContain("用户手写需求正文");
    expect(detailText).not.toContain("AGENTS.md");
    expect(detailText).not.toContain("关联文件");
    expect(detailText).toContain("关联已有设计");

    const callRpc = vi.fn(async (rpc: { name?: string }) => {
      const fn = rpc?.name ? env.hostHandlers.get(rpc.name) : undefined;
      return fn ? fn({}) : {};
    });

    let dialogTree!: ReactTestRenderer;
    await act(async () => {
      dialogTree = create(
        <QueryClientProvider client={queryClient}>
          <TaskDialog
            theme={theme}
            host={{ id: "test-host", label: "test-host" } as never}
            layout={{ compact: false, platform: "web" } as never}
            itemId={task.id}
            rpc={callRpc as never}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
      await new Promise((r) => setTimeout(r, 30));
    });
    const dialogText = textContent(dialogTree);
    expect(dialogText).toContain("用户手写需求正文");
    expect(dialogText).toContain("关联已有设计");
    expect(dialogText).not.toContain("AGENTS.md");
    expect(dialogText).not.toContain("关联文件");
  });

  it("AC-H1 + AC-G4 + AC-G2: NewDesignDialog supports zero-AI manual blank creation; DesignGallery & DesignCardMenu converge to 3 core states + archived with 0 illegal options", async () => {
    env.hostHandlers.set("project-notes.launch.options", async () => ({ agents: [], projects: [] }));
    env.hostHandlers.set("project-notes.report.list", async () => ({ exports: [], shareConfig: { mode: "lan" }, hostCandidates: [] }));

    let newDialog!: ReactTestRenderer;
    await act(async () => {
      newDialog = create(
        <QueryClientProvider client={queryClient}>
          <NewDesignDialog
            theme={theme}
            hostId="test-host"
            open
            defaultPoolId="pool:main"
            pools={[samplePool]}
            tasks={[]}
            onCreatedDesign={vi.fn()}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    const dialogText = textContent(newDialog);
    expect(dialogText).toContain("手动创建空白画板");
    expect(dialogText).toContain("AI 辅助起稿");

    const sampleDesign: DesignLibraryEntryView = {
      key: "dsn-1234abcd",
      slug: "manual-blueprint",
      title: "独立设计蓝图",
      commit: "abc1234",
      createdAt: "2026-12-30T10:00:00.000Z",
      archived: false,
      artboards: ["主画板"],
      artboardRefs: [{ id: "main", title: "主画板", file: "01-main.html" }],
      lifecycleState: "drafting",
      versionCount: 3,
      branchCount: 2,
    };
    let menuTree!: ReactTestRenderer;
    await act(async () => {
      menuTree = create(
        <QueryClientProvider client={queryClient}>
          <DesignCardMenu
            theme={theme}
            hostId="test-host"
            design={sampleDesign}
            initialStep="status"
            pools={[samplePool]}
            tasks={[]}
            poolNameOf={() => "核心项目"}
            onClose={vi.fn()}
            onOpenCanvas={vi.fn()}
            onExport={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    expect(menuTree.root.findAllByProps({ testID: "design-status-option-drafting" }).length).toBe(1);
    expect(menuTree.root.findAllByProps({ testID: "design-status-option-in_review" }).length).toBe(1);
    expect(menuTree.root.findAllByProps({ testID: "design-status-option-approved" }).length).toBe(1);
    expect(menuTree.root.findAllByProps({ testID: "design-status-option-archived" }).length).toBe(1);
    expect(menuTree.root.findAllByProps({ testID: "design-status-option-implementing" }).length).toBe(0);
    expect(menuTree.root.findAllByProps({ testID: "design-status-option-revising" }).length).toBe(0);

    let galleryTree!: ReactTestRenderer;
    await act(async () => {
      galleryTree = create(
        <QueryClientProvider client={queryClient}>
          <DesignGallery
            theme={theme}
            hostId="test-host"
            designs={[sampleDesign]}
            poolFilterId={null}
            needle=""
            searchText=""
            width={1280}
            layout="board"
            poolNameOf={() => "核心项目"}
            onOpen={vi.fn()}
            onMore={vi.fn()}
            onShare={vi.fn()}
            onCreate={vi.fn()}
            onClearFilters={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    const galleryText = textContent(galleryTree);
    expect(galleryText).toContain("3 版");
    expect(galleryText).toContain("2 分支");
  });

  it("AC-G3: DesktopBaselinesTab renders version fork tree with save/fork/switch/setPrimary and DesktopCompare supports arbitrary two-version compare", () => {
    const workflow = {
      version: 1 as const,
      state: "drafting" as const,
      activeBaseline: null,
      workingVersion: "v1.0",
      pendingChanges: [],
      baselines: [],
      decisions: [],
      updatedAt: "2026-12-30T12:00:00.000Z",
      currentVersionId: "alt-compact",
      primaryVersionId: "v2",
      versions: [
        { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaa1111aaaa", approved: false, createdAt: "2026-12-30T10:00:00.000Z", createdBy: "user" as const },
        { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbb2222bbbb", approved: true, createdAt: "2026-12-30T11:00:00.000Z", createdBy: "user" as const },
        { id: "alt-compact", label: "紧凑分支", parentId: "v2", branch: "alt-compact", snapshotRef: "versions/alt-compact", fingerprint: "cccc3333cccc", approved: false, createdAt: "2026-12-30T12:00:00.000Z", createdBy: "user" as const },
      ],
    };
    const canvasT = (key: string, vars?: Record<string, string | number>) => {
      if (key === "versionTreeTitle") return `版本与分叉树（${vars?.count ?? 0}）`;
      return key;
    };

    let historyTree!: ReactTestRenderer;
    act(() => {
      historyTree = create(
        <DesktopBaselinesTab
          theme={theme}
          t={canvasT as never}
          view={null}
          workflow={workflow}
          baselineVersion={null}
          activeBaseline={null}
          revisionRounds={[]}
          snapshotRounds={[]}
          roundExpanded={{}}
          onViewBaseline={vi.fn()}
          onCompareBaseline={vi.fn()}
          onViewRevisionSnapshot={vi.fn()}
          onToggleRound={vi.fn()}
          onLocateComment={vi.fn()}
          onSaveVersion={vi.fn()}
          onForkVersion={vi.fn()}
          onSwitchVersion={vi.fn()}
          onSetPrimaryVersion={vi.fn()}
        />,
      );
    });
    const historyText = textContent(historyTree);
    expect(historyText).toContain("版本与分叉树（3）");
    expect(historyText).toContain("紧凑分支");
    expect(historyText).toContain("versionSave");
    expect(historyText).toContain("versionFork");

    const workingView: DesignView = {
      slug: "manual-blueprint",
      directory: "/tmp/designs/dsn-1234abcd/manual-blueprint",
      manifest: { version: 1, title: "独立设计蓝图", kind: "prototype", artboards: [{ id: "main", title: "主画板", file: "01-main.html", width: 1280 }] },
      error: null,
      commentsError: null,
      artboards: [{ id: "main", title: "主画板", file: "01-main.html", width: 1280, html: "<h1>Main</h1>", image: null, error: null, version: "1", source: "s1" }],
      comments: [],
      tweakValues: {},
      version: "1",
      stages: [],
      workflow,
      reports: [],
      devAgents: [],
      revisions: [],
    };
    let compareTree!: ReactTestRenderer;
    act(() => {
      compareTree = create(
        <QueryClientProvider client={queryClient}>
          <DesktopCompare
            theme={theme}
            t={canvasT as never}
            hostId="test-host"
            workspaceId="pn:key:dsn-1234abcd"
            slug="manual-blueprint"
            baselineVersion="v1"
            availableBaselines={[]}
            versionNodes={workflow.versions}
            workingView={workingView}
            callRpc={vi.fn(async () => workingView) as never}
            onChangeBaseline={vi.fn()}
            onExit={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    const compareText = textContent(compareTree);
    expect(compareText).toContain("versionCompareLeft");
    expect(compareText).toContain("versionCompareRight");
  });

  it("B-P0-3: MobileHistoryDialog renders vNext workflow.versions nodes with label, branch, current/primary badges and selects version snapshot", async () => {
    const workflow = {
      version: 1 as const,
      state: "drafting" as const,
      activeBaseline: null,
      workingVersion: "v1.0",
      pendingChanges: [],
      baselines: [],
      decisions: [],
      updatedAt: "2026-12-30T12:00:00.000Z",
      currentVersionId: "alt-compact",
      primaryVersionId: "v2",
      versions: [
        { id: "v1", label: "初版方案", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaa1111aaaa", approved: false, createdAt: "2026-12-30T10:00:00.000Z", createdBy: "user" as const },
        { id: "v2", label: "评审定稿版", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbb2222bbbb", approved: true, createdAt: "2026-12-30T11:00:00.000Z", createdBy: "user" as const },
        { id: "alt-compact", label: "紧凑卡片探索", parentId: "v2", branch: "alt-compact", snapshotRef: "versions/alt-compact", fingerprint: "cccc3333cccc", approved: false, note: "压缩首屏卡片密度", createdAt: "2026-12-30T12:00:00.000Z", createdBy: "user" as const },
      ],
    };
    const onSelectVersion = vi.fn();
    const onClose = vi.fn();
    const canvasT = (key: string, vars?: Record<string, string | number>) => {
      if (key === "versionTreeTitle") return `版本与分叉树（${vars?.count ?? 0}）`;
      if (key === "mobileHistoryViewing") return `正在查看历史 ${vars?.version ?? ""}`;
      if (key === "versionCurrentBadge") return "当前";
      if (key === "versionPrimaryBadge") return "主版本";
      if (key === "versionApprovedBadge") return "已定版";
      return key;
    };

    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(
        <MobileHistoryDialog
          open
          theme={theme}
          t={canvasT as never}
          workflow={workflow}
          activeBaseline={null}
          viewingVersion="alt-compact"
          onSelectVersion={onSelectVersion}
          onClose={onClose}
        />,
      );
    });
    const shown = textContent(tree);
    expect(shown).toContain("版本与分叉树（3）");
    expect(shown).toContain("紧凑卡片探索");
    expect(shown).toContain("alt-compact");
    expect(shown).toContain("当前");
    expect(shown).toContain("主版本");
    expect(shown).toContain("已定版");
    expect(shown).toContain("正在查看历史 紧凑卡片探索");

    const v2Btn = tree.root.findByProps({ testID: "mobile-version-node-v2" });
    await act(async () => { v2Btn.props.onPress(); });
    expect(onSelectVersion).toHaveBeenCalledWith("v2");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("B-P1-6: TaskNewDesignModal resets title, boardTitle, brief, mode and error when switching tasks", async () => {
    const taskA = { id: "11111111-1111-4111-8111-111111111111", title: "任务 A 标题" };
    const taskB = { id: "22222222-2222-4222-8222-222222222222", title: "任务 B 标题" };
    const callRpc = vi.fn(async () => ({ key: "dsn-1", slug: "s1", title: "t", versionId: "v1", poolId: null, taskIds: [] }));
    const onSubmitAiBrief = vi.fn(async () => undefined);

    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(
        <QueryClientProvider client={queryClient}>
          <TaskNewDesignModal
            theme={theme}
            hostId="test-host"
            item={taskA}
            poolId="pool:main"
            open
            compact={false}
            defaultMode="manual"
            callRpc={callRpc as never}
            onSubmitAiBrief={onSubmitAiBrief}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });

    // Mutate title, boardTitle, and switch to AI mode + enter brief on Task A.
    const inputsA = tree.root.findAllByType("TextInput" as never);
    expect(inputsA[0]!.props.defaultValue).toBe("任务 A 标题");
    await act(async () => {
      inputsA[0]!.props.onChangeText("用户手改的脏标题");
      inputsA[1]!.props.onChangeText("脏画板名");
    });
    const aiTab = tree.root.findByProps({ testID: "task-new-design-mode-ai" });
    await act(async () => { aiTab.props.onPress(); });
    const briefInput = tree.root.findByProps({ testID: "new-design-brief" });
    await act(async () => { briefInput.props.onChangeText("残留的 AI 提示词"); });

    // Switch item to Task B -> must reset mode back to manual, title to Task B, and clear boardTitle/brief/error.
    await act(async () => {
      tree.update(
        <QueryClientProvider client={queryClient}>
          <TaskNewDesignModal
            theme={theme}
            hostId="test-host"
            item={taskB}
            poolId="pool:main"
            open
            compact={false}
            defaultMode="manual"
            callRpc={callRpc as never}
            onSubmitAiBrief={onSubmitAiBrief}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    const inputsB = tree.root.findAllByType("TextInput" as never);
    expect(inputsB[0]!.props.defaultValue).toBe("任务 B 标题");
    expect(inputsB[1]!.props.defaultValue).toBe("");
    expect(tree.root.findAllByProps({ testID: "new-design-brief" })).toHaveLength(0);
  });

  it("B-P2-11: NewDesignDialog prefills manualTitle with linked task title when opened from a task", async () => {
    env.hostHandlers.set("project-notes.launch.options", async () => ({ agents: [], projects: [] }));
    const task = makeTask({ title: "支付状态机设计" });
    let dialog!: ReactTestRenderer;
    await act(async () => {
      dialog = create(
        <QueryClientProvider client={queryClient}>
          <NewDesignDialog
            theme={theme}
            hostId="test-host"
            open
            initialMode="manual"
            defaultPoolId="pool:main"
            defaultNoteId={task.id}
            pools={[samplePool]}
            tasks={[task]}
            onCreatedDesign={vi.fn()}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    const inputs = dialog.root.findAllByType("TextInput" as never);
    expect(inputs[0]!.props.defaultValue).toBe("支付状态机设计");
  });
});
