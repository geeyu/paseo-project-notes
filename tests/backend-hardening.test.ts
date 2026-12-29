import { afterEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  captureRevisionSnapshot,
  copyDesignTree,
  listRevisionSnapshots,
  restoreDesignSnapshot,
  snapshotDesign,
} from "../server/design-library";
import { TaxonomyStore, applyTaxonomyOperation } from "../server/taxonomy";
import { AgentLockPool } from "../server/deferred-lock";
import { DeferredLedger } from "../server/deferred-ledger";
import { acquireFileLock } from "../server/file-lock";
import { LaunchService } from "../server/launch";
import { LaunchStore } from "../server/launch-store";
import { LinkStore } from "../server/links";
import { unarchiveAgent } from "../server/daemon-rpc";
import { countActiveTasksForSpace } from "../server/lifecycle";
import { SpacesService } from "../server/spaces";
import { SpaceStore } from "../server/space-store";
import { AutoOrganizer, type OrganizeScope } from "../server/auto-organize";
import { BoardStore, pluginDataRoot } from "../server/store";
import { externalLockFile, withPathLock } from "../server/path-lock";
import { saveMediaFromPath } from "../server/media";
import { closeUnifiedDb, openUnifiedDb, setMeta, unifiedDbPath } from "../server/unified-db";
import type { BoardItem, BoardSnapshot, NoteFields } from "../shared/board";
import type { AnalyzeResult } from "../shared/analyze";
import type { SpaceEntry } from "../shared/spaces";
import type { LaunchInput } from "../shared/launch";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

const dirs: string[] = [];
const stores: BoardStore[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function minimalPng(width = 8, height = 8): Buffer {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "ascii");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const s of stores.splice(0)) s.close();
  closeUnifiedDb();
  while (dirs.length) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("1. design-library: copyDesignTree includeDotfiles and restoreDesignSnapshot", () => {
  it("skips dotfiles by default, preserves .revision.json when includeDotfiles is true, and always skips .git/.DS_Store/symlinks", async () => {
    const root = await makeTemp("pn-harden-copy-");
    const src = path.join(root, "src");
    const outDefault = path.join(root, "out-default");
    const outDot = path.join(root, "out-dot");
    const external = path.join(root, "outside.txt");
    await mkdir(path.join(src, ".git"), { recursive: true });
    await mkdir(path.join(src, "r-20261219-000000-abcd"), { recursive: true });
    await writeFile(external, "secret");
    await writeFile(path.join(src, "design.json"), '{"version":1}');
    await writeFile(path.join(src, ".DS_Store"), "junk");
    await writeFile(path.join(src, ".git", "HEAD"), "ref: refs/heads/main");
    await writeFile(path.join(src, "r-20261219-000000-abcd", ".revision.json"), '{"id":"r-20261219-000000-abcd"}');
    await writeFile(path.join(src, "r-20261219-000000-abcd", "home.html"), "<h1>ok</h1>");
    await symlink(external, path.join(src, ".dotlink"));
    await symlink(external, path.join(src, "plainlink.html"));

    const def = await copyDesignTree(src, outDefault);
    expect(def.files).toEqual(["design.json", "r-20261219-000000-abcd/home.html"]);
    await expect(stat(path.join(outDefault, "r-20261219-000000-abcd", ".revision.json"))).rejects.toThrow();

    const withDots = await copyDesignTree(src, outDot, { includeDotfiles: true });
    expect(withDots.files).toContain("r-20261219-000000-abcd/.revision.json");
    expect(withDots.files).not.toContain(".DS_Store");
    expect(withDots.files).not.toContain(".git/HEAD");
    expect(withDots.skipped).toEqual(expect.arrayContaining([".dotlink", "plainlink.html"]));
    await expect(stat(path.join(outDot, ".git"))).rejects.toThrow();
    await expect(stat(path.join(outDot, ".DS_Store"))).rejects.toThrow();
    await expect(lstat(path.join(outDot, ".dotlink"))).rejects.toThrow();
    await expect(lstat(path.join(outDot, "plainlink.html"))).rejects.toThrow();
  });

  it("preserves revisions/*/.revision.json when restoring a baseline snapshot", async () => {
    const home = await makeTemp("pn-harden-restore-");
    const env = { PASEO_HOME: home };
    const designsRoot = path.join(home, "plugin-data", "paseo-project-notes", "designs");
    const source = path.join(home, "source");
    await mkdir(source, { recursive: true });
    await writeFile(
      path.join(source, "design.json"),
      JSON.stringify({ version: 1, title: "结算页", kind: "prototype", artboards: [{ id: "home", title: "首页", file: "home.html", width: 1440 }] }),
    );
    await writeFile(path.join(source, "home.html"), "<!doctype html><h1>基线 v1.0</h1>");

    await snapshotDesign({ key: "note-restore", slug: "checkout", sourceDir: source }, { env });
    const targetDir = path.join(designsRoot, "note-restore", "checkout");
    await snapshotDesign({ key: "note-restore", slug: "checkout", sourceDir: targetDir, version: "v1.0" }, { env });

    // Edit live design and capture a revision snapshot containing `.revision.json`.
    await writeFile(path.join(targetDir, "home.html"), "<!doctype html><h1>修订稿 v1.1</h1>");
    const captured = await captureRevisionSnapshot(targetDir, { trigger: "manual", summary: "首轮修改" });
    expect(captured).not.toBeNull();
    expect((await listRevisionSnapshots(targetDir)).map((r) => r.id)).toEqual([captured!.id]);

    // Restore baseline v1.0: working HTML rolls back, while revision metadata survives intact.
    await restoreDesignSnapshot({ key: "note-restore", slug: "checkout", version: "v1.0", targetDir }, { root: designsRoot });
    expect(await readFile(path.join(targetDir, "home.html"), "utf8")).toContain("基线 v1.0");
    const afterRestore = await listRevisionSnapshots(targetDir);
    expect(afterRestore).toHaveLength(1);
    expect(afterRestore[0]).toMatchObject({ id: captured!.id, summary: "首轮修改" });
  });
});

