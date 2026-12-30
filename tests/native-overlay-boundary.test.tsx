import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactNode } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider, environmentManager, notifyManager } from "@tanstack/react-query";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginRpcContract, PluginTheme } from "@getpaseo/plugin";
import type { BoardItem } from "../shared/board";
import type { CallRpc } from "../client/canvas/types";

const state = vi.hoisted(() => ({
  platform: "ios" as "ios" | "android" | "web",
  linkingOpenUrl: vi.fn<(url: string) => Promise<void>>(async () => undefined),
  copyImpl: vi.fn<(text: string) => Promise<void>>(async () => undefined),
  toasts: [] as Array<{ message: string; variant?: string }>,
  openExternalUrlAvailable: false,
  openExternalUrl: vi.fn<(url: string) => Promise<void>>(async () => undefined),
  backListeners: [] as Array<() => boolean>,
}));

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
  Platform: {
    get OS() {
      return state.platform;
    },
    select: (spec: Record<string, unknown>) => spec[state.platform] ?? spec.default,
  },
  BackHandler: {
    addEventListener: (_eventName: string, handler: () => boolean) => {
      state.backListeners.push(handler);
      return {
        remove: () => {
          const idx = state.backListeners.indexOf(handler);
          if (idx >= 0) state.backListeners.splice(idx, 1);
        },
      };
    },
  },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
  Linking: {
    openURL: (url: string) => state.linkingOpenUrl(url),
  },
  Modal: ({ visible, onRequestClose, children }: { visible?: boolean; onRequestClose?: () => void; children?: ReactNode }) =>
    visible ? createElement("RNModal", { onRequestClose }, children) : null,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  get openExternalUrl() {
    return state.openExternalUrlAvailable ? state.openExternalUrl : undefined;
  },
  useRpc: () => async () => {
    throw new Error("unexpected host useRpc");
  },
}));

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const { createElement: h } = await import("react");
  const Modal = Object.assign(
    ({ open, title, onOpenChange, children }: { open: boolean; title: string; onOpenChange?: (open: boolean) => void; children: ReactNode }) =>
      open ? h("PaseoHostModal", { title, onOpenChange }, children) : null,
    { Content: ({ children }: { children: ReactNode }) => children },
  );
  const FlatList = ({ data, renderItem, ListEmptyComponent, ...props }: any) =>
    h(
      "FlatList",
      props,
      data.length
        ? data.map((item: any, index: number) => h("Row", { key: index }, renderItem({ item, index })))
        : ListEmptyComponent,
    );
  return {
    Icon: "Icon",
    Modal,
    FlatList,
    ScrollView: "ScrollView",
    TextInput: "TextInput",
    copyText: (text: string) => state.copyImpl(text),
    useToast: () => ({
      show: (message: string, options?: { variant?: string }) => {
        state.toasts.push({ message, variant: options?.variant });
      },
      error: (message: string) => {
        state.toasts.push({ message, variant: "error" });
      },
    }),
  };
});

const {
  AdaptiveModalContext,
  EmbeddedNativeModalHost,
  NativeOverlayBoundary,
  NativeOverlayContext,
  Z_INDEX,
  useInsideAdaptiveModal,
} = await import("../client/platform/overlay-portal");
const { KEY_SCOPE_PRIORITY } = await import("../client/platform/key-scope");
const { OverlayModalShell } = await import("../client/design-modal-shell");
const { ActionMenu, AdaptiveModal } = await import("../client/kit");
const { ReparentPicker } = await import("../client/primitives/reparent-picker");
const { FilePreviewDialog, NoteFiles } = await import("../client/files");
const { DesignCanvasView, disposeDesignCanvasViewSlots } = await import("../client/design-canvas-view");
const { LazyDialogLoadingFallback, lazySurfaces } = await import("../client/lazy-chunk");
const { isLocalPathRef, openTaskAuthorityRef, stripFileLineSuffix } = await import("../client/primitives/host-bridge");
const { readFilePreview } = await import("../server/files");
const { registerBoardRpcs } = await import("../server/adapters/rpc-board");
const { readFileRpc } = await import("../shared/files");

const theme: PluginTheme = {
  colors: {
    surface0: "#0d1117",
    surface1: "#161b22",
    surface2: "#21262d",
    border: "#30363d",
    foreground: "#f0f6fc",
    foregroundMuted: "#8b949e",
    accent: "#2f81f7",
    accentForeground: "#ffffff",
    statusSuccess: "#3fb950",
    statusWarning: "#d29922",
    statusDanger: "#f85149",
  },
} as unknown as PluginTheme;

const now = "2026-12-29T00:00:00.000Z";
const makeTask = (id: string, title: string, parentId: string | null = null): BoardItem => ({
  id,
  projectId: "prj_a",
  poolId: "pool_a",
  repoId: "prj_a",
  parentId,
  revision: 1,
  kind: "task",
  workType: "requirement",
  title,
  body: "",
  status: "todo",
  priority: "normal",
  pinned: false,
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
});

const mounted: ReactTestRenderer[] = [];
const tempDirs: string[] = [];

const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;
const textContent = (root: ReactTestInstance) =>
  root.findAll(node => is(node, "Text")).flatMap(node => node.children).filter((c): c is string => typeof c === "string").join("\n");

