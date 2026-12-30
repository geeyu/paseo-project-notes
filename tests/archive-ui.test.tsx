import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import { t } from "../shared/text";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  calls: [] as { name: string; input: unknown }[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", ScrollView: "ScrollView", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { OS: "web" }, StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 900, height: 700, scale: 1, fontScale: 1 }),
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("../client/motion", () => ({ Ping: () => null, Breathe: ({ children }: { children: unknown }) => children, Flash: () => null, useChangeCount: () => 0 }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    host.calls.push({ name: contract.name, input });
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return handler(input);
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(
    ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? createElement("Modal", { title }, children) : null,
    { Content: ({ children }: { children: ReactNode }) => children },
  );
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => undefined, useToast: () => ({ show: () => undefined }) };
});

const { ArchivePanel } = await import("../client/archive");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#111111"])) } as never;
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const press = async (renderer: ReactTestRenderer, label: string, role?: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label && (!role || node.props.accessibilityRole === role))[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { await target.props.onPress(); });
};
const pressTab = async (renderer: ReactTestRenderer, prefix: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityRole === "tab" && String(node.props.accessibilityLabel ?? "").startsWith(prefix))[0];
  if (!target) throw new Error(`No tab starting with ${prefix}`);
  await act(async () => { await target.props.onPress(); });
};
const flush = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
};

const trashed: BoardItem = {
  id: "note-trash-1", projectId: "prj-notes", revision: 1, kind: "task", title: "回收站任务", body: "",
  status: "todo", priority: "normal", pinned: false,
  createdAt: "2026-12-18T09:00:00.000Z", updatedAt: "2026-12-18T10:00:00.000Z", deletedAt: "2026-12-18T10:00:00.000Z",
};

const doneTask: BoardItem = {
  id: "note-done-1", projectId: "prj-notes", revision: 1, kind: "task", title: "已完成任务", body: "",
  status: "done", priority: "normal", pinned: false,
  createdAt: "2026-12-18T08:00:00.000Z", updatedAt: "2026-12-18T09:00:00.000Z", completedAt: "2026-12-18T09:00:00.000Z", deletedAt: null,
};

beforeEach(() => {
  host.handlers.clear(); host.calls.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.space-panel", async () => ({ spaces: [], log: [] }));
  host.handlers.set("project-notes.workflows.read", async () => ({ revision: 0, config: { space: { mode: "per-pool" } }, defaults: { space: { mode: "per-pool" } }, issues: [] }));
});

async function mount(
  onPurge: (item: BoardItem) => void = vi.fn(),
  extra: Record<string, unknown> = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const actions = {
    open: vi.fn(), start: vi.fn(), edit: vi.fn(), copy: vi.fn(),
    remove: vi.fn(), restore: vi.fn(), status: vi.fn(), update: vi.fn(),
  };
  const onClose = (extra.onClose as ReturnType<typeof vi.fn> | undefined) ?? vi.fn();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(createElement(QueryClientProvider, { client },
      createElement(ArchivePanel, { theme, open: true, onClose, items: [trashed], poolLabel: () => "项目", actions, onPurge, ...extra } as never)));
  });
  await flush();
  return { renderer, actions, onPurge, onClose };
}

describe("archive and trash panel", () => {
  it("confirms a single purge inline without nesting a second Modal", async () => {
    const onPurge = vi.fn();
    const { renderer } = await mount(onPurge);
    expect(renderer.root.findAll(node => is(node, "Modal"))).toHaveLength(1);

    await pressTab(renderer, t("archive.tabTrash"));
    await press(renderer, t("archivePage.purge"), "button");

    expect(renderer.root.findAll(node => is(node, "Modal"))).toHaveLength(1);
    const tree = textOf(renderer);
    expect(tree).toContain(t("board.purgeWarning", { title: trashed.title }));
    expect(tree).toContain(t("archivePage.purgeHint"));
    expect(renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === t("board.confirmPurge") && node.props.accessibilityRole === "button")).toHaveLength(1);

    await press(renderer, t("board.cancel"), "button");
    expect(onPurge).not.toHaveBeenCalled();
    expect(textOf(renderer)).not.toContain(t("archivePage.purgeHint"));
    expect(renderer.root.findAll(node => is(node, "Modal"))).toHaveLength(1);

    await press(renderer, t("archivePage.purge"), "button");
    await press(renderer, t("board.confirmPurge"), "button");
    expect(onPurge).toHaveBeenCalledTimes(1);
    expect(onPurge).toHaveBeenCalledWith(trashed);
    expect(renderer.root.findAll(node => is(node, "Modal"))).toHaveLength(1);
    await act(async () => renderer.unmount());
  });

  it("closes the Archive modal when opening an agent session from a done task", async () => {
    const openAgent = vi.fn();
    const onClose = vi.fn();
    const directory = {
      ready: () => true,
      list: () => [],
      get: () => undefined,
      subscribe: () => () => undefined,
      version: () => 0,
      dispose: () => undefined,
    };
    const launches = {
      directory,
      records: (itemId: string) => itemId === doneTask.id
        ? [{ launchId: "l-1", itemId: doneTask.id, sourceProjectId: doneTask.projectId, projectId: doneTask.projectId, workspaceId: "wks-1", agentId: "agent-42", createdAt: "2026-12-18T09:00:00.000Z", updatedAt: "2026-12-18T09:00:00.000Z", state: "started" }]
        : [],
      open: openAgent,
    };
    const { renderer } = await mount(vi.fn(), { items: [doneTask], onClose, launches });
    await press(renderer, t("archivePage.openSession"), "button");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(openAgent).toHaveBeenCalledWith("agent-42");
    await act(async () => renderer.unmount());
  });

  it("shows a Clear filters button on filtered empty states in both Done and Trash tabs", async () => {
    const { renderer } = await mount(vi.fn(), { items: [doneTask, trashed] });
    const searchInput = () => renderer.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === t("archivePage.searchPlaceholder"));

    await act(async () => { searchInput().props.onChangeText("不存在的关键词"); });
    expect(textOf(renderer)).toContain(t("boardShell.emptyFiltered"));
    await press(renderer, t("filters.clearAll"), "button");
    expect(textOf(renderer)).toContain(doneTask.title);

    await pressTab(renderer, t("archive.tabTrash"));
    await act(async () => { searchInput().props.onChangeText("不存在的回收站项"); });
    expect(textOf(renderer)).toContain(t("boardShell.emptyFiltered"));
    await press(renderer, t("filters.clearAll"), "button");
    expect(textOf(renderer)).toContain(trashed.title);

    await act(async () => renderer.unmount());
  });
});
