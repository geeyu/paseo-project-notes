import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);
import type { DesignView } from "../shared/canvas/rpc";
import type { CallRpc } from "../client/canvas/types";

const host = vi.hoisted(() => ({
  calls: [] as Array<{ name: string; input: unknown }>,
  toasts: [] as string[],
  sent: [] as string[],
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator",
  SafeAreaView: "SafeAreaView", KeyboardAvoidingView: "KeyboardAvoidingView", Image: "Image", ScrollView: "ScrollView",
  Platform: { OS: "ios" },
  StyleSheet: { hairlineWidth: 1 },
  PanResponder: { create: () => ({ panHandlers: {} }) },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: async () => undefined,
  usePaseo: () => ({ agents: { ref: () => ({ send: async (text: string) => { host.sent.push(text); }, reload: async () => undefined }) } }),
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    await contract.input.parseAsync(input);
    throw new Error(`unexpected host rpc ${contract.name}`);
  },
}));
vi.mock("@getpaseo/plugin/client/ui", () => {
  const HtmlFrame = forwardRef((props: Record<string, unknown>, ref) => {
    useImperativeHandle(ref, () => ({ postMessage() {} }));
    return createElement("HtmlFrame", props);
  });
  const Modal = Object.assign(
    () => { throw new Error("native Modal must not be rendered"); },
    { Content: () => { throw new Error("native Modal.Content must not be rendered"); } },
  );
  return {
    Icon: "Icon",
    Modal,
    ScrollView: "ScrollView",
    HtmlFrame,
    copyText: async () => undefined,
    useToast: () => ({
      show: (message: string, options?: { variant?: string }) => { host.toasts.push(options?.variant === "success" ? `success:${message}` : message); },
      error: (message: string) => { host.toasts.push(`error:${message}`); },
    }),
  };
});

const { MobileCanvasPanel } = await import("../client/canvas/mobile");
const { disposePluginQueryClient } = await import("../client/queries/keys");

const theme = {
  colors: Object.fromEntries(
    ["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusDanger", "statusSuccess", "statusWarning"].map((key) => [key, "#111111"]),
  ),
} as never;
const t = (key: string, values?: Record<string, string | number>) => (values ? `${key}:${JSON.stringify(values)}` : key);

const STAGES: DesignView["stages"] = [
  { id: "concept", title: "01 概念与边界", kind: "concept", order: 0 },
  { id: "flow", title: "03 完整流程", kind: "flow", order: 1 },
];
const ARTBOARDS: NonNullable<DesignView["manifest"]>["artboards"] = [
  { id: "a1", title: "概念图", file: "a1.html", width: 1440, stageId: "concept", layout: "flow" },
  { id: "a2", title: "主流程", file: "a2.html", width: 1440, stageId: "flow", layout: "diagram" },
];
const REPORTS: DesignView["reports"] = [
  {
    id: "r-research-1", title: "前期调研", kind: "research", format: "markdown", file: "reports/research.md",
    summary: "现状梳理", baselineVersion: null, createdBy: "agent",
    createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z",
  },
  {
    id: "r-compare-1", title: "验收对照", kind: "verify", format: "compare", file: "reports/verify-v1.json",
    summary: "实现对照", baselineVersion: "v1.0", createdBy: "agent",
    createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z",
  },
];

