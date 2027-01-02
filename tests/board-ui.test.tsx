import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Profiler, act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem, BoardSnapshot, DashboardUpdate, WriteBoardInput } from "../shared/board";
import type { LaunchReceipt } from "../shared/launch";
import { inferFields } from "../shared/infer";

// Host modules exist only inside the Paseo app; these stand-ins keep the real components and React Query.
const host = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  const appState = {
    currentState: "active" as string,
    addEventListener(_type: string, listener: (state: string) => void) { listeners.add(listener); return { remove: () => listeners.delete(listener) }; },
    set(state: string) { appState.currentState = state; for (const listener of listeners) listener(state); },
  };
  const toasts: string[] = [], copies: string[] = [];
  return { appState, handlers: new Map<string, (input: any) => Promise<unknown>>(), calls: [] as { method: string; input: any }[], toasts, copies, toast: { show: (message: string) => { toasts.push(message); }, error: (message: string) => { toasts.push(message); } } };
});
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, AppState: host.appState,
  useWindowDimensions: () => ({ width: 1024, height: 768, scale: 1, fontScale: 1 }),
}));
// Launch status dots animate with the kit's motion (Animated); here only what the marks wrap matters.
vi.mock("../client/motion", () => ({ Ping: () => null, Breathe: ({ children }: { children: unknown }) => children, Flash: () => null, useChangeCount: () => 0 }));
vi.mock("@getpaseo/plugin/client", () => {
  const cache = new Map<string, unknown>();
  return {
    usePaseo: () => ({ agents: { ref: () => ({ send: async () => undefined }) } }),
    useWorkspace: () => null,
    useComposers: () => [],
    // Like the SDK: validate input, call the host, validate output. Stable per contract.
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
  const Modal = Object.assign(({ open, title, onOpenChange, children }: { open: boolean; title: string; onOpenChange?: (open: boolean) => void; children: ReactNode }) => open ? h("Modal", { title, onOpenChange }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  const FlatList = ({ data, renderItem, ListEmptyComponent, ...props }: any) => h("FlatList", props, data.length ? data.slice(0, props.initialNumToRender ?? data.length).map((item: any, index: number) => h("Row", { key: index }, renderItem({ item, index }))) : ListEmptyComponent);
  return { Icon: "Icon", Modal, FlatList, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async (text: string) => { host.copies.push(text); }, useToast: () => host.toast };
});

const { NotesSurface, compareItems } = await import("../client/board");
const { QuickManager } = await import("../client/quick-ui");
const { PromptPicker } = await import("../client/composer");
const { clearWorkbenchStoreCache } = await import("../client/workbench-state");
const { WideSheet } = await import("../client/wide-sheet");
const { writePref } = await import("../client/prefs");
const { KIND_LABELS, KIND_ICONS, KIND_TONES, MARK_HUES, STATUS_TONES, statusColor, excerpt } = await import("../client/ui");
const { t } = await import("../shared/text");
const { hue } = await import("../client/kit");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#000"])) } as never;
const now = "2026-09-22T00:00:00.000Z";
const itemId = "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const board = (revision: number, title = "上线检查"): BoardSnapshot => ({ projectId: "prj_git", revision, items: [{ id: itemId, projectId: "prj_git", revision, kind: "task", title, body: "", status: "todo", priority: "normal", pinned: false, createdAt: now, updatedAt: now, deletedAt: null }] });
const projects = [{ id: "__inbox__", name: "随手记", path: "暂不归入项目的想法" }, { id: "prj_git", name: "Git 项目", path: "/repo/git" }];

let serverBoard = board(1), serverRevision = "rev-1";
function dashboardHandler(input: { revision?: string; refreshProjectIds?: string[] }): DashboardUpdate {
  if (input.revision === serverRevision && !input.refreshProjectIds?.length) return { unchanged: true, revision: serverRevision };
  return { revision: serverRevision, ...(input.revision ? {} : { projects }), boards: [serverBoard] };
}
/** Host components are mocked as plain strings ("View", "Text", "Pressable"). */
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const dashboardCalls = () => host.calls.filter(call => call.method === "project-notes.dashboard");
const texts = (root: ReactTestInstance) => root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((child): child is string => typeof child === "string");
const press = (root: ReactTestInstance, label: string) => act(async () => {
  // A label can appear twice when the rail and a menu offer the same destination; either press is the same action.
  const targets = root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label);
  if (!targets.length) throw new Error(`No Pressable labelled ${label}`);
  targets[0]!.props.onPress();
});
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const pressPrefix = (root: ReactTestInstance, prefix: string) => act(async () => {
  const targets = root.findAll(node => is(node, "Pressable") && String(node.props.accessibilityLabel ?? "").startsWith(prefix));
  if (!targets.length) throw new Error(`No Pressable labelled ${prefix}`);
  targets[0]!.props.onPress();
});
const pressables = (root: ReactTestInstance, label: string) => root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label);
const writes = () => host.calls.filter(call => call.method === "project-notes.write");
/** A write handler that applies the operation to `serverBoard` like the store does. */
function applyWrites() {
  host.handlers.set("project-notes.write", async (input: WriteBoardInput) => {
    const operation = input.operation, now = "2026-09-22T01:00:00.000Z";
    let items = serverBoard.items, id = itemId;
    if (operation.type === "create") { id = "7a1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f"; items = [{ ...operation.fields, id, projectId: input.projectId, revision: 1, createdAt: now, updatedAt: now, deletedAt: null }, ...items]; }
    else if (operation.type === "emptyTrash") items = items.filter(item => item.deletedAt === null);
    else if (operation.type === "purge") items = items.filter(item => item.id !== operation.id);
    else items = items.map(item => item.id !== operation.id ? item : { ...item, ...(operation.type === "update" ? operation.fields : { deletedAt: operation.type === "delete" ? now : null }), revision: item.revision + 1, updatedAt: now });
    serverBoard = { ...serverBoard, projectId: input.projectId, revision: serverBoard.revision + 1, items }; serverRevision = `rev-${serverBoard.revision}`;
    return { board: serverBoard, itemId: id, replayed: false };
  });
}

let renderer: ReactTestRenderer, navigation: { openAgent: ReturnType<typeof vi.fn>; openWorkspace: ReturnType<typeof vi.fn> }, commits = 0;
async function mount(compact = false, extraProps: Record<string, unknown> = {}) {
  const client = new QueryClient();
  navigation = { openAgent: vi.fn(), openWorkspace: vi.fn() };
  await act(async () => {
    const surface = createElement(NotesSurface, { theme, host: { id: "srv-1", label: "测试主机" }, layout: { compact, platform: "web" }, navigation, ...extraProps } as never);
    const profiled = createElement(Profiler, { id: "notes", onRender: () => { commits++; } }, surface);
    renderer = create(createElement(QueryClientProvider, { client }, profiled), { unstable_isConcurrent: true } as never);
  });
  await advance(0);
  return renderer.root;
}
async function layoutRootTo(root: ReactTestInstance, width: number, height = 768) {
  const layoutNodes = root.findAll(node => is(node, "View") && typeof node.props.onLayout === "function");
  await act(async () => {
    for (const node of layoutNodes) node.props.onLayout({ nativeEvent: { layout: { width, height, x: 0, y: 0 } } });
  });
  await advance(0);
}

// Node has no `window`, so React Query would otherwise behave as on a server (no refetch intervals).
environmentManager.setIsServer(() => false);
// Deliver React Query notifications on microtasks instead of setTimeout(0), which fake timers would hold back.
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  vi.useFakeTimers();
  writePref("project-notes.workbench.srv-1", "");
  writePref("project-notes.view.srv-1", "");
  clearWorkbenchStoreCache("srv-1");
  host.appState.currentState = "active"; host.calls.length = 0; host.handlers.clear(); host.toasts.length = 0; host.copies.length = 0; commits = 0;
  serverBoard = board(1); serverRevision = "rev-1";
  host.handlers.set("project-notes.dashboard", async input => dashboardHandler(input));
  host.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [{ id: "prj_git", name: "Git 项目", color: "blue", order: 0, createdAt: now, repoIds: ["prj_git"] }], filters: [] }));
  host.handlers.set("project-notes.taxonomy.write", async () => ({ revision: 2, pools: [], filters: [] }));
  host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [], agents: [] }));
  host.handlers.set("project-notes.analyze", async (input: { body: string; title?: string; kind: "task" | "prompt" | "idea"; pools: { id: string; name: string }[]; knownTags: string[] }) => ({
    suggestion: inferFields(input), source: "local",
  }));
});
afterEach(async () => { await act(async () => renderer?.unmount()); vi.useRealTimers(); });

