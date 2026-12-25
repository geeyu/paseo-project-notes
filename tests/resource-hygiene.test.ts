import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { act, createElement } from "react";
import { create } from "react-test-renderer";
import { RUNTIME_SOURCE } from "../client/canvas/generated/runtime-source";
import { PREVIEW_SOURCE } from "../client/canvas/generated/preview-source";
import { clearCachedChunkTexts, fetchChunkText } from "../client/chunk-runtime";
import { followFullText } from "../client/full-translations";
import { followText, translator, type TextSource } from "../shared/i18n";
import { createClientChunkRpc } from "../shared/client-chunk";
import { createAgentWatcher } from "../server/agent-wake";
import { closeAllWatchers, watchVersions } from "../server/canvas/watcher";
import { compressToWebp } from "../server/canvas/compress";
import { clearProviderCatalogs, loadLaunchOptions, type LaunchService } from "../server/launch";
import {
  createReportHubServer,
  ensureHubServer,
  resolveHubNodeRuntime,
  writeReportServerState,
} from "../server/report-server";
import type { DesignView } from "../shared/canvas/rpc";

vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
  Platform: { OS: "web" },
  StyleSheet: { hairlineWidth: 1 },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", ScrollView: "ScrollView" }));

const { DesktopPresent } = await import("../client/canvas/desktop-present");

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeAllWatchers();
  clearProviderCatalogs();
  clearCachedChunkTexts();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("P0/P1 memory, FD, cache, watcher and process hygiene", () => {
  it("P0-2: generated iframe runtimes contain zero unconditional setInterval polling", () => {
    expect(RUNTIME_SOURCE).not.toContain("setInterval");
    expect(PREVIEW_SOURCE).not.toContain("setInterval");
  });

  it("P0-2: DesktopPresent windows iframes to ±2 slides via IntersectionObserver and removes backdropFilter", async () => {
    const observed = new Map<HTMLElement, number>();
    let ioCallback: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | null = null;
    const prevDoc = (globalThis as Record<string, unknown>).document;
    const prevWin = (globalThis as Record<string, unknown>).window;
    const prevIO = (globalThis as Record<string, unknown>).IntersectionObserver;
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as Record<string, unknown>).document = {};
    (globalThis as Record<string, unknown>).window = {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout,
      clearTimeout,
    };
    (globalThis as Record<string, unknown>).IntersectionObserver = class FakeIntersectionObserver {
      constructor(cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
        ioCallback = cb;
      }
      observe(target: HTMLElement) {
        observed.set(target, Number(target.dataset?.presentIndex ?? 0));
      }
      disconnect() {
        observed.clear();
      }
    };

    try {
      const artboards = Array.from({ length: 8 }, (_, i) => ({
        id: `board-${i}`,
        title: `画板 ${i + 1}`,
        file: `board-${i}.html`,
        width: 1280,
        html: `<main>Slide ${i}</main>`,
        image: null,
        error: null,
        version: `v${i}`,
        source: `s${i}`,
      }));
      const view: DesignView = {
        slug: "deck",
        directory: "/tmp/deck",
        version: "v1",
        error: null,
        commentsError: null,
        tweakValues: {},
        manifest: { version: 1, title: "多画板演示", kind: "prototype", artboards },
        stages: [],
        workflow: { version: 1, state: "drafting", activeBaseline: null, workingVersion: "v1.0", pendingChanges: [], baselines: [], decisions: [], updatedAt: "2026-12-23T00:00:00.000Z" },
        reports: [],
        artboards,
        comments: [],
        devAgents: [],
        revisions: [],
      };
      const theme = {
        colors: Object.fromEntries(
          ["surface0", "surface1", "surface2", "border", "foreground", "foregroundMuted", "accent", "accentForeground", "statusSuccess", "statusWarning", "statusDanger"]
            .map(key => [key, "#111111"]),
        ),
      } as never;

      const nodesByIndex = new Map<number, { dataset: { presentIndex: string }; getBoundingClientRect: () => { width: number; top: number } }>();
      const renderer = await act(async () =>
        create(
          createElement(DesktopPresent, {
            theme,
            view,
            t: (key: string) => key,
            openByArtboard: new Map(),
            focusArtboardId: null,
            focusSeq: 0,
            onAnnotateArtboard: () => undefined,
          }),
          {
            createNodeMock: (el) => {
              const props = el.props as Record<string, unknown> | undefined;
              const idx = props?.["data-present-index"];
              if (typeof idx === "string") {
                const mock = { dataset: { presentIndex: idx }, getBoundingClientRect: () => ({ width: 1200, top: 0 }) };
                nodesByIndex.set(Number(idx), mock);
                return mock;
              }
              return { getBoundingClientRect: () => ({ width: 1200, top: 0 }), addEventListener: () => undefined, removeEventListener: () => undefined };
            },
          },
        ),
      );

      // Initially anchored at slide 0 -> only slides 0, 1, 2 mount iframes; slides 3..7 are equal-height placeholders.
      expect(renderer.root.findAll(n => n.type === "iframe")).toHaveLength(3);
      expect(renderer.root.findAll(n => Boolean(n.props?.["data-present-placeholder"]))).toHaveLength(5);
      // No card header uses expensive backdropFilter blur.
      const serialized = JSON.stringify(renderer.toJSON());
      expect(serialized).not.toContain("backdropFilter");

      // Scroll slide 5 into viewport via IntersectionObserver -> slides 3, 4, 5, 6, 7 mount (5 iframes); slides 0, 1, 2 unload to placeholders.
      expect(ioCallback).not.toBeNull();
      await act(async () => {
        ioCallback!([{ target: nodesByIndex.get(5) as unknown as Element, isIntersecting: true }]);
      });
      const mountedTitles = renderer.root.findAll(n => n.type === "iframe").map(n => n.props.title);
      expect(mountedTitles).toEqual(["画板 4", "画板 5", "画板 6", "画板 7", "画板 8"]);
      expect(renderer.root.findAll(n => Boolean(n.props?.["data-present-placeholder"]))).toHaveLength(3);

      await act(async () => renderer.unmount());
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWin;
      if (prevIO === undefined) delete (globalThis as Record<string, unknown>).IntersectionObserver;
      else (globalThis as Record<string, unknown>).IntersectionObserver = prevIO;
    }
  });

  it("P0-3: chunk text cache keeps only the latest hash per chunk name and evicts old hashes", async () => {
    const rpc = createClientChunkRpc("test.chunk.evict", ["demo"]);
    const callRpc = vi.fn(async (_rpc: unknown, input: { name: string; hash: string; part: number }) => ({
      name: input.name,
      hash: input.hash,
      api: 1,
      part: input.part,
      parts: 1,
      code: `// code for ${input.hash}`,
    }));

    const store = (globalThis as unknown as Record<string, Map<string, unknown> | undefined>).__paseoClientChunkTextsV1!;
    clearCachedChunkTexts();
    await fetchChunkText(callRpc as never, rpc, { name: "demo", hash: "hash-v1", api: 1, bytes: 20 }, () => new Error("mismatch"));
    expect(store.size).toBe(1);
    await fetchChunkText(callRpc as never, rpc, { name: "demo", hash: "hash-v2", api: 1, bytes: 20 }, () => new Error("mismatch"));
    // Old hash evicted immediately; cache size stays strictly 1 for chunk "demo".
    expect(store.size).toBe(1);
    expect(callRpc).toHaveBeenCalledTimes(2);
    // Re-fetching hash-v2 hits cache without RPC.
    await fetchChunkText(callRpc as never, rpc, { name: "demo", hash: "hash-v2", api: 1, bytes: 20 }, () => new Error("mismatch"));
    expect(callRpc).toHaveBeenCalledTimes(2);

    clearCachedChunkTexts();
    expect(store.size).toBe(0);
  });

  it("P0-3: followText and followFullText replace prior subscriptions instead of stacking across reloads", () => {
    const listeners = new Set<() => void>();
    const source: TextSource = {
      ready: () => Promise.resolve(),
      translator,
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    const stopA1 = followText(source);
    const stopA2 = followText(source);
    const stopA3 = followText(source);
    expect(listeners.size).toBe(1);
    stopA1();
    expect(listeners.size).toBe(1);
    stopA2();
    expect(listeners.size).toBe(1);
    stopA3();
    expect(listeners.size).toBe(0);

    const stopB1 = followFullText(undefined, source);
    const stopB2 = followFullText(undefined, source);
    expect(listeners.size).toBe(1);
    stopB1();
    expect(listeners.size).toBe(1);
    stopB2();
    expect(listeners.size).toBe(0);
  });

  it("P0-4: resolveHubNodeRuntime prefers system node and injects ELECTRON_RUN_AS_NODE=1 on execPath fallback", async () => {
    const binDir = await makeTemp("pn-node-bin-");
    const fakeNode = path.join(binDir, process.platform === "win32" ? "node.exe" : "node");
    await writeFile(fakeNode, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(fakeNode, 0o755);

    const resolved = await resolveHubNodeRuntime({ PATH: binDir }, "/Applications/Paseo.app/Contents/MacOS/Paseo", []);
    expect(resolved.command).toBe(fakeNode);
    expect(resolved.env.ELECTRON_RUN_AS_NODE).toBeUndefined();

    const fallback = await resolveHubNodeRuntime({ PATH: "" }, "/Applications/Paseo.app/Contents/MacOS/Paseo", []);
    expect(fallback.command).toBe("/Applications/Paseo.app/Contents/MacOS/Paseo");
    expect(fallback.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("P0-4: ensureHubServer coalesces concurrent calls via singleflight and file lock", async () => {
    const root = await makeTemp("pn-hub-sf-");
    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    await writeReportServerState(root, { pid: process.pid, host: "127.0.0.1", port: hub.port, startedAt: new Date().toISOString() });
    try {
      const results = await Promise.all([
        ensureHubServer({ root, host: "127.0.0.1", port: hub.port }),
        ensureHubServer({ root, host: "127.0.0.1", port: hub.port }),
        ensureHubServer({ root, host: "127.0.0.1", port: hub.port }),
      ]);
      for (const result of results) {
        expect(result).toMatchObject({ host: "127.0.0.1", port: hub.port, reused: true });
      }
    } finally {
      await hub.close();
    }
  });

  it("P1: watcher ignores baselines/revisions/.trash and closeAllWatchers cleans up active watchers", async () => {
    const dir = await makeTemp("pn-watch-ignore-");
    await mkdir(path.join(dir, "baselines", "v1.0"), { recursive: true });
    await mkdir(path.join(dir, "revisions", "r-1"), { recursive: true });
    await mkdir(path.join(dir, ".trash", "old"), { recursive: true });
    const liveFile = path.join(dir, "index.html");
    await writeFile(liveFile, "v1", "utf8");

    const versions: string[] = [];
    const version = async () => readFile(liveFile, "utf8");
    watchVersions({ dirs: [dir], version }, { onVersion: v => versions.push(v), onError: () => {} });
    await vi.waitFor(() => expect(versions).toEqual(["v1"]), { timeout: 2000 });

    // Writing inside ignored directories must not crash or leak.
    await writeFile(path.join(dir, "baselines", "v1.0", "index.html"), "snap", "utf8");
    await writeFile(path.join(dir, "revisions", "r-1", "index.html"), "rev", "utf8");
    await writeFile(path.join(dir, ".trash", "old", "index.html"), "trash", "utf8");

    // closeAllWatchers stops every watcher even without individual release callbacks.
    await closeAllWatchers();
    await writeFile(liveFile, "v2", "utf8");
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(versions).toEqual(["v1"]);
  });

  it("P1: createAgentWatcher subscribes at most once across per-RPC paseo wrappers and unsubscribes on stop", async () => {
    const unsub = vi.fn();
    const subscribe = vi.fn((_fn: (update: unknown) => void) => unsub);
    const reclaimQueued = vi.fn(async () => undefined);
    const watcher = createAgentWatcher({ reclaimQueued } as unknown as LaunchService);

    for (let i = 0; i < 10; i += 1) {
      // Simulate fresh wrapper objects created per RPC call.
      watcher.watchAgents({ agents: { subscribe: (fn: (update: unknown) => void) => subscribe(fn) }, rpcId: i });
    }
    expect(subscribe).toHaveBeenCalledTimes(1);

    // Events dispatch using the latest wrapped paseo handle.
    const handler = subscribe.mock.calls[0]![0];
    handler({ kind: "upsert", agent: { id: "ag-1", status: "idle", archivedAt: null } });
    expect(reclaimQueued).toHaveBeenCalledWith(expect.objectContaining({ rpcId: 9 }));

    watcher.stop();
    expect(unsub).toHaveBeenCalledTimes(1);
  });

  it("P1: clearProviderCatalogs unsubscribes paseo.providers.subscribe", async () => {
    const unsub = vi.fn();
    const fakePaseo = {
      config: { get: async () => ({ config: { daemon: { agentProfiles: [] } } }) },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "claude", status: "ready", models: [{ id: "default", label: "Default", isDefault: true }] }] }),
        waitForReady: async () => ({ entries: [] }),
        subscribe: vi.fn(() => unsub),
      },
    };
    await loadLaunchOptions(fakePaseo as never, "prj-1", async () => [
      { projectId: "prj-1", projectDisplayName: "App", projectRootPath: tmpdir(), projectKind: "git" },
    ]);
    expect(fakePaseo.providers.subscribe).toHaveBeenCalledTimes(1);
    clearProviderCatalogs();
    expect(unsub).toHaveBeenCalledTimes(1);
  });

  it("P1: compressToWebp configures sharp.cache(false) and sharp.concurrency(1)", async () => {
    const dir = await makeTemp("pn-sharp-cfg-");
    const sharpMod = (await import("sharp")).default;
    const src = path.join(dir, "in.png");
    const out = path.join(dir, "out.webp");
    await sharpMod({ create: { width: 240, height: 180, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } } })
      .png()
      .toFile(src);

    const result = await compressToWebp(src, out);
    expect(result.width).toBe(240);
    const cacheInfo = sharpMod.cache() as unknown as { memory?: { max: number }; files?: { max: number }; items?: { max: number } };
    expect(cacheInfo.memory?.max ?? 0).toBe(0);
    expect(cacheInfo.files?.max ?? 0).toBe(0);
    expect(cacheInfo.items?.max ?? 0).toBe(0);
    expect(sharpMod.concurrency()).toBe(1);
  });
});
