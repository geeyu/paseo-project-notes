import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { DesignVersionNode } from "../shared/canvas/design";
import { getArtboardSource, saveArtboardContent } from "../shared/canvas/rpc";
import type { DesignLibraryEntryView } from "../shared/report";
import canvasEn from "../client/canvas/locales/en.json";
import canvasZh from "../client/canvas/locales/zh-CN.json";
import { buildInkOutline, buildInkSvgPath, getSvgPathFromStroke, INK_PALETTE } from "../client/canvas/presentation-ink";
import { createCanvasHistory } from "../client/canvas/canvas-history";
import { bindCanvasInteractions, createCanvasFloatingControls, type ActiveCanvasMode } from "../client/canvas/canvas-interactions";
import { PROTOCOL_MARK } from "../shared/canvas/runtime-protocol";
import { shouldConfirmMarkDone } from "../client/queries/use-task-mutations";
import { buildSpinoffDraft } from "../client/task-create-sheet";
import { designStatusBadge } from "../client/design";
import { formatDesignPill } from "../client/chat-footer/design-pill";
import { designLifecycleLabel } from "../client/native-hooks/cockpit-bridge";
import { starterArtboardHtml } from "../server/canvas/guide";
import { KEY_SCOPE_PRIORITY, registerKeyScope, resetKeyScopes } from "../client/platform/key-scope";
import { queryKeys } from "../client/queries/keys";

const host = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; input: unknown }>,
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  mount: null as null | { api: unknown; embedded?: boolean },
  sends: [] as string[],
  copied: [] as string[],
  copyFail: false,
  openFail: false,
  toasts: [] as Array<{ message: string; variant?: string }>,
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ScrollView: "ScrollView", ActivityIndicator: "ActivityIndicator", SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView",
  Platform: { OS: "web" }, StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 1440, height: 900 }),
}));
vi.mock("../client/canvas/canvas", () => ({
  mountCanvas: (options: { api: unknown }) => {
    host.mount = options;
    return { destroy: () => undefined, setTheme: () => undefined, setAgentStatus: () => undefined };
  },
}));
vi.mock("../client/canvas/files", () => ({ canPickFiles: true, pickZip: async () => null, downloadZipBase64: () => true }));
vi.mock("../client/canvas/mobile", () => ({ MobileCanvasPanel: () => null }));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  ScrollView: "ScrollView",
  Modal: Object.assign(
    ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? createElement("View", null, children) : null),
    { Content: ({ children }: { children?: ReactNode }) => createElement("View", null, children) },
  ),
  copyText: async (text: string) => {
    if (host.copyFail) throw new Error("clipboard denied");
    host.copied.push(text);
  },
  useToast: () => ({ show: (message: string, options?: { variant?: string }) => { host.toasts.push({ message, ...(options?.variant ? { variant: options.variant } : {}) }); }, error: () => undefined }),
}));
vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: async () => {
    if (host.openFail) throw new Error("open failed");
  },
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    host.calls.push({ name: contract.name, input });
    const parsed = await contract.input.parseAsync(input);
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed));
  },
  usePaseo: () => ({ agents: { list: async () => ({ entries: [] }), ref: () => ({ send: async (text: string) => { host.sends.push(text); } }) } }),
  useAgent: () => ({ status: "idle" }),
}));

const { DesignCanvasView } = await import("../client/design-canvas-view-impl");
const { DesignCardMenu } = await import("../client/design-gallery-dialogs");
const { DesktopEditContentModal } = await import("../client/canvas/desktop-modals");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#111111"])) } as never;
const entry: DesignLibraryEntryView = {
  key: "note-00000000-0000-4000-8000-000000000001", slug: "project-ui", title: "项目插件设计稿", commit: "abc1234",
  createdAt: "2026-12-19T00:00:00.000Z", archived: false, artboards: ["概念关系图", "端到端主线"], artboardRefs: [], live: true,
  agentId: "agent-design", workspaceId: "wks_1",
};
const stages = [
  { id: "concept", title: "01 概念与边界", kind: "concept", order: 0 },
  { id: "flow", title: "03 完整流程", kind: "flow", order: 1 },
];
const artboardsMeta = [
  { id: "concept-map", title: "概念关系图", file: "concept-map.html", width: 1440, stageId: "concept", group: "01 概念与边界" },
  { id: "main-flow", title: "端到端主线", file: "main-flow.html", width: 1440, stageId: "flow", group: "03 完整流程" },
];
const reportMeta = {
  id: "r-verify-1", title: "实现还原验收报告", kind: "verify", format: "markdown", file: "reports/verify.md",
  createdBy: "agent", createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z",
};
const workflowBase = {
  version: 1, state: "approved", activeBaseline: "v1.1", workingVersion: "v1.1", pendingChanges: [],
  baselines: [
    { version: "v1.0", commit: "aaaaaaa1111111111111111111111111111111111", approvedAt: "2026-12-18T00:00:00.000Z", changes: [], syncedAgentIds: [] },
    { version: "v1.1", commit: "bbbbbbb2222222222222222222222222222222222", approvedAt: "2026-12-19T00:00:00.000Z", note: "补充异常分支", changes: [{ artboardId: "main-flow", kind: "modified", summary: "补充异常分支" }], syncedAgentIds: [] },
  ],
  decisions: [
    { id: "d-aaaa", title: "首屏默认落点", blocking: true, options: [{ id: "overview", label: "总览优先", recommended: true }, { id: "first", label: "第一张画板" }], status: "open", createdAt: "2026-12-19T00:00:00.000Z" },
  ],
  updatedAt: "2026-12-19T00:00:00.000Z",
};
const artboardView = (meta: typeof artboardsMeta[number]) => ({ ...meta, html: "<main></main>", image: null, error: null, version: "v1", source: "s1" });
const makeView = (overrides: Record<string, unknown> = {}) => ({
  slug: entry.slug, directory: "/tmp/design/project-ui", version: "v1", error: null, commentsError: null, tweakValues: {},
  manifest: { version: 1, title: "项目插件设计稿", kind: "prototype", overview: { goal: "把设计稿流转打通", inScope: ["桌面三栏工作台"] }, stages, artboards: artboardsMeta },
  stages, workflow: workflowBase, reports: [reportMeta],
  artboards: artboardsMeta.map(artboardView),
  comments: [{ id: "c-aaaa", number: 1, body: "按钮太小", status: "pending", createdAt: 1, anchor: { artboardId: "main-flow", dcId: "btn", path: "body > button", tag: "button", text: "按钮", html: "<button>", rect: { x: 0, y: 0, width: 10, height: 10 } } }],
  devAgents: [{ agentId: "agent-dev", title: "开发页", status: "idle", syncedVersion: "v1.0" }],
  ...overrides,
});

const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const labels = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
const allText = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const press = async (renderer: ReactTestRenderer, label: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { target.props.onPress(); });
};
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 60 && !check(); i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}
function canvasElement(client: QueryClient, entryValue: DesignLibraryEntryView = entry, extra: Record<string, unknown> = {}): ReactNode {
  return createElement(QueryClientProvider, { client },
    createElement(DesignCanvasView, { theme, entry: entryValue, openAgent: () => undefined, ...extra } as never)) as ReactNode;
}
async function mount(entryOverride: Partial<DesignLibraryEntryView> = {}, extra: Record<string, unknown> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const renderer = await act(async () => create(canvasElement(client, { ...entry, ...entryOverride }, extra) as never, { createNodeMock: () => ({}) }));
  await waitFor(() => renderer.root.findAll(node => is(node, "Text") && String(node.props.children ?? "").includes("设计目标与范围")).length > 0);
  return renderer;
}

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);
beforeEach(() => {
  host.calls.length = 0;
  host.handlers.clear();
  host.mount = null;
  host.sends.length = 0;
  host.copied.length = 0;
  host.copyFail = false;
  host.openFail = false;
  host.toasts.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.canvas.get_design_version", async () => ({ version: "v1" }));
  (globalThis as Record<string, unknown>).__paseoCanvasChunkV1 = {
    mountCanvas: (options: { api: unknown; embedded?: boolean; embeddedWorkspace?: boolean }) => {
      host.mount = options;
      return { destroy: () => undefined, setTheme: () => undefined, setAgentStatus: () => undefined };
    },
  };
});

