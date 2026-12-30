import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import type { CallRpc } from "../client/canvas/types";
import { queryKeys } from "../client/queries/keys";

const env = vi.hoisted(() => ({
  platform: "web" as "web" | "ios",
  toasts: [] as Array<{ message: string; variant?: string }>,
  hostHandlers: new Map<string, (input: any) => Promise<unknown>>(),
  hostCalls: [] as Array<{ method: string; input: any }>,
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
  useWindowDimensions: () => ({ width: 1024, height: 800, scale: 1, fontScale: 1 }),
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
  const FlatList = ({ data, renderItem, ListEmptyComponent, ...props }: any) =>
    h(
      "FlatList",
      props,
      data.length
        ? data.slice(0, props.initialNumToRender ?? data.length).map((item: any, index: number) =>
            h("Row", { key: index }, renderItem({ item, index })),
          )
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
    useToast: () => ({
      show: (message: string, opts?: { variant?: string }) => env.toasts.push({ message, variant: opts?.variant }),
      error: (message: string) => env.toasts.push({ message, variant: "danger" }),
    }),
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
          const parsed = await contract.input.parseAsync(input);
          env.hostCalls.push({ method: contract.name, input: parsed });
          const handler = env.hostHandlers.get(contract.name);
          if (!handler) throw new Error(`unexpected ${contract.name}`);
          return contract.output.parseAsync(await handler(parsed));
        });
      }
      return cache.get(contract.name);
    },
  };
});

vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: () => createElement("CanvasView"),
}));

const { dcProps } = await import("../client/kit");
const { partitionSubtasksActiveFirst } = await import("../client/primitives/task-subtasks-section");
const { TaskSnapshotCard } = await import("../client/primitives/task-snapshot-card");
const { TaskDialog, closeDesignDialog } = await import("../client/design-popover");
const { NoteDetail } = await import("../client/detail");
const { NoteCard } = await import("../client/ui");
const { WorkTreeView } = await import("../client/tree-view");

const theme = {
  colors: Object.fromEntries(
    [
      "surface0",
      "surface1",
      "surface2",
      "border",
      "foreground",
      "foregroundMuted",
      "accent",
      "accentForeground",
      "statusSuccess",
      "statusWarning",
      "statusDanger",
    ].map(key => [key, "#000000"]),
  ),
} as never;

const NOW = "2026-12-30T08:00:00.000Z";
const PARENT_ID = "11111111-1111-4111-8111-111111111111";
const CHILD_DOING_ID = "22222222-2222-4222-8222-222222222213";
const PROJECT_ID = "prj_xiaopai";

const makeItem = (patch: Partial<BoardItem> = {}): BoardItem => ({
  id: PARENT_ID,
  projectId: PROJECT_ID,
  poolId: PROJECT_ID,
  repoId: PROJECT_ID,
  revision: 3,
  kind: "task",
  title: "小派 v2 全量架构重构",
  body: "核心需求正文内容",
  status: "doing",
  workType: "requirement",
  priority: "normal",
  pinned: false,
  parentId: null,
  completedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
  deletedAt: null,
  ...patch,
});

function makeSubtask(index: number, patch: Partial<BoardItem> = {}): BoardItem {
  const suffix = String(index).padStart(2, "0");
  return makeItem({
    id: `22222222-2222-4222-8222-2222222222${suffix}`,
    parentId: PARENT_ID,
    title: `v${index} 阶段交付子任务`,
    body: `子任务 ${index} 详细说明`,
    status: "done",
    completedAt: NOW,
    updatedAt: `2026-12-${String(Math.min(28, 10 + index)).padStart(2, "0")}T08:00:00.000Z`,
    revision: 1,
    ...patch,
  });
}

const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const texts = (root: ReactTestInstance): string[] =>
  root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((c): c is string => typeof c === "string");
const pressTestId = async (root: ReactTestInstance, testID: string) => {
  const node = root.findAll(n => n.props.testID === testID && typeof n.props.onPress === "function")[0];
  if (!node) throw new Error(`No pressable node with testID=${testID}`);
  await act(async () => {
    await node.props.onPress();
  });
};
const pressLabel = async (root: ReactTestInstance, label: string) => {
  const node = root.findAll(n => is(n, "Pressable") && n.props.accessibilityLabel === label)[0];
  if (!node) throw new Error(`No Pressable with accessibilityLabel=${label}`);
  await act(async () => {
    await node.props.onPress();
  });
};
const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
};

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

const mounted: ReactTestRenderer[] = [];
function track(renderer: ReactTestRenderer): ReactTestRenderer {
  mounted.push(renderer);
  return renderer;
}

beforeEach(() => {
  env.platform = "web";
  env.toasts.length = 0;
  env.hostHandlers.clear();
  env.hostCalls.length = 0;
  closeDesignDialog();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  while (mounted.length > 0) {
    const r = mounted.pop()!;
    act(() => {
      r.unmount();
    });
  }
});

