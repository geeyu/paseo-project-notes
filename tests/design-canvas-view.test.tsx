import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import type { DesignLibraryEntryView } from "../shared/report-schema";

const host = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; input: unknown }>,
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  api: null as null | {
    startImplementation: (input: { slug: string; title: string; prompt: string }) => Promise<"agent" | "chat">;
    startDesign: (brief: string) => Promise<void>;
  },
  openAgent: null as null | ((agentId: string) => void),
  send: null as null | ((text: string) => Promise<void>),
  refIds: [] as string[],
  mobileProps: null as null | {
    workspaceId: string;
    initialSlug: string | null;
    poolName?: string | null;
    taskLabels?: readonly string[];
    hasLinkedTask?: boolean;
    rpc: (contract: PluginRpcContract, input: unknown) => Promise<unknown>;
    onStartImplementation?: (input: { title: string; prompt: string }) => Promise<"agent" | "chat">;
  },
  createAgent: null as null | ((input: unknown) => Promise<{ id: string }>),
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { OS: "web" }, StyleSheet: { hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 1200, height: 800 }),
}));
vi.mock("../client/canvas/canvas", () => ({
  mountCanvas: (options: { api: typeof host.api }) => {
    host.api = options.api;
    return { destroy: () => undefined, setTheme: () => undefined, setAgentStatus: () => undefined };
  },
}));
vi.mock("../client/canvas/files", () => ({ pickZip: async () => null }));
vi.mock("../client/canvas/mobile", () => ({
  MobileCanvasPanel: (props: typeof host.mobileProps) => {
    host.mobileProps = props;
    return null;
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  copyText: async () => undefined,
  useToast: () => ({ show: () => undefined, error: () => undefined }),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: async () => undefined,
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    host.calls.push({ name: contract.name, input });
    const parsed = await contract.input.parseAsync(input);
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed));
  },
  usePaseo: () => ({
    agents: { list: async () => ({ entries: [] }), ref: (agentId: string) => { host.refIds.push(agentId); return { send: (text: string) => host.send?.(text) ?? Promise.resolve() }; } },
    workspaces: { ref: () => ({ agents: { create: (input: unknown) => host.createAgent?.(input) ?? Promise.resolve({ id: "direct-agent" }) } }) },
  }),
  useAgent: () => ({ status: "idle" }),
}));

const { DesignCanvasView, DesignCanvasDesktopView, DesignCanvasMobileView } = await import("../client/design-canvas-view-impl");
const { DesignCanvasView: LazyDesignCanvasView, designChunkVariant, disposeDesignCanvasViewSlots } = await import("../client/design-canvas-view");
const { CANVAS_SHARED_CHUNK } = await import("../shared/generated/canvas-shared-chunk-manifest");
const { DESIGN_DESKTOP_CHUNK } = await import("../shared/generated/design-desktop-chunk-manifest");
const { DESIGN_MOBILE_CHUNK } = await import("../shared/generated/design-mobile-chunk-manifest");
const canvasMock = await import("../client/canvas/canvas");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground"].map(key => [key, "#000000"])) } as never;
const task: BoardItem = {
  id: "00000000-0000-4000-8000-000000000001", projectId: "prj_x", kind: "task", title: "登录页改版", body: "按设计稿实现", status: "doing",
  priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null, repoId: "repo-1", workType: "requirement",
  completedAt: null, revision: 2, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null,
};
const entry: DesignLibraryEntryView = {
  key: `note-${task.id}`, slug: "home", title: "首页", commit: "abc", createdAt: "2026-12-19T00:00:00.000Z", archived: false,
  noteId: task.id, artboards: ["首页"], artboardRefs: [], live: true, agentId: null, workspaceId: "wks_1",
};
const config = {
  version: 1 as const,
  space: { mode: "per-pool" as const, isolation: "local" as const, concurrent: 1, title: "{{pool.name}}" },
  roles: { orchestrator: "implementation", designer: "implementation" },
  skills: { roots: [], default: [] },
  workflows: {
    default: "direct",
    items: {
      direct: { name: "通用直接实现", stages: [{ id: "implement", role: "orchestrator" }] },
      "design-first": { name: "先设计再实现", stages: [{ id: "design", role: "designer" }, { id: "implement", role: "orchestrator", after: "design" }] },
    },
  },
  templates: { task: "{title}", parent: "{title}", syncNote: "", analyze: "{}", designDoc: "" },
};
const workflows = { revision: 1, config, defaults: config, issues: [] };

const trackedRenderers: ReactTestRenderer[] = [];
const trackedQueryClients: QueryClient[] = [];

