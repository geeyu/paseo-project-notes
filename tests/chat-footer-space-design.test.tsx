import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { environmentManager, notifyManager } from "@tanstack/react-query";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import type { AgentDirectory } from "../client/agent-directory";
import type { BoardItem } from "../shared/board";

const hostMocks = vi.hoisted(() => ({
  platform: "web",
  toastShow: vi.fn(),
  toastError: vi.fn(),
  openExternalUrl: vi.fn(async (_url: string) => undefined),
}));

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Modal: ({ visible, children }: { visible: boolean; children: unknown }) => visible ? createElement("RNModal", null, children as never) : null,
  Platform: { get OS() { return hostMocks.platform; } },
  StyleSheet: { hairlineWidth: 1 },
  ActivityIndicator: "ActivityIndicator",
  AppState: undefined,
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: unknown }) => open ? createElement("Modal", { title }, children as never) : null,
    { Content: ({ children }: { children: unknown }) => children as never });
  return {
    Icon: "Icon",
    Modal,
    ScrollView: "ScrollView",
    TextInput: "TextInput",
    useToast: () => ({ show: hostMocks.toastShow, error: hostMocks.toastError }),
  };
});
vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: (url: string) => hostMocks.openExternalUrl(url),
}));

const { ChatNoteFooter, disposeDialogQueryClient } = await import("../client/chat-footer");
const { ChatNoteFooterBase } = await import("../client/chat-footer-base");
const { closeDesignDialog, openLatestDesignDialog } = await import("../client/design-popover-bus");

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
    closeDesignDialog();
    disposeDialogQueryClient();
    hostMocks.platform = "web";
    hostMocks.toastShow.mockReset();
    hostMocks.toastError.mockReset();
    hostMocks.openExternalUrl.mockClear();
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

    // Switch to existing task tab and bind -> syncDesigns: true is passed and success toast fires
    await press(tree, "绑定已有任务");
    await act(async () => { await Promise.resolve(); });
    await press(tree, "绑定：架构梳理");
    expect(bindWorkspace).toHaveBeenCalledWith(expect.objectContaining({ itemId: existingTask.id, workspaceId: "wks_solo", syncDesigns: true }));
    expect(hostMocks.toastShow).toHaveBeenCalledWith("已绑定", { variant: "success" });
  });

  it("hosts embedded modals under a single native Modal on iOS and passes openAgent into DesignDialog", async () => {
    hostMocks.platform = "ios";
    let capturedOpenAgent: ((agentId: string) => void) | undefined;
    const FakeDesignDialog = (props: { openAgent?: (agentId: string) => void }) => {
      capturedOpenAgent = props.openAgent;
      return createElement("View", { testID: "fake-design-dialog" });
    };
    const rpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.workspace-note") {
        return {
          note: null,
          spaceDesignCount: 1,
          spaceDesign: { key: "dsn-11223344", slug: "arch", title: "架构图", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0", needsDevSync: false },
        };
      }
      return {};
    });

    const tree = create(createElement(ChatNoteFooterBase, {
      agentId: "agent-1",
      openScreen: vi.fn(),
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: true, platform: "ios" },
      client: { rpc },
      directory: directoryFor("wks_solo"),
      dialogs: {
        DesignDialog: FakeDesignDialog as never,
        TaskDialog: (() => null) as never,
        BindPicker: (() => null) as never,
      },
    } as never));

    try {
      await act(async () => { await Promise.resolve(); });
      expect(tree.root.findAllByType("RNModal" as never)).toHaveLength(0);

      // Opening Space design mounts exactly ONE native RNModal via EmbeddedNativeModalHost.
      const pill = tree.root.findByProps({ testID: "space-design-pill" });
      await act(async () => { pill.props.onPress(); });
      expect(tree.root.findAllByType("RNModal" as never)).toHaveLength(1);
      expect(typeof capturedOpenAgent).toBe("function");

      // Invoking openAgent navigates directly to the launched agent via Paseo deep link.
      await act(async () => { capturedOpenAgent?.("agent-impl-9"); });
      expect(hostMocks.openExternalUrl).toHaveBeenCalledWith("paseo://h/host-1/agent/agent-impl-9");
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("forwards designKey & slug from latest-design dialog requests and falls back to workspaceLayout when openExternalUrl rejects asynchronously", async () => {
    hostMocks.openExternalUrl.mockRejectedValueOnce(new Error("deep link unavailable"));
    let capturedDesignProps: { designKey?: string; slug?: string; openAgent?: (agentId: string) => void } | undefined;
    const FakeDesignDialog = (props: { designKey?: string; slug?: string; openAgent?: (agentId: string) => void }) => {
      capturedDesignProps = props;
      return createElement("View", { testID: "fake-design-dialog" });
    };
    const wsOpen = vi.fn();
    const workspaceLayout = vi.fn(() => ({
      get: () => ({ tabs: [] }),
      open: wsOpen,
      focus: vi.fn(),
    }));
    const rpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.workspace-note") return { note: null };
      return {};
    });

    const tree = create(createElement(ChatNoteFooterBase, {
      agentId: "agent-1",
      openScreen: vi.fn(),
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: false, platform: "web" },
      client: { rpc, workspaceLayout },
      directory: directoryFor("wks_solo"),
      dialogs: {
        DesignDialog: FakeDesignDialog as never,
        TaskDialog: (() => null) as never,
        BindPicker: (() => null) as never,
      },
    } as never));

    try {
      await act(async () => { await Promise.resolve(); });
      await act(async () => {
        openLatestDesignDialog("wks_solo", "agent-1", undefined, "dsn-dcac466a", "can-word-admin-design");
      });
      expect(capturedDesignProps).toMatchObject({
        designKey: "dsn-dcac466a",
        slug: "can-word-admin-design",
      });

      // Async openExternalUrl rejection falls back to workspaceLayout.open.
      await act(async () => {
        capturedDesignProps?.openAgent?.("agent-fallback-1");
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(workspaceLayout).toHaveBeenCalledWith("wks_solo");
      expect(wsOpen).toHaveBeenCalledWith(
        { panelId: "paseo/agent", params: { agentId: "agent-fallback-1" } },
        { placement: { type: "focused" }, intent: "reveal" },
      );
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });

  it("disables inner KeyboardAvoidingView padding in BindPicker on iOS when already inside AdaptiveModal's native overlay boundary", async () => {
    hostMocks.platform = "ios";
    const rpc = vi.fn(async (contract: { name: string }) => {
      if (contract.name === "project-notes.workspace-note") return { note: null };
      if (contract.name === "project-notes.taxonomy.read") return { revision: 1, filters: [], pools: [] };
      if (contract.name === "project-notes.space-draft") return { title: "草稿", body: "", workType: "requirement" };
      return {};
    });

    const tree = create(createElement(ChatNoteFooter, {
      agentId: "agent-1",
      openScreen: vi.fn(),
      theme,
      host: { id: "host-1", label: "Paseo" },
      layout: { compact: true, platform: "ios" },
      client: { rpc },
      directory: directoryFor("wks_solo"),
    } as never));

    try {
      await act(async () => { await Promise.resolve(); });
      await press(tree, "绑定任务");
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });

      const kavs = tree.root.findAllByType("KeyboardAvoidingView" as never);
      // Outer AdaptiveModal KAV gets behavior="padding"; inner BindPicker KAV gets behavior=undefined (no double keyboard padding).
      expect(kavs.filter(node => node.props.behavior === "padding")).toHaveLength(1);
      expect(kavs.some(node => node.props.behavior === undefined)).toBe(true);
    } finally {
      await act(async () => { tree.unmount(); });
    }
  });
});