describe("1. partitionSubtasksActiveFirst (d-subtasks = active-first)", () => {
  it("handles 16 subtasks (15 done + 1 doing): pins doing on top, folds 15 done, expands cleanly", () => {
    const subtasks: BoardItem[] = [
      ...Array.from({ length: 12 }, (_, i) => makeSubtask(i + 1, { status: "done" })),
      makeSubtask(13, { id: CHILD_DOING_ID, title: "v13 端到端链路收口", status: "doing", completedAt: null }),
      ...Array.from({ length: 3 }, (_, i) => makeSubtask(i + 14, { status: "done" })),
    ];

    const collapsed = partitionSubtasksActiveFirst(subtasks, { rootId: PARENT_ID, expanded: false });
    expect(collapsed.rollup.totalDescendants).toBe(16);
    expect(collapsed.rollup.doneDescendants).toBe(15);
    expect(collapsed.rollup.doingDescendants).toBe(1);
    expect(collapsed.rollup.progressPct).toBe(94);
    expect(collapsed.visibleNodes.map(n => n.item.id)).toEqual([CHILD_DOING_ID]);
    expect(collapsed.hiddenDoneNodes).toHaveLength(15);
    expect(collapsed.hasHiddenDone).toBe(true);
    expect(collapsed.canCollapseDone).toBe(false);

    const expanded = partitionSubtasksActiveFirst(subtasks, { rootId: PARENT_ID, expanded: true });
    expect(expanded.visibleNodes).toHaveLength(16);
    expect(expanded.visibleNodes[0]!.item.id).toBe(CHILD_DOING_ID);
    expect(expanded.hiddenDoneNodes).toHaveLength(0);
    expect(expanded.hasHiddenDone).toBe(false);
    expect(expanded.canCollapseDone).toBe(true);
  });

  it("orders active subtasks doing > todo > inbox while folding done leaves", () => {
    const items: BoardItem[] = [
      makeSubtask(1, { id: "sub-done", status: "done" }),
      makeSubtask(2, { id: "sub-inbox", status: "inbox", completedAt: null }),
      makeSubtask(3, { id: "sub-todo", status: "todo", completedAt: null }),
      makeSubtask(4, { id: "sub-doing", status: "doing", completedAt: null }),
    ];

    const part = partitionSubtasksActiveFirst(items, { rootId: PARENT_ID, expanded: false });
    expect(part.visibleNodes.map(n => n.item.id)).toEqual(["sub-doing", "sub-todo", "sub-inbox"]);
    expect(part.hiddenDoneNodes.map(n => n.item.id)).toEqual(["sub-done"]);
  });

  it("shows first 3 when all subtasks are done and > 3, and all when <= 3", () => {
    const fiveDone = Array.from({ length: 5 }, (_, i) => makeSubtask(i + 1, { status: "done" }));
    const folded = partitionSubtasksActiveFirst(fiveDone, { rootId: PARENT_ID, expanded: false });
    expect(folded.visibleNodes).toHaveLength(3);
    expect(folded.hiddenDoneNodes).toHaveLength(2);
    expect(folded.hasHiddenDone).toBe(true);

    const unFolded = partitionSubtasksActiveFirst(fiveDone, { rootId: PARENT_ID, expanded: true });
    expect(unFolded.visibleNodes).toHaveLength(5);
    expect(unFolded.canCollapseDone).toBe(true);

    const threeDone = fiveDone.slice(0, 3);
    const small = partitionSubtasksActiveFirst(threeDone, { rootId: PARENT_ID, expanded: false });
    expect(small.visibleNodes).toHaveLength(3);
    expect(small.hasHiddenDone).toBe(false);
  });

  it("retains a done parent node in activeNodes when it has an active grandchild", () => {
    const doneParent = makeSubtask(1, { id: "sub-parent", status: "done" });
    const activeGrandchild = makeSubtask(2, { id: "sub-grandchild", parentId: "sub-parent", status: "todo", completedAt: null });
    const doneLeaf = makeSubtask(3, { id: "sub-leaf-done", status: "done" });

    const part = partitionSubtasksActiveFirst([doneParent, activeGrandchild, doneLeaf], { rootId: PARENT_ID, expanded: false });
    expect(part.visibleNodes.map(n => n.item.id)).toEqual(["sub-parent", "sub-grandchild"]);
    expect(part.hiddenDoneNodes.map(n => n.item.id)).toEqual(["sub-leaf-done"]);
  });
});

describe("2. TaskSnapshotCard (d-docsplace = folded) & dcProps", () => {
  it("returns dataSet.dcId on web and empty object on native", () => {
    env.platform = "web";
    expect(dcProps("unified-task-sheet")).toEqual({ dataSet: { dcId: "unified-task-sheet" } });
    env.platform = "ios";
    expect(dcProps("unified-task-sheet")).toEqual({});
  });

  it("renders clean AI summary stream with explicit source badges, lightweight commit chip, and zero L3 engineering noise", async () => {
    const item = makeItem({
      autoSummary: "已完成核心统一重构与状态矩阵覆盖",
      snapshot: {
        goal: "统一任务详情与子任务展示",
        branch: "feat/unify",
        headCommit: "abc1234567890",
        completed: ["抽离 UnifiedTaskHeader", "落地 active-first 子任务"],
        verified: "vitest 全部通过",
        nextSteps: ["执行最终 chunk 构建与全量验收"],
        pitfalls: ["检查 dialogs-chunk 体积预算"],
        authorityRefs: [
          "dsn-4c15d44c/task-ux-concept-unification",
          "dsn-abcdef01/secondary-spec",
          "docs/architecture/task-unification.md",
          "spec/ir/apis/tasks.yaml",
          "client/detail.tsx",
        ],
        updatedAt: NOW,
      },
    });

    const onOpenCommit = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = track(
        create(
          createElement(TaskSnapshotCard, {
            theme,
            snapshot: item.snapshot,
            autoSummary: item.autoSummary,
            linkedDesigns: [{ key: "dsn-4c15d44c", slug: "task-ux-concept-unification" }],
            onOpenCommit,
          }),
        ),
      );
    });
    const root = renderer.root;

    const shown = texts(root).join("\n");
    expect(shown).toContain("AI 会话摘要");
    expect(shown).toContain("AI 摘要");
    expect(shown).toContain("已完成核心统一重构与状态矩阵覆盖");
    expect(shown).toContain("feat/unify @ abc1234");
    // Zero L3 noise: no goal, completed[], verified, nextSteps, pitfalls, authorityRefs, or nested trace drawer.
    expect(shown).not.toContain("执行最终 chunk 构建与全量验收");
    expect(shown).not.toContain("检查 dialogs-chunk 体积预算");
    expect(shown).not.toContain("task-unification.md");
    expect(shown).not.toContain("tasks.yaml");
    expect(shown).not.toContain("secondary-spec");
    expect(shown).not.toContain("detail.tsx");
    expect(root.findAll(n => n.props.testID === "snapshot-log-toggle")).toHaveLength(0);
    expect(root.findAll(n => n.props.testID === "snapshot-log-body")).toHaveLength(0);
    expect(root.findAll(n => n.props.testID === "snapshot-refs-list")).toHaveLength(0);

    // Check data-dc-id hooks & commit pointer click on web.
    expect(root.findAll(n => n.props.dataSet?.dcId === "section-summary")).toHaveLength(1);
    expect(root.findAll(n => n.props.dataSet?.dcId === "commit-chip")).toHaveLength(1);
    await pressTestId(root, "snapshot-commit-pill");
    expect(onOpenCommit).toHaveBeenCalledWith("abc1234567890");
  });
});

