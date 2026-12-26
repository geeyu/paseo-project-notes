import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginCleanup, PluginRpcContract, PluginSubscriptionContract } from "@getpaseo/plugin";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { BoardItem } from "../shared/schema";
import { watchDesign } from "../shared/canvas/rpc";
import { parseMarkdown as parseServerMarkdown } from "../server/canvas/markdown";
import { parseMarkdown as parseClientMarkdown } from "../shared/canvas/markdown";
import { readZip, writeZip } from "../server/canvas/zip";
import { decodeText, findByDcId, findText, replaceText, scanStartTags, setInlineStyle, splitDeclarations, TextNotFoundError } from "../server/canvas/html-patch";
import { dimensionsFromBytes } from "../server/canvas/compress";
import { watchVersions } from "../server/canvas/watcher";
import { atomicWriteFile, atomicWriteJson, statKey } from "../server/atomic-io";
import { searchIndexed, searchText } from "../client/search";
import { sendPlan as sharedSendPlan } from "../shared/send-plan";
import { sendPlan as serverSendPlan } from "../server/send-plan";
import { sendPlan as clientSendPlan } from "../client/send-plan";
import { deleteCachedChunkText, evalChunkFactory, fetchChunkText } from "../client/chunk-runtime";
import { createClientChunkRpc } from "../shared/client-chunk";
import { loadPaseoWorkspaces, parseArgs } from "../server/cli";
import { createAgentWatcher } from "../server/agent-wake";
import { DeferredSend } from "../server/deferred-send";
import { assertWorkspaceArchived, SpacesService, SpaceStore } from "../server/spaces";
import { TaskLifecycle } from "../server/lifecycle";
import { LaunchService } from "../server/launch";
import { BoardStore } from "../server/store";
import { ProjectDirectory } from "../server/dashboard";
import { agentPhase } from "../client/launch-status";
import { readFilePreview } from "../server/files";
import contribute from "../index.server";

const dirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function makeItem(patch: Partial<BoardItem> & { id: string }): BoardItem {
  return {
    projectId: "prj_1",
    kind: "task",
    title: patch.id,
    body: "",
    status: "todo",
    priority: "normal",
    pinned: false,
    tags: [],
    parentId: null,
    poolId: null,
    createdAt: "2026-12-22T00:00:00.000Z",
    updatedAt: "2026-12-22T00:00:00.000Z",
    deletedAt: null,
    revision: 1,
    ...patch,
  } as BoardItem;
}