function track(r: ReactTestRenderer): ReactTestRenderer {
  mounted.push(r);
  return r;
}

environmentManager.setIsServer(() => false);
notifyManager.setScheduler(queueMicrotask);

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).IS_REACT_NATIVE_TEST_ENVIRONMENT = true;
  state.platform = "ios";
  state.linkingOpenUrl.mockReset();
  state.linkingOpenUrl.mockResolvedValue(undefined);
  state.copyImpl.mockReset();
  state.copyImpl.mockResolvedValue(undefined);
  state.toasts.length = 0;
  state.openExternalUrlAvailable = false;
  state.openExternalUrl.mockReset();
  state.backListeners.length = 0;
});

afterEach(async () => {
  while (mounted.length) {
    const r = mounted.pop()!;
    await act(async () => {
      r.unmount();
    });
  }
  disposeDesignCanvasViewSlots();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("NativeOverlayBoundary & in-tree stacking on iOS", () => {
  it("renders stacked OverlayModalShell (MODAL + PRESENT) and nested AdaptiveModals (ActionMenu, FilePreviewDialog, ReparentPicker) with ZERO native RNModal or PaseoHostModal elements", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mockRpc: CallRpc = (async (contract: PluginRpcContract) => {
      if (contract.name === "project-notes.file.read") {
        return {
          kind: "text",
          name: "spec.md",
          path: "docs/spec.md",
          size: 24,
          mime: "text/markdown",
          text: "# Architecture Spec\nAll good.",
          truncated: false,
        };
      }
      throw new Error(`unexpected ${contract.name}`);
    }) as CallRpc;

    const tasks = [
      makeTask("task-1", "任务详情主体"),
      makeTask("task-2", "目标父任务"),
    ];

    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(
        <QueryClientProvider client={client}>
          <NativeOverlayBoundary>
            <OverlayModalShell
              theme={theme}
              title="任务详情"
              open
              layer="MODAL"
              onClose={vi.fn()}
              testID="detail-shell"
            >
              {createElement("Text", null, "详情内容")}
              <FilePreviewDialog
                theme={theme}
                hostId="host-ios"
                file={{ label: "spec.md", path: "docs/spec.md" }}
                projectId="prj_a"
                rpc={mockRpc}
                onClose={vi.fn()}
              />
              <ActionMenu
                theme={theme}
                title="更多操作"
                open
                onClose={vi.fn()}
                actions={[{ key: "edit", label: "编辑任务", onPress: vi.fn() }]}
              />
              <ReparentPicker
                itemId="task-1"
                currentParentId={null}
                items={tasks}
                theme={theme}
                open
                compact
                onClose={vi.fn()}
                onSelectParent={vi.fn()}
              />
            </OverlayModalShell>
            <OverlayModalShell
              theme={theme}
              title="设计画布"
              open
              layer="PRESENT"
              onClose={vi.fn()}
              testID="design-shell"
            >
              {createElement("Text", null, "画布内容")}
            </OverlayModalShell>
          </NativeOverlayBoundary>
        </QueryClientProvider>,
      ));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // ZERO native UIKit modals and ZERO Paseo host modals mounted!
    expect(r.root.findAll(node => is(node, "RNModal"))).toHaveLength(0);
    expect(r.root.findAll(node => is(node, "PaseoHostModal"))).toHaveLength(0);

    // Every overlay rendered in-tree inside the boundary host!
    const allText = textContent(r.root);
    expect(allText).toContain("详情内容");
    expect(allText).toContain("画布内容");
    expect(allText).toContain("编辑任务");
    expect(allText).toContain("目标父任务");
    expect(allText).toContain("# Architecture Spec");

    // Verify z-index paint order: MODAL (50) < PRESENT (60) < POPOVER (65) < CONFIRM (70)
    const dialogs = r.root.findAll(node => node.props.role === "dialog");
    const labels = dialogs.map(node => node.props["aria-label"]);
    const detailIdx = labels.indexOf("任务详情");
    const designIdx = labels.indexOf("设计画布");
    const menuIdx = labels.indexOf("更多操作");
    const previewIdx = labels.indexOf("spec.md");
    expect(detailIdx).toBeGreaterThanOrEqual(0);
    expect(designIdx).toBeGreaterThan(detailIdx);
    expect(menuIdx).toBeGreaterThan(designIdx);
    expect(previewIdx).toBeGreaterThan(menuIdx);
    expect(Z_INDEX.MODAL).toBeLessThan(Z_INDEX.PRESENT);
    expect(Z_INDEX.PRESENT).toBeLessThan(Z_INDEX.POPOVER);
    expect(Z_INDEX.POPOVER).toBeLessThan(Z_INDEX.CONFIRM);
  });

  it("mounts exactly ONE native RNModal for standalone OverlayModalShell on iOS and catches nested FilePreviewDialog & ActionMenu in-tree", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const mockRpc: CallRpc = (async () => ({
      kind: "text",
      name: "readme.md",
      path: "README.md",
      size: 12,
      mime: "text/markdown",
      text: "Hello Native",
      truncated: false,
    })) as CallRpc;

    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(
        <QueryClientProvider client={client}>
          <OverlayModalShell
            theme={theme}
            title="独立任务弹窗"
            open
            onClose={vi.fn()}
          >
            {createElement("Text", null, "独立正文")}
            <FilePreviewDialog
              theme={theme}
              hostId="host-ios-standalone"
              file={{ label: "README.md", path: "README.md" }}
              rpc={mockRpc}
              onClose={vi.fn()}
            />
            <ActionMenu
              theme={theme}
              title="操作菜单"
              open
              onClose={vi.fn()}
              actions={[{ key: "copy", label: "复制链接", onPress: vi.fn() }]}
            />
          </OverlayModalShell>
        </QueryClientProvider>,
      ));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Standalone OverlayModalShell uses ONE RNModal; nested AdaptiveModals stay 100% in-tree!
    expect(r.root.findAll(node => is(node, "RNModal"))).toHaveLength(1);
    expect(r.root.findAll(node => is(node, "PaseoHostModal"))).toHaveLength(0);
    const allText = textContent(r.root);
    expect(allText).toContain("独立正文");
    expect(allText).toContain("Hello Native");
    expect(allText).toContain("复制链接");
  });

  it("EmbeddedNativeModalHost keeps exactly ONE RNModal on iOS across stacked children and passes through on Web", async () => {
    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(
        <EmbeddedNativeModalHost open onRequestClose={vi.fn()}>
          <OverlayModalShell theme={theme} title="任务弹窗" open onClose={vi.fn()}>
            {createElement("Text", null, "TaskBody")}
          </OverlayModalShell>
          <AdaptiveModal theme={theme} title="二次确认" open onOpenChange={vi.fn()} layer="CONFIRM">
            {createElement("Text", null, "ConfirmBody")}
          </AdaptiveModal>
        </EmbeddedNativeModalHost>,
      ));
    });

    expect(r.root.findAll(node => is(node, "RNModal"))).toHaveLength(1);
    expect(r.root.findAll(node => is(node, "PaseoHostModal"))).toHaveLength(0);
    const iosText = textContent(r.root);
    expect(iosText).toContain("TaskBody");
    expect(iosText).toContain("ConfirmBody");

    // On Web, EmbeddedNativeModalHost passes through and AdaptiveModal delegates to PaseoHostModal.
    state.platform = "web";
    let webR!: ReactTestRenderer;
    await act(async () => {
      webR = track(create(
        <EmbeddedNativeModalHost open onRequestClose={vi.fn()}>
          <AdaptiveModal theme={theme} title="Web确认" open onOpenChange={vi.fn()}>
            {createElement("Text", null, "WebBody")}
          </AdaptiveModal>
        </EmbeddedNativeModalHost>,
      ));
    });
    expect(webR.root.findAll(node => is(node, "RNModal"))).toHaveLength(0);
    expect(webR.root.findAll(node => is(node, "PaseoHostModal"))).toHaveLength(1);
  });

  it("FilePreviewDialog pins Close on loading/error, shows Retry on error, and toasts clipboard failures", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let fail = true;
    const onClose = vi.fn();
    const mockRpc = vi.fn(async () => {
      if (fail) throw new Error("文件读取失败");
      return {
        kind: "text",
        name: "a.md",
        path: "docs/a.md",
        size: 8,
        mime: "text/markdown",
        text: "Recovered",
        truncated: false,
      };
    });

    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(
        <QueryClientProvider client={client}>
          <NativeOverlayBoundary>
            <FilePreviewDialog
              theme={theme}
              hostId="host-retry"
              file={{ label: "a.md", path: "docs/a.md" }}
              poolId="pool_1"
              rpc={mockRpc as unknown as CallRpc}
              onClose={onClose}
            />
          </NativeOverlayBoundary>
        </QueryClientProvider>,
      ));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Error state shows error message + Retry + Close, and forwarded poolId in RPC input.
    expect(mockRpc).toHaveBeenCalledWith(
      expect.objectContaining({ name: "project-notes.file.read" }),
      { path: "docs/a.md", poolId: "pool_1" },
    );
    expect(textContent(r.root)).toContain("文件读取失败");
    const closeBtn = r.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "关闭")[0];
    const retryBtn = r.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "重试")[0];
    expect(closeBtn).toBeDefined();
    expect(retryBtn).toBeDefined();

    // Clipboard failure surfaces error toast instead of swallowing rejection.
    state.copyImpl.mockRejectedValueOnce(new Error("clipboard denied"));
    const copyBtn = r.root.findAll(node => is(node, "Pressable") && node.props.accessibilityLabel === "复制路径")[0]!;
    await act(async () => {
      await copyBtn.props.onPress();
      await Promise.resolve();
    });
    expect(state.toasts.some(entry => entry.variant === "error" && entry.message.includes("clipboard denied"))).toBe(true);

    // Pressing Retry refetches and displays recovered text.
    fail = false;
    await act(async () => {
      await retryBtn!.props.onPress();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(textContent(r.root)).toContain("Recovered");
  });
});