function createTrackedQueryClient(): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  trackedQueryClients.push(client);
  return client;
}

async function renderTracked(
  element: ReactNode,
  options?: Parameters<typeof create>[1],
): Promise<ReactTestRenderer> {
  const renderer = await act(async () => create(element as never, options));
  trackedRenderers.push(renderer);
  return renderer;
}

beforeEach(() => {
  host.calls.length = 0;
  host.handlers.clear();
  host.api = null;
  host.mobileProps = null;
  host.openAgent = vi.fn();
  host.refIds.length = 0;
  host.send = vi.fn(async () => undefined);
  host.createAgent = vi.fn(async () => ({ id: "direct-agent" }));
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).__paseoCanvasChunkV1 = { mountCanvas: canvasMock.mountCanvas };
});

afterEach(async () => {
  while (trackedRenderers.length > 0) {
    const renderer = trackedRenderers.pop()!;
    await act(async () => { renderer.unmount(); });
  }
  while (trackedQueryClients.length > 0) {
    trackedQueryClients.pop()!.clear();
  }
  disposeDesignCanvasViewSlots();
});

async function activateBoard(renderer: ReactTestRenderer) {
  const boardBtn = renderer.root.findAll(node => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === "白板")[0];
  if (!boardBtn) throw new Error("board button not found");
  await act(async () => { boardBtn.props.onPress(); });
}

async function mount(props: { rpc?: unknown; entry?: DesignLibraryEntryView; onClose?: () => void; currentAgentId?: string | null } = {}) {
  const client = createTrackedQueryClient();
  const element = createElement(QueryClientProvider, { client },
    createElement(DesignCanvasView, { theme, entry: props.entry ?? entry, openAgent: host.openAgent!, ...(props.currentAgentId !== undefined ? { currentAgentId: props.currentAgentId } : {}), ...(props.onClose ? { onClose: props.onClose } : {}), ...(props.rpc ? { rpc: props.rpc } : {}) } as never)) as ReactNode;
  const renderer = await renderTracked(element, { createNodeMock: () => ({}) });
  await activateBoard(renderer);
  if (!host.api) throw new Error("canvas did not mount");
  return renderer;
}