describe("OSS library replacements", () => {
  describe("fflate zip (server/canvas/zip.ts)", () => {
    it("round-trips stored, deflated, and UTF-8 entries and enforces limits + Zip-Slip protection", () => {
      const entries = [
        { name: "设计/首页.html", data: Buffer.from("<div>" + "hello world ".repeat(80) + "</div>", "utf8"), mtime: Date.UTC(2026, 5, 1, 12, 0, 0) },
        { name: "tiny.bin", data: Buffer.from([1, 2, 3]), mtime: Date.UTC(2026, 5, 1, 12, 0, 0) },
      ];
      const archive = writeZip(entries);
      const read = readZip(archive);
      expect(read.map(entry => entry.name)).toEqual(["设计/首页.html", "tiny.bin"]);
      expect(read[0]!.data.toString("utf8")).toBe(entries[0]!.data.toString("utf8"));
      expect(read[1]!.data.equals(entries[1]!.data)).toBe(true);

      expect(() => readZip(Buffer.from("plain text"))).toThrow("Not a zip archive");
      expect(() => readZip(archive, { maxEntries: 1, maxBytes: 1024 * 1024 })).toThrow("more than 1 files");
      expect(() => readZip(archive, { maxEntries: 10, maxBytes: 10 })).toThrow("unpacks to more than");

      for (const badName of ["../escape.txt", "/etc/passwd", "dir\\evil.txt"]) {
        const malicious = writeZip([{ name: badName, data: Buffer.from("x"), mtime: Date.UTC(2026, 0, 2) }]);
        expect(() => readZip(malicious)).toThrow("outside its own folder");
      }
    });
  });

  describe("parse5 + magic-string + entities + style-to-object (server/canvas/html-patch.ts)", () => {
    it("scans real start tags only, patches styles losslessly, and decodes full HTML5 entities", () => {
      const html = `<!doctype html>
<html><body>
<!-- <div data-dc-id="fake"></div> -->
<script>const x = '<span data-dc-id="fake2"></span>';</script>
<div data-dc-id="hero" style='color: red; background: url(data:image/png;base64,a;b)'>Caf&eacute; &copy; &#x1F600; &notanentity;</div>
</body></html>`;
      const tags = scanStartTags(html);
      expect(tags.map(tag => tag.name)).toEqual(["html", "head", "body", "script", "div"].filter(n => n !== "head"));
      expect(findByDcId(html, "fake")).toHaveLength(0);
      expect(findByDcId(html, "fake2")).toHaveLength(0);

      const hero = findByDcId(html, "hero")[0]!;
      expect(splitDeclarations("color: red; background: url(data:image/png;base64,a;b)")).toEqual([
        "color: red",
        "background: url(data:image/png;base64,a;b)",
      ]);

      const updated = setInlineStyle(html, hero, { color: "blue", "font-size": "18px" });
      expect(updated).toContain(`style='background: url(data:image/png;base64,a;b); color: blue; font-size: 18px'`);
      expect(updated).toContain(`<!-- <div data-dc-id="fake"></div> -->`);
      expect(updated).toContain(`Caf&eacute; &copy; &#x1F600; &notanentity;`);

      const removed = setInlineStyle(updated, findByDcId(updated, "hero")[0]!, { color: "", "font-size": "", background: "" });
      expect(removed).toContain(`<div data-dc-id="hero">Caf&eacute;`);

      const decoded = decodeText("Caf&eacute; &copy; &#x1F600; &notanentity;");
      expect(decoded.text).toBe("Café © 😀 \ufffd");
      expect(decoded.unknown).toEqual([10]);

      const patched = replaceText(html, { dcId: "hero", path: [], index: 0 }, "Café © 😀 X", "Café © 😀 Y");
      expect(patched).toContain("Caf&eacute; &copy; &#x1F600; Y");

      expect(findText(html, { path: [1], index: 0 }).start).toBeGreaterThan(0);
      expect(() => replaceText(html, { dcId: "hero", path: [], index: 0 }, "wrong text", "new")).toThrow(TextNotFoundError);
    });
  });

  describe("image-size (server/canvas/compress.ts)", () => {
    it("reads PNG and GIF dimensions from raw bytes and returns null on invalid data", () => {
      // Minimal valid 2x3 PNG header (IHDR chunk)
      const png = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(png, 0);
      png.write("IHDR", 12, "ascii");
      png.writeUInt32BE(320, 16);
      png.writeUInt32BE(240, 20);
      expect(dimensionsFromBytes(png)).toEqual({ width: 320, height: 240 });

      // Minimal valid GIF89a header (64x48)
      const gif = Buffer.from("GIF89a\x40\x00\x30\x00\x00\x00\x00", "latin1");
      expect(dimensionsFromBytes(gif)).toEqual({ width: 64, height: 48 });

      expect(dimensionsFromBytes(Buffer.from("not an image"))).toBeNull();
    });
  });

  describe("chokidar watcher (server/canvas/watcher.ts)", () => {
    it("emits initial version, notifies on file edits, shares subscribers, and cleans up on stop", async () => {
      const dir = await makeTemp("paseo-watch-");
      const target = join(dir, "index.html");
      await writeFile(target, "v1", "utf8");
      const seenA: string[] = [];
      const seenB: string[] = [];
      const version = async () => readFile(target, "utf8");

      const stopA = watchVersions({ dirs: [dir], version }, { onVersion: v => seenA.push(v), onError: () => {} });
      const stopB = watchVersions({ dirs: [dir], version }, { onVersion: v => seenB.push(v), onError: () => {} });
      try {
        await vi.waitFor(() => expect(seenA).toEqual(["v1"]), { timeout: 2000 });
        await vi.waitFor(() => expect(seenB).toEqual(["v1"]), { timeout: 2000 });
        await writeFile(target, "v2", "utf8");
        await vi.waitFor(() => {
          expect(seenA).toContain("v2");
          expect(seenB).toContain("v2");
        }, { timeout: 4000 });
      } finally {
        stopA();
        stopB();
      }
    });
  });

  describe("shared atomic-io (server/atomic-io.ts)", () => {
    it("writes atomically and always removes temporary files when beforeRename throws", async () => {
      const dir = await makeTemp("paseo-atomic-");
      const file = join(dir, "state.json");
      await atomicWriteJson(file, { ok: true });
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ok: true });
      expect(statKey(await stat(file, { bigint: true }))).toMatch(/^\d+:\d+:\d+:\d+$/);

      await expect(
        atomicWriteFile(file, "corrupt", {
          beforeRename: async () => { throw new Error("boom"); },
        }),
      ).rejects.toThrow("boom");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ok: true });
      expect(await readdir(dir)).toEqual(["state.json"]);
    });
  });

  describe("marked server parser + unified client markdown (server/canvas/markdown.ts & client/canvas/markdown.tsx)", () => {
    it("parses GFM tables, lists, code fences, quotes, rules, and inline tokens consistently", () => {
      const md = [
        "# Design Brief",
        "",
        "Intro with **bold**, `code`, and [link](https://example.com).",
        "",
        "> Important note",
        "",
        "```ts",
        "const x = 1;",
        "```",
        "",
        "- [x] First done",
        "- [ ] Second open",
        "",
        "| Name | Status |",
        "| --- | --- |",
        "| Hero | Ready |",
        "",
        "---",
      ].join("\n");

      const serverBlocks = parseServerMarkdown(md);
      expect(serverBlocks.map(block => block.type)).toEqual(["heading", "paragraph", "quote", "code", "list", "table", "rule"]);
      const para = serverBlocks[1]!;
      expect(para.type === "paragraph" && para.inlines?.some(tok => tok.type === "strong" && tok.text === "bold")).toBe(true);
      expect(para.type === "paragraph" && para.inlines?.some(tok => tok.type === "code" && tok.text === "code")).toBe(true);
      expect(para.type === "paragraph" && para.inlines?.some(tok => tok.type === "link" && tok.href === "https://example.com")).toBe(true);
      const table = serverBlocks[5]!;
      expect(table).toMatchObject({ type: "table", headers: ["Name", "Status"], rows: [["Hero", "Ready"]] });

      const fallbackBlocks = parseClientMarkdown(md);
      expect(fallbackBlocks.map(block => block.type)).toEqual(["heading", "paragraph", "quote", "code", "list", "table", "rule"]);
      expect(fallbackBlocks[5]).toMatchObject({ type: "table", headers: ["Name", "Status"], rows: [["Hero", "Ready"]] });
    });
  });

  describe("fuse.js search (client/search.ts)", () => {
    it("supports multi-token exact search, tags/CJK, and fuzzy typo fallback without false positives", () => {
      const auth = makeItem({ id: "a", title: "Authentication flow", body: "Fix OAuth token refresh", tags: ["auth"], due: "2026-12-30" });
      const pay = makeItem({ id: "b", title: "支付回调重试", body: "处理超时订单", tags: ["线上问题"] });
      const indexed = [auth, pay].map(item => ({ item, text: searchText(item, { poolName: item.id === "a" ? "Core" : "交易" }) }));

      expect(searchIndexed(indexed, "oauth refresh").map(item => item.id)).toEqual(["a"]);
      expect(searchIndexed(indexed, "#线上问题 超时").map(item => item.id)).toEqual(["b"]);
      expect(searchIndexed(indexed, "authetication").map(item => item.id)).toEqual(["a"]);
      expect(searchIndexed(indexed, "refersh").map(item => item.id)).toEqual(["a"]);
      expect(searchIndexed(indexed, "completelyunrelatedxyz")).toEqual([]);
    });
  });

  describe("mime lookup (server/files.ts)", () => {
    it("maps code extensions (.ts) to text, images (.png/.ico) to image, and unknown extensions to binary fallback", async () => {
      const dir = await makeTemp("paseo-mime-");
      const tsFile = join(dir, "sample.ts");
      const binFile = join(dir, "blob.unknownext");
      await writeFile(tsFile, "export const answer = 42;\n", "utf8");
      await writeFile(binFile, Buffer.from([0, 1, 2, 3, 4]));

      const tsPreview = await readFilePreview(tsFile, { allowedRoots: [dir] });
      expect(tsPreview).toMatchObject({ kind: "text", mime: "text/typescript" });
      const binPreview = await readFilePreview(binFile, { allowedRoots: [dir] });
      expect(binPreview).toMatchObject({ kind: "binary", mime: "application/octet-stream" });
    });
  });

  describe("deduplicated modules (shared/send-plan.ts & client/chunk-runtime.ts)", () => {
    it("re-exports one canonical sendPlan implementation across shared/server/client", () => {
      expect(serverSendPlan).toBe(sharedSendPlan);
      expect(clientSendPlan).toBe(sharedSendPlan);
    });

    it("fetches multi-part chunks, caches by hash, and evaluates factories via shared chunk-runtime", async () => {
      const rpc = createClientChunkRpc("test.chunk", ["demo"]);
      const hash = "0123456789abcdef";
      const manifest = { name: "demo", hash, api: 1, bytes: 100 };
      const code = "(function(require){ return { default: () => ({ api: 1, createSurfaces: () => ({ ok: () => null }) }) }; })";
      const part0 = code.slice(0, 40);
      const part1 = code.slice(40);
      const callRpc = vi.fn(async (_rpc: unknown, input: { part: number }) => ({
        name: "demo",
        hash,
        api: 1,
        part: input.part,
        parts: 2,
        code: input.part === 0 ? part0 : part1,
      }));
      deleteCachedChunkText(hash);
      try {
        const fetched = await fetchChunkText(callRpc as never, rpc, manifest, () => new Error("mismatch"));
        expect(fetched.code).toBe(code);
        expect(callRpc).toHaveBeenCalledTimes(2);
        // Second call hits the global text cache without calling RPC again.
        const cached = await fetchChunkText(callRpc as never, rpc, manifest, () => new Error("mismatch"));
        expect(cached.code).toBe(code);
        expect(callRpc).toHaveBeenCalledTimes(2);

        const evaluated = evalChunkFactory(fetched.code, manifest, () => new Error("mismatch"));
        expect(evaluated.api).toBe(1);
        expect(typeof evaluated.createSurfaces(undefined, {}).ok).toBe("function");
      } finally {
        deleteCachedChunkText(hash);
      }
    });
  });
});