function workflow(overrides: Partial<DesignView["workflow"]> = {}): DesignView["workflow"] {
  return {
    version: 1,
    state: "drafting",
    activeBaseline: null,
    workingVersion: "v1.0",
    pendingChanges: [],
    baselines: [],
    decisions: [],
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

function makeDesign(options: { workflow?: Partial<DesignView["workflow"]>; devAgents?: DesignView["devAgents"]; reports?: DesignView["reports"]; comments?: DesignView["comments"] } = {}): DesignView {
  return {
    slug: "demo",
    directory: "/tmp/designs/demo",
    version: "v1",
    error: null,
    commentsError: null,
    tweakValues: {},
    manifest: {
      version: 1,
      title: "项目插件重设计",
      kind: "prototype",
      description: "重做手机端设计稿阅读体验",
      overview: {
        goal: "重做手机端设计稿阅读体验",
        audience: "产品与研发",
        inScope: ["总览与决策", "画板阅读"],
        outOfScope: ["桌面白板"],
      },
      stages: STAGES,
      artboards: ARTBOARDS,
    },
    stages: STAGES,
    workflow: workflow(options.workflow),
    reports: options.reports ?? REPORTS,
    devAgents: options.devAgents ?? [],
    revisions: [],
    comments: options.comments ?? [],
    artboards: ARTBOARDS.map((artboard) => ({
      ...artboard,
      kind: "html" as const,
      html: `<main data-dc-id="main">${artboard.title}</main>`,
      image: null,
      error: null,
      version: "v1",
      source: "s1",
    })),
  };
}

let current = makeDesign();
const reportBodies: Record<string, unknown> = {
  "r-research-1": {
    markdown: "# 调研结论\n\n这是前期调研的正文。\n\n- 要点一\n- 要点二\n\n```bash\ndesign_check --slug demo\n```",
  },
  "r-compare-1": {
    compare: {
      verdict: "pass",
      summary: "整体还原度良好",
      pairs: [{ title: "首页对照", artboardId: "a1", referenceFile: "references/ref-a1.webp", matched: true }],
      checklist: [{ id: "c1", label: "按钮可点击", checked: true, evidence: "截图 1" }],
    },
  },
};

const handlers: Record<string, (input: never) => unknown> = {
  "project-notes.canvas.list_designs": () => ({
    initialized: true,
    designs: [{ slug: "demo", title: current.manifest?.title ?? "demo", kind: "prototype", artboards: 2, openComments: 0, error: null }],
    version: "v1",
  }),
  "project-notes.canvas.get_design_version": () => ({ version: current.version }),
  "project-notes.canvas.get_design": () => current,
  "project-notes.canvas.get_report": (rawInput) => {
    const input = rawInput as unknown as { reportId: string };
    const meta = current.reports.find((report) => report.id === input.reportId);
    if (!meta) throw new Error(`missing report ${input.reportId}`);
    return { meta, ...(reportBodies[input.reportId] as object) };
  },
  "project-notes.canvas.resolve_decision": (rawInput) => {
    const input = rawInput as unknown as { decisionId: string; chosenOptionId: string | null };
    const index = current.workflow.decisions.findIndex((decision) => decision.id === input.decisionId);
    const existing = current.workflow.decisions[index]!;
    const decision = { ...existing, status: "resolved" as const, chosenOptionId: input.chosenOptionId, resolvedAt: "2026-12-19T01:00:00.000Z" };
    const decisions = [...current.workflow.decisions];
    decisions[index] = decision;
    current = { ...current, workflow: { ...current.workflow, decisions, updatedAt: decision.resolvedAt } };
    return { decision, workflow: current.workflow };
  },
  "project-notes.canvas.approve_design": (rawInput) => {
    const input = rawInput as unknown as { acceptRecommendedDefaults?: boolean; requestId: string; syncedAgentId?: string };
    const wf = current.workflow;
    const version = wf.state === "revising" ? wf.workingVersion : wf.workingVersion || "v1.0";
    const decisions = wf.decisions.map((decision) =>
      decision.status === "open" && decision.blocking && input.acceptRecommendedDefaults
        ? { ...decision, status: "resolved" as const, chosenOptionId: decision.options.find((option) => option.recommended)?.id ?? decision.options[0]?.id ?? null, resolvedAt: "2026-12-19T01:00:00.000Z" }
        : decision,
    );
    const baseline = {
      version,
      commit: "abcdef1234567890",
      approvedAt: "2026-12-19T01:00:00.000Z",
      changes: wf.pendingChanges,
      syncedAgentIds: input.syncedAgentId ? [input.syncedAgentId] : [],
    };
    current = {
      ...current,
      workflow: { ...wf, state: "approved", activeBaseline: version, workingVersion: version, pendingChanges: [], baselines: [...wf.baselines, baseline], decisions, updatedAt: baseline.approvedAt },
    };
    return { workflow: current.workflow, baseline, snapshotCommit: baseline.commit };
  },
  "project-notes.canvas.sync_revision_to_dev": (rawInput) => {
    const input = rawInput as unknown as { baselineVersion: string; requestId: string; targetAgentId?: string };
    const target = input.targetAgentId ?? "dev-1";
    const baselines = current.workflow.baselines.map((baseline) =>
      baseline.version === input.baselineVersion ? { ...baseline, syncedAgentIds: [...new Set([...baseline.syncedAgentIds, target])] } : baseline,
    );
    const devAgents = current.devAgents.map((agent) =>
      agent.agentId === target ? { ...agent, syncedVersion: input.baselineVersion } : agent,
    );
    current = { ...current, workflow: { ...current.workflow, baselines }, devAgents };
    return { syncedAgentId: target, sentMessagePreview: "已更新到 v1.1", workflow: current.workflow };
  },
  "project-notes.canvas.start_revision": () => {
    current = { ...current, workflow: { ...current.workflow, state: "revising", workingVersion: "v1.1" } };
    return { workflow: current.workflow };
  },
  "project-notes.canvas.discard_revision": () => {
    current = { ...current, workflow: { ...current.workflow, state: "approved", workingVersion: current.workflow.activeBaseline ?? "v1.0", pendingChanges: [] } };
    return { workflow: current.workflow };
  },
  "project-notes.canvas.publish_design": () => ({ id: "pub-1", url: "http://192.168.1.20:18788/s/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/", title: "项目插件重设计", artboards: [], snapshotCreated: true }),
  "project-notes.canvas.handoff_design": () => ({ prompt: "按设计实现首页" }),
  "project-notes.canvas.add_comment": () => ({ comment: { id: "c-bbbb", number: 2, body: "意见", anchor: { artboardId: "a1", path: "body", tag: "body", text: "", html: "", rect: { x: 0, y: 0, width: 1, height: 1 } }, status: "pending", createdAt: 1 } }),
  "project-notes.canvas.mark_comments_sent": () => ({}),
};

function makeRpc(): CallRpc {
  return (async (contract: PluginRpcContract, input: unknown) => {
    const parsed = await contract.input.parseAsync(input);
    host.calls.push({ name: contract.name, input: parsed });
    const handler = handlers[contract.name];
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed as never));
  }) as CallRpc;
}