describe("NotesSurface polling", () => {
  it("loads once, then polls with its revision and keeps the board on unchanged replies", async () => {
    const root = await mount();
    expect(dashboardCalls().map(call => call.input)).toEqual([{ projection: "summary", includeTrash: false }]);
    expect(texts(root)).toContain("上线检查");
    // The library tree loads alongside the board; let its one-time commit land before counting re-renders.
    await advance(100);
    const committed = commits;
    await advance(8_000);
    expect(dashboardCalls().map(call => call.input)).toEqual([
      { projection: "summary", includeTrash: false },
      { revision: "rev-1", projection: "summary", includeTrash: false },
    ]);
    expect(texts(root)).toContain("上线检查");
    // An unchanged poll keeps the same data object: React commits nothing.
    expect(commits - committed).toBeLessThanOrEqual(1);
    // A change elsewhere (e.g. the CLI) arrives as a delta on the next poll.
    serverBoard = board(2, "命令行改过"); serverRevision = "rev-2";
    await advance(8_000);
    expect(texts(root)).toContain("命令行改过");
    expect(commits).toBeGreaterThan(committed);
    expect(dashboardCalls().at(-1)!.input).toEqual({ revision: "rev-1", projection: "summary", includeTrash: false });
  });

  it("does not poll the Space panel every 10s under per-task until the panel is opened", async () => {
    const config = {
      version: 1 as const, space: { mode: "per-task" as const, isolation: "local" as const, concurrent: 1, title: "{{pool.name}}" }, roles: {}, skills: { roots: [], default: [] },
      workflows: { default: "direct", items: { direct: { name: "direct", stages: [{ id: "implement", role: "orchestrator" }] } } },
      templates: { task: "{title}", parent: "{title}", syncNote: "", analyze: "", designDoc: "" },
    };
    host.handlers.set("project-notes.workflows.read", async () => ({ revision: 1, config, defaults: config, issues: [] }));
    host.handlers.set("project-notes.space-panel", async () => ({ spaces: [], log: [] }));
    const root = await mount();
    await advance(0);
    const panels = () => host.calls.filter(call => call.method === "project-notes.space-panel").length;
    expect(panels()).toBe(0);
    await advance(30_000);
    expect(panels()).toBe(0);
  });

  it("stops polling in the background and inactive states and refreshes on return", async () => {
    await mount();
    await act(async () => host.appState.set("background"));
    await advance(30_000);
    expect(dashboardCalls()).toHaveLength(1);
    await act(async () => host.appState.set("active"));
    await advance(0);
    expect(dashboardCalls()).toHaveLength(2);
    await act(async () => host.appState.set("inactive"));
    await advance(30_000);
    expect(dashboardCalls()).toHaveLength(2);
  });

  it("stops polling while laid out at zero size (a retained, hidden tab)", async () => {
    const root = await mount();
    const layoutRoot = root.find(node => is(node, "View") && typeof node.props.onLayout === "function");
    await act(async () => layoutRoot.props.onLayout({ nativeEvent: { layout: { width: 0, height: 0, x: 0, y: 0 } } }));
    await advance(30_000);
    expect(dashboardCalls()).toHaveLength(1);
    await act(async () => layoutRoot.props.onLayout({ nativeEvent: { layout: { width: 900, height: 700, x: 0, y: 0 } } }));
    await advance(0);
    expect(dashboardCalls()).toHaveLength(2);
  });

  it("relaxes to the idle interval after a minute without changes", async () => {
    await mount();
    await advance(60_000);
    const beforeIdle = dashboardCalls().length;
    expect(beforeIdle).toBe(8); // initial load + 7 fast polls
    await advance(30_000);
    expect(dashboardCalls().length - beforeIdle).toBe(1); // every 30 s now
  });

  it("shows its own write immediately and returns to fast polling", async () => {
    const root = await mount();
    await advance(70_000); // idle
    host.handlers.set("project-notes.write", async (input: WriteBoardInput) => {
      if (input.operation.type !== "update") throw new Error("unexpected");
      serverBoard = { ...board(2), items: [{ ...board(2).items[0]!, status: input.operation.fields.status! }] }; serverRevision = "rev-2";
      return { board: serverBoard, itemId, replayed: false };
    });
    const callsBefore = dashboardCalls().length;
    await press(root, "上线检查");
    await press(root, "切换状态：待办");
    await press(root, "进行中");
    expect(host.calls.find(call => call.method === "project-notes.write")!.input).toMatchObject({ projectId: "prj_git", operation: { type: "update", id: itemId, expectedRevision: 1, fields: { status: "doing" } } });
    expect(dashboardCalls()).toHaveLength(callsBefore);
    // The card now shows 进行中 via its read-only glyph.
    expect(root.find(node => is(node, "View") && node.props.testID === `note-status-${itemId}`).props.accessibilityLabel).toBe("进行中");
    await advance(8_000);
    expect(dashboardCalls()).toHaveLength(callsBefore + 1);
  });
});

describe("completed task ordering", () => {
  const done = (id: string, completedAt: string | null, updatedAt: string): BoardItem => ({
    id, projectId: "prj_git", revision: 1, kind: "task", title: id, body: "", status: "done", priority: "normal", pinned: false,
    createdAt: updatedAt, updatedAt, deletedAt: null, completedAt,
  });
  it("keeps the later completed card first even after an earlier one is edited", () => {
    const earlier = done("11111111-1111-4111-8111-111111111111", "2026-09-01T00:00:00.000Z", "2026-09-20T00:00:00.000Z");
    const later = done("22222222-2222-4222-8222-222222222222", "2026-09-10T00:00:00.000Z", "2026-09-10T00:00:00.000Z");
    expect([earlier, later].sort(compareItems)).toEqual([later, earlier]);
  });
  it("falls back to updatedAt for done cards without a completion time", () => {
    const older = done("11111111-1111-4111-8111-111111111111", null, "2026-09-02T00:00:00.000Z");
    const newer = done("22222222-2222-4222-8222-222222222222", null, "2026-09-08T00:00:00.000Z");
    expect([older, newer].sort(compareItems)).toEqual([newer, older]);
  });
  it("stays transitive across a mixed status list: status first, then completion time", () => {
    const doing: BoardItem = { ...done("33333333-3333-4333-8333-333333333333", null, "2026-09-25T00:00:00.000Z"), status: "doing" };
    const later = done("11111111-1111-4111-8111-111111111111", "2026-09-10T00:00:00.000Z", "2026-09-01T00:00:00.000Z");
    const earlier = done("22222222-2222-4222-8222-222222222222", "2026-09-01T00:00:00.000Z", "2026-09-30T00:00:00.000Z");
    expect([earlier, doing, later].sort(compareItems).map(item => item.id)).toEqual([doing.id, later.id, earlier.id]);
  });
});

describe("excerpt", () => {
  it("skips bare URL and path lines instead of spending both preview lines on them", () => {
    expect(excerpt("先看日志\nhttps://example.com/" + "a".repeat(80) + "\n再修连接池")).toBe("先看日志 再修连接池");
  });
  it("keeps Chinese prose whole and never splits an emoji surrogate pair", () => {
    const chinese = "这是一段没有空格的中文正文".repeat(8);
    expect(excerpt(chinese)).toBe(chinese);
    const emoji = "😀".repeat(60);
    expect(excerpt(emoji)).toBe(`${"😀".repeat(45)}…`);
  });
});

describe("unavailable boards", () => {
  it("shows the other projects and says which board it could not show, instead of calling it empty", async () => {
    const big = { id: "prj_big", name: "大项目", path: "/repo/big" };
    host.handlers.set("project-notes.dashboard", async input => input.revision === "rev-big" ? { unchanged: true, revision: "rev-big" }
      : { revision: "rev-big", projects: [...projects, big], boards: [serverBoard], unavailable: [{ projectId: "prj_big", bytes: 40 * 1024 * 1024, reason: "file" }] });
    const root = await mount();
    expect(texts(root)).toContain("上线检查");
    expect(texts(root)).toContain("「大项目」的记录暂时无法显示：记录文件超过 32 MB。其余项目照常显示；请先备份，再精简这些记录。");
    expect(texts(root)).not.toContain("还没有任务");
  });
});

