import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { createRequire, isBuiltin } from "node:module";
import { build } from "esbuild";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { injectHead } from "../client/canvas/csp";
import { ADMIN_TOOL_DESCRIPTIONS, AdminService } from "../server/admin-service";
import { createAdminTools } from "../server/admin-tools";
import {
  apcaContrast,
  auditRuleContrast,
  auditSemanticTokens,
  oklchLightness,
  parseOpaqueRgb,
  resolveCssVarValue,
  wcagContrast,
  wcagLuminance,
  type CssVarEntry,
} from "../server/canvas/color-gate";
import { compressToWebp } from "../server/canvas/compress";
import { runDesignQualityGate } from "../server/canvas/gate-runner";
import { registerHandlers } from "../server/canvas/handlers";
import { designDir, designRoot, PathError, resolveInside } from "../server/canvas/paths";
import * as canvasStore from "../server/canvas/store";
import { MAX_ARTBOARD_IMAGE_BYTES, renderArtboardFromDir } from "../server/canvas/store-core";
import { createDesignTools } from "../server/canvas/tools";
import { readZip, writeZip } from "../server/canvas/zip";
import { parseArgs, runCli, type CliDeps } from "../server/cli";
import { DesignLibrary, designLibraryRoot } from "../server/design-library";
import { LinkStore } from "../server/links";
import { handleMcpMessage, runMcpStdio } from "../server/mcp-stdio";
import { buildExport, upsertExportRecord } from "../server/report";
import { readDesignShareExtras } from "../server/report/manifest";
import {
  createReportHubServer,
  createReportServer,
  verifyReportServer,
  writeShareConfig,
} from "../server/report-server";
import { BoardStore, defaultStorageRoot, pluginDataRoot } from "../server/store";
import { closeUnifiedDb } from "../server/unified-db";
import { getDesign, approveDesign as approveDesignRpc, handoffDesign as handoffDesignRpc, submitReview as submitReviewRpc, syncRevisionToDev as syncRevisionToDevRpc } from "../shared/canvas/rpc";
import { newDesignPrompt, taskDesignPrompt } from "../shared/canvas/prompts";
import { UI_TOKEN_THEMES } from "../shared/canvas/themes";
import { starterDraftPrompt } from "../shared/canvas/view";
import { designRef } from "../shared/links";
import { renderDesignPlayerHtml, type ExportSnapshot } from "../shared/report";
import workflowsDefaults from "../shared/workflows.defaults.json";

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function rawHttpGet(port: number, reqPath: string, hostHeader?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers: hostHeader === undefined ? {} : { Host: hostHeader },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(typeof c === "string" ? Buffer.from(c) : c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.once("error", reject);
    req.end();
  });
}