describe("desktop three-column design workspace", () => {
  it("switches overview, whiteboard and report, reads a historical baseline read-only and resolves decisions in the drawer", async () => {
    const live = makeView();
    host.handlers.set("project-notes.canvas.get_design", async input => {
      const request = input as { baselineVersion?: string };
      if (request.baselineVersion === "v1.0") {
        return makeView({ workflow: { ...workflowBase, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", baselines: workflowBase.baselines.slice(0, 1), decisions: [] }, reports: [] });
      }
      return live;
    });
    host.handlers.set("project-notes.canvas.get_report", async () => ({
      meta: reportMeta, markdown: "# 验收结论\n\n- 首屏已对齐",
    }));
    host.handlers.set("project-notes.canvas.resolve_decision", async input => {
      const request = input as { decisionId: string; chosenOptionId: string | null };
      const resolved = { ...workflowBase.decisions[0]!, status: "resolved", chosenOptionId: request.chosenOptionId };
      return { decision: resolved, workflow: { ...workflowBase, decisions: [resolved] } };
    });
    const renderer = await mount();
    // Approved + needsDevSync lands on the overview; 2D whiteboard iframes are NOT mounted while off-stage.
    expect(host.mount).toBeNull();
    expect(allText(renderer)).toContain("设计目标与范围");
    expect(allText(renderer)).toContain("目标说明".slice(0, 2));
    expect(allText(renderer)).toContain("把设计稿流转打通");

    // Sidebar focuses on overview & artboard catalog (no duplicate whiteboard/present mode buttons).
    const sidebar = renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.width === 268)[0]!;
    const sidebarLabels = sidebar.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
    expect(sidebarLabels).not.toContain("全部画板（白板鸟瞰）");
    expect(sidebarLabels).not.toContain("演讲模式（逐页连播）");
    // Topbar mode segment switches to the whiteboard: canvas mounts on demand with redundant polling disabled.
    await press(renderer, "白板");
    expect(host.mount).not.toBeNull();
    expect(allText(renderer)).not.toContain("设计目标与范围");
    expect(labels(renderer)).toContain("概念关系图");
    expect(labels(renderer)).toContain("实现还原验收报告");

    // Attached report opens in the centred reader.
    await press(renderer, "实现还原验收报告");
    await waitFor(() => allText(renderer).includes("首屏已对齐"));
    expect(allText(renderer)).toContain("验收结论");

    // Back to overview; version selector reads the historical snapshot read-only.
    await press(renderer, "00 总览与决策");
    expect(allText(renderer)).toContain("设计目标与范围");
    await press(renderer, "版本切换");
    await press(renderer, "查看版本 v1.0");
    await waitFor(() => allText(renderer).includes("正在预览版本 v1.0 · 只读"));
    expect(host.calls.some(call => call.name === "project-notes.canvas.get_design" && (call.input as { baselineVersion?: string }).baselineVersion === "v1.0")).toBe(true);
    await press(renderer, "返回实时编辑");
    expect(allText(renderer)).not.toContain("正在预览版本 v1.0 · 只读");

    // Right review panel: decision tab resolves one decision.
    await press(renderer, "评审面板");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["批注", "决策", "版本树"]));
    expect(labels(renderer)).not.toContain("样式");
    await press(renderer, "决策");
    expect(allText(renderer)).toContain("首屏默认落点");
    const option = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "第一张画板")[0]!;
    await act(async () => { option.props.onPress(); });
    await press(renderer, "拍板此决定");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.resolve_decision"));
    const decisionCall = host.calls.find(call => call.name === "project-notes.canvas.resolve_decision")!;
    expect(decisionCall.input).toMatchObject({ decisionId: "d-aaaa", chosenOptionId: "first" });

    // Legacy start-revision ("发起修订") is removed from the 3-state More menu; approved designs return via "退回草稿".
    host.handlers.set("project-notes.design-library.update-meta", async (input) => ({
      key: entry.key,
      slug: entry.slug,
      ...(input as object),
    }));
    await press(renderer, "更多操作");
    expect(labels(renderer)).not.toContain("发起修订");
    await press(renderer, "退回草稿");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.design-library.update-meta" && (call.input as { lifecycleState?: string }).lifecycleState === "drafting"));
    await act(async () => renderer.unmount());
  });

  it("drives the primary sync action and confirms syncing the new baseline to development", async () => {
    host.handlers.set("project-notes.canvas.get_design", async () => makeView());
    host.handlers.set("project-notes.canvas.sync_revision_to_dev", async input => {
      const request = input as { baselineVersion: string };
      const workflow = { ...workflowBase, baselines: [workflowBase.baselines[0]!, { ...workflowBase.baselines[1]!, syncedAgentIds: ["agent-dev"] }] };
      expect(request.baselineVersion).toBe("v1.1");
      return { syncedAgentId: "agent-dev", sentMessagePreview: "补充异常分支", workflow };
    });
    const renderer = await mount();
    expect(labels(renderer)).toContain("同步给开发");
    await press(renderer, "同步给开发");
    expect(allText(renderer)).toContain("将 v1.1 变更同步给开发");
    await press(renderer, "发送给开发");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.sync_revision_to_dev"));
    await waitFor(() => allText(renderer).includes("已同步给开发"));
    await act(async () => renderer.unmount());
  });

  it("shows 确认设计 for an in-review design and locks the baseline through approve", async () => {
    const reviewView = makeView({ workflow: { ...workflowBase, state: "in_review", activeBaseline: null, workingVersion: "v1.0", baselines: [], decisions: [] }, devAgents: [] });
    host.handlers.set("project-notes.canvas.get_design", async () => reviewView);
    host.handlers.set("project-notes.canvas.handoff_design", async () => ({ prompt: "按设计实现" }));
    host.handlers.set("project-notes.canvas.approve_design", async input => {
      expect(input).toMatchObject({ slug: entry.slug });
      return {
        workflow: { ...workflowBase, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", baselines: [workflowBase.baselines[0]!], decisions: [] },
        baseline: workflowBase.baselines[0]!, snapshotCommit: workflowBase.baselines[0]!.commit,
      };
    });
    const renderer = await mount();
    expect(allText(renderer)).toContain("待确认");
    await press(renderer, "确认设计");
    expect(allText(renderer)).toContain("确认并定版 v1.0");
    await press(renderer, "确认");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.approve_design"));
    await waitFor(() => allText(renderer).includes("已定版为主版本 v1.0"));
    await act(async () => renderer.unmount());
  });

  it("keeps decision and approve actions usable for a live design with no agent", async () => {
    const reviewView = makeView({ workflow: { ...workflowBase, state: "in_review", activeBaseline: null, workingVersion: "v1.0", baselines: [], decisions: [] }, devAgents: [] });
    host.handlers.set("project-notes.canvas.get_design", async () => reviewView);
    host.handlers.set("project-notes.canvas.approve_design", async input => {
      expect(input).toMatchObject({ slug: entry.slug });
      return {
        workflow: { ...workflowBase, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", baselines: [workflowBase.baselines[0]!], decisions: [] },
        baseline: workflowBase.baselines[0]!, snapshotCommit: workflowBase.baselines[0]!.commit,
      };
    });
    const renderer = await mount({ agentId: null });
    expect(allText(renderer)).not.toContain("已归档");
    await press(renderer, "确认设计");
    expect(allText(renderer)).toContain("确认并定版 v1.0");
    await press(renderer, "确认");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.approve_design"));
    await waitFor(() => allText(renderer).includes("已定版为主版本 v1.0"));
    await act(async () => renderer.unmount());
  });

  it("places the top-bar close button at the far right and embeds the canvas without its own picker", async () => {
    host.handlers.set("project-notes.canvas.get_design", async () => makeView({ workflow: { ...workflowBase, state: "in_review", activeBaseline: null, workingVersion: "v1.0", baselines: [], decisions: [] }, devAgents: [] }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onClose = vi.fn();
    const renderer = await act(async () => create(createElement(QueryClientProvider, { client },
      createElement(DesignCanvasView, { theme, entry, onClose } as never)) as never, { createNodeMock: () => ({}) }));
    await waitFor(() => allText(renderer).includes("设计目标与范围"));
    expect(host.mount).toBeNull();
    await press(renderer, "白板");
    expect(host.mount?.embedded).toBe(true);
    expect((host.mount as { embeddedWorkspace?: boolean; pollMs?: number } | null)?.embeddedWorkspace).toBe(true);
    expect((host.mount as { embeddedWorkspace?: boolean; pollMs?: number } | null)?.pollMs).toBe(0);
    const bar = renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.minHeight === 50)[0]!;
    expect(bar.props.style).toMatchObject({ minHeight: 50, paddingHorizontal: 14 });
    const barLabels = bar.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
    expect(barLabels).not.toContain("快速跳转 (⌘K)");
    expect(barLabels).not.toContain("设计体检");
    expect(barLabels.at(-1)).toBe("关闭");
    expect(barLabels.indexOf(barLabels.at(-1)!)).toBeGreaterThan(barLabels.length - 1 - 1);
    expect(barLabels.indexOf("关闭")).toBeGreaterThan(barLabels.indexOf("确认设计"));
    expect(bar.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.height === 18).length).toBeGreaterThan(0);
    await press(renderer, "关闭");
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });

  it("polls the cheap design version and refetches the full design only when the version changes", async () => {
    vi.useFakeTimers();
    try {
      let remoteVersion = "v1";
      let designCalls = 0, versionCalls = 0;
      host.handlers.set("project-notes.canvas.get_design", async () => { designCalls += 1; return makeView({ version: remoteVersion }); });
      host.handlers.set("project-notes.canvas.get_design_version", async () => { versionCalls += 1; return { version: remoteVersion }; });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      let renderer!: ReactTestRenderer;
      await act(async () => { renderer = create(canvasElement(client) as never, { createNodeMock: () => ({}) }); });
      const flush = async () => { for (let i = 0; i < 20; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(10); }); };
      await flush();
      // Mount must not fire a redundant get_design_version concurrently with initial get_design at t=0.
      expect(designCalls).toBe(1);
      expect(versionCalls).toBe(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
      await flush();
      expect(versionCalls).toBeGreaterThanOrEqual(1);
      expect(designCalls).toBe(1);
      remoteVersion = "v2";
      await act(async () => { await vi.advanceTimersByTimeAsync(4_100); });
      await flush();
      expect(designCalls).toBe(2);
      expect(allText(renderer)).toContain("设计目标与范围");
      await act(async () => renderer.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it("drives the interactive review panel: locate, resolve, delete and send pending comments to AI", async () => {
    const live = makeView({
      comments: [
        { id: "c-aaaa", number: 1, body: "按钮太小", status: "pending", createdAt: 1, anchor: { artboardId: "main-flow", dcId: "btn", path: "body > button", tag: "button", text: "按钮", html: "<button>", rect: { x: 0, y: 0, width: 10, height: 10 } } },
        { id: "c-bbbb", number: 2, body: "间距偏大", status: "resolved", createdAt: 2, anchor: { artboardId: "concept-map", dcId: "gap", path: "body > main", tag: "main", text: "", html: "<main>", rect: { x: 0, y: 0, width: 10, height: 10 } } },
      ],
    });
    host.handlers.set("project-notes.canvas.get_design", async () => live);
    host.handlers.set("project-notes.canvas.update_comment", async input => {
      const request = input as { id: string; status: string };
      return { comment: { ...live.comments[0]!, id: request.id, status: request.status } };
    });
    host.handlers.set("project-notes.canvas.delete_comment", async () => ({}));
    host.handlers.set("project-notes.canvas.mark_comments_sent", async () => ({}));
    const renderer = await mount();
    await press(renderer, "评审面板");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["待处理", "全部", "定位到画板（批注 #1）", "标为已解决", "删除"]));
    // Filter defaults to open comments; resolved one only appears under "全部".
    expect(allText(renderer)).toContain("按钮太小");
    expect(allText(renderer)).not.toContain("间距偏大");
    await press(renderer, "全部");
    expect(allText(renderer)).toContain("间距偏大");
    // Opening a comment jumps to its artboard stage.
    await press(renderer, "定位到画板（批注 #1）");
    expect(allText(renderer)).not.toContain("设计目标与范围");
    // Bottom footer sends the pending comments to the agent and marks them sent first (before deleting).
    await waitFor(() => renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "发送 1 条待处理批注给 AI")[0]?.props.disabled === false);
    await press(renderer, "发送 1 条待处理批注给 AI");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.mark_comments_sent"));
    expect(host.sends[0]).toContain("按钮太小");
    expect(host.calls.find(call => call.name === "project-notes.canvas.mark_comments_sent")!.input).toMatchObject({ ids: ["c-aaaa"] });
    // Resolve, then delete, both hit the canvas RPCs without triggering a full get_design storm that resurrects deleted comments.
    const getDesignCountBefore = host.calls.filter(call => call.name === "project-notes.canvas.get_design").length;
    await press(renderer, "标为已解决");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.update_comment"));
    expect(host.calls.find(call => call.name === "project-notes.canvas.update_comment")!.input).toMatchObject({ id: "c-aaaa", status: "resolved" });
    // Delete requires inline 2-step confirmation (no modal) before invoking delete_comment.
    await press(renderer, "删除");
    expect(host.calls.some(call => call.name === "project-notes.canvas.delete_comment")).toBe(false);
    expect(labels(renderer)).toContain("确认删除");
    await press(renderer, "取消");
    expect(labels(renderer)).not.toContain("确认删除");
    await press(renderer, "删除");
    await press(renderer, "确认删除");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.delete_comment"));
    expect(host.calls.filter(call => call.name === "project-notes.canvas.get_design").length).toBe(getDesignCountBefore);
    await act(async () => renderer.unmount());
  });

  it("exposes tweak controls in the review panel and saves changed values", async () => {
    const base = makeView();
    const live = {
      ...base,
      manifest: {
        ...base.manifest,
        tweaks: [
          { id: "accent", label: "主色", type: "color", var: "--accent", default: "#111111" },
          { id: "density", label: "密度", type: "range", var: "--density", min: 0, max: 10, step: 1, default: 4 },
          { id: "radius", label: "圆角", type: "select", var: "--radius", options: [{ label: "小", value: "4px" }, { label: "大", value: "12px" }], default: "4px" },
        ],
      },
    };
    host.handlers.set("project-notes.canvas.get_design", async () => live);
    host.handlers.set("project-notes.canvas.save_tweaks", async input => {
      const request = input as { values: Record<string, unknown> };
      return { values: request.values, versions: {} };
    });
    const renderer = await mount();
    await press(renderer, "评审面板");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["批注", "决策", "版本树", "样式"]));
    await press(renderer, "样式");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["圆角: 小", "圆角: 大", "密度 +", "密度 -"]));
    await press(renderer, "圆角: 大");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.save_tweaks"));
    expect(host.calls.find(call => call.name === "project-notes.canvas.save_tweaks")!.input).toMatchObject({ values: { radius: "12px" } });
    await act(async () => renderer.unmount());
  });

  it("closes only the confirm card on Escape key scope or backdrop press", async () => {
    const reviewView = makeView({ workflow: { ...workflowBase, state: "in_review", activeBaseline: null, workingVersion: "v1.0", baselines: [], decisions: [] }, devAgents: [] });
    host.handlers.set("project-notes.canvas.get_design", async () => reviewView);
    const listeners = new Map<string, (event: { key?: string; preventDefault(): void; stopPropagation(): void }) => void>();
    const previousWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: never) => void) => { if (type === "keydown") listeners.set(type, handler as never); },
      removeEventListener: (type: string) => { listeners.delete(type); },
    };
    resetKeyScopes();
    try {
      const renderer = await mount();
      await press(renderer, "确认设计");
      expect(allText(renderer)).toContain("确认并定版 v1.0");
      // Backdrop press dismisses the card.
      const backdrop = renderer.root.find(node => node.props?.testID === "confirm-backdrop");
      await act(async () => { backdrop.props.onPress(); });
      expect(allText(renderer)).not.toContain("确认并定版 v1.0");
      // Escape at CONFIRM key-scope priority dismisses only the card and stops propagation.
      await press(renderer, "确认设计");
      const handler = listeners.get("keydown");
      expect(handler).toBeDefined();
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      await act(async () => { handler!({ key: "Escape", preventDefault, stopPropagation }); });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(stopPropagation).toHaveBeenCalledTimes(1);
      expect(allText(renderer)).not.toContain("确认并定版 v1.0");
      expect(allText(renderer)).toContain("设计目标与范围");
      await act(async () => renderer.unmount());
    } finally {
      resetKeyScopes();
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = previousWindow;
    }
  });

  it("resets the workspace state when switching to another design", async () => {
    host.handlers.set("project-notes.canvas.get_design", async input => {
      const request = input as { slug: string; baselineVersion?: string };
      if (request.slug === "other-ui") return makeView({ slug: "other-ui" });
      if (request.baselineVersion === "v1.0") {
        return makeView({ workflow: { ...workflowBase, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", baselines: workflowBase.baselines.slice(0, 1), decisions: [] }, reports: [] });
      }
      return makeView();
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderer = await act(async () => create(canvasElement(client) as never, { createNodeMock: () => ({}) }));
    await waitFor(() => allText(renderer).includes("把设计稿流转打通"));
    await press(renderer, "版本切换");
    await press(renderer, "查看版本 v1.0");
    await waitFor(() => allText(renderer).includes("正在预览版本 v1.0 · 只读"));
    expect(host.calls.some(call => call.name === "project-notes.canvas.get_design" && typeof call.input === "object" && call.input !== null && "baselineVersion" in call.input && call.input.baselineVersion === "v1.0")).toBe(true);

    const nextEntry: DesignLibraryEntryView = { ...entry, key: "note-00000000-0000-4000-8000-000000000002", slug: "other-ui", title: "另一个设计" };
    await act(async () => { renderer.update(canvasElement(client, nextEntry) as never); });
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.get_design" && typeof call.input === "object" && call.input !== null && "slug" in call.input && call.input.slug === "other-ui"));
    await waitFor(() => !allText(renderer).includes("正在预览版本 v1.0 · 只读"));
    expect(host.calls.some(call => {
      if (call.name !== "project-notes.canvas.get_design" || typeof call.input !== "object" || call.input === null) return false;
      return "slug" in call.input && call.input.slug === "other-ui" && "baselineVersion" in call.input && call.input.baselineVersion === "v1.0";
    })).toBe(false);
    await act(async () => renderer.unmount());
  });

  it("shares directly from the top bar, copies the full link to clipboard, toasts, and renders the notice without clipping", async () => {
    const shareUrl = `http://100.64.0.10:18788/s/${"a".repeat(32)}/`;
    host.handlers.set("project-notes.canvas.get_design", async () => makeView());
    host.handlers.set("project-notes.canvas.publish_design", async () => ({ id: "exp-1", url: shareUrl, title: "项目插件设计稿", artboards: [] }));
    const renderer = await mount();
    await press(renderer, "外发只读");
    await waitFor(() => host.copied.length > 0);
    expect(host.copied).toEqual([shareUrl]);
    expect(host.toasts.at(-1)).toEqual({ message: "分享链接已复制到剪贴板", variant: "success" });
    const noticeText = renderer.root.findAll(node => is(node, "Text") && String(node.props.children ?? "").includes(shareUrl))[0]!;
    expect(noticeText.props.numberOfLines).toBeUndefined();
    expect(labels(renderer)).toEqual(expect.arrayContaining(["复制链接", "打开"]));
    await act(async () => renderer.unmount());
  });

  it("does not re-focus or remount the canvas when submitting a comment or when a background version poll arrives", async () => {
    const focusCalls: string[] = [];
    let mountCount = 0;
    let destroyCount = 0;
    let remoteVersion = "v1";
    const createdComment = {
      id: "c-new1",
      number: 2,
      body: "二级页按钮字号再大一点",
      status: "pending" as const,
      createdAt: 2,
      anchor: { artboardId: "main-flow", dcId: "sub-btn", path: "body > button", tag: "button", text: "确定", html: "<button>", rect: { x: 12, y: 34, width: 80, height: 32 } },
    };
    const baseView = makeView();
    let serverView = baseView;
    host.handlers.set("project-notes.canvas.get_design", async () => serverView);
    host.handlers.set("project-notes.canvas.get_design_version", async () => ({ version: remoteVersion }));
    host.handlers.set("project-notes.canvas.add_comment", async () => {
      remoteVersion = "v2";
      serverView = makeView({ version: "v2", comments: [...baseView.comments, createdComment] });
      return { comment: createdComment };
    });
    (globalThis as Record<string, unknown>).__paseoCanvasChunkV1 = {
      mountCanvas: (options: { api: unknown; embedded?: boolean; embeddedWorkspace?: boolean }) => {
        mountCount += 1;
        host.mount = options;
        return {
          destroy: () => { destroyCount += 1; },
          setTheme: () => undefined,
          setAgentStatus: () => undefined,
          focusBoard: (artboardId: string) => { focusCalls.push(artboardId); },
          syncComments: () => undefined,
        };
      },
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderer = await act(async () => create(canvasElement(client) as never, { createNodeMock: () => ({}) }));
    await waitFor(() => allText(renderer).includes("把设计稿流转打通"));

    // Select an artboard -> focuses once
    await press(renderer, "端到端主线");
    await waitFor(() => focusCalls.length === 1);
    expect(focusCalls).toEqual(["main-flow"]);

    // Submit a comment via canvas API -> updates drawer cache in-place, never re-focuses or remounts
    const canvasApi = (host.mount as { api: { addComment(slug: string, body: string, anchor: typeof createdComment.anchor): Promise<unknown> } }).api;
    await act(async () => {
      await canvasApi.addComment(entry.slug, createdComment.body, createdComment.anchor);
    });
    // Simulate background version poll returning v2 and refetching get_design
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["project-notes", "canvas-design", "default", `pn:key:${entry.key}`, entry.slug] });
    });
    await waitFor(() => {
      const cached = client.getQueryData<{ version?: string; comments?: Array<{ id: string }> }>(["project-notes", "canvas-design", "default", `pn:key:${entry.key}`, entry.slug]);
      return cached?.version === "v2" && Boolean(cached.comments?.some(c => c.id === "c-new1"));
    });

    expect(focusCalls).toEqual(["main-flow"]);
    expect(mountCount).toBe(1);
    expect(destroyCount).toBe(0);
    await act(async () => renderer.unmount());
  });

  it("collapses single-page stages into one clean row without duplicate badges, hides empty reports, and toggles fullscreen", async () => {
    const singleStages = [
      { id: "s1", title: "01 业务流程图与全角色交互", kind: "flow", order: 0 },
      { id: "s2", title: "02 系统架构图", kind: "concept", order: 1 },
    ];
    const mixedArtboards = [
      { id: "a1", title: "01 业务流程图与全角色交互", file: "a1.html", width: 1440, stageId: "s1", group: "01 业务流程图与全角色交互" },
      { id: "a2", title: "总架构图", file: "a2.html", width: 1440, stageId: "s2", group: "02 系统架构图" },
      { id: "a3", title: "隔离边界图", file: "a3.html", width: 1440, stageId: "s2", group: "02 系统架构图" },
    ];
    host.handlers.set("project-notes.canvas.get_design", async () => makeView({
      stages: singleStages,
      artboards: mixedArtboards.map(artboardView),
      manifest: { version: 1, title: "完整系统设计", kind: "prototype", overview: { goal: "清晰目录", inScope: [] }, stages: singleStages, artboards: mixedArtboards },
      reports: [],
      workflow: {
        ...workflowBase,
        state: "in_review",
        pendingChanges: [
          { artboardId: "a1", stageId: "s1", kind: "modified", summary: "更新流程" },
          { artboardId: "a2", stageId: "s2", kind: "modified", summary: "更新架构" },
        ],
      },
    }));
    const onToggleFullscreen = vi.fn();
    const onClose = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderer = await act(async () => create(canvasElement(client, entry, { fullscreen: false, onToggleFullscreen, onClose }) as never, { createNodeMock: () => ({}) }));
    await waitFor(() => allText(renderer).includes("清晰目录"));
    expect(allText(renderer)).toContain("清晰目录");
    // Switch to whiteboard so overview stage cards are not counted alongside sidebar rows.
    await press(renderer, "白板");

    // Single-artboard stage s1 renders only ONE clickable row (never duplicate stage + artboard rows) and one 改 badge.
    const s1Buttons = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "01 业务流程图与全角色交互");
    expect(s1Buttons).toHaveLength(1);
    const modBadges = renderer.root.findAll(node => is(node, "Text") && node.props.children === "改");
    expect(modBadges).toHaveLength(2); // one for a1, one for a2 (none duplicated on stage headers)

    // Multi-artboard stage s2 keeps its group header plus its two child rows.
    expect(labels(renderer)).toEqual(expect.arrayContaining(["02 系统架构图", "总架构图", "隔离边界图"]));
    // Empty reports section is hidden instead of rendering "内附报告（0）".
    expect(allText(renderer)).not.toContain("内附报告（0）");

    // Top bar shows Fullscreen toggle before Close, and Close stays the last button.
    const bar = renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.minHeight === 50)[0]!;
    const barLabels = bar.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
    expect(barLabels.slice(-2)).toEqual(["全屏", "关闭"]);
    await press(renderer, "全屏");
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);

    await act(async () => { renderer.update(canvasElement(client, entry, { fullscreen: true, onToggleFullscreen, onClose }) as never); });
    const barAfter = renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.minHeight === 50)[0]!;
    expect(barAfter.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? "")).slice(-2)).toEqual(["退出全屏", "关闭"]);
    await act(async () => renderer.unmount());
  });

  it("elevates top-bar dropdowns above the stage, dismisses on outside press, and switches to continuous presentation mode", async () => {
    host.handlers.set("project-notes.canvas.get_design", async () => makeView());
    const renderer = await mount();

    // Top bar sits on an elevated stacking layer so dropdowns never clip behind the toolbar or notice bar.
    const bar = renderer.root.findAll(node => is(node, "View") && (node.props.style as Record<string, unknown> | undefined)?.minHeight === 50)[0]!;
    expect((bar.props.style as Record<string, unknown>).zIndex).toBeGreaterThanOrEqual(50);

    // Opening the version dropdown mounts the click-away backdrop and clicking it closes the menu.
    await press(renderer, "版本切换");
    expect(renderer.root.findAll(node => node.props?.testID === "baseline-dropdown")).toHaveLength(1);
    const backdrop = renderer.root.find(node => node.props?.testID === "topbar-menu-backdrop");
    await act(async () => { backdrop.props.onPress(); });
    expect(renderer.root.findAll(node => node.props?.testID === "baseline-dropdown")).toHaveLength(0);

    // Opening the More menu houses low-frequency quick jump, design check, refresh and export actions cleanly.
    await press(renderer, "更多操作");
    const moreMenu = renderer.root.find(node => node.props?.testID === "more-dropdown");
    const moreLabels = moreMenu.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
    expect(moreLabels).toContain("快速跳转 (⌘K)");
    expect(moreLabels).toContain("设计体检");
    expect(moreLabels).toContain("刷新");
    expect(moreLabels).toContain("导出 zip");
    await act(async () => { renderer.root.find(node => node.props?.testID === "topbar-menu-backdrop").props.onPress(); });

    // Collapsing the left catalog displays the compact vertical icon & chapter rail without duplicate mode shortcuts.
    await press(renderer, "收起目录");
    const rail = renderer.root.find(node => node.props?.testID === "collapsed-catalog-rail");
    const railLabels = rail.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
    expect(railLabels).not.toContain("演讲模式（逐页连播）");
    expect(railLabels).not.toContain("全部画板（白板鸟瞰）");
    await press(renderer, "展开目录");

    // Switching to Presentation Mode renders every artboard sequentially as cards, exposes in-place 交互/批注 toggle, and allows jumping to canvas annotation.
    await press(renderer, "演讲");
    expect(renderer.root.findAll(node => node.props?.testID === "present-card-concept-map")).toHaveLength(1);
    expect(renderer.root.findAll(node => node.props?.testID === "present-card-main-flow")).toHaveLength(1);
    expect(labels(renderer)).toEqual(expect.arrayContaining(["交互", "批注"]));
    expect(allText(renderer)).toContain("按住 ⌘/Ctrl 点击或框选直接批注");
    expect(allText(renderer)).toContain("01 / 02");
    expect(allText(renderer)).toContain("02 / 02");
    await press(renderer, "去画布批注：端到端主线");
    expect(renderer.root.findAll(node => node.props?.testID === "present-card-main-flow")).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("shows resolved comment resolutions, groups revision rounds in 版本树, and previews auto-captured revision snapshots", async () => {
    const rev1Id = "r-20261222-101500-abcd";
    const resolvedComments = [
      {
        id: "c-res1",
        number: 1,
        body: "状态机里补上退款中节点",
        status: "resolved" as const,
        createdAt: Date.parse("2026-12-22T09:00:00.000Z"),
        resolvedAt: Date.parse("2026-12-22T09:10:00.000Z"),
        resolution: "已在主流程图中补充「退款中」节点及超时回滚连线",
        anchor: { artboardId: "main-flow", dcId: "flow-node", path: "body > main", tag: "rect", text: "状态机", html: "<rect>", rect: { x: 0, y: 0, width: 100, height: 40 } },
      },
      {
        id: "c-res2",
        number: 2,
        body: "接口卡片里补全错误码表",
        status: "resolved" as const,
        createdAt: Date.parse("2026-12-22T10:00:00.000Z"),
        resolvedAt: Date.parse("2026-12-22T10:15:00.000Z"),
        resolution: "已新增 403/409 错误码对照表并标注幂等语义",
        anchor: { artboardId: "concept-map", dcId: "err-card", path: "body > main", tag: "div", text: "错误码", html: "<div>", rect: { x: 0, y: 0, width: 100, height: 40 } },
      },
    ];
    const revisions = [
      {
        id: rev1Id,
        createdAt: "2026-12-22T10:15:00.000Z",
        commit: "1234567890ab",
        trigger: "resolve" as const,
        commentNumbers: [2],
        summary: "已新增 403/409 错误码对照表并标注幂等语义",
      },
    ];
    host.handlers.set("project-notes.canvas.get_design", async input => {
      const request = input as { baselineVersion?: string };
      if (request.baselineVersion === rev1Id) {
        return makeView({
          workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [] },
          comments: resolvedComments,
          revisions,
          artboards: [{ ...artboardView(artboardsMeta[0]!), title: "快照旧版概念图" }],
        });
      }
      return makeView({
        workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [] },
        comments: resolvedComments,
        revisions,
      });
    });

    const renderer = await mount();
    await press(renderer, "评审面板");
    // Styles (tweaks) tab is hidden when no tweaks are declared.
    expect(labels(renderer)).not.toContain("样式");
    // Switch comments filter to 已解决 and verify resolution text renders.
    await press(renderer, "已解决");
    expect(allText(renderer)).toContain("✓ 改动结果");
    expect(allText(renderer)).toContain("已新增 403/409 错误码对照表并标注幂等语义");
    expect(allText(renderer)).toContain("已在主流程图中补充「退款中」节点及超时回滚连线");

    // Switch to 版本树 tab and verify legacy revision rounds stay collapsed by default until toggled open.
    await press(renderer, "版本树");
    expect(allText(renderer)).toContain("旧修订轮次（2 轮）");
    expect(allText(renderer)).not.toContain("第 2 轮修订");
    const revisionsToggle = renderer.root.find(node => node.props?.testID === "history-revisions-toggle");
    await act(async () => { revisionsToggle.props.onPress(); });
    expect(allText(renderer)).toContain("第 2 轮修订");
    expect(allText(renderer)).toContain("第 1 轮修订");

    // Clicking 查看当时版本 loads the revision snapshot read-only in presentation mode.
    await press(renderer, "第 2 轮修订 · 查看当时版本");
    await waitFor(() => host.calls.some(call => call.name === "project-notes.canvas.get_design" && (call.input as { baselineVersion?: string }).baselineVersion === rev1Id));
    await waitFor(() => allText(renderer).includes("快照旧版概念图"));
    expect(allText(renderer)).toContain("正在查看第 2 轮修订快照");
    await press(renderer, "返回实时编辑");
    expect(allText(renderer)).not.toContain("正在查看第 2 轮修订快照");
    await act(async () => renderer.unmount());
  });

  it("destroys the 2D whiteboard when switching away to overview, present, report or baseline and remounts on return", async () => {
    let mounts = 0;
    let destroys = 0;
    let lastPollMs: number | undefined;
    host.handlers.set("project-notes.canvas.get_design", async input => {
      const request = input as { baselineVersion?: string };
      if (request.baselineVersion === "v1.0") {
        return makeView({ workflow: { ...workflowBase, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", baselines: workflowBase.baselines.slice(0, 1), decisions: [] }, reports: [] });
      }
      return makeView();
    });
    host.handlers.set("project-notes.canvas.get_report", async () => ({ meta: reportMeta, markdown: "# 报告" }));
    (globalThis as Record<string, unknown>).__paseoCanvasChunkV1 = {
      mountCanvas: (options: { api: unknown; pollMs?: number }) => {
        mounts += 1;
        lastPollMs = options.pollMs;
        host.mount = options;
        return {
          destroy: () => { destroys += 1; },
          setTheme: () => undefined,
          setAgentStatus: () => undefined,
          syncDesign: () => undefined,
        };
      },
    };
    const renderer = await mount();
    // Initial landing on overview mounts 0 whiteboards.
    expect(mounts).toBe(0);
    expect(destroys).toBe(0);

    // Entering whiteboard mounts once with redundant polling disabled (pollMs = 0).
    await press(renderer, "白板");
    expect(mounts).toBe(1);
    expect(destroys).toBe(0);
    expect(lastPollMs).toBe(0);

    // Switching to presentation mode keeps the 2D whiteboard mounted (hidden via display:none) for 0ms instant switching.
    await press(renderer, "演讲");
    expect(destroys).toBe(0);

    // Returning to whiteboard reuses the warm instance without remounting iframes.
    await press(renderer, "白板");
    expect(mounts).toBe(1);
    expect(destroys).toBe(0);

    // Opening a historical release keeps the warm whiteboard mounted until unmount/slug switch.
    await press(renderer, "版本切换");
    await press(renderer, "查看版本 v1.0");
    expect(destroys).toBe(0);

    // Returning to working version reuses the whiteboard without remounting.
    await press(renderer, "返回实时编辑");
    expect(mounts).toBe(1);

    // Switching to a report keeps it warm; unmounting destroys it cleanly once.
    await press(renderer, "实现还原验收报告");
    expect(destroys).toBe(0);
    await act(async () => renderer.unmount());
    expect(destroys).toBe(1);
  });

  it("renders DesktopConfirmCard visibly over the full workspace even in Demo mode", async () => {
    const reviewView = makeView({
      workflow: { ...workflowBase, state: "in_review", activeBaseline: null, workingVersion: "v1.0", baselines: [], decisions: [] },
      devAgents: [],
    });
    host.handlers.set("project-notes.canvas.get_design", async () => reviewView);
    const renderer = await mount();

    // Enter Demo mode (hides the sidebar+stage container via display:none).
    await press(renderer, "演示");
    expect(renderer.root.findAll(node => node.props?.testID === "desktop-demo-stage")).toHaveLength(1);

    // Trigger Confirm design from the top bar while in Demo mode.
    await press(renderer, "确认设计");
    const confirmOverlay = renderer.root.find(node => node.props?.testID === "desktop-confirm-overlay");
    expect((confirmOverlay.props.style as Record<string, unknown>).zIndex).toBeGreaterThanOrEqual(130);
    expect(allText(renderer)).toContain("确认并定版 v1.0");

    // Verify confirm overlay is NOT inside any `display: "none"` ancestor.
    let parent = confirmOverlay.parent;
    while (parent) {
      const style = parent.props?.style as Record<string, unknown> | undefined;
      expect(style?.display).not.toBe("none");
      parent = parent.parent;
    }
    await act(async () => renderer.unmount());
  });

  it("closes DesktopDrawer on Escape before closing the outer MODAL scope, and layers CommandPalette above DiagramLightbox", async () => {
    host.handlers.set("project-notes.canvas.get_design", async () => makeView());
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const previousWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        if (type === "keydown") listeners.set(type, handler);
      },
      removeEventListener: (type: string) => { listeners.delete(type); },
    };
    resetKeyScopes();
    const modalClose = vi.fn();
    const unregisterModal = registerKeyScope(KEY_SCOPE_PRIORITY.MODAL, (event) => {
      if (event.key !== "Escape") return false;
      modalClose();
      return true;
    });
    try {
      const renderer = await mount();
      // Open Review Drawer and press Escape: Drawer (PRESENT=40) must consume Escape before outer MODAL (30).
      await press(renderer, "评审面板");
      expect(labels(renderer)).toContain("收起抽屉");

      const dispatchEsc = async () => {
        const handler = listeners.get("keydown")!;
        const preventDefault = vi.fn();
        const stopPropagation = vi.fn();
        await act(async () => { handler({ key: "Escape", preventDefault, stopPropagation }); });
      };

      await dispatchEsc();
      expect(labels(renderer)).not.toContain("收起抽屉");
      expect(modalClose).not.toHaveBeenCalled();

      // Open CommandPalette via More -> Quick jump and verify zIndex >= 140 (above DiagramLightbox's 120).
      await press(renderer, "更多操作");
      await press(renderer, "快速跳转 (⌘K)");
      const palette = renderer.root.find(node => node.props?.testID === "command-palette");
      expect((palette.props.style as Record<string, unknown>).zIndex).toBeGreaterThanOrEqual(140);

      // Escape closes CommandPalette first without closing the outer modal.
      await dispatchEsc();
      expect(renderer.root.findAll(node => node.props?.testID === "command-palette")).toHaveLength(0);
      expect(modalClose).not.toHaveBeenCalled();

      // Next Escape (with no drawer/palette open) reaches outer MODAL.
      await dispatchEsc();
      expect(modalClose).toHaveBeenCalledTimes(1);

      await act(async () => renderer.unmount());
    } finally {
      unregisterModal();
      resetKeyScopes();
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = previousWindow;
    }
  });

  it("shows error toasts on clipboard failures and reflects actionBusy in Share opacity and comment buttons", async () => {
    const shareUrl = `http://100.64.0.10:18788/s/${"b".repeat(32)}/`;
    let resolveDelete!: () => void;
    host.handlers.set("project-notes.canvas.get_design", async () => makeView());
    host.handlers.set("project-notes.canvas.publish_design", async () => ({ id: "exp-2", url: shareUrl, title: "项目插件设计稿", artboards: [] }));
    host.handlers.set("project-notes.canvas.delete_comment", () => new Promise<Record<string, never>>((resolve) => {
      resolveDelete = () => resolve({});
    }));

    const renderer = await mount();

    // Publish first so copy link button renders in the notice bar, then fail clipboard on copyUrl.
    await press(renderer, "外发只读");
    await waitFor(() => labels(renderer).includes("复制链接"));
    host.copyFail = true;
    await press(renderer, "复制链接");
    await waitFor(() => host.toasts.some(item => item.variant === "error" && item.message === "复制链接失败。"));

    // Fail clipboard on copySummary inside the Review Drawer.
    await press(renderer, "评审面板");
    const copySummaryBtn = renderer.root.find(node => node.props?.testID === "drawer-copy-summary");
    await act(async () => { await copySummaryBtn.props.onPress(); });
    await waitFor(() => host.toasts.some(item => item.variant === "error" && item.message === "复制评审摘要失败。"));

    // Trigger in-flight comment deletion -> Share button dims (opacity 0.5) & comment action buttons disable.
    await press(renderer, "删除");
    await press(renderer, "确认删除");
    await waitFor(() => {
      const shareBtn = renderer.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "外发只读");
      return shareBtn.props.disabled === true;
    });
    const shareBtn = renderer.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "外发只读");
    const shareStyle = typeof shareBtn.props.style === "function" ? shareBtn.props.style({ pressed: false }) : shareBtn.props.style;
    expect(shareStyle.opacity).toBe(0.5);
    const resolveBtn = renderer.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "标为已解决");
    expect(resolveBtn.props.disabled).toBe(true);

    await act(async () => { resolveDelete(); });
    await waitFor(() => {
      const nextShare = renderer.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "外发只读");
      return nextShare.props.disabled === false;
    });
    await act(async () => renderer.unmount());
  });

  it("exits Compare mode on Escape at PRESENT priority before closing the outer MODAL scope", async () => {
    host.handlers.set("project-notes.canvas.get_design", async input => {
      const request = input as { baselineVersion?: string };
      if (request.baselineVersion === "v1.0") {
        return makeView({ workflow: { ...workflowBase, activeBaseline: "v1.0", workingVersion: "v1.0" } });
      }
      return makeView();
    });
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const previousWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        if (type === "keydown") listeners.set(type, handler);
      },
      removeEventListener: (type: string) => { listeners.delete(type); },
    };
    resetKeyScopes();
    const modalClose = vi.fn();
    const unregisterModal = registerKeyScope(KEY_SCOPE_PRIORITY.MODAL, (event) => {
      if (event.key !== "Escape") return false;
      modalClose();
      return true;
    });
    try {
      const renderer = await mount();
      await press(renderer, "版本切换");
      await press(renderer, "与 v1.0 对比");
      await waitFor(() => renderer.root.findAll(node => node.props?.testID === "desktop-compare-stage").length === 1);

      const dispatchEsc = async () => {
        const handler = listeners.get("keydown")!;
        await act(async () => { handler({ key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() }); });
      };

      await dispatchEsc();
      expect(renderer.root.findAll(node => node.props?.testID === "desktop-compare-stage")).toHaveLength(0);
      expect(modalClose).not.toHaveBeenCalled();

      // Subsequent Escape with Compare closed reaches the outer MODAL scope.
      await dispatchEsc();
      expect(modalClose).toHaveBeenCalledTimes(1);
      await act(async () => renderer.unmount());
    } finally {
      unregisterModal();
      resetKeyScopes();
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = previousWindow;
    }
  });

  it("closes DiagramLightbox when running a Cmd+K CommandPalette action over it and toasts on openShareUrl fallback", async () => {
    const shareUrl = `http://100.64.0.10:18788/s/${"c".repeat(32)}/`;
    host.handlers.set("project-notes.canvas.get_design", async () => makeView());
    host.handlers.set("project-notes.canvas.publish_design", async () => ({ id: "exp-3", url: shareUrl, title: "项目插件设计稿", artboards: [] }));
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const previousWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        if (type === "keydown") listeners.set(type, handler);
      },
      removeEventListener: (type: string) => { listeners.delete(type); },
    };
    resetKeyScopes();
    try {
      const renderer = await mount();

      // Enter Presentation mode and open DiagramLightbox on the first artboard.
      await press(renderer, "演讲");
      const lightboxBtn = renderer.root.find(node => node.props?.testID === "present-lightbox-concept-map");
      await act(async () => { lightboxBtn.props.onPress(); });
      expect(renderer.root.findAll(node => node.props?.testID === "diagram-lightbox")).toHaveLength(1);

      // Open CommandPalette via Cmd+K while DiagramLightbox is open.
      const handler = listeners.get("keydown")!;
      await act(async () => {
        handler({ key: "k", metaKey: true, ctrlKey: false, altKey: false, preventDefault: vi.fn(), stopPropagation: vi.fn() });
      });
      expect(renderer.root.findAll(node => node.props?.testID === "command-palette")).toHaveLength(1);

      // Execute a CommandPalette action (toggle review drawer) -> DiagramLightbox MUST close so the drawer is visible!
      const drawerCmd = renderer.root.find(node => node.props?.testID === "command-item-act-drawer");
      await act(async () => { drawerCmd.props.onPress(); });
      expect(renderer.root.findAll(node => node.props?.testID === "diagram-lightbox")).toHaveLength(0);
      expect(labels(renderer)).toContain("收起抽屉");

      // Verify openShareUrl fallback toast when openExternalUrl fails.
      await press(renderer, "外发只读");
      await waitFor(() => labels(renderer).includes("打开"));
      host.toasts.length = 0;
      host.openFail = true;
      await press(renderer, "打开");
      await waitFor(() => host.toasts.some(item => item.variant === "success" && item.message === "分享链接已复制到剪贴板"));

      host.toasts.length = 0;
      host.copyFail = true;
      await press(renderer, "打开");
      await waitFor(() => host.toasts.some(item => item.variant === "error" && item.message === "复制链接失败。"));

      await act(async () => renderer.unmount());
    } finally {
      resetKeyScopes();
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = previousWindow;
    }
  });

  it("renders the version & fork tree in 版本树, executes save/fork/switch/setPrimary, and compares any two versions", async () => {
    const versionNodes: DesignVersionNode[] = [
      { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaaaaa", approved: false, note: "初版", createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbbbbb", approved: true, note: "评审定稿", createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2-alt", label: "v2-alt", parentId: "v1", branch: "alt-card", snapshotRef: "versions/v2-alt", fingerprint: "ccccccc", approved: false, note: "卡片方案B", createdAt: "2026-12-19T12:00:00.000Z", createdBy: "user" as const },
    ];
    let currentWorkflow = {
      ...workflowBase,
      versions: versionNodes,
      currentVersionId: "v2",
      primaryVersionId: "v2",
    };
    host.handlers.set("project-notes.canvas.get_design", async (input) => {
      const req = input as { versionId?: string; baselineVersion?: string };
      if (req.versionId === "v1") return makeView({ workflow: currentWorkflow, artboards: [{ ...artboardView(artboardsMeta[0]!), title: "V1 概念图" }] });
      if (req.versionId === "v2-alt") return makeView({ workflow: currentWorkflow, artboards: [{ ...artboardView(artboardsMeta[0]!), title: "方案B 概念图" }] });
      return makeView({ workflow: currentWorkflow });
    });
    host.handlers.set("project-notes.canvas.save_version", async (input) => {
      const req = input as { note?: string };
      const saved = { id: "v3", label: "v3", parentId: "v2", branch: "main", snapshotRef: "versions/v3", fingerprint: "ddddddd", approved: false, note: req.note, createdAt: "2026-12-20T10:00:00.000Z", createdBy: "user" as const };
      currentWorkflow = { ...currentWorkflow, versions: [...currentWorkflow.versions, saved], currentVersionId: "v3" };
      return { versionNode: saved, workflow: currentWorkflow };
    });
    host.handlers.set("project-notes.canvas.fork_version", async (input) => {
      const req = input as { fromVersionId?: string; branch: string };
      const forked = { id: "v2-compact", label: "v2-compact", parentId: req.fromVersionId ?? "v1", branch: req.branch, snapshotRef: "versions/v2-compact", fingerprint: "eeeeeee", approved: false, createdAt: "2026-12-20T11:00:00.000Z", createdBy: "user" as const };
      currentWorkflow = { ...currentWorkflow, versions: [...currentWorkflow.versions, forked], currentVersionId: "v2-compact" };
      return { versionNode: forked, workflow: currentWorkflow };
    });
    host.handlers.set("project-notes.canvas.switch_version", async (input) => {
      const req = input as { versionId: string };
      const active = currentWorkflow.versions.find(v => v.id === req.versionId)!;
      currentWorkflow = { ...currentWorkflow, currentVersionId: active.id };
      return { activeVersion: active, autoSavedVersion: null, workflow: currentWorkflow };
    });
    host.handlers.set("project-notes.canvas.set_primary_version", async (input) => {
      const req = input as { versionId: string };
      currentWorkflow = { ...currentWorkflow, primaryVersionId: req.versionId };
      return { primaryVersionId: req.versionId, workflow: currentWorkflow };
    });

    const renderer = await mount();
    await press(renderer, "评审面板");
    await press(renderer, "版本树");

    expect(allText(renderer)).toContain("版本与分叉树（3）");
    expect(allText(renderer)).toContain("alt-card");
    expect(allText(renderer)).toContain("↳");

    // Save a new version node
    const saveOpen = renderer.root.find(node => node.props?.testID === "version-save-open");
    await act(async () => { saveOpen.props.onPress(); });
    const noteInput = renderer.root.find(node => node.props?.testID === "version-save-note-input");
    await act(async () => { noteInput.props.onChangeText("补充空态"); });
    const saveSubmit = renderer.root.find(node => node.props?.testID === "version-save-submit");
    await act(async () => { saveSubmit.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.save_version"));
    expect(host.calls.find(c => c.name === "project-notes.canvas.save_version")!.input).toMatchObject({ note: "补充空态" });

    // Fork from v1
    const forkBtn = renderer.root.find(node => node.props?.testID === "version-fork-v1");
    await act(async () => { forkBtn.props.onPress(); });
    const forkInput = renderer.root.find(node => node.props?.testID === "version-fork-input-v1");
    await act(async () => { forkInput.props.onChangeText("compact-exp"); });
    const forkSubmit = renderer.root.find(node => node.props?.testID === "version-fork-submit-v1");
    await act(async () => { forkSubmit.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.fork_version"));
    expect(host.calls.find(c => c.name === "project-notes.canvas.fork_version")!.input).toMatchObject({ fromVersionId: "v1", branch: "compact-exp" });

    // Switch to v1 and set v2-alt as primary
    const switchBtn = renderer.root.find(node => node.props?.testID === "version-switch-v1");
    await act(async () => { switchBtn.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.switch_version"));
    const primaryBtn = renderer.root.find(node => node.props?.testID === "version-set-primary-v2-alt");
    await act(async () => { primaryBtn.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.set_primary_version"));

    // Arbitrary 2-version compare: compare v1 (left) against v2-alt (right) via versionId!
    const compareBtn = renderer.root.find(node => node.props?.testID === "version-compare-v1");
    await act(async () => { compareBtn.props.onPress(); });
    await waitFor(() => renderer.root.findAll(node => node.props?.testID === "desktop-compare-stage").length === 1);
    const rightPicker = renderer.root.find(node => node.props?.testID === "compare-right-picker");
    await act(async () => { rightPicker.props.onPress(); });
    const rightAlt = renderer.root.find(node => node.props?.testID === "compare-right-option-v2-alt");
    await act(async () => { rightAlt.props.onPress(); });
    await waitFor(() =>
      host.calls.some(c => c.name === "project-notes.canvas.get_design" && (c.input as { versionId?: string }).versionId === "v1")
      && host.calls.some(c => c.name === "project-notes.canvas.get_design" && (c.input as { versionId?: string }).versionId === "v2-alt"),
    );
    await act(async () => renderer.unmount());
  });

  it("adds a manual artboard from the sidebar and manages project/task links from overview", async () => {
    let artboards = [...artboardsMeta];
    host.handlers.set("project-notes.canvas.get_design", async () => makeView({
      artboards: artboards.map(artboardView),
      manifest: { version: 1, title: "项目插件设计稿", kind: "prototype", overview: { goal: "把设计稿流转打通", inScope: [] }, stages, artboards },
    }));
    host.handlers.set("project-notes.canvas.add_manual_artboard", async (input) => {
      const req = input as { title: string; layout?: "flow" | "diagram" | "fixed" };
      const added = { id: "manual-board", title: req.title, file: "manual-board.html", width: 1200, layout: req.layout ?? "diagram" };
      artboards = [...artboards, added as never];
      return { artboard: added, version: "v2" };
    });
    host.handlers.set("project-notes.taxonomy.read", async () => ({
      version: 1,
      revision: 1,
      pools: [{ id: "pool-core", name: "核心体验", color: "blue", order: 0, createdAt: "" }],
      filters: [],
    }));
    const taskAId = "00000000-0000-4000-8000-00000000000a";
    const taskBId = "00000000-0000-4000-8000-00000000000b";
    host.handlers.set("project-notes.dashboard", async () => ({
      unchanged: false,
      boards: [{
        projectId: "prj_x",
        revision: 1,
        items: [
          { id: taskAId, projectId: "prj_x", kind: "task", title: "需求任务 A", body: "", status: "doing", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "pool-core", repoId: null, workType: "requirement", completedAt: null, revision: 1, createdAt: "2026-12-20T00:00:00.000Z", updatedAt: "2026-12-20T00:00:00.000Z", deletedAt: null },
          { id: taskBId, projectId: "prj_x", kind: "task", title: "需求任务 B", body: "", status: "todo", priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: "pool-core", repoId: null, workType: "requirement", completedAt: null, revision: 1, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null },
        ],
      }],
    }));
    host.handlers.set("project-notes.design-library.update-meta", async (input) => ({
      key: entry.key,
      slug: entry.slug,
      ...(input as object),
    }));

    const renderer = await mount();

    // 1. Overview metadata card + 管理关联 modal
    expect(allText(renderer)).toContain("所属项目与关联任务");
    const editLinksBtn = renderer.root.find(node => node.props?.testID === "overview-edit-links-btn");
    await act(async () => { editLinksBtn.props.onPress(); });
    await waitFor(() =>
      renderer.root.findAll(node => node.props?.testID === "meta-links-pool-pool-core").length === 1
      && renderer.root.findAll(node => node.props?.testID === `meta-links-task-${taskAId}`).length === 1,
    );
    const poolBtn = renderer.root.find(node => node.props?.testID === "meta-links-pool-pool-core");
    await act(async () => { poolBtn.props.onPress(); });
    const taskABtn = renderer.root.find(node => node.props?.testID === `meta-links-task-${taskAId}`);
    const taskBBtn = renderer.root.find(node => node.props?.testID === `meta-links-task-${taskBId}`);
    await act(async () => { taskABtn.props.onPress(); });
    await act(async () => { taskBBtn.props.onPress(); });
    const saveLinksBtn = renderer.root.find(node => node.props?.testID === "meta-links-save-btn");
    await act(async () => { saveLinksBtn.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.design-library.update-meta"));
    expect(host.calls.find(c => c.name === "project-notes.design-library.update-meta")!.input).toEqual({
      key: entry.key,
      slug: entry.slug,
      poolId: "pool-core",
      taskIds: [taskAId, taskBId],
      noteId: taskAId,
    });
    expect(allText(renderer)).toContain("核心体验");
    expect(allText(renderer)).toContain("需求任务 A");
    expect(allText(renderer)).toContain("需求任务 B");

    // 2. Manual artboard creation from sidebar footer
    const addBtn = renderer.root.find(node => node.props?.testID === "canvas-add-artboard-btn");
    await act(async () => { addBtn.props.onPress(); });
    const titleInput = renderer.root.find(node => node.props?.testID === "add-artboard-title-input");
    await act(async () => { titleInput.props.onChangeText("状态流转图"); });
    const diagramLayout = renderer.root.find(node => node.props?.testID === "add-artboard-layout-diagram");
    await act(async () => { diagramLayout.props.onPress(); });
    const submitAdd = renderer.root.find(node => node.props?.testID === "add-artboard-submit");
    await act(async () => { submitAdd.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.add_manual_artboard"));
    expect(host.calls.find(c => c.name === "project-notes.canvas.add_manual_artboard")!.input).toMatchObject({
      title: "状态流转图",
      layout: "diagram",
    });
    await act(async () => renderer.unmount());
  });
});

describe("presentation ink (perfect-freehand) and converged workbench/notes store", () => {
  it("generates smooth variable-width polygon outlines and closed SVG paths via perfect-freehand", () => {
    const penStroke = {
      tool: "pen" as const,
      color: INK_PALETTE[0],
      width: 3.2,
      points: [
        { x: 10, y: 10, pressure: 0.4 },
        { x: 24, y: 18, pressure: 0.6 },
        { x: 48, y: 26, pressure: 0.7 },
        { x: 76, y: 30, pressure: 0.5 },
      ],
    };
    const outline = buildInkOutline(penStroke, true);
    expect(outline.length).toBeGreaterThan(8);
    const svgPath = getSvgPathFromStroke(outline);
    expect(svgPath.startsWith("M ")).toBe(true);
    expect(svgPath).toContain(" Q ");
    expect(svgPath.endsWith(" Z")).toBe(true);

    const hlPath = buildInkSvgPath({
      tool: "highlighter",
      color: INK_PALETTE[1],
      width: 16,
      points: [{ x: 0, y: 0 }, { x: 80, y: 0 }],
    });
    expect(hlPath.startsWith("M ")).toBe(true);
    expect(hlPath.endsWith(" Z")).toBe(true);
    expect(buildInkSvgPath({ tool: "pen", color: INK_PALETTE[0], width: 3, points: [] })).toBe("");
  });

  it("cancels debounced pendingMoves timers on history.clear() so design switches never cross-write", async () => {
    vi.useFakeTimers();
    try {
      const moveElement = vi.fn(async () => ({ source: "next", version: "v2" }));
      let currentSlug: string | null = "design-a";
      const board = {
        view: { id: "ab-1", file: "ab-1.html", source: "orig" },
        writing: Promise.resolve(),
        selfVersion: null,
      } as never;
      const history = createCanvasHistory({
        api: { moveElement } as never,
        t: (key: string) => key,
        boards: new Map([["ab-1", board]]),
        getSlug: () => currentSlug,
        post: () => undefined,
        toast: () => undefined,
        loadDesign: async () => undefined,
        setBoardPosition: () => undefined,
      });

      history.queueMove(board, "dc-1", { left: "0px" }, { left: "16px" });
      currentSlug = "design-b";
      history.clear();
      await vi.advanceTimersByTimeAsync(500);
      expect(moveElement).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Red Team Beta regression suite (B-P0-1, B-P0-2, B-P1-7)", () => {
  it("B-P0-1: propagates readOnly to mountCanvas & setReadOnly on archive toggle and blocks canvas editing/commenting when readOnly", async () => {
    const setReadOnlyCalls: boolean[] = [];
    let mountedReadOnly: boolean | undefined;
    host.handlers.set("project-notes.canvas.get_design", async () => makeView());
    host.handlers.set("project-notes.design-library.update-meta", async (input) => ({
      key: entry.key,
      slug: entry.slug,
      ...(input as object),
    }));
    (globalThis as Record<string, unknown>).__paseoCanvasChunkV1 = {
      mountCanvas: (options: { api: unknown; readOnly?: boolean }) => {
        host.mount = options;
        mountedReadOnly = options.readOnly;
        return {
          destroy: () => undefined,
          setTheme: () => undefined,
          setAgentStatus: () => undefined,
          setReadOnly: (ro: boolean) => { setReadOnlyCalls.push(ro); },
        };
      },
    };

    const renderer = await mount({ archived: false });
    await press(renderer, "白板");
    expect(mountedReadOnly).toBe(false);
    setReadOnlyCalls.length = 0;

    // Archive design -> setReadOnly(true) immediately synced to canvas handle.
    await press(renderer, "更多操作");
    await press(renderer, "归档设计稿");
    await waitFor(() => setReadOnlyCalls.includes(true));
    expect(setReadOnlyCalls.at(-1)).toBe(true);

    // Unarchive design -> setReadOnly(false) synced back.
    await press(renderer, "更多操作");
    await press(renderer, "取消归档");
    await waitFor(() => setReadOnlyCalls.at(-1) === false);
    await act(async () => renderer.unmount());

    // Canvas interactions engine blocks pick/pin/moved/text-edited/undo when isReadOnly() === true.
    const listeners = new Map<string, (ev: unknown) => void>();
    const fakeEl = () => ({
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      classList: { toggle: () => undefined },
      setAttribute: () => undefined,
      replaceChildren: () => undefined,
      append: () => undefined,
      contains: () => false,
      hidden: false,
    });
    const fakeWin = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => listeners.set(`win:${type}`, fn),
      removeEventListener: () => undefined,
      HTMLElement: class {},
      HTMLIFrameElement: class {},
      Node: class {},
    };
    const fakeDoc = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => listeners.set(`doc:${type}`, fn),
      removeEventListener: () => undefined,
      activeElement: null,
    };
    const frameSource = { postMessage: vi.fn() };
    const board = { view: { id: "main-flow", file: "main-flow.html" }, frame: { contentWindow: frameSource }, ready: false, editing: false };
    const openPopover = vi.fn();
    const queueMove = vi.fn();
    const textEdited = vi.fn();
    const undo = vi.fn();
    const post = vi.fn();

    const ctrl = bindCanvasInteractions({
      win: fakeWin as never,
      doc: fakeDoc as never,
      root: fakeEl() as never,
      dom: { el: fakeEl as never, button: fakeEl as never },
      t: (k) => k,
      boards: new Map([["main-flow", board as never]]),
      controls: {
        floatDock: fakeEl() as never,
        floatCamera: fakeEl() as never,
        floatInspect: fakeEl() as never,
        minimapButton: fakeEl() as never,
        laserButton: fakeEl() as never,
        penButton: fakeEl() as never,
        dockInk: fakeEl() as never,
      },
      viewportCtrl: {
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        resizeBoard: () => undefined,
        toScreen: () => ({ x: 0, y: 0, width: 10, height: 10 }),
        wheel: () => undefined,
        panFrom: () => undefined,
        stopMiddlePanIfActive: () => undefined,
        focusBoard: () => undefined,
        setSpaceHeld: () => undefined,
        isSpaceHeld: () => false,
      } as never,
      minimapCtrl: null,
      storyCtrl: { toggle: () => undefined, isActive: () => false, step: () => undefined, fitOverview: () => undefined } as never,
      popoverCtrl: { open: openPopover, isOpen: () => false, isNew: () => false, close: () => undefined } as never,
      menuCtrl: { openShortcuts: () => undefined, isModalOpen: () => false, closeModal: () => undefined } as never,
      history: { queueMove, textEdited, undo, redo: vi.fn() } as never,
      ink: { getTool: () => "off", setTool: () => undefined, hasStrokes: () => false, getColor: () => "#000", setColor: () => undefined, undo: () => undefined, clear: () => undefined } as never,
      getDesign: () => makeView() as never,
      isReadOnly: () => true,
      getMode: () => "preview",
      setMode: vi.fn(),
      togglePreview: vi.fn(),
      getGuides: () => false,
      setGuides: vi.fn(),
      getGrayscale: () => false,
      setGrayscale: vi.fn(),
      getInteractHeld: () => false,
      setInteractHeld: vi.fn(),
      post,
      broadcast: vi.fn(),
      linkTitles: () => [],
      sendTweaks: vi.fn(),
      sendPins: vi.fn(),
      toast: vi.fn(),
    });
    const onMsg = listeners.get("win:message")!;
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "ready", height: 600 } });
    expect(post).toHaveBeenCalledWith(board, expect.objectContaining({ type: "host-options", metaAnnotate: false }));
    expect(post).toHaveBeenCalledWith(board, { type: "mode", mode: "preview" });
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "pick", picked: { path: "body", tag: "div", text: "x", html: "<div/>", rect: { x: 0, y: 0, width: 10, height: 10 } }, viewport: { x: 0, y: 0, width: 10, height: 10 } } });
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "pin", id: "c-aaaa", viewport: { x: 0, y: 0, width: 10, height: 10 } } });
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "moved", dcId: "btn", before: { left: "0px" }, after: { left: "10px" } } });
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "text-edited", target: { path: [0], index: 0 }, before: "a", after: "b" } });
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "key", key: "z", meta: true, shift: false } });
    expect(openPopover).not.toHaveBeenCalled();
    expect(queueMove).not.toHaveBeenCalled();
    expect(textEdited).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
    ctrl.destroy();
  });

  it("B-P0-2: exits historical snapshot preview and syncs canvas view when switching or forking a version", async () => {
    const versionNodes: DesignVersionNode[] = [
      { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaaaaa", approved: false, createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbbbbb", approved: true, createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
    ];
    let currentWorkflow = { ...workflowBase, versions: versionNodes, currentVersionId: "v2", primaryVersionId: "v2" };
    let liveVersion = "v2";
    const syncedViews: string[] = [];
    host.handlers.set("project-notes.canvas.get_design", async (input) => {
      const req = input as { versionId?: string; baselineVersion?: string };
      if (req.versionId === "v1" || req.baselineVersion === "v1") {
        return makeView({ version: "snap-v1", workflow: currentWorkflow });
      }
      return makeView({ version: liveVersion, workflow: currentWorkflow });
    });
    host.handlers.set("project-notes.canvas.switch_version", async (input) => {
      const req = input as { versionId: string };
      const active = currentWorkflow.versions.find(v => v.id === req.versionId)!;
      currentWorkflow = { ...currentWorkflow, currentVersionId: active.id };
      liveVersion = "v2-switched";
      return { activeVersion: active, autoSavedVersion: null, workflow: currentWorkflow };
    });
    host.handlers.set("project-notes.canvas.fork_version", async (input) => {
      const req = input as { fromVersionId?: string; branch: string };
      const forked = { id: "v1-exp", label: "v1-exp", parentId: req.fromVersionId ?? "v1", branch: req.branch, snapshotRef: "versions/v1-exp", fingerprint: "ccccccc", approved: false, createdAt: "2026-12-20T10:00:00.000Z", createdBy: "user" as const };
      currentWorkflow = { ...currentWorkflow, versions: [...currentWorkflow.versions, forked], currentVersionId: forked.id };
      liveVersion = "v2-forked";
      return { versionNode: forked, workflow: currentWorkflow };
    });
    (globalThis as Record<string, unknown>).__paseoCanvasChunkV1 = {
      mountCanvas: (options: { api: unknown }) => {
        host.mount = options;
        return {
          destroy: () => undefined,
          setTheme: () => undefined,
          setAgentStatus: () => undefined,
          setReadOnly: () => undefined,
          syncDesign: (v: { version: string }) => { syncedViews.push(v.version); },
        };
      },
    };

    const renderer = await mount();
    await press(renderer, "白板");
    await press(renderer, "评审面板");
    await press(renderer, "版本树");

    // Enter historical snapshot preview for v1
    await press(renderer, "查看此版本 v1");
    await waitFor(() => allText(renderer).includes("返回实时编辑"));
    expect(allText(renderer)).toContain("返回实时编辑");

    // Switch to v1 while previewing -> must immediately exit snapshot preview and sync the refreshed live design.
    const switchBtn = renderer.root.find(node => node.props?.testID === "version-switch-v1");
    await act(async () => { switchBtn.props.onPress(); });
    await waitFor(() => !allText(renderer).includes("返回实时编辑"));
    expect(syncedViews).toContain("v2-switched");

    // Enter snapshot preview again and fork from v2 -> must exit snapshot preview and sync.
    await press(renderer, "查看此版本 v2");
    await waitFor(() => allText(renderer).includes("返回实时编辑"));
    const forkOpen = renderer.root.find(node => node.props?.testID === "version-fork-v2");
    await act(async () => { forkOpen.props.onPress(); });
    const forkInput = renderer.root.find(node => node.props?.testID === "version-fork-input-v2");
    await act(async () => { forkInput.props.onChangeText("exp-b"); });
    const forkSubmit = renderer.root.find(node => node.props?.testID === "version-fork-submit-v2");
    await act(async () => { forkSubmit.props.onPress(); });
    await waitFor(() => !allText(renderer).includes("返回实时编辑"));
    expect(syncedViews).toContain("v2-forked");
    await act(async () => renderer.unmount());
  });

  it("B-P1-7: resolves multi-task titles from dashboard cache and never leaks raw task UUIDs in Overview or Drawer", async () => {
    const uuidA = "11111111-1111-4111-8111-11111111111a";
    const uuidB = "22222222-2222-4222-8222-22222222222b";
    const uuidMissing = "33333333-3333-4333-8333-33333333333c";
    host.handlers.set("project-notes.canvas.get_design", async () => makeView());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(queryKeys.dashboard("default"), {
      unchanged: false,
      boards: [{
        projectId: "prj_1",
        revision: 1,
        items: [
          { id: uuidA, title: "需求一：登录页改版" },
          { id: uuidB, title: "需求二：支付闭环" },
        ],
      }],
    });
    const multiEntry: DesignLibraryEntryView = {
      ...entry,
      poolId: "pool-core",
      poolName: "核心体验",
      noteId: uuidA,
      noteTitle: "需求一：登录页改版",
      taskIds: [uuidA, uuidB, uuidMissing],
    };
    const renderer = await act(async () => create(canvasElement(client, multiEntry) as never, { createNodeMock: () => ({}) }));
    await waitFor(() => allText(renderer).includes("设计目标与范围"));

    const overviewText = allText(renderer);
    expect(overviewText).toContain("需求一：登录页改版");
    expect(overviewText).toContain("需求二：支付闭环");
    expect(overviewText).not.toContain(uuidA);
    expect(overviewText).not.toContain(uuidB);
    expect(overviewText).not.toContain(uuidMissing);

    await press(renderer, "评审面板");
    const drawerText = allText(renderer);
    expect(drawerText).toContain("需求二：支付闭环");
    expect(drawerText).not.toContain(uuidMissing);
    await act(async () => renderer.unmount());
  });
});