const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
};

const isPressable = (node: { type: unknown }) => node.type === "Pressable";
const labels = (renderer: ReactTestRenderer): string[] =>
  renderer.root.findAll((node) => typeof node.props.accessibilityLabel === "string" && isPressable(node)).map((node) => node.props.accessibilityLabel as string);
const treeText = (renderer: ReactTestRenderer): string => JSON.stringify(renderer.toJSON());

const trackedRenderers = new Set<ReactTestRenderer>();

async function mountPanel(overrides: Record<string, unknown> = {}) {
  const openAgent = vi.fn();
  const onStartImplementation = vi.fn(async () => "agent" as const);
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      createElement(MobileCanvasPanel, {
        theme,
        workspaceId: "pn:key:note-00000000-0000-4000-8000-000000000001",
        initialSlug: "demo",
        agentId: "agent-design",
        sendDisabledReason: null,
        t,
        rpc: makeRpc(),
        openAgent,
        onStartImplementation,
        ...overrides,
      } as never),
      { unstable_isConcurrent: true } as never,
    );
  });
  trackedRenderers.add(renderer);
  await flush();
  return { renderer, openAgent, onStartImplementation };
}

async function press(renderer: ReactTestRenderer, predicate: (label: string, node: ReactTestInstance) => boolean) {
  const target = renderer.root.findAll((node) => isPressable(node) && typeof node.props.accessibilityLabel === "string" && predicate(node.props.accessibilityLabel as string, node))[0];
  if (!target) throw new Error(`no pressable matching labels: ${labels(renderer).join(", ")}`);
  await act(async () => { await target.props.onPress(); });
  await flush();
}

const pressLabel = (renderer: ReactTestRenderer, label: string) => press(renderer, (value) => value === label);

beforeEach(() => {
  host.calls.length = 0;
  host.toasts.length = 0;
  host.sent.length = 0;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  for (const renderer of [...trackedRenderers]) {
    trackedRenderers.delete(renderer);
    await act(async () => { renderer.unmount(); });
  }
  disposePluginQueryClient();
});

