import { act, createElement } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginClientContext } from "@getpaseo/plugin/client";
// Registration tests isolate catalog I/O; the i18n suite exercises the real locale store.
vi.mock("../client/i18n-client", async importOriginal => {
  const actual = await importOriginal<typeof import("../client/i18n-client")>();
  const { translator } = await import("../shared/i18n");
  return { ...actual, createClientI18n: () => ({
    ready: async () => {}, isReady: () => true, translator, refresh: async () => {}, subscribe: () => () => {}, dispose() {},
    localized: (register: () => (() => void) | readonly (() => void)[]) => { const value = register(); return typeof value === "function" ? value : () => value.forEach(remove => remove()); },
  }) };
});
// The quick chunk (one-tap send, /notes capture) loads its real code with the first use; the views stay stubs.
const chunkLoads = vi.hoisted(() => ({ count: 0 }));
vi.mock("../client/lazy-chunk", () => ({
  lazySurfaces: () => () => () => null,
  createChunkLoader: (client: unknown, options: { text?: unknown }) => ({ label: () => "", peek: () => undefined, load: async () => {
    chunkLoads.count++;
    return (await import("../quick-chunk.client")).default().createSurfaces(client as never, { text: options.text as never });
  } }),
}));
vi.mock("../client/board", () => ({ NotesSurface: () => null, NotesWorkspacePanel: () => null }));
vi.mock("../client/composer", () => ({ PromptScreen: () => null, PromptPopover: () => null }));
vi.mock("../client/kit", () => ({ hue: () => "#8833dd", fontSize: { meta: 12 }, toneColor: () => "#888888" }));
const designDialogs = vi.hoisted(() => ({
  hasSpaceDialogHost: vi.fn(() => false),
  openDesignDialog: vi.fn(),
  openLatestDesignDialog: vi.fn(),
  openTaskDialog: vi.fn(),
  closeDesignDialog: vi.fn(),
}));
vi.mock("../client/design-popover", () => designDialogs);
const toastShow = vi.hoisted(() => vi.fn());
vi.mock("@getpaseo/plugin/client/ui", () => ({ SidebarRow: () => null, Icon: () => null, useToast: () => ({ show: toastShow }) }));
// The window: wide unless a test turns it into a phone; `turn` stands for rotation or a resized window.
const screen = vi.hoisted(() => ({ width: 1280, listeners: new Set<() => void>(), turn(width: number) { screen.width = width; for (const listener of screen.listeners) listener(); } }));
vi.mock("react-native", () => ({
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Easing: { linear: (v: number) => v, quad: (v: number) => v, sin: (v: number) => v, out: (fn: unknown) => fn, inOut: (fn: unknown) => fn },
  Dimensions: { get: () => ({ width: screen.width, height: 800 }), addEventListener: (_: string, listener: () => void) => { screen.listeners.add(listener); return { remove: () => screen.listeners.delete(listener) }; } },
}));
import contribute from "../index.client";
import { contributePromptPills } from "../client/composer-pills";
import { onComposerNotice, showComposerNotice } from "../client/composer-notice";
import { createAgentDirectory } from "../client/agent-directory";
import { createQuickStore } from "../client/quick-store";
import { createQuickSender } from "../client/quick-send";

