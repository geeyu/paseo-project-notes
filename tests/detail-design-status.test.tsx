import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import type { DesignStatus } from "../shared/launch";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  calls: [] as Array<{ name: string; input: unknown }>,
}));

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator", Platform: { OS: "web" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 }, useWindowDimensions: () => ({ width: 1200, height: 800, scale: 1, fontScale: 1 }),
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("../client/motion", () => ({ Ping: () => null, Breathe: ({ children }: { children: unknown }) => children, Flash: () => null, useChangeCount: () => 0 }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract) => async (input: unknown) => {
    const parsed = await contract.input.parseAsync(input);
    host.calls.push({ name: contract.name, input: parsed });
    const handler = host.handlers.get(contract.name);
    if (!handler) throw new Error(`unexpected ${contract.name}`);
    return contract.output.parseAsync(await handler(parsed));
  },
  usePaseo: () => ({}),
  useAgent: () => null,
}));
vi.mock("@getpaseo/plugin/client/react-native", () => {
  const Modal = Object.assign(({ open, title, children }: { open: boolean; title: string; children: ReactNode }) => open ? createElement("Modal", { title }, children) : null, { Content: ({ children }: { children: ReactNode }) => children });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => undefined, useToast: () => ({ show: () => {} }) };
});

const { DesignLine, DesignStatusCard } = await import("../client/design");
const { NoteDetail } = await import("../client/detail");

