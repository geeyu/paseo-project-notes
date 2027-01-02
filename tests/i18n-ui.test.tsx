import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import { bindTranslator, createTranslator, lookup } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import { BOOT_RESOURCES } from "../client/boot-translations";
import { noteContext, notesDeferred } from "../shared/composer";
import { notePromptKey, promptKey } from "../client/deferred-state";
import { serverCheck } from "../client/composer-send";
import type { DeferredView } from "../shared/deferred-rpc";

// Use the real views and RPC schemas; only the Paseo host primitives and transport are replaced.
const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: any) => Promise<unknown>>(),
  calls: [] as { method: string; input: any }[], copies: [] as string[], toasts: [] as string[], refresh: vi.fn(),
}));
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 1120, height: 760 }),
}));
vi.mock("@getpaseo/plugin/client", () => {
  const cache = new Map<string, unknown>();
  return {
    useWorkspace: () => null,
    usePaseo: () => ({ agents: { ref: () => ({ refresh: host.refresh }) } }),
    useRpc: (contract: PluginRpcContract) => {
      if (!cache.has(contract.name)) cache.set(contract.name, async (input: unknown) => {
        const parsed = await contract.input.parseAsync(input);
        host.calls.push({ method: contract.name, input: parsed });
        const handler = host.handlers.get(contract.name);
        if (!handler) throw new Error(`Unexpected RPC ${contract.name}`);
        return contract.output.parseAsync(await handler(parsed));
      });
      return cache.get(contract.name);
    },
  };
});
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const { createElement: h } = await import("react");
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? h("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  const FlatList = ({ data, renderItem, ListEmptyComponent, ...props }: any) => h("FlatList", props, data.length ? data.map((item: any, index: number) => h("Row", { key: index }, renderItem({ item, index }))) : ListEmptyComponent);
  return { Icon: "Icon", Modal, FlatList, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async (text: string) => { host.copies.push(text); }, useToast: () => ({ show: (message: string) => host.toasts.push(message) }) };
});
vi.mock("../client/web", () => ({
  useComposerDraft: () => null,
}));
vi.mock("../client/motion", () => ({ Breathe: ({ children }: { children: unknown }) => children, Flash: () => null, useChangeCount: () => 0 }));

// These imports deliberately happen before beforeEach binds English, catching frozen translated constants.
const { NotesSurface } = await import("../client/board");
const { WideSheet } = await import("../client/wide-sheet");
const { PromptPicker } = await import("../client/composer");
const { LaunchDialog } = await import("../client/launch");
const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#222222"])) } as never;
const props = { theme, host: { id: "i18n-host", label: "English host" }, layout: { compact: false, platform: "web" as const } };
const project = { id: "prj_i18n", name: "用户项目", path: "/repo/i18n", kind: "git" };
const note: BoardItem = { id: "3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", projectId: project.id, revision: 1, kind: "task", title: "用户原始标题", body: "用户原始正文", status: "todo", priority: "normal", pinned: false, createdAt: "2026-10-01", updatedAt: "2026-10-01", deletedAt: null };
const prompt = { ...note, kind: "prompt" as const, title: "Review plan", body: "请检查 {{项目}} 的实现", projectName: project.name };
let renderer: ReactTestRenderer | undefined, client: QueryClient;
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const texts = () => renderer!.root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((child): child is string => typeof child === "string");
const buttons = () => renderer!.root.findAll(node => is(node, "Pressable")).map(node => node.props.accessibilityLabel);
const advance = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const press = (label: string) => act(async () => renderer!.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === label).props.onPress());
const fill = (label: string, value: string) => act(async () => renderer!.root.find(node => is(node, "TextInput") && node.props.accessibilityLabel === label).props.onChangeText(value));
async function mount(element: ReactNode) {
  client = new QueryClient();
  await act(async () => { renderer = create(createElement(QueryClientProvider, { client }, element)); });
  await advance();
}

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  vi.useFakeTimers();
  bindTranslator(createTranslator("en", BUILTIN_CATALOGS.en));
  host.handlers.clear(); host.calls.length = 0; host.copies.length = 0; host.toasts.length = 0;
  host.refresh.mockResolvedValue({ agent: { id: "agent-i18n", provider: "example-provider", status: "running", activeTurn: { turnId: "turn-i18n" }, pendingPermissions: [], archivedAt: null } });
  host.handlers.set("project-notes.dashboard", async () => ({ projects: [project], boards: [{ projectId: project.id, revision: 1, items: [note] }] }));
  host.handlers.set("project-notes.taxonomy.read", async () => ({ revision: 1, pools: [{ id: project.id, name: project.name, color: "blue", order: 0, createdAt: "2026-09-22T00:00:00.000Z", repoIds: [] }], filters: [] }));
  host.handlers.set("project-notes.composer.search", async () => ({ items: [prompt], unavailable: 0, truncated: false }));
  host.handlers.set("project-notes.composer.capabilities", async () => ({ steerableProviders: [], slashSteerableProviders: [] }));
  host.handlers.set("project-notes.deferred.list", async () => []);
  host.handlers.set("project-notes.launch-options", async () => ({ projects: [project], project, providers: [{ id: "claude", label: "Claude", status: "ready", error: null, models: [{ id: "default", label: "Default model", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null }], modes: [], defaultModeId: null }], agents: [] }));
});
afterEach(async () => {
  await act(async () => renderer?.unmount()); renderer = undefined; client?.clear();
  bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
  vi.useRealTimers();
});