describe("NotesSurface actions", () => {
  it("keeps card and row status glyphs read-only and ignores duplicate detail status writes in flight", async () => {
    let release: () => void = () => {};
    applyWrites();
    const apply = host.handlers.get("project-notes.write")!;
    host.handlers.set("project-notes.write", input => new Promise(resolve => { release = () => resolve(apply(input)); }));
    const root = await mount();
    // Cards and rows display a read-only status glyph with no one-tap status cycling Pressable.
    const glyph = () => root.find(node => is(node, "View") && node.props.testID === `note-status-${itemId}`);
    expect(glyph().props.accessibilityLabel).toBe("待办");
    expect(glyph().findAll(node => is(node, "Pressable"))).toHaveLength(0);
    expect(root.findAll(node => is(node, "Pressable") && String(node.props.accessibilityLabel ?? "").includes("移到"))).toHaveLength(0);

    await press(root, "上线检查");
    await press(root, "切换状态：待办");
    const doingTab = root.find(node => is(node, "Pressable") && node.props.accessibilityRole === "tab" && node.props.accessibilityLabel === "进行中");
    await act(async () => { doingTab.props.onPress(); doingTab.props.onPress(); });
    expect(writes()).toHaveLength(1);
    expect(glyph().props.accessibilityLabel).toBe("进行中");
    await act(async () => { release(); });
    await advance(0);
    expect(writes()).toHaveLength(1);
    expect(glyph().props.accessibilityLabel).toBe("进行中");
  });

  it("requires explicit confirmation before marking a task done when it has an active Space/session", async () => {
    applyWrites();
    host.handlers.set("project-notes.space.inbox", async () => ({
      generatedAt: now,
      needsYou: [],
      spaces: [{
        workspaceId: "wks_active_1",
        title: "活跃开发窗口",
        projectId: "prj_git",
        poolId: "prj_git",
        poolName: "Git 项目",
        agentId: "agent-active-1",
        agentStatus: "running",
        attention: null,
        archived: false,
        summaryDigest: null,
        linkedTasks: [{
          projectId: "prj_git",
          itemId,
          parentId: null,
          title: "上线检查",
          body: "",
          status: "todo",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          poolId: "prj_git",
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
      totals: { needsYouCount: 0, activeSpaces: 1, activeTasks: 1, inboxTasks: 0, todoTasks: 1, doingTasks: 0, doneTasks: 0 },
    }));
    const root = await mount();
    // 1) Detail status picker -> 已完成 requires truthful confirmation when a linked session is running.
    await press(root, "上线检查");
    await press(root, "切换状态：待办");
    const doneTab = () => root.find(node => is(node, "Pressable") && node.props.accessibilityRole === "tab" && node.props.accessibilityLabel === "已完成");
    await act(async () => doneTab().props.onPress());
    expect(writes()).toHaveLength(0);
    expect(texts(root).some(text => text.includes("标记完成不会自动关闭会话"))).toBe(true);
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "confirm-done-cancel").props.onPress());
    expect(writes()).toHaveLength(0);

    // 2) Editor save with status=done also asks for confirmation.
    await press(root, "编辑");
    const editorDoneTab = root.findAll(node => is(node, "Pressable") && node.props.accessibilityRole === "tab" && node.props.accessibilityLabel === "已完成").at(-1)!;
    await act(async () => editorDoneTab.props.onPress());
    await press(root, "保存");
    expect(writes()).toHaveLength(0);
    expect(texts(root).some(text => text.includes("标记完成不会自动关闭会话"))).toBe(true);
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "confirm-done-cancel").props.onPress());
    await press(root, "取消");
    await press(root, "关闭");

    // 3) Bulk bar 标记完成 requires confirmation, then commits on confirm.
    await press(root, "更多操作");
    await press(root, "多选");
    await press(root, "选择：上线检查");
    await press(root, "标记完成");
    expect(writes()).toHaveLength(0);
    expect(texts(root).some(text => text.includes("选中的 1 项任务中仍有会话正在运行中") && text.includes("标记完成不会自动关闭会话"))).toBe(true);
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "confirm-done-submit").props.onPress());
    await advance(0);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.input.operation).toMatchObject({ type: "update", id: itemId, fields: { status: "done" } });
  });

  it("creates a note from the same form as edit: waits for the write before closing, and keeps the draft open if saving fails", async () => {
    let release!: () => void;
    let shouldFail = true;
    applyWrites();
    const apply = host.handlers.get("project-notes.write")!;
    host.handlers.set("project-notes.write", input => new Promise((resolve, reject) => {
      release = () => shouldFail ? reject(new Error("磁盘已满")) : resolve(apply(input));
    }));
    const root = await mount();
    await press(root, "新建任务");
    const save = () => pressables(root, "创建")[0]!;
    expect(save().props.accessibilityState).toMatchObject({ disabled: true });
    await act(async () => { root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文").props.onChangeText("写周报"); });
    expect(save().props.accessibilityState).toMatchObject({ disabled: false });
    await act(async () => { save().props.onPress(); });
    // Stays open while the write is in flight so a failure never drops the user's draft.
    expect(pressables(root, "创建")).toHaveLength(1);
    await act(async () => { release(); });
    await advance(0);
    // Write failed: editor remains open with error banner and user draft intact (save stays enabled, retry saves without retyping).
    expect(pressables(root, "创建")).toHaveLength(1);
    expect(texts(root).some(text => text.includes("磁盘已满"))).toBe(true);
    expect(save().props.accessibilityState).toMatchObject({ disabled: false });

    // Retry succeeds: closes after write settles.
    shouldFail = false;
    await act(async () => { save().props.onPress(); });
    await act(async () => { release(); });
    await advance(0);
    expect(pressables(root, "创建")).toHaveLength(0);
    expect(writes().at(-1)!.input).toEqual(expect.objectContaining({ projectId: "__inbox__", operation: expect.objectContaining({ type: "create", fields: expect.objectContaining({ kind: "task", status: "todo", title: "写周报", body: "写周报", workType: "requirement" }) }) }));
    expect(writes().at(-1)!.input.operation.organize).toMatchObject({ workType: true });
    expect(host.toasts).toEqual(["已保存"]);
    expect(texts(root)).toContain("写周报");
  });

  it("captures a note from the body alone: the title and the task fields are inferred", async () => {
    applyWrites();
    const root = await mount();
    await press(root, "新建任务");
    await act(async () => { root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文").props.onChangeText("修复登录页崩溃"); });
    const save = () => pressables(root, "创建")[0]!;
    expect(save().props.accessibilityState).toMatchObject({ disabled: false });
    await act(async () => { save().props.onPress(); });
    await advance(0);
    expect(writes()[0]!.input.operation).toMatchObject({ type: "create", fields: {
      title: "修复登录页崩溃", body: "修复登录页崩溃", workType: "bug", priority: "high", poolId: null,
    } });
    expect(texts(root)).toContain("修复登录页崩溃");
    expect(pressables(root, "创建")).toHaveLength(0);
  });

  it("deletes from the detail sheet without a confirmation round-trip and restores from 回收站", async () => {
    applyWrites();
    const root = await mount();
    await press(root, "上线检查");
    await press(root, "更多"); await press(root, "移入回收站");
    expect(writes().at(-1)!.input.operation).toEqual({ type: "delete", id: itemId, expectedRevision: 1 });
    expect(texts(root)).toContain("已移入回收站");
    expect(host.toasts).toEqual([]);
    expect(pressables(root, "移入回收站")).toHaveLength(0);
    expect(pressables(root, "上线检查")).toHaveLength(0);
    await press(root, "更多操作");
    await press(root, "已完成");
    await pressPrefix(root, "回收站");
    await press(root, "恢复：上线检查");
    expect(writes().at(-1)!.input.operation).toEqual({ type: "restore", id: itemId, expectedRevision: 2 });
    expect(writes()).toHaveLength(2);
    expect(host.toasts.at(-1)).toBe("已恢复到「任务」");
  });

  it("selects tasks and moves them to a pool in one pass", async () => {
    applyWrites(); const root = await mount();
    await press(root, "更多操作");
    await press(root, "多选");
    await press(root, "选择：上线检查");
    expect(texts(root)).toContain("已选 1");
    await press(root, "移动到…");
    await press(root, "Git 项目");
    expect(writes().at(-1)!.input.operation).toMatchObject({ type: "update", id: itemId, fields: { poolId: "prj_git" } });
    expect(host.toasts.at(-1)).toBe("已移动 1 项");
    expect(texts(root)).not.toContain("已选 1");
  });

  it("exits multi-select when switching views and supports task selection across board and outline", async () => {
    applyWrites();
    const taskItem = board(1).items[0]!;
    const secondId = "7a1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    serverBoard = { projectId: "prj_git", revision: 1, items: [taskItem, { ...taskItem, id: secondId, title: "子任务检查" }] };
    serverRevision = "rev-1";
    const root = await mount();
    await press(root, "更多操作");
    await press(root, "多选");
    await press(root, "选择：上线检查");
    expect(texts(root)).toContain("已选 1");
    // Switching 看板 → 大纲树 exits multi-select instead of carrying stale selection across views.
    await press(root, "大纲树");
    expect(texts(root)).not.toContain("已选 1");
    await press(root, "更多操作");
    await press(root, "多选");
    await press(root, "选择：子任务检查");
    const bar = () => root.findAll(node => is(node, "ScrollView") && node.props.horizontal === true)
      .map(node => node.findAll(child => is(child, "Text")).flatMap(child => child.children).filter((child): child is string => typeof child === "string"))
      .find(list => list.some(text => text.startsWith("已选"))) ?? [];
    expect(bar()).toEqual(expect.arrayContaining(["已选 1", "全选", "移动到…", "待办", "进行中", "标记完成", "移入回收站", "取消选择"]));
    await press(root, "移入回收站");
    await advance(0);
    expect(writes().at(-1)!.input.operation).toEqual({ type: "delete", id: secondId, expectedRevision: 1 });
    expect(texts(root)).not.toContain("已选 1");
  });

  it("fetches history only on opening it, retries failures and restores the selected version", async () => {
    serverBoard.items[0]!.historyCount = 1;
    const history = { ...serverBoard.items[0]!, title: "以前的标题", body: "以前的正文", revision: 1 };
    serverBoard.items[0]!.revision = 2;
    let fail = true;
    host.handlers.set("project-notes.history", async () => { if (fail) throw new Error("快照读取失败"); return { versions: [history], missing: false, missingCount: 0, itemRevision: 2 }; });
    applyWrites();
    const root = await mount();
    await press(root, "上线检查");
    expect(host.calls.filter(call => call.method === "project-notes.history")).toHaveLength(0);
    await press(root, "会话与工程记录");
    await press(root, "修改快照 · 最近 1 版"); await advance(0);
    expect(texts(root)).toContain("快照读取失败"); fail = false;
    await press(root, "重试"); await advance(0);
    await press(root, "第 1 版");
    expect(texts(root)).toContain("以前的正文");
    await press(root, "恢复第 1 版");
    expect(writes().at(-1)!.input.operation).toEqual({ type: "restoreVersion", id: itemId, expectedRevision: 2, revision: 1 });
  });

  it("requires explicit confirmation for permanent deletion and clearing the recycle bin", async () => {
    applyWrites();
    const root = await mount();
    await press(root, "上线检查"); await press(root, "更多"); await press(root, "移入回收站");
    await press(root, "更多操作"); await press(root, "已完成"); await pressPrefix(root, "回收站");
    await press(root, "彻底删除");
    expect(writes()).toHaveLength(1);
    await press(root, "确认彻底删除"); await advance(0);
    expect(writes().at(-1)!.input.operation).toEqual({ type: "purge", id: itemId, expectedRevision: 2 });
    expect(texts(root)).toContain("回收站是空的");
    const archiveModal = root.find(node => is(node, "Modal") && typeof node.props.onOpenChange === "function");
    await act(async () => { archiveModal.props.onOpenChange(false); });
    serverBoard = { ...board(4), items: [{ ...board(4).items[0]!, deletedAt: now }] }; serverRevision = "rev-4";
    await advance(8_000);
    await press(root, "更多操作"); await press(root, "已完成"); await pressPrefix(root, "回收站");
    await press(root, "清空回收站");
    expect(writes()).toHaveLength(2);
    await press(root, "确认彻底删除"); await advance(0);
    expect(writes().at(-1)!.input.operation).toEqual({ type: "emptyTrash", expectedRevision: 4 });
    expect(texts(root)).toContain("回收站是空的");
  });

  it("states that emptying the recycle bin includes notes hidden by the search", async () => {
    const visible = { ...board(3).items[0]!, title: "匹配条目", deletedAt: now };
    serverBoard = { ...board(3), items: [visible, { ...visible, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", title: "隐藏条目" }] };
    applyWrites(); const root = await mount();
    await press(root, "更多操作"); await press(root, "已完成"); await pressPrefix(root, "回收站");
    await press(root, "清空回收站");
    expect(texts(root).some(text => text.includes("全部 2 条记录（含搜索未显示的）"))).toBe(true);
    expect(writes()).toHaveLength(0);
    await press(root, "取消"); expect(serverBoard.items).toHaveLength(2);
    await press(root, "清空回收站"); await press(root, "确认彻底删除"); await advance(0);
    expect(writes().at(-1)!.input.operation).toEqual({ type: "emptyTrash", expectedRevision: 3 });
    expect(serverBoard.items).toHaveLength(0);
  });

  it("requires confirmation before abandoning missing snapshots and binds it to the read revision", async () => {
    serverBoard.items[0] = { ...serverBoard.items[0]!, historyCount: 2, body: "保留当前正文", revision: 7 };
    const version = { ...serverBoard.items[0]!, revision: 5, body: "保留仍在的历史" };
    host.handlers.set("project-notes.history", async () => ({ versions: [version], missing: true, missingCount: 1, itemRevision: 7 }));
    host.handlers.set("project-notes.write", async (input: WriteBoardInput) => {
      expect(input.operation).toEqual({ type: "repairHistory", id: itemId, expectedRevision: 7 });
      serverBoard = { ...serverBoard, revision: serverBoard.revision + 1, items: [{ ...serverBoard.items[0]!, historyCount: 1, revision: 8 }] };
      host.handlers.set("project-notes.history", async () => ({ versions: [version], missing: false, missingCount: 0, itemRevision: 8 }));
      return { board: serverBoard, itemId, replayed: false };
    });
    const root = await mount(); await press(root, "上线检查"); await press(root, "会话与工程记录"); await press(root, "修改快照 · 最近 2 版"); await advance(0);
    expect(texts(root).some(text => text.includes("有 1 个修改快照缺失"))).toBe(true);
    await press(root, "放弃缺失的快照并继续"); expect(writes()).toHaveLength(0);
    await press(root, "取消放弃"); expect(writes()).toHaveLength(0);
    await press(root, "放弃缺失的快照并继续"); await press(root, "确认放弃缺失快照"); await advance(0);
    expect(writes()).toHaveLength(1); expect(serverBoard.items[0]!.body).toBe("保留当前正文");
    await press(root, "第 5 版"); expect(texts(root)).toContain("保留仍在的历史");
    expect(texts(root).some(text => text.includes("有 1 个修改快照缺失"))).toBe(false);
  });

  it("retains the last server revision and requests only locally written projects on the next poll", async () => {
    applyWrites();
    const root = await mount();
    await press(root, "上线检查");
    await press(root, "切换状态：待办");
    await press(root, "进行中"); await advance(0);
    await press(root, "切换状态：进行中");
    const doneTab = root.find(node => is(node, "Pressable") && node.props.accessibilityRole === "tab" && node.props.accessibilityLabel === "已完成");
    await act(async () => doneTab.props.onPress());
    await advance(0);
    await advance(8_000);
    expect(dashboardCalls().at(-1)!.input).toEqual({ revision: "rev-1", refreshProjectIds: ["prj_git"], projection: "summary", includeTrash: false });
    await advance(8_000);
    expect(dashboardCalls().at(-1)!.input).toEqual({ revision: "rev-3", projection: "summary", includeTrash: false });
  });

  it("stops saving an edit that another device overtook until 载入最新 loads the newer version", async () => {
    const root = await mount();
    await press(root, "上线检查");
    await press(root, "编辑");
    const save = () => pressables(root, "保存")[0]!;
    const title = () => root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "标题");
    expect(save().props.accessibilityState).toMatchObject({ disabled: false });
    serverBoard = board(2, "别处改过"); serverRevision = "rev-2";
    await advance(8_000);
    expect(save().props.accessibilityState).toMatchObject({ disabled: true });
    expect(title().props.defaultValue).toBe("上线检查"); // the draft is kept
    await press(root, "载入最新");
    expect(title().props.defaultValue).toBe("别处改过");
    expect(save().props.accessibilityState).toMatchObject({ disabled: false });
    expect(writes()).toHaveLength(0);
  });

  it("saves an edit without reporting the just-saved revision as a conflict", async () => {
    applyWrites();
    const root = await mount();
    await press(root, "上线检查");
    await press(root, "编辑");
    const title = () => root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "标题");
    await act(async () => { title().props.onChangeText("改过的标题"); });
    await press(root, "保存");
    expect(writes()).toHaveLength(1);
    expect(host.toasts).toContain("已保存");
    expect(texts(root)).not.toContain("这条记录已在别处更新，保存已停用。");
    expect(texts(root)).not.toContain("载入最新");
    await advance(0);
    expect(texts(root)).not.toContain("这条记录已在别处更新，保存已停用。");
    expect(texts(root)).toContain("改过的标题");
  });

  it("opens task detail metadata cleanly without extra board RPC and copies prompts from standalone Prompt Library", async () => {
    const promptId = "5b2c3d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    host.handlers.set("project-notes.prompts.read", async () => ({
      version: 1,
      revision: 1,
      prompts: [{ id: promptId, title: "评审提示词", body: "只看正确性", tags: [], pinned: false, revision: 1, createdAt: now, updatedAt: now, deletedAt: null }],
    }));
    host.handlers.set("project-notes.deferred.list", async () => []);
    host.handlers.set("settings.quick-prompts.read", async () => ({ status: "ready", revision: "q-1", values: { prompts: [] } }));
    const root = await mount();
    const before = host.calls.length;
    await press(root, "上线检查");
    // The detail has no mixed action box; ownership and metadata sit in the meta line.
    expect(root.findAll(node => node.props.testID === "detail-properties")).toHaveLength(0);
    const meta = root.find(node => node.props.testID === "detail-meta");
    const metaText = meta.findAll(node => is(node, "Text")).map(node => node.props.children).flat().join(" ");
    expect(metaText).toContain("Git 项目");
    expect(metaText).not.toContain("截止");
    expect(metaText).not.toContain("标签");
    await press(root, "更多");
    const modal = root.findAll(node => is(node, "Modal") && node.props.title === "更多").at(-1)!;
    const menuLabels = modal.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel).map(node => node.props.accessibilityLabel);
    expect(menuLabels).toEqual(expect.arrayContaining(["复制内容", "移动到项目", "移入回收站"]));
    expect(menuLabels).not.toContain("置顶");
    expect(menuLabels).not.toContain("标为重点");
    expect(host.calls.slice(before).map(call => call.method).filter(method => !["project-notes.design-status", "project-notes.launch-options", "project-notes.workflows.read", "project-notes.task-context"].includes(method))).toEqual([]);
    await act(async () => { modal.props.onOpenChange(false); });
    await press(root, "关闭");

    // Standalone Prompt Library routes via host openScreen({ screenId: "prompts" }) from desktop More menu without bloating ui-chunk.
    const openScreen = vi.fn();
    await act(async () => renderer.unmount());
    const routedRoot = await mount(false, { openScreen });
    await press(routedRoot, "更多操作");
    await pressPrefix(routedRoot, "指令库");
    await advance(0);
    expect(openScreen).toHaveBeenCalledWith({ screenId: "prompts" });
  });
});