describe("Share server & export security", () => {
  it("rejects DNS Rebinding / untrusted Host headers with 403, allows customOrigin, and sandboxes design artboard HTML", async () => {
    const root = await makeTemp("pn-sec-host-");
    const bundle = path.join(root, "bundle");
    await mkdir(path.join(bundle, "designs", "demo"), { recursive: true });
    await writeFile(path.join(bundle, "index.html"), "<!doctype html><h1>Top</h1>", "utf8");
    await writeFile(path.join(bundle, "player.html"), "<!doctype html><h1>Player</h1>", "utf8");
    await writeFile(path.join(bundle, "designs", "demo", "board.html"), "<!doctype html><h1>Board</h1>", "utf8");

    const shareId = randomBytes(16).toString("hex");
    await upsertExportRecord(
      {
        id: "exp-sec-1",
        dir: bundle,
        title: "Security Share",
        scope: "design",
        createdAt: "2026-01-01T00:00:00.000Z",
        snapshotAt: "2026-01-01T00:00:00.000Z",
        shareId,
        host: "127.0.0.1",
        port: 0,
        status: "serving",
      },
      { root },
    );

    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    try {
      // Untrusted Host headers (DNS Rebinding / Host header injection) -> 403
      for (const evilHost of ["evil.com", `evil.com:${hub.port}`, "127.0.0.1.evil.com", "127.0.0.1@evil.com", "evil.com/path"]) {
        const res = await rawHttpGet(hub.port, `/s/${shareId}/index.html`, evilHost);
        expect(res.status, evilHost).toBe(403);
        const hubRes = await rawHttpGet(hub.port, "/", evilHost);
        expect(hubRes.status, `hub:${evilHost}`).toBe(403);
      }

      // Trusted localhost / 127.0.0.1 -> 200
      const okLocalhost = await rawHttpGet(hub.port, `/s/${shareId}/index.html`, `localhost:${hub.port}`);
      expect(okLocalhost.status).toBe(200);
      expect(String(okLocalhost.headers["content-security-policy"])).not.toContain("sandbox allow-scripts");

      // Non-design HTML (player.html) keeps frame-ancestors 'self' without sandbox directive
      const playerRes = await rawHttpGet(hub.port, `/s/${shareId}/player.html`, `127.0.0.1:${hub.port}`);
      expect(playerRes.status).toBe(200);
      expect(String(playerRes.headers["content-security-policy"])).toContain("frame-ancestors 'self'");
      expect(String(playerRes.headers["content-security-policy"])).not.toContain("sandbox allow-scripts");

      // Artboard HTML under /s/<shareId>/designs/** gets sandbox allow-scripts; in CSP
      const boardRes = await rawHttpGet(hub.port, `/s/${shareId}/designs/demo/board.html`, `127.0.0.1:${hub.port}`);
      expect(boardRes.status).toBe(200);
      expect(String(boardRes.headers["content-security-policy"])).toContain("sandbox allow-scripts;");
      expect(String(boardRes.headers["content-security-policy"])).toContain("frame-ancestors 'self'");

      // Configured customOrigin hostname is dynamically allowed
      await writeShareConfig(root, { mode: "custom", customOrigin: "https://share.internal.example/design" });
      const customOk = await rawHttpGet(hub.port, `/s/${shareId}/index.html`, "share.internal.example");
      expect(customOk.status).toBe(200);
      const otherRejected = await rawHttpGet(hub.port, `/s/${shareId}/index.html`, "other.internal.example");
      expect(otherRejected.status).toBe(403);
    } finally {
      await hub.close();
    }

    // Single-dir report server also enforces Host allowlist
    const single = await createReportServer({ dir: bundle, host: "127.0.0.1", port: 0, shareId });
    try {
      expect((await rawHttpGet(single.port, `/s/${shareId}/index.html`, "rebind.attacker.test")).status).toBe(403);
      expect((await rawHttpGet(single.port, `/s/${shareId}/index.html`, `127.0.0.1:${single.port}`)).status).toBe(200);
    } finally {
      await single.close();
    }
  });

  it("caps verifyReportServer response body at 4 KiB to prevent OOM from rogue listeners", async () => {
    const rogue = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end("A".repeat(16 * 1024));
    });
    await new Promise<void>((resolve) => rogue.listen(0, "127.0.0.1", resolve));
    try {
      const addr = rogue.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      expect(await verifyReportServer("127.0.0.1", port, 1500)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => rogue.close(() => resolve()));
    }
  });

  it("excludes comments.json and internal metadata files from exported design trees when include.comments=false", async () => {
    const root = await makeTemp("pn-sec-export-");
    const source = path.join(root, "src", "secret-board");
    await mkdir(path.join(source, "reports"), { recursive: true });
    await writeFile(path.join(source, "design.json"), JSON.stringify({
      version: 1,
      title: "Secret Design",
      kind: "prototype",
      artboards: [{ id: "a1", title: "Home", file: "a1.html", width: 1440 }],
    }));
    await writeFile(path.join(source, "a1.html"), "<!doctype html><h1>Home</h1>", "utf8");
    await writeFile(path.join(source, "comments.json"), JSON.stringify({
      version: 1,
      nextNumber: 2,
      comments: [{ id: "c-secret", number: 1, body: "PRIVATE_COMMENT_DO_NOT_LEAK", status: "pending", createdAt: 1, anchor: { artboardId: "a1", path: "h1", tag: "h1", text: "Home", html: "<h1>Home</h1>", rect: { x: 0, y: 0, width: 1, height: 1 } } }],
    }));
    await writeFile(path.join(source, "workflow.json"), JSON.stringify({ version: 1, state: "drafting" }));
    await writeFile(path.join(source, "reports.json"), JSON.stringify({ version: 1, reports: [] }));
    await writeFile(path.join(source, "reports", "internal.md"), "SECRET_REPORT", "utf8");
    await writeFile(path.join(source, "tweaks.json"), JSON.stringify({ version: 1, values: {} }));
    await writeFile(path.join(source, "tweaks.css"), ":root { --accent: #1d4ed8; }", "utf8");

    const built = await buildExport(
      {
        scope: "design",
        designDir: source,
        key: "dsn-secexp01",
        slug: "secret-board",
        include: { notes: false, designs: true, comments: false },
      },
      { root, library: new DesignLibrary(path.join(root, "designs")) },
    );

    const exportedDesignDir = path.join(built.dir, "designs", "secret-board");
    expect(await readFile(path.join(exportedDesignDir, "a1.html"), "utf8")).toContain("<h1>Home</h1>");
    // CSS styles stay intact while internal JSON/reports metadata files are excluded
    expect(await readFile(path.join(exportedDesignDir, "tweaks.css"), "utf8")).toContain("--accent");
    for (const forbidden of ["comments.json", "workflow.json", "reports.json", "reports", "tweaks.json", "design.json"]) {
      await expect(stat(path.join(exportedDesignDir, forbidden))).rejects.toThrow();
    }
    const snapText = await readFile(path.join(built.dir, "snapshot.json"), "utf8");
    expect(snapText).not.toContain("PRIVATE_COMMENT_DO_NOT_LEAK");
  });

  it("sets sandbox=\"allow-scripts\" on the player.html stage iframe", () => {
    const snapshot: ExportSnapshot = {
      version: 1,
      id: "exp-player-1",
      title: "Player Sandbox Check",
      scope: "design",
      generatedAt: "2026-01-01T00:00:00.000Z",
      snapshotAt: "2026-01-01T00:00:00.000Z",
      include: { notes: false, designs: true, comments: false, spacePages: false, launches: false },
      notes: [],
      designs: [{
        key: "dsn-12345678",
        slug: "demo",
        title: "Demo",
        artboards: [{ id: "a1", title: "Screen 1", file: "a1.html" }],
        snapshotPath: "designs/dsn-12345678/demo",
        exportPath: "designs/demo",
      }],
    };
    const playerHtml = renderDesignPlayerHtml(snapshot);
    expect(playerHtml).toMatch(/<iframe\b[^>]*\bid="stage"[^>]*\bsandbox="allow-scripts"/);
  });
});