describe("2. taxonomy: filter.delete bounds check and lock-free read safety", () => {
  it("throws tree.filterMissing on filter.delete with unknown ID instead of deleting the last filter", () => {
    const base = {
      revision: 1,
      pools: [],
      filters: [
        { id: "filter:1", name: "缺陷", poolId: null, workType: "bug" as const, status: null },
        { id: "filter:2", name: "待办", poolId: null, workType: null, status: "todo" as const },
      ],
    };
    expect(() => applyTaxonomyOperation(base, { type: "filter.delete", id: "filter:missing" })).toThrow(/筛选已不存在/);
    expect(base.filters).toHaveLength(2);
  });

  it("does not perform an unlocked rename on a corrupt taxonomy.json while another writer holds the lock", async () => {
    const dir = await makeTemp("pn-harden-tax-");
    const file = path.join(dir, "taxonomy.json");
    await writeFile(file, "{ broken");
    const held = await acquireFileLock(`${file}.lock`, { waitMs: 500, staleMs: 60_000 });
    try {
      const store = new TaxonomyStore(dir, { waitMs: 80, staleMs: 60_000 });
      const result = await store.read();
      expect(result.pools).toEqual([]);
      // Must NOT have destructively renamed taxonomy.json without owning the lock.
      expect(await readFile(file, "utf8")).toBe("{ broken");
      const entries = await readdir(dir);
      expect(entries.some((name) => name.includes(".broken-"))).toBe(false);
    } finally {
      await held.release();
    }
  });
});

describe("3. deferred-lock: AgentLockPool re-entrancy and hash suffix isolation", () => {
  it("returns busy on same-process re-entry without rolling back or closing the held lock", async () => {
    const dir = await makeTemp("pn-harden-agent-lock-");
    const pool = new AgentLockPool(dir, 60_000, () => Date.now(), () => undefined, () => "unusable");
    try {
      const first = await pool.lockAgent("agent-1");
      expect(first.kind).toBe("held");
      if (first.kind !== "held") return;
      first.record("msg-1");

      // Re-entering in the same process must immediately return busy and leave `first` healthy.
      const reentrant = await pool.lockAgent("agent-1");
      expect(reentrant).toEqual({ kind: "busy" });

      first.record("msg-2");
      expect(first.sent().sort()).toEqual(["msg-1", "msg-2"]);
      first.release();

      // Releasing twice is a safe no-op; re-acquiring succeeds and sees committed records.
      first.release();
      const second = await pool.lockAgent("agent-1");
      expect(second.kind).toBe("held");
      if (second.kind === "held") {
        expect(second.sent().sort()).toEqual(["msg-1", "msg-2"]);
        second.release();
      }
    } finally {
      pool.stop();
    }
  });

  it("isolates distinct agentIds that sanitize to the same prefix via sha256 suffix", async () => {
    const dir = await makeTemp("pn-harden-agent-hash-");
    const pool = new AgentLockPool(dir, 60_000, () => Date.now(), () => undefined, () => "unusable");
    try {
      const a = await pool.lockAgent("agent/a");
      const b = await pool.lockAgent("agent:a");
      expect(a.kind).toBe("held");
      expect(b.kind).toBe("held");
      if (a.kind === "held") a.release();
      if (b.kind === "held") b.release();
      const files = (await readdir(dir)).filter((name) => name.endsWith(".lock.db"));
      expect(files).toHaveLength(2);
    } finally {
      pool.stop();
    }
  });
});

describe("4. deferred-ledger: SQLite WAL v2 serialization & durability in DeferredLedger.change", () => {
  it("creates missing parent directory, serializes concurrent changes atomically in SQLite without JSON/lock sidecars, and persists across reloads", async () => {
    const root = await makeTemp("pn-harden-ledger-");
    const nestedDir = path.join(root, "nested");
    const file = path.join(nestedDir, "deferred-send.json");
    const ledger = new DeferredLedger(file, () => 1_700_000_000_000, () => undefined, () => "too many");

    // Concurrent changes serialize cleanly through enqueueUnifiedDbWrite + withUnifiedTx without lost updates.
    const [r1, r2] = await Promise.all([
      ledger.change((store) => {
        store.sends.push({ agentId: "ag-1", messageId: "m-1", recordedAt: 1_700_000_000_000 });
        return "ok-1";
      }),
      ledger.change((store) => {
        store.sends.push({ agentId: "ag-1", messageId: "m-2", recordedAt: 1_700_000_000_001 });
        return "ok-2";
      }),
    ]);
    expect([r1, r2]).toEqual(["ok-1", "ok-2"]);

    // Fresh instance reads persisted rows from SQLite `deferred_own_sends`; zero JSON or `.lock` sidecars created.
    const fresh = new DeferredLedger(file, () => 1_700_000_000_000, () => undefined, () => "too many");
    const loaded = await fresh.read();
    expect(loaded.sends.map((s) => s.messageId)).toEqual(["m-1", "m-2"]);
    const entries = await readdir(nestedDir);
    expect(entries.some((name) => name.endsWith(".json") || name.endsWith(".lock"))).toBe(false);
    expect(entries).toContain("boards.sqlite");
  });
});

