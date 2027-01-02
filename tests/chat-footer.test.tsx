import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { environmentManager, notifyManager } from "@tanstack/react-query";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import { t } from "../shared/text";
import type { ChatNote } from "../shared/launch";
import type { BoardItem } from "../shared/board";
import { watchWorkspaceStateSub } from "../shared/reconcile";
import type { AgentDirectory } from "../client/agent-directory";

const appState = vi.hoisted(() => {
  const listeners = new Set<(state: string) => void>();
  return {
    currentState: "active",
    addEventListener: (_event: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return { remove: () => { listeners.delete(listener); } };
    },
    emit(next: string) {
      this.currentState = next;
      for (const listener of [...listeners]) listener(next);
    },
  };
});

vi.mock("react-native", () => ({ View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { OS: "web" }, StyleSheet: { hairlineWidth: 1 }, ActivityIndicator: "ActivityIndicator", AppState: appState }));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: unknown }) => open ? createElement("Modal", { title }, children as never) : null,
    { Content: ({ children }: { children: unknown }) => children as never });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({ show: () => undefined }), copyText: async () => undefined };
});

const { ChatNoteFooter, disposeDialogQueryClient } = await import("../client/chat-footer");
const { mergePrimaryAndWorkspaceNotes } = await import("../client/chat-footer-base");
const { closeDesignDialog, openLatestDesignDialog, openTaskDialog } = await import("../client/design-popover");

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

const theme = {
  colors: { surface0: "#000", surface1: "#111", surface2: "#222", border: "#333", foreground: "#fff", foregroundMuted: "#888", accent: "#36f",
    accentForeground: "#fff", statusSuccess: "#2c5", statusWarning: "#fa3", statusDanger: "#f33" },
};
const note: ChatNote = { projectId: "prj_x", itemId: "00000000-0000-4000-8000-000000000001", title: "登录页崩溃", status: "doing", workType: "bug" };
const task: BoardItem = { id: note.itemId, projectId: "prj_x", kind: "task", title: "登录页崩溃", body: "", status: "doing", priority: "normal", pinned: false,
  tags: [], due: null, source: null, parentId: null, poolId: null, repoId: null, workType: "bug", completedAt: null,
  revision: 3, createdAt: "2026-12-12T00:00:00.000Z", updatedAt: "2026-12-12T00:00:00.000Z", deletedAt: null };

function directoryFor(workspaceId: string | null, itemId: string | null = null): AgentDirectory {
  return { ready: () => true, get: () => workspaceId ? { workspaceId, itemId } as never : { workspaceId: null } as never, list: () => [], subscribe: () => () => undefined, version: () => 1, dispose: () => undefined };
}

function controllableDirectory(workspaceId: string, itemId: string | null, status: string) {
  let agent = { id: "agent-1", workspaceId, itemId, status } as never;
  let version = 0;
  const listeners = new Set<(changed: ReadonlySet<string> | null) => void>();
  const directory: AgentDirectory = {
    ready: () => true,
    get: () => agent,
    list: () => [agent],
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    version: () => version,
    dispose: () => undefined,
  };
  return {
    directory,
    setStatus(next: string) {
      agent = { ...(agent as object), status: next } as never;
      version += 1;
      for (const listener of [...listeners]) listener(null);
    },
  };
}
function mount(options: { workspaceId?: string | null; note?: ChatNote | null; itemId?: string | null; items?: BoardItem[]; designStatus?: unknown; directory?: AgentDirectory; services?: Record<string, unknown> } = {}) {
  const openScreen = vi.fn(), bind = vi.fn(async () => ({ launchId: "bind-1", stage: "started", workspaceId: "wks_1", agentId: "agent-1", error: null, replayed: false }));
  const rpc = vi.fn(async (contract: { name: string }) => {
    if (contract.name === "project-notes.workspace-note") return { note: "note" in options ? options.note : note };
    if (contract.name === "project-notes.design-status") {
      const value = typeof options.designStatus === "function" ? (options.designStatus as () => unknown)() : "designStatus" in options ? options.designStatus : null;
      return { [task.id]: value };
    }
    if (contract.name === "project-notes.design-library.list") return { designs: [] };
    if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: options.items ?? [task] }] };
    if (contract.name === "project-notes.bind-workspace") return bind();
    if (contract.name === "project-notes.bind-new-note") return { launchId: "bind-new-1", stage: "started", workspaceId: "wks_1", agentId: "agent-1", itemId: "00000000-0000-4000-8000-000000000002", error: null, replayed: false };
    if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: [{ id: "__inbox__", name: "Web 应用", color: "blue", repoIds: [], createdAt: "2026-01-01T00:00:00.000Z" }] };
    if (contract.name === "project-notes.space-draft") return { title: "登录页点不动了", body: "登录页点不动了，一直转圈", workType: "bug" };
    throw new Error(`unexpected ${contract.name}`);
  });
  let pushWorkspaceState: ((ev?: Record<string, unknown>) => void) | null = null;
  const subscribe = vi.fn((contract: { name: string }, _input: unknown, onEvent: (ev?: Record<string, unknown>) => void) => {
    if (contract.name === watchWorkspaceStateSub.name) pushWorkspaceState = onEvent;
    return () => { pushWorkspaceState = null; };
  });
  const client = { rpc, subscribe };
  const tree = create(createElement(ChatNoteFooter, {
    agentId: "agent-1", openScreen, theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
    client, directory: options.directory ?? directoryFor("workspaceId" in options ? options.workspaceId ?? null : "wks_1", options.itemId ?? null),
    ...(options.services ? { services: options.services } : {}),
  } as never));
  return { tree, openScreen, client, rpc, bind, subscribe, emitWorkspaceState: (ev?: Record<string, unknown>) => pushWorkspaceState?.(ev) };
}

const text = (tree: ReturnType<typeof create>) => tree.root.findAllByType("Text" as never).map(node => node.props.children).join("|");
const press = async (tree: ReturnType<typeof create>, label: string) => {
  const target = tree.root.findAll(node => node.props.accessibilityLabel === label).at(-1)!;
  await act(async () => { await target.props.onPress(); });
};

