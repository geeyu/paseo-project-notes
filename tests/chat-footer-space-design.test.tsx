import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { environmentManager, notifyManager } from "@tanstack/react-query";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import type { AgentDirectory } from "../client/agent-directory";
import type { BoardItem } from "../shared/board";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { OS: "web" },
  StyleSheet: { hairlineWidth: 1 },
  ActivityIndicator: "ActivityIndicator",
  AppState: undefined,
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: unknown }) => open ? createElement("Modal", { title }, children as never) : null,
    { Content: ({ children }: { children: unknown }) => children as never });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput" };
});

const { ChatNoteFooter, disposeDialogQueryClient } = await import("../client/chat-footer");

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

const theme = {
  colors: {
    surface0: "#000", surface1: "#111", surface2: "#222", border: "#333",
    foreground: "#fff", foregroundMuted: "#888", accent: "#36f", accentForeground: "#fff",
    statusSuccess: "#2c5", statusWarning: "#fa3", statusDanger: "#f33",
  },
};

const existingTask: BoardItem = {
  id: "00000000-0000-4000-8000-000000000010",
  projectId: "__inbox__",
  kind: "task",
  title: "架构梳理",
  body: "",
  status: "todo",
  priority: "normal",
  pinned: false,
  tags: [],
  due: null,
  source: null,
  parentId: null,
  poolId: "pool-1",
  repoId: null,
  workType: "requirement",
  completedAt: null,
  revision: 1,
  createdAt: "2026-12-23T00:00:00.000Z",
  updatedAt: "2026-12-23T00:00:00.000Z",
  deletedAt: null,
};

function directoryFor(workspaceId: string): AgentDirectory {
  return {
    ready: () => true,
    get: () => ({ workspaceId, itemId: null } as never),
    list: () => [],
    subscribe: () => () => undefined,
    version: () => 1,
    dispose: () => undefined,
  };
}

const texts = (tree: ReturnType<typeof create>) => tree.root.findAllByType("Text" as never).map(n => n.props.children).join("|");
const press = async (tree: ReturnType<typeof create>, label: string) => {
  const target = tree.root.findAll(n => n.props.accessibilityLabel === label).at(-1)!;
  await act(async () => { await target.props.onPress(); });
};

describe("chat footer Space-anchored design UX", () => {
  beforeEach(() => {
    disposeDialogQueryClient();
    bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
  });

  it("shows Space design pill when no task is bound and forwards syncDesigns=true on bind", async () => {
    const bindWorkspace = vi.fn(async (_input: unknown) => ({ launchId: "bind-1", stage: "started", workspaceId: "wks_solo", agentId: "agent-1", error: null, replayed: false }));
    const rpc = vi.fn(async (contract: { name: string }, input: unknown) => {
      if (contract.name === "project-notes.workspace-note") {
        return {
          note: null,
          spaceDesignCount: 2,
          spaceDesign: { key: "dsn-11223344", slug: "arch", title: "架构图", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0", needsDevSync: false },
        };
      }
      if (contract.name === "project-notes.dashboard") return { unchanged: false, projects: [], boards: [{ projectId: "__inbox__", revision: 1, items: [existingTask] }] };
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: [{ id: "pool-1", name: "个人项目", color: "blue", repoIds: [], createdAt: "2026-12-23T00:00:00.000Z" }] };
      if (contract.name === "project-notes.space-draft") return { title: "架构梳理", body: "", workType: "requirement" };
      if (contract.name === "project-notes.bind-workspace") return bindWorkspace(input);
      if (contract.name === "project-notes.design-status") return { [existingTask.id]: null };
      if (contract.name === "project-notes.design-library.list") return { designs: [] };
      throw new Error(`unexpected ${contract.name}`);
    });

    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-1",
      openScreen: vi.fn(),
      theme,
      host: { id: "host", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      client: { rpc },
      directory: directoryFor("wks_solo"),
    } as never));

    await act(async () => { await Promise.resolve(); });
    // Even without a bound task, the Space design pill is immediately visible
    const pill = tree.root.findByProps({ testID: "space-design-pill" });
    expect(pill.props.accessibilityLabel).toContain("待确认");
    expect(pill.props.accessibilityLabel).toContain("2");

    // Open bind picker -> informs user that the 2 Space designs will be linked to the task
    await press(tree, "绑定任务");
    await act(async () => { await Promise.resolve(); });
    expect(texts(tree)).toContain("同时将当前会话的 2 份设计稿关联到该任务");

    // Switch to existing task tab and bind -> syncDesigns: true is passed
    await press(tree, "绑定已有任务");
    await act(async () => { await Promise.resolve(); });
    await press(tree, "绑定：架构梳理");
    expect(bindWorkspace).toHaveBeenCalledWith(expect.objectContaining({ itemId: existingTask.id, workspaceId: "wks_solo", syncDesigns: true }));
  });
});
