import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Profiler,
  act,
  createElement,
  forwardRef,
  memo,
  useImperativeHandle,
  type ReactNode,
} from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import type { PluginRpcContract, PluginTheme } from "@getpaseo/plugin";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import type { BoardItem, BoardSnapshot, DashboardUpdate } from "../shared/board";
import type { DesignView } from "../shared/canvas/rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import type { SpaceInboxSnapshot } from "../shared/space-checklist";
import { spaceUnbindTaskRpc } from "../shared/space-checklist";
import type { CallRpc } from "../client/canvas/types";
import { LinkStore } from "../server/links";
import { LaunchService, LaunchStore } from "../server/launch";
import { BoardStore } from "../server/store";
import { ProjectDirectory } from "../server/dashboard";
import { WorkspaceStateBus } from "../server/state-bus";
import { registerSpaceRpcs } from "../server/adapters/rpc-space";
import { resolveSpaceTaskIds } from "../server/projections/space-context-projection";
import { closeUnifiedDb } from "../server/unified-db";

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
      error: (message: string) => {
        toasts.push({ message, variant: "error" });
      },
    },
  };
});

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  TextInput: "TextInput",
  Image: "Image",
  ActivityIndicator: "ActivityIndicator",
  SafeAreaView: "SafeAreaView",
  KeyboardAvoidingView: "KeyboardAvoidingView",
  ScrollView: "ScrollView",
  Platform: { OS: "web", select: (spec: Record<string, unknown>) => spec.web ?? spec.default },
  Dimensions: { get: () => ({ width: 390, height: 844 }), addEventListener: () => ({ remove() {} }) },
  StyleSheet: { hairlineWidth: 1, create: <T,>(styles: T) => styles },
  PanResponder: { create: () => ({ panHandlers: {} }) },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
  Easing: {
    linear: (x: number) => x,
    quad: (x: number) => x * x,
    sin: (x: number) => x,
    out: (fn: (x: number) => number) => fn,
    inOut: (fn: (x: number) => number) => fn,
  },
  Animated: {
    View: "AnimatedView",
    Value: class {
      value: number;
      constructor(v: number) { this.value = v; }
      setValue(v: number) { this.value = v; }
      interpolate() { return 0; }
    },
    timing: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    spring: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    sequence: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    parallel: () => ({ start: (cb?: () => void) => cb?.(), stop: () => undefined }),
    loop: () => ({ start: () => undefined, stop: () => undefined }),
  },
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
    (visible ? createElement("RNModal", null, children) : null),
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const HtmlFrame = forwardRef((props: Record<string, unknown>, ref) => {
    useImperativeHandle(ref, () => ({ postMessage() {} }));
    return createElement("HtmlFrame", props);
  });
  const Modal = Object.assign(
    ({ open, title, children }: { open: boolean; title: string; children: ReactNode }) =>
      (open ? createElement("HostModal", { title }, children) : null),
    { Content: ({ children }: { children: ReactNode }) => createElement("ModalContent", null, children) },
  );
  const FlatList = ({ data, renderItem, ListEmptyComponent, ...props }: any) =>
    createElement(
      "FlatList",
      props,
      data?.length
        ? data.map((item: any, index: number) => createElement("Row", { key: index }, renderItem({ item, index })))
        : ListEmptyComponent,
    );
  return {
    Icon: "Icon",
    Modal,
    FlatList,
    ScrollView: "ScrollView",
    TextInput: "TextInput",
    HtmlFrame,
    copyText: async () => undefined,
    useToast: () => harness.toast,
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: async () => undefined,
  usePaseo: () => ({
    agents: {
      list: async () => ({ entries: [] }),
      ref: () => ({ send: async () => undefined, reload: async () => undefined }),
    },
  }),
  useAgent: () => ({ status: "idle" }),
  useWorkspace: () => null,
  useWorkspaceLayout: () => ({ open: vi.fn(), close: vi.fn(), get: () => ({ tabs: [] }) }),
  useSubscription: () => undefined,
  useRpc: (contract: PluginRpcContract) => {
    let fn = harness.rpcCache.get(contract.name);
    if (!fn) {
      fn = async (input: unknown) => {
        const parsed = await contract.input.parseAsync(input);
        harness.rpcCalls.push({ name: contract.name, input: parsed });
        const handler = harness.rpcHandlers.get(contract.name);
        if (!handler) throw new Error(`unexpected rpc ${contract.name}`);
        return contract.output.parseAsync(await handler(parsed));
      };
      harness.rpcCache.set(contract.name, fn);
    }
    return fn;
  },
}));

vi.mock("../client/design-canvas-view", () => ({
  DesignCanvasView: () => createElement("MockDesignCanvas", { testID: "mock-design-canvas" }),
}));

const { UndoToast } = await import("../client/kit");
const { MobileCanvasPanel } = await import("../client/canvas/mobile");
const { buildMobileMoreActions } = await import("../client/canvas/mobile-chrome");
const { SpaceCockpitPanelBase } = await import("../client/space-cockpit-base");
const {
  BoardProvider,
  useBoardActions,
  useBoardData,
  useBoardOverlay,
  useBoardUiState,
} = await import("../client/board-context");
const { useBoardController, useBoardDashboard } = await import("../client/board-controller");
const { BoardOverlays } = await import("../client/board-overlays");
const { NotesSurface } = await import("../client/board");
const { disposePluginQueryClient, queryKeys } = await import("../client/queries/keys");
const { clearWorkbenchStoreCache } = await import("../client/workbench-state");