const theme = { colors: Object.fromEntries(["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"].map(key => [key, "#111111"])) } as never;
const statusBase: DesignStatus = {
  branch: null, commit: "abcdef123456", updatedAt: "2026-12-19T00:00:00.000Z", key: "note-task-1", slug: "project-ui",
  title: "项目插件重设计", lifecycleState: "in_review", activeBaseline: null, workingVersion: "v1.0", openDecisions: 2,
  openComments: 3, reportCount: 1, needsDevSync: false,
  stageArtboards: [
    { stageId: "concept", stageTitle: "01 概念与边界", artboards: [{ id: "a1", title: "概念图", changed: true }] },
    { stageId: "flow", stageTitle: "03 完整流程", artboards: [{ id: "a2", title: "主流程" }] },
  ],
  reports: [{ id: "r-verify-1", title: "实现还原验收报告", kind: "verify" }],
};
const item: BoardItem = {
  id: "00000000-0000-4000-8000-000000000001", projectId: "prj_x", kind: "task", title: "项目插件设计稿重构", body: "", status: "doing",
  priority: "normal", pinned: false, tags: [], due: null, source: null, parentId: null, poolId: null, repoId: null, workType: "requirement",
  completedAt: null, revision: 1, createdAt: "2026-12-19T00:00:00.000Z", updatedAt: "2026-12-19T00:00:00.000Z", deletedAt: null,
};
const config = {
  version: 1 as const,
  space: { mode: "per-pool" as const, isolation: "local" as const, concurrent: 1, title: "{{pool.name}}" },
  roles: { orchestrator: "implementation", designer: "implementation" },
  skills: { roots: [], default: [] },
  workflows: { default: "direct", items: { direct: { name: "通用直接实现", stages: [{ id: "implement", role: "orchestrator" }] } } },
  templates: { task: "{title}", parent: "{title}", syncNote: "", analyze: "{}", designDoc: "" },
};
const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const textOf = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const labels = (renderer: ReactTestRenderer) => renderer.root.findAll(node => is(node, "Pressable")).map(node => String(node.props.accessibilityLabel ?? ""));
const press = async (renderer: ReactTestRenderer, label: string) => {
  const target = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === label)[0];
  if (!target) throw new Error(`No Pressable labelled ${label}`);
  await act(async () => { await target.props.onPress(); });
};
async function waitFor(check: () => boolean) {
  for (let i = 0; i < 60 && !check(); i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}
const actions = { start: vi.fn(), copy: vi.fn(), update: vi.fn(), status: vi.fn(), edit: vi.fn(), remove: vi.fn(), restore: vi.fn(), open: vi.fn(), startPrompt: vi.fn(), snapshot: vi.fn() };

beforeEach(() => {
  host.handlers.clear();
  host.calls.length = 0;
  actions.start.mockClear();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  host.handlers.set("project-notes.workflows.read", async () => ({ revision: 1, config, defaults: config, issues: [] }));
  host.handlers.set("project-notes.design-library.create", async () => ({ key: `note-${item.id}`, slug: "design-new", title: item.title }));
});

async function mountDetail(design: DesignStatus | null, onOpenDesign = vi.fn(), onOpenDesignReport = vi.fn(), onOpenDesignArtboard = vi.fn(), onCreateDesign = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const element = createElement(QueryClientProvider, { client },
    createElement(NoteDetail, {
      theme, item, project: { id: "prj_x", name: "项目", path: "/repo" }, actions: actions as never, busy: false, compact: false, hostId: "host-1",
      design, onOpenDesign, onOpenDesignArtboard, onOpenDesignReport, onCreateDesign, launches: undefined,
    } as never));
  const renderer = await act(async () => create(element as never));
  return { renderer, onOpenDesign, onOpenDesignReport, onOpenDesignArtboard, onCreateDesign };
}

describe("board card design pill and detail design status", () => {
  it("shows one business signal per design, in priority order, and falls back to branch/commit for legacy designs", async () => {
    const cases: Array<[DesignStatus, string]> = [
      [{ ...statusBase, lifecycleState: "approved", activeBaseline: "v1.1", needsDevSync: true }, "待同步 v1.1"],
      [{ ...statusBase, lifecycleState: "in_review", openDecisions: 2 }, "设计待确认 · 2 待拍板"],
      [{ ...statusBase, lifecycleState: "in_review", openDecisions: 0 }, "设计待确认"],
      [{ ...statusBase, lifecycleState: "revising", activeBaseline: "v1.0", workingVersion: "v1.1" }, "修订中 v1.1"],
      [{ ...statusBase, lifecycleState: "approved", activeBaseline: "v1.0", needsDevSync: false }, "设计已确认 v1.0"],
      [{ ...statusBase, lifecycleState: "drafting" }, "设计草稿"],
      [{ branch: "works", commit: "abcdef1234567890", updatedAt: null, title: "旧设计" }, "设计 · works · abcdef1"],
    ];
    for (const [status, expected] of cases) {
      let renderer!: ReactTestRenderer;
      await act(async () => { renderer = create(createElement(DesignLine, { theme, status })); });
      expect(textOf(renderer)).toContain(expected);
      await act(async () => renderer.unmount());
    }
  });

  it("omits zero-count stats from the design status card", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(DesignStatusCard, {
        theme,
        status: { ...statusBase, openDecisions: 0, openComments: 0, reportCount: 0 },
        onOpen: vi.fn(),
      }));
    });
    const tree = textOf(renderer);
    expect(tree).not.toContain("0 项待拍板");
    expect(tree).not.toContain("0 条未解决批注");
    expect(tree).not.toContain("0 份内附报告");
    expect(tree).toContain("总览与决策");
    await act(async () => renderer.unmount());
  });

  it("renders the design status card with stage artboard pills, report buttons and an overview entry", async () => {
    const onOpen = vi.fn();
    const onOpenArtboard = vi.fn();
    const onOpenReport = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(DesignStatusCard, {
        theme,
        status: { ...statusBase, lifecycleState: "revising", activeBaseline: "v1.0", workingVersion: "v1.1" },
        onOpen, onOpenArtboard, onOpenReport,
      }));
    });
    const tree = textOf(renderer);
    expect(tree).toContain("项目插件重设计");
    expect(tree).toContain("修订中 v1.1");
    expect(tree).toContain("基线：v1.0 · 工作版 v1.1");
    expect(tree).toContain("01 概念与边界");
    expect(tree).toContain("03 完整流程");
    expect(tree).toContain("2 项待拍板");
    expect(tree).toContain("3 条未解决批注");
    expect(tree).toContain("1 份内附报告");
    await press(renderer, "总览与决策");
    expect(onOpen).toHaveBeenCalledTimes(1);
    await press(renderer, "打开画板：概念图");
    expect(onOpenArtboard).toHaveBeenLastCalledWith("a1", "project-ui");
    await press(renderer, "打开画板：主流程");
    expect(onOpenArtboard).toHaveBeenLastCalledWith("a2", "project-ui");
    await press(renderer, "打开报告：实现还原验收报告");
    expect(onOpenReport).toHaveBeenCalledWith("r-verify-1", "project-ui");
    await act(async () => renderer.unmount());
  });

  it("drives the detail primary action from lifecycle state and deep-links stage pills and reports", async () => {
    const inReview = await mountDetail(statusBase);
    await waitFor(() => labels(inReview.renderer).includes("审阅并确认设计"));
    expect(labels(inReview.renderer)).toContain("审阅并确认设计");
    await press(inReview.renderer, "审阅并确认设计");
    expect(inReview.onOpenDesign).toHaveBeenCalledTimes(1);
    await press(inReview.renderer, "打开画板：主流程");
    expect(inReview.onOpenDesignArtboard).toHaveBeenCalledWith("a2", "project-ui");
    await press(inReview.renderer, "打开报告：实现还原验收报告");
    expect(inReview.onOpenDesignReport).toHaveBeenCalledWith("r-verify-1", "project-ui");
    await act(async () => inReview.renderer.unmount());

    const revising = await mountDetail({ ...statusBase, lifecycleState: "revising", activeBaseline: "v1.0", workingVersion: "v1.1" });
    expect(labels(revising.renderer)).toContain("查看并确认修订");
    await press(revising.renderer, "查看并确认修订");
    expect(revising.onOpenDesign).toHaveBeenCalledTimes(1);
    await act(async () => revising.renderer.unmount());

    const needsSync = await mountDetail({ ...statusBase, lifecycleState: "approved", activeBaseline: "v1.1", workingVersion: "v1.1", needsDevSync: true });
    expect(labels(needsSync.renderer)).toContain("同步变更给开发");
    await act(async () => needsSync.renderer.unmount());

    const ready = await mountDetail({ ...statusBase, lifecycleState: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", needsDevSync: false });
    expect(labels(ready.renderer)).toContain("按设计进入开发");
    await press(ready.renderer, "按设计进入开发");
    expect(actions.start).toHaveBeenCalledWith(item);
    await act(async () => ready.renderer.unmount());
  });

  it("renders no empty design card when the task has none and keeps blank-artboard creation in the more menu", async () => {
    const { renderer, onCreateDesign } = await mountDetail(null);
    expect(labels(renderer)).not.toContain("+ 创建设计画板");
    expect(textOf(renderer)).not.toContain("总览与决策");
    expect(host.calls.find(call => call.name === "project-notes.design-library.create")).toBeUndefined();
    await press(renderer, "更多");
    await press(renderer, "新建空白设计画板");
    expect(onCreateDesign).toHaveBeenCalledTimes(1);
    await act(async () => renderer.unmount());
  });

  it("renders one design card per design when a task owns several", async () => {
    const second = { ...statusBase, slug: "second-design", title: "第二份设计", lifecycleState: "drafting" as const, openDecisions: 0, openComments: 0, reportCount: 0, stageArtboards: [], reports: [] };
    const { renderer, onOpenDesign } = await mountDetail({
      ...statusBase,
      designs: [
        { slug: "project-ui", title: statusBase.title, lifecycleState: statusBase.lifecycleState, activeBaseline: statusBase.activeBaseline, workingVersion: statusBase.workingVersion, openDecisions: 2, openComments: 3, reportCount: 1, needsDevSync: false, stageArtboards: statusBase.stageArtboards, reports: statusBase.reports },
        { slug: second.slug, title: second.title, lifecycleState: second.lifecycleState, openDecisions: 0, openComments: 0, reportCount: 0, needsDevSync: false },
      ],
    });
    expect(textOf(renderer)).toContain("项目插件重设计");
    expect(textOf(renderer)).toContain("第二份设计");
    const overviews = renderer.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "总览与决策");
    expect(overviews).toHaveLength(2);
    await act(async () => { await overviews[1]!.props.onPress(); });
    expect(onOpenDesign).toHaveBeenLastCalledWith("second-design");
    await act(async () => renderer.unmount());
  });
});