describe("3. TaskDialog 统一浮窗（16+ 子任务 / 富设计稿 / 统一编辑表单 / 状态矩阵）", () => {
  it("supports 16 subtasks: progress 15/16 (94%), expand/collapse, optimistic status toggle + rollback, drill-down + breadcrumb back, and inline quick-add", async () => {
    const parentTask = makeItem({
      title: "小派 v2 迭代总控",
      autoSummary: "已完成前 15 个版本，v13 正在收口",
      body: "小派 v2 详细背景",
    });
    const childDoing = makeSubtask(13, {
      id: CHILD_DOING_ID,
      title: "v13 端到端链路收口",
      status: "doing",
      completedAt: null,
    });
    const allSubtasks: BoardItem[] = [
      ...Array.from({ length: 12 }, (_, i) => makeSubtask(i + 1, { status: "done" })),
      childDoing,
      ...Array.from({ length: 3 }, (_, i) => makeSubtask(i + 14, { status: "done" })),
    ];

    let failNextWrite = false;
    let createCounter = 0;
    const writeOps: Array<any> = [];

    const rpc = vi.fn(async (contract: PluginRpcContract, input: any) => {
      if (contract.name === "project-notes.task-context") {
        if (input.itemId === CHILD_DOING_ID) {
          return {
            task: childDoing,
            ancestors: [{ id: PARENT_ID, title: parentTask.title, status: parentTask.status }],
            descendants: [],
            linkedSpaces: [],
            linkedDesigns: [],
          };
        }
        return {
          task: parentTask,
          ancestors: [],
          descendants: allSubtasks,
          linkedSpaces: [],
          linkedDesigns: [],
        };
      }
      if (contract.name === "project-notes.write") {
        writeOps.push(input.operation);
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error("网络超时，写入失败");
        }
        if (input.operation.type === "update") {
          const target = allSubtasks.find(s => s.id === input.operation.id) ?? parentTask;
          return {
            itemId: target.id,
            item: { ...target, ...input.operation.fields, revision: target.revision + 1 },
          };
        }
        if (input.operation.type === "create") {
          createCounter += 1;
          const createdId = `33333333-3333-4333-8333-33333333330${createCounter}`;
          const createdItem = makeItem({
            id: createdId,
            parentId: input.operation.fields.parentId ?? PARENT_ID,
            title: input.operation.fields.title,
            body: "",
            status: "todo",
            revision: 1,
          });
          allSubtasks.push(createdItem);
          return { itemId: createdId, item: createdItem };
        }
      }
      throw new Error(`unexpected ${contract.name}`);
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(
        create(
          createElement(
            QueryClientProvider,
            { client },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              pools: [{ id: PROJECT_ID, name: "小派项目", color: "blue", order: 0, createdAt: NOW, repoIds: [PROJECT_ID] }],
              repos: [{ id: PROJECT_ID, name: "xiaopai-repo" }],
              rpc: rpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await flush();

    // 1) Active-first default view: progress 15/16 · 94%, only doing item visible + highlighted badge.
    const initialText = texts(r.root).join("\n");
    expect(initialText).toContain("15/16 · 94%");
    expect(initialText).toContain("v13 端到端链路收口");
    expect(initialText).toContain("进行中");
    expect(initialText).toContain("展开其余 15 项已完成子任务");
    expect(r.root.findAll(n => typeof n.props.testID === "string" && n.props.testID.startsWith("detail-subtask-"))).toHaveLength(1);
    expect(r.root.findAll(n => n.props.dataSet?.dcId === "unified-task-sheet")).toHaveLength(1);
    expect(r.root.findAll(n => n.props.dataSet?.dcId === "subtask-progress")).toHaveLength(1);

    // 2) Expand all 16 subtasks -> then collapse back to 1.
    await pressTestId(r.root, "detail-subtasks-expand-all");
    expect(r.root.findAll(n => typeof n.props.testID === "string" && n.props.testID.startsWith("detail-subtask-"))).toHaveLength(16);
    await pressTestId(r.root, "detail-subtasks-collapse-done");
    expect(r.root.findAll(n => typeof n.props.testID === "string" && n.props.testID.startsWith("detail-subtask-"))).toHaveLength(1);

    // 3) Optimistic status toggle rollback on RPC error.
    failNextWrite = true;
    await pressTestId(r.root, `subtask-status-${CHILD_DOING_ID}`);
    await flush();
    expect(texts(r.root).join("\n")).toContain("网络超时，写入失败");
    expect(texts(r.root).join("\n")).toContain("15/16 · 94%");

    // 4) Drill-down into child subtask -> breadcrumb appears -> click parent breadcrumb returns to parent.
    await pressLabel(r.root, "v13 端到端链路收口");
    await flush();
    expect(r.root.findAll(n => n.props.testID === "detail-breadcrumbs")).toHaveLength(1);
    expect(r.root.findAll(n => n.props.dataSet?.dcId === "task-breadcrumbs")).toHaveLength(1);
    expect(texts(r.root).join("\n")).toContain("子任务 13 详细说明");

    await pressTestId(r.root, `detail-breadcrumb-${PARENT_ID}`);
    await flush();
    expect(texts(r.root).join("\n")).toContain("小派 v2 详细背景");

    // 5) Inline quick-add subtask: error preserves input, retry succeeds and appends new subtask.
    await pressTestId(r.root, "detail-add-subtask-footer");
    const quickInput = r.root.findAll(n => is(n, "TextInput"))[0]!;
    await act(async () => {
      quickInput.props.onChangeText("v17 新增自动化压测");
    });

    failNextWrite = true;
    await pressTestId(r.root, "subtask-inline-submit");
    await flush();
    expect(texts(r.root).join("\n")).toContain("网络超时，写入失败");
    // Input form remains open and preserves draft across error -> retry succeeds without re-typing!
    expect(r.root.findAll(n => n.props.testID === "subtask-inline-form")).toHaveLength(1);

    await pressTestId(r.root, "subtask-inline-submit");
    await flush();
    expect(writeOps.at(-1)).toMatchObject({
      type: "create",
      fields: expect.objectContaining({
        title: "v17 新增自动化压测",
        parentId: PARENT_ID,
      }),
    });
    expect(texts(r.root).join("\n")).toContain("v17 新增自动化压测");
    expect(texts(r.root).join("\n")).toContain("15/17");
  });

  it("renders rich design card (lifecycle, artboardCount, openDecisions) and deduplicates it from snapshot", async () => {
    const onOpenDesign = vi.fn();
    const taskWithDesign = makeItem({
      title: "词啃啃管理后台改版",
      autoSummary: "已完成信息架构初稿",
      snapshot: {
        completed: ["输出 4 张画板"],
        nextSteps: ["拍板 2 个待决策问题"],
        authorityRefs: ["dsn-dcac466a/can-word-admin-design", "docs/spec.md"],
        updatedAt: NOW,
      },
    });
    const rpc = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.task-context") {
        return {
          task: taskWithDesign,
          ancestors: [],
          descendants: [],
          linkedSpaces: [],
          linkedDesigns: [
            {
              key: "dsn-dcac466a",
              slug: "can-word-admin-design",
              title: "词啃啃管理后台设计",
              lifecycleState: "in_review",
              openDecisions: 2,
              artboardCount: 4,
              workingVersion: "v1.0",
            },
          ],
        };
      }
      throw new Error(`unexpected ${contract.name}`);
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(
        create(
          createElement(
            QueryClientProvider,
            { client },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              onOpenDesign,
              rpc: rpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await flush();

    const designCard = r.root.find(n => n.props.testID === "task-dialog-designs");
    const cardText = texts(designCard).join(" ");
    expect(cardText).toContain("词啃啃管理后台设计");
    expect(cardText).toContain("设计待确认");
    expect(cardText).toContain("4 张画板");
    expect(cardText).toContain("v1.0");
    expect(cardText).toContain("2 待拍板");
    expect(cardText).toContain("查看画布");

    await pressLabel(designCard, "词啃啃管理后台设计");
    expect(onOpenDesign).toHaveBeenCalledWith(expect.objectContaining({ key: "dsn-dcac466a", slug: "can-word-admin-design" }));

    // Snapshot card shows clean AI summary with explicit source badge and zero L3 authorityRefs noise.
    const allText = texts(r.root).join("\n");
    expect(allText).toContain("AI 会话摘要");
    expect(allText).toContain("AI 摘要");
    expect(allText).toContain("已完成信息架构初稿");
    expect(allText).not.toContain("参考文档");
    expect(allText).not.toContain("docs/spec.md");
  });

  it("supports M:N DesignLinkPickerModal in TaskDialog while preserving existing other taskIds on linked designs (AC-G2)", async () => {
    const OTHER_TASK_ID = "99999999-9999-4999-8999-999999999999";
    const metaUpdates: Array<any> = [];
    const rpc = vi.fn(async (contract: PluginRpcContract, input: any) => {
      if (contract.name === "project-notes.task-context") {
        return {
          task: makeItem({ title: "双向设计关联验证任务" }),
          ancestors: [],
          descendants: [],
          linkedSpaces: [],
          linkedDesigns: [
            { key: "dsn-a", slug: "design-a", title: "已有设计 A", lifecycleState: "drafting", openDecisions: 0 },
          ],
          summaries: [],
        };
      }
      if (contract.name === "project-notes.design-library.list") {
        return {
          designs: [
            {
              key: "dsn-a",
              slug: "design-a",
              title: "已有设计 A",
              kind: "design",
              commit: "111",
              createdAt: NOW,
              updatedAt: NOW,
              archived: false,
              artboards: [],
              artboardRefs: [],
              taskIds: [OTHER_TASK_ID, PARENT_ID],
            },
            {
              key: "dsn-b",
              slug: "design-b",
              title: "跨任务共享设计 B",
              kind: "design",
              commit: "222",
              createdAt: NOW,
              updatedAt: NOW,
              archived: false,
              artboards: [],
              artboardRefs: [],
              taskIds: [OTHER_TASK_ID],
            },
          ],
        };
      }
      if (contract.name === "project-notes.design-library.update-meta") {
        metaUpdates.push(input);
        return { key: input.key, slug: input.slug, taskIds: input.taskIds };
      }
      throw new Error(`unexpected ${contract.name}`);
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(
        create(
          createElement(
            QueryClientProvider,
            { client },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              rpc: rpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await flush();

    // Open DesignLinkPickerModal via "关联已有设计".
    await pressTestId(r.root, "task-dialog-link-design-btn");
    await flush();
    expect(r.root.findAll(n => n.props.testID === "design-link-picker-modal")).toHaveLength(1);

    // Check design B (preserving OTHER_TASK_ID) and uncheck design A (preserving OTHER_TASK_ID).
    await pressTestId(r.root, "design-link-option-dsn-a/design-a");
    await pressTestId(r.root, "design-link-option-dsn-b/design-b");
    await pressTestId(r.root, "design-link-picker-save");
    await flush();

    expect(metaUpdates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "dsn-a", slug: "design-a", taskIds: [OTHER_TASK_ID] }),
        expect.objectContaining({ key: "dsn-b", slug: "design-b", taskIds: [OTHER_TASK_ID, PARENT_ID] }),
      ]),
    );
    expect(env.toasts.some(entry => entry.message === "已更新关联设计稿")).toBe(true);
  });

  it("uses UnifiedTaskInlineEditor (EditorForm) natively, preserves draft on save error, and saves cleanly on retry", async () => {
    const taskItem = makeItem({ title: "原始任务标题", body: "原始任务正文内容" });
    const onTaskUpdated = vi.fn();
    let shouldFail = true;
    const writes: any[] = [];

    const rpc = vi.fn(async (contract: PluginRpcContract, input: any) => {
      if (contract.name === "project-notes.task-context") {
        return { task: taskItem, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [] };
      }
      if (contract.name === "project-notes.write") {
        writes.push(input.operation);
        if (shouldFail) {
          shouldFail = false;
          throw new Error("服务器拒绝保存（版本冲突）");
        }
        return {
          itemId: taskItem.id,
          item: { ...taskItem, ...input.operation.fields, revision: taskItem.revision + 1 },
        };
      }
      throw new Error(`unexpected ${contract.name}`);
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(
        create(
          createElement(
            QueryClientProvider,
            { client },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              pools: [{ id: PROJECT_ID, name: "小派项目", color: "blue", order: 0, createdAt: NOW, repoIds: [PROJECT_ID] }],
              repos: [{ id: PROJECT_ID, name: "xiaopai-repo" }],
              onTaskUpdated,
              rpc: rpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await flush();

    // Enter unified edit mode without any external renderEditor prop.
    await pressTestId(r.root, "task-dialog-edit");
    expect(r.root.findAll(n => n.props.dataSet?.dcId === "unified-edit-form")).toHaveLength(1);

    const inputs = r.root.findAll(n => is(n, "TextInput"));
    expect(inputs.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      inputs[0]!.props.onChangeText("修改后的任务标题");
      inputs[1]!.props.onChangeText("修改后的完整正文，绝不能丢失");
    });

    // First save fails -> stays in edit mode, shows error banner, retains edited draft without resetting inputs.
    await pressTestId(r.root, "task-dialog-edit-save");
    await flush();
    expect(texts(r.root).join("\n")).toContain("服务器拒绝保存（版本冲突）");
    expect(r.root.findAll(n => n.props.dataSet?.dcId === "unified-edit-form")).toHaveLength(1);

    // Retry immediately without re-typing -> proves user's draft title & body were preserved intact!
    await pressTestId(r.root, "task-dialog-edit-save");
    await flush();
    expect(writes.at(-1)).toMatchObject({
      type: "update",
      fields: expect.objectContaining({
        title: "修改后的任务标题",
        body: "修改后的完整正文，绝不能丢失",
      }),
    });
    expect(r.root.findAll(n => n.props.dataSet?.dcId === "unified-edit-form")).toHaveLength(0);
    expect(onTaskUpdated).toHaveBeenCalledWith(
      expect.objectContaining({ title: "修改后的任务标题", body: "修改后的完整正文，绝不能丢失" }),
    );
  });

  it("covers state matrix: loading skeleton closable, pure blank guide (no '没有正文'), AI undo, and trashed read-only mode", async () => {
    // A. Loading state: close button always clickable while task-context RPC is pending.
    const onClose = vi.fn();
    const pendingRpc = vi.fn(() => new Promise(() => {}));
    const loadingClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let loadingR!: ReactTestRenderer;
    await act(async () => {
      loadingR = track(
        create(
          createElement(
            QueryClientProvider,
            { client: loadingClient },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              onClose,
              rpc: pendingRpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await pressLabel(loadingR.root, "关闭");
    expect(onClose).toHaveBeenCalledTimes(1);

    // B. Pure blank task (title only, no designs/summary/subtasks/body): shows concise empty-body CTA ("填写任务描述"), NEVER "没有正文".
    const blankTask = makeItem({ title: "纯标题新建任务", body: "", autoSummary: undefined, snapshot: null });
    const blankRpc = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.task-context") {
        return { task: blankTask, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [] };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const blankClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let blankR!: ReactTestRenderer;
    await act(async () => {
      blankR = track(
        create(
          createElement(
            QueryClientProvider,
            { client: blankClient },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              rpc: blankRpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await flush();
    expect(blankR.root.findAll(n => n.props.testID === "task-dialog-empty-body-btn")).toHaveLength(1);
    expect(texts(blankR.root).join("\n")).toContain("填写任务描述");
    expect(texts(blankR.root).join("\n")).not.toContain("没有正文");

    // C. AI auto-transition undo strip calls undoTaskTransitionRpc.
    const autoTask = makeItem({
      title: "AI 自动结项任务",
      status: "done",
      body: "",
      autoSummary: "AI 自动判定已完成",
      lastActor: "reconciler",
      lastAutoTransition: {
        from: "doing",
        to: "done",
        reason: "代码已合并",
        at: NOW,
      },
    });
    const undoRpc = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.task-context") {
        return { task: autoTask, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [] };
      }
      if (contract.name === "project-notes.task.undo-auto-transition") {
        return { ok: true, restoredStatus: "doing" };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const undoClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let undoR!: ReactTestRenderer;
    await act(async () => {
      undoR = track(
        create(
          createElement(
            QueryClientProvider,
            { client: undoClient },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              rpc: undoRpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await flush();
    // Empty body never renders "没有正文"; offers clean 填写任务描述 action.
    expect(texts(undoR.root).join("\n")).not.toContain("没有正文");
    expect(undoR.root.findAll(n => n.props.testID === "task-dialog-empty-body-btn")).toHaveLength(1);

    await pressTestId(undoR.root, `note-undo-auto-${PARENT_ID}`);
    await flush();
    expect(undoRpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "project-notes.task.undo-auto-transition" }),
      { projectId: PROJECT_ID, itemId: PARENT_ID },
    );

    // D. Trashed read-only task: hides edit pencil, status dropdown, add-subtask; provides restore & 2-step purge.
    const trashedTask = makeItem({ title: "已删除任务", deletedAt: NOW, body: "归档说明" });
    const trashedOps: any[] = [];
    const trashedRpc = vi.fn(async (contract: PluginRpcContract, input: any) => {
      if (contract.name === "project-notes.task-context") {
        return { task: trashedTask, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [] };
      }
      if (contract.name === "project-notes.write") {
        trashedOps.push(input.operation);
        return { itemId: trashedTask.id, item: { ...trashedTask, deletedAt: null, revision: trashedTask.revision + 1 } };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const trashedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let trashR!: ReactTestRenderer;
    await act(async () => {
      trashR = track(
        create(
          createElement(
            QueryClientProvider,
            { client: trashedClient },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              rpc: trashedRpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await flush();
    expect(trashR.root.findAll(n => n.props.testID === "task-dialog-edit")).toHaveLength(0);
    expect(trashR.root.findAll(n => n.props.testID === "detail-status-trigger")).toHaveLength(0);
    expect(trashR.root.findAll(n => n.props.testID === "detail-add-subtask-footer")).toHaveLength(0);
    expect(trashR.root.findAll(n => n.props.testID === "task-dialog-trash-actions")).toHaveLength(1);

    await pressTestId(trashR.root, "task-dialog-restore");
    await flush();
    expect(trashedOps.at(-1)).toMatchObject({ type: "restore", id: PARENT_ID });
  });
});

describe("4. NoteDetail 与 TaskDialog 100% 同构 5 块顺序校验 (AC-U1~U4)", () => {
  it("renders Header -> Body -> Subtasks -> Designs -> AI Summary in exact canonical 5-block order", async () => {
    const parent = makeItem({
      title: "看板主任务",
      body: "这是需求正文，应置顶在第 2 块",
      autoSummary: "核心进展摘要文本",
      snapshot: { branch: "feat/vnext", headCommit: "abc1234", updatedAt: NOW },
    });
    const child = makeSubtask(1, { title: "子任务条目", status: "doing", autoSummary: "子任务进行中摘要", completedAt: null });
    const workflowConfig = {
      version: 1 as const,
      space: { mode: "per-pool" as const, isolation: "local" as const, concurrent: 1, title: "{{pool.name}}" },
      roles: { orchestrator: "implementation" },
      skills: { roots: [], default: [] },
      workflows: {
        default: "direct",
        items: { direct: { name: "direct", stages: [{ id: "implement", role: "orchestrator" }] } },
      },
      templates: { task: "{title}", parent: "{title}", syncNote: "", analyze: "{}", designDoc: "" },
    };

    env.hostHandlers.set("project-notes.workflows.read", async () => ({
      revision: 1,
      config: workflowConfig,
      defaults: workflowConfig,
      issues: [],
    }));
    env.hostHandlers.set("project-notes.launches", async () => ({ revision: "r-1", records: [], agents: [] }));
    env.hostHandlers.set("project-notes.space-panel", async () => ({ spaces: [], log: [] }));

    const actions = {
      start: vi.fn(),
      copy: vi.fn(),
      update: vi.fn(),
      status: vi.fn(),
      edit: vi.fn(),
      remove: vi.fn(),
      restore: vi.fn(),
      open: vi.fn(),
      startPrompt: vi.fn(),
      snapshot: vi.fn(),
    };

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(
        create(
          createElement(
            QueryClientProvider,
            { client },
            createElement(NoteDetail, {
              theme,
              hostId: "srv-1",
              item: parent,
              project: { id: PROJECT_ID, name: "小派项目", path: "/repo/xiaopai" },
              actions: actions as never,
              busy: false,
              compact: false,
              allItems: [parent, child],
              design: {
                key: "dsn-4c15d44c",
                slug: "task-ux-concept-unification",
                title: "统一任务详情设计",
                branch: "main",
                commit: "abc1234",
                updatedAt: NOW,
                lifecycleState: "locked",
                activeBaseline: "v1.0",
                workingVersion: "v1.0",
                openDecisions: 0,
                openComments: 0,
                reportCount: 0,
                needsDevSync: false,
              },
              onOpenDesign: vi.fn(),
            } as never),
          ),
        ),
      );
    });
    await flush(8);

    const dcIdsInRenderOrder = r.root
      .findAll(n => typeof n.props.dataSet?.dcId === "string")
      .map(n => n.props.dataSet.dcId as string);

    const idxHeader = dcIdsInRenderOrder.indexOf("task-header-block");
    const idxBody = dcIdsInRenderOrder.indexOf("section-body");
    const idxSubtasks = dcIdsInRenderOrder.indexOf("section-subtasks");
    const idxDesigns = dcIdsInRenderOrder.indexOf("section-designs");
    const idxSummary = dcIdsInRenderOrder.indexOf("section-summary");

    expect(idxHeader).toBeGreaterThanOrEqual(0);
    expect(idxBody).toBeGreaterThan(idxHeader);
    expect(idxSubtasks).toBeGreaterThan(idxBody);
    expect(idxDesigns).toBeGreaterThan(idxSubtasks);
    expect(idxSummary).toBeGreaterThan(idxDesigns);
    // Active subtask displays its 1-line summary right under its title.
    expect(texts(r.root)).toContain("子任务进行中摘要");
  });

  it("audit regressions: strips L3 authorityRefs, preserves edit draft on background revision bump, and invalidates ancestor context", async () => {
    // 1. Snapshot containing only L3 fields & authorityRefs renders nothing.
    let snapR!: ReactTestRenderer;
    await act(async () => {
      snapR = track(
        create(
          createElement(TaskSnapshotCard, {
            theme,
            autoSummary: "",
            snapshot: {
              updatedAt: NOW,
              completed: ["完成观测日志"],
              nextSteps: ["上线退避策略"],
              authorityRefs: ["docs/release-retry-runbook.md"],
            },
            onOpenRef: () => undefined,
          }),
        ),
      );
    });
    expect(snapR.toJSON()).toBeNull();

    // 2. Host TaskDialog edits preserve draft across revision bump & invalidate parent context on save.
    const parentId = "44444444-0000-4000-8000-000000000001";
    const childId = "44444444-0000-4000-8000-000000000002";
    const parent = makeItem({ id: parentId, title: "父任务", status: "doing" });
    const childRev1 = makeItem({
      id: childId,
      parentId,
      title: "子任务初版",
      body: "![img](media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)\n正文",
      status: "doing",
      revision: 1,
      repoId: PROJECT_ID,
    });
    const childRev2 = { ...childRev1, title: "后台对账改写标题", revision: 2 };

    let currentChild = childRev1;
    let mediaCalls = 0;
    env.hostHandlers.set("project-notes.media.read", async () => {
      mediaCalls += 1;
      return { images: [] };
    });
    env.hostHandlers.set("project-notes.projects", async () => ({
      projects: [{ id: PROJECT_ID, name: "xiaopai-lecture", path: "/repo/xiaopai" }],
    }));
    env.hostHandlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [], filters: [] }));
    env.hostHandlers.set("project-notes.task-context", async (input: unknown) => {
      const { itemId } = input as { itemId: string };
      if (itemId === childId) {
        return { task: currentChild, ancestors: [parent], descendants: [], linkedSpaces: [], linkedDesigns: [] };
      }
      return { task: parent, ancestors: [], descendants: [currentChild], linkedSpaces: [], linkedDesigns: [] };
    });
    env.hostHandlers.set("project-notes.write", async (input: unknown) => {
      const req = input as { operation: { fields?: { title?: string } } };
      currentChild = { ...currentChild, title: req.operation.fields?.title ?? currentChild.title, revision: currentChild.revision + 1 };
      return {
        compact: true,
        board: { projectId: PROJECT_ID, revision: 2, items: [currentChild] },
        item: currentChild,
        itemId: childId,
        replayed: false,
      };
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Pre-populate parent context cache to verify ancestor invalidation after editing child.
    client.setQueryData(queryKeys.taskContext("srv-1", parentId), {
      task: parent,
      item: parent,
      ancestors: [],
      descendants: [childRev1],
      linkedSpaces: [],
      linkedDesigns: [],
    });
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");

    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(
        create(
          createElement(
            QueryClientProvider,
            { client },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "srv-1" },
              layout: { compact: false },
              itemId: childId,
              onClose: vi.fn(),
            } as never),
          ),
        ),
      );
    });
    await flush(8);
    // Converged header omits duplicate parent capsule when breadcrumb is already shown, preserving workType pill & header reparent button.
    expect(r.root.findAll(n => n.props.testID === "detail-repo-pill")).toHaveLength(0);
    expect(r.root.findAll(n => n.props.testID === "detail-reparent-trigger")).toHaveLength(0);
    expect(r.root.findAll(n => n.props.testID === "detail-worktype-pill")).toHaveLength(1);
    expect(r.root.findAll(n => n.props.testID === "task-dialog-set-parent").length).toBeGreaterThanOrEqual(1);
    expect(texts(r.root)).toContain("父任务");

    // Enter edit mode via host RPC path: media.read succeeds without throwing Unsupported RPC.
    await pressTestId(r.root, "task-dialog-edit");
    await flush(6);
    expect(mediaCalls).toBeGreaterThan(0);

    // Type local draft into title TextInput.
    const titleInput = r.root.findAll(n => is(n, "TextInput"))[0]!;
    await act(async () => {
      titleInput.props.onChangeText("用户正在编辑的新标题");
    });

    // Simulate background reconciler bumping revision in taskContext cache while editing.
    currentChild = childRev2;
    await act(async () => {
      client.setQueryData(queryKeys.taskContext("srv-1", childId), {
        task: childRev2,
        item: childRev2,
        ancestors: [parent],
        descendants: [],
        linkedSpaces: [],
        linkedDesigns: [],
      });
    });
    await flush(4);

    // P1 #3: User's in-flight draft is preserved (FormField keeps same uncontrolled seed without remounting) and changedElsewhere banner appears.
    const titleAfterBg = r.root.findAll(n => is(n, "TextInput"))[0]!;
    expect(titleAfterBg.props.defaultValue).toBe("子任务初版");
    expect(texts(r.root).some(label => label.includes("载入最新"))).toBe(true);

    // Click "载入最新" to explicitly sync latest revision, then save.
    const loadLatestBtn = r.root.find(n => n.props.accessibilityLabel === "载入最新" || n.props.label === "载入最新");
    await act(async () => {
      loadLatestBtn.props.onPress();
    });
    await flush(4);
    expect(r.root.findAll(n => is(n, "TextInput"))[0]!.props.defaultValue).toBe("后台对账改写标题");

    await pressTestId(r.root, "task-dialog-edit-save");
    await flush(6);

    // P1 #6(a): Parent taskContext query was explicitly invalidated!
    const invalidatedParent = invalidateSpy.mock.calls.some(call => {
      const arg = call[0] as { queryKey?: unknown[] } | undefined;
      return Array.isArray(arg?.queryKey) && arg.queryKey.includes(parentId);
    });
    expect(invalidatedParent).toBe(true);
  });

  it("AC-U1 & AC-T3: TaskDialog mirrors 5-block order + folded activity, and NoteCard/WorkTreeView preserve handwritten body alongside AI summary", async () => {
    const richTask = makeItem({
      title: "正文与摘要并存任务",
      body: "人工手写的核心验收口径，绝不能被 AI 摘要遮蔽",
      autoSummary: "AI 已同步最新会话进展",
      snapshot: { branch: "feat/ac-t3", headCommit: "9876543210", updatedAt: NOW },
    });
    const rpc = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.task-context") {
        return {
          task: richTask,
          ancestors: [],
          descendants: [],
          linkedSpaces: [
            { workspaceId: "wks_live1", title: "重构主窗口", agentId: "ag_1", agentStatus: "running", archived: false },
          ],
          linkedDesigns: [
            { key: "dsn-1", slug: "sheet-v2", title: "任务详情重构稿", lifecycleState: "drafting", openDecisions: 0 },
          ],
          summaries: [
            { id: "sum-1", taskId: PARENT_ID, summary: "会话完成信息分层净化", source: "agent", createdAt: NOW },
          ],
        };
      }
      throw new Error(`unexpected ${contract.name}`);
    });

    const openAgent = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let dialogR!: ReactTestRenderer;
    await act(async () => {
      dialogR = track(
        create(
          createElement(
            QueryClientProvider,
            { client },
            createElement(TaskDialog, {
              theme,
              host: { id: "srv-1", label: "Paseo" },
              layout: { compact: false, platform: "web" },
              itemId: PARENT_ID,
              openAgent,
              rpc: rpc as unknown as CallRpc,
            }),
          ),
        ),
      );
    });
    await flush();

    // TaskDialog matches NoteDetail's exact 5-block canonical order: Header -> Body -> Subtasks -> Designs -> AI Summary.
    const dcIds = dialogR.root
      .findAll(n => typeof n.props.dataSet?.dcId === "string")
      .map(n => n.props.dataSet.dcId as string);
    expect(dcIds.indexOf("section-body")).toBeGreaterThan(dcIds.indexOf("task-header-block"));
    expect(dcIds.indexOf("section-subtasks")).toBeGreaterThan(dcIds.indexOf("section-body"));
    expect(dcIds.indexOf("section-designs")).toBeGreaterThan(dcIds.indexOf("section-subtasks"));
    expect(dcIds.indexOf("section-summary")).toBeGreaterThan(dcIds.indexOf("section-designs"));

    // Activity fold is collapsed by default, surfaces 1-click active session jump, and expands cleanly.
    expect(dialogR.root.findAll(n => n.props.testID === "task-dialog-activity-fold")).toHaveLength(1);
    expect(dialogR.root.findAll(n => n.props.testID === "task-dialog-activity-fold-body")).toHaveLength(0);
    await pressTestId(dialogR.root, "task-dialog-activity-fold-toggle");
    expect(dialogR.root.findAll(n => n.props.testID === "task-dialog-activity-fold-body")).toHaveLength(1);
    expect(texts(dialogR.root)).toContain("重构主窗口");

    // NoteCard preserves handwritten body preview alongside explicitly badged AI summary (AC-T3).
    const noopActions = {
      open: vi.fn(), start: vi.fn(), edit: vi.fn(), copy: vi.fn(),
      remove: vi.fn(), restore: vi.fn(), status: vi.fn(), update: vi.fn(),
    };
    let cardR!: ReactTestRenderer;
    await act(async () => {
      cardR = track(create(createElement(NoteCard, {
        theme,
        item: richTask,
        project: { id: PROJECT_ID, name: "小派项目", path: "" },
        busy: false,
        actions: noopActions,
      })));
    });
    const cardText = texts(cardR.root).join("\n");
    expect(cardR.root.findAll(n => n.props.testID === `note-body-preview-${PARENT_ID}`)).toHaveLength(1);
    expect(cardText).toContain("人工手写的核心验收口径，绝不能被 AI 摘要遮蔽");
    expect(cardText).toContain("AI 摘要");
    expect(cardText).toContain("AI 已同步最新会话进展");

    // WorkTreeView also preserves handwritten body preview alongside AI summary and suppresses machine noise.
    const noisyTask = makeItem({
      id: CHILD_DOING_ID,
      title: "噪声过滤校验任务",
      body: "手写描述必须保留可见",
      autoSummary: "当前会话已有代码改动，已自动推进为进行中",
    });
    let treeR!: ReactTestRenderer;
    await act(async () => {
      treeR = track(create(createElement(WorkTreeView, {
        theme,
        hostId: "srv-1",
        items: [richTask, noisyTask],
        pools: [],
        poolOf: () => PROJECT_ID,
        poolLabel: () => "小派项目",
        allowGroupByPool: false,
        compact: false,
        actions: noopActions,
        onOpenCreate: vi.fn(),
        onCreateSubtask: vi.fn(),
        onPromote: vi.fn(),
        onDemote: vi.fn(),
      })));
    });
    const treeText = texts(treeR.root).join("\n");
    expect(treeR.root.findAll(n => n.props.testID === `tree-body-preview-${PARENT_ID}`)).toHaveLength(1);
    expect(treeText).toContain("人工手写的核心验收口径，绝不能被 AI 摘要遮蔽");
    expect(treeText).toContain("AI 已同步最新会话进展");
    expect(treeText).toContain("手写描述必须保留可见");
    // Machine noise summary is suppressed on the tree row.
    expect(treeR.root.findAll(n => n.props.testID === `tree-summary-${CHILD_DOING_ID}`)).toHaveLength(0);
  });
});