describe("CSP bypass defense, Zip bomb abort, path guards, and sharp fallback", () => {
  it("prevents HTML comment and pre-head markup bypasses in injectHead", () => {
    // 1. Commented-out <head> must not swallow CSP
    const commented = `<!--<head>--><html><head><title>Real</title></head><body>OK</body></html>`;
    const out1 = injectHead(commented, "window.__ok=1;");
    const commentEnd = out1.indexOf("-->");
    const cspPos = out1.indexOf('http-equiv="Content-Security-Policy"');
    expect(cspPos).toBeGreaterThan(commentEnd);
    expect(out1.slice(0, commentEnd + 3)).toBe("<!--<head>-->");

    // 2. Script appearing before a later <head> must not run before CSP
    const preHeadScript = `<!doctype html><!--<head>--><script>evil()</script><head></head>`;
    const out2 = injectHead(preHeadScript, "window.__ok=1;");
    expect(out2.indexOf('http-equiv="Content-Security-Policy"')).toBeLessThan(out2.indexOf("<script>evil()</script>"));

    // 3. Unclosed comment must not swallow CSP
    const unclosed = `<!-- unclosed <head>`;
    const out3 = injectHead(unclosed, "window.__ok=1;");
    expect(out3.indexOf('http-equiv="Content-Security-Policy"')).toBeLessThan(out3.indexOf("<!-- unclosed"));
  });

  it("aborts streaming zip decompression when a forged originalSize zip bomb exceeds maxBytes", () => {
    // Compress 256 KiB of repeated zeros (compresses to ~300 bytes) then forge originalSize in local header to 16 bytes
    const payload = Buffer.alloc(256 * 1024, 0);
    const validZip = writeZip([{ name: "bomb.txt", data: payload, mtime: Date.UTC(2026, 0, 2) }]);
    const forged = Buffer.from(validZip);
    // Local file header (PK\x03\x04) stores uncompressed size at offset 22 (uint32 LE)
    expect(forged.readUInt32LE(0)).toBe(0x04034b50);
    expect(forged.readUInt32LE(22)).toBe(payload.length);
    forged.writeUInt32LE(16, 22);

    // Declared originalSize (16) is well under maxBytes (64 KiB), yet streaming inflate catches actual bytes > maxBytes!
    expect(() => readZip(forged, { maxEntries: 10, maxBytes: 64 * 1024 })).toThrow(/unpacks to more than/);
    // Even under a generous maxBytes, exceeding forged originalSize is flagged as damaged
    expect(() => readZip(forged, { maxEntries: 10, maxBytes: 10 * 1024 * 1024 })).toThrow(/damaged in the zip/);
  });

  it("refuses zip import shared entries that target design.json or a sibling design directory", async () => {
    const home = await makeTemp("pn-import-guard-");
    const env = { PASEO_HOME: home };
    const key = "dsn-imp00001";
    const siblingDir = designDir("pn:key:dsn-imp00001", "sibling", key, env);
    await mkdir(siblingDir, { recursive: true });
    await writeFile(path.join(designRoot("pn:key:dsn-imp00001", key, env), "canvas.json"), JSON.stringify({ version: 1 }));
    await writeFile(path.join(siblingDir, "design.json"), JSON.stringify({
      version: 1,
      title: "Sibling",
      kind: "prototype",
      artboards: [{ id: "a", title: "A", file: "a.html", width: 1200 }],
    }));

    // 1. Shared entry targeting existing sibling design folder
    const zipIntoSibling = writeZip([
      {
        name: "incoming/design.json",
        data: Buffer.from(JSON.stringify({ version: 1, title: "Incoming", kind: "prototype", artboards: [{ id: "a", title: "A", file: "a.html", width: 1200 }] })),
        mtime: Date.UTC(2026, 0, 2),
      },
      { name: "incoming/a.html", data: Buffer.from("<h1>ok</h1>"), mtime: Date.UTC(2026, 0, 2) },
      { name: "sibling/evil.html", data: Buffer.from("<h1>pwn</h1>"), mtime: Date.UTC(2026, 0, 2) },
    ]);
    await expect(canvasStore.importDesign("pn:key:dsn-imp00001", zipIntoSibling, key, env)).rejects.toThrow(/sibling design/);

    // 2. Shared entry trying to drop a nested design.json
    const zipNestedManifest = writeZip([
      {
        name: "incoming/design.json",
        data: Buffer.from(JSON.stringify({ version: 1, title: "Incoming", kind: "prototype", artboards: [{ id: "a", title: "A", file: "a.html", width: 1200 }] })),
        mtime: Date.UTC(2026, 0, 2),
      },
      { name: "incoming/a.html", data: Buffer.from("<h1>ok</h1>"), mtime: Date.UTC(2026, 0, 2) },
      { name: "shared/sub/design.json", data: Buffer.from("{}"), mtime: Date.UTC(2026, 0, 2) },
    ]);
    await expect(canvasStore.importDesign("pn:key:dsn-imp00001", zipNestedManifest, key, env)).rejects.toThrow(/design\.json/);
  });

  it("validates slugs in designDir and fixes within() prefix edge cases in resolveInside", async () => {
    const root = await makeTemp("pn-paths-");
    expect(() => designDir(root, "")).toThrow(PathError);
    expect(() => designDir(root, "../escape")).toThrow(PathError);
    expect(() => designDir(root, "a/b")).toThrow(PathError);
    expect(() => designDir(root, "a\\b")).toThrow(PathError);
    expect(() => designDir(root, ".hidden")).toThrow(PathError);
    expect(() => designDir(root, "foo..bar")).toThrow(PathError);

    // File named `..foo.css` inside allowedRoot is legitimate and must not be rejected as `..`
    const dotdotName = path.join(root, "..foo.css");
    await writeFile(dotdotName, "body {}", "utf8");
    const resolved = await resolveInside(root, root, "..foo.css");
    expect(path.basename(resolved)).toBe("..foo.css");
    await expect(resolveInside(root, root, "../outside.txt")).rejects.toThrow(PathError);
  });

  it("gracefully falls back to original PNG/JPEG/WebP bytes <= 2 MiB when sharp cannot load and allowOriginalFallback is true", async () => {
    const dir = await makeTemp("pn-compress-fallback-");
    const repoRoot = path.resolve(__dirname, "..");
    const input = path.join(dir, "shot.png");
    const output = path.join(dir, "out", "ref.webp");
    const png = await sharp({
      create: { width: 320, height: 240, channels: 4, background: { r: 29, g: 78, b: 216, alpha: 1 } },
    }).png().toBuffer();
    await writeFile(input, png);

    const built = await build({
      absWorkingDir: repoRoot,
      entryPoints: ["server/canvas/compress.ts"],
      bundle: true,
      format: "cjs",
      platform: "node",
      target: "node20",
      write: false,
      logLevel: "silent",
    });
    const hostRequire = createRequire(__filename);
    const simulatedHostRequire = (specifier: string) => {
      if (isBuiltin(specifier)) return hostRequire(specifier);
      const err = new Error(`Cannot find module '${specifier}'`) as NodeJS.ErrnoException;
      err.code = "MODULE_NOT_FOUND";
      throw err;
    };
    const factory = new Function("require", `const module = { exports: {} }; const exports = module.exports;\n${built.outputFiles[0]!.text}\nreturn module.exports;`);
    const bundled = factory(simulatedHostRequire) as { compressToWebp: typeof compressToWebp };

    const previousCwd = process.cwd();
    try {
      process.chdir(dir);
      const res = await bundled.compressToWebp(input, output, { allowOriginalFallback: true });
      expect(res.width).toBe(320);
      expect(res.height).toBe(240);
      expect(res.bytes).toBe(png.length);
      expect((await readFile(output)).equals(png)).toBe(true);
    } finally {
      process.chdir(previousCwd);
    }
  });
});