describe("chat footer", () => {
  beforeEach(() => {
    closeDesignDialog();
    disposeDialogQueryClient();
    appState.emit("active");
    bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
  });

  it("shows the note its workspace is linked to and opens it in place, with a way back to the notes screen", async () => {
    const { tree, openScreen, client } = mount();
    await act(async () => { await Promise.resolve(); });
    expect(client.rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.workspace-note" }), { workspaceId: "wks_1" });
    const shown = text(tree);
    expect(shown).toContain("缺陷");
    expect(shown).toContain("登录页崩溃");
    expect(shown).toContain("进行中");
    await press(tree, "打开任务：登录页崩溃");
    await act(async () => { await vi.waitFor(() => expect(tree.root.findAll(node => node.props.testID === "detail-status-trigger").length).toBeGreaterThan(0)); });
    expect(client.rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.dashboard" }), {});
    expect(text(tree)).toContain("任务详情");
    await press(tree, "在看板中打开");
    expect(openScreen).toHaveBeenCalledWith({ screenId: "notes", params: { itemId: note.itemId } });
  });

  it("offers a lightweight 1-line bind whisper for an unbound Space and shows the note once linked", async () => {
    const openCockpit = vi.fn();
    const { tree, rpc, bind } = mount({ note: null, services: { openCockpit } });
    await act(async () => { await Promise.resolve(); });
    expect(text(tree)).toContain("绑定任务");
    expect(text(tree)).not.toContain("项目舱");
    expect(text(tree)).not.toContain("这个 Space 还没有绑定任务");
    expect(text(tree)).not.toContain("绑定：");
    await press(tree, "绑定任务");
    await act(async () => { await Promise.resolve(); });
    // Opening on the default "new" tab defers full dashboard loading until switching to "existing".
    expect(rpc).not.toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.dashboard" }), expect.anything());
    await press(tree, "绑定已有任务");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.dashboard" }), { projection: "summary", includeTrash: false });
    await press(tree, "绑定：登录页崩溃");
    expect(bind).toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.bind-workspace" }), { itemId: note.itemId, sourceProjectId: "prj_x", workspaceId: "wks_1", agentId: "agent-1" });
    expect(text(tree)).toContain("登录页崩溃");
  });

  it("defaults to the auto-extracted conversation draft, lets it be edited and filed, then creates and links it", async () => {
    const { tree, rpc } = mount({ note: null });
    await act(async () => { await Promise.resolve(); });
    await press(tree, "绑定任务");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    // Offers an explicit "未归属项目" option alongside user pools so projectless chats are never forced into pools[0].
    expect(text(tree)).not.toContain("随手记");
    expect(text(tree)).toContain("未归属项目");
    expect(text(tree)).toContain("Web 应用");
    // Defaults directly to 「从对话新建」 with extracted title, body and locally inferred work type.
    const title = tree.root.findAll(node => node.props.accessibilityLabel === "任务标题").at(-1)!;
    expect(title.props.defaultValue).toBe("登录页点不动了");
    const body = tree.root.findAll(node => node.props.accessibilityLabel === "正文").at(-1)!;
    expect(body.props.defaultValue).toBe("登录页点不动了，一直转圈");
    expect(body.props.placeholder).toBe("补充背景、目标或验收要点（选填）");
    await act(async () => { title.props.onChangeText("Safari 下登录页一直转圈"); });
    await press(tree, "Web 应用");
    await press(tree, "创建并绑定");
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.bind-new-note" }), {
      workspaceId: "wks_1", agentId: "agent-1", title: "Safari 下登录页一直转圈", body: "登录页点不动了，一直转圈", workType: "bug", poolId: "__inbox__",
    });
    expect(text(tree)).toContain("Safari 下登录页一直转圈");
    expect(text(tree)).toContain("进行中");
  });

  it("populates the fast draft immediately, refines untouched fields in background, and reloads tasks on reopen", async () => {
    let resolveRefine!: (value: { title: string; body: string; workType: "requirement" | "bug" | "chore"; poolId: string | null }) => void;
    let boardItems: BoardItem[] = [task];
    const rpc = vi.fn(async (contract: { name: string }, input?: { refine?: boolean }) => {
      if (contract.name === "project-notes.workspace-note") return { note: null };
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: boardItems }] };
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: [{ id: "pool-1", name: "Web 应用", color: "blue", repoIds: [], createdAt: "2026-01-01T00:00:00.000Z" }] };
      if (contract.name === "project-notes.bind-new-note") return { launchId: "bind-new-2", stage: "started", workspaceId: "wks_1", agentId: "agent-1", itemId: "00000000-0000-4000-8000-000000000003", error: null, replayed: false };
      if (contract.name === "project-notes.space-draft") {
        if (input?.refine === false) return { title: "快速标题", body: "对话原始正文", workType: "requirement", poolId: null };
        return new Promise(resolve => { resolveRefine = resolve; });
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-1", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: true, platform: "ios" },
      client: { rpc }, directory: directoryFor("wks_1", null),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); });
      await press(tree, "绑定任务");
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      // Phase 1 fast draft already populated the form while Phase 2 AI refinement runs in the background.
      const title = tree.root.findAll(node => node.props.accessibilityLabel === "任务标题").at(-1)!;
      expect(title.props.defaultValue).toBe("快速标题");
      expect(text(tree)).toContain("AI 正在润色标题与归类");

      // User edits title while AI is refining: AI result must preserve the user's title and still refine untouched pool/type.
      await act(async () => { title.props.onChangeText("我手改的标题"); });
      await act(async () => {
        resolveRefine({ title: "AI 生成的标题", body: "对话原始正文", workType: "chore", poolId: "pool-1" });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(text(tree)).not.toContain("AI 正在润色标题与归类");
      // Owned native input keeps its own typed value instead of resetting to the AI title.
      expect(tree.root.findAll(node => node.props.accessibilityLabel === "任务标题").at(-1)!.props.defaultValue).toBe("快速标题");
      expect(text(tree)).toContain("Web 应用");

      // Close and reopen after a newly created task arrives: switching to 绑定已有任务 shows the fresh task.
      const modal = tree.root.findAll(node => (node.type as unknown) === "Modal" || typeof node.props.onOpenChange === "function")
        .find(node => typeof node.props.onOpenChange === "function")!;
      await act(async () => { modal.props.onOpenChange(false); });
      const newerTask: BoardItem = { ...task, id: "00000000-0000-4000-8000-000000000099", title: "刚新建的任务", updatedAt: "2026-12-19T23:20:00.000Z" };
      boardItems = [task, newerTask];
      await press(tree, "绑定任务");
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      await press(tree, "绑定已有任务");
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(text(tree)).toContain("刚新建的任务");
      await press(tree, "从对话新建");
      await act(async () => {
        resolveRefine({ title: "AI 第二次标题", body: "对话原始正文", workType: "chore", poolId: "pool-1" });
        await Promise.resolve();
      });
      const title2 = tree.root.findAll(node => node.props.accessibilityLabel === "任务标题").at(-1)!;
      await act(async () => { title2.props.onChangeText("最终确认标题"); });
      await press(tree, "创建并绑定");
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.bind-new-note" }), {
        workspaceId: "wks_1", agentId: "agent-1", title: "最终确认标题", body: "对话原始正文", workType: "chore", poolId: "pool-1",
      });
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("anchors the footer to the agent's own task when agents share a workspace", async () => {
    const own: BoardItem = { ...task, id: "00000000-0000-4000-8000-000000000001", title: "登录页崩溃", status: "doing", workType: "bug" };
    const newer: BoardItem = { ...task, id: "00000000-0000-4000-8000-000000000009", title: "同一 Space 的另一条任务", status: "todo", workType: "chore" };
    const latestNote: ChatNote = { projectId: "prj_x", itemId: newer.id, title: newer.title, status: "todo", workType: "chore" };
    const { tree, client } = mount({ workspaceId: "wks_shared", itemId: own.id, items: [own, newer], note: latestNote });
    await act(async () => { await Promise.resolve(); });
    expect(client.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.workspace-note" }), expect.anything());
    expect(client.rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.dashboard" }), {});
    const shown = text(tree);
    expect(shown).toContain("登录页崩溃");
    expect(shown).not.toContain("同一 Space 的另一条任务");
    await press(tree, "打开任务：登录页崩溃");
    await act(async () => { await vi.waitFor(() => expect(text(tree)).toContain("任务详情")); });
    expect(text(tree)).toContain("登录页崩溃");
    expect(text(tree)).not.toContain("同一 Space 的另一条任务");
  });

  it("falls back to the Space binding when the agent's old task was deleted", async () => {
    const deleted: BoardItem = { ...task, id: "00000000-0000-4000-8000-000000000003", title: "已删除的旧任务", deletedAt: "2026-12-13T00:00:00.000Z" };
    const rebound: ChatNote = { projectId: "prj_x", itemId: "00000000-0000-4000-8000-000000000009", title: "重绑后的任务", status: "todo", workType: "chore" };
    const { tree, client } = mount({ workspaceId: "wks_1", itemId: deleted.id, items: [deleted], note: rebound });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(client.rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.dashboard" }), {});
    expect(client.rpc).toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.workspace-note" }), { workspaceId: "wks_1" });
    const shown = text(tree);
    expect(shown).toContain("重绑后的任务");
    expect(shown).toContain("待办");
    expect(shown).not.toContain("已删除的旧任务");
  });

  it("renders nothing for an agent whose workspace is unknown", async () => {
    const { tree, client } = mount({ workspaceId: null });
    await act(async () => { await Promise.resolve(); });
    expect(client.rpc).not.toHaveBeenCalled();
    expect(tree.toJSON()).toBeNull();
  });

  it("refreshes the design pill when the agent finishes a turn", async () => {
    const control = controllableDirectory("wks_1", null, "running");
    let ready = false;
    const { tree, rpc } = mount({
      directory: control.directory,
      designStatus: () => ready ? { branch: "main", commit: "0123456789abcdef", updatedAt: null, lifecycleState: "in_review", workingVersion: "v1.0", openDecisions: 1 } : null,
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(text(tree)).not.toContain("设计 · 待确认");
    const before = rpc.mock.calls.filter(([contract]) => contract.name === "project-notes.design-status").length;
    ready = true;
    await act(async () => { control.setStatus("idle"); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    const after = rpc.mock.calls.filter(([contract]) => contract.name === "project-notes.design-status").length;
    expect(after).toBeGreaterThan(before);
    expect(text(tree)).toContain("设计 · 待确认");
  });

  it("refreshes the design pill on workspace state push events and foreground resume with zero timer polling", async () => {
    vi.useFakeTimers();
    try {
      let stage: "review" | "approved" | "delivered" = "review";
      const { tree, rpc, emitWorkspaceState } = mount({
        designStatus: () => stage === "delivered"
          ? { branch: "main", commit: "0123456789abcdef", updatedAt: null, lifecycleState: "delivered", activeBaseline: "v1.1", workingVersion: "v1.1" }
          : stage === "approved"
            ? { branch: "main", commit: "0123456789abcdef", updatedAt: null, lifecycleState: "approved", activeBaseline: "v1.0", workingVersion: "v1.0" }
            : { branch: "main", commit: "0123456789abcdef", updatedAt: null, lifecycleState: "in_review", workingVersion: "v1.0", openDecisions: 1 },
      });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(text(tree)).toContain("设计 · 待确认");
      const initialCalls = rpc.mock.calls.filter(([contract]) => contract.name === "project-notes.design-status").length;

      // Zero background timer polling: advancing timers alone fires no redundant RPCs.
      stage = "approved";
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(rpc.mock.calls.filter(([contract]) => contract.name === "project-notes.design-status").length).toBe(initialCalls);

      // Push event via watchWorkspaceStateSub refreshes immediately.
      await act(async () => { emitWorkspaceState(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      const afterPush = rpc.mock.calls.filter(([contract]) => contract.name === "project-notes.design-status").length;
      expect(afterPush).toBeGreaterThan(initialCalls);
      expect(text(tree)).toContain("设计 · v1.0");

      // Returning from background to foreground via AppState triggers a fresh read; legacy delivered converges to 3-state approved version label.
      stage = "delivered";
      await act(async () => { appState.emit("background"); });
      await act(async () => { appState.emit("active"); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      const afterForeground = rpc.mock.calls.filter(([contract]) => contract.name === "project-notes.design-status").length;
      expect(afterForeground).toBeGreaterThan(afterPush);
      expect(text(tree)).toContain("设计 · v1.1");
      expect(text(tree)).not.toContain("设计 · 已落地");
      await act(async () => tree.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes the design pill when the design dialog closes", async () => {
    const { tree, rpc } = mount({
      designStatus: { branch: "main", commit: "0123456789abcdef", updatedAt: null, lifecycleState: "in_review", workingVersion: "v1.0", openDecisions: 1 },
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(text(tree)).toContain("设计 · 待确认");
    await press(tree, "设计 · 待确认");
    await act(async () => { await vi.waitFor(() => expect(text(tree)).toContain("这个任务还没有设计")); });
    const before = rpc.mock.calls.filter(([contract]) => contract.name === "project-notes.design-status").length;
    await press(tree, "关闭");
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    const after = rpc.mock.calls.filter(([contract]) => contract.name === "project-notes.design-status").length;
    expect(after).toBeGreaterThan(before);
  });

  it("shows the task's real design state on the design pill and hides it without a design", async () => {
    const { tree } = mount({ designStatus: { branch: "main", commit: "0123456789abcdef", updatedAt: null, lifecycleState: "in_review", workingVersion: "v1.0", openDecisions: 1 } });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(text(tree)).toContain("设计 · 待确认");
    await act(async () => tree.unmount());

    const plain = mount({ designStatus: null });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(text(plain.tree)).not.toContain("设计 · ");
    expect(plain.tree.root.findAll(node => node.props.accessibilityLabel === "设计")).toHaveLength(0);
    await act(async () => plain.tree.unmount());
  });

  it("refreshes the footer status pill immediately when TaskDialog updates the task status", async () => {
    const rpc = vi.fn(async (contract: { name: string }, input?: unknown) => {
      if (contract.name === "project-notes.workspace-note") return { note };
      if (contract.name === "project-notes.design-status") return { [task.id]: null };
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: [task] }] };
      if (contract.name === "project-notes.write") {
        const fields = (input as { operation: { fields: Partial<BoardItem> } }).operation.fields;
        const updated = { ...task, ...fields, revision: 4 };
        return { board: { projectId: "prj_x", revision: 2, items: [updated] }, itemId: task.id, replayed: false };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-1", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
      client: { rpc }, directory: directoryFor("wks_1"),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); });
      expect(text(tree)).toContain("进行中");
      await press(tree, "打开任务：登录页崩溃");
      await act(async () => { await vi.waitFor(() => expect(tree.root.findAll(node => node.props.testID === "detail-status-trigger").length).toBeGreaterThan(0)); });
      await act(async () => { tree.root.findByProps({ testID: "detail-status-trigger" }).props.onPress(); });
      await act(async () => { tree.root.findByProps({ testID: "detail-status-option-todo" }).props.onPress(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      await press(tree, "关闭");
      expect(text(tree)).toContain("待办");
    } finally {
      await act(async () => tree.unmount());
    }
  });

  it("supports in-place Edit mode and WorkType/pool metadata in TaskDialog from ChatNoteFooter", async () => {
    const taskWithPool: BoardItem = { ...task, poolId: "pool-web", body: "" };
    const rpc = vi.fn(async (contract: { name: string }, input?: unknown) => {
      if (contract.name === "project-notes.workspace-note") return { note };
      if (contract.name === "project-notes.design-status") return { [task.id]: null };
      if (contract.name === "project-notes.taxonomy.read") {
        return { revision: 1, filters: [], pools: [{ id: "pool-web", name: "Web 应用", color: "blue", repoIds: [], createdAt: "2026-01-01T00:00:00.000Z" }] };
      }
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: [taskWithPool] }] };
      if (contract.name === "project-notes.write") {
        const fields = (input as { operation: { fields: Partial<BoardItem> } }).operation.fields;
        const updated = { ...taskWithPool, ...fields, revision: 4 };
        return { board: { projectId: "prj_x", revision: 2, items: [updated] }, item: updated, itemId: task.id, replayed: false };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-1", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
      client: { rpc }, directory: directoryFor("wks_1"),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); });
      await press(tree, "打开任务：登录页崩溃");
      await act(async () => { await vi.waitFor(() => expect(text(tree)).toContain("Web 应用")); });
      const meta = tree.root.findByProps({ testID: "task-dialog-meta" });
      const metaText = meta.findAllByType("Text" as never).map(n => n.props.children).join("|");
      expect(metaText).toContain("缺陷");
      expect(metaText).toContain("Web 应用");

      // Enter in-place edit mode, update title, save -> footer reflects updated title immediately.
      const editBtn = tree.root.findByProps({ testID: "task-dialog-edit" });
      await act(async () => { editBtn.props.onPress(); });
      await act(async () => { await Promise.resolve(); });
      const titleInput = tree.root.findAllByType("TextInput" as never)[0]!;
      await act(async () => { titleInput.props.onChangeText("登录页已定位根因"); });
      const saveBtn = tree.root.findByProps({ testID: "task-dialog-edit-save" });
      await act(async () => { saveBtn.props.onPress(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      expect(rpc).toHaveBeenCalledWith(
        expect.objectContaining({ name: "project-notes.write" }),
        expect.objectContaining({
          operation: expect.objectContaining({
            type: "update",
            id: task.id,
            fields: expect.objectContaining({ title: "登录页已定位根因" }),
          }),
        }),
      );
      expect(text(tree)).toContain("登录页已定位根因");
    } finally {
      await act(async () => tree.unmount());
    }
  });

  it("mounts only one Space-level DesignDialog when multiple ChatNoteFooter tabs share the same workspace", async () => {
    const rpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.workspace-note") return { note: null };
      if (contract.name === "project-notes.design-library.list") return { designs: [] };
      return {};
    });
    const client = { rpc };
    const treeA = create(createElement(ChatNoteFooter, {
      agentId: "agent-a", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
      client, directory: directoryFor("wks_multi"),
    } as never));
    const treeB = create(createElement(ChatNoteFooter, {
      agentId: "agent-b", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
      client, directory: directoryFor("wks_multi"),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); });
      await act(async () => { openLatestDesignDialog("wks_multi"); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const dialogsA = treeA.root.findAll(node => node.props.role === "dialog").length;
      const dialogsB = treeB.root.findAll(node => node.props.role === "dialog").length;
      expect(dialogsA + dialogsB).toBe(1);
    } finally {
      await act(async () => { treeA.unmount(); treeB.unmount(); });
    }
  });

  it("resets BindPicker state when a task binds externally so it never spontaneously reopens if unbound later", async () => {
    let currentNote: ChatNote | null = null;
    let pushWorkspaceState: (() => void) | null = null;
    const rpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.workspace-note") return { note: currentNote };
      if (contract.name === "project-notes.design-status") return { [task.id]: null };
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: [] };
      if (contract.name === "project-notes.space-draft") return { title: "草稿", body: "", workType: "requirement" };
      return {};
    });
    const subscribe = vi.fn((contract: { name: string }, _input: unknown, onEvent: () => void) => {
      if (contract.name === watchWorkspaceStateSub.name) pushWorkspaceState = onEvent;
      return () => { pushWorkspaceState = null; };
    });
    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-1", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
      client: { rpc, subscribe }, directory: directoryFor("wks_1"),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      // Open BindPicker while unbound.
      await press(tree, "绑定任务");
      await act(async () => { await Promise.resolve(); });
      expect(tree.root.findAllByType("Modal" as never)).toHaveLength(1);

      // External push binds a task -> BindPicker closes and resets internal picker flag.
      currentNote = note;
      await act(async () => { pushWorkspaceState?.(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(tree.root.findAllByType("Modal" as never)).toHaveLength(0);

      // Later unbinding via push must NOT spontaneously reopen BindPicker.
      currentNote = null;
      await act(async () => { pushWorkspaceState?.(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(tree.root.findAllByType("Modal" as never)).toHaveLength(0);
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("scopes agentId-less openTaskDialog requests by workspaceId so unrelated Spaces never open it", async () => {
    const rpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.workspace-note") return { note };
      if (contract.name === "project-notes.design-status") return { [task.id]: null };
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "prj_x", revision: 1, items: [task] }] };
      return {};
    });
    const client = { rpc };
    const treeTarget = create(createElement(ChatNoteFooter, {
      agentId: "agent-target", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
      client, directory: directoryFor("wks_target"),
    } as never));
    const treeOther = create(createElement(ChatNoteFooter, {
      agentId: "agent-other", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
      client, directory: directoryFor("wks_other"),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); });
      await act(async () => { openTaskDialog(task.id, undefined, "wks_target"); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(treeTarget.root.findAll(node => node.props.role === "dialog")).toHaveLength(1);
      expect(treeOther.root.findAll(node => node.props.role === "dialog")).toHaveLength(0);
    } finally {
      await act(async () => { treeTarget.unmount(); treeOther.unmount(); });
    }
  });

  it("maintains stable hook order when directory.ready() transitions false -> true -> false (workspaceId null <-> string)", async () => {
    let isReady = false;
    let currentWs: string | null = null;
    let version = 0;
    const listeners = new Set<(changed: ReadonlySet<string> | null) => void>();
    const directory: AgentDirectory = {
      ready: () => isReady,
      get: () => (isReady && currentWs ? { id: "agent-1", workspaceId: currentWs, itemId: null, status: "idle" } as never : undefined),
      list: () => [],
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      version: () => version,
      dispose: () => undefined,
    };
    const emitDir = () => {
      version += 1;
      for (const listener of [...listeners]) listener(null);
    };

    const { tree } = mount({ directory, note });
    try {
      // Cold start: directory not ready yet -> workspaceId is null -> renders null cleanly.
      expect(tree.toJSON()).toBeNull();

      // Directory becomes ready -> workspaceId becomes "wks_1" -> must NOT throw Rules-of-Hooks error.
      isReady = true;
      currentWs = "wks_1";
      await act(async () => { emitDir(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      expect(text(tree)).toContain("登录页崩溃");

      // Agent archived / removed -> workspaceId returns to null -> must NOT throw Rules-of-Hooks error.
      currentWs = null;
      await act(async () => { emitDir(); });
      expect(tree.toJSON()).toBeNull();
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("never renders the internal auto-badge pill even when the bound task originated from the reconciler", async () => {
    const autoNote: ChatNote & { lastActor?: "reconciler" } = {
      ...note,
      origin: "auto",
      lastActor: "reconciler",
    };
    const { tree } = mount({ note: autoNote });
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(tree.root.findAll(node => node.props.testID === "chat-footer-auto-badge")).toHaveLength(0);
      expect(text(tree)).not.toContain("自动");
      expect(text(tree)).toContain("登录页崩溃");
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("creates consecutive sibling subtasks under the same parent without nesting, defaults status to todo, shows parent hint, and retains both in +N switcher (AC-T2)", async () => {
    const child1Id = "00000000-0000-4000-8000-000000000088";
    const child2Id = "00000000-0000-4000-8000-000000000091";
    const createdIds = [child1Id, child2Id];
    let createIdx = 0;
    const writeFieldsList: Array<Partial<BoardItem>> = [];
    const rpc = vi.fn(async (contract: { name: string }, input?: unknown) => {
      if (contract.name === "project-notes.workspace-note") return { note, notes: [note] };
      if (contract.name === "project-notes.design-status") return { [note.itemId]: null, [child1Id]: null, [child2Id]: null };
      if (contract.name === "project-notes.write") {
        const fields = (input as { operation: { fields: Partial<BoardItem> } }).operation.fields;
        writeFieldsList.push(fields);
        const nextId = createdIds[createIdx++] ?? child2Id;
        const createdItem: BoardItem = {
          ...task,
          id: nextId,
          title: fields.title ?? "子任务",
          status: fields.status ?? "todo",
          workType: fields.workType ?? "requirement",
          parentId: fields.parentId ?? null,
          poolId: fields.poolId ?? null,
          revision: 1,
        };
        return { compact: true, board: { projectId: "prj_x", revision: 2 + createIdx, items: [createdItem] }, item: createdItem, itemId: nextId, replayed: false };
      }
      if (contract.name === "project-notes.bind-workspace") {
        const req = input as { itemId: string };
        return { launchId: `bind-sub-${req.itemId}`, stage: "started", workspaceId: "wks_1", agentId: "agent-1", itemId: req.itemId, error: null, replayed: false, at: "2026-12-31T00:00:00.000Z" };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-1", openScreen: vi.fn(), theme, host: { id: "host", label: "Paseo" }, layout: { compact: false, platform: "web" },
      client: { rpc }, directory: directoryFor("wks_1"),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const addBtn = tree.root.findByProps({ testID: "chat-footer-add-subtask" });
      await act(async () => { addBtn.props.onPress(); });
      const input = tree.root.findByProps({ testID: "chat-footer-subtask-input" });
      expect(input.props.style.fontSize).toBe(16);
      const parentHint = tree.root.findByProps({ testID: "chat-footer-subtask-parent-hint" });
      expect(parentHint.props.children).toBe(t("boot.subtaskParentHint", { title: note.title }));

      // Escape collapses the inline subtask input cleanly without issuing writes.
      await act(async () => { input.props.onKeyPress({ nativeEvent: { key: "Escape" } }); });
      expect(tree.root.findAll(node => node.props.testID === "chat-footer-subtask-input")).toHaveLength(0);
      expect(rpc).not.toHaveBeenCalledWith(expect.objectContaining({ name: "project-notes.write" }), expect.anything());

      // Reopen and create 2 consecutive sibling subtasks -> both attach to the original parent (no nesting) with status="todo".
      await act(async () => { tree.root.findByProps({ testID: "chat-footer-add-subtask" }).props.onPress(); });
      await act(async () => { tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onChangeText("补齐回归单测"); });
      await act(async () => { await tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onSubmitEditing(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      // Input clears and stays open for consecutive splitting while active focus stays on the parent task.
      expect(tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.value).toBe("");
      expect(tree.root.findByProps({ testID: "chat-footer-subtask-parent-hint" }).props.children).toBe(t("boot.subtaskParentHint", { title: note.title }));
      expect(text(tree)).toContain("登录页崩溃");

      await act(async () => { tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onChangeText("验证边界场景"); });
      await act(async () => { await tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onSubmitEditing(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      expect(writeFieldsList).toHaveLength(2);
      expect(writeFieldsList[0]).toMatchObject({
        kind: "task",
        title: "补齐回归单测",
        status: "todo",
        workType: "requirement",
        parentId: note.itemId,
        poolId: "prj_x",
      });
      expect(writeFieldsList[1]).toMatchObject({
        kind: "task",
        title: "验证边界场景",
        status: "todo",
        workType: "requirement",
        parentId: note.itemId,
        poolId: "prj_x",
      });
      expect(rpc).toHaveBeenCalledWith(
        expect.objectContaining({ name: "project-notes.bind-workspace" }),
        expect.objectContaining({ itemId: child1Id, sourceProjectId: "prj_x", workspaceId: "wks_1", agentId: "agent-1" }),
      );
      expect(rpc).toHaveBeenCalledWith(
        expect.objectContaining({ name: "project-notes.bind-workspace" }),
        expect.objectContaining({ itemId: child2Id, sourceProjectId: "prj_x", workspaceId: "wks_1", agentId: "agent-1" }),
      );

      // Opening +N switcher panel lists parent + both siblings with 1/3 position indicator and switches focus on tap.
      await act(async () => { tree.root.findByProps({ testID: "chat-footer-task-switcher" }).props.onPress(); });
      expect(tree.root.findAll(node => node.props.testID === "chat-footer-task-switcher-panel")).toHaveLength(1);
      expect(tree.root.findByProps({ testID: "chat-footer-task-switcher-counter" }).props.children).toBe("1/3");
      expect(tree.root.findAll(node => node.props.testID === `chat-footer-task-option-${note.itemId}`)).toHaveLength(1);
      expect(tree.root.findAll(node => node.props.testID === `chat-footer-task-option-${child1Id}`)).toHaveLength(1);
      expect(tree.root.findAll(node => node.props.testID === `chat-footer-task-option-${child2Id}`)).toHaveLength(1);

      await act(async () => { tree.root.findByProps({ testID: `chat-footer-task-option-${child2Id}` }).props.onPress(); });
      expect(tree.root.findAll(node => node.props.testID === "chat-footer-task-switcher-panel")).toHaveLength(0);
      expect(text(tree)).toContain("验证边界场景");
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("ignores irrelevant watchWorkspaceStateSub push reasons (prompt, design:comment, design:tweak, attention) without redundant refetches", async () => {
    const { tree, rpc, emitWorkspaceState } = mount({
      designStatus: { branch: "main", commit: "0123456789abcdef", updatedAt: null, lifecycleState: "in_review", workingVersion: "v1.0", openDecisions: 1 },
    });
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      const countReads = () => rpc.mock.calls.filter(([contract]) =>
        contract.name === "project-notes.workspace-note" || contract.name === "project-notes.design-status",
      ).length;
      const baseline = countReads();

      for (const reason of ["prompt", "design:comment", "design:tweak", "attention"]) {
        await act(async () => {
          emitWorkspaceState({ version: 2, workspaceId: "wks_1", reason, at: "2026-12-31T00:00:00.000Z" });
        });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      }
      expect(countReads()).toBe(baseline);

      // Relevant reason ("board") still triggers a refresh as expected.
      await act(async () => {
        emitWorkspaceState({ version: 3, workspaceId: "wks_1", reason: "board", at: "2026-12-31T00:00:01.000Z" });
      });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(countReads()).toBeGreaterThan(baseline);
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("merges wsResult.notes in task-launched Spaces (itemId set), preserves both consecutive subtasks across 250ms refreshes, and supports switcher selection", async () => {
    const child1Id = "00000000-0000-4000-8000-000000000089";
    const child2Id = "00000000-0000-4000-8000-000000000092";
    const child1Note: ChatNote = {
      projectId: "prj_x",
      itemId: child1Id,
      title: "任务启动态子任务一",
      status: "todo",
      workType: "requirement",
    };
    const child2Note: ChatNote = {
      projectId: "prj_x",
      itemId: child2Id,
      title: "任务启动态子任务二",
      status: "todo",
      workType: "requirement",
    };

    // Pure merge helper deduplicates primary while retaining additional Space-linked notes.
    expect(mergePrimaryAndWorkspaceNotes(note, [child1Note, note], child1Note)).toEqual([note, child1Note]);
    expect(mergePrimaryAndWorkspaceNotes(note, undefined, child1Note)).toEqual([note, child1Note]);
    expect(mergePrimaryAndWorkspaceNotes(note, [], null)).toEqual([note]);

    vi.useFakeTimers();
    try {
      let workspaceNotes: ChatNote[] = [note];
      let createCount = 0;
      const rpc = vi.fn(async (contract: { name: string }, input?: unknown) => {
        if (contract.name === "project-notes.task-context") {
          return { task, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [], summaries: [] };
        }
        if (contract.name === "project-notes.workspace-note") {
          return { note: workspaceNotes[0] ?? null, notes: [...workspaceNotes], spaceDesign: null, spaceDesignCount: 0 };
        }
        if (contract.name === "project-notes.design-status") {
          return { [note.itemId]: null, [child1Id]: null, [child2Id]: null };
        }
        if (contract.name === "project-notes.write") {
          const fields = (input as { operation: { fields: Partial<BoardItem> } }).operation.fields;
          const next = createCount++ === 0 ? child1Note : child2Note;
          const createdItem: BoardItem = {
            ...task,
            id: next.itemId,
            title: fields.title ?? next.title,
            status: fields.status ?? "todo",
            workType: fields.workType ?? "requirement",
            parentId: fields.parentId ?? null,
            poolId: fields.poolId ?? null,
            revision: 1,
          };
          return { compact: true, board: { projectId: "prj_x", revision: 2 + createCount, items: [createdItem] }, item: createdItem, itemId: next.itemId, replayed: false };
        }
        if (contract.name === "project-notes.bind-workspace") {
          const req = input as { itemId: string };
          const bound = req.itemId === child1Id ? child1Note : child2Note;
          workspaceNotes = [bound, ...workspaceNotes.filter(n => n.itemId !== bound.itemId)];
          return { launchId: `bind-sub-${req.itemId}`, stage: "started", workspaceId: "wks_1", agentId: "agent-1", itemId: req.itemId, error: null, replayed: false, at: "2026-12-31T00:00:00.000Z" };
        }
        throw new Error(`unexpected ${contract.name}`);
      });
      let pushWorkspaceState: ((ev?: Record<string, unknown>) => void) | null = null;
      const subscribe = vi.fn((contract: { name: string }, _input: unknown, onEvent: (ev?: Record<string, unknown>) => void) => {
        if (contract.name === watchWorkspaceStateSub.name) pushWorkspaceState = onEvent;
        return () => { pushWorkspaceState = null; };
      });
      const tree = create(createElement(ChatNoteFooter, {
        agentId: "agent-1",
        openScreen: vi.fn(),
        theme,
        host: { id: "host", label: "Paseo" },
        layout: { compact: false, platform: "web" },
        client: { rpc, subscribe },
        directory: directoryFor("wks_1", note.itemId),
      } as never));
      try {
        await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
        expect(text(tree)).toContain("登录页崩溃");

        // Split 2 sibling subtasks consecutively without losing parent focus.
        await act(async () => { tree.root.findByProps({ testID: "chat-footer-add-subtask" }).props.onPress(); });
        await act(async () => { tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onChangeText("任务启动态子任务一"); });
        await act(async () => { await tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onSubmitEditing(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

        await act(async () => { tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onChangeText("任务启动态子任务二"); });
        await act(async () => { await tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onSubmitEditing(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

        expect(text(tree)).toContain("登录页崩溃");
        expect(tree.root.findAll(node => node.props.testID === "chat-footer-task-switcher")).toHaveLength(1);

        const wsReadsBeforePush = rpc.mock.calls.filter(([c]) => c.name === "project-notes.workspace-note").length;
        // Trigger leading + trailing (250ms coalesced) stateBus refresh after subtask binds.
        await act(async () => {
          pushWorkspaceState?.({ version: 2, workspaceId: "wks_1", reason: "board", at: "2026-12-31T00:00:00.000Z" });
          pushWorkspaceState?.({ version: 3, workspaceId: "wks_1", reason: "board", at: "2026-12-31T00:00:00.100Z" });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(300);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });

        const wsReadsAfterPush = rpc.mock.calls.filter(([c]) => c.name === "project-notes.workspace-note").length;
        expect(wsReadsAfterPush).toBeGreaterThan(wsReadsBeforePush);
        // Active focus stays on parent, and both subtasks survive in the +N switcher panel after refresh.
        expect(text(tree)).toContain("登录页崩溃");
        await act(async () => { tree.root.findByProps({ testID: "chat-footer-task-switcher" }).props.onPress(); });
        expect(tree.root.findByProps({ testID: "chat-footer-task-switcher-counter" }).props.children).toBe("1/3");
        expect(tree.root.findAll(node => node.props.testID === `chat-footer-task-option-${child1Id}`)).toHaveLength(1);
        expect(tree.root.findAll(node => node.props.testID === `chat-footer-task-option-${child2Id}`)).toHaveLength(1);

        // Selecting a subtask from the switcher focuses it cleanly and persists across switching back.
        await act(async () => { tree.root.findByProps({ testID: `chat-footer-task-option-${child1Id}` }).props.onPress(); });
        expect(text(tree)).toContain("任务启动态子任务一");
        await act(async () => { tree.root.findByProps({ testID: "chat-footer-task-switcher" }).props.onPress(); });
        await act(async () => { tree.root.findByProps({ testID: `chat-footer-task-option-${note.itemId}` }).props.onPress(); });
        expect(text(tree)).toContain("登录页崩溃");
      } finally {
        await act(async () => { tree.unmount(); });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("guards inline + 拆子任务 submission with synchronous submittingRef against rapid double-click / double-Enter", async () => {
    const childId = "00000000-0000-4000-8000-000000000090";
    let releaseWrite!: () => void;
    let failNext = true;
    let writeCalls = 0;

    const rpc = vi.fn(async (contract: { name: string }, input?: unknown) => {
      if (contract.name === "project-notes.workspace-note") return { note, notes: [note] };
      if (contract.name === "project-notes.design-status") return { [note.itemId]: null, [childId]: null };
      if (contract.name === "project-notes.write") {
        writeCalls += 1;
        const fields = (input as { operation: { fields: Partial<BoardItem> } }).operation.fields;
        const createdItem: BoardItem = {
          ...task,
          id: childId,
          title: fields.title ?? "防双击子任务",
          status: "todo",
          workType: "requirement",
          parentId: fields.parentId ?? null,
          poolId: fields.poolId ?? null,
          revision: 1,
        };
        return new Promise((resolve, reject) => {
          releaseWrite = () => {
            if (failNext) reject(new Error("网络超时"));
            else resolve({ compact: true, board: { projectId: "prj_x", revision: 2, items: [createdItem] }, item: createdItem, itemId: childId, replayed: false });
          };
        });
      }
      if (contract.name === "project-notes.bind-workspace") {
        return { launchId: "bind-sub-3", stage: "started", workspaceId: "wks_1", agentId: "agent-1", itemId: childId, error: null, replayed: false, at: "2026-12-31T00:00:00.000Z" };
      }
      throw new Error(`unexpected ${contract.name}`);
    });

    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-1",
      openScreen: vi.fn(),
      theme,
      host: { id: "host", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      client: { rpc },
      directory: directoryFor("wks_1"),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { tree.root.findByProps({ testID: "chat-footer-add-subtask" }).props.onPress(); });
      await act(async () => { tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.onChangeText("防双击子任务"); });

      // Fire Enter + Submit press synchronously in the same tick before React flushes `subtaskBusy`.
      const input = tree.root.findByProps({ testID: "chat-footer-subtask-input" });
      const submitBtn = tree.root.findByProps({ testID: "chat-footer-subtask-submit" });
      await act(async () => {
        input.props.onSubmitEditing();
        submitBtn.props.onPress();
        await Promise.resolve();
      });
      expect(writeCalls).toBe(1);

      // Failure surfaces error and releases submittingRef so the user can retry cleanly.
      await act(async () => {
        releaseWrite();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(text(tree)).toContain("网络超时");
      expect(tree.root.findAll(node => node.props.testID === "chat-footer-subtask-input")).toHaveLength(1);

      failNext = false;
      await act(async () => {
        tree.root.findByProps({ testID: "chat-footer-subtask-submit" }).props.onPress();
        await Promise.resolve();
      });
      expect(writeCalls).toBe(2);
      await act(async () => {
        releaseWrite();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(tree.root.findByProps({ testID: "chat-footer-subtask-input" }).props.value).toBe("");
      await act(async () => { tree.root.findByProps({ testID: "chat-footer-task-switcher" }).props.onPress(); });
      expect(text(tree)).toContain("防双击子任务");
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("renders a neutral loading skeleton instead of flashing UnboundFooterBar while footerQuery is pending", async () => {
    let resolveWorkspaceNote!: (value: { note: ChatNote | null }) => void;
    const rpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.workspace-note") {
        return new Promise(resolve => { resolveWorkspaceNote = resolve as typeof resolveWorkspaceNote; });
      }
      return {};
    });

    let tree!: ReturnType<typeof create>;
    await act(async () => {
      tree = create(createElement(ChatNoteFooter, {
        agentId: "agent-loading-1",
        openScreen: vi.fn(),
        theme,
        host: { id: "host", label: "Paseo" },
        layout: { compact: false, platform: "web" },
        client: { rpc },
        directory: directoryFor("wks_loading"),
      } as never));
    });
    try {
      expect(tree.root.findAll(node => node.props.testID === "chat-footer-loading")).toHaveLength(1);
      expect(text(tree)).not.toContain("绑定任务");

      await act(async () => {
        resolveWorkspaceNote({ note: null });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(tree.root.findAll(node => node.props.testID === "chat-footer-loading")).toHaveLength(0);
      expect(text(tree)).toContain("绑定任务");
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("prevents cross-task DesignPill misattribution while switching tasks and enforces non-overlapping compact hitSlop and maxWidth", async () => {
    const secondNote: ChatNote = {
      projectId: "prj_x",
      itemId: "00000000-0000-4000-8000-000000000095",
      title: "第二条关联任务",
      status: "todo",
      workType: "requirement",
    };
    let resolveSecondDesign!: (value: Record<string, unknown>) => void;
    const rpc = vi.fn(async (contract: { name: string }, input?: unknown) => {
      if (contract.name === "project-notes.workspace-note") {
        return { note, notes: [note, secondNote] };
      }
      if (contract.name === "project-notes.design-status") {
        const ids = (input as { itemIds?: string[] })?.itemIds ?? [];
        if (ids.includes(secondNote.itemId)) {
          return new Promise(resolve => { resolveSecondDesign = resolve; });
        }
        return {
          [note.itemId]: { branch: "main", commit: "abcdef12", updatedAt: null, lifecycleState: "in_review", workingVersion: "v1.0", openDecisions: 1 },
        };
      }
      return {};
    });

    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-compact-1",
      openScreen: vi.fn(),
      theme,
      host: { id: "host", label: "Paseo" },
      layout: { compact: true, platform: "web" },
      client: { rpc },
      directory: directoryFor("wks_compact"),
    } as never));
    try {
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

      // Compact DesignPill clamps maxWidth to 104 and uses horizontal hitSlop <= 2 to avoid overlapping adjacent controls across gap=6.
      const designBtn = tree.root.findAll(node => node.props.accessibilityLabel === "设计 · 待确认").at(-1)!;
      const designStyle = typeof designBtn.props.style === "function" ? designBtn.props.style({ pressed: false }) : designBtn.props.style;
      expect(designStyle.maxWidth).toBe(104);
      expect(designBtn.props.hitSlop).toMatchObject({ left: 2, right: 2 });

      const switcherBtn = tree.root.findByProps({ testID: "chat-footer-task-switcher" });
      const addSubtaskBtn = tree.root.findByProps({ testID: "chat-footer-add-subtask" });
      expect(switcherBtn.props.hitSlop).toMatchObject({ left: 2, right: 2 });
      expect(addSubtaskBtn.props.hitSlop).toMatchObject({ left: 2, right: 2 });

      // Switch to secondNote (no design) via +1 panel: while secondNote's designStatus query is pending, Task A's DesignPill MUST NOT render for Task B.
      await act(async () => { switcherBtn.props.onPress(); });
      expect(tree.root.findByProps({ testID: "chat-footer-task-switcher-counter" }).props.children).toBe("1/2");
      await act(async () => { tree.root.findByProps({ testID: `chat-footer-task-option-${secondNote.itemId}` }).props.onPress(); });
      expect(text(tree)).toContain("第二条关联任务");
      expect(text(tree)).not.toContain("设计 · 待确认");

      // Once secondNote's designStatus resolves to null, DesignPill remains absent.
      await act(async () => {
        resolveSecondDesign({ [secondNote.itemId]: null });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(text(tree)).not.toContain("设计 · 待确认");

      // Switching back to Task A restores Task A's own DesignPill cleanly.
      await act(async () => { tree.root.findByProps({ testID: "chat-footer-task-switcher" }).props.onPress(); });
      await act(async () => { tree.root.findByProps({ testID: `chat-footer-task-option-${note.itemId}` }).props.onPress(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(text(tree)).toContain("登录页崩溃");
      expect(text(tree)).toContain("设计 · 待确认");
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });
});