describe("openTaskAuthorityRef line suffixes & native Linking fallback", () => {
  it("strips :line, :line:col, #L10-L20, #L12C4 without breaking Windows drive letters", () => {
    expect(stripFileLineSuffix("detail.tsx:42")).toBe("detail.tsx");
    expect(stripFileLineSuffix("client/detail.tsx:42:10")).toBe("client/detail.tsx");
    expect(stripFileLineSuffix("src/a.ts#L10-L20")).toBe("src/a.ts");
    expect(stripFileLineSuffix("src/a.ts#L12C4")).toBe("src/a.ts");
    expect(stripFileLineSuffix("C:\\repo\\docs\\spec.md:12")).toBe("C:\\repo\\docs\\spec.md");
    expect(stripFileLineSuffix("C:\\repo\\docs\\spec.md")).toBe("C:\\repo\\docs\\spec.md");
    expect(stripFileLineSuffix("http://localhost:3000")).toBe("http://localhost:3000");
  });

  it("routes detail.tsx:42, src/a.ts#L10-L20, https:// via Linking.openURL, and design:<key>/<slug>", () => {
    const onPreviewFile = vi.fn();
    const onOpenDesign = vi.fn();

    expect(isLocalPathRef("detail.tsx:42")).toBe(true);
    expect(isLocalPathRef("client/detail.tsx:42")).toBe(true);
    expect(isLocalPathRef("src/a.ts#L10-L20")).toBe(true);
    expect(isLocalPathRef("javascript://alert(1)")).toBe(false);

    expect(openTaskAuthorityRef("detail.tsx:42", { onPreviewFile })).toBe("file-preview");
    expect(onPreviewFile).toHaveBeenLastCalledWith("detail.tsx");

    expect(openTaskAuthorityRef("src/a.ts#L10-L20", { onPreviewFile })).toBe("file-preview");
    expect(onPreviewFile).toHaveBeenLastCalledWith("src/a.ts");

    expect(openTaskAuthorityRef("https://example.com/native-link")).toBe("external");
    expect(state.linkingOpenUrl).toHaveBeenCalledWith("https://example.com/native-link");

    expect(openTaskAuthorityRef("design:dsn-abc123/checkout-flow", { onOpenDesign })).toBe("design");
    expect(onOpenDesign).toHaveBeenCalledWith(expect.objectContaining({
      key: "dsn-abc123",
      slug: "checkout-flow",
    }));
  });
});