describe("DesignCanvasView implementation handoff", () => {
  it("sends the handoff to the active conversation and never starts a Space or agent", async () => {
    await mount({ entry: { ...entry, agentId: "agent-1" } });
    let via: "agent" | "chat" = "agent";
    await act(async () => { via = await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("chat");
    expect(host.send).toHaveBeenCalledWith("实现首页");
    expect(host.calls.some(call => call.name === "project-notes.orchestrate")).toBe(false);
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("prefers the active conversation currentAgentId over a stale library agentId", async () => {
    await mount({ entry: { ...entry, agentId: "agent-deleted" }, currentAgentId: "agent-current" });
    let via: "agent" | "chat" = "agent";
    await act(async () => { via = await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("chat");
    expect(host.refIds).toEqual(["agent-current"]);
    expect(host.send).toHaveBeenCalledWith("实现首页");
    expect(host.calls.some(call => call.name === "project-notes.orchestrate")).toBe(false);
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("starts a note-owned design through orchestrateRpc when there is no active conversation", async () => {
    host.handlers.set("project-notes.dashboard", async () => ({ unchanged: false, boards: [{ projectId: "prj_x", revision: 1, items: [task] }] }));
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => {
      const request = input as { launchId: string };
      return { launchId: request.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-new", error: null, replayed: false };
    });
    await mount();
    let via: "agent" | "chat" = "chat";
    await act(async () => { via = await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("agent");
    const orchestrated = host.calls.filter(call => call.name === "project-notes.orchestrate");
    expect(orchestrated).toHaveLength(1);
    expect(orchestrated[0]!.input).toMatchObject({
      sourceProjectId: "prj_x", itemId: task.id, projectId: "prj_x", repoId: "repo-1", workflow: "design-first", stage: "implement",
    });
    expect(host.openAgent).toHaveBeenCalledWith("agent-new");
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("treats a queued note launch as started and never falls back to direct creation", async () => {
    host.handlers.set("project-notes.dashboard", async () => ({ unchanged: false, boards: [{ projectId: "prj_x", revision: 1, items: [task] }] }));
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => {
      const request = input as { launchId: string };
      return { launchId: request.launchId, stage: "queued", workspaceId: "wks_1", agentId: null, error: null, replayed: false };
    });
    await mount();
    let via: "agent" | "chat" = "chat";
    await act(async () => { via = await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("agent");
    expect(host.openAgent).not.toHaveBeenCalled();
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("routes the note lookup and launch through an externally supplied RPC caller", async () => {
    host.handlers.set("project-notes.dashboard", async () => ({ unchanged: false, boards: [{ projectId: "prj_x", revision: 1, items: [task] }] }));
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => {
      const request = input as { launchId: string };
      return { launchId: request.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-external", error: null, replayed: false };
    });
    const external = vi.fn(async (contract: PluginRpcContract, input: unknown) => {
      const parsed = await contract.input.parseAsync(input);
      const handler = host.handlers.get(contract.name);
      if (!handler) throw new Error(`unexpected ${contract.name}`);
      return contract.output.parseAsync(await handler(parsed));
    });
    await mount({ rpc: external });
    let via: "agent" | "chat" = "chat";
    await act(async () => { via = await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("agent");
    expect(external.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "project-notes.dashboard" }),
      expect.objectContaining({ name: "project-notes.orchestrate" }),
    ]));
    expect(host.openAgent).toHaveBeenCalledWith("agent-external");
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("surfaces an orchestrate error and never falls back to direct creation", async () => {
    host.handlers.set("project-notes.dashboard", async () => ({ unchanged: false, boards: [{ projectId: "prj_x", revision: 1, items: [task] }] }));
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => ({ launchId: (input as { launchId: string }).launchId, stage: "rejected", workspaceId: null, agentId: null, error: "配额不足", replayed: false }));
    await mount();
    let error: unknown;
    await act(async () => { try { await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); } catch (caught) { error = caught; } });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("配额不足");
    expect(host.openAgent).not.toHaveBeenCalled();
    expect(host.createAgent).not.toHaveBeenCalled();
    expect(host.send).not.toHaveBeenCalled();
  });

  it("rejects a rejected launch without an agent instead of silently succeeding", async () => {
    host.handlers.set("project-notes.dashboard", async () => ({ unchanged: false, boards: [{ projectId: "prj_x", revision: 1, items: [task] }] }));
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => ({ launchId: (input as { launchId: string }).launchId, stage: "rejected", workspaceId: "wks_1", agentId: null, error: null, replayed: false }));
    await mount();
    let error: unknown;
    await act(async () => { try { await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); } catch (caught) { error = caught; } });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("交接失败：rejected");
    expect(host.openAgent).not.toHaveBeenCalled();
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("rejects an uncertain launch without an agent", async () => {
    host.handlers.set("project-notes.dashboard", async () => ({ unchanged: false, boards: [{ projectId: "prj_x", revision: 1, items: [task] }] }));
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => ({ launchId: (input as { launchId: string }).launchId, stage: "uncertain", workspaceId: "wks_1", agentId: null, error: null, replayed: false }));
    await mount();
    let error: unknown;
    await act(async () => { try { await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); } catch (caught) { error = caught; } });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("交接失败：uncertain");
    expect(host.openAgent).not.toHaveBeenCalled();
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("opens the agent of an uncertain launch that still returned an agentId", async () => {
    host.handlers.set("project-notes.dashboard", async () => ({ unchanged: false, boards: [{ projectId: "prj_x", revision: 1, items: [task] }] }));
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => ({ launchId: (input as { launchId: string }).launchId, stage: "uncertain", workspaceId: "wks_1", agentId: "agent-uncertain", error: null, replayed: false }));
    await mount();
    let via: "agent" | "chat" = "chat";
    await act(async () => { via = await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("agent");
    expect(host.openAgent).toHaveBeenCalledWith("agent-uncertain");
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("starts directly from noteProjectId and noteRepoId without reading the dashboard", async () => {
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => {
      const request = input as { launchId: string };
      return { launchId: request.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-direct-note", error: null, replayed: false };
    });
    const client = createTrackedQueryClient();
    const local: DesignLibraryEntryView = { ...entry, noteProjectId: task.projectId, noteRepoId: "repo-1" };
    const renderer = await renderTracked(createElement(QueryClientProvider, { client },
      createElement(DesignCanvasView, { theme, entry: local, openAgent: host.openAgent! } as never)), { createNodeMock: () => ({}) });
    await activateBoard(renderer);
    const api = host.api;
    if (!api) throw new Error("canvas did not mount");
    let via: "agent" | "chat" = "chat";
    await act(async () => { via = await api.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("agent");
    expect(host.calls.some(call => call.name === "project-notes.dashboard")).toBe(false);
    expect(host.calls.find(call => call.name === "project-notes.orchestrate")?.input).toMatchObject({
      sourceProjectId: task.projectId, itemId: task.id, projectId: task.projectId, repoId: "repo-1",
    });
    expect(host.openAgent).toHaveBeenCalledWith("agent-direct-note");
  });

  it.each([
    ["returns undefined", () => undefined],
    ["throws", () => { throw new Error("dashboard unavailable"); }],
  ])("degrades gracefully when the dashboard lookup %s", async (_label, dashboard) => {
    const external = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.dashboard") return dashboard();
      if (contract.name === "project-notes.launch-options") {
        return {
          projects: [],
          providers: [{ id: "omp", label: "OMP", status: "ready", models: [{ id: "m1", label: "m1", isDefault: true }], modes: [], defaultModeId: "full" }],
          agents: [],
          defaults: { isolation: "local", provider: "omp", model: "m1" },
        };
      }
      throw new Error(`unexpected ${contract.name}`);
    });
    await mount({ rpc: external });
    let via: "agent" | "chat" = "chat";
    await act(async () => { via = await host.api!.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("agent");
    expect(host.createAgent).toHaveBeenCalledTimes(1);
    expect(host.createAgent).toHaveBeenCalledWith(expect.objectContaining({ config: { provider: "omp/m1", modeId: "full" } }));
    expect(host.calls.some(call => call.name === "project-notes.orchestrate")).toBe(false);
  });

  it("throws a clear Chinese error when orchestrate returns empty", async () => {
    const external = vi.fn(async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.workflows.read") return workflows;
      if (contract.name === "project-notes.orchestrate") return undefined;
      throw new Error(`unexpected ${contract.name}`);
    });
    const client = createTrackedQueryClient();
    const local: DesignLibraryEntryView = { ...entry, noteProjectId: task.projectId };
    const renderer = await renderTracked(createElement(QueryClientProvider, { client },
      createElement(DesignCanvasView, { theme, entry: local, openAgent: host.openAgent!, rpc: external } as never)), { createNodeMock: () => ({}) });
    await activateBoard(renderer);
    const api = host.api;
    if (!api) throw new Error("canvas did not mount");
    let error: unknown;
    await act(async () => { try { await api.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); } catch (caught) { error = caught; } });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("交接失败");
    expect((error as Error).message).not.toMatch(/unchanged|Cannot read/);
    expect(host.createAgent).not.toHaveBeenCalled();
  });

  it("passes onClose to the desktop workspace and closes the design from its top bar", async () => {
    const onClose = vi.fn();
    const renderer = await mount({ entry: { ...entry, agentId: "agent-1" }, onClose });
    const closeButtons = renderer.root.findAll(node => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === "关闭");
    expect(closeButtons.length).toBeGreaterThan(0);
    await act(async () => { closeButtons[0]!.props.onPress(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("sends a desktop empty-state brief to the active conversation instead of throwing", async () => {
    await mount({ entry: { ...entry, agentId: "agent-1" } });
    await act(async () => { await host.api!.startDesign("做一个登录页"); });
    expect(host.send).toHaveBeenCalledTimes(1);
    expect(host.send).toHaveBeenCalledWith(expect.stringContaining("做一个登录页"));
    expect(host.send).toHaveBeenCalledWith(expect.stringContaining("design_create"));
    expect(host.send).toHaveBeenCalledWith(expect.stringContaining("authoringGuide"));
  });

  it("explains why a desktop empty-state brief cannot start without an active conversation", async () => {
    await mount({ entry: { ...entry, agentId: null } });
    let error: unknown;
    await act(async () => { try { await host.api!.startDesign("做一个登录页"); } catch (caught) { error = caught; } });
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("还没有可用于这个设计任务的 Agent 会话。");
    expect(host.send).not.toHaveBeenCalled();
  });

  it("keeps the direct agent fallback for a design without a note", async () => {
    host.handlers.set("project-notes.launch-options", async () => ({
      projects: [],
      project: null,
      providers: [{
        id: "antigravity",
        label: "Antigravity",
        status: "ready",
        error: null,
        models: [{ id: "gemini-pro", label: "Pro", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null }],
        modes: [],
        defaultModeId: null,
      }],
      agents: [],
    }));
    const unowned: DesignLibraryEntryView = { ...entry, noteId: undefined };
    const client = createTrackedQueryClient();
    const renderer = await renderTracked(createElement(QueryClientProvider, { client },
      createElement(DesignCanvasView, { theme, entry: unowned, openAgent: host.openAgent! } as never)), { createNodeMock: () => ({}) });
    expect(renderer).toBeTruthy();
    await activateBoard(renderer);
    const api = host.api;
    if (!api) throw new Error("canvas did not mount");
    let via: "agent" | "chat" = "chat";
    await act(async () => { via = await api.startImplementation({ slug: "home", title: "首页", prompt: "实现首页" }); });
    expect(via).toBe("agent");
    expect(host.createAgent).toHaveBeenCalledTimes(1);
    expect(host.createAgent).toHaveBeenCalledWith(expect.objectContaining({ config: { provider: "antigravity/gemini-pro" } }));
    expect(host.calls.some(call => call.name === "project-notes.orchestrate")).toBe(false);
  });

  it("mounts DesignCanvasMobileView independently and routes mobile implementation handoff without mounting desktop canvas", async () => {
    host.handlers.set("project-notes.workflows.read", async () => workflows);
    host.handlers.set("project-notes.orchestrate", async input => ({
      launchId: (input as { launchId: string }).launchId,
      stage: "started",
      workspaceId: "wks_1",
      agentId: "agent-mobile-impl",
      error: null,
      replayed: false,
    }));
    const client = createTrackedQueryClient();
    const local: DesignLibraryEntryView = {
      ...entry,
      poolName: "核心平台",
      noteTitle: task.title,
      taskIds: [task.id],
      noteProjectId: task.projectId,
      noteRepoId: "repo-1",
    };
    await renderTracked(createElement(QueryClientProvider, { client },
      createElement(DesignCanvasMobileView, { theme, entry: local, openAgent: host.openAgent! } as never)));
    expect(host.api).toBeNull();
    expect(host.mobileProps).not.toBeNull();
    expect(host.mobileProps?.workspaceId).toBe(`pn:key:${local.key}`);
    expect(host.mobileProps?.initialSlug).toBe("home");
    expect(host.mobileProps?.poolName).toBe("核心平台");
    expect(host.mobileProps?.taskLabels).toEqual(["登录页改版"]);
    expect(host.mobileProps?.hasLinkedTask).toBe(true);
    let via: "agent" | "chat" = "chat";
    await act(async () => {
      via = await host.mobileProps!.onStartImplementation!({ title: "首页", prompt: "实现首页" });
    });
    expect(via).toBe("agent");
    expect(host.openAgent).toHaveBeenCalledWith("agent-mobile-impl");
  });

  it("exports DesignCanvasDesktopView as a standalone component", async () => {
    const client = createTrackedQueryClient();
    const renderer = await renderTracked(createElement(QueryClientProvider, { client },
      createElement(DesignCanvasDesktopView, { theme, entry: { ...entry, agentId: "agent-1" }, openAgent: host.openAgent! } as never)), { createNodeMock: () => ({}) });
    await activateBoard(renderer);
    expect(host.api).not.toBeNull();
    expect(host.mobileProps).toBeNull();
  });

  it("routes the lazy DesignCanvasView boundary to design-desktop on desktop and design-mobile on compact layouts", async () => {
    expect(designChunkVariant(false)).toBe("desktop");
    expect(designChunkVariant(true)).toBe("mobile");

    const requested: Array<{ name: string; hash: string }> = [];
    const fakeChunkRpc = vi.fn(async (_contract: PluginRpcContract, input: unknown) => {
      const req = input as { name: string; hash: string; part: number };
      requested.push({ name: req.name, hash: req.hash });
      const code = `(function(){ return { default: function(){ return { api: 1, createSurfaces: function(){ return { DesignCanvasView: function Stub(){ return null; } }; } }; } }; })`;
      return { name: req.name, hash: req.hash, api: 1, part: 0, parts: 1, code };
    });

    const client = createTrackedQueryClient();
    await renderTracked(createElement(QueryClientProvider, { client },
      createElement(LazyDesignCanvasView, { theme, entry, rpc: fakeChunkRpc as never } as never)));
    await renderTracked(createElement(QueryClientProvider, { client },
      createElement(LazyDesignCanvasView, { theme, entry, compact: true, rpc: fakeChunkRpc as never } as never)));

    // 1-RTT parallel fetch issues part 0..parts-1 concurrently for canvas-shared (once) + desktop + mobile.
    const partZeroRequests = requested.filter((_, idx) => (fakeChunkRpc.mock.calls[idx]?.[1] as { part: number }).part === 0);
    expect(partZeroRequests).toEqual([
      { name: CANVAS_SHARED_CHUNK.name, hash: CANVAS_SHARED_CHUNK.hash },
      { name: DESIGN_DESKTOP_CHUNK.name, hash: DESIGN_DESKTOP_CHUNK.hash },
      { name: DESIGN_MOBILE_CHUNK.name, hash: DESIGN_MOBILE_CHUNK.hash },
    ]);
    expect(requested.length).toBe(
      (CANVAS_SHARED_CHUNK.parts ?? 1) + (DESIGN_DESKTOP_CHUNK.parts ?? 1) + (DESIGN_MOBILE_CHUNK.parts ?? 1),
    );
  });
});