describe("Agent 12-tool contract, links query, dsn-* dev-agent sync, CLI & MCP", () => {
  it("pm_query(links) matches both space_task and design_space for workspaceId and intersects with taskId", async () => {
    const home = await makeTemp("pn-links-query-");
    const env = { PASEO_HOME: home };
    await mkdir(pluginDataRoot(env), { recursive: true });
    const service = new AdminService({ env });
    try {
      const task = (await service.mutateTask({ action: "create", title: "T1", body: "" })).task!;
      const dsn = await service.createDesign({
        slug: "flow",
        title: "Flow",
        archetype: "diagram",
        bindCurrentSpace: true,
        artboards: [{ id: "main", title: "Main" }],
      }, { workspaceId: "wks_alpha" });
      await service.mutateLink({ action: "sync_space_to_task", workspaceId: "wks_alpha", taskId: task.id });

      const bySpace = await service.query({ entity: "links", workspaceId: "wks_alpha" });
      const spaceRelations = (bySpace.items as Array<{ relation: string }>).map((e) => e.relation).sort();
      expect(spaceRelations).toEqual(["design_space", "space_task"]);

      // Intersection of taskId + workspaceId returns only the space_task edge connecting both
      const both = await service.query({ entity: "links", workspaceId: "wks_alpha", taskId: task.id });
      expect(both.total).toBe(1);
      expect((both.items[0] as { relation: string; fromId: string; toId: string })).toMatchObject({
        relation: "space_task",
        fromId: "wks_alpha",
        toId: task.id,
      });

      // Sanity: AdminService operations with explicit `env` did not pollute host process.env.PASEO_HOME
      expect(dsn.directory.startsWith(home)).toBe(true);
      await service.mutateDesign({
        op: "add_decision",
        designId: dsn.designId,
        id: "d-env01",
        title: "Isolated decision",
        options: [{ label: "A", recommended: true }],
      });
      expect(await readFile(path.join(dsn.directory, "workflow.json"), "utf8")).toContain("Isolated decision");

      // add_reference rejects images outside 160..4096 x 120..8192 (e.g. 200x80 banner) and cleans up orphan webp
      const shortPng = path.join(home, "short-banner.png");
      await writeFile(
        shortPng,
        await sharp({ create: { width: 200, height: 80, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } } }).png().toBuffer(),
      );
      await expect(
        service.mutateDesign({ op: "add_reference", designId: dsn.designId, title: "Too Short", source: shortPng }),
      ).rejects.toThrow(/160-4096/);
      await expect(stat(path.join(dsn.directory, "references", "too-short.webp"))).rejects.toThrow();
    } finally {
      service.boards.close();
    }
  });

  it("bridges dsn-* designs to linked task dev agents in getDesign / syncRevisionToDev and resolves dsn-* safely via modern pm_get", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-dsn-sync-");
    process.env.PASEO_HOME = home;
    try {
      await mkdir(pluginDataRoot(), { recursive: true });
      const links = new LinkStore();
      const service = new AdminService({ env: process.env, links });
      const task = (await service.mutateTask({ action: "create", title: "Task Linked To dsn", body: "" })).task!;
      const created = await service.createDesign({
        slug: "dsn-bridge",
        title: "DSN Bridge",
        archetype: "spec",
        taskIds: [task.id],
        bindCurrentSpace: false,
        artboards: [{ id: "spec", title: "Spec", width: 1440 }],
      });
      expect(created.key).toMatch(/^dsn-/);
      expect(await links.list({ relation: "design_task", fromId: designRef(created.key, created.slug) })).toHaveLength(1);

      const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
      const sent: string[] = [];
      const paseo = {
        agents: {
          list: async () => ({
            entries: [
              { agent: { id: "agent-dev-dsn", title: "Implementer", status: "idle", labels: { "project-notes.item-id": task.id } } },
            ],
          }),
        },
        workspaces: { ref: () => { throw new Error("synthetic workspace should not hit daemon"); } },
      } as never;

      registerHandlers(
        { handle: (rpc: { name: string }, fn: (input: unknown, context: unknown) => Promise<unknown>) => handlers.set(rpc.name, fn) } as never,
        () => 1_700_000_000_000,
        {
          links,
          launchRecords: async () => [],
          deferredSend: {
            enqueue: async (input) => {
              sent.push(`${input.agentId}:${input.text}`);
              return { messageId: input.messageId, agentId: input.agentId, key: "k", source: "设计稿同步", preview: "", createdAt: 1, at: 1, state: "sent", note: "" };
            },
          },
        },
      );

      const call = async <T>(rpc: { name: string; input: { parse(v: unknown): unknown }; output: { parse(v: unknown): unknown } }, input: unknown): Promise<T> =>
        rpc.output.parse(await handlers.get(rpc.name)!(rpc.input.parse(input), { paseo })) as T;

      const workspaceId = `pn:key:${created.key}`;
      const view = await call<{ devAgents: Array<{ agentId: string }> }>(getDesign, { workspaceId, slug: "dsn-bridge" });
      expect(view.devAgents.map((a) => a.agentId)).toEqual(["agent-dev-dsn"]);

      // submitReview records a revision snapshot too
      await call(submitReviewRpc, { workspaceId, slug: "dsn-bridge" });
      const afterReview = await call<{ revisions: Array<{ trigger: string }> }>(getDesign, { workspaceId, slug: "dsn-bridge" });
      expect(afterReview.revisions.some((r) => r.trigger === "review")).toBe(true);

      await call(approveDesignRpc, { workspaceId, slug: "dsn-bridge", requestId: "req-dsn-approve-1" });
      const synced = await call<{ syncedAgentId: string }>(syncRevisionToDevRpc, {
        workspaceId,
        slug: "dsn-bridge",
        baselineVersion: "v1.0",
        requestId: "req-dsn-sync-1",
      });
      expect(synced.syncedAgentId).toBe("agent-dev-dsn");
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("agent-dev-dsn:设计稿");

      // Legacy createDesignTools() aliases are retired; modern pm_get locates dsn-* by unique slug or <key>/<slug> with traversal protection.
      expect(createDesignTools()).toEqual([]);
      const adminTools = createAdminTools({ boards: service.boards, links });
      const getTool = adminTools.find((t) => t.name === "pm_get")!;
      const readBySlug = await getTool.execute({ entity: "design", id: "dsn-bridge" }, { agent: { id: "ag-1", cwd: home, workspaceId: null }, paseo: {} } as never);
      expect(readBySlug.isError).toBeFalsy();
      expect(readBySlug.text).toContain("DSN Bridge");

      const readByRef = await getTool.execute({ entity: "design", id: created.designId }, { agent: { id: "ag-1", cwd: home, workspaceId: null }, paseo: {} } as never);
      expect(readByRef.isError).toBeFalsy();
      expect(readByRef.text).toContain("DSN Bridge");

      const traversalAttempt = await getTool.execute({ entity: "design", id: "../escape" }, { agent: { id: "ag-1", cwd: home, workspaceId: null }, paseo: {} } as never);
      expect(traversalAttempt.isError).toBe(true);

      service.boards.close();
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("supports repeated --var flags, full v0.22 --help, subcommand --help, setup, project/idea show, and design share list|stop", async () => {
    const home = await makeTemp("pn-cli-contract-");
    const env = { PASEO_HOME: home, HOME: home, PATH: path.join(home, "no-bin") };
    await mkdir(pluginDataRoot(env), { recursive: true });
    const store = new BoardStore(defaultStorageRoot(env));
    const output: string[] = [];
    const deps: CliDeps = {
      store,
      loadProjects: async () => [],
      stdout: (s) => output.push(s),
      readStdin: async () => "",
      cwd: home,
      env,
    };
    const run = async (...argv: string[]) => {
      output.length = 0;
      const code = await runCli(argv, deps);
      return { code, text: output.join("") };
    };

    try {
      // parseArgs preserves multiple --var values
      const parsed = parseArgs(["prompt", "render", "id-1", "--var", "a=1", "--var", "b=2,3"]);
      expect(parsed.multiValues.get("var")).toEqual(["a=1", "b=2,3"]);

      // Prompt render with repeated --var flags does not overwrite earlier vars
      const createdPrompt = JSON.parse((await run("prompt", "create", "--title", "Tpl", "--body", "Hello {{user}} on {{env}} ({{note}})", "--json")).text);
      const rendered = JSON.parse((await run("prompt", "render", createdPrompt.prompt.id, "--var", "user=Alice", "--var", "env=prod", "--var", "note=a,b", "--json")).text);
      expect(rendered.rendered).toBe("Hello Alice on prod (a,b)");
      expect(rendered.missingVariables).toEqual([]);

      // Root --help includes v0.22 management commands + legacy commands
      const rootHelp = (await run("--help")).text;
      for (const cmd of ["setup", "mcp", "overview", "project", "task", "idea", "prompt", "design", "space", "link", "migrate", "meta", "report"]) {
        expect(rootHelp).toContain(cmd);
      }

      // Subcommand --help is not intercepted by legacy usage
      const designHelp = (await run("design", "--help")).text;
      expect(designHelp).toContain("Usage: notes design");
      expect(designHelp).toContain("share stop <exportId>");
      const reportHelp = (await run("report", "--help")).text;
      expect(reportHelp).toContain("用法：notes report");

      // setup CLI reports cliExists and reuses UI_TOKEN_THEMES
      const setupRes = JSON.parse((await run("setup", "--json")).text);
      expect(typeof setupRes.cliExists).toBe("boolean");
      expect(setupRes.builtinThemes).toEqual([...UI_TOKEN_THEMES]);
      expect(setupRes.mcpConfig.args[1]).toBe("mcp");

      // project show & idea show
      const proj = JSON.parse((await run("project", "create", "--name", "Core", "--color", "blue", "--json")).text);
      const projShow = JSON.parse((await run("project", "show", proj.project.id, "--json")).text);
      expect(projShow.project.name).toBe("Core");

      const idea = JSON.parse((await run("idea", "add", "--title", "Bright Idea", "--body", "Details", "--json")).text);
      const ideaShow = JSON.parse((await run("idea", "show", idea.idea.id, "--json")).text);
      expect(ideaShow.title).toBe("Bright Idea");

      // design share list & stop
      await upsertExportRecord({
        id: "exp-cli-share-1",
        dir: path.join(home, "exports", "exp-cli-share-1"),
        title: "Shared",
        scope: "design",
        createdAt: "2026-01-01T00:00:00.000Z",
        snapshotAt: "2026-01-01T00:00:00.000Z",
        shareId: "a".repeat(32),
        host: "127.0.0.1",
        port: 18788,
        status: "serving",
      }, { root: pluginDataRoot(env) });
      const shareList = JSON.parse((await run("design", "share", "list", "--json")).text);
      expect(shareList.exports).toHaveLength(1);
      expect(shareList.exports[0].id).toBe("exp-cli-share-1");

      const stopped = JSON.parse((await run("design", "share", "stop", "exp-cli-share-1", "--json")).text);
      expect(stopped).toMatchObject({ id: "exp-cli-share-1", status: "stopped" });
    } finally {
      store.close();
    }
  });

  it("frames NDJSON messages in runMcpStdio and exposes full shared tool descriptions identical to admin-tools", async () => {
    const home = await makeTemp("pn-mcp-ndjson-");
    const env = { PASEO_HOME: home };
    await mkdir(pluginDataRoot(env), { recursive: true });
    const service = new AdminService({ env });
    try {
      const input = new PassThrough();
      const lines: string[] = [];
      const runner = runMcpStdio(service, { input, output: (line) => lines.push(line), ctx: { workspaceId: "wks_ndjson" } });

      input.write("\n");
      input.write("{broken json\n");
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 1 }) + "\n"); // missing method -> -32600
      input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); // notification -> no output
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }) + "\n");
      input.end();
      await runner;

      expect(lines).toHaveLength(4);
      const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect((parsed[0]!.error as { code: number }).code).toBe(-32700);
      expect((parsed[1]!.error as { code: number }).code).toBe(-32600);
      expect(parsed[2]!.id).toBe(2);
      expect(parsed[3]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });

      // Tool descriptions in MCP tools/list match admin-tools.ts full descriptions verbatim
      const mcpTools = (parsed[2]!.result as { tools: Array<{ name: string; description: string }> }).tools;
      const paseoTools = createAdminTools();
      expect(mcpTools).toHaveLength(paseoTools.length);
      for (const paseoTool of paseoTools) {
        const mcpTool = mcpTools.find((t) => t.name === paseoTool.name);
        expect(mcpTool, paseoTool.name).toBeDefined();
        expect(mcpTool!.description).toBe(paseoTool.description);
        expect(mcpTool!.description).toBe(ADMIN_TOOL_DESCRIPTIONS[paseoTool.name as keyof typeof ADMIN_TOOL_DESCRIPTIONS]);
      }

      // Also verify handleMcpMessage tools/list directly
      const directList = await handleMcpMessage({ jsonrpc: "2.0", id: 9, method: "tools/list" }, service);
      const designCreateDesc = ((directList?.result as { tools: Array<{ name: string; description: string }> }).tools)
        .find((t) => t.name === "design_create")!.description;
      expect(designCreateDesc).toContain("NEVER create a `design/` folder inside a business repository");
    } finally {
      service.boards.close();
    }
  });

  it("updates agent prompts and workflows.defaults.json to canonical 12-tool names and plugin-data path", () => {
    const np = newDesignPrompt("Build checkout", "/designs");
    expect(np).toContain('design_mutate(op="add_decision")');
    expect(np).toContain('design_mutate(op="add_report")');
    expect(np).toContain('design_transition(action="submit_review")');
    expect(np).toContain("window.__dcState");
    expect(np).not.toContain("design_submit_review");

    const tp = taskDesignPrompt("Build billing");
    expect(tp).toContain('pm_query(entity="designs")');
    expect(tp).toContain('design_mutate(op="add_decision")');
    expect(tp).toContain('design_transition(action="submit_review")');
    expect(tp).not.toContain("design_list");

    const sp = starterDraftPrompt("Dashboard", "dash");
    expect(sp).toContain('design_transition(action="submit_review")');

    expect(workflowsDefaults.skills.roots).toContain("$PASEO_HOME/plugin-data/paseo-project-notes/skills");
    expect(workflowsDefaults.skills.roots).not.toContain("$PASEO_HOME/plugin-data/project-notes/skills");
  });

  it("enforces resolveInside symlink guard and relative CSS resolution in gate-runner", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-gate-sec-");
    process.env.PASEO_HOME = home;
    try {
      const outsideCss = path.join(home, "outside.css");
      const outsideHtml = path.join(home, "outside.html");
      await writeFile(outsideCss, "body { background: url(https://evil.example/leak.png); }", "utf8");
      await writeFile(outsideHtml, `<!doctype html><script>fetch("https://evil.example")</script>`, "utf8");

      const root = "pn:key:dsn-gatesec1";
      const slug = "nested-css";
      const dir = designDir(root, slug);
      await mkdir(path.join(dir, "pages"), { recursive: true });
      await mkdir(path.join(dir, "styles"), { recursive: true });
      await writeFile(path.join(designRoot(root), "canvas.json"), JSON.stringify({ version: 1 }));
      await writeFile(path.join(dir, "design.json"), JSON.stringify({
        version: 1,
        title: "Gate Symlink Guard",
        kind: "prototype",
        archetype: "ui",
        artboards: [
          { id: "p1", title: "Page 1", file: "p1.html", width: 1440 },
          { id: "p2", title: "Escaped", file: "p2.html", width: 1440 },
        ],
      }));
      await writeFile(path.join(dir, "styles", "local.css"), ".bad { font-size: 9px; }", "utf8");
      await symlink(outsideCss, path.join(dir, "styles", "escape.css"));
      await symlink(outsideHtml, path.join(dir, "p2.html"));
      await writeFile(
        path.join(dir, "p1.html"),
        `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="styles/local.css"><link rel="stylesheet" href="styles/escape.css"><style>@media (max-width: 820px){body{padding:8px}}</style></head><body><main data-dc-id="m"><h1>Hi</h1></main></body></html>`,
        "utf8",
      );

      const gate = await runDesignQualityGate({ root, slug, store: canvasStore, includeExternalUiGate: false });
      expect(gate.issues.some((i) => i.code === "tiny-text" && i.file === "styles/local.css")).toBe(true);
      // Symlinked outside CSS and HTML must NOT be read
      expect(gate.issues.some((i) => i.code === "network-css")).toBe(false);
      expect(gate.issues.some((i) => i.code === "network-fetch")).toBe(false);
      expect(gate.issues.some((i) => i.code === "path-outside-design" && i.artboardId === "p2")).toBe(true);
      expect(gate.issues.some((i) => i.code === "path-outside-design" && i.file === "styles/escape.css")).toBe(true);

      // Relative CSS from a nested page resolves against path.dirname(pagePath)
      await writeFile(path.join(dir, "pages", "nested.css"), ".small { font-size: 8px; }", "utf8");
      await writeFile(
        path.join(dir, "pages", "sub.html"),
        `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="nested.css"><style>@media (max-width: 820px){body{padding:8px}}</style></head><body><main data-dc-id="m"><h1>Sub</h1></main></body></html>`,
        "utf8",
      );
      const nestedGate = await runDesignQualityGate({
        root,
        slug,
        includeExternalUiGate: false,
        store: {
          readManifest: async () => ({
            manifest: {
              version: 1,
              title: "Nested",
              kind: "prototype",
              archetype: "ui",
              artboards: [{ id: "sub", title: "Sub", file: "pages/sub.html", width: 1440 }],
            },
            error: null,
          }),
          addReport: canvasStore.addReport,
        },
      });
      expect(nestedGate.issues.some((i) => i.code === "tiny-text" && i.file === "pages/nested.css")).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});

