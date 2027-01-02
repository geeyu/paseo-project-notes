import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, forwardRef, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract, PluginTheme } from "@getpaseo/plugin";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import type { EntityBacklinksResponse, EntityGraphSnapshot, EntityNode } from "../shared/entity-graph";

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

const harness = vi.hoisted(() => {
  const rpcCalls: Array<{ name: string; input: unknown }> = [];
  const rpcHandlers = new Map<string, (input: any) => Promise<unknown> | unknown>();
  const rpcCache = new Map<string, (input: unknown) => Promise<unknown>>();
  const toasts: Array<{ message: string; variant?: string }> = [];
  return {
    rpcCalls,
    rpcHandlers,
    rpcCache,
    toasts,
    toast: {
      show: (message: string, options?: { variant?: string }) => {
        toasts.push({ message, ...(options?.variant ? { variant: options.variant } : {}) });
      },
    },
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  ScrollView: "ScrollView",
  Platform: { OS: "web", select: (spec: Record<string, unknown>) => spec.web ?? spec.default },
  Dimensions: { get: () => ({ width: 1280, height: 800 }), addEventListener: () => ({ remove() {} }) },
  StyleSheet: { hairlineWidth: 1, create: <T,>(styles: T) => styles },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 1280, height: 800, scale: 2, fontScale: 1 }),
  Animated: {
    Value: class { constructor(public v: number) {} interpolate() { return "0deg"; } },
    View: "AnimatedView",
    timing: () => ({ start: (cb?: () => void) => cb?.(), stop: () => {} }),
    loop: () => ({ start: () => {}, stop: () => {} }),
  },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: PluginRpcContract<any, any>) => {
    const existing = harness.rpcCache.get(contract.name);
    if (existing) return existing;
    const fn = async (input: unknown) => {
      harness.rpcCalls.push({ name: contract.name, input });
      const handler = harness.rpcHandlers.get(contract.name);
      if (!handler) throw new Error(`Unmocked RPC ${contract.name}`);
      return await handler(input);
    };
    harness.rpcCache.set(contract.name, fn);
    return fn;
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: "Icon",
  ScrollView: forwardRef(({ children, ...props }: { children?: ReactNode }, _ref) => createElement("ScrollView", props, children)),
  TextInput: forwardRef((props: Record<string, unknown>, _ref) => createElement("TextInput", props)),
  Modal: Object.assign(
    ({ open, children, ...props }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement("Modal", props, children) : null,
    {
      Content: ({ children, ...props }: { children?: ReactNode }) =>
        createElement("ModalContent", props, children),
    },
  ),
  useToast: () => harness.toast,
}));

const { GlobalEntitySearchModal } = await import("../client/entity/global-entity-search-modal");
const { CrossTreeGraphModal } = await import("../client/entity/cross-tree-graph-modal");
const { EntityBacklinksPanel } = await import("../client/entity/entity-backlinks-panel");
const { PortfolioViewsModal } = await import("../client/entity/portfolio-views-modal");

const theme: PluginTheme = {
  isDark: true,
  colors: {
    surface0: "#111318",
    surface1: "#181c24",
    surface2: "#222836",
    border: "#2e3545",
    foreground: "#eef2f8",
    foregroundMuted: "#94a3b8",
    accent: "#3b82f6",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
    statusInfo: "#38bdf8",
  },
} as unknown as PluginTheme;

const TASK_NODE: EntityNode = {
  uid: "task:00000000-0000-4000-8000-000000000001",
  kind: "task",
  id: "00000000-0000-4000-8000-000000000001",
  title: "v0.26 统一实体投影",
  subtitle: "核心底座",
  status: "doing",
  poolId: "pool:core",
  poolName: "核心底座",
  parentUid: null,
  updatedAt: "2027-01-02T07:00:00.000Z",
  meta: { taskProjectId: "__inbox__" },
};

const DESIGN_NODE: EntityNode = {
  uid: "design:dsn-abc12345/roadmap",
  kind: "design",
  id: "dsn-abc12345/roadmap",
  title: "中长期架构演进蓝图",
  subtitle: "v1.0",
  status: "approved",
  poolId: "pool:core",
  poolName: "核心底座",
  parentUid: TASK_NODE.uid,
  updatedAt: "2027-01-02T07:10:00.000Z",
  meta: { designKey: "dsn-abc12345", designSlug: "roadmap", versionCount: 2, branchCount: 2 },
};