const theme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f8fafc",
    surface2: "#e2e8f0",
    border: "#cbd5e1",
    foreground: "#0f172a",
    foregroundMuted: "#64748b",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
  fontSize: { sm: 12, base: 14, lg: 16 },
} as unknown as PluginTheme;

const canvasT = (key: string, values?: Record<string, string | number>) =>
  (values ? `${key}:${JSON.stringify(values)}` : key);

const flush = async (ticks = 8) => {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) await Promise.resolve();
  });
};

const treeText = (renderer: ReactTestRenderer) => JSON.stringify(renderer.toJSON());
const isNodeType = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;

const trackedRenderers = new Set<ReactTestRenderer>();
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTask(overrides: Partial<BoardItem> = {}): BoardItem {
  return {
    id: "00000000-0000-4000-8000-000000000101",
    projectId: "__inbox__",
    kind: "task",
    title: "移动端画布管理闭环",
    body: "补齐项目归属与画板管理能力",
    status: "doing",
    priority: "normal",
    pinned: false,
    parentId: null,
    poolId: "pool-1",
    repoId: null,
    workType: "requirement",
    completedAt: null,
    revision: 3,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

function makeMobileDesign(): DesignView {
  return {
    slug: "mobile-parity",
    directory: "/tmp/designs/mobile-parity",
    version: "v1",
    error: null,
    commentsError: null,
    tweakValues: {},
    manifest: {
      version: 1,
      title: "移动端管理测试稿",
      kind: "prototype",
      stages: [{ id: "main", title: "01 主流程", kind: "flow", order: 0 }],
      artboards: [
        { id: "a1", title: "首页", file: "a1.html", width: 390, stageId: "main", layout: "fixed" },
        { id: "a2", title: "详情页", file: "a2.html", width: 1440, stageId: "main", layout: "flow" },
      ],
    },
    stages: [{ id: "main", title: "01 主流程", kind: "flow", order: 0 }],
    workflow: {
      version: 1,
      state: "drafting",
      activeBaseline: null,
      workingVersion: "v1.0",
      pendingChanges: [],
      baselines: [],
      decisions: [],
      updatedAt: "2026-12-25T00:00:00.000Z",
    },
    reports: [],
    devAgents: [],
    revisions: [],
    comments: [],
    artboards: [
      { id: "a1", title: "首页", file: "a1.html", width: 390, kind: "html", html: "<main>Home</main>", image: null, error: null, version: "v1", source: "s1" },
      { id: "a2", title: "详情页", file: "a2.html", width: 1440, kind: "html", html: "<main>Detail</main>", image: null, error: null, version: "v1", source: "s2" },
    ],
  };
}

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
  harness.rpcCalls.length = 0;
  harness.rpcHandlers.clear();
  harness.toasts.length = 0;
  clearWorkbenchStoreCache();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const renderer of [...trackedRenderers]) {
    await act(async () => { renderer.unmount(); });
    trackedRenderers.delete(renderer);
  }
  disposePluginQueryClient();
  for (const dir of tempDirs.splice(0)) {
    closeUnifiedDb(dir);
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Deliverable 1: 390px Mobile Canvas Management Parity", () => {
  it("opens MobileMetaLinksSheet from MobileOverview, updates pool & tasks via RPC, and refreshes pills live", async () => {
    const baseDesign = makeMobileDesign();
    const design: DesignView = { ...baseDesign, workflow: { ...baseDesign.workflow, state: "in_review" } };
    const calls: Array<{ name: string; input: any }> = [];
    const rpc = (async (contract: PluginRpcContract, input: unknown) => {
      const parsed = (await contract.input.parseAsync(input)) as any;
      calls.push({ name: contract.name, input: parsed });
      if (contract.name === "project-notes.canvas.list_designs") {
        return contract.output.parseAsync({
          initialized: true,
          designs: [{ slug: design.slug, title: design.manifest!.title, kind: "prototype", artboards: 2, openComments: 0, error: null }],
          version: "v1",
        });
      }
      if (contract.name === "project-notes.canvas.get_design_version") return { version: design.version };
      if (contract.name === "project-notes.canvas.get_design") return design;
      if (contract.name === "project-notes.taxonomy.read") {
        return contract.output.parseAsync({
          revision: 1,
          pools: [
            { id: "pool-1", name: "核心体验", color: "blue", order: 0, repoIds: [], createdAt: "2026-12-01T00:00:00.000Z" },
            { id: "pool-2", name: "商业化", color: "green", order: 1, repoIds: [], createdAt: "2026-12-02T00:00:00.000Z" },
          ],
          filters: [],
        });
      }
      if (contract.name === "project-notes.dashboard") {
        return {
          projects: [{ id: "__inbox__", name: "未归属项目", path: "" }],
          boards: [{
            projectId: "__inbox__",
            revision: 1,
            items: [
              makeTask({ id: "00000000-0000-4000-8000-000000000101", title: "任务 A" }),
              makeTask({ id: "00000000-0000-4000-8000-000000000102", title: "任务 B" }),
            ],
          }],
          unavailable: [],
          cursor: "c1",
          changedAt: 1,
        };
      }
      if (contract.name === designLibraryUpdateMetaRpc.name) {
        return contract.output.parseAsync({
          key: parsed.key,
          slug: parsed.slug,
          poolId: parsed.poolId ?? null,
          noteId: parsed.noteId ?? null,
          taskIds: parsed.taskIds ?? [],
        });
      }
      throw new Error(`unexpected ${contract.name}`);
    }) as CallRpc;

    const onMetaLinksSaved = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(MobileCanvasPanel, {
        theme,
        hostId: "mobile-host-1",
        workspaceId: "pn:key:dsn-mobile1",
        designKey: "dsn-mobile1",
        initialSlug: design.slug,
        poolId: "pool-1",
        poolName: "核心体验",
        taskIds: ["00000000-0000-4000-8000-000000000101"],
        taskLabels: ["任务 A"],
        agentId: "agent-1",
        sendDisabledReason: null,
        onMetaLinksSaved,
        t: canvasT,
        rpc,
      }));
    });
    trackedRenderers.add(renderer);
    await flush();

    // MobileOverview exposes >= 44px interactive meta pills button
    const editBtn = renderer.root.find(n => n.props?.testID === "mobile-overview-edit-links-btn");
    const btnStyle = typeof editBtn.props.style === "function" ? editBtn.props.style({ pressed: false }) : editBtn.props.style;
    expect(btnStyle.minHeight).toBeGreaterThanOrEqual(44);

    await act(async () => { editBtn.props.onPress(); });
    await flush();

    // Switch project to pool-2 and add Task B alongside Task A
    const pool2Btn = renderer.root.find(n => n.props?.testID === "mobile-meta-links-pool-pool-2");
    const taskBBtn = renderer.root.find(n => n.props?.testID === "mobile-meta-links-task-00000000-0000-4000-8000-000000000102");
    await act(async () => { pool2Btn.props.onPress(); });
    await act(async () => { taskBBtn.props.onPress(); });
    await act(async () => {
      renderer.root.find(n => n.props?.testID === "mobile-meta-links-save-btn").props.onPress();
    });
    await flush();

    const saveCall = calls.find(c => c.name === designLibraryUpdateMetaRpc.name);
    expect(saveCall?.input).toEqual({
      key: "dsn-mobile1",
      slug: "mobile-parity",
      poolId: "pool-2",
      taskIds: [
        "00000000-0000-4000-8000-000000000101",
        "00000000-0000-4000-8000-000000000102",
      ],
      noteId: "00000000-0000-4000-8000-000000000101",
    });
    expect(onMetaLinksSaved).toHaveBeenCalledWith({
      poolId: "pool-2",
      poolName: "商业化",
      taskIds: [
        "00000000-0000-4000-8000-000000000101",
        "00000000-0000-4000-8000-000000000102",
      ],
      taskLabels: ["任务 A", "任务 B"],
    });
    // Overview pills updated immediately without refresh
    const rendered = treeText(renderer);
    expect(rendered).toContain("商业化");
    expect(rendered).toContain("任务 B");
  });

  it("supports MobileAddArtboardDialog diagram preset, MobileEditArtboardDialog rename/resize, and MobileDeleteArtboardConfirmDialog activeBoard redirect", async () => {
    let design = makeMobileDesign();
    const calls: Array<{ name: string; input: any }> = [];
    const rpc = (async (contract: PluginRpcContract, input: unknown) => {
      const parsed = (await contract.input.parseAsync(input)) as any;
      calls.push({ name: contract.name, input: parsed });
      if (contract.name === "project-notes.canvas.list_designs") {
        return contract.output.parseAsync({
          initialized: true,
          designs: [{ slug: design.slug, title: design.manifest!.title, kind: "prototype", artboards: design.artboards.length, openComments: 0, error: null }],
          version: design.version,
        });
      }
      if (contract.name === "project-notes.canvas.get_design_version") return { version: design.version };
      if (contract.name === "project-notes.canvas.get_design") return design;
      if (contract.name === "project-notes.canvas.add_manual_artboard") {
        const created = { id: "a3", title: parsed.title, file: "a3.html", width: 1200, layout: parsed.layout };
        design = {
          ...design,
          version: "v2",
          artboards: [...design.artboards, { ...created, kind: "html", html: "<main>Diagram</main>", image: null, error: null, version: "v2", source: "s3" }],
        };
        return contract.output.parseAsync({ artboard: created, version: "v2" });
      }
      if (contract.name === "project-notes.canvas.update_manual_artboard") {
        const target = design.artboards.find(b => b.id === parsed.artboardId)!;
        const updated = { id: target.id, title: parsed.title ?? target.title, file: target.file, width: parsed.width ?? target.width };
        design = {
          ...design,
          version: "v3",
          artboards: design.artboards.map(b => (b.id === target.id ? { ...b, title: updated.title, width: updated.width } : b)),
        };
        return contract.output.parseAsync({ artboard: updated, version: "v3" });
      }
      if (contract.name === "project-notes.canvas.delete_manual_artboard") {
        design = {
          ...design,
          version: "v4",
          artboards: design.artboards.filter(b => b.id !== parsed.artboardId),
        };
        return contract.output.parseAsync({ removedId: parsed.artboardId, remainingCount: design.artboards.length, version: "v4" });
      }
      throw new Error(`unexpected ${contract.name}`);
    }) as CallRpc;

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(MobileCanvasPanel, {
        theme,
        hostId: "mobile-host-2",
        workspaceId: "pn:key:dsn-mobile2",
        designKey: "dsn-mobile2",
        initialSlug: design.slug,
        initialArtboardId: "a1",
        agentId: "agent-1",
        sendDisabledReason: null,
        t: canvasT,
        rpc,
      }));
    });
    trackedRenderers.add(renderer);
    await flush();

    // 1. Open More menu -> add-artboard with diagram (1200px) preset
    await act(async () => {
      renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "more").props.onPress();
    });
    await act(async () => {
      renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "mobileAddArtboard").props.onPress();
    });
    const diagramPreset = renderer.root.find(n => n.props?.testID === "mobile-add-artboard-preset-diagram");
    expect(diagramPreset).toBeTruthy();
    await act(async () => { diagramPreset.props.onPress(); });
    await act(async () => {
      renderer.root.find(n => n.props?.testID === "mobile-add-artboard-title").props.onChangeText("架构拓扑");
    });
    await act(async () => {
      renderer.root.find(n => n.props?.testID === "mobile-add-artboard-submit").props.onPress();
    });
    await flush();
    expect(calls.find(c => c.name === "project-notes.canvas.add_manual_artboard")?.input).toMatchObject({
      title: "架构拓扑",
      layout: "diagram",
    });

    // 2. Open Nav Drawer -> quick edit icon on a3 -> validate width bounds -> rename & resize to 768px
    await act(async () => {
      renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "catalog").props.onPress();
    });
    const drawerEditBtn = renderer.root.find(n => n.props?.testID === "mobile-drawer-edit-artboard-a3");
    const drawerEditStyle = typeof drawerEditBtn.props.style === "function" ? drawerEditBtn.props.style({ pressed: false }) : drawerEditBtn.props.style;
    expect(drawerEditStyle.width).toBeGreaterThanOrEqual(44);
    expect(drawerEditStyle.height).toBeGreaterThanOrEqual(44);
    await act(async () => { drawerEditBtn.props.onPress(); });
    const titleInp = renderer.root.find(n => n.props?.testID === "mobile-edit-artboard-title");
    expect(titleInp.props.style.fontSize).toBeGreaterThanOrEqual(16);
    await act(async () => { titleInp.props.onChangeText("核心架构图"); });
    // Out-of-range custom width disables Save
    const widthInp = renderer.root.find(n => n.props?.testID === "mobile-edit-artboard-width-input");
    expect(widthInp.props.style.fontSize).toBeGreaterThanOrEqual(16);
    await act(async () => { widthInp.props.onChangeText("120"); });
    expect(renderer.root.find(n => n.props?.testID === "mobile-edit-artboard-submit").props.disabled).toBe(true);
    await act(async () => {
      renderer.root.find(n => n.props?.testID === "mobile-edit-artboard-width-768").props.onPress();
    });
    expect(renderer.root.find(n => n.props?.testID === "mobile-edit-artboard-submit").props.disabled).toBe(false);
    await act(async () => {
      renderer.root.find(n => n.props?.testID === "mobile-edit-artboard-submit").props.onPress();
    });
    await flush();
    expect(calls.find(c => c.name === "project-notes.canvas.update_manual_artboard")?.input).toMatchObject({
      artboardId: "a3",
      title: "核心架构图",
      width: 768,
    });

    // 3. Delete active artboard a3 -> confirms dialog -> switches cleanly to first remaining artboard (a1)
    await act(async () => {
      renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "more").props.onPress();
    });
    await act(async () => {
      renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "deleteArtboard").props.onPress();
    });
    await act(async () => {
      renderer.root.find(n => n.props?.testID === "mobile-delete-artboard-confirm-btn").props.onPress();
    });
    await flush();
    expect(calls.find(c => c.name === "project-notes.canvas.delete_manual_artboard")?.input).toMatchObject({
      artboardId: "a3",
    });
    // Switched to remaining artboard a1 (pager position 1/2, NOT stuck on deleted a3)
    expect(treeText(renderer)).toContain("1/2");
  });

  it("guards delete-artboard when artboardCount <= 1 and hides edit-links when baseReadOnly", () => {
    const baseParams = {
      t: canvasT,
      mode: { kind: "artboard" as const, id: "a1" },
      activeBoard: makeMobileDesign().artboards[0]!,
      viewMode: "phone" as const,
      grayscale: false,
      motionSlow: false,
      motionReduced: false,
      gateBusy: false,
      gateResult: null,
      hasManifest: true,
      isReadOnly: false,
      isBaseReadOnly: false,
      workflow: makeMobileDesign().workflow,
      starter: false,
      actionBusy: null,
      publishing: false,
      refreshing: false,
      onSwitchViewMode: vi.fn(),
      onToggleGrayscale: vi.fn(),
      onToggleMotionSlow: vi.fn(),
      onToggleMotionReduced: vi.fn(),
      onOpenComments: vi.fn(),
      onRunGate: vi.fn(),
      onOpenGateResult: vi.fn(),
      onOpenHistory: vi.fn(),
      onConfirmApprove: vi.fn(),
      onConfirmDiscard: vi.fn(),
      onDeliverDemo: vi.fn(),
      onDeliver: vi.fn(),
      onRefresh: vi.fn(),
      onOpenMetaLinks: vi.fn(),
      onOpenEditArtboard: vi.fn(),
      onOpenDeleteArtboard: vi.fn(),
    };

    const singleBoardKeys = buildMobileMoreActions({ ...baseParams, artboardCount: 1 }).map(a => a.key);
    expect(singleBoardKeys).toContain("edit-artboard");
    expect(singleBoardKeys).toContain("edit-links");
    expect(singleBoardKeys).not.toContain("delete-artboard");

    const multiBoardKeys = buildMobileMoreActions({ ...baseParams, artboardCount: 2 }).map(a => a.key);
    expect(multiBoardKeys).toContain("delete-artboard");

    const readOnlyKeys = buildMobileMoreActions({ ...baseParams, isReadOnly: true, isBaseReadOnly: true, artboardCount: 2 }).map(a => a.key);
    expect(readOnlyKeys).not.toContain("edit-links");
    expect(readOnlyKeys).not.toContain("edit-artboard");
    expect(readOnlyKeys).not.toContain("delete-artboard");
  });
});