describe("color-gate.ts core perceptual contrast & token checks", () => {
  it("parses opaque hex, rgb/rgba, and named colors while rejecting translucent/keyword values", () => {
    expect(parseOpaqueRgb("#fff")).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseOpaqueRgb("#0f172a")).toEqual({ r: 15, g: 23, b: 42 });
    expect(parseOpaqueRgb("#112233ff")).toEqual({ r: 17, g: 34, b: 51 });
    expect(parseOpaqueRgb("rgb(10, 20, 30)")).toEqual({ r: 10, g: 20, b: 30 });
    expect(parseOpaqueRgb("rgba(10, 20, 30, 1)")).toEqual({ r: 10, g: 20, b: 30 });
    expect(parseOpaqueRgb("rgb(10 20 30 / 100%)")).toEqual({ r: 10, g: 20, b: 30 });
    expect(parseOpaqueRgb("white")).toEqual({ r: 255, g: 255, b: 255 });
    expect(parseOpaqueRgb("black")).toEqual({ r: 0, g: 0, b: 0 });

    // Translucent or symbolic values return null
    expect(parseOpaqueRgb("rgba(0, 0, 0, 0.5)")).toBeNull();
    expect(parseOpaqueRgb("#11223380")).toBeNull();
    expect(parseOpaqueRgb("#fff8")).toBeNull();
    expect(parseOpaqueRgb("transparent")).toBeNull();
    expect(parseOpaqueRgb("currentColor")).toBeNull();
    expect(parseOpaqueRgb("var(--x)")).toBeNull();
  });

  it("computes accurate WCAG luminance/contrast, APCA Lc, and OKLCH lightness", () => {
    const black = { r: 0, g: 0, b: 0 };
    const white = { r: 255, g: 255, b: 255 };
    expect(wcagLuminance(black)).toBeCloseTo(0, 5);
    expect(wcagLuminance(white)).toBeCloseTo(1, 5);
    expect(wcagContrast(black, white)).toBeCloseTo(21, 2);
    expect(wcagContrast(white, white)).toBeCloseTo(1, 5);

    expect(apcaContrast(black, white)).toBeGreaterThan(100);
    expect(apcaContrast(white, black)).toBeGreaterThan(100);
    expect(apcaContrast(white, white)).toBe(0);

    expect(oklchLightness(black)).toBeCloseTo(0, 4);
    expect(oklchLightness(white)).toBeCloseTo(1, 4);
    const mid = oklchLightness({ r: 128, g: 128, b: 128 });
    expect(mid).toBeGreaterThan(0.5);
    expect(mid).toBeLessThan(0.7);
  });

  it("resolves nested CSS variables safely with cycle guard and audits semantic tokens + rule pairs", () => {
    const vars = new Map<string, CssVarEntry>([
      ["--a", { value: "var(--b)", file: "t.css", line: 1 }],
      ["--b", { value: "#111827", file: "t.css", line: 2 }],
      ["--loop1", { value: "var(--loop2)", file: "t.css", line: 3 }],
      ["--loop2", { value: "var(--loop1)", file: "t.css", line: 4 }],
      ["--color-bg-canvas", { value: "#ffffff", file: "t.css", line: 5 }],
      ["--color-bg-surface", { value: "#fefefe", file: "t.css", line: 6 }],
      ["--color-text-primary", { value: "#cccccc", file: "t.css", line: 7 }],
    ]);

    expect(resolveCssVarValue("var(--a)", vars)).toBe("#111827");
    expect(resolveCssVarValue("var(--missing, #2563eb)", vars)).toBe("#2563eb");
    // Cycle terminates without stack overflow
    expect(resolveCssVarValue("var(--loop1)", vars)).toMatch(/^var\(--loop/);

    const findings = auditSemanticTokens(vars);
    expect(findings.some((f) => f.rule === "token-contrast")).toBe(true);
    expect(findings.some((f) => f.rule === "surface-separation")).toBe(true);

    // Explicit rule pair audit
    expect(auditRuleContrast("#cccccc", "#ffffff", vars, "a.css", 10)).toMatchObject({ rule: "token-contrast", level: "error" });
    expect(auditRuleContrast("var(--a)", "#ffffff", vars, "a.css", 11)).toBeNull();
    expect(auditRuleContrast("rgba(0,0,0,0.4)", "#ffffff", vars, "a.css", 12)).toBeNull();
  });
});