describe("5. launch: doReclaim rejection handling, createPage onEvent serialization, and unbind guards", () => {
  it("swallows op rejection in doReclaim without unhandledRejection", async () => {
    const root = await makeTemp("pn-harden-reclaim-");
    const store = new BoardStore(path.join(root, "boards"));
    stores.push(store);
    const launchRoot = path.join(root, "launches");
    const spaceStore = new SpaceStore(root);
    await spaceStore.update((file) => {
      file.entries["pool:prj"] = {
        key: "pool:prj",
        workspaceId: "ws-1",
        title: "Space",
        projectId: "prj",
        poolId: "prj",
        isolation: "local",
        state: "active",
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      };
    });
    const launches = new LaunchService(store, undefined, launchRoot, {
      config: {
        version: 1,
        defaultWorkflow: "direct",
        roles: {},
        workflows: { direct: { name: "Direct", stages: [{ id: "impl", name: "Impl" }] } },
        space: { mode: "per-pool", isolation: "local", concurrent: 1, title: "{pool.name}" },
        skills: { mode: "off", roots: [], byStage: {} },
      } as never,
      spaces: new SpacesService(spaceStore),
    });

    const launchId = "launch-reclaim-err1";
    const launchStore = new LaunchStore(launchRoot);
    await launchStore.save({
      launchId,
      inputHash: "h",
      stage: "queued",
      workspaceId: "ws-1",
      agentId: null,
      error: null,
      createdAt: "2026-12-20T00:00:00.000Z",
    });
    await launchStore.saveQueuedInput({
      launchId,
      sourceProjectId: "prj",
      itemId: "00000000-0000-4000-8000-000000000001",
      projectId: "prj",
      title: "t",
      prompt: "p",
      isolation: "local",
      provider: "example",
      model: "default",
    });
    // Block `read()` inside the resumed op so `op` rejects deterministically.
    const origRead = (launches as unknown as { read: (id: string) => Promise<unknown> }).read.bind(launches);
    let readCount = 0;
    vi.spyOn(launches as unknown as { read: (id: string) => Promise<unknown> }, "read").mockImplementation(async (id: string) => {
      readCount += 1;
      if (readCount >= 2) throw new Error("simulated journal read crash");
      return origRead(id);
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const fakePaseo = {
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) },
      } as unknown as PluginHandlerContext["paseo"];
      await launches.reclaimQueued(fakePaseo);
      await launches.stop();
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("serializes createPage onEvent saves so an intermediate save never overwrites started or triggers unhandledRejection", async () => {
    const root = await makeTemp("pn-harden-onevent-");
    const store = new BoardStore(path.join(root, "boards"));
    stores.push(store);
    const created = await store.write({
      projectId: "prj",
      requestId: "onevent-create-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "测试", body: "内容", status: "todo", priority: "normal", pinned: false },
      },
    });
    const launches = new LaunchService(store, undefined, path.join(root, "launches"));
    const saveStarted = deferred<void>();
    const releaseEventSave = deferred<void>();

    const origSave = (launches as unknown as { save: (r: Record<string, unknown>) => Promise<void> }).save.bind(launches);
    vi.spyOn(launches as unknown as { save: (r: Record<string, unknown>) => Promise<void> }, "save").mockImplementation(
      async (record: Record<string, unknown>) => {
        if (record.stage === "agent_ready") {
          saveStarted.resolve();
          await releaseEventSave.promise;
          throw new Error("transient intermediate save failure");
        }
        return origSave(record);
      },
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let emitEvent!: (snapshot: { agentId?: string }) => void;
      const createAgentGate = deferred<{ id: string }>();
      const fakePaseo = {
        projects: {
          list: async () => ({ projects: [{ projectId: "prj", projectDisplayName: "P", projectRootPath: root, projectKind: "non_git" }] }),
          subscribe: () => () => undefined,
        },
        providers: {
          snapshot: async () => ({ entries: [{ provider: "example", status: "ready", models: [{ id: "default", label: "默认" }] }] }),
          waitForReady: async () => ({ entries: [] }),
          subscribe: () => () => undefined,
        },
        config: { get: async () => ({ config: { agentProfiles: [] } }) },
        workspaces: {
          create: async () => ({
            id: "ws-ev",
            agents: {
              create: async (opts: { onEvent?: (s: { agentId?: string }) => void }) => {
                emitEvent = opts.onEvent!;
                emitEvent({ agentId: "ag-early" });
                return createAgentGate.promise;
              },
            },
          }),
          ref: () => ({ setMetadata: async () => undefined }),
        },
      } as unknown as PluginHandlerContext["paseo"];

      const input: LaunchInput = {
        launchId: "launch-onevent-01",
        sourceProjectId: "prj",
        itemId: created.itemId,
        projectId: "prj",
        title: "任务",
        prompt: "提示",
        isolation: "local",
        provider: "example",
        model: "default",
      };
      await launches.start(input, fakePaseo);
      await saveStarted.promise;
      // Resolve agent creation BEFORE intermediate onEvent save finishes; final save must wait for it and land as started.
      createAgentGate.resolve({ id: "ag-final" });
      releaseEventSave.resolve();
      await launches.stop();

      const launchStore = new LaunchStore(path.join(root, "launches"));
      const persisted = await launchStore.read("launch-onevent-01");
      expect(persisted?.stage).toBe("started");
      expect(persisted?.agentId).toBe("ag-final");
      // Late onEvent after settlement is a complete no-op.
      emitEvent({ agentId: "ag-late" });
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("refuses to unbind non-bound launch records and cleans up space_task edge when unbinding a bound record", async () => {
    const root = await makeTemp("pn-harden-unbind-");
    const store = new BoardStore(path.join(root, "boards"));
    stores.push(store);
    const links = new LinkStore({ file: path.join(root, "links.json") });
    const launches = new LaunchService(store, undefined, path.join(root, "launches"), { links });
    const created = await store.write({
      projectId: "__inbox__",
      requestId: "unbind-create-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "绑定任务", body: "", status: "todo", priority: "normal", pinned: false },
      },
    });

    // 1. Plugin-launched record (`bound` absent/false) must be refused by `unbind`.
    const launchStore = new LaunchStore(path.join(root, "launches"));
    const ownedLaunchId = "launch-owned-001";
    await launchStore.save({
      launchId: ownedLaunchId,
      inputHash: "h1",
      stage: "started",
      workspaceId: "ws-owned",
      agentId: "ag-owned",
      error: null,
      itemId: created.itemId,
      sourceProjectId: "__inbox__",
    });
    await expect(launches.unbind(ownedLaunchId)).rejects.toThrow();
    expect(await launchStore.read(ownedLaunchId)).not.toBeNull();

    // 2. Bound workspace record (`bound === true`) is removed and its `space_task` link edge is cleaned up.
    const workspace = {
      id: "wks_ext_1",
      name: "外部",
      title: "外部",
      projectId: "prj_1",
      projectDisplayName: "P1",
      workspaceDirectory: path.join(root, "ext"),
      status: "running",
      activityAt: "2026-12-20T00:00:00.000Z",
      statusEnteredAt: "2026-12-20T00:00:00.000Z",
      internal: false,
    };
    const fakePaseo = {
      workspaces: { list: async () => ({ entries: [workspace] }) },
      agents: { list: async () => ({ entries: [] }) },
    } as unknown as PluginHandlerContext["paseo"];

    const bound = await launches.bind({ itemId: created.itemId, sourceProjectId: "__inbox__", workspaceId: workspace.id }, fakePaseo);
    expect(await links.list({ relation: "space_task", fromId: workspace.id, toId: created.itemId })).toHaveLength(1);

    await launches.unbind(bound.launchId);
    expect(await links.list({ relation: "space_task", fromId: workspace.id, toId: created.itemId })).toHaveLength(0);
    expect(await launchStore.read(bound.launchId)).toBeNull();
  });
});

describe("6. daemon-rpc: malformed WebSocket frames do not crash", () => {
  it("ignores non-JSON WebSocket frames and still settles on subsequent valid frames", async () => {
    const home = await makeTemp("pn-harden-rpc-");
    vi.stubEnv("PASEO_HOME", home);

    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      closed = false;
      constructor(_url: string) {
        queueMicrotask(() => {
          this.onopen?.();
          // Emit malformed non-JSON frame first — must be ignored safely.
          this.onmessage?.({ data: "{not valid json!!!" });
          // Then emit valid server_info handshake.
          this.onmessage?.({ data: JSON.stringify({ type: "session", message: { type: "status", payload: { status: "server_info" } } }) });
        });
      }
      send(raw: string) {
        const msg = JSON.parse(raw) as { type: string; message?: { requestId?: string } };
        if (msg.type === "session" && msg.message?.requestId) {
          const requestId = msg.message.requestId;
          queueMicrotask(() => {
            this.onmessage?.({ data: "<<<corrupt>>>" });
            this.onmessage?.({
              data: JSON.stringify({
                type: "session",
                message: { type: "status", payload: { requestId, status: "agent_refreshed" } },
              }),
            });
          });
        }
      }
      close() {
        this.closed = true;
      }
    }

    const prevWs = globalThis.WebSocket;
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
    try {
      await expect(unarchiveAgent("ag-1")).resolves.toBeUndefined();
    } finally {
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = prevWs;
    }
  });
});

describe("7. lifecycle, spaces & space-store: ignore non-task items and keep lock-free read non-destructive", () => {
  const now = "2026-12-20T00:00:00.000Z";
  const spaceEntry: SpaceEntry = {
    key: "pool:prj",
    workspaceId: "ws-1",
    title: "示例",
    projectId: "prj",
    poolId: "prj",
    isolation: "local",
    state: "active",
    createdAt: now,
    updatedAt: now,
  };
  const makeItem = (id: string, kind: BoardItem["kind"], status: BoardItem["status"] = "todo"): BoardItem => ({
    id,
    projectId: "prj",
    poolId: "prj",
    repoId: "prj",
    revision: 1,
    kind,
    title: `${kind}-${id.slice(-2)}`,
    body: "",
    status,
    priority: "normal",
    pinned: false,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    parentId: null,
  });

  it("ignores idea and prompt items in countActiveTasksForSpace and SpacesService.panel", async () => {
    const taskId = "00000000-0000-4000-8000-000000000001";
    const ideaId = "00000000-0000-4000-8000-000000000002";
    const promptId = "00000000-0000-4000-8000-000000000003";
    const boards: BoardSnapshot[] = [
      {
        projectId: "prj",
        revision: 1,
        items: [makeItem(taskId, "task", "done"), makeItem(ideaId, "idea", "todo"), makeItem(promptId, "prompt", "doing")],
      },
    ];

    expect(countActiveTasksForSpace(spaceEntry, boards, "per-pool", new Set([ideaId]))).toBe(0);
    expect(countActiveTasksForSpace(spaceEntry, boards, "per-repo", new Set([promptId]))).toBe(0);

    const dir = await makeTemp("pn-harden-spaces-panel-");
    const spaceStore = new SpaceStore(dir);
    await spaceStore.update((file) => {
      file.entries["pool:prj"] = spaceEntry;
    });
    const spaces = new SpacesService(spaceStore);
    const panel = await spaces.panel(undefined, { key: "pool:prj" }, [], boards, {
      space: { mode: "per-pool", isolation: "local", concurrent: 1, title: "{pool.name}" },
    });
    expect(panel).toHaveLength(1);
    expect(panel[0]!.activeTasks).toBe(0);
    expect(panel[0]!.tasks).toEqual([]);
  });

  it("leaves legacy broken spaces.json untouched on read/update, stores spaces in SQLite v2, and degrades corrupt payload_json safely", async () => {
    const dir = await makeTemp("pn-harden-space-store-");
    const file = path.join(dir, "spaces.json");
    await writeFile(file, "{ corrupted");
    const spaceStore = new SpaceStore(dir);

    expect(await spaceStore.read()).toEqual({ version: 1, entries: {}, log: [] });
    // Legacy spaces.json is untouched and no SQLite file was created by an empty read().
    expect(await readFile(file, "utf8")).toBe("{ corrupted");
    expect((await readdir(dir)).some((name) => name.includes(".broken-") || name === "boards.sqlite")).toBe(false);

    // Persisting in SQLite v2 leaves legacy spaces.json untouched and survives corrupt payload_json rows cleanly.
    await spaceStore.update((current) => {
      current.entries["pool:prj"] = spaceEntry;
    });
    expect(await readFile(file, "utf8")).toBe("{ corrupted");
    expect((await spaceStore.read()).entries["pool:prj"]?.workspaceId).toBe("ws-1");

    const db = openUnifiedDb(dir);
    db.prepare("UPDATE workspaces SET payload_json = ? WHERE workspace_id = ?").run("{ broken json", "ws-1");
    const fresh = new SpaceStore(dir);
    expect((await fresh.read()).entries["pool:prj"]).toMatchObject({
      key: "pool:prj",
      workspaceId: "ws-1",
      state: "active",
    });
  });
});

describe("8. auto-organize: stopped flag and awaited in-flight draining on stop()", () => {
  it("awaits in-flight analyze jobs on stop(), skips post-stop writes, and ignores schedule() after stop()", async () => {
    vi.useFakeTimers();
    const dir = await makeTemp("pn-harden-org-");
    const store = new BoardStore(dir);
    stores.push(store);
    const created = await store.write({
      projectId: "__inbox__",
      requestId: "org-create-1",
      operation: {
        type: "create",
        fields: { kind: "task", title: "原始标题", body: "内容", status: "todo", priority: "normal", pinned: false },
      },
    });
    const organizer = new AutoOrganizer(store);
    const scope: OrganizeScope = { title: true, workType: true, priority: true, pool: true };

    const analyzeStarted = deferred<void>();
    const analyzeGate = deferred<AnalyzeResult>();
    organizer.schedule({
      projectId: "__inbox__",
      itemId: created.itemId,
      scope,
      analyze: async () => {
        analyzeStarted.resolve();
        return analyzeGate.promise;
      },
    });

    await vi.advanceTimersByTimeAsync(1_600);
    await analyzeStarted.promise;

    let stopResolved = false;
    const stopPromise = organizer.stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    analyzeGate.resolve({
      source: "ai",
      suggestion: { title: "不该写入的标题", workType: "bug", priority: "high", tags: [], poolId: null },
    });
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect((await store.read("__inbox__")).items[0]!.title).toBe("原始标题");

    // Scheduling after stop is ignored completely.
    const postStopAnalyze = vi.fn(async (): Promise<AnalyzeResult> => ({ source: "local", suggestion: null }));
    organizer.schedule({ projectId: "__inbox__", itemId: created.itemId, scope, analyze: postStopAnalyze });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(postStopAnalyze).not.toHaveBeenCalled();
  });
});

describe("9. store: BoardStore.getItem, targeted purge/emptyTrash updates, and read SQLITE_BUSY retry", () => {
  const taskFields = (title: string, parentId: string | null = null): NoteFields => ({
    kind: "task",
    title,
    body: "正文",
    status: "todo",
    priority: "normal",
    pinned: false,
    parentId,
  });

  it("looks up single items via tasks(id) primary-key index and returns null when missing", async () => {
    const dir = await makeTemp("pn-harden-getitem-");
    const store = new BoardStore(dir);
    stores.push(store);
    expect(await store.getItem("00000000-0000-4000-8000-000000000099")).toBeNull();

    const a = await store.write({ projectId: "prj-a", requestId: "get-a-0001", operation: { type: "create", fields: taskFields("任务 A") } });
    const b = await store.write({ projectId: "prj-b", requestId: "get-b-0001", operation: { type: "create", fields: taskFields("任务 B") } });

    const hitA = await store.getItem(a.itemId);
    const hitB = await store.getItem(b.itemId);
    expect(hitA).toMatchObject({ projectId: "prj-a", item: { id: a.itemId, title: "任务 A" } });
    expect(hitB).toMatchObject({ projectId: "prj-b", item: { id: b.itemId, title: "任务 B" } });
    expect(await store.getItem("00000000-0000-4000-8000-000000000099")).toBeNull();

    // Verify SQLite query planner uses indexed lookup on `tasks(id)` PRIMARY KEY (never full table scan).
    const db = new DatabaseSync(store.dbPath);
    try {
      const plan = db
        .prepare("EXPLAIN QUERY PLAN SELECT board_id, title FROM tasks WHERE id = ? LIMIT 1")
        .all(a.itemId) as Array<{ detail: string }>;
      const detail = plan.map((p) => p.detail).join(" ");
      expect(detail).toContain("SEARCH tasks USING");
      expect(detail).not.toContain("SCAN tasks");
    } finally {
      db.close();
    }
  });

  it("promotes active children safely on delete/purge/emptyTrash without touching unrelated items", async () => {
    const dir = await makeTemp("pn-harden-purge-");
    const store = new BoardStore(dir);
    stores.push(store);
    const grandparent = await store.write({ projectId: "prj", requestId: "purge-gp-01", operation: { type: "create", fields: taskFields("祖父任务") } });
    const parent = await store.write({ projectId: "prj", requestId: "purge-p-01", operation: { type: "create", fields: taskFields("父任务", grandparent.itemId) } });
    const child = await store.write({ projectId: "prj", requestId: "purge-c-01", operation: { type: "create", fields: taskFields("子任务", parent.itemId) } });
    expect((await store.getItem(child.itemId))?.item.parentId).toBe(parent.itemId);
    const unrelated1 = await store.write({ projectId: "prj", requestId: "purge-u-01", operation: { type: "create", fields: taskFields("无关一") } });
    const unrelated2 = await store.write({ projectId: "prj", requestId: "purge-u-02", operation: { type: "create", fields: taskFields("无关二") } });
    const parent2 = await store.write({ projectId: "prj", requestId: "purge-p-02", operation: { type: "create", fields: taskFields("父任务二") } });

    // Attach a SQLite audit trigger to verify exact `UPDATE` rows touched on `tasks`.
    const audit = new DatabaseSync(store.dbPath);
    audit.exec(`
      CREATE TABLE update_log (item_id TEXT NOT NULL);
      CREATE TRIGGER trg_tasks_upd AFTER UPDATE ON tasks BEGIN
        INSERT INTO update_log(item_id) VALUES (NEW.id);
      END;
    `);
    try {
      // Soft-delete `parent` -> ONLY `parent` and its direct active `child` are updated; `child` promotes to `grandparent`.
      await store.write({ projectId: "prj", requestId: "purge-del-1", operation: { type: "delete", id: parent.itemId, expectedRevision: 1 } });
      const afterDelParent = (audit.prepare("SELECT item_id FROM update_log").all() as Array<{ item_id: string }>).map(r => r.item_id);
      expect(afterDelParent.sort()).toEqual([parent.itemId, child.itemId].sort());
      expect((await store.getItem(child.itemId))?.item.parentId).toBe(grandparent.itemId);

      // Soft-delete `grandparent` -> ONLY `grandparent` and `child` are updated; `child` promotes to root (`null`).
      audit.exec("DELETE FROM update_log");
      await store.write({ projectId: "prj", requestId: "purge-del-gp", operation: { type: "delete", id: grandparent.itemId, expectedRevision: 1 } });
      const afterDelGp = (audit.prepare("SELECT item_id FROM update_log").all() as Array<{ item_id: string }>).map(r => r.item_id);
      expect(afterDelGp.sort()).toEqual([grandparent.itemId, child.itemId].sort());
      expect((await store.getItem(child.itemId))?.item.parentId).toBeNull();

      await store.write({ projectId: "prj", requestId: "purge-del-2", operation: { type: "delete", id: parent2.itemId, expectedRevision: 1 } });

      // Purge `parent` -> 0 UPDATEs on surviving unrelated items!
      audit.exec("DELETE FROM update_log");
      await store.write({ projectId: "prj", requestId: "purge-run-1", operation: { type: "purge", id: parent.itemId, expectedRevision: 2 } });
      const afterPurge = audit.prepare("SELECT item_id FROM update_log").all();
      expect(afterPurge).toEqual([]);
      expect((await store.getItem(child.itemId))?.item.parentId).toBeNull();

      // Empty trash -> 0 UPDATEs on surviving items!
      audit.exec("DELETE FROM update_log");
      const board = await store.read("prj");
      await store.write({ projectId: "prj", requestId: "purge-empty-1", operation: { type: "emptyTrash", expectedRevision: board.revision } });
      const afterEmpty = audit.prepare("SELECT item_id FROM update_log").all();
      expect(afterEmpty).toEqual([]);
      expect(await store.getItem(unrelated1.itemId)).not.toBeNull();
      expect(await store.getItem(unrelated2.itemId)).not.toBeNull();
      expect((await store.getItem(child.itemId))?.item.parentId).toBeNull();
    } finally {
      audit.close();
    }
  });

  it("retries transient SQLITE_BUSY errors on read queries and COMMIT", async () => {
    const dir = await makeTemp("pn-harden-busy-");
    const store = new BoardStore(dir, { waitMs: 2_000 });
    stores.push(store);
    const created = await store.write({ projectId: "prj", requestId: "busy-seed-1", operation: { type: "create", fields: taskFields("重试测试") } });

    // Force a single transient SQLITE_BUSY inside the internal SQLite connection on prepare/exec.
    const internalDb = (store as unknown as { db: DatabaseSync }).db;
    const origPrepare = internalDb.prepare.bind(internalDb);
    let busyReads = 2;
    vi.spyOn(internalDb, "prepare").mockImplementation((sql: string) => {
      if (busyReads > 0 && sql.includes("FROM tasks WHERE id = ?")) {
        busyReads -= 1;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return origPrepare(sql);
    });
    const item = await store.getItem(created.itemId);
    expect(item?.item.title).toBe("重试测试");
    expect(busyReads).toBe(0);

    const origExec = internalDb.exec.bind(internalDb);
    let busyCommits = 1;
    vi.spyOn(internalDb, "exec").mockImplementation((sql: string) => {
      if (busyCommits > 0 && sql === "COMMIT") {
        busyCommits -= 1;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return origExec(sql);
    });
    const updated = await store.write({
      projectId: "prj",
      requestId: "busy-upd-1",
      operation: { type: "update", id: created.itemId, expectedRevision: 1, fields: { title: "提交重试成功" } },
    });
    expect(updated.board.items[0]!.title).toBe("提交重试成功");
    expect(busyCommits).toBe(0);
  });
});

describe("10. path-lock: private .locks dir under pluginDataRoot and owned callback forwarding", () => {
  it("stores external lock files under pluginDataRoot/.locks with 0700 mode and forwards owned()", async () => {
    const home = await makeTemp("pn-harden-locks-");
    const env = { PASEO_HOME: home };
    const lockPath = externalLockFile(path.join(home, "designs", "note-1", "a"), "workflow", env);
    expect(lockPath.startsWith(path.join(pluginDataRoot(env), ".locks") + path.sep)).toBe(true);
    expect(lockPath).not.toContain("paseo-project-notes-locks");

    let ownedCalled = false;
    await withPathLock(lockPath, async (owned) => {
      await owned();
      ownedCalled = true;
    });
    expect(ownedCalled).toBe(true);
    const dirStat = await stat(path.dirname(lockPath));
    expect(dirStat.mode & 0o777).toBe(0o700);

    // Zero-arg callbacks remain 100% compatible.
    const val = await withPathLock(lockPath, async () => 42);
    expect(val).toBe(42);
  });
});

describe("11. media: saveMediaFromPath blocks sensitive system/credential paths and symlinks", () => {
  it("blocks sensitive direct paths and symlinks disguised as .png while allowing normal temp images", async () => {
    const root = await makeTemp("pn-harden-media-");
    const storage = path.join(root, "storage");
    const fakeHome = path.join(root, "paseo-home");
    vi.stubEnv("PASEO_HOME", fakeHome);

    // 1. Direct sensitive paths are blocked.
    for (const sensitive of [
      "/etc/passwd",
      "/etc/fake.png",
      "/proc/self/environ",
      "/sys/kernel/notes.png",
      path.join(homedir(), ".ssh", "id_rsa.png"),
      path.join(homedir(), ".aws", "credentials.png"),
      path.join(homedir(), ".gnupg", "secring.png"),
      path.join(homedir(), ".paseo", "config.json"),
      path.join(fakeHome, "config.json"),
      path.join(root, "daemon-keypair.json"),
      path.join(root, ".env"),
      path.join(root, ".env.local"),
    ]) {
      await expect(saveMediaFromPath(storage, sensitive), sensitive).rejects.toThrow(/敏感文件|sensitive file/i);
    }

    // 2. Symlinks disguised with `.png` pointing to sensitive targets are blocked via realpath.
    const envFile = path.join(root, ".env");
    await writeFile(envFile, minimalPng());
    const envLink = path.join(root, "disguised-env.png");
    await symlink(envFile, envLink);
    await expect(saveMediaFromPath(storage, envLink)).rejects.toThrow(/敏感文件|sensitive file/i);

    const sshDir = path.join(root, ".ssh");
    await mkdir(sshDir, { recursive: true });
    const sshImg = path.join(sshDir, "avatar.png");
    await writeFile(sshImg, minimalPng());
    const sshLink = path.join(root, "disguised-ssh.png");
    await symlink(sshImg, sshLink);
    await expect(saveMediaFromPath(storage, sshLink)).rejects.toThrow(/敏感文件|sensitive file/i);

    const keypair = path.join(fakeHome, "daemon-keypair.json");
    await mkdir(fakeHome, { recursive: true });
    await writeFile(keypair, minimalPng());
    const keyLink = path.join(root, "disguised-key.png");
    await symlink(keypair, keyLink);
    await expect(saveMediaFromPath(storage, keyLink)).rejects.toThrow(/敏感文件|sensitive file/i);

    if (await stat("/etc/hosts").catch(() => null)) {
      const etcLink = path.join(root, "disguised-etc.png");
      await symlink("/etc/hosts", etcLink);
      await expect(saveMediaFromPath(storage, etcLink)).rejects.toThrow(/敏感文件|sensitive file/i);
    }

    // 3. Normal image and symlink to a normal image in temp dir still work cleanly.
    const okFile = path.join(root, "normal.png");
    await writeFile(okFile, minimalPng(16, 12));
    const okLink = path.join(root, "normal-link.png");
    await symlink(okFile, okLink);
    const ref1 = await saveMediaFromPath(storage, okFile);
    const ref2 = await saveMediaFromPath(storage, okLink);
    expect(ref1).toMatch(/^media\/[a-f0-9]{64}\.png$/);
    expect(ref2).toBe(ref1);
  });
});

describe("DeferredSend scheduled timer ordering and CLI -- value parsing", () => {
  it("does not starve an earlier scheduled message when a later scheduled message is enqueued", async () => {
    const { DeferredSend } = await import("../server/deferred-send");
    const root = await makeTemp("pn-deferred-order-");
    let clock = 1_700_000_000_000;
    const sender = new DeferredSend({
      file: path.join(root, "deferred.json"),
      now: () => clock,
      pollMs: 60_000,
    });
    const fakeApi = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "ag-1", status: "idle", provider: "codex", pendingPermissions: [] } }),
          send: async () => undefined,
        }),
      },
      config: { get: async () => ({ config: {} }) },
    };
    try {
      await sender.enqueue({
        agentId: "ag-1",
        messageId: "msg-early",
        key: "k-early",
        source: "prompt",
        text: "early",
        notBefore: clock + 60_000,
      }, fakeApi as never);
      const firstScheduledAt = (sender as unknown as { scheduledJob: { at: number } | null }).scheduledJob?.at;
      expect(firstScheduledAt).toBe(clock + 60_000);

      // Enqueueing a later message must NOT overwrite the earlier wake-up timer.
      await sender.enqueue({
        agentId: "ag-1",
        messageId: "msg-late",
        key: "k-late",
        source: "prompt",
        text: "late",
        notBefore: clock + 2 * 24 * 60 * 60 * 1000,
      }, fakeApi as never);
      const afterLateAt = (sender as unknown as { scheduledJob: { at: number } | null }).scheduledJob?.at;
      expect(afterLateAt).toBe(clock + 60_000);

      // Enqueueing an even earlier message SHOULD pull the wake-up timer forward.
      await sender.enqueue({
        agentId: "ag-1",
        messageId: "msg-earliest",
        key: "k-earliest",
        source: "prompt",
        text: "earliest",
        notBefore: clock + 10_000,
      }, fakeApi as never);
      const afterEarliestAt = (sender as unknown as { scheduledJob: { at: number } | null }).scheduledJob?.at;
      expect(afterEarliestAt).toBe(clock + 10_000);
    } finally {
      sender.stop();
    }
  });

  it("CLI parseArgs accepts -- prefixed inline values (like Markdown ---) while still rejecting missing values before real flags", async () => {
    const { parseArgs } = await import("../server/cli");
    const ok = parseArgs(["task", "create", "--title=--watch flag bug", "--body=---\nfrontmatter\n---"]);
    expect(ok.values.get("title")).toBe("--watch flag bug");
    expect(ok.values.get("body")).toBe("---\nfrontmatter\n---");
    expect(() => parseArgs(["task", "create", "--title", "--json"])).toThrow();
  });
});