describe("one-click orchestration", () => {
  it("hands a filed task to omp in one click and refreshes its launch record", async () => {
    host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-9", error: null, replayed: false }));
    const root = await mount();
    await press(root, "上线检查");
    await press(root, "开始处理");
    await advance(0);
    const calls = host.calls.filter(call => call.method === "project-notes.orchestrate");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toMatchObject({ sourceProjectId: "prj_git", itemId, projectId: "prj_git" });
    expect(host.toasts).toContain("已开始处理，进度看这条会话");
    // The created conversation opens at once, so a launch that happened in the background is visible.
    expect(navigation.openAgent).toHaveBeenCalledWith({ agentId: "agent-9", serverId: "srv-1" });
    expect(host.calls.some(call => call.method === "project-notes.launch")).toBe(false);
  });
});


describe("manual Agent pick", () => {
  it("picks the execution Agent inline in the new-task form and passes profileId to orchestrate", async () => {
    applyWrites();
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [{ id: "prj_git", name: "Git 项目", path: "/repo/git", kind: "git" }], project: { id: "prj_git", name: "Git 项目", path: "/repo/git", kind: "git" },
      providers: [{ id: "omp", label: "omp", status: "ready", error: null, defaultModeId: "full", models: [{ id: "m", label: "M", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null }], modes: [{ id: "full", label: "Full Access" }] }],
      agents: [{ id: "implementation", name: "实现", provider: "omp", model: "m", modeId: "full", thinkingOptionId: null }, { id: "review", name: "审查", provider: "omp", model: "m", modeId: "plan", thinkingOptionId: null }] }));
    host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-9", error: null, replayed: false }));
    const root = await mount();
    await press(root, "新建任务");
    await act(async () => { root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文").props.onChangeText("补证书下载入口"); });
    await advance(0);
    expect(texts(root)).toContain("默认（跟随 Paseo）");
    await press(root, "执行 Agent");
    await press(root, "审查");
    expect(texts(root)).toContain("审查");
    await press(root, "创建并开始");
    await advance(0);
    expect(writes()[0]!.input.operation).toMatchObject({ type: "create", fields: { status: "doing", title: "补证书下载入口" } });
    const call = host.calls.filter(entry => entry.method === "project-notes.orchestrate")[0];
    expect(call!.input).toMatchObject({ profileId: "review" });
  });

  it("lets the server resolve the default role Agent on the one-click start", async () => {
    host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-9", error: null, replayed: false }));
    const root = await mount();
    await press(root, "上线检查");
    await press(root, "开始处理");
    await advance(0);
    const call = host.calls.filter(entry => entry.method === "project-notes.orchestrate")[0];
    expect(call!.input).not.toHaveProperty("profileId");
  });
});

  it("expands the Agent list inline in the desktop detail and starts with the selected profile", async () => {
    host.handlers.set("project-notes.launch-options", async () => ({ projects: [], project: null, providers: [],
      agents: [
        { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug" },
        { id: "review", name: "审查", provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "high", notes: "用于代码审查与方案复核" },
      ] }));
    host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-9", error: null, replayed: false }));
    const root = await mount();
    await press(root, "上线检查");
    await advance(0);
    expect(root.findAll(node => is(node, "Modal") && node.props.title === "选择执行 Agent")).toHaveLength(0);
    await press(root, "选 Agent");
    await advance(0);
    expect(texts(root)).toContain("默认（跟随 Paseo）");
    expect(texts(root)).toContain("自动使用 Paseo 默认配置");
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
    const call = host.calls.filter(entry => entry.method === "project-notes.orchestrate")[0];
    expect(call!.input).toMatchObject({ profileId: "review" });
  });

describe("colour semantics", () => {
  it("keeps kinds, statuses and marks on their fixed colours", () => {
    expect(KIND_TONES).toEqual({ task: "blue", prompt: "violet", idea: "amber" });
    expect(STATUS_TONES).toEqual({ inbox: "neutral", todo: "neutral", doing: "info", done: "success" });
    // 重点 and 置顶 use the attention colours the kit keeps out of project marks; red is not 删除's here.
    expect(MARK_HUES).toEqual({ high: "red", pinned: "amber" });
    expect(statusColor(theme, "doing")).toBe(hue(theme, "blue"));
    expect(statusColor(theme, "done")).toBe(hue(theme, "green"));
  });

  it("draws an in-progress card's status glyph in blue", async () => {
    serverBoard = { ...board(1), items: [{ ...board(1).items[0]!, status: "doing" }] };
    const root = await mount();
    const indicator = root.find(node => is(node, "View") && node.props.testID === `note-status-${itemId}`);
    const flat = (style: unknown): Record<string, unknown> => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
    const ring = indicator.findAll(node => is(node, "View") && flat(node.props.style).borderWidth !== undefined)[0]!;
    expect(flat(ring.props.style).borderColor).toBe(hue(theme, "blue"));
  });
});


describe("large-board search", () => {
  it("uses bounded virtual rows and waits for settled input before filtering 4000 notes", async () => {
    const seed = board(1).items[0]!;
    serverBoard = { ...board(1), items: Array.from({ length: 4000 }, (_, index) => ({ ...seed, id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, title: `任务 ${index}`, body: index === 3999 ? "目标内容" : "普通内容".repeat(500) })) };
    const root = await mount();
    const list = () => root.findAll(node => is(node, "FlatList"))[0]!;
    expect(list().props.windowSize).toBe(5);
    expect(texts(root).filter(text => /^任务 \d+$/.test(text)).length).toBeLessThanOrEqual(12);
    const input = root.find(node => is(node, "TextInput") && node.props.placeholder === "搜索任务");
    await act(async () => input.props.onChangeText("目标内容"));
    expect(texts(root)).not.toContain("任务 3999");
    await advance(160);
    expect(texts(root)).toContain("任务 3999");
    expect(texts(root)).not.toContain("任务 0");
  });
});

describe("desktop primary actions", () => {
  it("exposes pin and priority in the detail header and drops them from the more menu", async () => {
    applyWrites();
    const root = await mount();
    await press(root, "上线检查");
    await press(root, "置顶");
    await advance(0);
    expect(writes().at(-1)!.input.operation).toMatchObject({ type: "update", fields: { pinned: true } });
    expect(pressables(root, "取消置顶").length).toBeGreaterThan(0);
    await press(root, "标为重点");
    await advance(0);
    expect(writes().at(-1)!.input.operation).toMatchObject({ type: "update", fields: { priority: "high" } });
    expect(pressables(root, "取消重点").length).toBeGreaterThan(0);
    await press(root, "更多");
    const menuNode = root.findAll(node => is(node, "Modal") && node.props.title === "更多").at(-1)!;
    const menuLabels = menuNode.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string").map(node => node.props.accessibilityLabel as string);
    expect(menuLabels).toEqual(expect.arrayContaining(["复制内容", "移入回收站"]));
    expect(menuLabels).not.toContain("取消置顶");
    expect(menuLabels).not.toContain("取消重点");
  });

  it("shows the edit icon in the desktop detail header and keeps primary and choose Agent on one row", async () => {
    const root = await mount();
    await press(root, "上线检查");
    const editButtons = pressables(root, "编辑");
    expect(editButtons).toHaveLength(1);
    expect(editButtons[0]!.findAll(node => is(node, "Icon")).map(node => node.props.name)).toContain("Pencil");
    const row = root.find(node => is(node, "View") && node.props.testID === "detail-action-row");
    expect(row.props.style).toMatchObject({ flexDirection: "row", alignItems: "stretch", minHeight: 32 });
    const rowLabels = row.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string").map(node => node.props.accessibilityLabel as string);
    expect(rowLabels).toEqual(["开始处理", "选 Agent"]);
    const chooseIcon = pressables(root, "选 Agent")[0]!.findAll(node => is(node, "Icon")).map(node => node.props.name);
    expect(chooseIcon).toContain("Bot");
  });

  it("keeps low-frequency archive, prompt library, and multi-select inside the desktop more menu while keeping the toolbar lean", async () => {
    const root = await mount();
    expect(pressables(root, "多选")).toHaveLength(0);
    await press(root, "更多操作");
    const menuNode = root.findAll(node => is(node, "Modal") && node.props.title === "更多操作").at(-1)!;
    const menuLabels = menuNode.findAll(node => is(node, "Pressable") && typeof node.props.accessibilityLabel === "string").map(node => node.props.accessibilityLabel as string);
    expect(menuLabels).toEqual(["全局瞬搜 (⌘K)", "组合大盘", "关系图谱", "已完成", "回收站", "指令库 (0)", "项目管理", "多选", "分享管理", "使用引导"]);
    expect(texts(menuNode).join("\n")).not.toContain("视图类型");
    expect(texts(menuNode).join("\n")).toContain("归档");
    await press(root, "多选");
    expect(texts(root)).toContain("已选 0");
    await press(root, "取消选择");
    expect(texts(root)).not.toContain("已选 0");
  });

  it("guards the n shortcut against dialogs/editable/terminal targets and uses the latest active view", async () => {
    applyWrites();
    const listeners: Array<{ type: string; handler: (event: Record<string, unknown>) => void }> = [];
    const savedWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => { listeners.push({ type, handler }); },
      removeEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        const idx = listeners.findIndex(item => item.type === type && item.handler === handler);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    try {
      const root = await mount();
      const keydown = () => listeners.find(item => item.type === "keydown")!.handler;

      // Editable inputs, contentEditable, and terminal/dialog targets must not trigger create.
      const inputEvent = { key: "n", target: { tagName: "INPUT", isContentEditable: false, closest: () => null }, preventDefault: vi.fn() };
      await act(async () => keydown()(inputEvent));
      expect(inputEvent.preventDefault).not.toHaveBeenCalled();

      const editableEvent = { key: "n", target: { tagName: "DIV", isContentEditable: true, closest: () => null }, preventDefault: vi.fn() };
      await act(async () => keydown()(editableEvent));
      expect(editableEvent.preventDefault).not.toHaveBeenCalled();

      const terminalEvent = { key: "n", target: { tagName: "DIV", isContentEditable: false, closest: (sel: string) => sel.includes(".xterm") ? {} : null }, preventDefault: vi.fn() };
      await act(async () => keydown()(terminalEvent));
      expect(terminalEvent.preventDefault).not.toHaveBeenCalled();

      // When a menu is open, the keydown listener is blocked/unregistered so n cannot fire behind it.
      await press(root, "更多操作");
      expect(listeners.some(item => item.type === "keydown")).toBe(false);
      const moreModal = root.findAll(node => is(node, "Modal") && node.props.title === "更多操作").at(-1)!;
      await act(async () => { moreModal.props.onOpenChange(false); });
      expect(listeners.some(item => item.type === "keydown")).toBe(true);

      // Switching view to 收集箱 and pressing n focuses the inline quick-capture input instead of opening a modal.
      await press(root, "收集箱");
      const openInboxTask = { key: "n", target: { tagName: "DIV", isContentEditable: false, closest: () => null }, preventDefault: vi.fn() };
      await act(async () => keydown()(openInboxTask));
      expect(openInboxTask.preventDefault).toHaveBeenCalledTimes(1);
      expect(root.find(node => is(node, "TextInput") && node.props.testID === "inbox-quick-input")).toBeDefined();

      // Switching back to 看板 and pressing n opens the create editor cleanly.
      await press(root, "看板");
      const openBoardTask = { key: "n", target: { tagName: "DIV", isContentEditable: false, closest: () => null }, preventDefault: vi.fn() };
      await act(async () => keydown()(openBoardTask));
      expect(openBoardTask.preventDefault).toHaveBeenCalledTimes(1);
      await act(async () => { root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文").props.onChangeText("快捷键新建任务"); });
      await press(root, "创建");
      await advance(0);
      expect(writes().at(-1)!.input.operation).toMatchObject({ type: "create", fields: { kind: "task", status: "todo", title: "快捷键新建任务" } });
    } finally {
      await act(async () => renderer?.unmount());
      if (savedWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWindow;
    }
  });
});

describe("minimal settings and filter entry points", () => {
  it("removes project settings from the more menu and shows a collapsible filter bar below the toolbar", async () => {
    const root = await mount();
    await press(root, "更多操作");
    expect(texts(root)).not.toContain("项目设置");
    expect(root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "项目设置")).toHaveLength(0);
    await press(root, "更多操作");
    // Dedicated filter bar is visible below the toolbar by default with exposed project directory and high-frequency controls inline.
    expect(root.findAll(node => node.props.testID === "filter-bar")).toHaveLength(1);
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-all")).toBeDefined();
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git")).toBeDefined();
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-manage-pools")).toBeDefined();
    expect(root.find(node => node.props.testID === "quick-needs")).toBeDefined();
    expect(root.find(node => node.props.testID === "filter-worktype-requirement")).toBeDefined();
    expect(root.find(node => node.props.testID === "filter-worktype-bug")).toBeDefined();
    expect(root.find(node => node.props.testID === "filter-worktype-chore")).toBeDefined();
    expect(root.find(node => node.props.testID === "filter-priority-high")).toBeDefined();
    // Clicking the filter toggle collapses and re-expands the bar, and persists across remounts (no filterBarOpen amnesia).
    await press(root, "筛选");
    expect(root.findAll(node => node.props.testID === "filter-bar")).toHaveLength(0);
    await advance(200);
    await act(async () => renderer.unmount());
    const remounted = await mount();
    expect(remounted.findAll(node => node.props.testID === "filter-bar")).toHaveLength(0);
    await press(remounted, "筛选");
    expect(remounted.findAll(node => node.props.testID === "filter-bar")).toHaveLength(1);
  });

  it("exposes project management from the more menu and directly from the filter bar project list", async () => {
    const root = await mount();
    await press(root, "更多操作");
    await press(root, "项目管理");
    expect(texts(root)).toContain("为任务分类归属，并配置默认关联的代码仓库。");

    await press(root, "关闭");
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "filter-manage-pools").props.onPress());
    expect(texts(root)).toContain("为任务分类归属，并配置默认关联的代码仓库。");
  });

  it("uses the unified four Notion view names, standalone Prompt Library entry, and matching line icons", async () => {
    expect(KIND_LABELS).toEqual({ task: "任务", prompt: "指令", idea: "灵感" });
    expect(KIND_ICONS).toEqual({ task: "CheckSquare", prompt: "Terminal", idea: "Lightbulb" });
    expect(t("designLibrary.title")).toBe("设计");
    const desktop = await mount(false);
    expect(pressables(desktop, "大纲树")).toHaveLength(1);
    expect(pressables(desktop, "看板")).toHaveLength(2); // top 4-view switcher + board layout toggle
    expect(pressables(desktop, "收集箱")).toHaveLength(1);
    expect(pressables(desktop, "设计")).toHaveLength(1);
    expect(desktop.findAll(node => is(node, "Pressable") && node.props.testID === "prompt-library-button")).toHaveLength(0);
    await press(desktop, "更多操作");
    expect(desktop.findAll(node => is(node, "Pressable") && String(node.props.accessibilityLabel ?? "").startsWith("指令库"))).toHaveLength(1);
    await act(async () => renderer.unmount());

    const root = await mount(true);
    await press(root, "视图切换");
    const icons = root.findAll(node => is(node, "Icon")).map(node => node.props.name);
    expect(icons).toEqual(expect.arrayContaining(["ListTree", "Columns3", "Inbox", "LayoutGrid", "Terminal"]));
  });

  it("shows the view switch on phones, fills the search row and keeps the more menu to two tidy groups", async () => {
    const root = await mount(true);
    await press(root, "视图切换");
    await press(root, "收集箱 (0)");
    expect(root.find(node => is(node, "TextInput") && node.props.placeholder === "搜索收集箱")).toBeDefined();

    await press(root, "视图切换");
    await press(root, "看板 (1)");
    await press(root, "更多操作");
    const menu = texts(root).join("\n");
    expect(menu).toContain("归档");
    expect(menu).toContain("已完成");
    expect(menu).toContain("回收站");
    expect(menu).toContain("工具");
    expect(menu).toContain("指令库 (0)");
    expect(menu).toContain("项目管理");
    expect(menu).toContain("多选");
    expect(menu).toContain("分享管理");
    expect(menu).not.toContain("归属项目管理");
    expect(menu).not.toContain("工具与设置");
    expect(menu).not.toContain("视图类型");
    expect(menu).not.toContain("灵感 (");
    expect(menu).not.toContain("存储与保留");
  });

  it("keeps project management wording free of Space and module leftovers and confirms deletion by task count", async () => {
    host.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [
      { id: "prj_git", name: "Git 项目", color: "blue", order: 0, createdAt: now, repoIds: ["prj_git"] },
      { id: "pool_empty", name: "空项目", color: "green", order: 1, createdAt: now, repoIds: [] },
    ], filters: [] }));
    const root = await mount();
    await press(root, "更多操作");
    const moreModal = root.findAll(node => is(node, "Modal") && node.props.title === "更多操作").at(-1)!;
    await press(moreModal, "项目管理");
    expect(texts(root)).toContain("项目管理");
    expect(texts(root)).toContain("为任务分类归属，并配置默认关联的代码仓库。");
    expect(texts(root).join("\n")).not.toMatch(/Space|模块/);

    await press(root, "空项目");
    await press(root, "删除项目");
    expect(texts(root)).toContain("确定删除「空项目」吗？");
    expect(texts(root).join("\n")).not.toMatch(/Space|模块/);
    await press(root, "取消");

    await press(root, "Git 项目");
    await press(root, "删除项目");
    expect(texts(root)).toContain("「Git 项目」下仍有 1 项未完成任务或活跃设计，请先移走或归档后再删除。");
  });
});