describe("Slice F2 P0/P2 security boundaries (symlinks, sensitive paths, zip-exchange atomicity, image size cap)", () => {
  it("blocks sensitive paths and symlinks in design_mutate(add_reference)", async () => {
    const home = await makeTemp("pn-addref-sec-");
    const env = { PASEO_HOME: home };
    await mkdir(pluginDataRoot(env), { recursive: true });
    const service = new AdminService({ env });
    try {
      const dsn = await service.createDesign({
        slug: "ref-sec",
        title: "Ref Sec",
        archetype: "ui",
        artboards: [{ id: "home", title: "Home" }],
      });
      const validPng = await sharp({
        create: { width: 320, height: 240, channels: 4, background: { r: 29, g: 78, b: 216, alpha: 1 } },
      }).png().toBuffer();

      // Direct sensitive path
      await expect(
        service.mutateDesign({ op: "add_reference", designId: dsn.designId, title: "SSH", source: path.join(home, ".ssh", "secret.png") }),
      ).rejects.toThrow(/敏感/);

      // Symlink disguised as .png pointing to a sensitive credential path
      await mkdir(path.join(home, ".config", "gh"), { recursive: true });
      const ghFile = path.join(home, ".config", "gh", "hosts.png");
      await writeFile(ghFile, validPng);
      const linkFile = path.join(home, "innocent.png");
      await symlink(ghFile, linkFile);
      await expect(
        service.mutateDesign({ op: "add_reference", designId: dsn.designId, title: "Linked", source: linkFile }),
      ).rejects.toThrow(/敏感/);
    } finally {
      service.boards.close();
    }
  });

  it("blocks external symlinks in handoffDesign and readDesignShareExtras", async () => {
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-symlink-sec-");
    process.env.PASEO_HOME = home;
    try {
      const outsideHtml = path.join(home, "outside.html");
      const outsideSecret = path.join(home, "outside-secret.md");
      await writeFile(outsideHtml, '<a href="leaked-target.html">Leak</a>', "utf8");
      await writeFile(outsideSecret, "TOP_SECRET_REPORT_BODY", "utf8");

      const key = "dsn-symsec01";
      const ws = `pn:key:${key}`;
      const dir = designDir(ws, "sym-board", key);
      await mkdir(path.join(dir, "reports"), { recursive: true });
      await writeFile(path.join(designRoot(ws, key), "canvas.json"), JSON.stringify({ version: 1 }));
      await writeFile(path.join(dir, "design.json"), JSON.stringify({
        version: 1,
        title: "Sym Board",
        kind: "prototype",
        artboards: [
          { id: "ok", title: "OK", file: "ok.html", width: 1200 },
          { id: "evil", title: "Evil", file: "evil.html", width: 1200 },
        ],
      }));
      await writeFile(path.join(dir, "ok.html"), '<a href="next.html">Next</a>', "utf8");
      await symlink(outsideHtml, path.join(dir, "evil.html"));

      // 1. handoffDesign must read ok.html links but ignore symlinked evil.html pointing outside designDir
      const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
      const controller = new AbortController();
      const resetGuided = registerHandlers(
        { handle: (rpc: { name: string }, fn: (input: unknown, context: unknown) => Promise<unknown>) => handlers.set(rpc.name, fn) } as never,
        () => 1_700_000_000_000,
        { signal: controller.signal },
      );
      const handoff = await handlers.get(handoffDesignRpc.name)!(
        handoffDesignRpc.input.parse({ workspaceId: ws, slug: "sym-board" }),
        { paseo: {} },
      ) as { prompt: string };
      expect(handoff.prompt).toContain("next.html");
      expect(handoff.prompt).not.toContain("leaked-target.html");
      resetGuided();
      controller.abort();

      // 2. readDesignShareExtras must reject report files symlinked outside designDir or outside reports/
      await writeFile(path.join(dir, "comments.json"), '{"comments":[{"body":"PRIVATE_COMMENT"}]}', "utf8");
      await writeFile(path.join(dir, "reports", "valid.md"), "SAFE_REPORT_BODY", "utf8");
      await symlink(outsideSecret, path.join(dir, "reports", "escape.md"));
      await symlink(path.join(dir, "comments.json"), path.join(dir, "reports", "comments-link.md"));
      await writeFile(path.join(dir, "reports.json"), JSON.stringify({
        version: 1,
        reports: [
          { id: "r-valid01", title: "Valid", kind: "review", format: "markdown", file: "reports/valid.md", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
          { id: "r-escape1", title: "Escape", kind: "review", format: "markdown", file: "reports/escape.md", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
          { id: "r-cmtlink", title: "Comments", kind: "review", format: "markdown", file: "reports/comments-link.md", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
        ],
      }));
      const extras = await readDesignShareExtras(dir);
      expect(extras.reports.map(r => r.id)).toEqual(["r-valid01"]);
      expect(extras.reports[0]?.content).toBe("SAFE_REPORT_BODY");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("hardens zip-exchange against dotfiles, governance overwrites, invalid JSON, uninitialized designKey, and partial writes", async () => {
    const home = await makeTemp("pn-zip-hardening-");
    const env = { PASEO_HOME: home };
    const mtime = Date.UTC(2026, 0, 2);
    const validManifest = Buffer.from(JSON.stringify({
      version: 1,
      title: "Clean Design",
      kind: "prototype",
      artboards: [{ id: "a", title: "A", file: "a.html", width: 1200 }],
    }));

    // 1. Fresh designKey whose base directory does not exist yet succeeds without ENOENT
    const freshKey = "dsn-fresh001";
    const okZip = writeZip([
      { name: "demo/design.json", data: validManifest, mtime },
      { name: "demo/a.html", data: Buffer.from("<h1>Fresh</h1>"), mtime },
    ]);
    const imported = await canvasStore.importDesign(`pn:key:${freshKey}`, okZip, freshKey, env);
    expect(imported.slug).toBe("demo");
    expect(await readFile(path.join(designDir(`pn:key:${freshKey}`, "demo", freshKey, env), "a.html"), "utf8")).toContain("Fresh");

    // 2. Rejects dotfiles at any nesting depth
    for (const dotEntry of ["demo/.env", "demo/sub/.git/config", "shared/.hidden/a.css"]) {
      const badZip = writeZip([
        { name: "demo/design.json", data: validManifest, mtime },
        { name: "demo/a.html", data: Buffer.from("<h1>ok</h1>"), mtime },
        { name: dotEntry, data: Buffer.from("secret"), mtime },
      ]);
      await expect(canvasStore.importDesign(`pn:key:${freshKey}`, badZip, freshKey, env), dotEntry).rejects.toThrow(/dotfile/i);
    }

    // 3. Rejects own entries trying to overwrite internal governance metadata
    for (const govEntry of ["demo/workflow.json", "demo/comments.json", "demo/baselines/v1.0/a.html", "demo/revisions/rev-1/a.html"]) {
      const govZip = writeZip([
        { name: "demo/design.json", data: validManifest, mtime },
        { name: "demo/a.html", data: Buffer.from("<h1>ok</h1>"), mtime },
        { name: govEntry, data: Buffer.from("{}"), mtime },
      ]);
      await expect(canvasStore.importDesign(`pn:key:${freshKey}`, govZip, freshKey, env), govEntry).rejects.toThrow(/governance metadata/i);
    }

    // 4. Wraps corrupted design.json JSON.parse error with clear business error
    const brokenJsonZip = writeZip([
      { name: "broken/design.json", data: Buffer.from("{not-json"), mtime },
      { name: "broken/a.html", data: Buffer.from("<h1>ok</h1>"), mtime },
    ]);
    await expect(canvasStore.importDesign(`pn:key:${freshKey}`, brokenJsonZip, freshKey, env)).rejects.toThrow(/broken\/design\.json is not valid JSON/);

    // 5. Pre-validates all entries before writing anything (no partial shared file left behind when a later entry fails)
    const partialZip = writeZip([
      { name: "incoming/design.json", data: validManifest, mtime },
      { name: "incoming/a.html", data: Buffer.from("<h1>ok</h1>"), mtime },
      { name: "assets/first.css", data: Buffer.from("body{}"), mtime },
      { name: "demo/evil.html", data: Buffer.from("<h1>sibling</h1>"), mtime },
    ]);
    await expect(canvasStore.importDesign(`pn:key:${freshKey}`, partialZip, freshKey, env)).rejects.toThrow(/sibling design/);
    await expect(stat(path.join(designRoot(`pn:key:${freshKey}`, freshKey, env), "assets", "first.css"))).rejects.toThrow();
  });

  it("refuses oversized (>16MB) image artboards in renderArtboardFromDir before reading into memory", async () => {
    const dir = await makeTemp("pn-artboard-imgcap-");
    await mkdir(path.join(dir, "references"), { recursive: true });
    const hugeImg = path.join(dir, "references", "huge.webp");
    await writeFile(hugeImg, "");
    await truncate(hugeImg, MAX_ARTBOARD_IMAGE_BYTES + 1);

    const view = await renderArtboardFromDir(dir, {
      id: "huge-ref",
      title: "Huge Ref",
      kind: "image",
      file: "references/huge.webp",
      width: 1440,
    });
    expect(view.image).toBeNull();
    expect(view.error).toMatch(/16 MB/);
    expect(view.source).toBe("too-large");
  });
});