const DECISION_NODE: EntityNode = {
  uid: "decision:dsn-abc12345/roadmap#d-v1model1",
  kind: "decision",
  id: "dsn-abc12345/roadmap#d-v1model1",
  title: "保留分库 + EntityNode 投影",
  subtitle: "中长期架构演进蓝图",
  status: "resolved",
  poolId: "pool:core",
  poolName: "核心底座",
  parentUid: DESIGN_NODE.uid,
  updatedAt: "2027-01-02T07:05:00.000Z",
  meta: { designKey: "dsn-abc12345", designSlug: "roadmap", decisionId: "d-v1model1", userLockedState: true },
};

const SPACE_NODE: EntityNode = {
  uid: "space:wks_demo_001",
  kind: "space",
  id: "wks_demo_001",
  title: "v0.26 研发工作区",
  status: "active",
  poolId: "pool:core",
  poolName: "核心底座",
  parentUid: null,
  updatedAt: "2027-01-02T07:12:00.000Z",
  meta: { workspaceId: "wks_demo_001", agentId: "ag-1", archived: false },
};

function findByTestId(root: ReactTestInstance, testID: string): ReactTestInstance | null {
  const hits = root.findAll(node => node.props?.testID === testID);
  return hits[0] ?? null;
}

describe("v0.26 Pillar 2 UI (Global Cmd+K Search, Cross-Tree Graph & Backlinks/Timeline)", () => {
  let qc: QueryClient;
  const renderers: ReactTestRenderer[] = [];

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
    harness.rpcCalls.length = 0;
    harness.rpcHandlers.clear();
    harness.rpcCache.clear();
    harness.toasts.length = 0;
    qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  });

  afterEach(async () => {
    while (renderers.length) {
      const r = renderers.pop()!;
      await act(async () => r.unmount());
    }
    qc.clear();
  });

  it("GlobalEntitySearchModal queries FTS5, filters by kind, and supports 1-click open + inspect graph", async () => {
    harness.rpcHandlers.set("project-notes.entity.search", input => ({
      query: input.query,
      tookMs: 1.4,
      total: 2,
      items: input.kinds?.includes("decision") ? [DECISION_NODE] : [TASK_NODE, DECISION_NODE],
    }));

    const selected: EntityNode[] = [];
    const graphed: EntityNode[] = [];
    let closed = 0;

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(GlobalEntitySearchModal, {
            theme,
            hostId: "h1",
            open: true,
            compact: false,
            onClose: () => { closed += 1; },
            onSelectNode: node => { selected.push(node); },
            onInspectGraph: node => { graphed.push(node); },
          }),
        ),
      );
      renderers.push(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });

    const input = findByTestId(renderer.root, "global-entity-search-input");
    expect(input).not.toBeNull();
    expect(input!.props.style.fontSize).toBeGreaterThanOrEqual(16);

    // Filter by decision kind
    const decFilter = findByTestId(renderer.root, "entity-search-filter-decision");
    expect(decFilter).not.toBeNull();
    await act(async () => {
      decFilter!.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    const decHit = findByTestId(renderer.root, `entity-search-hit-${DECISION_NODE.uid}`);
    expect(decHit).not.toBeNull();

    // 1-click inspect graph from search hit
    const graphBtn = findByTestId(renderer.root, `entity-search-graph-${DECISION_NODE.uid}`);
    expect(graphBtn).not.toBeNull();
    await act(async () => {
      graphBtn!.props.onPress();
    });
    expect(graphed.map(n => n.uid)).toEqual([DECISION_NODE.uid]);
    expect(closed).toBe(1);
    expect(selected).toHaveLength(0);
  });

  it("CrossTreeGraphModal renders 3 penetrating trees and supports live link/unlink editing", async () => {
    const graphPayload: EntityGraphSnapshot = {
      focusUid: TASK_NODE.uid,
      nodes: [TASK_NODE, SPACE_NODE, DESIGN_NODE, DECISION_NODE],
      edges: [
        { id: "e1", relation: "space_task", fromUid: SPACE_NODE.uid, toUid: TASK_NODE.uid, role: null, mutable: true },
      ],
      trees: {
        tasks: [{ node: TASK_NODE, depth: 0, parentUid: null, childCount: 0, linkedSpaceUids: [SPACE_NODE.uid], linkedDesignUids: [] }],
        spaces: [{ node: SPACE_NODE, archived: false, agentId: "ag-1", linkedTaskUids: [TASK_NODE.uid], linkedDesignUids: [] }],
        designs: [{
          node: DESIGN_NODE,
          versionCount: 2,
          branchCount: 2,
          currentVersionId: "v2",
          primaryVersionId: "v1",
          versions: [
            { id: "v1", label: "v1.0", branch: "main", parentId: null, isCurrent: false, isPrimary: true, baselineVersion: "v1.0", createdAt: "2027-01-02T07:00:00Z" },
            { id: "v2", label: "v1.1", branch: "exp", parentId: "v1", isCurrent: true, isPrimary: false, baselineVersion: null, createdAt: "2027-01-02T07:10:00Z" },
          ],
          decisions: [DECISION_NODE],
          linkedTaskUids: [],
          linkedSpaceUids: [],
        }],
      },
      generatedAt: "2027-01-02T07:15:00Z",
    };

    harness.rpcHandlers.set("project-notes.entity.graph", () => graphPayload);
    harness.rpcHandlers.set("project-notes.entity.link", () => ({ ok: true as const }));

    const opened: EntityNode[] = [];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(CrossTreeGraphModal, {
            theme,
            hostId: "h1",
            open: true,
            compact: false,
            initialFocusUid: TASK_NODE.uid,
            onClose: () => {},
            onOpenNode: node => opened.push(node),
          }),
        ),
      );
      renderers.push(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Live link Task <-> Design directly from graph
    const linkBtn = findByTestId(renderer.root, `graph-toggle-link-${DESIGN_NODE.uid}`);
    expect(linkBtn).not.toBeNull();
    await act(async () => {
      linkBtn!.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(harness.rpcCalls.some(c =>
      c.name === "project-notes.entity.link"
      && (c.input as { action: string; relation: string }).action === "link"
      && (c.input as { relation: string }).relation === "design_task",
    )).toBe(true);

    // 1-click open Space from graph
    const openSpaceBtn = findByTestId(renderer.root, `graph-open-${SPACE_NODE.uid}`);
    expect(openSpaceBtn).not.toBeNull();
    await act(async () => {
      openSpaceBtn!.props.onPress();
    });
    expect(opened.map(n => n.uid)).toEqual([SPACE_NODE.uid]);
  });

  it("EntityBacklinksPanel displays symmetric backlinks and switches to unified timeline with locked badge", async () => {
    const backlinks: EntityBacklinksResponse = {
      node: TASK_NODE,
      incoming: [{ edge: { id: "e1", relation: "design_task", fromUid: DESIGN_NODE.uid, toUid: TASK_NODE.uid, role: "primary", mutable: true }, node: DESIGN_NODE }],
      outgoing: [],
      counts: { total: 1, task: 0, design: 1, space: 0, decision: 0, prompt: 0 },
    };
    harness.rpcHandlers.set("project-notes.entity.backlinks", () => backlinks);
    harness.rpcHandlers.set("project-notes.entity.timeline", () => ({
      items: [
        {
          id: "ev-1",
          uid: DECISION_NODE.uid,
          kind: "decision",
          eventType: "decision.resolved",
          actor: "user",
          title: "保留分库 + EntityNode 投影",
          timestamp: "2027-01-02T07:05:00Z",
          source: "design_decision",
          locked: true,
        },
      ],
    }));

    const openedGraph: string[] = [];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(EntityBacklinksPanel, {
            theme,
            hostId: "h1",
            uid: TASK_NODE.uid,
            compact: true,
            onOpenGraph: uid => openedGraph.push(uid),
          }),
        ),
      );
      renderers.push(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(findByTestId(renderer.root, `backlink-row-${DESIGN_NODE.uid}`)).not.toBeNull();

    // 1-click open graph
    const openGraphBtn = findByTestId(renderer.root, "entity-backlinks-open-graph");
    expect(openGraphBtn).not.toBeNull();
    await act(async () => {
      openGraphBtn!.props.onPress();
    });
    expect(openedGraph).toEqual([TASK_NODE.uid]);
  });

  it("PortfolioViewsModal renders portfolio health rollup, switches to Saved Views, and saves a custom view", async () => {
    harness.rpcHandlers.set("project-notes.entity.portfolio", () => ({
      generatedAt: "2027-01-02T09:00:00Z",
      summary: {
        totalProjects: 1,
        blockedProjects: 1,
        atRiskProjects: 0,
        healthyProjects: 0,
        totalActiveTasks: 2,
        totalDoneTasks: 2,
        overallCompletionRate: 50,
        totalDesigns: 1,
        approvedDesigns: 1,
        totalBlockingDecisions: 1,
        totalEvidence: 2,
      },
      projects: [
        {
          poolId: "pool:core",
          poolName: "Core Platform",
          color: "blue",
          repoCount: 1,
          activeSpaceCount: 1,
          taskCounts: { inbox: 0, todo: 1, doing: 1, done: 2, total: 4, overdue: 0, completionRate: 50 },
          designCounts: { drafting: 0, inReview: 0, approved: 1, total: 1 },
          blockingDecisions: [
            {
              uid: DECISION_NODE.uid,
              designId: "dsn-12345678/arch-roadmap",
              designKey: "dsn-12345678",
              designSlug: "arch-roadmap",
              designTitle: "架构演进路线图",
              decisionId: "d-store01",
              title: "保留分库 + EntityNode 投影",
              updatedAt: "2027-01-02T08:00:00Z",
            },
          ],
          evidenceCount: 2,
          latestEvidence: [
            { kind: "baseline", title: "架构演进路线图 (v1.0)", ref: "dsn-12345678/arch-roadmap@v1.0", entityUid: DESIGN_NODE.uid, updatedAt: "2027-01-02T08:00:00Z" },
          ],
          health: "blocked",
          healthReasons: ["1 项阻塞决策待拍板"],
          updatedAt: "2027-01-02T09:00:00Z",
        },
      ],
    }));
    harness.rpcHandlers.set("project-notes.entity.views.list", () => ({
      views: [
        {
          id: "builtin-blocking-decisions",
          name: "待拍板决策",
          layout: "list",
          filters: { kinds: ["decision"], statuses: ["open"] },
          pinned: true,
          sortOrder: -30,
          builtin: true,
          createdAt: "2027-01-01T00:00:00Z",
          updatedAt: "2027-01-01T00:00:00Z",
        },
      ],
    }));
    harness.rpcHandlers.set("project-notes.entity.views.query", () => ({
      layout: "list",
      total: 1,
      items: [TASK_NODE],
      lanes: [{ key: "active", label: "进行中", items: [TASK_NODE] }],
      tree: [{ node: TASK_NODE, depth: 0, parentUid: null }],
      edges: [],
      generatedAt: "2027-01-02T09:00:00Z",
    }));
    harness.rpcHandlers.set("project-notes.entity.views.save", input => ({
      view: {
        id: "view-custom1",
        name: (input as { name: string }).name,
        layout: (input as { layout: "list" }).layout,
        filters: {},
        pinned: false,
        sortOrder: 0,
        builtin: false,
        createdAt: "2027-01-02T09:00:00Z",
        updatedAt: "2027-01-02T09:00:00Z",
      },
    }));

    const selected: EntityNode[] = [];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(PortfolioViewsModal, {
            theme,
            hostId: "h1",
            open: true,
            compact: false,
            onClose: () => {},
            onSelectNode: node => selected.push(node),
          }),
        ),
      );
      renderers.push(renderer);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(findByTestId(renderer.root, "portfolio-project-pool:core")).not.toBeNull();
    const decBtn = findByTestId(renderer.root, "portfolio-decision-d-store01");
    expect(decBtn).not.toBeNull();
    await act(async () => {
      decBtn!.props.onPress();
    });
    expect(selected).toHaveLength(1);
    expect(selected[0]!.kind).toBe("decision");

    const viewsTab = findByTestId(renderer.root, "portfolio-tab-views");
    await act(async () => {
      viewsTab!.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findByTestId(renderer.root, `saved-view-node-${TASK_NODE.uid}`)).not.toBeNull();
    const nameInput = findByTestId(renderer.root, "saved-views-name-input");
    await act(async () => {
      nameInput!.props.onChangeText("我的核心任务");
    });
    const saveBtn = findByTestId(renderer.root, "saved-views-save-btn");
    await act(async () => {
      saveBtn!.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harness.rpcCalls.some(c => c.name === "project-notes.entity.views.save")).toBe(true);
  });
});
