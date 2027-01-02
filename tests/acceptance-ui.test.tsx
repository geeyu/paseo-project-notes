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
const { designStatusList } = await import("../client/design");
const { TaskDialog } = await import("../client/design-popover");
const { DesignGallery } = await import("../client/design-gallery");
const { DesignCardMenu, NewDesignDialog } = await import("../client/design-gallery-dialogs");
const { DesktopBaselinesTab } = await import("../client/canvas/desktop-drawer-history");
const { DesktopCompare } = await import("../client/canvas/desktop-compare");
const { MobileHistoryDialog } = await import("../client/canvas/mobile-dialogs");
const { TaskSnapshotCard, approxVisualLength } = await import("../client/primitives/task-snapshot-card");
const { TaskActivityFoldFrame, TaskLinkedDesignCardList, TaskNewDesignModal } = await import("../client/primitives/task-detail-shared");
const { UnifiedTaskHeader } = await import("../client/primitives/unified-task-header");
const { DesignLinkPickerModal, unlinkDesignFromTask } = await import("../client/primitives/design-link-picker");
const { SpaceDetailView } = await import("../client/space-cockpit-tree");
const { SpacesGlobalView } = await import("../client/spaces-global-view");
const { BoardToolbar } = await import("../client/board-toolbar");
const { BOOT_RESOURCES } = await import("../client/boot-translations");
const { t } = await import("../shared/text");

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

  it("P1 #11 + P2 #17: TaskSnapshotCard uses visual-length + onTextLayout for expand toggle and honest Copy mode for commit chip", async () => {
    // Mixed Chinese + ASCII > 90 raw chars: old length > 90 falsely showed expand button; visual width < 84 fits cleanly in <= 3 lines.
    const shortMixed = "Completed TaskSnapshotCard approxVisualLength check and commitActionMode copy mode refactor for short summary text.";
    expect(shortMixed.length).toBeGreaterThan(90);
    expect(approxVisualLength(shortMixed)).toBeLessThan(84);

    let shortTree!: ReactTestRenderer;
    act(() => {
      shortTree = create(
        <TaskSnapshotCard
          theme={theme}
          compact={false}
          summaries={[{ id: "short-1", taskId: "t1", summary: shortMixed, source: "agent", createdAt: "2026-12-30T12:00:00.000Z" }]}
          snapshot={{ updatedAt: "2026-12-30T12:00:00.000Z", branch: "feat/slice-b", headCommit: "a1b2c3d4e5f6" }}
          commitActionMode="copy"
          onOpenCommit={vi.fn()}
        />,
      );
    });
    expect(shortTree.root.findAllByProps({ testID: "ai-summary-expand-toggle" })).toHaveLength(0);
    const copyChip = shortTree.root.findByProps({ testID: "snapshot-commit-pill" });
    expect(copyChip.props.accessibilityLabel).toBe(t("detailUi.copyCommit", { sha: "a1b2c3d" }));
    expect(copyChip.findAllByProps({ name: "Copy" })).toHaveLength(1);
    expect(copyChip.findAllByProps({ name: "ArrowUpRight" })).toHaveLength(0);

    // Medium ~100 CJK summary: needs toggle on compact (> 84) but not on desktop (<= 140), and native onTextLayout <= 3 hides it.
    const mediumCjk = "这是一段中等长度的中文任务摘要用来验证桌面端与手机端的不同阈值表现并且检测原生环境回调三行以内自动隐藏展开按钮不会留下无用交互控件避免误导用户点击重复展开体验。".repeat(1);
    expect(approxVisualLength(mediumCjk)).toBeGreaterThan(70);
    const mediumHundred = `${mediumCjk}补充十五字确保超过八十四列宽门槛验证折叠。`;
    expect(approxVisualLength(mediumHundred)).toBeGreaterThan(84);
    expect(approxVisualLength(mediumHundred)).toBeLessThan(140);

    let desktopMed!: ReactTestRenderer;
    act(() => {
      desktopMed = create(
        <TaskSnapshotCard
          theme={theme}
          compact={false}
          summaries={[{ id: "med-1", taskId: "t1", summary: mediumHundred, source: "agent", createdAt: "2026-12-30T12:00:00.000Z" }]}
          snapshot={{ updatedAt: "2026-12-30T12:00:00.000Z", branch: "main", headCommit: "a1b2c3d4e5f6" }}
          onOpenCommit={vi.fn()}
        />,
      );
    });
    expect(desktopMed.root.findAllByProps({ testID: "ai-summary-expand-toggle" })).toHaveLength(0);
    const diffChip = desktopMed.root.findByProps({ testID: "snapshot-commit-pill" });
    expect(diffChip.props.accessibilityLabel).toBe(t("peek.commitOpenDiff", { sha: "a1b2c3d" }));
    expect(diffChip.findAllByProps({ name: "ArrowUpRight" })).toHaveLength(1);

    const prevPlatformForMeasure = env.platform;
    env.platform = "ios";
    let compactMed!: ReactTestRenderer;
    try {
      act(() => {
        compactMed = create(
          <TaskSnapshotCard
            theme={theme}
            compact
            summaries={[{ id: "med-1", taskId: "t1", summary: mediumHundred, source: "agent", createdAt: "2026-12-30T12:00:00.000Z" }]}
          />,
        );
      });
      expect(compactMed.root.findAllByProps({ testID: "ai-summary-expand-toggle" })).toHaveLength(1);
      // Visible text must keep stable numberOfLines=3 without an onTextLayout feedback loop; measurement runs on the unclamped one-shot probe.
      const visibleText = compactMed.root.findByProps({ testID: "ai-summary-text" });
      expect(visibleText.props.numberOfLines).toBe(3);
      expect(visibleText.props.onTextLayout).toBeUndefined();
      const probeNode = compactMed.root.findByProps({ testID: "ai-summary-measure-probe" });
      expect(probeNode.props.numberOfLines).toBeUndefined();
      await act(async () => {
        probeNode.props.onTextLayout({ nativeEvent: { lines: [{}, {}, {}] } });
      });
      expect(compactMed.root.findAllByProps({ testID: "ai-summary-expand-toggle" })).toHaveLength(0);
      expect(compactMed.root.findAllByProps({ testID: "ai-summary-measure-probe" })).toHaveLength(0);
    } finally {
      env.platform = prevPlatformForMeasure;
    }

    // NoteDetail without wsLayout or onOpenCommit passes commitActionMode="copy".
    const task = makeTask();
    env.hostHandlers.set("project-notes.task-context", async () => ({
      task, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [], summaries: sampleSummaries,
    }));
    env.hostHandlers.set("project-notes.workflows.read", async () => ({
      config: { version: 1, workflows: { default: "direct", items: {} }, space: { mode: "per-task", concurrent: 1 } }, issues: [],
    }));
    let detailNoLayout!: ReactTestRenderer;
    await act(async () => {
      detailNoLayout = create(
        <QueryClientProvider client={queryClient}>
          <NoteDetail
            theme={theme}
            hostId="test-host"
            compact={false}
            busy={false}
            item={task}
            project={{ id: "__inbox__", name: "核心项目", path: "" }}
            actions={{ open: vi.fn(), edit: vi.fn(), copy: vi.fn(), start: vi.fn(), status: vi.fn(), update: vi.fn(), remove: vi.fn(), restore: vi.fn() } as never}
          />
        </QueryClientProvider>,
      );
      await new Promise(r => setTimeout(r, 20));
    });
    const detailCommitChip = detailNoLayout.root.findByProps({ testID: "snapshot-commit-pill" });
    expect(detailCommitChip.props.accessibilityLabel).toBe(t("detailUi.copyCommit", { sha: "a1b2c3d" }));
    expect(detailCommitChip.findAllByProps({ name: "Copy" })).toHaveLength(1);
    act(() => { detailNoLayout.unmount(); });
  });

  it("P1 #12: TaskActivityFoldFrame splits headerRight onto a second row in compact mode while keeping single-row on desktop", () => {
    const actionBtn = createElement("Pressable", { testID: "fold-open-session" }, "进入会话");
    let compactFold!: ReactTestRenderer;
    act(() => {
      compactFold = create(
        <TaskActivityFoldFrame
          theme={theme}
          open={false}
          compact
          summary="3 条会话 · 修改快照 · 最近 4 版"
          foldTestID="fold-compact"
          toggleTestID="fold-compact-toggle"
          bodyTestID="fold-compact-body"
          headerRight={actionBtn}
          onToggle={vi.fn()}
        >
          {null}
        </TaskActivityFoldFrame>,
      );
    });
    const compactToggle = compactFold.root.findByProps({ testID: "fold-compact-toggle" });
    const compactStyle = compactToggle.props.style({ pressed: false, hovered: false });
    expect(compactStyle.width).toBe("100%");
    expect(compactFold.root.findAllByProps({ testID: "fold-compact-actions" })).toHaveLength(1);
    expect(compactFold.root.findAllByProps({ testID: "fold-open-session" })).toHaveLength(1);

    let desktopFold!: ReactTestRenderer;
    act(() => {
      desktopFold = create(
        <TaskActivityFoldFrame
          theme={theme}
          open={false}
          compact={false}
          summary="3 条会话"
          foldTestID="fold-desktop"
          toggleTestID="fold-desktop-toggle"
          bodyTestID="fold-desktop-body"
          headerRight={actionBtn}
          onToggle={vi.fn()}
        >
          {null}
        </TaskActivityFoldFrame>,
      );
    });
    const desktopToggle = desktopFold.root.findByProps({ testID: "fold-desktop-toggle" });
    const desktopStyle = desktopToggle.props.style({ pressed: false, hovered: false });
    expect(desktopStyle.flex).toBe(1);
    expect(desktopFold.root.findAllByProps({ testID: "fold-desktop-actions" })).toHaveLength(0);
  });

  it("P1 #13 & P1 #14 & Beta-P1-4: UnifiedTaskHeader always shows workType pill, exposes breadcrumb reparent button without duplicate parent pill, and NoteDetail opens ReparentPicker", async () => {
    const parent = makeTask({ id: "11111111-1111-4111-8111-111111111111", title: "父任务标题" });
    const subtask = makeTask({ id: "22222222-2222-4222-8222-222222222222", parentId: parent.id, title: "子任务标题", workType: "bug" });

    // With ancestors (breadcrumbs present): shows workType pill ("缺陷"), hides duplicate detail-reparent-trigger pill, and provides compact breadcrumb reparent button.
    const onOpenReparent = vi.fn();
    let subHeader!: ReactTestRenderer;
    act(() => {
      subHeader = create(
        <UnifiedTaskHeader
          theme={theme}
          item={subtask}
          ancestors={[{ id: parent.id, title: parent.title, status: parent.status }]}
          projectLabel="核心项目"
          parentTitle={parent.title}
          onOpenReparent={onOpenReparent}
        />,
      );
    });
    expect(subHeader.root.findAllByProps({ testID: "detail-breadcrumbs" })).toHaveLength(1);
    expect(subHeader.root.findAllByProps({ testID: "detail-worktype-pill" })).toHaveLength(1);
    expect(textContent(subHeader.root.findByProps({ testID: "detail-worktype-pill" }))).toContain("缺陷");
    expect(subHeader.root.findAllByProps({ testID: "detail-reparent-trigger" })).toHaveLength(0);
    const breadcrumbReparent = subHeader.root.findByProps({ testID: "detail-breadcrumb-reparent" });
    act(() => { breadcrumbReparent.props.onPress(); });
    expect(onOpenReparent).toHaveBeenCalledTimes(1);

    // Without ancestors: dead ancestors.length===0 && parentTitle branch is removed; workType pill always renders.
    let rootHeader!: ReactTestRenderer;
    act(() => {
      rootHeader = create(
        <UnifiedTaskHeader
          theme={theme}
          item={subtask}
          ancestors={[]}
          projectLabel="核心项目"
          parentTitle={parent.title}
          onOpenReparent={vi.fn()}
        />,
      );
    });
    expect(rootHeader.root.findAllByProps({ testID: "detail-reparent-trigger" })).toHaveLength(0);
    expect(rootHeader.root.findAllByProps({ testID: "detail-worktype-pill" })).toHaveLength(1);

    // NoteDetail subtask: breadcrumb reparent button opens embedded ReparentPicker and triggers onReparent.
    env.hostHandlers.set("project-notes.workflows.read", async () => ({
      config: { version: 1, workflows: { default: "direct", items: {} }, space: { mode: "per-task", concurrent: 1 } },
      issues: [],
    }));
    const onReparent = vi.fn();
    let detailTree!: ReactTestRenderer;
    act(() => {
      detailTree = create(
        <QueryClientProvider client={queryClient}>
          <NoteDetail
            theme={theme}
            hostId="test-host"
            item={subtask}
            project={{ id: "prj-1", name: "核心项目", path: "/tmp/p", retired: false }}
            actions={{ open: vi.fn(), edit: vi.fn(), remove: vi.fn(), restore: vi.fn(), copy: vi.fn(), start: vi.fn(), status: vi.fn(), update: vi.fn() } as never}
            busy={false}
            compact={false}
            allItems={[parent, subtask]}
            onReparent={onReparent}
          />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 20));
    });
    await act(async () => {
      detailTree.root.findByProps({ testID: "detail-breadcrumb-reparent" }).props.onPress();
    });
    expect(textContent(detailTree)).toContain(t("reparent.moveToTop"));
    const moveToTopBtn = detailTree.root.find(n => typeof n.type === "string" && n.props.accessibilityLabel === t("reparent.moveToTop") && typeof n.props.onPress === "function");
    await act(async () => { moveToTopBtn.props.onPress(); });
    expect(onReparent).toHaveBeenCalledWith(subtask, null);
    act(() => { detailTree.unmount(); });
    queryClient.clear();

    // TaskDialog on subtask: keeps top-bar reparent button AND uses detailUi.openInBoard instead of boot.openNotes.
    const openScreen = vi.fn();
    const callRpc = vi.fn(async (rpc: { name?: string }) => {
      if (rpc?.name === "project-notes.task-context") {
        return { task: subtask, ancestors: [parent], descendants: [], linkedSpaces: [], linkedDesigns: [], summaries: [] };
      }
      if (rpc?.name === "project-notes.taxonomy.read") return { revision: 1, pools: [samplePool], filters: [] };
      return {};
    });
    let dialogTree!: ReactTestRenderer;
    act(() => {
      dialogTree = create(
        <QueryClientProvider client={queryClient}>
          <TaskDialog
            theme={theme}
            host={{ id: "test-host", label: "test-host" } as never}
            layout={{ compact: false, platform: "web" } as never}
            itemId={subtask.id}
            openScreen={openScreen}
            rpc={callRpc as never}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 30));
    });
    expect(dialogTree.root.findAll(n => typeof n.type === "string" && n.props.testID === "task-dialog-set-parent")).toHaveLength(1);
    const openInBoardBtn = dialogTree.root.findAll(
      n => typeof n.type === "string" && n.props.accessibilityLabel === t("detailUi.openInBoard") && typeof n.props.onPress === "function",
    );
    expect(openInBoardBtn.length).toBeGreaterThanOrEqual(1);
    expect(textContent(dialogTree)).not.toContain("打开项目");
    act(() => { dialogTree.unmount(); });
  });

  it("P2 #15 & #16: TaskNewDesignModal selects archetype, DesignLinkPicker shows search-no-match + handles partial save failure, and unlinkDesignFromTask throws on missing design", async () => {
    // 1) TaskNewDesignModal archetype selection (diagram instead of hardcoded ui).
    const createRpc = vi.fn(async () => ({
      key: "dsn-arch", slug: "arch-flow", title: "架构流", directory: "/tmp", poolId: "pool:main", taskIds: ["t1"], versionId: "v1",
    }));
    let modalTree!: ReactTestRenderer;
    act(() => {
      modalTree = create(
        <QueryClientProvider client={queryClient}>
          <TaskNewDesignModal
            theme={theme}
            hostId="test-host"
            item={{ id: "11111111-1111-4111-8111-111111111111", title: "架构流" }}
            poolId="pool:main"
            open
            compact={false}
            defaultMode="manual"
            callRpc={createRpc as never}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    expect(modalTree.root.findAllByProps({ testID: "task-new-design-archetype-ui" })).toHaveLength(1);
    expect(modalTree.root.findAllByProps({ testID: "task-new-design-archetype-diagram" })).toHaveLength(1);
    expect(modalTree.root.findAllByProps({ testID: "task-new-design-archetype-spec" })).toHaveLength(1);
    await act(async () => {
      modalTree.root.findByProps({ testID: "task-new-design-archetype-diagram" }).props.onPress();
    });
    await act(async () => {
      modalTree.root.findByProps({ testID: "task-dialog-new-design-submit" }).props.onPress();
    });
    expect(createRpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "project-notes.design-library.create-blank" }),
      expect.objectContaining({ archetype: "diagram", title: "架构流" }),
    );

    // 2) unlinkDesignFromTask throws without calling update-meta when design is absent from library.
    const unlinkRpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.design-library.list") return { designs: [] };
      throw new Error(`should not invoke ${contract.name}`);
    });
    await expect(
      unlinkDesignFromTask({
        callRpc: unlinkRpc as never,
        queryClient,
        hostId: "test-host",
        taskId: "task-1",
        design: { key: "dsn-missing", slug: "ghost" },
      }),
    ).rejects.toThrow(/dsn-missing\/ghost/);
    expect(unlinkRpc.mock.calls.some(([c]) => c.name === "project-notes.design-library.update-meta")).toBe(false);

    // 3) DesignLinkPickerModal: search-no-match + clear button + partial failure resyncs state cleanly.
    const designA: DesignLibraryEntryView = {
      key: "dsn-a", slug: "alpha", title: "Alpha 界面", commit: "111", createdAt: "2026-12-30T10:00:00.000Z",
      archived: false, artboards: [], artboardRefs: [], taskIds: [],
    };
    const designB: DesignLibraryEntryView = {
      key: "dsn-b", slug: "beta", title: "Beta 流程", commit: "222", createdAt: "2026-12-30T09:00:00.000Z",
      archived: false, artboards: [], artboardRefs: [], taskIds: [],
    };
    let serverDesigns: DesignLibraryEntryView[] = [designA, designB];
    const pickerRpc = vi.fn(async (contract: { name: string }, input: any) => {
      if (contract.name === "project-notes.design-library.list") return { designs: serverDesigns };
      if (contract.name === "project-notes.design-library.update-meta") {
        if (input.slug === "alpha") {
          serverDesigns = [{ ...designA, taskIds: input.taskIds }, designB];
          return { key: "dsn-a", slug: "alpha", taskIds: input.taskIds };
        }
        throw new Error("beta save failed");
      }
      return {};
    });
    let pickerTree!: ReactTestRenderer;
    await act(async () => {
      pickerTree = create(
        <QueryClientProvider client={queryClient}>
          <DesignLinkPickerModal
            theme={theme}
            hostId="test-host"
            taskId="task-1"
            open
            callRpc={pickerRpc as never}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
      await new Promise(r => setTimeout(r, 20));
    });

    // Search non-existent query -> shows no-match + clear search, NOT linkDesignEmpty.
    const searchInput = pickerTree.root.findAllByType("TextInput" as never)[0]!;
    await act(async () => { searchInput.props.onChangeText("不存在的关键字"); });
    expect(pickerTree.root.findAllByProps({ testID: "design-link-picker-no-match" })).toHaveLength(1);
    const noMatchText = textContent(pickerTree.root.findByProps({ testID: "design-link-picker-no-match" }));
    expect(noMatchText).toContain(t("vNext.linkDesignNoMatch"));
    expect(noMatchText).not.toContain(t("vNext.linkDesignEmpty"));
    await act(async () => {
      pickerTree.root.findByProps({ testID: "design-link-picker-clear-search" }).props.onPress();
    });
    expect(pickerTree.root.findAllByProps({ testID: "design-link-option-dsn-a/alpha" })).toHaveLength(1);

    // Select both alpha & beta and save -> alpha succeeds, beta fails -> refetches & resyncs (alpha checked, beta unchecked).
    await act(async () => {
      pickerTree.root.findByProps({ testID: "design-link-option-dsn-a/alpha" }).props.onPress();
      pickerTree.root.findByProps({ testID: "design-link-option-dsn-b/beta" }).props.onPress();
    });
    await act(async () => {
      await pickerTree.root.findByProps({ testID: "design-link-picker-save" }).props.onPress();
      await new Promise(r => setTimeout(r, 20));
    });
    expect(pickerTree.root.findByProps({ testID: "design-link-option-dsn-a/alpha" }).props.accessibilityState.checked).toBe(true);
    expect(pickerTree.root.findByProps({ testID: "design-link-option-dsn-b/beta" }).props.accessibilityState.checked).toBe(false);
    expect(textContent(pickerTree)).toContain("beta save failed");
    act(() => { modalTree.unmount(); pickerTree.unmount(); });
  });

  it("Beta-P0-2, P2-4 & P2-5: preserves per-design key in multi-design status, filters ghost/archived refs in DesignLinkPickerModal, and strips ellipsis in TaskSnapshotCard overflow check", async () => {
    // 1. Beta-P0-2: designStatusList keeps each decoupled design's own key instead of overwriting with top-level status.key
    const list = designStatusList({
      branch: "main",
      commit: "abcdef1",
      updatedAt: "2026-12-30T10:00:00.000Z",
      key: "dsn-1",
      slug: "first",
      designs: [
        { key: "dsn-1", slug: "first", title: "第一份" } as never,
        { key: "dsn-2", slug: "second", title: "第二份" } as never,
        { slug: "legacy", title: "历史份" },
      ],
    });
    expect(list.map(item => `${item.key}/${item.slug}`)).toEqual(["dsn-1/first", "dsn-2/second", "dsn-1/legacy"]);

    // 2. Beta-P2-5: DesignLinkPickerModal excludes archived & missing ghost refs from selected count once list loads
    const activeA: DesignLibraryEntryView = {
      key: "dsn-a", slug: "alpha", title: "活跃稿 A", commit: "111", createdAt: "2026-12-30T10:00:00.000Z",
      archived: false, artboards: [], artboardRefs: [], taskIds: ["task-ghost-check"],
    };
    const archivedOld: DesignLibraryEntryView = {
      key: "dsn-old", slug: "archived-one", title: "已归档稿", commit: "222", createdAt: "2026-12-29T10:00:00.000Z",
      archived: true, artboards: [], artboardRefs: [], taskIds: ["task-ghost-check"],
    };
    const ghostRpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.design-library.list") return { designs: [activeA, archivedOld] };
      return {};
    });
    let ghostPicker!: ReactTestRenderer;
    act(() => {
      ghostPicker = create(
        <QueryClientProvider client={queryClient}>
          <DesignLinkPickerModal
            theme={theme}
            hostId="test-host"
            taskId="task-ghost-check"
            open
            initialLinkedRefs={["dsn-a/alpha", "dsn-old/archived-one", "dsn-missing/ghost"]}
            callRpc={ghostRpc as never}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise(r => setTimeout(r, 30));
    });
    expect(ghostPicker.root.findByProps({ testID: "design-link-option-dsn-a/alpha" }).props.accessibilityState.checked).toBe(true);
    expect(textContent(ghostPicker)).toContain(t("detail.designsTitle", { count: 1 }));
    expect(textContent(ghostPicker)).not.toContain(t("detail.designsTitle", { count: 3 }));
    act(() => { ghostPicker.unmount(); });

    // 3. Beta-P2-4 + iOS oscillation guard: Native TaskSnapshotCard measures once via unclamped probe, never oscillates on >3 lines, and never renders probe on web.
    const prevPlatform = env.platform;
    env.platform = "ios";
    try {
      const ellipsisSummary = "第一行说明进度…\n第二行记录验收\n第三行已完结";
      let snapTree!: ReactTestRenderer;
      act(() => {
        snapTree = create(
          <TaskSnapshotCard
            theme={theme}
            snapshot={null}
            autoSummary={ellipsisSummary}
          />,
        );
      });
      const probeNode = snapTree.root.findByProps({ testID: "ai-summary-measure-probe" });
      expect(probeNode.props.numberOfLines).toBeUndefined();
      // Ignore degenerate width=0 layout events before real width settles
      act(() => {
        probeNode.props.onTextLayout({
          nativeEvent: { lines: [{ text: "第", width: 0 }, { text: "一", width: 0 }, { text: "行", width: 0 }, { text: "说", width: 0 }] },
        });
      });
      expect(snapTree.root.findAllByProps({ testID: "ai-summary-measure-probe" })).toHaveLength(1);
      act(() => {
        probeNode.props.onTextLayout({
          nativeEvent: {
            lines: [
              { text: "第一行说明进度…", width: 120 },
              { text: "第二行记录验收", width: 110 },
              { text: "第三行已完结", width: 95 },
            ],
          },
        });
      });
      expect(snapTree.root.findAll(n => n.props?.accessibilityLabel === t("vNext.aiSummaryExpand"))).toHaveLength(0);
      expect(snapTree.root.findAllByProps({ testID: "ai-summary-measure-probe" })).toHaveLength(0);
      act(() => { snapTree.unmount(); });

      // 4-line summary on iOS: probe measures 4 lines once -> shows expand toggle -> unmounts probe -> visible text keeps numberOfLines=3 without re-triggering onTextLayout.
      const fourLineSummary = "完成生产库安全清理、第二阶段纯减法重构与两轮独立红蓝对抗至零阻塞缺陷，合入主仓并重载插件就绪且全量门禁通过验证。";
      let iosFourTree!: ReactTestRenderer;
      act(() => {
        iosFourTree = create(
          <TaskSnapshotCard
            theme={theme}
            compact
            snapshot={null}
            autoSummary={fourLineSummary}
          />,
        );
      });
      const visibleFour = iosFourTree.root.findByProps({ testID: "ai-summary-text" });
      expect(visibleFour.props.numberOfLines).toBe(3);
      expect(visibleFour.props.onTextLayout).toBeUndefined();
      const fourProbe = iosFourTree.root.findByProps({ testID: "ai-summary-measure-probe" });
      act(() => {
        fourProbe.props.onTextLayout({
          nativeEvent: {
            lines: [
              { text: "完成生产库安全清理、第二阶段纯减法", width: 300 },
              { text: "重构与两轮独立红蓝对抗至零阻塞缺陷，", width: 300 },
              { text: "合入主仓并重载插件就绪且全量门禁通", width: 300 },
              { text: "过验证。", width: 80 },
            ],
          },
        });
      });
      expect(iosFourTree.root.findAllByProps({ testID: "ai-summary-expand-toggle" })).toHaveLength(1);
      // Probe is immediately unmounted: impossible to ping-pong back to 3 lines!
      expect(iosFourTree.root.findAllByProps({ testID: "ai-summary-measure-probe" })).toHaveLength(0);
      expect(iosFourTree.root.findByProps({ testID: "ai-summary-text" }).props.numberOfLines).toBe(3);
      // Clicking expand switches visible text to unclamped without remounting probe
      act(() => {
        iosFourTree.root.findByProps({ testID: "ai-summary-expand-toggle" }).props.onPress();
      });
      expect(iosFourTree.root.findByProps({ testID: "ai-summary-text" }).props.numberOfLines).toBeUndefined();
      expect(iosFourTree.root.findAllByProps({ testID: "ai-summary-measure-probe" })).toHaveLength(0);
      act(() => { iosFourTree.unmount(); });

      // On Web, no native measurement probe is ever mounted (zero duplicate DOM text / Ctrl+F hits)
      env.platform = "web";
      let webTree!: ReactTestRenderer;
      act(() => {
        webTree = create(<TaskSnapshotCard theme={theme} compact snapshot={null} autoSummary={fourLineSummary} />);
      });
      expect(webTree.root.findAllByProps({ testID: "ai-summary-measure-probe" })).toHaveLength(0);
      act(() => { webTree.unmount(); });
    } finally {
      env.platform = prevPlatform;
    }
  });

  it("Batch2-2D: NoteDetail & TaskDialog share TaskLinkedDesignCardList with version-tree wording and defaultMode='manual', and root tasks expose reparent in NoteDetail", async () => {
    // 1. Verify the 5 Worker 2B boot.* i18n keys exist in BOOT_RESOURCES for both en and zh-CN.
    for (const key of [
      "chatFooterAddSubtask",
      "chatFooterSubtaskPlaceholder",
      "subtaskCommandDescription",
      "subtaskCommandArgument",
      "subtaskCreatedNotice",
    ] as const) {
      expect(BOOT_RESOURCES["zh-CN"].boot[key]).toBeTruthy();
      expect(BOOT_RESOURCES.en.boot[key]).toBeTruthy();
    }

    const rootTask = makeTask({
      id: "11111111-1111-4111-8111-111111111111",
      parentId: null,
      title: "顶层目标任务",
    });
    const peerTask = makeTask({
      id: "33333333-3333-4333-8333-333333333333",
      parentId: null,
      title: "候选上级任务",
    });
    env.hostHandlers.set("project-notes.task-context", async () => ({
      task: rootTask,
      ancestors: [],
      descendants: [],
      linkedSpaces: [],
      linkedDesigns: [
        {
          key: "dsn-11111111",
          slug: "approved-tree",
          title: "已定版方案",
          lifecycleState: "approved",
          activeBaseline: "v1.0",
          workingVersion: "v1.1",
          artboardCount: 3,
          openDecisions: 0,
        },
        {
          key: "dsn-22222222",
          slug: "working-tree",
          title: "当前草稿方案",
          lifecycleState: "drafting",
          activeBaseline: null,
          workingVersion: "v0.2",
          artboardCount: 1,
          openDecisions: 0,
        },
      ],
      summaries: [],
    }));
    env.hostHandlers.set("project-notes.workflows.read", async () => ({
      config: { version: 1, workflows: { default: "direct", items: {} }, space: { mode: "per-task", concurrent: 1 } },
      issues: [],
    }));
    env.hostHandlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [samplePool], filters: [] }));

    // 2. NoteDetail uses TaskLinkedDesignCardList, version-tree copy (已定版/当前版, zero 正式版/工作版), defaultMode="manual", and root reparent.
    const onReparent = vi.fn();
    let detailTree!: ReactTestRenderer;
    await act(async () => {
      detailTree = create(
        <QueryClientProvider client={queryClient}>
          <NoteDetail
            theme={theme}
            hostId="test-host"
            compact={false}
            busy={false}
            item={rootTask}
            project={{ id: "__inbox__", name: "核心项目", path: "" }}
            poolName="核心项目"
            pools={[{ id: "pool:main", name: "核心项目" }]}
            allItems={[rootTask, peerTask]}
            onReparent={onReparent}
            design={{
              branch: "main",
              commit: "abc1234",
              updatedAt: "2026-12-30T10:00:00.000Z",
              key: "dsn-11111111",
              slug: "approved-tree",
              designs: [
                {
                  key: "dsn-11111111",
                  slug: "approved-tree",
                  title: "已定版方案",
                  lifecycleState: "drafting",
                  activeBaseline: "v1.0",
                  workingVersion: "v1.1",
                  stageArtboards: [{ stageId: "s1", stageTitle: "S1", artboards: [{ id: "a1", title: "A1" }, { id: "a2", title: "A2" }, { id: "a3", title: "A3" }] }],
                },
                {
                  key: "dsn-22222222",
                  slug: "working-tree",
                  title: "当前草稿方案",
                  lifecycleState: "drafting",
                  activeBaseline: null,
                  workingVersion: "v0.2",
                },
              ],
            }}
            actions={{ open: vi.fn(), edit: vi.fn(), copy: vi.fn(), start: vi.fn(), status: vi.fn(), update: vi.fn(), remove: vi.fn(), restore: vi.fn() } as never}
          />
        </QueryClientProvider>,
      );
      await new Promise(r => setTimeout(r, 20));
    });

    expect(detailTree.root.findAllByType(TaskLinkedDesignCardList)).toHaveLength(1);
    const detailText = textContent(detailTree);
    expect(detailText).toContain("已定版 v1.0");
    expect(detailText).toContain("当前版 v0.2");
    expect(detailText).not.toContain("正式版");
    expect(detailText).not.toContain("工作版");

    // Root task in NoteDetail exposes detail-root-reparent (no duplicate detail-reparent-trigger or breadcrumb button) and opens ReparentPicker.
    const hostByTestId = (tree: ReactTestRenderer, id: string) =>
      tree.root.findAll(n => typeof n.type === "string" && n.props.testID === id);
    expect(hostByTestId(detailTree, "detail-root-reparent")).toHaveLength(1);
    expect(hostByTestId(detailTree, "detail-breadcrumb-reparent")).toHaveLength(0);
    expect(hostByTestId(detailTree, "detail-reparent-trigger")).toHaveLength(0);
    await act(async () => {
      hostByTestId(detailTree, "detail-root-reparent")[0]!.props.onPress();
    });
    const pickPeer = detailTree.root.find(n => typeof n.type === "string" && n.props.accessibilityLabel === "候选上级任务" && typeof n.props.onPress === "function");
    await act(async () => { pickPeer.props.onPress(); });
    expect(onReparent).toHaveBeenCalledWith(rootTask, peerTask.id);

    // Clicking "新建设计" in NoteDetail opens TaskNewDesignModal with defaultMode="manual".
    await act(async () => {
      hostByTestId(detailTree, "detail-new-design-btn")[0]!.props.onPress();
    });
    expect(hostByTestId(detailTree, "task-new-design-mode-manual")[0]!.props.accessibilityState).toMatchObject({ selected: true });
    expect(hostByTestId(detailTree, "task-dialog-new-design-submit")).toHaveLength(1);
    expect(hostByTestId(detailTree, "new-design-brief")).toHaveLength(0);
    act(() => { detailTree.unmount(); });

    // 3. TaskDialog uses the same TaskLinkedDesignCardList + defaultMode="manual" + single reparent trigger in top bar (no duplicate detail-root-reparent).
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
            itemId={rootTask.id}
            rpc={callRpc as never}
            onClose={vi.fn()}
          />
        </QueryClientProvider>,
      );
      await new Promise(r => setTimeout(r, 30));
    });
    expect(dialogTree.root.findAllByType(TaskLinkedDesignCardList)).toHaveLength(1);
    const dialogText = textContent(dialogTree);
    expect(dialogText).toContain("已定版 v1.0");
    expect(dialogText).toContain("当前版 v0.2");
    expect(dialogText).not.toContain("正式版");
    expect(dialogText).not.toContain("工作版");
    expect(hostByTestId(dialogTree, "task-dialog-set-parent")).toHaveLength(1);
    expect(hostByTestId(dialogTree, "detail-root-reparent")).toHaveLength(0);

    await act(async () => {
      hostByTestId(dialogTree, "task-dialog-new-design-btn")[0]!.props.onPress();
    });
    expect(hostByTestId(dialogTree, "task-new-design-mode-manual")[0]!.props.accessibilityState).toMatchObject({ selected: true });
    expect(hostByTestId(dialogTree, "task-dialog-new-design-submit")).toHaveLength(1);
    act(() => { dialogTree.unmount(); });
  });

  it("Batch2-2D: SpacesGlobalView sanitizes machine summaries & internal IDs with explicit AI 摘要 badge, SpaceDetailView opens TaskDialog directly without 3rd mini-card, and desktop BoardToolbar stays lean", async () => {
    // 1. SpacesGlobalView: skips machine-noise summary, cleans raw dsn/wks IDs, renders explicit AI 摘要 badge, and omits fake badge on fallback.
    let spacesTree!: ReactTestRenderer;
    act(() => {
      spacesTree = create(
        <QueryClientProvider client={queryClient}>
          <SpacesGlobalView
            theme={theme}
            hostId="test-host"
            width={1280}
            compact={false}
            loading={false}
            refreshing={false}
            pools={[samplePool]}
            poolId={null}
            onSelectPool={vi.fn()}
            search=""
            onChangeSearch={vi.fn()}
            onRefresh={vi.fn()}
            onOpenSpace={vi.fn()}
            onOpenTask={vi.fn()}
            onOpenDesign={vi.fn()}
            onJumpNeedsYou={vi.fn()}
            onDismissNeedsYou={vi.fn()}
            onClearAllNeedsYou={vi.fn()}
            spaceInbox={{
              generatedAt: "2026-12-30T12:00:00.000Z",
              needsYou: [],
              totals: { needsYouCount: 0, activeSpaces: 2, activeTasks: 3, inboxTasks: 0, todoTasks: 1, doingTasks: 2, doneTasks: 0 },
              spaces: [
                {
                  workspaceId: "ws-clean",
                  title: "结算链路会话",
                  projectId: "__inbox__",
                  poolId: "pool:main",
                  poolName: "核心项目",
                  agentId: "agent-1",
                  agentStatus: "idle",
                  attention: null,
                  archived: false,
                  summaryDigest: null,
                  linkedDesigns: [{ key: "dsn-dcac466a", slug: "checkout-ui", title: "结算界面稿", lifecycleState: "in_review", openDecisions: 0, needsDevSync: false, activeBaseline: null, workingVersion: "v1.0", taskIds: [] }],
                  linkedTasks: [
                    {
                      projectId: "__inbox__",
                      itemId: "44444444-4444-4444-8444-444444444441",
                      parentId: null,
                      poolId: null,
                      repoId: null,
                      title: "噪声任务",
                      body: "",
                      status: "doing",
                      workType: "requirement",
                      priority: "normal",
                      pinned: false,
                      revision: 1,
                      autoSummary: "当前会话已有代码改动（3 个文件），自动推进为进行中",
                      designRefs: [],
                      createdAt: "2026-12-30T11:00:00.000Z",
                      updatedAt: "2026-12-30T12:00:00.000Z",
                    },
                    {
                      projectId: "__inbox__",
                      itemId: "44444444-4444-4444-8444-444444444442",
                      parentId: null,
                      poolId: null,
                      repoId: null,
                      title: "核心联调任务",
                      body: "",
                      status: "doing",
                      workType: "requirement",
                      priority: "normal",
                      pinned: false,
                      revision: 1,
                      autoSummary: "已完成 dsn-dcac466a/checkout-ui 与 wks_abcdefgh1234 联调",
                      designRefs: [],
                      createdAt: "2026-12-30T10:00:00.000Z",
                      updatedAt: "2026-12-30T11:30:00.000Z",
                    },
                  ],
                  updatedAt: "2026-12-30T12:00:00.000Z",
                },
                {
                  workspaceId: "ws-noise-only",
                  title: "纯模板噪声会话",
                  projectId: "__inbox__",
                  poolId: "pool:main",
                  poolName: "核心项目",
                  agentId: "agent-2",
                  agentStatus: "idle",
                  attention: null,
                  archived: false,
                  summaryDigest: { text: "未见客观代码变更（无新提交且无代码改动），已拦截自动完成并保持进行中", at: "2026-12-30T11:00:00.000Z" },
                  linkedDesigns: [],
                  linkedTasks: [],
                  updatedAt: "2026-12-30T11:00:00.000Z",
                },
              ],
            }}
          />
        </QueryClientProvider>,
      );
    });
    const cleanCard = spacesTree.root.findByProps({ testID: "space-card-summary-ws-clean" });
    const cleanText = textContent(cleanCard);
    expect(cleanText).toContain("AI 摘要");
    expect(cleanText).toContain("已完成 结算界面稿 与 联调");
    expect(cleanText).not.toContain("自动推进为进行中");
    expect(cleanText).not.toContain("dsn-dcac466a");
    expect(cleanText).not.toContain("wks_abcdefgh1234");
    expect(cleanCard.findAllByProps({ testID: "ai-summary-badge" })).toHaveLength(1);

    const noiseCard = spacesTree.root.findByProps({ testID: "space-card-summary-ws-noise-only" });
    const noiseText = textContent(noiseCard);
    expect(noiseText).toContain("等待实质产出后自动归纳");
    expect(noiseText).not.toContain("已拦截自动完成");
    expect(noiseCard.findAllByProps({ testID: "ai-summary-badge" })).toHaveLength(0);
    act(() => { spacesTree.unmount(); });

    // 2. SpaceDetailView: clicking task row directly invokes onOpenTaskDetail (no 3rd mini-card / 1200-char slice), keeps subtask & spinoff reachable, and uses "生成摘要".
    const onOpenTaskDetail = vi.fn();
    const onAddSubtask = vi.fn();
    const onSpinoffTask = vi.fn();
    const cockpitTaskId = "55555555-5555-4555-8555-555555555555";
    let cockpitTree!: ReactTestRenderer;
    act(() => {
      cockpitTree = create(
        <SpaceDetailView
          theme={theme}
          compact={false}
          hostId="test-host"
          workspaceId="ws-clean"
          entry={{
            workspaceId: "ws-clean",
            title: "当前会话",
            projectId: "__inbox__",
            poolId: "pool:main",
            poolName: "核心项目",
            agentId: "agent-1",
            agentStatus: "idle",
            attention: null,
            archived: false,
            summaryDigest: null,
            linkedDesigns: [],
            linkedTasks: [{
              projectId: "__inbox__",
              itemId: cockpitTaskId,
              parentId: null,
              poolId: null,
              repoId: null,
              title: "驾驶舱主任务",
              body: "超长需求正文".repeat(300),
              status: "doing",
              workType: "requirement",
              priority: "normal",
              pinned: false,
              revision: 1,
              autoSummary: "完成首版联调",
              designRefs: [],
              createdAt: "2026-12-30T10:00:00.000Z",
              updatedAt: "2026-12-30T12:00:00.000Z",
            }],
            updatedAt: "2026-12-30T12:00:00.000Z",
          }}
          pools={[samplePool]}
          poolIdOverride={undefined}
          extraDesigns={[]}
          loading={false}
          organizing={false}
          busyIds={new Set()}
          poolBusy={false}
          undoneTasks={{}}
          wsLayout={null}
          onSelectPool={vi.fn()}
          onOrganize={vi.fn()}
          onCreateTask={vi.fn()}
          onAddSubtask={onAddSubtask}
          onSpinoffTask={onSpinoffTask}
          onCycleTaskStatus={vi.fn()}
          onReparentTask={vi.fn()}
          onUndoTask={vi.fn()}
          onOpenTaskDetail={onOpenTaskDetail}
          onOpenDesign={vi.fn()}
        />,
      );
    });
    expect(textContent(cockpitTree)).toContain("生成摘要");
    expect(textContent(cockpitTree)).not.toContain("AI 整理");
    const cockpitHost = (id: string) => cockpitTree.root.findAll(n => typeof n.type === "string" && n.props.testID === id);
    await act(async () => {
      cockpitHost(`cockpit-open-task-${cockpitTaskId}`)[0]!.props.onPress();
    });
    expect(onOpenTaskDetail).toHaveBeenCalledTimes(1);
    expect(cockpitHost("task-snapshot-card")).toHaveLength(0);

    await act(async () => {
      cockpitHost(`cockpit-add-subtask-${cockpitTaskId}`)[0]!.props.onPress();
    });
    expect(onAddSubtask).toHaveBeenCalledTimes(1);

    await act(async () => {
      cockpitHost(`cockpit-task-more-${cockpitTaskId}`)[0]!.props.onPress();
    });
    const spinoffBtn = cockpitTree.root.find(n => typeof n.type === "string" && n.props.accessibilityLabel === "摘出到新会话" && typeof n.props.onPress === "function");
    await act(async () => { spinoffBtn.props.onPress(); });
    expect(onSpinoffTask).toHaveBeenCalledTimes(1);
    act(() => { cockpitTree.unmount(); });

    // 3. Desktop BoardToolbar hides low-frequency buttons (prompt-library, multiselect, archive) while preserving core controls.
    let toolbarTree!: ReactTestRenderer;
    act(() => {
      toolbarTree = create(
        <BoardToolbar
          theme={theme}
          compact={false}
          view="board"
          isSpacesView={false}
          workCounts={{ tasks: 3, inbox: 1 }}
          designCountForFilter={2}
          activeSpacesCount={1}
          search=""
          onChangeSearch={vi.fn()}
          searchPlaceholder="搜索任务"
          syncState="live"
          filterBarOpen={false}
          filterActive={false}
          hasCollapsedActiveBar={false}
          onToggleFilterBar={vi.fn()}
          viewMenuOpen={false}
          onOpenViewMenu={vi.fn()}
          onSwitchView={vi.fn()}
          startingSpace={false}
          onStartSpace={vi.fn()}
          createLabel="新建任务"
          createDisabled={false}
          onCreate={vi.fn()}
          onOpenMore={vi.fn()}
          boardLayout
          onChangeBoardLayout={vi.fn()}
        />,
      );
    });
    expect(toolbarTree.root.findAllByProps({ testID: "filter-bar-toggle" })).toHaveLength(1);
    expect(toolbarTree.root.findAllByProps({ testID: "board-search-input" })).toHaveLength(1);
    expect(toolbarTree.root.findAllByProps({ testID: "prompt-library-button" })).toHaveLength(0);
    expect(toolbarTree.root.findAllByProps({ testID: "toolbar-multiselect" })).toHaveLength(0);
    expect(toolbarTree.root.findAllByProps({ testID: "toolbar-archive" })).toHaveLength(0);
    act(() => { toolbarTree.unmount(); });
  });
});