describe("Slice F1 hardening: ghost needsYou LRU sync, lock-free reads, NO_REPO_ID migration, sensitive launch refs, & timeout agent cleanup", () => {
  it("synchronously removes evicted agentIds from pendingPermissionAgentsByWorkspace (zero ghost needsYou)", async () => {
    const { createPluginContainer } = await import("../server/adapters/container");
    const home = await makeTemp("pn-f1-ghost-needs-");
    vi.stubEnv("PASEO_HOME", home);
    const mockServer = {
      handle: vi.fn(),
      addHook: vi.fn(() => () => {}),
      registerSettings: vi.fn(() => ({
        read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }),
        subscribe: () => () => {},
      })),
    };
    const container = createPluginContainer(mockServer as never);
    try {
      // Insert 300 agents (> MAX_PENDING_PERMISSION_AGENTS=256) so earliest agents are evicted by LRU.
      for (let i = 0; i < 300; i += 1) {
        const agentId = `ag-perm-${i}`;
        const wsId = `wks-perm-${i}`;
        container.pendingPermissionRequestsByAgent.set(agentId, new Set([`req-${i}`]));
        container.pendingPermissionAgentsByWorkspace.set(wsId, new Set([agentId]));
      }
      // Evicted agent 0 must NOT leave a ghost needsYou = 1 on wks-perm-0!
      expect(container.pendingPermissionRequestsByAgent.has("ag-perm-0")).toBe(false);
      expect(container.pendingPermissionAgentsByWorkspace.has("wks-perm-0")).toBe(false);
      expect(container.countWorkspacePendingPermissions("wks-perm-0")).toBe(0);
      // Most recent agent 299 remains tracked accurately.
      expect(container.countWorkspacePendingPermissions("wks-perm-299")).toBe(1);
    } finally {
      await container.dispose();
    }
  });

  it("never touches corrupt legacy deferred-send.json or workflows.json and degrades malformed SQLite rows cleanly", async () => {
    const { WorkflowStore } = await import("../server/workflows");
    const root = await makeTemp("pn-f1-lockfree-read-");
    const deferredFile = path.join(root, "deferred-send.json");
    const workflowsFile = path.join(root, "workflows.json");
    await writeFile(deferredFile, "{ broken deferred");
    await writeFile(workflowsFile, "{ broken workflows");

    const ledger = new DeferredLedger(deferredFile, () => 1_700_000_000_000, () => undefined, () => "too many");
    const wfStore = new WorkflowStore(root);

    expect((await ledger.read()).messages).toEqual([]);
    expect((await wfStore.read()).revision).toBe(0);
    // Neither legacy file was destructively renamed or touched on read!
    expect(await readFile(deferredFile, "utf8")).toBe("{ broken deferred");
    expect(await readFile(workflowsFile, "utf8")).toBe("{ broken workflows");
    expect((await readdir(root)).some(name => name.includes(".corrupt-") || name.includes(".broken-"))).toBe(false);

    // SQLite writes work cleanly without touching legacy files; malformed SQLite JSON rows degrade safely on read().
    await ledger.change(store => {
      store.sends.push({ agentId: "ag-1", messageId: "m-1", recordedAt: 1_700_000_000_000 });
    });
    const db = openUnifiedDb(root);
    db.prepare(
      `INSERT INTO deferred_messages (ledger_key, message_id, agent_id, msg_key, group_key, state, not_before, created_at, payload_json)
       VALUES (?, ?, ?, ?, NULL, 'queued', NULL, ?, ?)`,
    ).run("default", "corrupt-msg", "ag-1", "k", 1_700_000_000_000, "{ broken json");
    setMeta(db, "workflow_config_patch", "{ broken workflow json");

    expect((await ledger.read()).messages).toEqual([]);
    expect((await ledger.read()).sends.map(s => s.messageId)).toEqual(["m-1"]);
    const freshWf = new WorkflowStore(root);
    expect((await freshWf.read()).config).toEqual((await wfStore.read()).defaults);
    expect(await readFile(deferredFile, "utf8")).toBe("{ broken deferred");
    expect(await readFile(workflowsFile, "utf8")).toBe("{ broken workflows");
    expect(unifiedDbPath(root)).toContain("boards.sqlite");
  });

  it("migrateSpaceEntitiesToPool preserves NO_REPO_ID and migrates both tasks and standalone designs", async () => {
    const { migrateSpaceEntitiesToPool } = await import("../server/auto-project");
    const { NO_REPO_ID } = await import("../shared/launch");
    const root = await makeTemp("pn-f1-migrate-");
    vi.stubEnv("PASEO_HOME", root);
    const boards = new BoardStore(path.join(root, "boards"));
    stores.push(boards);
    const links = new LinkStore({ file: path.join(root, "links.json") });

    const created = await boards.write({
      projectId: "__inbox__",
      requestId: "f1-mig-create-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "无仓库任务",
          body: "",
          status: "doing",
          priority: "normal",
          pinned: false,
          poolId: "pool:old",
          repoId: NO_REPO_ID,
        },
      },
    });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_mig", toType: "task", toId: created.itemId });
    await links.bindDesignToSpace("dsn-solo/demo", "wks_mig");
    await links.setDesignProject("dsn-solo/demo", "pool:old");

    const targetPool = {
      id: "pool:new",
      name: "纯文档项目",
      color: "blue" as const,
      order: 0,
      createdAt: "2026-12-29T00:00:00.000Z",
      repoIds: [],
    };
    const res = await migrateSpaceEntitiesToPool(
      { boards, links, env: { PASEO_HOME: root } },
      "wks_mig",
      targetPool,
      { onlyFromPoolIds: new Set<string | null>(["pool:old", null]) },
    );
    expect(res).toEqual({ migratedTasks: 1, migratedDesigns: 1 });
    const updatedTask = (await boards.getItem(created.itemId))!.item;
    expect(updatedTask.poolId).toBe("pool:new");
    // Explicit NO_REPO_ID MUST be preserved rather than wiped to null!
    expect(updatedTask.repoId).toBe(NO_REPO_ID);
    const idx = await links.snapshotIndex();
    expect(idx.projectByDesign.get("dsn-solo/demo")).toBe("pool:new");
  });

  it("validateLaunchInput blocks sensitive fileReferences (and symlinks) from becoming uploaded_file attachments", async () => {
    const { validateLaunchInput } = await import("../server/launch-store/ledger");
    const { ProjectDirectory } = await import("../server/dashboard");
    const root = await makeTemp("pn-f1-launch-sens-");
    const boards = new BoardStore(path.join(root, "boards"));
    stores.push(boards);

    const envFile = path.join(root, ".env");
    const safeFile = path.join(root, "spec.md");
    const symToEnv = path.join(root, "harmless.md");
    await writeFile(envFile, "SECRET=123");
    await writeFile(safeFile, "# spec");
    await symlink(envFile, symToEnv);

    const created = await boards.write({
      projectId: "prj_1",
      requestId: "f1-sens-note-1",
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title: "测试附件过滤",
          body: `Check [env](file://${envFile}) and [sym](file://${symToEnv}) and [ok](file://${safeFile})`,
          status: "todo",
          priority: "normal",
          pinned: false,
        },
      },
    });

    const fakePaseo = {
      projects: {
        list: async () => ({ projects: [{ projectId: "prj_1", projectDisplayName: "P1", projectRootPath: root, projectKind: "non_git" }] }),
        subscribe: () => () => undefined,
      },
      providers: {
        snapshot: async () => ({ entries: [{ provider: "example", status: "ready", models: [{ id: "default", label: "默认", thinkingOptions: [] }], modes: [] }] }),
        waitForReady: async () => ({ entries: [] }),
        subscribe: () => () => undefined,
      },
      config: { get: async () => ({ config: { agentProfiles: [] } }) },
    } as unknown as PluginHandlerContext["paseo"];

    const prepared = await validateLaunchInput(
      {
        launchId: "launch-sens-01",
        sourceProjectId: "prj_1",
        itemId: created.itemId,
        projectId: "prj_1",
        title: "t",
        prompt: "p",
        isolation: "local",
        provider: "example",
        model: "default",
      },
      fakePaseo,
      boards,
      new ProjectDirectory(),
    );
    const uploadedPaths = prepared.attachments
      .filter((a): a is Extract<typeof a, { type: "uploaded_file" }> => a.type === "uploaded_file")
      .map(a => a.path);
    expect(uploadedPaths).toEqual([safeFile]);
  });

  it("analyzeWithDeps cancels/archives background analysis agent on timeout", async () => {
    const { analyzeWithDeps } = await import("../server/analyze");
    const cancel = vi.fn(async () => undefined);
    const archive = vi.fn(async () => undefined);
    const res = await analyzeWithDeps(
      {
        projectId: "__inbox__",
        kind: "task",
        title: "超时的分析任务",
        body: "这是一段足够长的正文内容用于触发后台分析模型并验证超时清理",
        pools: [],
        knownTags: [],
        agent: { provider: "example", model: "default" },
      },
      {
        cwd: "/tmp",
        timeoutMs: 500,
        createAgent: async () => ({
          waitForFinish: async () => ({ status: "timeout" }),
          cancel,
          archive,
        }),
      },
    );
    expect(res.source).toBe("local");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(archive).toHaveBeenCalledTimes(1);
  });
});