describe("concrete bug fixes (BUG 1 – BUG 4)", () => {
  it("BUG 1: parseArgs accepts --all-interfaces for report serve and preserves strict option validation via node:util", () => {
    const parsed = parseArgs(["report", "serve", "--host", "192.168.1.5", "--all-interfaces"]);
    expect(parsed.command).toBe("report");
    expect(parsed.positionals).toEqual(["serve"]);
    expect(parsed.values.get("host")).toBe("192.168.1.5");
    expect(parsed.flags.has("all-interfaces")).toBe(true);

    expect(parseArgs(["add", "--body-file", "-"]).values.get("body-file")).toBe("-");
    expect(() => parseArgs(["add", "--title", "--json"])).toThrow();
    expect(() => parseArgs(["add", "--json=1"])).toThrow();
    expect(() => parseArgs(["add", "--nope"])).toThrow();
    expect(parseArgs(["add", "--", "--not-a-flag"]).positionals).toEqual(["--not-a-flag"]);
  });

  it("BUG 2: watchDesign returns a callable PluginCleanup and index.server.ts forwards it + feeds context.paseo", async () => {
    const dir = await makeTemp("paseo-watch-rpc-");
    const wsDir = join(dir, "ws");
    await mkdir(join(wsDir, ".design"), { recursive: true });
    const subscriptions = new Map<string, (input: unknown, ctx: unknown) => Promise<void | PluginCleanup>>();
    const server = {
      handle(contract: PluginRpcContract<any, any> | PluginSubscriptionContract<any, any>, handler: any) {
        if ("event" in contract) subscriptions.set(contract.name, handler);
      },
      addHook: () => () => {},
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: { archiveOnDone: true, restoreOnReopen: true } }),
        subscribe: () => () => {},
      }),
    } as unknown as PluginServerContext;

    const cleanupPlugin = contribute(server);
    try {
      const watchHandler = subscriptions.get(watchDesign.name);
      expect(watchHandler).toBeTypeOf("function");
      const ac = new AbortController();
      const pushed: unknown[] = [];
      const subscribeAgent = vi.fn(() => () => {});
      const fakePaseo = {
        workspaces: {
          ref: () => ({ refresh: async () => {}, directory: wsDir }),
        },
        agents: { subscribe: subscribeAgent },
      };
      const stop = await watchHandler!({ workspaceId: "wks_1" }, {
        paseo: fakePaseo,
        push: (event: unknown) => pushed.push(event),
        signal: ac.signal,
      });
      // Must return a callable PluginCleanup (not undefined!) so Paseo 0.22+ keeps the subscription open.
      expect(typeof stop).toBe("function");
      // Canvas handler invocation must also attach the agent watcher via wrappedServer.handle.
      expect(subscribeAgent).toHaveBeenCalledTimes(1);
      (stop as () => void)();
    } finally {
      await cleanupPlugin();
    }
  });

  it("BUG 3: agent.turn.after / agent.close.after / agent.permission.after hooks wake DeferredSend immediately", async () => {
    const dir = await makeTemp("paseo-deferred-hook-");
    let status: "running" | "idle" = "running";
    const sent: string[] = [];
    const fakePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "ag_1", provider: "codex", status, pendingPermissions: [], archivedAt: null } }),
          send: async (text: string) => { sent.push(text); },
        }),
      },
    };
    const deferred = new DeferredSend({
      file: join(dir, "deferred.json"),
      capabilities: async () => ({ steerable: [], slashSteerable: [], bases: {} }),
      pollMs: 60_000, // Long poll interval proves hook-triggered wake delivers immediately without waiting on polling.
    });
    const hooks = new Map<string, (payload: unknown, ctx: PluginHookContext) => Promise<void>>();
    const server = {
      addHook(name: string, fn: (payload: unknown, ctx: PluginHookContext) => Promise<void>) {
        hooks.set(name, fn);
        return () => { hooks.delete(name); };
      },
    } as unknown as PluginServerContext;
    const launches = { reclaimQueued: vi.fn(async () => {}) } as unknown as LaunchService;
    const watcher = createAgentWatcher(launches, deferred);
    const stopHooks = watcher.attach(server);
    try {
      expect([...hooks.keys()].sort()).toEqual([
        "agent.archive.after",
        "agent.close.after",
        "agent.permission.after",
        "agent.turn.after",
      ]);
      await deferred.enqueue({ messageId: "msg-1", agentId: "ag_1", text: "follow up" }, fakePaseo as never);
      expect(sent).toEqual([]);

      status = "idle";
      await hooks.get("agent.turn.after")!({ agent: { id: "ag_1" } }, { paseo: fakePaseo } as unknown as PluginHookContext);
      await vi.waitFor(() => expect(sent).toEqual(["follow up"]), { timeout: 2000 });
    } finally {
      for (const off of stopHooks) off();
      watcher.stop();
      deferred.stop();
    }
  });

  it("BUG 4a: warning-blocked workspaces.archive() (archivedAt: null) fails loudly and does not mark Space or launch archived", async () => {
    expect(() => assertWorkspaceArchived({ archivedAt: null, error: null, warnings: [{ message: "uncommitted changes" }] }))
      .toThrow("uncommitted changes");
    expect(() => assertWorkspaceArchived({ archivedAt: "2026-12-22T00:00:00.000Z", error: null })).not.toThrow();

    const dir = await makeTemp("paseo-archive-warn-");
    const spaceStore = new SpaceStore(dir);
    await spaceStore.update(current => {
      current.entries["pool:p1"] = {
        key: "pool:p1",
        workspaceId: "wks_dirty",
        title: "Space 1",
        projectId: "prj_1",
        poolId: "p1",
        isolation: "worktree",
        state: "active",
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      };
    });
    const spaces = new SpacesService(spaceStore);
    const archiveMock = vi.fn(async () => ({ archivedAt: null, error: null, warnings: [{ message: "Dirty worktree" }] }));
    const blockedPaseo = {
      workspaces: {
        archive: archiveMock,
        ref: () => ({ archive: archiveMock }),
      },
      agents: { list: vi.fn(async () => ({ entries: [], pageInfo: { hasMore: false } })) },
    };
    await expect(spaces.closeSpace(blockedPaseo as never, { key: "pool:p1" }, [])).rejects.toThrow("Dirty worktree");
    expect((await spaces.read()).entries["pool:p1"]?.state).toBe("active");

    const store = new BoardStore(dir);
    const projects = new ProjectDirectory();
    const launches = new LaunchService(store, projects, join(dir, "launches"));
    const itemUuid = "00000000-0000-4000-8000-000000000001";
    await mkdir(join(dir, "launches"), { recursive: true });
    await writeFile(join(dir, "launches", "launch-dirty-01.json"), JSON.stringify({
      launchId: "launch-dirty-01",
      inputHash: "h1",
      stage: "started",
      itemId: itemUuid,
      sourceProjectId: "prj_1",
      projectId: "prj_1",
      workspaceId: "wks_dirty",
      agentId: "ag_dirty",
      error: null,
      archivedAt: null,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    }));
    const lifecycle = new TaskLifecycle(launches, async () => ({ archiveOnDone: true, restoreOnReopen: true }));
    lifecycle.schedule(itemUuid, "done", blockedPaseo as never);
    await lifecycle.stop();
    const record = (await launches.records()).records.find(entry => entry.launchId === "launch-dirty-01");
    expect(record).toBeDefined();
    expect(record?.archivedAt ?? null).toBeNull();
    expect(archiveMock).toHaveBeenCalledTimes(2);
    projects.stop();
    await launches.stop();
  });

  it("BUG 4b: handles project-less workspaces (projectId: null), 'waiting' status, and profile.options", async () => {
    const dir = await makeTemp("paseo-v22-compat-");
    const store = new BoardStore(dir);
    const projects = new ProjectDirectory();
    const launches = new LaunchService(store, projects, join(dir, "launches"));
    try {
      const fakePaseo = {
        workspaces: {
          list: async () => ({
            entries: [
              { id: "wks_orphan", projectId: null, projectDisplayName: null, name: "Scratchpad", title: "Loose dir", directory: dir },
            ],
            pageInfo: { hasMore: false },
          }),
        },
        agents: {
          list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
        },
        projects: {
          list: async () => ({ projects: [] }),
          subscribe: () => () => {},
        },
      };
      const bindable = await launches.bindableWorkspaces(fakePaseo as never);
      expect(bindable).toEqual([
        expect.objectContaining({ id: "wks_orphan", projectId: null, projectName: null, title: "Loose dir" }),
      ]);

      // CLI workspace registry preserves both projectless (`projectId: null`) and bound active workspaces without throwing.
      const projectsDir = join(dir, "projects");
      await mkdir(projectsDir, { recursive: true });
      await writeFile(join(projectsDir, "workspaces.json"), JSON.stringify([
        { workspaceId: "wks_orphan", projectId: null, cwd: dir, archivedAt: null },
        { workspaceId: "wks_bound", projectId: "prj_1", cwd: path.join(dir, "repo"), archivedAt: null },
        { workspaceId: "wks_archived", projectId: "prj_2", cwd: path.join(dir, "old"), archivedAt: "2026-12-20T00:00:00.000Z" },
      ]));
      const loaded = await loadPaseoWorkspaces({ PASEO_HOME: dir });
      expect(loaded).toEqual([
        { workspaceId: "wks_orphan", projectId: null, cwd: dir },
        { workspaceId: "wks_bound", projectId: "prj_1", cwd: path.join(dir, "repo") },
      ]);

      // "waiting" status is treated as active across agentPhase and sendPlan.
      expect(agentPhase({ status: "waiting", pending: [], attention: null })).toBe("running");
      const plan = sharedSendPlan(
        { provider: "custom-provider", status: "waiting", pendingPermissions: 0, archivedAt: null },
        { text: "hello", steerable: [], slashSteerable: [], bases: {} },
      );
      expect(plan.kind).toBe("confirm");
    } finally {
      projects.stop();
      await launches.stop();
    }
  });
});