describe("pool name input", () => {
  it("keeps the text in the field itself and creates the pool from the final name", async () => {
    const root = await mount();
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "filter-manage-pools").props.onPress());
    await press(root, "新建项目");
    const field = () => root.find(node => is(node, "TextInput") && node.props.placeholder === "项目名称");
    // 文本框自持文本：没有受控 value 往返，中文输入法的组合过程不会被父组件重渲染打断。
    expect(field().props.value).toBeUndefined();
    expect(field().props.defaultValue).toBe("");
    await act(async () => field().props.onChangeText("中文"));
    await act(async () => field().props.onChangeText("中文项目"));
    await press(root, "创建项目");
    await act(async () => { await Promise.resolve(); });
    const write = host.calls.filter(call => call.method === "project-notes.taxonomy.write").at(-1)!;
    expect(write.input).toMatchObject({ expectedRevision: 1, operation: { type: "pool.create", name: "中文项目" } });
  });
});

describe("project scope and quick filters", () => {
  it("exposes project chips directly in design and task views and keeps selected project in sync", async () => {
    const root = await mount();
    await press(root, "设计");
    await advance(0);
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-all").props.accessibilityState).toMatchObject({ selected: true });
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git").props.onPress());
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git").props.accessibilityState).toMatchObject({ selected: true });
    await press(root, "看板");
    await advance(0);
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git").props.accessibilityState).toMatchObject({ selected: true });
    await press(root, "大纲树");
    await advance(0);
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git").props.accessibilityState).toMatchObject({ selected: true });
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "quick-clear").props.onPress());
    await act(async () => { await Promise.resolve(); });
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-all").props.accessibilityState).toMatchObject({ selected: true });
  });

  it("collapses the filter bar by default on phones and exposes project, 需要处理, type and priority chips after toggling", async () => {
    const root = await mount(true);
    // Phones collapse the filter bar on first paint to reclaim vertical viewport.
    expect(root.findAll(node => node.props.testID === "filter-bar")).toHaveLength(0);
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "filter-bar-toggle").props.onPress());
    expect(root.findAll(node => node.props.testID === "filter-bar")).toHaveLength(1);
    expect(root.findAll(node => is(node, "Pressable") && node.props.testID === "filter-pool-all")).toHaveLength(1);
    expect(root.findAll(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git")).toHaveLength(1);
    const needs = root.find(node => node.props.testID === "quick-needs");
    const bug = root.find(node => node.props.testID === "filter-worktype-bug");
    expect(needs).toBeDefined();
    expect(bug).toBeDefined();
    await act(async () => needs.props.onPress());
    expect(texts(root).join("\n")).not.toContain("上线检查");
    await act(async () => needs.props.onPress());
    await act(async () => bug.props.onPress());
    await act(async () => { await Promise.resolve(); });
    expect(texts(root).join("\n")).not.toContain("上线检查");
  });

  it("preserves active filters after creating a new task and shows them when the filter bar is collapsed", async () => {
    applyWrites();
    const root = await mount();
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git").props.onPress());
    await act(async () => root.find(node => is(node, "Pressable") && node.props.testID === "filter-priority-high").props.onPress());
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-priority-high").props.accessibilityState).toMatchObject({ selected: true });
    expect(root.findAll(node => is(node, "Pressable") && node.props.testID === "quick-clear")).toHaveLength(1);

    await press(root, "新建任务");
    const body = root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === "正文");
    await act(async () => body.props.onChangeText("在筛选下新建的高优任务"));
    await press(root, "创建");
    await advance(0);

    // Active pool and priority filters stay active after task creation and remain visible if the filter bar is collapsed.
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git").props.accessibilityState).toMatchObject({ selected: true });
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "filter-priority-high").props.accessibilityState).toMatchObject({ selected: true });
    await press(root, "筛选");
    expect(root.findAll(node => is(node, "View") && node.props.testID === "active-filter-pool")).toHaveLength(1);
    expect(root.findAll(node => is(node, "View") && node.props.testID === "active-filter-priority")).toHaveLength(1);
    expect(writes().at(-1)!.input.operation).toMatchObject({
      type: "create",
      fields: { kind: "task", priority: "high", poolId: "prj_git" },
    });
  });

  it("shares a design directly from the gallery card, applies shareConfig, and copies the link to clipboard", async () => {
    const shareId = "c".repeat(32);
    host.handlers.set("project-notes.design-library.list", async () => ({
      designs: [{
        key: "note-task-1", slug: "home", title: "首页改版", commit: "abc1234", createdAt: now, updatedAt: now,
        archived: false, live: true, artboards: ["默认态"], artboardRefs: [{ id: "a", title: "默认态", file: "a.html" }], poolId: "prj_git",
      }],
      attachedReports: [],
    }));
    host.handlers.set("project-notes.report.list", async () => ({
      exports: [],
      shareConfig: { mode: "custom", customOrigin: "100.64.0.10" },
      hostCandidates: [{ address: "192.168.1.20", kind: "lan", label: "LAN" }],
    }));
    host.handlers.set("project-notes.report.export", async () => ({
      id: "exp-gallery-1",
      url: `http://192.168.1.20:18788/s/${shareId}/`,
      title: "首页改版",
      dir: "/tmp/export",
      createdAt: now,
      snapshotAt: now,
      shareId,
      host: "192.168.1.20",
      port: 18788,
      status: "serving",
    }));
    const root = await mount();
    await press(root, "设计");
    await advance(0);
    const shareBtn = root.find(node => is(node, "Pressable") && node.props.testID === "design-share-note-task-1-home");
    await act(async () => { await shareBtn.props.onPress(); });
    await advance(0);
    expect(host.calls.find(call => call.method === "project-notes.report.export")?.input).toMatchObject({
      scope: { kind: "design", key: "note-task-1", slug: "home" },
      mode: "lan",
    });
    expect(host.copies).toEqual([`http://100.64.0.10:18788/s/${shareId}/`]);
    expect(host.toasts.at(-1)).toBe("分享链接已生成并复制到剪贴板");
    // Does not open the single-design modal when clipboard copy succeeds.
    expect(root.findAll(node => is(node, "Modal") && node.props.title === "分享设计")).toHaveLength(0);
  });
});