describe("Deliverable 2: Global Soft-Delete 5s One-Tap Undo Toast", () => {
  it("UndoToast auto-dismisses after 5000ms, resets on newer toastKey, and triggers one-tap undo cleanly", async () => {
    vi.useFakeTimers();
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(UndoToast, {
        theme,
        visible: true,
        toastKey: 1,
        message: "已移入回收站",
        undoLabel: "撤回",
        onUndo,
        onDismiss,
        testID: "test-undo",
      }));
    });
    trackedRenderers.add(renderer);

    const alertBox = renderer.root.find(n => isNodeType(n, "View") && n.props?.testID === "test-undo");
    expect(alertBox.props.accessibilityRole).toBe("alert");

    // Advance 3s then replace with toastKey=2 -> timer resets to a full 5s
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(onDismiss).not.toHaveBeenCalled();

    await act(async () => {
      renderer.update(createElement(UndoToast, {
        theme,
        visible: true,
        toastKey: 2,
        message: "已移入回收站",
        undoLabel: "撤回",
        onUndo,
        onDismiss,
        testID: "test-undo",
      }));
    });
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(onDismiss).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(onDismiss).toHaveBeenCalledTimes(1);

    // One-tap undo cancels timer and fires onUndo
    onDismiss.mockClear();
    await act(async () => {
      renderer.update(createElement(UndoToast, {
        theme,
        visible: true,
        toastKey: 3,
        message: "已移入回收站",
        undoLabel: "撤回",
        onUndo,
        onDismiss,
        testID: "test-undo",
      }));
    });
    const undoBtn = renderer.root.find(n => n.props?.testID === "test-undo-action");
    const undoStyle = typeof undoBtn.props.style === "function" ? undoBtn.props.style({ pressed: false }) : undoBtn.props.style;
    expect(undoStyle.minHeight).toBeGreaterThanOrEqual(44);
    await act(async () => { undoBtn.props.onPress(); });
    expect(onUndo).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(6000); });
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("Board single-task delete shows 5s UndoToast and restores with post-delete revision", async () => {
    let task = makeTask({ id: "00000000-0000-4000-8000-000000000201", title: "可撤回删除任务", revision: 5 });
    const makeDash = (): DashboardUpdate => ({
      unchanged: false,
      projects: [{ id: "__inbox__", name: "未归属项目", path: "" }],
      boards: [{ projectId: "__inbox__", revision: 1, items: [task] }],
      unavailable: [],
      revision: `c-${task.revision}`,
    });
    harness.rpcHandlers.set("project-notes.dashboard", () => makeDash());
    harness.rpcHandlers.set("project-notes.taxonomy.read", () => ({ revision: 1, pools: [], filters: [] }));
    harness.rpcHandlers.set("project-notes.space.inbox", () => ({
      generatedAt: "2026-12-25T00:00:00.000Z",
      spaces: [],
      needsYou: [],
      totals: { activeSpaces: 0, activeTasks: 1, inboxTasks: 0, todoTasks: 0, doingTasks: 1, doneTasks: 0, needsYouCount: 0 },
    }));
    harness.rpcHandlers.set("project-notes.prompts.read", () => ({ version: 1, revision: 1, prompts: [] }));
    harness.rpcHandlers.set("project-notes.design-status", () => ({}));
    harness.rpcHandlers.set("project-notes.write", (input: any) => {
      if (input.operation.type === "delete") {
        expect(input.operation.expectedRevision).toBe(5);
        task = { ...task, deletedAt: "2026-12-25T01:00:00.000Z", revision: 6 };
        return { board: { projectId: "__inbox__", revision: 2, items: [task] }, itemId: task.id, replayed: false, item: task };
      }
      if (input.operation.type === "restore") {
        expect(input.operation.expectedRevision).toBe(6);
        task = { ...task, deletedAt: null, revision: 7 };
        return { board: { projectId: "__inbox__", revision: 3, items: [task] }, itemId: task.id, replayed: false, item: task };
      }
      throw new Error(`unexpected op ${input.operation.type}`);
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(QueryClientProvider, { client: qc },
          createElement(NotesSurface, {
            theme,
            host: { id: "undo-host" } as any,
            layout: { compact: false } as any,
            navigation: {} as any,
          }),
        ),
      );
    });
    trackedRenderers.add(renderer);
    await flush(12);

    // Open card detail -> More -> Move to trash
    const openTaskBtn = renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "可撤回删除任务");
    await act(async () => { openTaskBtn.props.onPress(); });
    await flush();
    const moreBtn = renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "更多");
    await act(async () => { moreBtn.props.onPress(); });
    const delBtn = renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "移入回收站");
    await act(async () => { delBtn.props.onPress(); });
    await flush(12);

    // Board UndoToast is visible; tapping Undo restores using post-delete revision 6
    const undoAction = renderer.root.find(n => n.props?.testID === "board-undo-toast-action");
    await act(async () => { undoAction.props.onPress(); });
    await flush(12);

    const writeOps = harness.rpcCalls.filter(c => c.name === "project-notes.write").map(c => (c.input as any).operation);
    expect(writeOps).toEqual([
      { type: "delete", id: "00000000-0000-4000-8000-000000000201", expectedRevision: 5 },
      { type: "restore", id: "00000000-0000-4000-8000-000000000201", expectedRevision: 6 },
    ]);
  });
});