describe("readFilePreview & readFileRpc relative resolution", () => {
  it("strips :line and #L10 safely in readFilePreview and blocks ../ traversal", async () => {
    const root = await mkdtemp(join(tmpdir(), "pn-overlay-files-"));
    tempDirs.push(root);
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    await mkdir(join(repoA, "src"), { recursive: true });
    await mkdir(repoB, { recursive: true });
    await writeFile(join(repoA, "src", "a.ts"), "export const answer = 42;\n");
    await writeFile(join(repoB, "secret.txt"), "TOP_SECRET");

    const fromColon = await readFilePreview("src/a.ts:12:4", { baseDir: repoA });
    expect(fromColon).toMatchObject({ kind: "text", name: "a.ts" });
    if (fromColon.kind === "text") expect(fromColon.text).toContain("answer = 42");

    const fromHash = await readFilePreview("src/a.ts#L1-L10", { baseDir: repoA });
    expect(fromHash).toMatchObject({ kind: "text", name: "a.ts" });

    await expect(
      readFilePreview("../repo-b/secret.txt:1", { baseDir: repoA, allowedRoots: [repoA, repoB] }),
    ).rejects.toThrow(/允许范围/);
    await expect(
      readFilePreview("../repo-b/secret.txt#L1", { baseDir: repoA, allowedRoots: [repoA, repoB] }),
    ).rejects.toThrow(/允许范围/);
  });

  it("resolves __inbox__ relative refs via poolId repos and authorized allowedRoots while blocking traversal and symlink escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "pn-rpc-files-"));
    tempDirs.push(root);
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    const outside = join(root, "outside");
    await mkdir(join(repoA, "can-word-admin"), { recursive: true });
    await mkdir(join(repoB, "docs"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(repoA, "can-word-admin", "00-总览.md"), "# 总览\n");
    await writeFile(join(repoB, "docs", "pool-only.md"), "# Pool Repo B\n");
    await writeFile(join(outside, "escape.md"), "NOPE");
    await symlink(join(outside, "escape.md"), join(repoA, "sym.md"));

    let fileHandler: ((input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) | undefined;
    registerBoardRpcs({
      handle: (contract: { name: string }, fn: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) => {
        if (contract.name === readFileRpc.name) fileHandler = fn;
      },
      projects: {
        list: async () => [
          { projectId: "prj_a", projectDisplayName: "Repo A", projectRootPath: repoA },
          { projectId: "prj_b", projectDisplayName: "Repo B", projectRootPath: repoB },
        ],
      },
      taxonomy: {
        read: async () => ({
          revision: 1,
          pools: [{ id: "pool_1", name: "Pool 1", color: "blue", order: 0, createdAt: now, repoIds: ["prj_b"] }],
          filters: [],
        }),
      },
      legacyPools: async () => [],
      store: {
        prepareSearchScope: async () => null,
        readAll: async () => [],
      },
    } as never);

    expect(fileHandler).toBeTypeOf("function");

    // 1. __inbox__ + poolId resolves through pool's repoIds (repoB)
    const viaPool = await fileHandler!(
      readFileRpc.input.parse({ path: "docs/pool-only.md:5", projectId: "__inbox__", poolId: "pool_1" }),
      { paseo: {} },
    );
    expect(viaPool).toMatchObject({ kind: "text", name: "pool-only.md" });

    // 2. __inbox__ without poolId probes authorized allowedRoots (repoA)
    const viaAllowed = await fileHandler!(
      readFileRpc.input.parse({ path: "can-word-admin/00-总览.md:12", projectId: "__inbox__" }),
      { paseo: {} },
    );
    expect(viaAllowed).toMatchObject({ kind: "text", name: "00-总览.md" });

    // 3. Traversal and symlink escape remain strictly blocked!
    await expect(
      fileHandler!(readFileRpc.input.parse({ path: "../outside/escape.md", projectId: "__inbox__" }), { paseo: {} }),
    ).rejects.toThrow();
    await expect(
      fileHandler!(readFileRpc.input.parse({ path: "sym.md", projectId: "__inbox__" }), { paseo: {} }),
    ).rejects.toThrow();
    await expect(
      fileHandler!(readFileRpc.input.parse({ path: "sym.md", projectId: "prj_a" }), { paseo: {} }),
    ).rejects.toThrow(/允许范围/);
  });

  it("resolves readFileRpc across Tier 1 (projectId) -> Tier 2 (poolId sibling repo) -> Tier 3 (allowedRoots) and allows ..notes.md / literal colon names", async () => {
    const root = await mkdtemp(join(tmpdir(), "pn-rpc-tiers-"));
    tempDirs.push(root);
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    const repoC = join(root, "repo-c");
    await mkdir(join(repoA, "docs"), { recursive: true });
    await mkdir(join(repoB, "docs"), { recursive: true });
    await mkdir(join(repoC, "docs"), { recursive: true });
    await writeFile(join(repoA, "docs", "in-a.md"), "# From Repo A\n");
    await writeFile(join(repoB, "docs", "in-b.md"), "# From Sibling Repo B\n");
    await writeFile(join(repoC, "docs", "in-c.md"), "# From Allowed Repo C\n");
    await writeFile(join(repoA, "..notes.md"), "# Leading Double Dot Valid File\n");
    await writeFile(join(repoA, "report"), "STRIPPED_FALLBACK\n");
    await writeFile(join(repoA, "report:2026"), "LITERAL COLON FILE CONTENT\n");

    let fileHandler: ((input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) | undefined;
    const readAllSpy = vi.fn(async () => []);
    registerBoardRpcs({
      handle: (contract: { name: string }, fn: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) => {
        if (contract.name === readFileRpc.name) fileHandler = fn;
      },
      projects: {
        list: async () => [
          { projectId: "prj_a", projectDisplayName: "Repo A", projectRootPath: repoA },
          { projectId: "prj_b", projectDisplayName: "Repo B", projectRootPath: repoB },
          { projectId: "prj_c", projectDisplayName: "Repo C", projectRootPath: repoC },
        ],
      },
      taxonomy: {
        read: async () => ({
          revision: 1,
          pools: [{ id: "pool_ab", name: "Pool AB", color: "blue", order: 0, createdAt: now, repoIds: ["prj_a", "prj_b"] }],
          filters: [],
        }),
      },
      legacyPools: async () => [],
      store: {
        prepareSearchScope: async () => null,
        readAll: readAllSpy,
      },
    } as never);

    // Tier 1: task bound to Repo A resolves doc in Repo A
    const tier1 = await fileHandler!(
      readFileRpc.input.parse({ path: "docs/in-a.md", projectId: "prj_a", poolId: "pool_ab" }),
      { paseo: {} },
    );
    expect(tier1).toMatchObject({ kind: "text", name: "in-a.md" });

    // Tier 2: task bound to Repo A in pool_ab resolves doc living in sibling Repo B!
    const tier2 = await fileHandler!(
      readFileRpc.input.parse({ path: "docs/in-b.md:10", projectId: "prj_a", poolId: "pool_ab" }),
      { paseo: {} },
    );
    expect(tier2).toMatchObject({ kind: "text", name: "in-b.md" });
    if ((tier2 as { kind: string; text?: string }).kind === "text") {
      expect((tier2 as { text: string }).text).toContain("Sibling Repo B");
    }

    // Tier 3: falls through to remaining authorized bound project root Repo C!
    const tier3 = await fileHandler!(
      readFileRpc.input.parse({ path: "docs/in-c.md", projectId: "prj_a", poolId: "pool_ab" }),
      { paseo: {} },
    );
    expect(tier3).toMatchObject({ kind: "text", name: "in-c.md" });

    // Valid leading-double-dot filename (`..notes.md`) and literal `:<digits>` filename (`report:2026`) work!
    const doubleDot = await fileHandler!(
      readFileRpc.input.parse({ path: "..notes.md", projectId: "prj_a" }),
      { paseo: {} },
    );
    expect(doubleDot).toMatchObject({ kind: "text", name: "..notes.md" });
    const literalColon = await fileHandler!(
      readFileRpc.input.parse({ path: "report:2026", projectId: "prj_a" }),
      { paseo: {} },
    );
    expect(literalColon).toMatchObject({ name: "report:2026", size: "LITERAL COLON FILE CONTENT\n".length });
    expect(readAllSpy).not.toHaveBeenCalled();
  });

  it("rejects unresolved relative paths (../../etc/passwd, boards.sqlite, .env) in readFilePreview & readFileRpc without ever reading process.cwd()", async () => {
    const cwdRoot = await mkdtemp(join(tmpdir(), "pn-cwd-guard-"));
    tempDirs.push(cwdRoot);
    await writeFile(join(cwdRoot, "boards.sqlite"), "SECRET_DAEMON_DB");
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwdRoot);

    try {
      // Direct readFilePreview with NO baseDir must never resolve against process.cwd() (even if allowedRoots includes cwdRoot!)
      await expect(readFilePreview("../../etc/passwd", { allowedRoots: [cwdRoot] })).rejects.toThrow(/允许范围/);
      await expect(readFilePreview("boards.sqlite", { allowedRoots: [cwdRoot] })).rejects.toThrow(/文件不存在/);
      await expect(readFilePreview(".env", { allowedRoots: [cwdRoot] })).rejects.toThrow(/敏感/);

      // readFilePreview("~") resolves to homedir() (a directory -> missing or outsideAllowedRoots), never ./~
      await expect(readFilePreview("~", { allowedRoots: [cwdRoot] })).rejects.toThrow();

      // readFileRpc with no matching project roots must never resolve against process.cwd() or scan boards!
      let fileHandler: ((input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) | undefined;
      const readAllSpy = vi.fn(async () => []);
      registerBoardRpcs({
        handle: (contract: { name: string }, fn: (input: unknown, ctx: { paseo: unknown }) => Promise<unknown>) => {
          if (contract.name === readFileRpc.name) fileHandler = fn;
        },
        projects: { list: async () => [] },
        taxonomy: { read: async () => ({ revision: 1, pools: [], filters: [] }) },
        legacyPools: async () => [],
        store: {
          prepareSearchScope: async () => null,
          readAll: readAllSpy,
        },
      } as never);

      await expect(
        fileHandler!(readFileRpc.input.parse({ path: "../../etc/passwd" }), { paseo: {} }),
      ).rejects.toThrow(/允许范围/);
      await expect(
        fileHandler!(readFileRpc.input.parse({ path: "boards.sqlite" }), { paseo: {} }),
      ).rejects.toThrow(/文件不存在/);
      await expect(
        fileHandler!(readFileRpc.input.parse({ path: ".env" }), { paseo: {} }),
      ).rejects.toThrow(/敏感/);
      expect(readAllSpy).not.toHaveBeenCalled();
    } finally {
      cwdSpy.mockRestore();
    }
  });
});

describe("Cross-chunk context singletons, Android Back LIFO dismissTop, AdaptiveModal polish & lazy close bars", () => {
  it("shares NativeOverlayContext and AdaptiveModalContext singletons on globalThis across reloaded chunk modules", async () => {
    const g = globalThis as Record<string, unknown>;
    expect(g.__paseoNativeOverlayContextV1).toBe(NativeOverlayContext);
    expect(g.__paseoAdaptiveModalContextV1).toBe(AdaptiveModalContext);

    // Simulate a separately bundled chunk importing overlay-portal.tsx after module reset
    vi.resetModules();
    const secondChunk = await import("../client/platform/overlay-portal");
    expect(secondChunk.NativeOverlayContext).toBe(NativeOverlayContext);
    expect(secondChunk.AdaptiveModalContext).toBe(AdaptiveModalContext);

    // Slot registered by secondChunk renders inside NativeOverlayBoundary from the boot chunk!
    function CrossChunkSlot() {
      secondChunk.useNativeOverlaySlot(
        "cross-chunk-slot",
        true,
        "MODAL",
        createElement("Text", null, "CrossChunkContent"),
      );
      return null;
    }

    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(
        <NativeOverlayBoundary>
          <CrossChunkSlot />
        </NativeOverlayBoundary>,
      ));
    });
    expect(textContent(r.root)).toContain("CrossChunkContent");
  });

  it("handles Android hardwareBackPress LIFO via dismissTop() and blocks dismissal when top overlay has dismissible=false", async () => {
    state.platform = "android";
    const closeShell = vi.fn();
    const closePopover = vi.fn();
    const closeConfirm = vi.fn();

    function Stack({
      showShell,
      showPopover,
      showBlockingConfirm,
    }: {
      showShell: boolean;
      showPopover: boolean;
      showBlockingConfirm: boolean;
    }) {
      return (
        <NativeOverlayBoundary>
          <OverlayModalShell theme={theme} title="主弹窗" open={showShell} layer="MODAL" onClose={closeShell}>
            {createElement("Text", null, "ShellBody")}
          </OverlayModalShell>
          <AdaptiveModal
            theme={theme}
            title="操作菜单"
            open={showPopover}
            layer="POPOVER"
            onOpenChange={open => { if (!open) closePopover(); }}
          >
            {createElement("Text", null, "PopoverBody")}
          </AdaptiveModal>
          <AdaptiveModal
            theme={theme}
            title="不可关闭确认"
            open={showBlockingConfirm}
            layer="CONFIRM"
            dismissible={false}
            onOpenChange={open => { if (!open) closeConfirm(); }}
          >
            {createElement("Text", null, "BlockingBody")}
          </AdaptiveModal>
        </NativeOverlayBoundary>
      );
    }

    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(<Stack showShell showPopover showBlockingConfirm />));
    });
    expect(state.backListeners).toHaveLength(1);
    const pressBack = () => state.backListeners[0]!();

    // Top entry is CONFIRM with dismissible=false -> consumes Back (true) without closing anything!
    expect(pressBack()).toBe(true);
    expect(closeConfirm).not.toHaveBeenCalled();
    expect(closePopover).not.toHaveBeenCalled();
    expect(closeShell).not.toHaveBeenCalled();

    // Remove blocking confirm -> top entry is now POPOVER -> Back dismisses POPOVER first!
    await act(async () => {
      r.update(<Stack showShell showPopover showBlockingConfirm={false} />);
    });
    expect(pressBack()).toBe(true);
    expect(closePopover).toHaveBeenCalledTimes(1);
    expect(closeShell).not.toHaveBeenCalled();

    // Remove POPOVER -> top entry is now MODAL -> Back dismisses MODAL!
    await act(async () => {
      r.update(<Stack showShell showPopover={false} showBlockingConfirm={false} />);
    });
    expect(pressBack()).toBe(true);
    expect(closeShell).toHaveBeenCalledTimes(1);

    // Empty stack -> Back returns false so Android/host navigation takes over!
    await act(async () => {
      r.update(<Stack showShell={false} showPopover={false} showBlockingConfirm={false} />);
    });
    expect(pressBack()).toBe(false);
  });

  it("EmbeddedNativeModalHost and standalone disabled OverlayModalShell dismiss inner overlays LIFO on Modal onRequestClose before closing parent", async () => {
    state.platform = "android";
    const hostClose = vi.fn();
    const innerModalClose = vi.fn();
    const shellClose = vi.fn();

    // 1. EmbeddedNativeModalHost pops inner slot first, only calls hostClose when stack is empty.
    let embeddedR!: ReactTestRenderer;
    await act(async () => {
      embeddedR = track(create(
        <EmbeddedNativeModalHost open onRequestClose={hostClose}>
          <AdaptiveModal
            theme={theme}
            title="内嵌弹层"
            open
            layer="CONFIRM"
            onOpenChange={open => { if (!open) innerModalClose(); }}
          >
            {createElement("Text", null, "Inner")}
          </AdaptiveModal>
        </EmbeddedNativeModalHost>,
      ));
    });
    const embeddedModal = embeddedR.root.find(node => is(node, "RNModal"));
    await act(async () => { embeddedModal.props.onRequestClose(); });
    expect(innerModalClose).toHaveBeenCalledTimes(1);
    expect(hostClose).not.toHaveBeenCalled();

    await act(async () => {
      embeddedR.update(<EmbeddedNativeModalHost open onRequestClose={hostClose}>{null}</EmbeddedNativeModalHost>);
    });
    await act(async () => { embeddedR.root.find(node => is(node, "RNModal")).props.onRequestClose(); });
    expect(hostClose).toHaveBeenCalledTimes(1);

    // 2. Standalone OverlayModalShell with disabled={true} still dismisses nested child AdaptiveModal on Back (no deadlock!)
    const nestedClose = vi.fn();
    let standaloneR!: ReactTestRenderer;
    await act(async () => {
      standaloneR = track(create(
        <OverlayModalShell theme={theme} title="独立父壳" open disabled onClose={shellClose}>
          <AdaptiveModal
            theme={theme}
            title="嵌套确认"
            open
            layer="CONFIRM"
            onOpenChange={open => { if (!open) nestedClose(); }}
          >
            {createElement("Text", null, "NestedChild")}
          </AdaptiveModal>
        </OverlayModalShell>,
      ));
    });
    await act(async () => { standaloneR.root.find(node => is(node, "RNModal")).props.onRequestClose(); });
    expect(nestedClose).toHaveBeenCalledTimes(1);
    expect(shellClose).not.toHaveBeenCalled();
  });

  it("AdaptiveModal forwards testID, wraps inside SafeAreaView, sets flexGrow:0 on ScrollView, and provides useInsideAdaptiveModal()", async () => {
    let outsideFlag = true;
    let insideFlag = false;
    function Probe({ onReport }: { onReport: (val: boolean) => void }) {
      onReport(useInsideAdaptiveModal());
      return createElement("Text", null, "ProbeBody");
    }

    let r!: ReactTestRenderer;
    await act(async () => {
      r = track(create(
        <NativeOverlayBoundary>
          <Probe onReport={val => { outsideFlag = val; }} />
          <AdaptiveModal theme={theme} title="详情设置" open onOpenChange={vi.fn()} testID="my-adaptive-modal">
            <Probe onReport={val => { insideFlag = val; }} />
          </AdaptiveModal>
        </NativeOverlayBoundary>,
      ));
    });

    expect(outsideFlag).toBe(false);
    expect(insideFlag).toBe(true);
    const dialog = r.root.find(node => is(node, "View") && node.props.testID === "my-adaptive-modal");
    expect(dialog.props.role).toBe("dialog");
    expect(r.root.findAll(node => is(node, "SafeAreaView")).length).toBeGreaterThanOrEqual(1);
    const scrollView = dialog.find(node => is(node, "ScrollView"));
    expect(scrollView.props.style).toMatchObject({ flexGrow: 0, flexShrink: 1, minHeight: 0 });
    expect(KEY_SCOPE_PRIORITY.SUB_MODAL).toBe(35);
    expect(KEY_SCOPE_PRIORITY.MODAL).toBeLessThan(KEY_SCOPE_PRIORITY.SUB_MODAL);
    expect(KEY_SCOPE_PRIORITY.SUB_MODAL).toBeLessThan(KEY_SCOPE_PRIORITY.PRESENT);
  });

  it("renders a Close button in LazyDesignCanvasBody during loading and error states when onClose is provided", async () => {
    const onCloseLoading = vi.fn();
    const neverResolvingRpc = vi.fn(() => new Promise(() => undefined)) as unknown as CallRpc;
    const designEntry = {
      key: "note-loading",
      slug: "home",
      title: "首页",
      commit: "abc",
      createdAt: now,
      archived: false,
      artboards: [],
      artboardRefs: [],
      live: true,
      agentId: null,
      workspaceId: "wks_1",
    };

    // 1. Loading state shows top Close IconButton calling onClose
    let loadingR!: ReactTestRenderer;
    await act(async () => {
      loadingR = track(create(
        <DesignCanvasView
          theme={theme}
          entry={designEntry}
          compact
          rpc={neverResolvingRpc}
          onClose={onCloseLoading}
        />,
      ));
    });
    const loadingCloseBtn = loadingR.root.find(
      node => is(node, "Pressable") && node.props.accessibilityLabel === "关闭",
    );
    await act(async () => { loadingCloseBtn.props.onPress(); });
    expect(onCloseLoading).toHaveBeenCalledTimes(1);

    // 2. Error state keeps Close button + Retry button
    disposeDesignCanvasViewSlots();
    const onCloseError = vi.fn();
    const failingRpc = vi.fn(async () => { throw new Error("network down"); }) as unknown as CallRpc;
    let errorR!: ReactTestRenderer;
    await act(async () => {
      errorR = track(create(
        <DesignCanvasView
          theme={theme}
          entry={designEntry}
          compact
          rpc={failingRpc}
          onClose={onCloseError}
        />,
      ));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(textContent(errorR.root)).toContain("network down");
    const errorCloseBtn = errorR.root.find(
      node => is(node, "Pressable") && node.props.accessibilityLabel === "关闭",
    );
    const retryBtn = errorR.root.find(
      node => is(node, "Pressable") && node.props.accessibilityLabel === "重试",
    );
    expect(retryBtn).toBeDefined();
    await act(async () => { errorCloseBtn.props.onPress(); });
    expect(onCloseError).toHaveBeenCalledTimes(1);
  });

  it("renders dismissible LazyDialogLoadingFallback & lazySurfaces error Close button, and notifies NoteFiles onPreviewOpenChange", async () => {
    const onClose = vi.fn();
    const onOpenChange = vi.fn();

    // Closed LazyDialogLoadingFallback renders null
    let closedR!: ReactTestRenderer;
    await act(async () => {
      closedR = track(create(
        <LazyDialogLoadingFallback theme={theme} label="项目" open={false} onOpenChange={onOpenChange} />,
      ));
    });
    expect(closedR.toJSON()).toBeNull();

    // Open LazyDialogLoadingFallback shows SafeAreaView + Close button
    let openR!: ReactTestRenderer;
    await act(async () => {
      openR = track(create(
        <LazyDialogLoadingFallback theme={theme} label="项目" open onOpenChange={onOpenChange} />,
      ));
    });
    expect(openR.root.findAll(node => is(node, "SafeAreaView")).length).toBeGreaterThanOrEqual(1);
    const fallbackClose = openR.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "关闭");
    await act(async () => { fallbackClose.props.onPress(); });
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // lazySurfaces error view shows Retry + Close inside SafeAreaView
    const failingClient = {
      rpc: async () => { throw new Error("chunk 500"); },
    } as never;
    const factory = lazySurfaces(failingClient, {
      rpc: { name: "test.chunk" } as never,
      manifest: { name: "dialogs", hash: "h1", api: 1, parts: 1 } as never,
      label: "弹窗",
    });
    const BrokenDialog = factory("Dialog");
    let errR!: ReactTestRenderer;
    await act(async () => {
      errR = track(create(<BrokenDialog theme={theme} onClose={onClose} />));
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(errR.root.findAll(node => is(node, "SafeAreaView")).length).toBeGreaterThanOrEqual(1);
    const errClose = errR.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "关闭");
    await act(async () => { errClose.props.onPress(); });
    expect(onClose).toHaveBeenCalledTimes(1);

    // NoteFiles invokes onPreviewOpenChange(true) on open and false on close / unmount
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onPreviewOpenChange = vi.fn();
    const mockRpc: CallRpc = (async () => ({
      kind: "text",
      name: "spec.md",
      path: "/tmp/spec.md",
      size: 4,
      mime: "text/markdown",
      text: "ok",
      truncated: false,
    })) as CallRpc;
    let nfR!: ReactTestRenderer;
    await act(async () => {
      nfR = track(create(
        <QueryClientProvider client={client}>
          <NativeOverlayBoundary>
            <NoteFiles
              theme={theme}
              body="[spec.md](/tmp/spec.md)"
              hostId="h1"
              rpc={mockRpc}
              onPreviewOpenChange={onPreviewOpenChange}
            />
          </NativeOverlayBoundary>
        </QueryClientProvider>,
      ));
    });
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(false);
    const openRow = nfR.root.find(node => is(node, "Pressable") && node.props.accessibilityLabel === "预览 spec.md");
    await act(async () => { openRow.props.onPress(); });
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(true);
    await act(async () => { nfR.unmount(); });
    mounted.pop();
    expect(onPreviewOpenChange).toHaveBeenLastCalledWith(false);
  });
});