function host() {
  let observer: any;
  const unsubscribe = vi.fn(), release = vi.fn(async () => {});
  const subscription = { subscribe: vi.fn(value => { observer = value; return unsubscribe; }), release };
  const list = vi.fn(async () => ({ entries: [{ agent: { id: "agent-1", workspaceId: "workspace-1", status: "closed" } }], subscription }));
  const pills: any[] = [], slashes: any[] = [], screens: any[] = [], headerButtons: any[] = [], actions: any[] = [], commandCenterItems: any[] = [], panels: any[] = [], sidebarViews: any[] = [];
  const removers: ReturnType<typeof vi.fn>[] = [];
  const removal = () => { const remove = vi.fn(); removers.push(remove); return remove; };
  const workspaceLayoutHandles = new Map<string, { open: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> }>();
  const workspaceLayout = vi.fn((workspaceId: string) => {
    let handle = workspaceLayoutHandles.get(workspaceId);
    if (!handle) {
      handle = { open: vi.fn(), close: vi.fn(), get: vi.fn(() => ({ tabs: [] })) };
      workspaceLayoutHandles.set(workspaceId, handle);
    }
    return handle;
  });
  const sidebarView = { select: vi.fn(), toggle: vi.fn() };
  const client = {
    paseo: { agents: { list } }, rpc: vi.fn(async (..._args: unknown[]) => ({})), openScreen: vi.fn(),
    workspaceLayout, sidebarView,
    addScreen: vi.fn(screen => { screens.push({ ...screen, title: typeof screen.title === "function" ? screen.title({}) : screen.title }); return removal(); }),
    addSidebarHeaderItem: vi.fn(removal),
    addSidebarView: vi.fn(view => { sidebarViews.push(view); return removal(); }),
    addWorkspacePanel: vi.fn(panel => { panels.push(panel); return removal(); }),
    addAction: vi.fn(action => { actions.push(action); return removal(); }),
    addCommandCenterItem: vi.fn(item => { commandCenterItems.push(item); return removal(); }),
    addAttachmentSource: vi.fn(removal), addChatFooterItem: vi.fn(removal),
    addSlashCommand: vi.fn(command => { slashes.push(command); return removal(); }),
    addComposerPill: vi.fn(pill => { const registration = { update: vi.fn(), remove: vi.fn() }; pills.push({ ...pill, registration }); return registration; }),
    addHeaderButton: vi.fn(button => { const registration = { update: vi.fn(), remove: vi.fn() }; headerButtons.push({ ...button, registration }); return registration; }),
  };
  return { client, pills, slashes, screens, headerButtons, actions, commandCenterItems, panels, sidebarViews, workspaceLayout, workspaceLayoutHandles, removers, observer: () => observer, unsubscribe, release, subscription };
}
describe("composer contributions", () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    screen.width = 1280;
    screen.listeners.clear();
    toastShow.mockReset();
  });

  it("registers Paseo 0.22 native screens, focused project-notes cockpit panel (no page-peek), optional project-tree sidebar view, actions, and command center items", async () => {
    const modern = host(); const stop = contribute(modern.client as unknown as PluginClientContext);
    await Promise.resolve();
    expect(modern.screens.map(screen => [screen.id, screen.title])).toEqual([["notes", "项目"], ["prompts", "指令库"]]);
    expect(modern.client.addSidebarHeaderItem).toHaveBeenCalledTimes(1);
    expect(modern.client.addAttachmentSource).toHaveBeenCalledTimes(1);
    expect(modern.client.addChatFooterItem).toHaveBeenCalledTimes(1);

    // Registers strictly the focused `project-notes` Current Space panel; `page-peek` is retired in favor of centered TaskDialog.
    expect(modern.panels.map(panel => panel.id)).toEqual(["project-notes"]);
    const cockpitPanel = modern.panels.find(panel => panel.id === "project-notes")!;
    expect(cockpitPanel).toMatchObject({ id: "project-notes", minWidth: 360 });

    // Optional `project-tree` Sidebar View is registered, and startup NEVER hijacks the default sidebar via `sidebarView.select`.
    expect(modern.sidebarViews.map(view => view.id)).toEqual(["project-tree"]);
    expect(modern.client.sidebarView.select).not.toHaveBeenCalled();

    // Zero startup `prompts.read` RPCs.
    expect(modern.client.rpc.mock.calls.map(([contract]) => (contract as { name: string }).name)).not.toContain("project-notes.prompts.read");

    expect(modern.actions.map(action => [action.id, action.context])).toEqual([
      ["open-notes", "global"],
      ["open-project-notes", "workspace"],
      ["open-prompts", "agent"],
      ["open-entity-search", "global"],
      ["open-entity-graph", "global"],
      ["open-portfolio-views", "global"],
      ["toggle-space-cockpit", "workspace"],
      ["toggle-project-sidebar", "global"],
    ]);
    expect(modern.commandCenterItems.map(item => [item.id, item.action])).toEqual([
      ["open-notes", "open-notes"],
      ["open-project-notes", "open-project-notes"],
      ["open-prompts", "open-prompts"],
      ["open-entity-search", "open-entity-search"],
      ["open-entity-graph", "open-entity-graph"],
      ["open-portfolio-views", "open-portfolio-views"],
      ["toggle-project-sidebar", "toggle-project-sidebar"],
    ]);
    const workspaceLayout = { open: vi.fn() };
    modern.actions.find(action => action.id === "open-project-notes").run({ workspaceLayout });
    expect(workspaceLayout.open).toHaveBeenCalledWith({ panelId: "project-notes" }, { placement: { type: "beside" } });
    stop(); stop();
    expect(modern.removers.length).toBeGreaterThanOrEqual(20);
    for (const remove of modern.removers) expect(remove).toHaveBeenCalledTimes(1);
  });
  it("releases the remaining registrations even if one remover throws", async () => {
    const h = host(), stop = contribute(h.client as unknown as PluginClientContext);
    await Promise.resolve();
    h.removers.at(-1)!.mockImplementation(() => { throw new Error("release failed"); });
    expect(stop).toThrow("卸载未完整完成");
    for (const remove of h.removers) expect(remove).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledTimes(1);
    stop();
  });
  it("opens /prompt without sending and saves /notes text as an inbox idea without navigation", async () => {
    const h = host(), stop = contribute(h.client as unknown as PluginClientContext);
    const context = { ...h.client, args: "评审", agent: { id: "agent-1" }, openScreen: vi.fn(), workspaceLayout: { open: vi.fn() } };
    await h.slashes.find(command => command.name === "prompt").onSubmit(context);
    expect(context.openScreen).toHaveBeenCalledWith({ screenId: "prompts", params: { agentId: "agent-1", query: "评审" } });
    // At start only the one-tap list and the prompt-library count are probed; /prompt itself calls nothing.
    expect(h.client.rpc.mock.calls.map(([contract]) => (contract as { name: string }).name)).toEqual(["settings.quick-prompts.read", "project-notes.composer.search"]);
    h.client.rpc.mockClear();
    const toast = vi.fn(), removeNotice = onComposerNotice(h.client.paseo, toast);
    // Registration loaded nothing; the capture brings the quick chunk (its contracts and schemas) with it.
    expect(chunkLoads.count).toBe(0);
    await h.slashes.find(command => command.name === "notes").onSubmit({ ...context, args: "重做搜索体验\n保留筛选条件" });
    expect(chunkLoads.count).toBe(1);
    expect(h.client.rpc.mock.calls[0]![1]).toMatchObject({ projectId: "__inbox__", operation: { type: "create", fields: { kind: "task", status: "inbox", title: "重做搜索体验", body: "重做搜索体验\n保留筛选条件" } } });
    expect(context.workspaceLayout.open).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("已记到项目");
    await h.slashes.find(command => command.name === "notes").onSubmit({ ...context, args: "  " });
    expect(context.workspaceLayout.open).toHaveBeenCalledWith({ panelId: "project-notes" });
    removeNotice(); stop();
  });
  const services = (h: ReturnType<typeof host>) => ({ directory: createAgentDirectory(h.client.paseo as never), quick: createQuickStore(h.client as never) });
  const noActions = () => Promise.reject(new Error("not loaded in this test"));
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  it("registers pills without reading notes or timelines and reconciles removals and workspace changes", async () => {
    const h = host();
    h.client.rpc.mockImplementation(async (contract: unknown) => (contract as { name: string }).name === "project-notes.composer.search"
      ? { items: [{ id: "p1" }], truncated: false, unavailable: 0 } : {});
    const shared = services(h), { stop } = contributePromptPills(h.client as unknown as PluginClientContext, () => null, shared, noActions);
    await flush();
    expect(h.pills).toHaveLength(1);
    expect(h.pills[0].id).toBe("note-prompts");
    expect(h.pills[0].button.behavior.kind).toBe("popover");
    // No notes and no timelines: only the one-tap list and the prompt-library count.
    expect(h.client.rpc.mock.calls.map(([contract]) => (contract as { name: string }).name)).toEqual(["settings.quick-prompts.read", "project-notes.composer.search"]);
    h.observer().update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-1", workspaceId: "workspace-1" } } });
    expect(h.pills).toHaveLength(1);
    h.observer().update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-1", workspaceId: "workspace-2" } } });
    expect(h.pills[0].registration.remove).toHaveBeenCalledTimes(1);
    expect(h.pills).toHaveLength(2);
    h.observer().snapshot({ entries: [] });
    await Promise.resolve();
    expect(h.pills[1].registration.remove).toHaveBeenCalledTimes(1);
    stop(); shared.directory.dispose(); shared.quick.dispose();
    expect(h.unsubscribe).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledTimes(1);
  });
  it("registers strictly one project-notes-hub header button per Space (never redundant note-latest-design) and removes it with the last agent", async () => {
    const h = host(), stop = contribute(h.client as unknown as PluginClientContext);
    await flush();
    expect(h.headerButtons).toHaveLength(1);
    expect(h.headerButtons[0]).toMatchObject({ id: "project-notes-hub", workspaceId: "workspace-1" });
    expect(h.headerButtons.some(btn => btn.id === "note-latest-design")).toBe(false);
    expect(h.headerButtons[0].button.behavior.kind).toBe("action");
    // A second agent in the same Space shares the single project-notes-hub header button.
    h.observer().update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-2", workspaceId: "workspace-1", labels: { "project-notes.item-id": "task-2" } } } });
    expect(h.headerButtons).toHaveLength(1);
    expect(h.headerButtons.some(btn => btn.id === "note-latest-design")).toBe(false);
    // Pressing the single Space header button opens the right-split project-notes Space Cockpit.
    h.headerButtons[0].button.behavior.onPress();
    expect(h.workspaceLayout).toHaveBeenCalledWith("workspace-1");
    expect(h.workspaceLayoutHandles.get("workspace-1")?.open).toHaveBeenCalledWith({ panelId: "project-notes" }, { placement: { type: "beside" } });
    // The button survives while one agent remains, then disappears with the last one.
    h.observer().update({ type: "agent_update", payload: { kind: "remove", agentId: "agent-1" } });
    expect(h.headerButtons[0].registration.remove).not.toHaveBeenCalled();
    h.observer().update({ type: "agent_update", payload: { kind: "remove", agentId: "agent-2" } });
    expect(h.headerButtons[0].registration.remove).toHaveBeenCalledTimes(1);
    stop();
  });
  it("hides the prompts pill while the library is empty, adds it when prompts exist, removes it when they disappear and never duplicates it", async () => {
    const h = host();
    let prompts: unknown[] = [];
    h.client.rpc.mockImplementation(async (contract: unknown) => (contract as { name: string }).name === "project-notes.composer.search"
      ? { items: prompts, truncated: false, unavailable: 0 } : {});
    const shared = services(h), { stop } = contributePromptPills(h.client as unknown as PluginClientContext, () => null, shared, noActions);
    await flush();
    const live = () => h.pills.filter(pill => pill.id === "note-prompts" && !pill.registration.remove.mock.calls.length);
    expect(live()).toHaveLength(0);
    prompts = [{ id: "p1" }];
    h.observer().snapshot({ entries: [{ agent: { id: "agent-1", workspaceId: "workspace-1" } }] });
    await flush();
    expect(live()).toHaveLength(1);
    h.observer().update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-1", workspaceId: "workspace-1" } } });
    h.observer().snapshot({ entries: [{ agent: { id: "agent-1", workspaceId: "workspace-1" } }] });
    await flush();
    expect(live()).toHaveLength(1);
    prompts = [];
    h.observer().snapshot({ entries: [{ agent: { id: "agent-1", workspaceId: "workspace-1" } }] });
    await flush();
    expect(live()).toHaveLength(0);
    stop(); shared.directory.dispose(); shared.quick.dispose();
  });

  it("adds the prompt-library pill immediately when the board reports a live prompt count and removes it when prompts reach zero", async () => {
    const h = host();
    h.client.rpc.mockImplementation(async (contract: unknown) => (contract as { name: string }).name === "project-notes.composer.search"
      ? { items: [], truncated: false, unavailable: 0 } : {});
    const shared = services(h), { stop, setPromptCount } = contributePromptPills(h.client as unknown as PluginClientContext, () => null, shared, noActions);
    await flush();
    const live = () => h.pills.filter(pill => pill.id === "note-prompts" && !pill.registration.remove.mock.calls.length);
    expect(live()).toHaveLength(0);
    const callsBefore = h.client.rpc.mock.calls.length;
    setPromptCount(1);
    expect(live()).toHaveLength(1);
    // No extra RPC: the board's live count is the signal.
    expect(h.client.rpc.mock.calls.length).toBe(callsBefore);
    setPromptCount(0);
    expect(live()).toHaveLength(0);
    stop(); shared.directory.dispose(); shared.quick.dispose();
  });

  it("keeps task and design out of composer pills so the chat footer stays their one anchor", async () => {
    const h = host();
    h.client.rpc.mockImplementation(async (contract: unknown) => (contract as { name: string }).name === "project-notes.composer.search"
      ? { items: [{ id: "p1" }], truncated: false, unavailable: 0 } : {});
    const shared = services(h), { stop } = contributePromptPills(h.client as unknown as PluginClientContext, () => null, shared, noActions);
    await Promise.resolve();
    h.observer().update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-1", workspaceId: "workspace-1", labels: { "project-notes.item-id": "task-1" } } } });
    const ids = h.pills.filter(pill => !pill.registration.remove.mock.calls.length).map(pill => pill.id);
    expect(ids).toContain("note-prompts");
    expect(ids).not.toContain("note-task");
    expect(ids).not.toContain("note-design");
    stop(); shared.directory.dispose(); shared.quick.dispose();
  });
  it("does not register redundant note-latest-design header buttons from composer pills", async () => {
    const h = host(), shared = services(h), { stop } = contributePromptPills(h.client as unknown as PluginClientContext, () => null, shared, noActions);
    await Promise.resolve();
    h.observer().update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-1", workspaceId: "workspace-1", labels: { "project-notes.item-id": "task-1" } } } });
    h.observer().update({ type: "agent_update", payload: { kind: "upsert", agent: { id: "agent-2", workspaceId: "workspace-1", labels: { "project-notes.item-id": "task-2" } } } });
    expect(h.headerButtons).toHaveLength(0);
    stop(); shared.directory.dispose(); shared.quick.dispose();
  });
  it("reads subsequent metadata pages and preserves an update that arrives during pagination", async () => {
    const h = host();
    h.client.rpc.mockImplementation(async (contract: unknown) => (contract as { name: string }).name === "project-notes.composer.search" ? { items: [{ id: "p1" }], truncated: false, unavailable: 0 } : {});
    let nextPage!: (value: unknown) => void;
    h.client.paseo.agents.list
      .mockResolvedValueOnce({ entries: [{ agent: { id: "agent-1", workspaceId: "workspace-1" } }], pageInfo: { hasMore: true, nextCursor: "page-2" }, subscription: h.subscription } as never)
      .mockReturnValueOnce(new Promise(resolve => { nextPage = resolve; }) as never);
    const shared = services(h), { stop } = contributePromptPills(h.client as unknown as PluginClientContext, () => null, shared, noActions);
    await Promise.resolve();
    h.observer().update({ type: "agent_update", payload: { kind: "remove", agentId: "agent-1" } });
    nextPage({ entries: [{ agent: { id: "agent-2", workspaceId: "workspace-2" } }], pageInfo: { hasMore: false } });
    await Promise.resolve(); await Promise.resolve();
    expect(h.pills.find(pill => pill.agentId === "agent-2")).toBeDefined();
    // The removal is newer than the pages: agent-1 never gets a pill (no flash of a pill that goes at once).
    expect(h.pills.find(pill => pill.agentId === "agent-1")).toBeUndefined();
    stop(); shared.directory.dispose(); shared.quick.dispose();
  });
  it("loads the send with the first press, and says nothing went out when it cannot load", async () => {
    const h = host(), calls: string[] = [];
    h.client.rpc.mockImplementation(async (contract: unknown) => {
      const name = (contract as { name: string }).name;
      calls.push(name);
      if (name === "settings.quick-prompts.read") return { status: "ready", revision: "r1", values: { prompts: [{ projectId: "prj", itemId: "00000000-0000-4000-8000-000000000001", label: "继续", template: false, hidden: false, revision: 1 }] } };
      if (name === "project-notes.composer.capabilities") return { steerableProviders: [], slashSteerableProviders: [] };
      return { status: "sent", message: "已发送「继续」" };
    });
    let loads = 0, broken = true;
    const quickSend = createQuickSender(input => h.client.rpc({ name: "project-notes.quick.send" }, input) as never);
    const actions = async () => { loads++; await Promise.resolve(); if (broken) throw new Error("offline"); return { quickSend, captureNote: async () => undefined }; };
    const shared = services(h), { stop } = contributePromptPills(h.client as unknown as PluginClientContext, () => null, shared, actions);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const pill = h.pills.find(entry => entry.id === "quick-00000000-0000-4000-8000-000000000001");
    expect(pill?.button.behavior.kind).toBe("action");
    // Registering read the list and the capabilities only: the send half is not loaded yet.
    expect(loads).toBe(0);
    await expect(pill.button.behavior.onPress()).rejects.toThrow("「继续」没有发出：offline");
    expect(calls).not.toContain("project-notes.quick.send");
    broken = false;
    await pill.button.behavior.onPress();
    expect(loads).toBe(2);
    expect(calls.filter(name => name === "project-notes.quick.send")).toHaveLength(1);
    stop(); shared.directory.dispose(); shared.quick.dispose();
  });
  it("folds the one-tap pills into one menu pill on a phone-wide window and follows rotation, the library pill untouched", async () => {
    const h = host();
    h.client.rpc.mockImplementation(async (contract: unknown) => {
      const name = (contract as { name: string }).name;
      if (name === "settings.quick-prompts.read") return { status: "ready", revision: "r1", values: { prompts: [1, 2].map(n => ({ projectId: "prj", itemId: `00000000-0000-4000-8000-00000000000${n}`, label: `提示词 ${n}`, template: false, hidden: false, revision: 1 })) } };
      return { steerableProviders: [], slashSteerableProviders: [] };
    });
    screen.width = 390;
    const shared = services(h), { stop } = contributePromptPills(h.client as unknown as PluginClientContext, () => null, shared, noActions);
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const live = () => h.pills.filter(pill => !pill.registration.remove.mock.calls.length).map(pill => pill.id);
    // Never two separate pills first: the width is known before the first registration.
    expect(h.pills.map(pill => pill.id)).toEqual(["note-prompts", "quick-menu"]);
    // A 900 px window with the sidebar leaves the composer about 550 px: still folded. 1280 px: separate pills.
    screen.turn(900);
    expect(live()).toEqual(["note-prompts", "quick-menu"]);
    screen.turn(1280);
    expect(live()).toEqual(["note-prompts", "quick-00000000-0000-4000-8000-000000000001", "quick-00000000-0000-4000-8000-000000000002"]);
    screen.turn(390);
    expect(live()).toEqual(["note-prompts", "quick-menu"]);
    expect(h.pills[0].registration.remove).not.toHaveBeenCalled();
    stop(); shared.directory.dispose(); shared.quick.dispose();
    expect(screen.listeners.size).toBe(0);
    screen.width = 1280;
  });

  it("registers all Paseo 0.22+ native hooks with strictly valid kebab-case identifiers and survives single-hook rejection", async () => {
    const h = host();
    const KEBAB_RE = /^[a-z][a-z0-9-]*$/;
    const timelineRenderers: Array<{ kind: string; version: number }> = [];
    const pillItems: string[] = [];
    const rowBadges: string[] = [];
    const newWorkspaceItems: string[] = [];
    const keybindings: Array<{ action: string; combo: string }> = [];
    const extendedClient = {
      ...h.client,
      addComposerPillItem: vi.fn((c: { id: string }) => {
        if (!KEBAB_RE.test(c.id)) throw new Error(`Invalid composer pill item id: ${c.id}`);
        pillItems.push(c.id);
        return vi.fn();
      }),
      addWorkspaceRowBadgeItem: vi.fn((c: { id: string }) => {
        if (!KEBAB_RE.test(c.id)) throw new Error(`Invalid row badge id: ${c.id}`);
        rowBadges.push(c.id);
        return vi.fn();
      }),
      addNewWorkspaceItem: vi.fn((c: { id: string }) => {
        if (!KEBAB_RE.test(c.id)) throw new Error(`Invalid new workspace item id: ${c.id}`);
        newWorkspaceItems.push(c.id);
        return vi.fn();
      }),
      addTimelineRenderer: vi.fn((c: { kind: string; version: number }) => {
        if (!KEBAB_RE.test(c.kind)) throw new Error(`Invalid timeline renderer kind: ${c.kind}`);
        timelineRenderers.push({ kind: c.kind, version: c.version });
        return vi.fn();
      }),
      addKeybinding: vi.fn((c: { action: string; combo: string }) => {
        keybindings.push(c);
        return vi.fn();
      }),
    };
    const stop = contribute(extendedClient as unknown as PluginClientContext);
    await Promise.resolve();
    expect(timelineRenderers).toEqual([
      { kind: "project-action", version: 1 },
    ]);
    for (const renderer of timelineRenderers) expect(renderer.kind).toMatch(KEBAB_RE);
    expect(pillItems).toEqual(["composer-notice"]);
    expect(rowBadges).toEqual(["space-status"]);
    expect(newWorkspaceItems).toEqual(["space-project-pool"]);
    expect(keybindings).toEqual([{ action: "toggle-space-cockpit", combo: "Mod+Shift+L" }]);
    expect(h.sidebarViews.map(view => view.id)).toEqual(["project-tree"]);
    expect(h.client.sidebarView.select).not.toHaveBeenCalled();
    expect(h.headerButtons.some(btn => btn.id === "note-latest-design")).toBe(false);
    expect(h.client.rpc.mock.calls.map(([contract]) => (contract as { name: string }).name)).not.toContain("project-notes.prompts.read");
    for (const cmd of h.slashes) expect(cmd.name).toMatch(KEBAB_RE);
    for (const act of h.actions) expect(act.id).toMatch(KEBAB_RE);
    for (const panel of h.panels) expect(panel.id).toMatch(KEBAB_RE);
    for (const view of h.sidebarViews) expect(view.id).toMatch(KEBAB_RE);
    stop();
  });

  it("surfaces showComposerNotice via ComposerNoticeBridge even when prompt count is 0 (including pre-mount queued notices)", async () => {
    const h = host();
    h.client.rpc.mockImplementation(async (contract: unknown) => (contract as { name: string }).name === "project-notes.composer.search"
      ? { items: [], truncated: false, unavailable: 0 } : {});
    let bridgeComponent: ((props: Record<string, unknown>) => unknown) | null = null;
    const removeBridge = vi.fn();
    const clientWithBridge = {
      ...h.client,
      addComposerPillItem: vi.fn((contribution: { id: string; Component: (props: Record<string, unknown>) => unknown }) => {
        if (contribution.id === "composer-notice") bridgeComponent = contribution.Component;
        return removeBridge;
      }),
    };
    const shared = services(h);
    const { stop } = contributePromptPills(clientWithBridge as unknown as PluginClientContext, () => null, shared, noActions);
    await flush();

    // 0 prompts: no visible note-prompts pill, yet notice bridge is registered.
    expect(h.pills.filter(pill => pill.id === "note-prompts" && !pill.registration.remove.mock.calls.length)).toHaveLength(0);
    expect(bridgeComponent).toBeTypeOf("function");

    // Notice fired before the bridge mounts is queued and flushed on mount.
    showComposerNotice(h.client.paseo, "已记到项目");
    expect(toastShow).not.toHaveBeenCalled();

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(bridgeComponent as never, {}));
    });
    expect(renderer.toJSON()).toBeNull();
    expect(toastShow).toHaveBeenCalledWith("已记到项目", { variant: "success" });

    // Notice fired while mounted at 0 prompts surfaces immediately.
    showComposerNotice(h.client.paseo, "已完成本窗口状态归纳");
    expect(toastShow).toHaveBeenCalledWith("已完成本窗口状态归纳", { variant: "success" });

    await act(async () => { renderer.unmount(); });
    stop();
    shared.directory.dispose();
    shared.quick.dispose();
    expect(removeBridge).toHaveBeenCalledTimes(1);

    toastShow.mockClear();
    showComposerNotice(h.client.paseo, "after-stop");
    expect(toastShow).not.toHaveBeenCalled();
  });
});