describe("Deliverable 3: SpaceCockpit ⋯ Menu (Unbind + Move to Trash with 5s Undo) & spaceUnbindTaskRpc", () => {
  it("spaceUnbindTaskRpc removes BOTH space_task link AND LaunchRecords (bound + non-bound) so resolveSpaceTaskIds clears", async () => {
    const tmpDir = await makeTempDir("notes-unbind-");
    const boards = new BoardStore(join(tmpDir, "boards"));
    const links = new LinkStore({ file: join(tmpDir, "links.json") });
    const launches = new LaunchService(boards, new ProjectDirectory(), join(tmpDir, "launches"), { links });
    const launchStore = new LaunchStore(join(tmpDir, "launches"));
    const stateBus = new WorkspaceStateBus();

    const workspaceId = "ws-unbind-1";
    const itemId = "00000000-0000-4000-8000-000000000301";
    const now = "2026-12-25T00:00:00.000Z";

    // Seed space_task link + one bound LaunchRecord + one non-bound orchestrated LaunchRecord
    await links.link({
      relation: "space_task",
      fromType: "space",
      fromId: workspaceId,
      toType: "task",
      toId: itemId,
    });
    await launchStore.save({
      launchId: "bind-record-0001",
      stage: "started",
      workspaceId,
      agentId: "agent-1",
      error: null,
      inputHash: "h1",
      itemId,
      sourceProjectId: "__inbox__",
      createdAt: now,
      archivedAt: null,
      bound: true,
    });
    await launchStore.save({
      launchId: "orch-record-0002",
      stage: "started",
      workspaceId,
      spaceId: workspaceId,
      agentId: "agent-2",
      error: null,
      inputHash: "h2",
      itemId,
      sourceProjectId: "__inbox__",
      createdAt: now,
      archivedAt: null,
    });

    const beforeIds = await resolveSpaceTaskIds({
      workspaceId,
      linkIndex: await links.snapshotIndex(),
      launches,
    });
    expect(beforeIds).toEqual([itemId]);

    const handlers = new Map<string, (input: any, ctx: any) => Promise<any>>();
    const events: Array<{ workspaceId: string; reason: string }> = [];
    stateBus.subscribe(workspaceId, (ev) => { events.push({ workspaceId: ev.workspaceId, reason: ev.reason }); });
    const syncSpaceTaskStats = vi.fn();

    registerSpaceRpcs({
      handle: (contract: PluginRpcContract, fn: any) => { handlers.set(contract.name, fn); },
      stateBus,
      links,
      launches,
      spaceInbox: {} as any,
      spaceBindingService: {} as any,
      reconciler: {} as any,
      latestAgentOf: () => null,
      trackWorkspace: vi.fn(),
      syncSpaceTaskStats,
    } as any);

    const unbindHandler = handlers.get(spaceUnbindTaskRpc.name);
    expect(unbindHandler).toBeTruthy();

    const mockPaseo = { workspaces: {} };
    const result = await unbindHandler!({ workspaceId, itemId }, { paseo: mockPaseo });
    expect(result).toEqual({ ok: true, unlinkedEdges: 1, unboundLaunches: 2 });
    expect(syncSpaceTaskStats).toHaveBeenCalledWith(mockPaseo, workspaceId);
    expect(events.some(e => e.reason === "launch")).toBe(true);

    // Verify resolveSpaceTaskIds no longer shows the task in this Space
    const afterIds = await resolveSpaceTaskIds({
      workspaceId,
      linkIndex: await links.snapshotIndex(),
      launches,
    });
    expect(afterIds).toEqual([]);
    expect(await links.list({ relation: "space_task", fromId: workspaceId, toId: itemId })).toEqual([]);
    expect(await launches.taskIdsForWorkspace(workspaceId)).toEqual([]);
  });

  it("SpaceCockpit ⋯ menu exposes 解绑当前会话 & 移入回收站 with 5s one-tap UndoToast", async () => {
    const taskId = "00000000-0000-4000-8000-000000000401";
    const workspaceId = "ws-cockpit-1";
    const inboxSnapshot: SpaceInboxSnapshot = {
      generatedAt: "2026-12-25T00:00:00.000Z",
      spaces: [{
        workspaceId,
        title: "测试工作区",
        poolId: null,
        poolName: null,
        projectId: null,
        archived: false,
        agentId: "agent-1",
        agentStatus: "idle",
        updatedAt: "2026-12-25T00:00:00.000Z",
        linkedTasks: [{
          projectId: "__inbox__",
          itemId: taskId,
          parentId: null,
          title: "Space 内任务",
          body: "测试解绑与删除",
          status: "doing",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          poolId: null,
          repoId: null,
          revision: 4,
          snapshot: null,
          lastActor: "user",
          hasUndo: false,
          designRefs: [],
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-25T00:00:00.000Z",
        }],
        linkedDesigns: [],
      }],
      needsYou: [],
      totals: { activeSpaces: 1, activeTasks: 1, inboxTasks: 0, todoTasks: 0, doingTasks: 1, doneTasks: 0, needsYouCount: 0 },
    };

    harness.rpcHandlers.set("project-notes.space.inbox", () => inboxSnapshot);
    harness.rpcHandlers.set("project-notes.space-totals", () => ({
      needsYouCount: 0,
      onlyDecisions: false,
      activeSpaces: 1,
      activeTasks: 1,
    }));
    harness.rpcHandlers.set("project-notes.taxonomy.read", () => ({ revision: 1, pools: [], filters: [] }));
    harness.rpcHandlers.set("project-notes.projects", () => ({ projects: [] }));
    harness.rpcHandlers.set("project-notes.designs.list", () => ({ designs: [] }));
    harness.rpcHandlers.set("project-notes.space.unbind-task", () => ({ ok: true, unlinkedEdges: 1, unboundLaunches: 1 }));
    harness.rpcHandlers.set("project-notes.write", (input: any) => {
      if (input.operation.type === "delete") {
        const deleted = makeTask({ id: taskId, revision: 5, deletedAt: "2026-12-25T01:00:00.000Z" });
        return { board: { projectId: "__inbox__", revision: 2, items: [deleted] }, itemId: taskId, replayed: false, item: deleted };
      }
      if (input.operation.type === "restore") {
        const restored = makeTask({ id: taskId, revision: 6, deletedAt: null });
        return { board: { projectId: "__inbox__", revision: 3, items: [restored] }, itemId: taskId, replayed: false, item: restored };
      }
      throw new Error(`unexpected op ${input.operation.type}`);
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        createElement(QueryClientProvider, { client: qc },
          createElement(SpaceCockpitPanelBase, {
            theme,
            host: { id: "cockpit-host" } as any,
            layout: { compact: true } as any,
            workspaceId,
            navigation: {} as any,
            openScreen: vi.fn(),
          } as any),
        ),
      );
    });
    trackedRenderers.add(renderer);
    await flush(12);

    // 1. Open task ⋯ menu -> verify 解绑当前会话 & 移入回收站 -> press 解绑当前会话
    await act(async () => {
      renderer.root.find(n => n.props?.testID === `cockpit-task-more-${taskId}`).props.onPress();
    });
    const unbindBtn = renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "解绑当前会话");
    const trashBtn = renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "移入回收站");
    expect(unbindBtn).toBeTruthy();
    expect(trashBtn).toBeTruthy();

    await act(async () => { unbindBtn.props.onPress(); });
    await flush(12);
    expect(harness.rpcCalls.find(c => c.name === "project-notes.space.unbind-task")?.input).toEqual({
      workspaceId,
      itemId: taskId,
    });

    // 2. Open task ⋯ menu again -> press 移入回收站 -> UndoToast appears -> tap 撤回 restores with revision 5
    await act(async () => {
      renderer.root.find(n => n.props?.testID === `cockpit-task-more-${taskId}`).props.onPress();
    });
    await act(async () => {
      renderer.root.find(n => isNodeType(n, "Pressable") && n.props.accessibilityLabel === "移入回收站").props.onPress();
    });
    await flush(12);

    const cockpitUndoBtn = renderer.root.find(n => n.props?.testID === "cockpit-undo-toast-action");
    await act(async () => { cockpitUndoBtn.props.onPress(); });
    await flush(12);

    const writes = harness.rpcCalls.filter(c => c.name === "project-notes.write").map(c => (c.input as any).operation);
    expect(writes).toEqual([
      { type: "delete", id: taskId, expectedRevision: 4 },
      { type: "restore", id: taskId, expectedRevision: 5 },
    ]);
  });
});