describe("Slice C regressions (topbar currentVersionId + dirty, compare routing, artboard CRUD, lifecycle symmetry, card menu)", () => {
  it("syncs topbar label with currentVersionId + branch, shows isDirty indicator, and executes quick save & switch from dropdown", async () => {
    const versionNodes: DesignVersionNode[] = [
      { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaaaaa", approved: false, createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "alt-mobile-1", label: "alt-mobile-1", parentId: "v1", branch: "alt-mobile", snapshotRef: "versions/alt-mobile-1", fingerprint: "bbbbbbb", approved: false, createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
    ];
    let currentWorkflow = { ...workflowBase, state: "in_review", versions: versionNodes, currentVersionId: "alt-mobile-1", primaryVersionId: "v1" };
    let dirty = true;
    host.handlers.set("project-notes.canvas.get_design", async () => makeView({ workflow: currentWorkflow, isDirty: dirty }));
    host.handlers.set("project-notes.canvas.save_version", async () => {
      const saved = { id: "alt-mobile-2", label: "alt-mobile-2", parentId: "alt-mobile-1", branch: "alt-mobile", snapshotRef: "versions/alt-mobile-2", fingerprint: "ccccccc", approved: false, createdAt: "2026-12-20T10:00:00.000Z", createdBy: "user" as const };
      currentWorkflow = { ...currentWorkflow, versions: [...currentWorkflow.versions, saved], currentVersionId: saved.id };
      dirty = false;
      return { versionNode: saved, workflow: currentWorkflow };
    });
    host.handlers.set("project-notes.canvas.switch_version", async (input) => {
      const req = input as { versionId: string };
      const active = currentWorkflow.versions.find(v => v.id === req.versionId)!;
      currentWorkflow = { ...currentWorkflow, currentVersionId: active.id };
      return { activeVersion: active, autoSavedVersion: null, workflow: currentWorkflow };
    });

    const renderer = await mount();
    expect(allText(renderer)).toContain("alt-mobile-1 (alt-mobile)");
    expect(renderer.root.findAll(n => is(n, "View") && n.props?.testID === "topbar-version-dirty-dot")).toHaveLength(1);
    expect(renderer.root.findAll(n => is(n, "Text") && n.props?.testID === "topbar-version-dirty-label")).toHaveLength(1);

    // Quick save from topbar dropdown clears dirty indicator and updates label to alt-mobile-2
    await press(renderer, "版本切换");
    const saveBtn = renderer.root.find(n => n.props?.testID === "topbar-save-version-btn");
    await act(async () => { saveBtn.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.save_version"));
    await waitFor(() => allText(renderer).includes("alt-mobile-2 (alt-mobile)"));
    expect(renderer.root.findAll(n => n.props?.testID === "topbar-version-dirty-dot")).toHaveLength(0);

    // Quick switch to v1 directly from topbar dropdown
    await press(renderer, "版本切换");
    const switchBtn = renderer.root.find(n => n.props?.testID === "topbar-switch-version-v1");
    await act(async () => { switchBtn.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.switch_version"));
    expect(host.calls.find(c => c.name === "project-notes.canvas.switch_version")!.input).toMatchObject({ versionId: "v1" });
    await waitFor(() => {
      const picker = renderer.root.find(n => is(n, "Pressable") && n.props.accessibilityLabel === "版本切换");
      return picker.findAll(n => is(n, "Text")).some(n => n.props.children === "v1");
    });
    await act(async () => renderer.unmount());
  });

  it("routes DesktopCompare version nodes with vX.Y ids via versionId instead of baselineVersion even when includeLive is false", async () => {
    const versionNodes: DesignVersionNode[] = [
      { id: "v1.0", label: "v1.0", parentId: null, branch: "main", snapshotRef: "versions/v1.0", fingerprint: "aaaaaaa", approved: false, createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2.0", label: "v2.0", parentId: "v1.0", branch: "main", snapshotRef: "versions/v2.0", fingerprint: "bbbbbbb", approved: false, createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
    ];
    const wf = { ...workflowBase, baselines: [], activeBaseline: null, versions: versionNodes, currentVersionId: "v2.0", primaryVersionId: "v2.0" };
    host.handlers.set("project-notes.canvas.get_design", async () => makeView({ workflow: wf }));

    const renderer = await mount();
    await press(renderer, "版本切换");
    await press(renderer, "与 v1.0 对比");
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "desktop-compare-stage").length === 1);
    const rightPicker = renderer.root.find(n => n.props?.testID === "compare-right-picker");
    await act(async () => { rightPicker.props.onPress(); });
    const rightV2 = renderer.root.find(n => n.props?.testID === "compare-right-option-v2.0");
    await act(async () => { rightV2.props.onPress(); });

    await waitFor(() =>
      host.calls.some(c => c.name === "project-notes.canvas.get_design" && (c.input as { versionId?: string }).versionId === "v1.0")
      && host.calls.some(c => c.name === "project-notes.canvas.get_design" && (c.input as { versionId?: string }).versionId === "v2.0"),
    );
    const misrouted = host.calls.filter(c =>
      c.name === "project-notes.canvas.get_design"
      && Boolean((c.input as { baselineVersion?: string }).baselineVersion),
    );
    expect(misrouted).toHaveLength(0);
    await act(async () => renderer.unmount());
  });

  it("supports artboard rename/viewport edit, 2-step artboard delete with single-board guard, and drafting <-> in_review symmetry", async () => {
    let boards = [...artboardsMeta];
    let wfState: "drafting" | "in_review" = "drafting";
    host.handlers.set("project-notes.canvas.get_design", async () => makeView({
      workflow: { ...workflowBase, state: wfState, activeBaseline: null, baselines: [], decisions: [] },
      artboards: boards.map(artboardView),
      manifest: { version: 1, title: "项目插件设计稿", kind: "prototype", overview: { goal: "测试对称能力", inScope: [] }, stages, artboards: boards },
    }));
    host.handlers.set("project-notes.canvas.submit_review", async () => {
      wfState = "in_review";
      return { workflow: { ...workflowBase, state: "in_review", activeBaseline: null, baselines: [], decisions: [] } };
    });
    host.handlers.set("project-notes.design-library.update-meta", async (input) => {
      const req = input as { lifecycleState?: "drafting" | "in_review" };
      if (req.lifecycleState) wfState = req.lifecycleState;
      return { key: entry.key, slug: entry.slug, ...req };
    });
    host.handlers.set("project-notes.canvas.update_manual_artboard", async (input) => {
      const req = input as { artboardId: string; title?: string; width?: number };
      boards = boards.map(b => b.id === req.artboardId ? { ...b, ...(req.title ? { title: req.title } : {}), ...(req.width ? { width: req.width } : {}) } : b);
      return { artboard: boards.find(b => b.id === req.artboardId)!, version: "v2" };
    });
    host.handlers.set("project-notes.canvas.delete_manual_artboard", async (input) => {
      const req = input as { artboardId: string };
      boards = boards.filter(b => b.id !== req.artboardId);
      return { removedId: req.artboardId, remainingCount: boards.length, version: "v3" };
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    const renderer = await act(async () => create(canvasElement(client, entry, { initialArtboardId: "concept-map" }) as never, { createNodeMock: () => ({}) }));
    // Initial artboard lands directly on board without flashing overview
    expect(allText(renderer)).not.toContain("设计目标与范围");
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "artboard-actions-bar").length === 1);
    const actionsBar = renderer.root.find(n => n.props?.testID === "artboard-actions-bar");
    expect(actionsBar.props.style).toMatchObject({ position: "absolute", top: 12, left: 14, zIndex: 45 });
    expect(actionsBar.props.style.right).toBeUndefined();

    // drafting -> in_review -> drafting in More menu + unified cache invalidation (including chat-footer)
    await press(renderer, "更多操作");
    await press(renderer, "提交待确认");
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.submit_review"));
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["project-notes", "chat-footer", "default"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["project-notes", "chat-footer-design", "default"] });

    await press(renderer, "更多操作");
    await press(renderer, "退回草稿");
    await waitFor(() => host.calls.some(c => c.name === "project-notes.design-library.update-meta" && (c.input as { lifecycleState?: string }).lifecycleState === "drafting"));

    // Rename + change width preset to 390px
    const editTrigger = renderer.root.find(n => n.props?.testID === "artboard-edit-trigger");
    await act(async () => { editTrigger.props.onPress(); });
    const titleInput = renderer.root.find(n => n.props?.testID === "edit-artboard-title-input");
    await act(async () => { titleInput.props.onChangeText("移动端主流程"); });
    const w390 = renderer.root.find(n => n.props?.testID === "edit-artboard-width-390");
    await act(async () => { w390.props.onPress(); });
    const submitEdit = renderer.root.find(n => n.props?.testID === "edit-artboard-submit");
    await act(async () => { submitEdit.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.update_manual_artboard"));
    expect(host.calls.find(c => c.name === "project-notes.canvas.update_manual_artboard")!.input).toMatchObject({
      artboardId: "concept-map",
      title: "移动端主流程",
      width: 390,
    });

    // Delete artboard with 2-step confirm, then delete trigger disappears when only 1 board remains
    const delTrigger = renderer.root.find(n => n.props?.testID === "artboard-delete-trigger");
    await act(async () => { delTrigger.props.onPress(); });
    expect(host.calls.some(c => c.name === "project-notes.canvas.delete_manual_artboard")).toBe(false);
    expect(renderer.root.findAll(n => n.props?.testID === "desktop-delete-artboard-modal")).toHaveLength(1);
    const confirmDel = renderer.root.find(n => n.props?.testID === "delete-artboard-confirm-btn");
    await act(async () => { confirmDel.props.onPress(); });
    await waitFor(() => host.calls.some(c => c.name === "project-notes.canvas.delete_manual_artboard"));
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "artboard-delete-trigger").length === 0);
    await act(async () => renderer.unmount());
  });

  it("DesignCardMenu confirms downgrading delivered/implementing designs and shows open-canvas guidance on BLOCKING_DECISIONS_OPEN", async () => {
    host.handlers.set("project-notes.design-library.update-meta", async (input) => {
      const req = input as { lifecycleState?: string };
      if (req.lifecycleState === "approved") {
        throw new Error("BLOCKING_DECISIONS_OPEN: Blocking decisions remain open");
      }
      return { key: entry.key, slug: entry.slug, ...req };
    });
    const onClose = vi.fn();
    const onOpenCanvas = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const deliveredEntry: DesignLibraryEntryView = { ...entry, lifecycleState: "approved", activeBaseline: "v1.0" };
    const renderer = await act(async () => create(
      createElement(QueryClientProvider, { client },
        createElement(DesignCardMenu, {
          theme, hostId: "default", design: deliveredEntry, initialStep: "status",
          pools: [], tasks: [], poolNameOf: () => "", onClose, onOpenCanvas, onExport: () => undefined,
        } as never),
      ) as never,
      { createNodeMock: () => ({}) },
    ));

    // Clicking drafting on a delivered design shows downgrade confirmation instead of mutating immediately
    const draftOpt = renderer.root.find(n => is(n, "Pressable") && n.props?.testID === "design-status-option-drafting");
    await act(async () => { draftOpt.props.onPress(); });
    expect(host.calls.some(c => c.name === "project-notes.design-library.update-meta")).toBe(false);
    expect(renderer.root.findAll(n => n.props?.testID === "design-status-downgrade-confirm")).toHaveLength(1);
    expect(allText(renderer)).toContain("该设计稿已定版，确认退回？");

    // Clicking approved when BLOCKING_DECISIONS_OPEN occurs displays friendly guidance + opens canvas
    const approveOpt = renderer.root.find(n => is(n, "Pressable") && n.props?.testID === "design-status-option-approved");
    await act(async () => { await approveOpt.props.onPress(); });
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "design-status-blocking-decisions").length === 1);
    expect(allText(renderer)).toContain("存在待拍板决策，请打开画板拍板后再确认");
    const openCanvasBtn = renderer.root.find(n => is(n, "Pressable") && n.props?.testID === "design-status-open-canvas-resolve");
    await act(async () => { openCanvasBtn.props.onPress(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenCanvas).toHaveBeenCalledWith(deliveredEntry);
    await act(async () => renderer.unmount());

    // Beta-P2-3: Returning to menu and re-entering status resets blockingDecisionsError & pendingDowngrade
    const menuRenderer = await act(async () => create(
      createElement(QueryClientProvider, { client },
        createElement(DesignCardMenu, {
          theme, hostId: "default", design: deliveredEntry, initialStep: "menu",
          pools: [], tasks: [], poolNameOf: () => "", onClose: vi.fn(), onOpenCanvas: vi.fn(), onExport: () => undefined,
        } as never),
      ) as never,
      { createNodeMock: () => ({}) },
    ));
    await press(menuRenderer, "调整状态");
    await act(async () => { menuRenderer.root.find(n => is(n, "Pressable") && n.props?.testID === "design-status-option-drafting").props.onPress(); });
    expect(menuRenderer.root.findAll(n => n.props?.testID === "design-status-downgrade-confirm")).toHaveLength(1);
    await act(async () => { await menuRenderer.root.find(n => is(n, "Pressable") && n.props?.testID === "design-status-option-approved").props.onPress(); });
    await waitFor(() => menuRenderer.root.findAll(n => n.props?.testID === "design-status-blocking-decisions").length === 1);
    await press(menuRenderer, "返回菜单");
    await press(menuRenderer, "调整状态");
    expect(menuRenderer.root.findAll(n => n.props?.testID === "design-status-downgrade-confirm")).toHaveLength(0);
    expect(menuRenderer.root.findAll(n => n.props?.testID === "design-status-blocking-decisions")).toHaveLength(0);
    await act(async () => menuRenderer.unmount());
  });

  it("gates desktop More menu edit-links/archive on !baseReadOnly and status transitions on !effectiveReadOnly (Beta-P2-3)", async () => {
    const versionNodes: DesignVersionNode[] = [
      { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaaaaa", approved: false, createdAt: "2026-12-18T10:00:00.000Z", createdBy: "user" as const },
      { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbbbbb", approved: false, createdAt: "2026-12-19T10:00:00.000Z", createdBy: "user" as const },
    ];
    host.handlers.set("project-notes.canvas.get_design", async () => makeView({
      workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [], versions: versionNodes, currentVersionId: "v2", primaryVersionId: "v2" },
    }));

    // 1. Live design previewing historical version v1: hides to-in-review, keeps edit-links & archive
    const liveRenderer = await mount();
    await press(liveRenderer, "版本切换");
    await press(liveRenderer, "查看版本 v1");
    await press(liveRenderer, "更多操作");
    const previewLabels = liveRenderer.root.findAll(n => is(n, "Pressable") && typeof n.props.accessibilityLabel === "string").map(n => n.props.accessibilityLabel as string);
    expect(previewLabels).not.toContain("提交待确认");
    expect(previewLabels).toContain("管理关联");
    expect(previewLabels).toContain("归档设计稿");
    await act(async () => liveRenderer.unmount());

    // 2. Read-only snapshot design (entry.live = false): hides edit-links, archive, and to-in-review
    const snapClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const snapEntry: DesignLibraryEntryView = { ...entry, live: false };
    const snapRenderer = await act(async () => create(canvasElement(snapClient, snapEntry, { workspaceId: "pn:snap:note-00000000-0000-4000-8000-000000000001" }) as never, { createNodeMock: () => ({}) }));
    await waitFor(() => allText(snapRenderer).includes("项目插件设计稿"));
    expect(snapRenderer.root.findAll(n => n.props?.testID === "overview-edit-links-btn")).toHaveLength(0);
    await press(snapRenderer, "更多操作");
    const snapLabels = snapRenderer.root.findAll(n => is(n, "Pressable") && typeof n.props.accessibilityLabel === "string").map(n => n.props.accessibilityLabel as string);
    expect(snapLabels).not.toContain("管理关联");
    expect(snapLabels).not.toContain("归档设计稿");
    expect(snapLabels).not.toContain("提交待确认");
    await act(async () => snapRenderer.unmount());
  });
});

describe("Batch 1D P0 fixes (move edit mode, standalone safe CTA, 3-state convergence, archive toggle, done confirm, clean spinoff)", () => {
  it("exposes 3-mode floating toolbar (move | comment | preview), records moves/text edits in move mode, and switches via V/C/P/Escape", () => {
    const clickHandlers = new Map<string, () => void>();
    const makeFakeNode = () => {
      const attrs = new Map<string, string>();
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const node: Record<string, unknown> = {
        type: "",
        innerHTML: "",
        dataset: {} as Record<string, string>,
        style: {} as Record<string, string>,
        disabled: false,
        hidden: false,
        children: [] as unknown[],
        classList: { toggle: () => undefined },
        setAttribute: (k: string, v: string) => { attrs.set(k, v); },
        getAttribute: (k: string) => attrs.get(k) ?? null,
        append: (...items: unknown[]) => { (node.children as unknown[]).push(...items); },
        replaceChildren: () => { (node.children as unknown[]).length = 0; },
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        removeEventListener: (type: string, fn: (ev: unknown) => void) => {
          const list = listeners.get(type) ?? [];
          listeners.set(type, list.filter((x) => x !== fn));
        },
        dispatchEvent: (ev: { type: string }) => {
          for (const fn of listeners.get(ev.type) ?? []) fn(ev);
          return true;
        },
        contains: () => false,
      };
      return node;
    };

    const setModeCalls: ActiveCanvasMode[] = [];
    let currentMode: ActiveCanvasMode = "comment";
    const controls = createCanvasFloatingControls(
      {
        el: (() => makeFakeNode()) as never,
        button: ((label: string, _icon: string | null, onClick: () => void) => {
          const btn = makeFakeNode();
          btn.textContent = label;
          clickHandlers.set(label, onClick);
          return btn;
        }) as never,
      },
      (key) => ({ edit: "编辑", toolComment: "批注", toolRun: "交互" }[key] ?? key),
      {
        onSetMode: (m) => { currentMode = m; setModeCalls.push(m); },
        onZoomStep: () => undefined,
        onFit: () => undefined,
        onReadableView: () => undefined,
        onRestoreOverview: () => undefined,
        onToggleGuides: () => undefined,
        onToggleGrayscale: () => undefined,
        onToggleStory: () => undefined,
        onToggleInk: () => undefined,
        onOpenShortcuts: () => undefined,
      },
    );

    // Floating toolbar exposes move | comment | preview in order.
    expect(controls.tools.map(([name]) => name)).toEqual(["move", "comment", "preview"]);
    expect((controls.tools[0]![1].dataset as Record<string, string>).tool).toBe("move");
    expect((controls.tools[1]![1].dataset as Record<string, string>).tool).toBe("comment");
    expect((controls.tools[2]![1].dataset as Record<string, string>).tool).toBe("preview");

    clickHandlers.get("编辑 (V)")!();
    clickHandlers.get("批注 (C)")!();
    clickHandlers.get("交互 (P)")!();
    expect(setModeCalls).toEqual(["move", "comment", "preview"]);

    // Verify bindCanvasInteractions honors defaultCanvasMode="move", records moved/text-edited in move mode,
    // and supports V/C/Escape mode switching.
    setModeCalls.length = 0;
    currentMode = "comment";
    const winListeners = new Map<string, (ev: unknown) => void>();
    const hostEl = makeFakeNode();
    (hostEl.dataset as Record<string, string>).defaultCanvasMode = "move";
    const rootEl = makeFakeNode();
    rootEl.parentElement = hostEl;
    const frameSource = { postMessage: vi.fn() };
    const board = { view: { id: "main-flow", file: "main-flow.html" }, frame: { contentWindow: frameSource }, ready: false, editing: false };
    const queueMove = vi.fn();
    const textEdited = vi.fn();
    const post = vi.fn();

    class FakeCustomEvent {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }

    const ctrl = bindCanvasInteractions({
      win: {
        addEventListener: (type: string, fn: (ev: unknown) => void) => winListeners.set(type, fn),
        removeEventListener: () => undefined,
        CustomEvent: FakeCustomEvent,
        HTMLElement: class {},
        HTMLIFrameElement: class {},
        Node: class {},
      } as never,
      doc: {
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        activeElement: null,
      } as never,
      root: rootEl as never,
      dom: { el: (() => makeFakeNode()) as never, button: (() => makeFakeNode()) as never },
      t: (k) => k,
      boards: new Map([["main-flow", board as never]]),
      controls: { ...controls },
      viewportCtrl: {
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        resizeBoard: () => undefined,
        toScreen: () => ({ x: 0, y: 0, width: 10, height: 10 }),
        wheel: () => undefined,
        panFrom: () => undefined,
        stopMiddlePanIfActive: () => undefined,
        focusBoard: () => undefined,
        setSpaceHeld: () => undefined,
        isSpaceHeld: () => false,
      } as never,
      minimapCtrl: null,
      storyCtrl: { toggle: () => undefined, isActive: () => false, step: () => undefined, fitOverview: () => undefined } as never,
      popoverCtrl: { open: vi.fn(), isOpen: () => false, isNew: () => false, close: () => undefined } as never,
      menuCtrl: { openShortcuts: () => undefined, isModalOpen: () => false, closeModal: () => undefined } as never,
      history: { queueMove, textEdited, undo: vi.fn(), redo: vi.fn() } as never,
      ink: { getTool: () => "off", setTool: () => undefined, hasStrokes: () => false, getColor: () => "#000", setColor: () => undefined, undo: () => undefined, clear: () => undefined } as never,
      getDesign: () => makeView() as never,
      isReadOnly: () => false,
      getMode: () => currentMode,
      setMode: (next) => { currentMode = next; setModeCalls.push(next); },
      togglePreview: () => { currentMode = currentMode === "preview" ? "comment" : "preview"; setModeCalls.push(currentMode); },
      getGuides: () => false,
      setGuides: vi.fn(),
      getGrayscale: () => false,
      setGrayscale: vi.fn(),
      getInteractHeld: () => false,
      setInteractHeld: vi.fn(),
      post,
      broadcast: vi.fn(),
      linkTitles: () => [],
      sendTweaks: vi.fn(),
      sendPins: vi.fn(),
      toast: vi.fn(),
    });

    // Initial defaultCanvasMode="move" activated automatically!
    expect(currentMode).toBe("move");
    expect(setModeCalls).toEqual(["move"]);

    const onMsg = winListeners.get("message")!;
    // Ready sends mode="move" into iframe runtime.
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "ready", height: 600 } });
    expect(post).toHaveBeenCalledWith(board, { type: "mode", mode: "move" });

    // Element drag & inline text edits are accepted and persisted in move mode.
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "moved", dcId: "screen-hero", before: { translate: "" }, after: { translate: "12px 8px" } } });
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "text-edited", target: { dcId: "screen-title", path: [], index: 0 }, before: "旧标题", after: "新标题" } });
    expect(queueMove).toHaveBeenCalledTimes(1);
    expect(textEdited).toHaveBeenCalledTimes(1);

    // P enters preview, Escape returns to previous edit mode (move), C switches to comment, V back to move.
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "key", key: "p", meta: false, shift: false } });
    expect(currentMode).toBe("preview");
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "key", key: "Escape", meta: false, shift: false } });
    expect(currentMode).toBe("move");
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "key", key: "c", meta: false, shift: false } });
    expect(currentMode).toBe("comment");
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "key", key: "v", meta: false, shift: false } });
    expect(currentMode).toBe("move");
    ctrl.destroy();
  });

  it("defaults standalone/no-agent and starter designs to move edit mode with inline hint and safe primary CTA", async () => {
    const modeCalls: ActiveCanvasMode[] = [];
    (globalThis as Record<string, unknown>).__paseoCanvasChunkV1 = {
      mountCanvas: (options: { api: unknown }) => {
        host.mount = options;
        return {
          destroy: () => undefined,
          setTheme: () => undefined,
          setAgentStatus: () => undefined,
          setReadOnly: () => undefined,
          setMode: (m: ActiveCanvasMode) => { modeCalls.push(m); },
        };
      },
    };

    // 1. Standalone drafting design with no agent -> lands on whiteboard in move mode + shows edit hint.
    const standaloneEntry: DesignLibraryEntryView = {
      ...entry,
      key: "dsn-1234abcd",
      slug: "manual-solo",
      agentId: null,
      workspaceId: null,
      noteId: undefined,
      taskIds: [],
    };
    host.handlers.set("project-notes.canvas.get_design", async () =>
      makeView({
        slug: "manual-solo",
        workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [] },
        devAgents: [],
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderer = await act(async () =>
      create(canvasElement(client, standaloneEntry) as never, { createNodeMock: () => ({ dataset: {} }) }),
    );
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "canvas-edit-mode-hint").length === 1);
    expect(allText(renderer)).toContain("编辑模式 · 双击改字 / 拖拽或方向键微调");
    expect(modeCalls).toContain("move");
    await act(async () => renderer.unmount());

    // 2. Standalone starter blank design without agent -> primary CTA is 新建画板 (not 让 Agent 出稿).
    const starterHtml = '<html data-dc-starter="true"><body><div data-dc-starter="true">blank</div></body></html>';
    host.handlers.set("project-notes.canvas.get_design", async () =>
      makeView({
        slug: "manual-solo",
        workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [] },
        devAgents: [],
        artboards: [{ id: "starter", title: "空白画板", file: "index.html", width: 390, html: starterHtml, image: null, error: null, version: "v1", source: "s1" }],
      }),
    );
    const starterClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const starterRenderer = await act(async () =>
      create(canvasElement(starterClient, standaloneEntry) as never, { createNodeMock: () => ({ dataset: {} }) }),
    );
    await waitFor(() => {
      const bar = starterRenderer.root.findAll(n => is(n, "View") && (n.props.style as Record<string, unknown> | undefined)?.minHeight === 50)[0];
      if (!bar) return false;
      const barLabels = bar.findAll(n => is(n, "Pressable")).map(n => String(n.props.accessibilityLabel ?? ""));
      return barLabels.includes("新建画板");
    });
    const starterBar = starterRenderer.root.findAll(n => is(n, "View") && (n.props.style as Record<string, unknown> | undefined)?.minHeight === 50)[0]!;
    const starterBarLabels = starterBar.findAll(n => is(n, "Pressable")).map(n => String(n.props.accessibilityLabel ?? ""));
    expect(starterBarLabels).toContain("新建画板");
    expect(starterBarLabels).not.toContain("让 Agent 出稿");
    const addBtnInBar = starterBar.findAll(n => is(n, "Pressable") && n.props.accessibilityLabel === "新建画板")[0]!;
    await act(async () => { addBtnInBar.props.onPress(); });
    expect(starterRenderer.root.findAll(n => n.props?.testID === "add-artboard-title-input")).toHaveLength(1);
    await act(async () => starterRenderer.unmount());

    // 3. Standalone approved design with no agent and no linked task -> primary CTA is 外发分享 (not 进入开发).
    host.handlers.set("project-notes.canvas.get_design", async () =>
      makeView({
        slug: "manual-solo",
        workflow: { ...workflowBase, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", decisions: [] },
        devAgents: [],
      }),
    );
    const approvedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const approvedRenderer = await act(async () =>
      create(canvasElement(approvedClient, standaloneEntry) as never, { createNodeMock: () => ({ dataset: {} }) }),
    );
    await waitFor(() => labels(approvedRenderer).includes("外发分享"));
    expect(labels(approvedRenderer)).not.toContain("进入开发");
    await act(async () => approvedRenderer.unmount());
  });

  it("verifies done-confirm gating, clean spinoff without snapshot leakage, 3-state badges, and purified blank artboard HTML", () => {
    // 1. shouldConfirmMarkDone only prompts when hasRunningAgent === true (idle Spaces complete immediately).
    expect(shouldConfirmMarkDone({ activeSpaceCount: 2, hasRunningAgent: false })).toBe(false);
    expect(shouldConfirmMarkDone({ activeSpaceCount: 0, hasRunningAgent: true })).toBe(true);
    expect(shouldConfirmMarkDone({})).toBe(false);

    // 2. buildSpinoffDraft omits L3 engineering snapshot fields from body and preserves source parentId.
    const draft = buildSpinoffDraft(
      {
        itemId: "task-root-1",
        projectId: "prj_1",
        title: "重构画布",
        body: "人工编写的核心需求说明",
        workType: "requirement",
        priority: "high",
        poolId: "pool-1",
        repoId: "repo-1",
        autoSummary: "AI 自动总结不应混入人工正文",
        snapshot: {
          goal: "工程目标快照",
          branch: "feat/x",
          headCommit: "abcdef1234567",
          verified: "vitest passed",
          completed: ["完成模块 A"],
          nextSteps: ["补齐模块 B"],
          authorityRefs: ["docs/spec.md"],
        },
        designRefs: ["dsn-1234abcd/demo"],
      },
      null,
      null,
      { "dsn-1234abcd/demo": "画布交互稿" },
    );
    expect(draft.parentId).toBe("task-root-1");
    expect(draft.body).toBe("人工编写的核心需求说明");
    expect(draft.body).not.toContain("工程目标快照");
    expect(draft.body).not.toContain("abcdef1");
    expect(draft.body).not.toContain("vitest passed");
    expect(draft.body).not.toContain("完成模块 A");
    expect(draft.body).not.toContain("补齐模块 B");
    expect(draft.body).not.toContain("docs/spec.md");
    expect(draft.sourceDesignRefs).toEqual(["dsn-1234abcd/demo"]);

    // Caller can explicitly opt out of parentId.
    const detached = buildSpinoffDraft(
      {
        id: "task-root-2",
        title: "独立拆分",
        body: "",
        workType: "requirement",
        priority: "normal",
        poolId: null,
        repoId: null,
        designRefs: [],
      },
      null,
      null,
      undefined,
      { parentId: null },
    );
    expect(detached.parentId).toBeNull();
    expect(detached.body).toBe("");

    // 3. 3-state badge convergence across client/design.tsx, design-pill.tsx, and cockpit-bridge.ts.
    expect(designStatusBadge({ branch: null, commit: null, updatedAt: null, lifecycleState: "revising", workingVersion: "v1.1" })).toMatchObject({ label: "设计草稿", tone: "neutral" });
    expect(designStatusBadge({ branch: null, commit: null, updatedAt: null, lifecycleState: "implementing", activeBaseline: "v1.0", needsDevSync: true })).toMatchObject({ label: "设计已确认 v1.0", tone: "success" });
    expect(designStatusBadge({ branch: null, commit: null, updatedAt: null, lifecycleState: "delivered", activeBaseline: "v2.0" })).toMatchObject({ label: "设计已确认 v2.0", tone: "success" });
    expect(formatDesignPill({ lifecycleState: "revising" as never, activeBaseline: "v1.0", workingVersion: "v1.1", needsDevSync: true })).toBe("设计 · 草稿");
    expect(formatDesignPill({ lifecycleState: "delivered" as never, activeBaseline: "v2.0", workingVersion: "v2.0", needsDevSync: false })).toBe("设计 · v2.0");
    expect(designLifecycleLabel("revising")).toBe("草稿");
    expect(designLifecycleLabel("implementing")).toBe("已确认");
    expect(designLifecycleLabel("delivered")).toBe("已确认");
    expect(designLifecycleLabel("needs_sync")).toBe("已确认");

    // 4. Purified blank artboard HTML contains zero AI-directed placeholder strings and provides editable data-dc-id blocks.
    for (const archetype of ["ui", "spec", "diagram"] as const) {
      const html = starterArtboardHtml({ title: "手工蓝图", artboardTitle: "首页骨架", archetype });
      expect(html).not.toContain("请替换为");
      expect(html).not.toContain("替换为业务步骤");
      expect(html).toContain('data-dc-id="board-description"');
      expect(html).toContain("首页骨架");
    }
  });

  it("DesignCardMenu separates 3 core states from an independent archive/unarchive switch in both menu and status steps", async () => {
    host.handlers.set("project-notes.design-library.update-meta", async (input) => ({
      key: entry.key,
      slug: entry.slug,
      ...(input as object),
    }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const archivedEntry: DesignLibraryEntryView = { ...entry, lifecycleState: "approved", archived: true };
    const renderer = await act(async () =>
      create(
        createElement(
          QueryClientProvider,
          { client },
          createElement(DesignCardMenu, {
            theme,
            hostId: "default",
            design: archivedEntry,
            initialStep: "menu",
            pools: [],
            tasks: [],
            poolNameOf: () => "",
            onClose: vi.fn(),
            onOpenCanvas: vi.fn(),
            onExport: vi.fn(),
          } as never),
        ) as never,
        { createNodeMock: () => ({}) },
      ),
    );
    // Main menu exposes independent unarchive row and hides rename for archived designs.
    expect(labels(renderer)).toContain("取消归档");
    expect(labels(renderer)).not.toContain("重命名");
    await press(renderer, "调整状态");
    // Archived designs show read-only hint and disable all 3 core status options without mutating.
    expect(renderer.root.findAll(n => n.props?.testID === "design-status-archived-hint")).toHaveLength(1);
    for (const key of ["drafting", "in_review", "approved"] as const) {
      const opt = renderer.root.find(n => is(n, "Pressable") && n.props?.testID === `design-status-option-${key}`);
      expect(opt.props.disabled).toBe(true);
      await act(async () => { opt.props.onPress(); });
    }
    expect(host.calls.some(c => c.name === "project-notes.design-library.update-meta")).toBe(false);
    const switchNode = renderer.root.find(n => is(n, "Pressable") && n.props?.testID === "design-status-option-archived");
    expect(switchNode.props.accessibilityRole).toBe("switch");
    expect(switchNode.props.accessibilityState).toEqual({ checked: true });
    await act(async () => { switchNode.props.onPress(); });
    expect(host.calls.find(c => c.name === "project-notes.design-library.update-meta")?.input).toEqual({
      key: entry.key,
      slug: entry.slug,
      archived: false,
    });
    await act(async () => renderer.unmount());
  });

  it("DesktopEditContentModal disables save and displays actionBusyHint when another action is busy", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const renderer = await act(async () =>
      create(
        createElement(DesktopEditContentModal, {
          theme,
          t: (key: string) => (key === "actionBusyHint" ? "当前有其他操作正在进行，请稍候再保存" : key),
          open: true,
          busy: false,
          actionBusy: "export",
          artboard: { id: "main", title: "主画板", html: "<main><h1>主画板</h1></main>" },
          onClose: vi.fn(),
          onSubmit,
        }),
      ),
    );
    expect(allText(renderer)).toContain("当前有其他操作正在进行，请稍候再保存");
    const submitBtn = renderer.root.find(n => is(n, "Pressable") && n.props?.testID === "edit-content-submit");
    expect(submitBtn.props.disabled).toBe(true);
    await act(async () => { submitBtn.props.onPress(); });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => renderer.unmount());
  });
});