describe("Notion multi-view workbench", () => {
  it("switches across Outline, Board, Inbox, and Designs and routes standalone Prompt Library via openScreen", async () => {
    const openScreen = vi.fn();
    host.handlers.set("project-notes.design-library.list", async () => ({ designs: [], attachedReports: [] }));
    const root = await mount(false, { openScreen });

    expect(root.findAll(node => node.props.testID === "board-mode-bar")).toHaveLength(0);
    expect(root.findAll(node => node.props.testID === "board-layout-toggle")).toHaveLength(1);
    expect(root.findAll(node => is(node, "Pressable") && node.props.testID === "filter-include-subtasks")).toHaveLength(1);
    await press(root, "大纲树");
    await advance(0);
    expect(root.findAll(node => node.props.testID === "work-tree-view")).toHaveLength(1);
    await press(root, "收集箱");
    await advance(0);
    expect(root.findAll(node => node.props.testID === "inbox-view")).toHaveLength(1);
    await press(root, "设计");
    await advance(0);
    expect(root.findAll(node => node.props.testID === "inbox-view")).toHaveLength(0);
    await press(root, "看板");
    await advance(0);
    expect(root.findAll(node => node.props.testID === "board-layout-toggle")).toHaveLength(1);

    await press(root, "更多操作");
    await pressPrefix(root, "指令库");
    expect(openScreen).toHaveBeenCalledWith({ screenId: "prompts" });
  });

  it("toggles board subtasks via 包含子任务 filter chip (main-only with Rollup vs with parent breadcrumb)", async () => {
    const parentId = "11111111-1111-4111-8111-111111111111";
    const childDoneId = "22222222-2222-4222-8222-222222222222";
    const childTodoId = "33333333-3333-4333-8333-333333333333";
    const base = board(1).items[0]!;
    serverBoard = {
      projectId: "prj_git",
      revision: 1,
      items: [
        { ...base, id: parentId, parentId: null, title: "支付改造", status: "doing" },
        { ...base, id: childDoneId, parentId, title: "弱网重试条", status: "done" },
        { ...base, id: childTodoId, parentId, title: "幂等键校验", status: "todo" },
      ],
    };
    const root = await mount();
    await layoutRootTo(root, 1200);

    // Default main-tasks-only: only parent card shows on board, carrying Rollup subtask progress pill.
    expect(texts(root)).toContain("支付改造");
    expect(texts(root)).not.toContain("弱网重试条");
    expect(texts(root)).not.toContain("幂等键校验");
    const rollup = root.find(node => node.props.testID === "rollup-pill");
    expect(texts(rollup)).toContain("1/2 子任务");

    // Toggle 包含子任务 on: child tasks surface on board with "上级：支付改造" breadcrumb.
    await press(root, "包含子任务");
    await advance(0);
    expect(texts(root)).toContain("弱网重试条");
    expect(texts(root)).toContain("幂等键校验");
    const crumb = root.find(node => node.props.testID === `note-parent-crumb-${childTodoId}`);
    expect(texts(crumb)).toContain("上级：支付改造");

    // Toggle 包含子任务 off: hides children again.
    await press(root, "包含子任务");
    await advance(0);
    expect(texts(root)).not.toContain("幂等键校验");
  });

  it("captures an inbox node on Enter and promotes it to To do in place via 排进待办", async () => {
    applyWrites();
    const root = await mount();
    await press(root, "收集箱");
    await advance(0);
    const input = () => root.find(node => is(node, "TextInput") && node.props.testID === "inbox-quick-input");
    await act(async () => { input().props.onChangeText("随手记一条新灵感"); });
    await act(async () => { await input().props.onSubmitEditing(); });
    await advance(0);

    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.input.operation).toMatchObject({
      type: "create",
      fields: { kind: "task", status: "inbox", title: "随手记一条新灵感" },
    });
    expect(host.toasts).toContain("已收进收集箱");
    expect(input().props.value).toBe("");

    const createdId = "7a1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
    expect(root.find(node => node.props.testID === `inbox-card-${createdId}`)).toBeDefined();
    await act(async () => {
      root.find(node => is(node, "Pressable") && node.props.testID === `inbox-to-todo-${createdId}`).props.onPress();
    });
    await advance(0);

    expect(writes()).toHaveLength(2);
    expect(writes()[1]!.input.operation).toMatchObject({
      type: "update",
      id: createdId,
      expectedRevision: 1,
      fields: { status: "todo" },
    });
    expect(host.toasts).toContain("已排进待办");
    expect(root.findAll(node => node.props.testID === `inbox-card-${createdId}`)).toHaveLength(0);
    await press(root, "看板");
    await advance(0);
    expect(texts(root)).toContain("随手记一条新灵感");
  });

  it("opens unified centered modal on desktop (no side-peek-panel) and compact fullscreen + chips on phones", async () => {
    const root = await mount(false);
    await layoutRootTo(root, 1200);

    await press(root, "上线检查");
    await advance(0);
    // Desktop opens unified centered OverlayModalShell instead of a right-docked Side Peek panel.
    expect(root.findAll(node => is(node, "View") && node.props.testID === "side-peek-panel")).toHaveLength(0);
    expect(root.findAll(node => is(node, "View") && node.props.testID === "task-detail-modal")).toHaveLength(1);
    expect(root.find(node => is(node, "View") && node.props.testID === `note-status-${itemId}`)).toBeDefined();
    await press(root, "关闭");
    await advance(0);
    expect(root.findAll(node => is(node, "View") && node.props.testID === "task-detail-modal")).toHaveLength(0);
    await act(async () => renderer.unmount());

    // Compact phone layout defaults the filter bar collapsed on first paint, preserves balanced 新建会话 + 新建任务
    // bottom bar, reveals all filter chips on toggling filter-bar-toggle, and opens fullscreen compact-detail.
    const phone = await mount(true);
    await layoutRootTo(phone, 390, 844);
    expect(phone.findAll(node => node.props.testID === "board-mode-bar")).toHaveLength(0);
    expect(phone.findAll(node => node.props.testID === "filter-bar")).toHaveLength(0);
    expect(phone.find(node => is(node, "Pressable") && node.props.testID === "filter-bar-toggle")).toBeDefined();
    expect(phone.find(node => is(node, "Pressable") && node.props.testID === "instant-start-space").props.accessibilityLabel).toBe("新建会话");
    expect(pressables(phone, "新建任务")).toHaveLength(1);
    expect(pressables(phone, "开始处理")).toHaveLength(0);
    await act(async () => phone.find(node => is(node, "Pressable") && node.props.testID === "filter-bar-toggle").props.onPress());
    expect(phone.findAll(node => node.props.testID === "filter-bar")).toHaveLength(1);
    expect(phone.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-all")).toBeDefined();
    expect(phone.find(node => is(node, "Pressable") && node.props.testID === "filter-pool-prj_git")).toBeDefined();
    expect(phone.find(node => node.props.testID === "quick-needs")).toBeDefined();
    expect(phone.find(node => node.props.testID === "filter-worktype-bug")).toBeDefined();
    expect(phone.find(node => node.props.testID === "filter-priority-high")).toBeDefined();
    expect(phone.find(node => node.props.testID === "filter-include-subtasks")).toBeDefined();
    await press(phone, "待办");
    await press(phone, "上线检查");
    await advance(0);
    expect(phone.findAll(node => is(node, "View") && node.props.testID === "side-peek-panel")).toHaveLength(0);
    expect(phone.findAll(node => (is(node, "SafeAreaView") || is(node, "View")) && node.props.testID === "compact-detail")).toHaveLength(1);
  });

  it("shows truthful status toast without claiming linked sessions were archived when marking a task done", async () => {
    applyWrites();
    const root = await mount();
    await press(root, "上线检查");
    await press(root, "切换状态：待办");
    const doneTab = root.find(node => is(node, "Pressable") && node.props.accessibilityRole === "tab" && node.props.accessibilityLabel === "已完成");
    await act(async () => doneTab.props.onPress());
    await advance(0);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.input.operation).toMatchObject({ type: "update", id: itemId, fields: { status: "done" } });
    expect(host.toasts).toContain("已移到已完成");
    expect(host.toasts.some(msg => msg.includes("关联会话已归档"))).toBe(false);
  });

  it("forwards j/k keyboard focus in the designs view to render visible focus highlight on DesignGallery cards", async () => {
    const listeners: Array<{ type: string; handler: (event: Record<string, unknown>) => void }> = [];
    const savedWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => { listeners.push({ type, handler }); },
      removeEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        const idx = listeners.findIndex(item => item.type === type && item.handler === handler);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    };
    host.handlers.set("project-notes.design-library.list", async () => ({
      designs: [
        { key: "note-1", slug: "alpha", title: "首版设计", commit: "", createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z", archived: false, live: true, artboards: [], artboardRefs: [], poolId: "prj_git" },
        { key: "note-2", slug: "beta", title: "次版设计", commit: "", createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", archived: false, live: true, artboards: [], artboardRefs: [], poolId: "prj_git" },
      ],
      attachedReports: [],
    }));
    host.handlers.set("project-notes.report.list", async () => ({ exports: [], shareConfig: { mode: "lan" }, hostCandidates: [] }));
    try {
      const root = await mount();
      await layoutRootTo(root, 1200);
      await press(root, "设计");
      await advance(0);
      const keydown = () => listeners.find(item => item.type === "keydown")!.handler;
      const keyEvent = (key: string) => ({ key, target: { tagName: "DIV", isContentEditable: false, closest: () => null }, preventDefault: vi.fn() });

      await act(async () => keydown()(keyEvent("j")));
      expect(root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-1-alpha")).toHaveLength(1);
      expect(root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-2-beta")).toHaveLength(0);

      await act(async () => keydown()(keyEvent("j")));
      expect(root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-1-alpha")).toHaveLength(0);
      expect(root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-2-beta")).toHaveLength(1);

      await act(async () => keydown()(keyEvent("k")));
      expect(root.findAll(node => is(node, "View") && node.props.testID === "design-card-focus-note-1-alpha")).toHaveLength(1);
    } finally {
      await act(async () => renderer?.unmount());
      if (savedWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWindow;
    }
  });
});

describe("QuickManager and PromptPicker UX polish", () => {
  it("labels QuickManager removal truthfully as 移出一键发送 with a neutral X button instead of a danger trash icon", async () => {
    const onRemove = vi.fn();
    const promptId = "11111111-1111-4111-8111-111111111100";
    const entry = { projectId: "prj_git", itemId: promptId, label: "代码审查", template: false, hidden: false, revision: 1 };
    const storePrompt = { id: promptId, title: "代码审查", body: "检查边界", tags: [], pinned: false, revision: 1, createdAt: now, updatedAt: now, deletedAt: null };
    const client = new QueryClient();
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client }, createElement(QuickManager, {
        theme, open: true, onClose: vi.fn(), entries: [entry], prompts: [storePrompt], busy: false, error: null, onMove: vi.fn(), onRemove,
      })));
    });
    await advance(0);
    const root = renderer.root;
    expect(texts(root)).toContain("移出一键发送");
    expect(texts(root)).not.toContain("移入回收站");
    const removeBtn = pressables(root, "删除「代码审查」")[0]!;
    const icons = removeBtn.findAll(node => is(node, "Icon")).map(node => node.props.name);
    expect(icons).toContain("X");
    expect(icons).not.toContain("Trash2");
    await act(async () => { removeBtn.props.onPress(); });
    expect(onRemove).toHaveBeenCalledWith(entry);
  });

  it("centers fullscreen PromptPicker and provides horizontal #tag quick-filter chips plus clickable card tag badges", async () => {
    const pArchId = "11111111-1111-4111-8111-111111111101";
    const pTestId = "22222222-2222-4222-8222-222222222202";
    const pSecId = "33333333-3333-4333-8333-333333333303";
    host.handlers.set("project-notes.prompts.read", async () => ({
      version: 1,
      revision: 1,
      prompts: [
        { id: pArchId, title: "架构评审", body: "审阅架构边界", tags: ["架构", "评审"], pinned: true, revision: 1, createdAt: now, updatedAt: now, deletedAt: null },
        { id: pTestId, title: "单测补充", body: "补齐边界单测", tags: ["测试"], pinned: false, revision: 1, createdAt: now, updatedAt: now, deletedAt: null },
        { id: pSecId, title: "安全自查", body: "排查越权风险", tags: ["评审", "安全"], pinned: false, revision: 1, createdAt: now, updatedAt: now, deletedAt: null },
      ],
    }));
    host.handlers.set("project-notes.deferred.list", async () => []);
    host.handlers.set("settings.quick-prompts.read", async () => ({ status: "ready", revision: "q-1", values: { prompts: [] } }));
    const client = new QueryClient();
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client }, createElement(PromptPicker, {
        theme, host: { id: "srv-prompts-ux", label: "测试主机" }, layout: { compact: false, platform: "web" }, presentation: "screen", manageable: true,
      } as never)));
    });
    await advance(0);
    const root = renderer.root;

    // 1. Fullscreen container centers cleanly on wide screens.
    const picker = root.find(node => is(node, "View") && node.props.testID === "prompt-picker");
    expect(picker.props.style).toMatchObject({ width: "100%", alignSelf: "center" });

    // 2. Horizontal #tag quick-filter bar renders deduplicated sorted tags with 全部标签 reset.
    const tagBar = root.find(node => is(node, "ScrollView") && node.props.testID === "prompt-tag-filter-bar");
    expect(tagBar.props.horizontal).toBe(true);
    const allChip = root.find(node => is(node, "Pressable") && node.props.testID === "prompt-tag-filter-all");
    expect(allChip.props.accessibilityLabel).toBe("全部标签");
    expect(allChip.props.accessibilityState).toMatchObject({ selected: true });
    expect(texts(tagBar)).toEqual(["全部标签", "#安全", "#测试", "#架构", "#评审"]);

    // 3. Clicking a #tag chip filters the list and 全部标签 resets it.
    await act(async () => { root.find(node => is(node, "Pressable") && node.props.testID === "prompt-tag-filter-评审").props.onPress(); });
    expect(texts(root)).toContain("架构评审");
    expect(texts(root)).toContain("安全自查");
    expect(texts(root)).not.toContain("单测补充");
    await act(async () => { allChip.props.onPress(); });
    expect(texts(root)).toContain("单测补充");

    // 4. Clicking a #tag badge directly on a prompt card toggles the tag filter without opening preview mode.
    await act(async () => { root.find(node => is(node, "Pressable") && node.props.testID === `prompt-card-tag-${pTestId}-测试`).props.onPress(); });
    expect(texts(root)).toContain("单测补充");
    expect(texts(root)).not.toContain("架构评审");
    expect(pressables(root, "重新选择")).toHaveLength(0);
    expect(root.find(node => is(node, "Pressable") && node.props.testID === "prompt-tag-filter-测试").props.accessibilityState).toMatchObject({ selected: true });

    // Clicking the active card tag badge again clears the filter back to all prompts.
    await act(async () => { root.find(node => is(node, "Pressable") && node.props.testID === `prompt-card-tag-${pTestId}-测试`).props.onPress(); });
    expect(texts(root)).toContain("架构评审");
    expect(texts(root)).toContain("单测补充");
  });
});