describe("Deliverable 4: BoardDataContext Hot-State Split (Zero BoardOverlays Re-renders on Search / Collapse)", () => {
  it("typing in search and toggling section collapse causes ZERO BoardOverlays and BoardDataContext re-renders", async () => {
    const items = [
      makeTask({ id: "00000000-0000-4000-8000-000000000501", title: "Alpha 搜索目标", status: "doing" }),
      makeTask({ id: "00000000-0000-4000-8000-000000000502", title: "Beta 另一个任务", status: "todo" }),
    ];
    const dash: DashboardUpdate = {
      unchanged: false,
      projects: [{ id: "__inbox__", name: "未归属项目", path: "" }],
      boards: [{ projectId: "__inbox__", revision: 1, items }],
      unavailable: [],
      revision: "c-split-1",
    };
    harness.rpcHandlers.set("project-notes.dashboard", () => dash);
    harness.rpcHandlers.set("project-notes.taxonomy.read", () => ({ revision: 1, pools: [], filters: [] }));
    harness.rpcHandlers.set("project-notes.space.inbox", () => ({
      generatedAt: "2026-12-25T00:00:00.000Z",
      spaces: [],
      needsYou: [],
      totals: { activeSpaces: 0, activeTasks: 2, inboxTasks: 0, todoTasks: 1, doingTasks: 1, doneTasks: 0, needsYouCount: 0 },
    }));
    harness.rpcHandlers.set("project-notes.prompts.read", () => ({ version: 1, revision: 1, prompts: [] }));
    harness.rpcHandlers.set("project-notes.design-status", () => ({}));

    const counts = { overlays: 0, dataObserver: 0, uiObserver: 0 };
    let latestActions: ReturnType<typeof useBoardActions> | null = null;
    let latestVisibleTitles: string[] = [];

    const DataObserver = memo(() => {
      useBoardData();
      useBoardOverlay();
      latestActions = useBoardActions();
      counts.dataObserver += 1;
      return null;
    });

    const UiObserver = memo(() => {
      const ui = useBoardUiState();
      counts.uiObserver += 1;
      latestVisibleTitles = ui.visibleItems.map(i => i.title);
      return null;
    });

    // Memoize the Profiler boundary so parent HarnessRoot re-renders don't trigger Profiler;
    // Profiler.onRender ONLY fires if BoardOverlays itself re-renders via a subscribed context!
    const onOverlaysRender = () => { counts.overlays += 1; };
    const ProfiledOverlays = memo(() =>
      createElement(
        Profiler,
        { id: "board-overlays", onRender: onOverlaysRender },
        createElement(BoardOverlays, { theme }),
      ),
    );

    const stableHost = { id: "split-host" } as any;
    const stableLayout = { compact: false } as any;
    const stableNav = {} as any;

    function HarnessRoot() {
      const { dashboard } = useBoardDashboard("split-host", true, { includeTrash: false, liveConnected: true });
      const { data, ui, overlayStatus, actions, overlay } = useBoardController({
        host: stableHost,
        layout: stableLayout,
        navigation: stableNav,
        compact: false,
        width: 1200,
        visible: true,
        dashboard,
      });
      return (
        <BoardProvider data={data} ui={ui} overlayStatus={overlayStatus} actions={actions} overlay={overlay}>
          <DataObserver />
          <UiObserver />
          <ProfiledOverlays />
        </BoardProvider>
      );
    }

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(createElement(QueryClientProvider, { client: qc }, createElement(HarnessRoot)));
    });
    trackedRenderers.add(renderer);
    await flush(15);

    expect(latestVisibleTitles).toEqual(["Alpha 搜索目标", "Beta 另一个任务"]);

    // Baseline render counts after initial data settles
    const baselineOverlays = counts.overlays;
    const baselineData = counts.dataObserver;
    const baselineUi = counts.uiObserver;

    // Simulate rapid search keystrokes + section collapse + checkbox selection
    await act(async () => { latestActions!.setSearch("A"); });
    await act(async () => { latestActions!.setSearch("Al"); });
    await act(async () => { latestActions!.setSearch("Alpha"); });
    await act(async () => { latestActions!.toggleSection("status:todo"); });
    await act(async () => { latestActions!.toggleSection("status:doing"); });
    await flush(5);

    // Hot UI consumer updated accurately
    expect(latestVisibleTitles).toEqual(["Alpha 搜索目标"]);
    expect(counts.uiObserver).toBeGreaterThan(baselineUi);

    // ZERO re-renders of BoardOverlays AND ZERO re-renders of cold BoardDataContext consumer!
    expect(counts.overlays - baselineOverlays).toBe(0);
    expect(counts.dataObserver - baselineData).toBe(0);

    // Also verify Design Archive Undo callback is wired through BoardActionsContext
    harness.rpcHandlers.set(designLibraryUpdateMetaRpc.name, (input: any) => ({
      key: input.key,
      slug: input.slug,
      archived: input.archived ?? false,
    }));
    const sampleDesign: DesignLibraryEntryView = {
      key: "dsn-arch-1",
      slug: "hero",
      title: "首页改版",
      commit: "",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
      archived: false,
      artboards: [],
      artboardRefs: [],
      live: true,
    };
    await act(async () => { latestActions!.notifyDesignArchived(sampleDesign); });
    await act(async () => { await latestActions!.executeUndoToast(); });
    await flush(5);

    expect(harness.rpcCalls.find(c => c.name === designLibraryUpdateMetaRpc.name)?.input).toEqual({
      key: "dsn-arch-1",
      slug: "hero",
      archived: false,
    });
  });
});
