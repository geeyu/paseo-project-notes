import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { LaunchAgent } from "../shared/launch";
import { DEFAULT_WORKFLOW_CONFIG } from "../server/workflows";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  calls: [] as { method: string; input: unknown }[],
  toasts: [] as string[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("../client/motion", () => ({ Ping: () => null, Breathe: ({ children }: { children: unknown }) => children, Flash: () => null, useChangeCount: () => 0 }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    const parsed = await contract.input.parseAsync(input);
    host.calls.push({ method: contract.name, input: parsed });
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed));
  },
}));
vi.mock("@getpaseo/plugin/client/react-native", () => {
  const Modal = Object.assign(({ open, children }: { open: boolean; children: ReactNode }) => open ? createElement("Modal", {}, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => undefined,
    useToast: () => ({ show: (message: string) => { host.toasts.push(message); } }) };
});

const { LaunchHistory } = await import("../client/launch-ui");
const { launchEntries } = await import("../client/launch-status");

const itemId = "00000000-0000-4000-8000-000000000001";
const now = "2026-12-19T00:00:00.000Z";
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#111111"])) } as never;
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const texts = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((child): child is string => typeof child === "string").join("\n");
const buttonLabels = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
const press = async (renderer: ReactTestRenderer, label: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { await target.props.onPress(); });
};
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); for (let i = 0; i < 8; i += 1) await Promise.resolve(); }); };

function directory(agents: Array<Record<string, unknown>> = []) {
  return {
    ready: () => true, get: (id: string) => agents.find(agent => agent.id === id) as never, list: () => agents as never, version: () => 1,
    subscribe: () => () => undefined, dispose: () => undefined,
  };
}

async function mount(options: { agents?: Array<Record<string, unknown>>; records: Array<Record<string, unknown>>; agentsList?: LaunchAgent[] }): Promise<{ renderer: ReactTestRenderer; open: ReturnType<typeof vi.fn>; onNewSession: ReturnType<typeof vi.fn>; onUnbind: ReturnType<typeof vi.fn> }> {
  const open = vi.fn(), onNewSession = vi.fn(), onUnbind = vi.fn();
  const dir = directory(options.agents);
  const links = { directory: dir, records: () => undefined, open };
  host.handlers.set("project-notes.launches", async () => ({ revision: "r-1", records: options.records, agents: options.agentsList ?? [] }));
  host.handlers.set("project-notes.launch-restore", async () => ({ mode: "restored", agentId: "agent-archived", workspaceId: "wks-archived" }));
  host.handlers.set("project-notes.launch-cancel-queued", async () => ({ ok: true }));
  host.handlers.set("project-notes.workflows.read", async () => ({ revision: 1, config: DEFAULT_WORKFLOW_CONFIG, defaults: DEFAULT_WORKFLOW_CONFIG, issues: [] }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(QueryClientProvider, { client },
      createElement(LaunchHistory, { theme, links, itemId, hostId: "host-1", sourceProjectId: "prj_git", repoId: null, onNewSession, onUnbind } as never)));
  });
  await flush();
  return { renderer, open, onNewSession, onUnbind };
}

beforeEach(() => {
  host.handlers.clear(); host.calls.length = 0; host.toasts.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

describe("LaunchHistory session states", () => {
  it("shows ended and archived sessions cleanly with restart, restore, view and unlink actions", async () => {
    const records = [
      { launchId: "launch-archived-1", itemId, stage: "started", workspaceId: "wks-archived", agentId: "agent-archived", error: null, at: now, archivedAt: now },
      { launchId: "launch-ended-1", itemId, stage: "started", workspaceId: "wks-ended", agentId: "agent-ended", error: null, at: "2026-12-18T00:00:00.000Z", archivedAt: null },
    ];
    const { renderer, open, onNewSession, onUnbind } = await mount({ records });
    const body = texts(renderer);
    expect(body).toContain("会话记录 · 2");
    expect(body).toContain("已归档");
    expect(body).toContain("已结束");
    expect(body).not.toContain("Space wks-");
    expect(buttonLabels(renderer)).toEqual(expect.arrayContaining(["重启会话", "查看对话", "恢复归档", "查看", "解除关联"]));
    await press(renderer, "重启会话");
    expect(onNewSession).toHaveBeenCalledTimes(1);
    await press(renderer, "恢复归档");
    await flush();
    expect(host.calls.find(call => call.method === "project-notes.launch-restore")!.input).toMatchObject({
      launchId: "launch-archived-1", agentId: "agent-archived", workspaceId: "wks-archived", sourceProjectId: "prj_git", itemId, projectId: "prj_git",
    });
    expect(host.toasts).toContain("已恢复归档会话");
    expect(open).toHaveBeenCalledWith("agent-archived");
    await press(renderer, "解除关联");
    expect(onUnbind).toHaveBeenCalled();
    await act(async () => renderer.unmount());
  });

  it("reports a restart when the host cannot restore the archived session", async () => {
    const { renderer, open } = await mount({
      records: [{ launchId: "launch-archived-1", itemId, stage: "started", workspaceId: "wks-archived", agentId: "agent-archived", error: null, at: now, archivedAt: now }],
    });
    host.handlers.set("project-notes.launch-restore", async () => ({ mode: "restarted", agentId: "agent-new", workspaceId: "wks-new" }));
    await press(renderer, "恢复归档");
    await flush();
    expect(host.toasts).toContain("原会话无法恢复，已重启新会话继续");
    expect(open).toHaveBeenCalledWith("agent-new");
    await act(async () => renderer.unmount());
  });

  it("opens an active session and labels it running, waiting or idle without engineering jargon", async () => {
    const live = {
      id: "agent-live", workspaceId: "wks-live", provider: "claude", status: "running", pending: [], attention: null, turn: null, title: "排查夜间构建失败",
      createdAt: now, updatedAt: now, lastUserMessageAt: null, attentionAt: null, itemId, launchId: "launch-live-1", parentId: null,
    };
    const { renderer, open } = await mount({
      agents: [live],
      records: [{ launchId: "launch-live-1", itemId, stage: "started", workspaceId: "wks-live", agentId: "agent-live", error: null, at: now, archivedAt: null }],
    });
    const body = texts(renderer);
    expect(body).toContain("排查夜间构建失败");
    expect(body).toContain("运行中");
    expect(body).not.toContain("Space");
    await press(renderer, "打开 Agent（运行中）");
    expect(open).toHaveBeenCalledWith("agent-live");
    await act(async () => renderer.unmount());
  });
});

describe("launchEntries archive marker", () => {
  it("marks an archived agent from the directory as archived", () => {
    const entries = launchEntries(directory() as never, itemId,
      [{ launchId: "launch-archived-1", itemId, stage: "started", workspaceId: "wks-archived", agentId: "agent-archived", error: null, at: now }] as never,
      [{ agentId: "agent-archived", launchId: "launch-archived-1", workspaceId: "wks-archived", title: "弱网重试", provider: "claude", status: "idle", archivedAt: now, createdAt: now, updatedAt: now }]);
    expect(entries[0]).toMatchObject({ phase: "ended", archived: true, title: "弱网重试" });
  });
});