describe("English views", () => {
  it("renders board actions and editor labels in English while preserving user content", async () => {
    await mount(createElement(NotesSurface, props));
    expect(buttons()).toEqual(expect.arrayContaining([
      "Outline", "Board", "Inbox", "Designs", "Spaces",
      "List", "New session",
      "New task", "More actions", "All projects 1",
      "Requirement", "Bug", "Chore", "Important", "Include subtasks",
    ]));
    expect(buttons()).not.toContain("用户原始标题: Move to In progress");
    expect(buttons()).not.toContain("Project settings");
    expect(texts()).toContain("用户原始标题");
    expect(texts()).toContain("To do");
    await press("New task");
    expect(buttons()).toContain("Create");
    expect(buttons()).toContain("Create and start");
    expect(texts()).toEqual(expect.arrayContaining(["Body"]));
    expect(renderer!.root.findAll(node => node.props.role === "dialog" && node.props["aria-label"] === "New task").length).toBeGreaterThan(0);
  });

  it("selects an English prompt action and copies user-written variables verbatim", async () => {
    await mount(createElement(PromptPicker, props));
    expect(texts()).toContain("Prompt library");
    expect(texts()).toContain("用户项目 · 1 variable");
    await press("Choose prompt: Review plan");
    expect(texts()).toContain("Review plan");
    const copy = () => renderer!.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "Copy to clipboard");
    expect(copy().props.disabled).toBe(true);
    await fill("Variable: 项目", "示例应用");
    expect(copy().props.disabled).toBe(false);
    await press("Copy to clipboard");
    expect(host.copies).toEqual(["请检查 示例应用 的实现"]);
    expect(host.toasts).toEqual(["Copied. Paste into the composer to keep editing."]);
  });

  it("explains interruption and the wait option in English before any prompt is sent", async () => {
    await mount(createElement(PromptPicker, { ...props, agentId: "agent-i18n" }));
    await press("Choose prompt: Review plan");
    await fill("Variable: 项目", "示例应用");
    await press("Send to current agent");
    expect(buttons()).toEqual(expect.arrayContaining(["Interrupt and send", "Send when this turn ends", "Cancel send"]));
    expect(texts().join("\n")).toContain("interrupt");
    expect(host.calls.some(call => call.method === "project-notes.deferred.send")).toBe(false);
    // The kit takes translated message nouns up to SEND_NOUN_LIMIT (80) code units.
    const input = { agentId: "agent-i18n", text: "Prompt", messageId: "message-i18n", what: "prompt" };
    expect(notesDeferred.send.input.safeParse(input).success).toBe(true);
    expect(notesDeferred.send.input.safeParse({ ...input, what: "Eingabeaufforderung" }).success).toBe(true);
    const tooLong = notesDeferred.send.input.safeParse({ ...input, what: "x".repeat(81) });
    expect(tooLong.success).toBe(false);
    if (!tooLong.success) expect(tooLong.error.issues.map(issue => issue.path)).toEqual([["what"]]);
  });

  it("renders the execution Agent picker in the language bound after the module loaded", async () => {
    host.handlers.set("project-notes.workflows.read", async () => ({ revision: 1, config: { version: 1, space: { mode: "per-task", isolation: "local", concurrent: 1, title: "" }, roles: {}, skills: { roots: [], default: [] }, workflows: { default: "direct", items: {} }, templates: { task: "", syncNote: "", analyze: "" } }, defaults: null, issues: [] }));
    host.handlers.set("project-notes.orchestrate", async (input: { launchId: string }) => ({ launchId: input.launchId, stage: "started", workspaceId: "wks_1", agentId: "agent-new", error: null, replayed: false }));
    await mount(createElement(LaunchDialog, { ...props, item: note, open: true, onOpenChange: vi.fn() }));
    expect(renderer!.root.find(node => is(node, "Modal")).props.title).toBe("Choose execution Agent");
    expect(texts()).toEqual(expect.arrayContaining(["Execution Agent", "Default (follow Paseo)", "Start directly", "Design first", "Cancel", "Start task"]));
    await press("Start task");
    await advance();
    expect(host.calls.find(call => call.method === "project-notes.orchestrate")!.input).toMatchObject({ itemId: note.id, projectId: note.projectId });
  });

  it("sends a custom language with a long prompt noun as the confirmation's message name", async () => {
    const translator = createTranslator("de", [{ composer: { prompt: "Eingabeaufforderung" }, kitSend: { message: "Nachricht" } }, ...BUILTIN_CATALOGS.en]);
    bindTranslator(translator);
    host.refresh.mockResolvedValue({ agent: { id: "agent-i18n", provider: "example-provider", status: "idle", pendingPermissions: [], archivedAt: null } });
    host.handlers.set("project-notes.deferred.send", async input => ({ status: "sent", view: { messageId: input.messageId, agentId: input.agentId, key: input.key, source: input.source, preview: input.text, createdAt: Date.now(), at: Date.now(), state: "sent", note: "" } }));
    await mount(createElement(PromptPicker, { ...props, agentId: "agent-i18n" }));
    await press("Choose prompt: Review plan");
    await fill("Variable: 项目", "示例应用");
    await press("Send to current agent");
    await advance();
    const sends = host.calls.filter(call => call.method === "project-notes.deferred.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]!.input).toHaveProperty("what", "Eingabeaufforderung");
    expect(translator.t("composer.prompt")).toBe("Eingabeaufforderung");
    expect(host.toasts).toContain("Prompt sent");
    expect(texts()).toContain("Prompt sent.");
  });

  it("keeps a queued prompt locked across Chinese, English and a reordered custom provenance message", async () => {
    const body = "请检查 示例应用 的实现";
    bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
    const legacyKey = promptKey(noteContext(prompt, body));
    expect(notePromptKey(prompt, body)).toBe(legacyKey);
    const queued: DeferredView[] = [];
    host.handlers.set("project-notes.deferred.list", async () => queued);
    host.handlers.set("project-notes.deferred.enqueue", async input => {
      const view: DeferredView = { messageId: input.messageId, agentId: input.agentId, key: input.key, source: input.source, preview: input.text, createdAt: Date.now(), at: Date.now(), state: "queued", note: "" };
      queued.push(view);
      return view;
    });
    await mount(createElement(PromptPicker, { ...props, agentId: "agent-i18n" }));
    await press("选择指令：Review plan");
    await fill("变量：项目", "示例应用");
    await press("发送给当前 Agent");
    await press("等这一轮结束再发");
    await advance();
    expect(queued[0]!.key).toBe(legacyKey);
    await act(async () => renderer?.unmount()); renderer = undefined; client.clear();

    for (const language of ["en", "ko"]) {
      const layers = language === "ko" ? [{ composer: { noteContext: "{{body}}\n{{title}}\n출처 #{{id}}" } }, ...BUILTIN_CATALOGS.en] : BUILTIN_CATALOGS.en;
      bindTranslator(createTranslator(language, layers));
      expect(promptKey(noteContext(prompt, body))).not.toBe(legacyKey);
      expect(notePromptKey(prompt, body)).toBe(legacyKey);
      await mount(createElement(PromptPicker, { ...props, agentId: "agent-i18n" }));
      await press("Choose prompt: Review plan");
      await fill("Variable: 项目", "示例应用");
      expect(buttons()).toContain("Queued");
      expect(buttons()).not.toContain("Send to current agent");
      await act(async () => renderer?.unmount()); renderer = undefined; client.clear();
    }
    expect(host.calls.filter(call => call.method === "project-notes.deferred.enqueue")).toHaveLength(1);
    const confirmed = serverCheck({ text: "Original sent text", messageId: "message-i18n", key: legacyKey }, { status: "confirm", plan: { label: "Send anyway", note: "Needs approval", confirm: "Send?" }, consent: { interrupt: false, approvals: [] } });
    expect(confirmed).toMatchObject({ key: legacyKey, text: "Original sent text", messageId: "message-i18n" });
  });

  it("synchronizes bilingual boot/designGallery/vNext keys and displays truthful English done toast", async () => {
    // 1. BOOT_RESOURCES & canonical catalogs stay 100% aligned for subtask & 3-state design copy.
    expect(BOOT_RESOURCES.en.boot.subtaskCreatedRoot).toBe("Task created and linked: {{title}}");
    expect(BOOT_RESOURCES["zh-CN"].boot.subtaskCreatedRoot).toBe("已创建并绑定任务：{{title}}");
    expect(BOOT_RESOURCES.en.boot.subtaskCreateFailed).toBe("Could not create task: {{error}}");
    expect(BOOT_RESOURCES["zh-CN"].boot.subtaskCreateFailed).toBe("创建任务失败：{{error}}");
    expect(BOOT_RESOURCES.en.vNext.confirmDowngradeDelivered).toBe("This design is already confirmed. Revert its status?");
    expect(BOOT_RESOURCES["zh-CN"].vNext.confirmDowngradeDelivered).toBe("该设计稿已定版，确认退回？");
    expect(lookup(BUILTIN_CATALOGS.en[0]!, "designGallery.archivedReadOnlyHint")).toBe("Archived designs are read-only. Turn off Archive below to change status.");
    expect(lookup(BUILTIN_CATALOGS["zh-CN"][0]!, "designGallery.archivedReadOnlyHint")).toBe("已归档为只读，请先关闭下方归档开关再修改状态");
    expect(lookup(BUILTIN_CATALOGS.en[0]!, "lifecycle.archivedToast")).toBeUndefined();
    expect(lookup(BUILTIN_CATALOGS["zh-CN"][0]!, "lifecycle.archivedToast")).toBeUndefined();

    // 2. Marking a task done on the English board displays truthful "Moved to Done" instead of lying about archived sessions.
    host.handlers.set("project-notes.write", async (input: { projectId: string; operation: { id: string; fields: Partial<BoardItem> } }) => {
      const updated: BoardItem = { ...note, ...input.operation.fields, revision: note.revision + 1 };
      return { board: { projectId: input.projectId, revision: 2, items: [updated] }, item: updated, itemId: updated.id, replayed: false };
    });
    await mount(createElement(NotesSurface, props));
    await press("用户原始标题");
    await advance();
    await press("Change status: To do");
    const doneTab = renderer!.root.find(node => is(node, "Pressable") && node.props.accessibilityRole === "tab" && node.props.accessibilityLabel === "Done");
    await act(async () => doneTab.props.onPress());
    await advance();
    await advance();
    expect(host.toasts).toContain("Moved to Done");
    expect(host.toasts.some(msg => msg.toLowerCase().includes("archived"))).toBe(false);
  });

  it("synchronizes quick.delete, composer.allTags, boot subtask hints, and cockpit spinoff partial-fail keys across zh-CN/en", async () => {
    const enCat = BUILTIN_CATALOGS.en[0]!;
    const zhCat = BUILTIN_CATALOGS["zh-CN"][0]!;
    const pairs: Array<[string, string, string]> = [
      ["quick.delete", "移出一键发送", "Remove from one-tap"],
      ["composer.allTags", "全部标签", "All tags"],
      ["boot.subtaskParentHint", "父级：{{title}}", "Parent: {{title}}"],
      ["boot.subtaskSwitchHint", "切换任务", "Switch task"],
      ["cockpit.spinoffDesignLinkPartialFail", "任务已创建，但部分关联设计稿同步失败", "Task created, but some linked designs failed to sync"],
    ];
    for (const [id, expectedZh, expectedEn] of pairs) {
      expect(lookup(zhCat, id)).toBe(expectedZh);
      expect(lookup(enCat, id)).toBe(expectedEn);
      expect(expectedEn).not.toMatch(/[一-鿿]/);
    }
    expect(BOOT_RESOURCES.en.boot.subtaskParentHint).toBe("Parent: {{title}}");
    expect(BOOT_RESOURCES["zh-CN"].boot.subtaskParentHint).toBe("父级：{{title}}");
    expect(BOOT_RESOURCES.en.boot.subtaskSwitchHint).toBe("Switch task");
    expect(BOOT_RESOURCES["zh-CN"].boot.subtaskSwitchHint).toBe("切换任务");

    // PromptPicker renders the localized English "All tags" chip when prompts carry tags.
    host.handlers.set("project-notes.composer.search", async () => ({
      items: [{ ...prompt, tags: ["review"] }],
      unavailable: 0,
      truncated: false,
    }));
    await mount(createElement(PromptPicker, { ...props, host: { id: "i18n-tags-host", label: "English host" } }));
    expect(texts()).toContain("All tags");
    expect(texts()).toContain("#review");
  });
});