describe("Wave 1D: artboard raw-source fidelity, 2D focus sync, modal Escape isolation, Shift+C ink clear, and copy purification", () => {
  it("loads raw disk HTML via getArtboardSource, defaults complex boards to html, guards destructive blocks overwrite, and handles 409 conflicts with reload", async () => {
    const rawDiskV1 = '<!doctype html><html><head><link rel="stylesheet" href="tokens.css"><style>.hero{color:#1d4ed8}</style></head><body><main><h1>原始磁盘标题</h1><svg viewBox="0 0 100 40"></svg></main></body></html>';
    const rawDiskV2 = '<!doctype html><html><head><link rel="stylesheet" href="tokens.css"><style>.hero{color:#059669}</style></head><body><main><h1>磁盘最新源码</h1><svg viewBox="0 0 100 40"></svg></main></body></html>';
    const inlinedPreviewHtml = '<!doctype html><html><head><style>/* INLINED_PREVIEW_ONLY */</style></head><body><main><h1>内联产物</h1></main></body></html>';

    let currentRaw = rawDiskV1;
    let currentSource = "disk-hash-v1";
    let failNextConflict = false;
    const saveCalls: Array<Record<string, unknown>> = [];

    host.handlers.set("project-notes.canvas.get_design", async () =>
      makeView({
        workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [] },
        artboards: [
          { ...artboardView(artboardsMeta[0]!), html: inlinedPreviewHtml, source: "preview-hash" },
          artboardView(artboardsMeta[1]!),
        ],
      }),
    );
    host.handlers.set(getArtboardSource.name, async () => ({
      rawHtml: currentRaw,
      source: currentSource,
      isBlocksTemplate: false,
    }));
    host.handlers.set(saveArtboardContent.name, async (input) => {
      const req = input as Record<string, unknown>;
      saveCalls.push(req);
      if (failNextConflict) {
        failNextConflict = false;
        currentRaw = rawDiskV2;
        currentSource = "disk-hash-v2";
        const err = new Error("concept-map.html changed on disk (409)") as Error & { status?: number };
        err.name = "ConflictError";
        err.status = 409;
        throw err;
      }
      return {
        artboard: artboardsMeta[0]!,
        html: typeof req.html === "string" ? req.html : "<main><h1>saved</h1></main>",
      };
    });

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderer = await act(async () =>
      create(canvasElement(client, entry, { initialArtboardId: "concept-map" }) as never, { createNodeMock: () => ({}) }),
    );
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "artboard-edit-content-btn").length === 1);

    // 1. Open modal -> fetches raw disk HTML via getArtboardSource, defaults to "html" mode, never leaks inlined preview HTML
    const openBtn = renderer.root.find(n => n.props?.testID === "artboard-edit-content-btn");
    await act(async () => { openBtn.props.onPress(); });
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "edit-content-html-input").length === 1);

    expect(host.calls.some(c => c.name === getArtboardSource.name && (c.input as { artboardId?: string }).artboardId === "concept-map")).toBe(true);
    const htmlInput = renderer.root.find(n => n.props?.testID === "edit-content-html-input");
    expect(htmlInput.props.value).toBe(rawDiskV1);
    expect(htmlInput.props.value).not.toContain("INLINED_PREVIEW_ONLY");
    expect(renderer.root.findAll(n => n.props?.testID === "edit-content-complex-hint")).toHaveLength(1);
    expect(allText(renderer)).toContain("微调文字也可直接返回画布双击元素");

    // 2. Switching to "blocks" mode on a complex artboard shows destructive warning & blocks submit until explicitly confirmed
    const blocksTab = renderer.root.find(n => n.props?.testID === "edit-content-tab-blocks");
    await act(async () => { blocksTab.props.onPress(); });
    expect(renderer.root.findAll(n => n.props?.testID === "edit-content-destructive-warning")).toHaveLength(1);
    expect(allText(renderer)).toContain("以结构化内容保存将覆盖原画板自定义排版、样式与图表");
    const submitBeforeConfirm = renderer.root.find(n => n.props?.testID === "edit-content-submit");
    expect(submitBeforeConfirm.props.disabled).toBe(true);
    await act(async () => { submitBeforeConfirm.props.onPress(); });
    expect(saveCalls).toHaveLength(0);

    // Confirm checkbox enables submit and sends allowDestructiveOverwrite: true + expectedSource
    const confirmBox = renderer.root.find(n => n.props?.testID === "edit-content-destructive-confirm");
    await act(async () => { confirmBox.props.onPress(); });
    const submitAfterConfirm = renderer.root.find(n => n.props?.testID === "edit-content-submit");
    expect(submitAfterConfirm.props.disabled).toBe(false);

    // 3. Simulate 409 conflict on save -> modal stays open, shows conflict banner + reload button, disables silent overwrite
    failNextConflict = true;
    await act(async () => { submitAfterConfirm.props.onPress(); });
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "edit-content-conflict-banner").length === 1);
    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]).toMatchObject({
      artboardId: "concept-map",
      mode: "blocks",
      expectedSource: "disk-hash-v1",
      allowDestructiveOverwrite: true,
    });
    expect(renderer.root.find(n => n.props?.testID === "edit-content-submit").props.disabled).toBe(true);

    // 4. Click "重新加载最新源码" -> reloads rawDiskV2 + disk-hash-v2, clears conflict banner, saves cleanly in html mode
    const reloadBtn = renderer.root.find(n => n.props?.testID === "edit-content-reload-source");
    await act(async () => { reloadBtn.props.onPress(); });
    await waitFor(() =>
      renderer.root.findAll(n => n.props?.testID === "edit-content-conflict-banner").length === 0
      && renderer.root.findAll(n => n.props?.testID === "edit-content-html-input").length === 1,
    );
    expect(renderer.root.find(n => n.props?.testID === "edit-content-html-input").props.value).toBe(rawDiskV2);

    await act(async () => {
      renderer.root.find(n => n.props?.testID === "edit-content-submit").props.onPress();
    });
    await waitFor(() => saveCalls.length === 2);
    expect(saveCalls[1]).toMatchObject({
      artboardId: "concept-map",
      mode: "html",
      html: rawDiskV2,
      expectedSource: "disk-hash-v2",
    });
    expect(saveCalls[1]!.allowDestructiveOverwrite).toBeUndefined();
    await act(async () => renderer.unmount());
  });

  it("syncs selectedArtboard from 2D whiteboard focus into the floating action bar and drawer '仅本页' filter without yanking focusBoard", async () => {
    const focusCalls: string[] = [];
    const viewWithBothComments = makeView({
      workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [] },
      comments: [
        { id: "c-concept", number: 1, body: "概念图连线补齐", status: "pending", createdAt: 1, anchor: { artboardId: "concept-map", dcId: "n1", path: "body > main", tag: "div", text: "节点", html: "<div>", rect: { x: 0, y: 0, width: 10, height: 10 } } },
        { id: "c-flow", number: 2, body: "主流程按钮太小", status: "pending", createdAt: 2, anchor: { artboardId: "main-flow", dcId: "btn", path: "body > button", tag: "button", text: "按钮", html: "<button>", rect: { x: 0, y: 0, width: 10, height: 10 } } },
      ],
    });
    host.handlers.set("project-notes.canvas.get_design", async () => viewWithBothComments);
    (globalThis as Record<string, unknown>).__paseoCanvasChunkV1 = {
      mountCanvas: (options: { api: unknown; onActiveArtboardChange?(id: string): void }) => {
        host.mount = options;
        return {
          destroy: () => undefined,
          setTheme: () => undefined,
          setAgentStatus: () => undefined,
          setReadOnly: () => undefined,
          focusBoard: (id: string) => { focusCalls.push(id); },
        };
      },
    };

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderer = await act(async () =>
      create(canvasElement(client, entry, { initialArtboardId: "concept-map" }) as never, { createNodeMock: () => ({}) }),
    );
    await waitFor(() => renderer.root.findAll(n => n.props?.testID === "artboard-actions-bar").length === 1);
    expect(renderer.root.find(n => n.props?.testID === "artboard-actions-bar").findAllByType("Text" as never).map(n => n.children.join("")).join(" ")).toContain("概念关系图");

    // Open review drawer and switch comment filter to "仅本页"
    await press(renderer, "评审面板");
    await press(renderer, "仅本页");
    expect(allText(renderer)).toContain("概念图连线补齐");
    expect(allText(renderer)).not.toContain("主流程按钮太小");

    const focusCountBefore = focusCalls.length;
    // Simulate direct 2D canvas focus on "main-flow"
    const mountOpts = host.mount as { onActiveArtboardChange?(id: string): void } | null;
    expect(typeof mountOpts?.onActiveArtboardChange).toBe("function");
    await act(async () => { mountOpts!.onActiveArtboardChange!("main-flow"); });

    // Floating action bar and drawer "仅本页" immediately track "main-flow" without re-invoking focusBoard
    expect(renderer.root.find(n => n.props?.testID === "artboard-actions-bar").findAllByType("Text" as never).map(n => n.children.join("")).join(" ")).toContain("端到端主线");
    expect(allText(renderer)).toContain("主流程按钮太小");
    expect(allText(renderer)).not.toContain("概念图连线补齐");
    expect(focusCalls.length).toBe(focusCountBefore);
    await act(async () => renderer.unmount());
  });

  it("closes desktop rename & delete artboard modals on Escape without bubbling out to close the canvas modal", async () => {
    host.handlers.set("project-notes.canvas.get_design", async () =>
      makeView({ workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [] } }),
    );
    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const previousWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        if (type === "keydown") listeners.set(type, handler);
      },
      removeEventListener: (type: string) => { listeners.delete(type); },
    };
    resetKeyScopes();
    const outerCanvasClose = vi.fn();
    const unregisterOuter = registerKeyScope(KEY_SCOPE_PRIORITY.MODAL, (event) => {
      if (event.key !== "Escape") return false;
      outerCanvasClose();
      return true;
    });
    const dispatchEsc = async () => {
      const handler = listeners.get("keydown")!;
      await act(async () => { handler({ key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() }); });
    };
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const renderer = await act(async () =>
        create(canvasElement(client, entry, { initialArtboardId: "concept-map" }) as never, { createNodeMock: () => ({}) }),
      );
      await waitFor(() => renderer.root.findAll(n => n.props?.testID === "artboard-edit-trigger").length === 1);

      // 1. Rename modal consumes Escape without triggering outer canvas modal close
      await act(async () => { renderer.root.find(n => n.props?.testID === "artboard-edit-trigger").props.onPress(); });
      expect(renderer.root.findAll(n => n.props?.testID === "desktop-edit-artboard-modal")).toHaveLength(1);
      await dispatchEsc();
      expect(renderer.root.findAll(n => n.props?.testID === "desktop-edit-artboard-modal")).toHaveLength(0);
      expect(outerCanvasClose).not.toHaveBeenCalled();

      // 2. Delete modal consumes Escape without triggering outer canvas modal close
      await act(async () => { renderer.root.find(n => n.props?.testID === "artboard-delete-trigger").props.onPress(); });
      expect(renderer.root.findAll(n => n.props?.testID === "desktop-delete-artboard-modal")).toHaveLength(1);
      await dispatchEsc();
      expect(renderer.root.findAll(n => n.props?.testID === "desktop-delete-artboard-modal")).toHaveLength(0);
      expect(outerCanvasClose).not.toHaveBeenCalled();

      // 3. Subsequent Escape with no child modal open reaches outer MODAL scope
      await dispatchEsc();
      expect(outerCanvasClose).toHaveBeenCalledTimes(1);
      await act(async () => renderer.unmount());
    } finally {
      unregisterOuter();
      resetKeyScopes();
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = previousWindow;
    }
  });

  it("requires Shift+C to clear ink strokes while single 'c' always switches to comment mode, emits onActiveArtboardChange, and keeps canvas copy purified", () => {
    const winListeners = new Map<string, (ev: unknown) => void>();
    const makeFakeNode = () => ({
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      classList: { toggle: () => undefined },
      setAttribute: () => undefined,
      replaceChildren: () => undefined,
      append: () => undefined,
      contains: () => true,
      hidden: false,
      style: {} as Record<string, string>,
      dataset: {} as Record<string, string>,
    });
    class FakeIframe {}
    const frameSource = { postMessage: vi.fn() };
    const fakeFrame = Object.assign(new FakeIframe(), { contentWindow: frameSource });
    const board = { view: { id: "main-flow", file: "main-flow.html" }, frame: fakeFrame, ready: false, editing: false };
    const fakeDoc = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      activeElement: fakeFrame,
    };
    const clearInk = vi.fn();
    const activeChanges: string[] = [];
    let mode: ActiveCanvasMode = "move";

    const ctrl = bindCanvasInteractions({
      win: {
        addEventListener: (type: string, fn: (ev: unknown) => void) => winListeners.set(type, fn),
        removeEventListener: () => undefined,
        HTMLElement: class {},
        HTMLIFrameElement: FakeIframe,
        Node: class {},
      } as never,
      doc: fakeDoc as never,
      root: makeFakeNode() as never,
      dom: { el: makeFakeNode as never, button: makeFakeNode as never },
      t: (k) => k,
      boards: new Map([["main-flow", board as never]]),
      controls: {
        floatDock: makeFakeNode() as never,
        floatCamera: makeFakeNode() as never,
        floatInspect: makeFakeNode() as never,
        minimapButton: makeFakeNode() as never,
        laserButton: makeFakeNode() as never,
        penButton: makeFakeNode() as never,
        dockInk: makeFakeNode() as never,
      },
      viewportCtrl: {
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        resizeBoard: () => undefined,
        toScreen: () => ({ x: 0, y: 0, width: 10, height: 10 }),
        wheel: () => undefined,
        panFrom: () => undefined,
        stopMiddlePanIfActive: () => undefined,
        focusBoard: () => undefined,
        setSpaceHeld: () => undefined,
        isSpaceHeld: () => false,
      } as never,
      minimapCtrl: null,
      storyCtrl: { toggle: () => undefined, isActive: () => false, step: () => undefined, fitOverview: () => undefined } as never,
      popoverCtrl: { open: vi.fn(), isOpen: () => false, isNew: () => false, close: () => undefined } as never,
      menuCtrl: { openShortcuts: () => undefined, isModalOpen: () => false, closeModal: () => undefined } as never,
      history: { queueMove: vi.fn(), textEdited: vi.fn(), undo: vi.fn(), redo: vi.fn() } as never,
      ink: { getTool: () => "pen", setTool: () => undefined, hasStrokes: () => true, getColor: () => "#000", setColor: () => undefined, undo: () => undefined, clear: clearInk } as never,
      getDesign: () => makeView() as never,
      isReadOnly: () => false,
      getMode: () => mode,
      setMode: (next) => { mode = next; },
      togglePreview: vi.fn(),
      getGuides: () => false,
      setGuides: vi.fn(),
      getGrayscale: () => false,
      setGrayscale: vi.fn(),
      getInteractHeld: () => false,
      setInteractHeld: vi.fn(),
      post: vi.fn(),
      broadcast: vi.fn(),
      linkTitles: () => [],
      sendTweaks: vi.fn(),
      sendPins: vi.fn(),
      onActiveArtboardChange: (id) => activeChanges.push(id),
      toast: vi.fn(),
    });

    const onMsg = winListeners.get("message")!;
    // Single 'c' with active pen & strokes switches to comment mode and NEVER clears strokes
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "key", key: "c", meta: false, shift: false } });
    expect(mode).toBe("comment");
    expect(clearInk).not.toHaveBeenCalled();

    // Shift+C clears strokes without altering mode
    mode = "move";
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "key", key: "C", meta: false, shift: true } });
    expect(clearInk).toHaveBeenCalledTimes(1);
    expect(mode).toBe("move");

    // Runtime events & iframe window blur notify onActiveArtboardChange
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "pick", picked: { path: "body", tag: "div", text: "x", html: "<div/>", rect: { x: 0, y: 0, width: 10, height: 10 } }, viewport: { x: 0, y: 0, width: 10, height: 10 } } });
    onMsg({ source: frameSource, data: { mark: PROTOCOL_MARK, type: "editing", on: true } });
    winListeners.get("blur")!({});
    expect(activeChanges).toEqual(["main-flow", "main-flow", "main-flow"]);
    ctrl.destroy();

    // Purified locale copy assertions (symmetric keys, zero leaked engineering jargon)
    expect(Object.keys(canvasZh).sort()).toEqual(Object.keys(canvasEn).sort());
    expect(canvasZh.notMovable).not.toContain("data-dc-id");
    expect(canvasEn.notMovable).not.toContain("data-dc-id");
    expect(canvasZh.shortcutSnapNamed).not.toContain("data-dc-id");
    expect(canvasEn.shortcutSnapNamed).not.toContain("data-dc-id");
    expect(canvasZh.tweaksHint).not.toContain("tweaks.css");
    expect(canvasEn.tweaksHint).not.toContain("tweaks.css");
    expect(canvasZh.artboardPrev).toBe("上一页");
    expect(canvasZh.artboardNext).toBe("下一页");
    expect(canvasZh.mobileBranchPlaceholder).toBe("分支名，如 极简版 / 方案B");
  });

  it("blocks Escape from closing DesktopMetaLinksModal while saving and deduplicates same-tick handleSaveArtboardContent double-clicks", async () => {
    let rejectMetaSave!: (err: Error) => void;
    let resolveContentSave!: (value: unknown) => void;
    const contentSaveCalls: Array<Record<string, unknown>> = [];

    host.handlers.set("project-notes.canvas.get_design", async () =>
      makeView({ workflow: { ...workflowBase, state: "drafting", activeBaseline: null, baselines: [], decisions: [] } }),
    );
    host.handlers.set("project-notes.taxonomy.read", async () => ({
      version: 1,
      revision: 1,
      pools: [{ id: "pool-core", name: "核心体验", color: "blue", order: 0, createdAt: "" }],
      filters: [],
    }));
    host.handlers.set("project-notes.dashboard", async () => ({
      unchanged: false,
      boards: [{ projectId: "prj_x", revision: 1, items: [] }],
    }));
    host.handlers.set("project-notes.design-library.update-meta", async () => new Promise((_resolve, reject) => {
      rejectMetaSave = reject;
    }));
    host.handlers.set(getArtboardSource.name, async () => ({
      rawHtml: "<main><h1>初稿</h1></main>",
      source: "src-lock-1",
      isBlocksTemplate: false,
    }));
    host.handlers.set(saveArtboardContent.name, async (input) => {
      contentSaveCalls.push(input as Record<string, unknown>);
      return new Promise((resolve) => { resolveContentSave = resolve; });
    });

    const listeners = new Map<string, (event: Record<string, unknown>) => void>();
    const previousWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => {
        if (type === "keydown") listeners.set(type, handler);
      },
      removeEventListener: (type: string) => { listeners.delete(type); },
    };
    resetKeyScopes();
    const outerCanvasClose = vi.fn();
    const unregisterOuter = registerKeyScope(KEY_SCOPE_PRIORITY.MODAL, (event) => {
      if (event.key !== "Escape") return false;
      outerCanvasClose();
      return true;
    });
    const dispatchEsc = async () => {
      const handler = listeners.get("keydown")!;
      await act(async () => { handler({ key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() }); });
    };

    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const renderer = await act(async () =>
        create(canvasElement(client, entry, { initialArtboardId: "concept-map" }) as never, { createNodeMock: () => ({}) }),
      );
      await waitFor(() =>
        host.mount !== null
        && renderer.root.findAll(n => n.props?.testID === "artboard-edit-content-btn").length === 1,
      );
      const onTopEscape = (host.mount as { onTopEscape?: () => boolean } | null)?.onTopEscape;
      expect(typeof onTopEscape).toBe("function");

      // 1. Open DesktopMetaLinksModal from overview and start saving -> Escape must NOT close while busy.
      await press(renderer, "00 总览与决策");
      await waitFor(() => renderer.root.findAll(n => n.props?.testID === "overview-edit-links-btn").length === 1);
      await act(async () => { renderer.root.find(n => n.props?.testID === "overview-edit-links-btn").props.onPress(); });
      await waitFor(() => renderer.root.findAll(n => n.props?.testID === "meta-links-save-btn").length === 1);

      await act(async () => { renderer.root.find(n => n.props?.testID === "meta-links-save-btn").props.onPress(); });
      await waitFor(() => host.calls.some(c => c.name === "project-notes.design-library.update-meta"));

      await dispatchEsc();
      expect(renderer.root.findAll(n => n.props?.testID === "desktop-meta-links-modal")).toHaveLength(1);
      let handled = false;
      await act(async () => { handled = onTopEscape!(); });
      expect(handled).toBe(true);
      expect(renderer.root.findAll(n => n.props?.testID === "desktop-meta-links-modal")).toHaveLength(1);
      expect(outerCanvasClose).not.toHaveBeenCalled();

      // Once save settles (error keeps modal open, busy -> false), Escape closes cleanly.
      await act(async () => { rejectMetaSave(new Error("保存失败")); });
      await waitFor(() => renderer.root.find(n => n.props?.testID === "meta-links-save-btn").props.disabled === false);
      await act(async () => { await Promise.resolve(); });
      await act(async () => { handled = onTopEscape!(); });
      expect(handled).toBe(true);
      expect(renderer.root.findAll(n => n.props?.testID === "desktop-meta-links-modal")).toHaveLength(0);

      // 2. Same-tick double-click on edit-content-submit fires ONLY 1 save_artboard_content RPC.
      await press(renderer, "白板");
      await waitFor(() => renderer.root.findAll(n => n.props?.testID === "artboard-edit-content-btn").length === 1);
      await act(async () => { renderer.root.find(n => n.props?.testID === "artboard-edit-content-btn").props.onPress(); });
      await waitFor(() => renderer.root.findAll(n => n.props?.testID === "edit-content-html-input").length === 1);

      const submitBtn = renderer.root.find(n => n.props?.testID === "edit-content-submit");
      await act(async () => {
        submitBtn.props.onPress();
        submitBtn.props.onPress();
        await Promise.resolve();
      });
      await waitFor(() => contentSaveCalls.length === 1);
      expect(contentSaveCalls).toHaveLength(1);
      expect(host.calls.filter(c => c.name === saveArtboardContent.name)).toHaveLength(1);

      await act(async () => {
        resolveContentSave({ artboard: artboardsMeta[0]!, html: "<main><h1>初稿</h1></main>" });
      });
      await waitFor(() => renderer.root.findAll(n => n.props?.testID === "desktop-edit-content-modal").length === 0);
      expect(contentSaveCalls).toHaveLength(1);
      await act(async () => renderer.unmount());
    } finally {
      unregisterOuter();
      resetKeyScopes();
      if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = previousWindow;
    }
  });
});