describe("mobile canvas flow", () => {
  it("lands on overview for in-review designs and on the first artboard for plain drafts", async () => {
    current = makeDesign({ workflow: { state: "in_review", workingVersion: "v1.0", decisions: [] } });
    const first = await mountPanel();
    const overviewText = treeText(first.renderer);
    expect(overviewText).toContain("overviewGoalTitle");
    expect(overviewText).toContain("重做手机端设计稿阅读体验");
    expect(overviewText).toContain("overviewDecisionsTitle");
    expect(overviewText).toContain("01 概念与边界");
    expect(overviewText).toContain("前期调研");
    expect(overviewText).toContain("statusInReview");
    expect(labels(first.renderer)).toEqual(expect.arrayContaining(["actionConfirmDesign", "catalog", "mobileStartReading"]));
    expect(labels(first.renderer)).not.toContain("annotate");
    // Tapping "开始看图" opens the first artboard in normal reading mode (annotate = false).
    await pressLabel(first.renderer, "mobileStartReading");
    expect(treeText(first.renderer)).toContain("概念图");
    expect(labels(first.renderer)).toContain("annotate");
    expect(treeText(first.renderer)).not.toContain("annotateDone");
    await act(async () => first.renderer.unmount());
    disposePluginQueryClient();

    current = makeDesign({ workflow: { state: "drafting" } });
    const second = await mountPanel();
    const artboardText = treeText(second.renderer);
    expect(artboardText).toContain("概念图");
    expect(labels(second.renderer)).toEqual(expect.arrayContaining(["actionConfirmDesign", "catalog", "annotate"]));
    expect(artboardText).not.toContain("overviewGoalTitle");
  });

  it("resolves a decision through resolveDecision and lets a resolved decision be changed", async () => {
    current = makeDesign({
      workflow: {
        state: "in_review",
        decisions: [
          {
            id: "d-aaaa",
            title: "手机端首屏默认落点",
            blocking: true,
            options: [
              { id: "opt-a", label: "方案 A" },
              { id: "opt-b", label: "方案 B", recommended: true },
            ],
            status: "open",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
      },
    });
    const { renderer } = await mountPanel();
    expect(treeText(renderer)).not.toContain("d-aaaa · ");
    expect(treeText(renderer)).toContain("手机端首屏默认落点");
    await pressLabel(renderer, "方案 B");
    await pressLabel(renderer, "overviewResolveDecision");
    const resolvedCall = host.calls.find((call) => call.name === "project-notes.canvas.resolve_decision");
    expect(resolvedCall?.input).toMatchObject({ workspaceId: "pn:key:note-00000000-0000-4000-8000-000000000001", slug: "demo", decisionId: "d-aaaa", chosenOptionId: "opt-b" });
    expect(treeText(renderer)).toContain("overviewDecisionResolved");
    expect(labels(renderer)).toContain("overviewUpdateDecision");

    await pressLabel(renderer, "方案 A");
    await pressLabel(renderer, "overviewUpdateDecision");
    const calls = host.calls.filter((call) => call.name === "project-notes.canvas.resolve_decision");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.input).toMatchObject({ decisionId: "d-aaaa", chosenOptionId: "opt-a" });
  });

  it("opens the chapter drawer, jumps to an artboard with its smart view mode, and opens an attached report", async () => {
    current = makeDesign({ workflow: { state: "in_review" } });
    const { renderer } = await mountPanel();
    await pressLabel(renderer, "catalog");
    expect(treeText(renderer)).toContain("catalogOverview");
    expect(treeText(renderer)).toContain("01 概念与边界");
    expect(treeText(renderer)).toContain("03 完整流程");
    expect(treeText(renderer)).toContain("catalogReports");
    await press(renderer, (label) => label.startsWith("showArtboard") && label.includes("主流程"));
    expect(treeText(renderer)).toContain("主流程");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["catalog", "actionConfirmDesign"]));
    expect(treeText(renderer)).toContain("2/2");
    expect(treeText(renderer)).toContain("directoryCatalog");
    expect(treeText(renderer)).not.toContain("03 完整流程 · 1/1");

    await pressLabel(renderer, "more");
    const desktop = renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "menuViewDesktop ✓")[0]!;
    const phone = renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "menuViewPhone")[0]!;
    expect(desktop).toBeTruthy();
    expect(phone).toBeTruthy();
    expect(Boolean(desktop.props.disabled)).toBe(false);
    expect(Boolean(phone.props.disabled)).toBe(false);
    await act(async () => { await phone.props.onPress(); });
    await flush();

    await pressLabel(renderer, "more");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["menuViewPhone ✓", "menuViewDesktop"]));
    await pressLabel(renderer, "close");

    await pressLabel(renderer, "catalog");
    await press(renderer, (label) => label === "前期调研");
    const reportCall = host.calls.find((call) => call.name === "project-notes.canvas.get_report");
    expect(reportCall?.input).toMatchObject({ slug: "demo", reportId: "r-research-1" });
    expect(treeText(renderer)).toContain("调研结论");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["actionBackOverview", "actionShare", "catalog"]));
    expect(treeText(renderer)).toContain("directoryReport");
    expect(labels(renderer)).not.toContain("annotate");
    expect(labels(renderer)).not.toContain("comments");
  });

  it("blocks confirm on open blocking decisions with a way back, then accepts recommended defaults and locks the baseline", async () => {
    current = makeDesign({
      workflow: {
        state: "in_review",
        decisions: [
          {
            id: "d-bbbb",
            title: "首屏默认落点",
            blocking: true,
            options: [{ id: "opt-a", label: "落总览", recommended: true }, { id: "opt-b", label: "落第一张" }],
            status: "open",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
      },
    });
    const { renderer } = await mountPanel();
    await pressLabel(renderer, "actionConfirmDesign");
    expect(treeText(renderer)).toContain("blockingDecisionsTitle");
    expect(treeText(renderer)).toContain("confirmDesignBody");
    await pressLabel(renderer, "goResolveDecisions");
    expect(treeText(renderer)).toContain("overviewDecisionsTitle");

    await pressLabel(renderer, "actionConfirmDesign");
    await pressLabel(renderer, "acceptRecommendedAndConfirm");
    const approve = host.calls.find((call) => call.name === "project-notes.canvas.approve_design");
    expect(approve?.input).toMatchObject({ workspaceId: "pn:key:note-00000000-0000-4000-8000-000000000001", slug: "demo", acceptRecommendedDefaults: true });
    expect((approve?.input as { requestId: string }).requestId).toMatch(/^approve-/);
    expect(treeText(renderer)).toContain("statusApproved");
    expect(labels(renderer)).toContain("actionStartImplementation");
    expect(host.toasts).toEqual(expect.arrayContaining([expect.stringContaining("approvedToast")]));
  });

  it("confirms a design without blocking decisions using a plain confirmation", async () => {
    current = makeDesign({ workflow: { state: "in_review" } });
    const { renderer } = await mountPanel();
    await pressLabel(renderer, "actionConfirmDesign");
    expect(treeText(renderer)).not.toContain("blockingDecisionsTitle");
    await pressLabel(renderer, "confirm");
    const approve = host.calls.find((call) => call.name === "project-notes.canvas.approve_design");
    expect(approve?.input).not.toHaveProperty("acceptRecommendedDefaults");
    expect(treeText(renderer)).toContain("statusApproved");
  });

  it("keeps workflow actions available for a live design with no agent while gating comment sending", async () => {
    current = makeDesign({
      workflow: {
        state: "in_review",
        decisions: [
          {
            id: "d-null01",
            title: "首屏默认落点",
            blocking: true,
            options: [{ id: "opt-a", label: "方案 A", recommended: true }, { id: "opt-b", label: "方案 B" }],
            status: "open",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
      },
      comments: [
        {
          id: "c-pending",
          number: 1,
          body: "按钮太小",
          anchor: { artboardId: "a1", path: "body", tag: "body", text: "", html: "", rect: { x: 0, y: 0, width: 1, height: 1 } },
          status: "pending",
          createdAt: 1,
        },
      ],
    });
    const { renderer } = await mountPanel({ agentId: null, sendDisabledReason: "noAgent" });
    expect(treeText(renderer)).not.toContain("statusArchived");
    expect(labels(renderer)).toContain("actionConfirmDesign");

    await pressLabel(renderer, "方案 A");
    await pressLabel(renderer, "overviewResolveDecision");
    await pressLabel(renderer, "actionConfirmDesign");
    await pressLabel(renderer, "confirm");
    expect(host.calls.some((call) => call.name === "project-notes.canvas.approve_design")).toBe(true);
    expect(treeText(renderer)).toContain("statusApproved");

    await pressLabel(renderer, "comments");
    expect(treeText(renderer)).toContain("noAgent");
    const send = renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "send")[0]!;
    expect(send.props.disabled).toBe(true);
    await act(async () => renderer.unmount());
  });

  it("notifies the active conversation and closes the canvas when development starts in chat", async () => {
    current = makeDesign({
      workflow: {
        state: "approved",
        activeBaseline: "v1.0",
        workingVersion: "v1.0",
        baselines: [{ version: "v1.0", commit: "abc1234", approvedAt: "2026-12-19T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
      },
    });
    const onClose = vi.fn();
    const onStartImplementation = vi.fn(async () => "chat" as const);
    const { renderer } = await mountPanel({ onClose, onStartImplementation });
    await pressLabel(renderer, "actionStartImplementation");
    expect(onStartImplementation).toHaveBeenCalledWith({ slug: "demo", title: "项目插件重设计", prompt: "按设计实现首页" });
    expect(host.toasts).toContain("success:implementationChatStartedToast");
    expect(onClose).toHaveBeenCalledTimes(1);
    const notice = renderer.root.findAll((node) => node.props.accessibilityLabel === "inlineNotice")[0];
    expect(notice).toBeTruthy();
    expect(treeText(renderer)).toContain("implementationChatStartedToast");
    await act(async () => renderer.unmount());
  });

  it("shows an inline notice inside the mobile panel when starting implementation fails", async () => {
    current = makeDesign({
      workflow: {
        state: "approved",
        activeBaseline: "v1.0",
        workingVersion: "v1.0",
        baselines: [{ version: "v1.0", commit: "abc1234", approvedAt: "2026-12-19T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
      },
    });
    const onStartImplementation = vi.fn(async () => { throw new Error("agent gone"); });
    const { renderer } = await mountPanel({ onStartImplementation });
    await pressLabel(renderer, "actionStartImplementation");
    expect(renderer.root.findAll((node) => node.props.accessibilityLabel === "inlineNotice")).toHaveLength(1);
    expect(treeText(renderer)).toContain("startImplementationFailed");
    expect(treeText(renderer)).toContain("agent gone");
    await act(async () => renderer.unmount());
  });

  it("approves from the active conversation, sends the handoff once to it, and closes the dialog", async () => {
    current = makeDesign({ workflow: { state: "in_review", workingVersion: "v1.0" } });
    const onClose = vi.fn();
    const onStartImplementation = vi.fn(async () => "chat" as const);
    const { renderer } = await mountPanel({ agentId: "agent-chat-1", onClose, onStartImplementation });
    await pressLabel(renderer, "actionConfirmDesign");
    await pressLabel(renderer, "confirm");
    const approve = host.calls.find((call) => call.name === "project-notes.canvas.approve_design");
    expect(approve?.input).toMatchObject({ slug: "demo", syncedAgentId: "agent-chat-1" });
    expect(host.calls.filter((call) => call.name === "project-notes.canvas.handoff_design")).toHaveLength(1);
    expect(onStartImplementation).toHaveBeenCalledTimes(1);
    expect(onStartImplementation).toHaveBeenCalledWith({ slug: "demo", title: "项目插件重设计", prompt: "按设计实现首页" });
    expect(host.calls.some((call) => call.name === "project-notes.canvas.sync_revision_to_dev")).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(host.toasts).toContain("success:implementationChatStartedToast");
  });

  it("syncs the baseline explicitly to the active conversation and closes the dialog", async () => {
    current = makeDesign({
      workflow: {
        state: "approved",
        activeBaseline: "v1.1",
        workingVersion: "v1.1",
        baselines: [
          { version: "v1.0", commit: "abc1234", approvedAt: "2026-12-18T00:00:00.000Z", changes: [], syncedAgentIds: ["agent-chat-1"] },
          { version: "v1.1", commit: "def5678", approvedAt: "2026-12-19T00:00:00.000Z", changes: [{ artboardId: "a2", kind: "modified", summary: "调整主流程步骤" }], syncedAgentIds: [] },
        ],
      },
      devAgents: [{ agentId: "dev-1", title: "旧开发页", status: "idle", syncedVersion: "v1.0" }],
    });
    const onClose = vi.fn();
    const { renderer } = await mountPanel({ agentId: "agent-chat-1", onClose });
    await pressLabel(renderer, "actionSyncToDev");
    await pressLabel(renderer, "syncConfirm");
    const sync = host.calls.find((call) => call.name === "project-notes.canvas.sync_revision_to_dev");
    expect(sync?.input).toMatchObject({ slug: "demo", baselineVersion: "v1.1", targetAgentId: "agent-chat-1" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("syncs a confirmed revision to the development page and then switches the primary action to opening it", async () => {
    current = makeDesign({
      workflow: {
        state: "approved",
        activeBaseline: "v1.1",
        workingVersion: "v1.1",
        baselines: [
          { version: "v1.0", commit: "abc1234", approvedAt: "2026-12-18T00:00:00.000Z", changes: [], syncedAgentIds: ["dev-1"] },
          { version: "v1.1", commit: "def5678", approvedAt: "2026-12-19T00:00:00.000Z", changes: [{ artboardId: "a2", kind: "modified", summary: "调整主流程步骤" }], syncedAgentIds: [] },
        ],
      },
      devAgents: [{ agentId: "dev-1", title: "实现", status: "idle", syncedVersion: "v1.0" }],
    });
    const { renderer, openAgent } = await mountPanel({ agentId: null });
    expect(labels(renderer)).toContain("actionSyncToDev");
    await pressLabel(renderer, "actionSyncToDev");
    expect(treeText(renderer)).toContain("syncTitle");
    expect(treeText(renderer)).toContain("调整主流程步骤");
    await pressLabel(renderer, "syncConfirm");
    const sync = host.calls.find((call) => call.name === "project-notes.canvas.sync_revision_to_dev");
    expect(sync?.input).toMatchObject({ slug: "demo", baselineVersion: "v1.1" });
    expect((sync?.input as { requestId: string }).requestId).toMatch(/^sync-/);
    expect(labels(renderer)).toContain("actionOpenDevPage");
    await pressLabel(renderer, "actionOpenDevPage");
    expect(openAgent).toHaveBeenCalledWith("dev-1");
  });

  it("switches a compare report between screenshot pairs and checklist, and renders a markdown report natively", async () => {
    current = makeDesign({ workflow: { state: "in_review" } });
    const { renderer } = await mountPanel();
    await pressLabel(renderer, "catalog");
    await press(renderer, (label) => label === "验收对照");
    expect(treeText(renderer)).toContain("reportVerdictPass");
    expect(treeText(renderer)).toContain("首页对照");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["reportTabCompare", "reportTabChecklist", "reportShowDesign", "reportShowReference", "reportShowOverlay"]));
    await pressLabel(renderer, "reportTabChecklist");
    expect(treeText(renderer)).toContain("按钮可点击");
    expect(treeText(renderer)).toContain("截图 1");
    expect(treeText(renderer)).toContain("reportChecklistChecked");

    await pressLabel(renderer, "actionBackOverview");
    expect(treeText(renderer)).toContain("overviewStagesTitle");
    await pressLabel(renderer, "catalog");
    await press(renderer, (label) => label === "前期调研");
    expect(treeText(renderer)).toContain("调研结论");
    expect(treeText(renderer)).toContain("要点一");
    expect(treeText(renderer)).toContain("design_check --slug demo");
    expect(host.calls.filter((call) => call.name === "project-notes.canvas.get_report").map((call) => (call.input as { reportId: string }).reportId)).toEqual(["r-compare-1", "r-research-1"]);
  });
});

describe("mobile canvas block paging", () => {
  it("enters the requested artboard directly from initialArtboardId, skipping the overview", async () => {
    current = makeDesign({ workflow: { state: "in_review", workingVersion: "v1.0", decisions: [] } });
    const { renderer } = await mountPanel({ initialArtboardId: "a2" });
    const tree = treeText(renderer);
    expect(tree).toContain("主流程");
    expect(tree).toContain("2/2");
    expect(tree).toContain("directoryCatalog");
    expect(tree).not.toContain("overviewGoalTitle");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["artboardPrev", "artboardNext", "catalog"]));
    expect(renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "artboardPrev")[0]!.props.disabled).toBe(false);
    expect(renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "artboardNext")[0]!.props.disabled).toBe(true);
    await act(async () => renderer.unmount());
  });

  it("steps through the ordered chapter sequence with prev/next and disables at the ends", async () => {
    current = makeDesign({ workflow: { state: "drafting" } });
    const { renderer } = await mountPanel();
    // Draft lands on the first artboard of the ordered chapter sequence.
    expect(treeText(renderer)).toContain("概念图");
    expect(renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "artboardPrev")[0]!.props.disabled).toBe(true);
    await pressLabel(renderer, "artboardNext");
    expect(treeText(renderer)).toContain("主流程");
    expect(treeText(renderer)).toContain("2/2");
    expect(treeText(renderer)).toContain("directoryCatalog");
    expect(renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "artboardNext")[0]!.props.disabled).toBe(true);
    await pressLabel(renderer, "artboardPrev");
    expect(treeText(renderer)).toContain("概念图");
    expect(renderer.root.findAll((node) => isPressable(node) && node.props.accessibilityLabel === "artboardPrev")[0]!.props.disabled).toBe(true);
    await act(async () => renderer.unmount());
  });

  it("persists manual view-mode preference across artboard switches via capsule toggle and resets to auto from overflow menu", async () => {
    current = makeDesign({ workflow: { state: "drafting" } });
    const { renderer } = await mountPanel();

    // Lands on a1 (layout: "flow") -> auto resolves to "phone" without locked dot.
    expect(treeText(renderer)).toContain("概念图");
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-view-mode-locked-dot")).toHaveLength(0);

    // Non-immersive mode already shows ‹ 1/2 ⌃ › in MobileBottomBar, so the floating capsule does NOT duplicate it.
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-capsule-pager")).toHaveLength(0);

    // 1-tap toggle in the floating reading capsule switches to "desktop" and locks user preference.
    const modeToggle = renderer.root.find((node) => node.props?.testID === "mobile-view-mode-toggle");
    await act(async () => { modeToggle.props.onPress(); });
    await flush();
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-view-mode-locked-dot")).toHaveLength(1);

    // Enter immersive mode: MobileBottomBar hides and MobileImmersivePill exposes 1-tap ‹ 1/2 › paging.
    await pressLabel(renderer, "mobileImmersiveEnter");
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-capsule-pager")).toHaveLength(1);

    // Immersive pager steps to a2 (2/2) and back to a1 (1/2) while preserving locked "desktop" mode.
    const capsuleNext = renderer.root.find((node) => node.props?.testID === "mobile-capsule-next");
    await act(async () => { capsuleNext.props.onPress(); });
    await flush();
    expect(treeText(renderer)).toContain("主流程");

    const capsulePrev = renderer.root.find((node) => node.props?.testID === "mobile-capsule-prev");
    await act(async () => { capsulePrev.props.onPress(); });
    await flush();
    expect(treeText(renderer)).toContain("概念图");

    // Exit immersive mode: bottom bar returns, capsule pager disappears, and locked "desktop" mode stays intact.
    await pressLabel(renderer, "mobileImmersiveExit");
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-capsule-pager")).toHaveLength(0);
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-view-mode-locked-dot")).toHaveLength(1);
    await pressLabel(renderer, "more");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["menuViewDesktop ✓", "menuViewPhone", "menuViewAuto"]));

    // Choosing "menuViewAuto" clears the lock and restores a1 to automatic "phone" flow layout.
    await pressLabel(renderer, "menuViewAuto");
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-view-mode-locked-dot")).toHaveLength(0);
    await pressLabel(renderer, "more");
    expect(labels(renderer)).toEqual(expect.arrayContaining(["menuViewPhone ✓", "menuViewDesktop"]));
    expect(labels(renderer)).not.toContain("menuViewAuto");
    await act(async () => renderer.unmount());
  });

  it("collapses legacy revising onto 3-state drafting in Overview and opens Baseline History via overflow menu", async () => {
    current = makeDesign({
      workflow: {
        state: "revising",
        activeBaseline: "v1.0",
        workingVersion: "v1.1",
        baselines: [
          { version: "v1.0", commit: "abc1234", approvedAt: "2026-12-18T00:00:00.000Z", changes: [], syncedAgentIds: [] },
        ],
        pendingChanges: [{ artboardId: "a1", kind: "modified", summary: "优化首屏排版" }],
      },
    });
    const { renderer } = await mountPanel();
    // Per AC-G4, legacy `revising` converges onto `drafting`: no standalone `overviewRevising` banner or view-changes button.
    expect(treeText(renderer)).not.toContain("overviewRevising");
    expect(renderer.root.findAll((node) => node.props?.testID === "mobile-overview-view-changes")).toHaveLength(0);
    // Users still access baseline versions cleanly via the overflow menu.
    await pressLabel(renderer, "more");
    await pressLabel(renderer, "menuHistory");
    await flush();
    expect(treeText(renderer)).toContain("historyTitle");
    expect(treeText(renderer)).toContain("v1.0");
    await act(async () => renderer.unmount());
  });
});
