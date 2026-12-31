import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import http from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderDesignShareDocument } from "../shared/design-share/template";
import { renderReportIndexHtml, type ExportSnapshot } from "../shared/report";
import { reviveServingHub } from "../server/report";
import { updateExportRecord, upsertExportRecord } from "../server/report/export-store";
import {
  clearReportServerState, createReportHubServer, createReportServer, DEFAULT_REPORT_PORT, desiredHubBindHost, ensureHubServer, findFreeReportPort,
  listShareHostCandidates, readReportServerState, readShareConfig, rebindHubForConfig, reportServerStateFile, resolveHubNodeRuntime, selectReportHost, shareConfigFile,
  stopHubProcess, verifyReportServer, writeReportServerState, writeShareConfig,
} from "../server/report-server";
import { clearServingRecordsCache, HEALTH_PATH, HEALTH_SERVICE, readServingRecordsCached, resolveServingDirCached } from "../server/report-server/config";
import {
  ACTIVE_NON_HTML_CSP,
  applySecurityHeaders,
  inlineLocalStylesheets,
  IOS26_LIQUID_GLASS_OVERRIDE,
  MAX_HTML_INLINE_BYTES,
  MAX_INLINE_CSS_FILE_BYTES,
  MAX_INLINE_CSS_FILES,
  MAX_INLINE_CSS_TOTAL_BYTES,
  patchEmbedShareIndexHtml,
} from "../server/report-server/html-shell";
import { HUB_BUILD_HASH_ENV, isSupportedNodeSqliteVersion, resolveHubBuildHash } from "../server/report-server/hub-process";
import { closeUnifiedDb, openUnifiedDb, setMeta } from "../server/unified-db";

const directories: string[] = [];

afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

function request(
  port: number,
  requestPath: string,
  method = "GET",
  host = "127.0.0.1",
  headers: http.OutgoingHttpHeaders = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: requestPath, method, headers }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end();
  });
}

async function exportFixture() {
  const root = await mkdtemp(path.join(tmpdir(), "pn-report-server-"));
  directories.push(root);
  const dir = path.join(root, "bundle");
  await mkdir(path.join(dir, "nested"), { recursive: true });
  await mkdir(path.join(dir, "noindex"), { recursive: true });
  await writeFile(path.join(dir, "index.html"), "<!doctype html><h1>离线首页</h1>", "utf8");
  await writeFile(path.join(dir, "data.json"), "{\"ok\":true}", "utf8");
  await writeFile(path.join(dir, "nested", "index.html"), "<h1>二级页面</h1>", "utf8");
  await writeFile(path.join(root, "secret.txt"), "TOP SECRET", "utf8");
  return { root, dir };
}

describe("selectReportHost", () => {
  it("only picks loopback when --local is explicit and rejects unspecified addresses", () => {
    expect(selectReportHost({ local: true })).toBe("127.0.0.1");
    expect(selectReportHost({ host: "192.168.1.20" })).toBe("192.168.1.20");
    expect(() => selectReportHost({ host: "127.0.0.1" })).toThrow(/--local/);
    expect(() => selectReportHost({ host: "0.0.0.0" })).toThrow(/拒绝/);
    expect(() => selectReportHost({ host: "::" })).toThrow(/拒绝/);
    expect(() => selectReportHost({ host: "::1", local: true })).toThrow();
    expect(() => selectReportHost({ local: true, host: "10.0.0.2" })).toThrow(/--local/);
  });
});

describe("createReportServer", () => {
  it("serves only the share path with GET/HEAD, no-store/nosniff and refuses traversal", async () => {
    const { root, dir } = await exportFixture();
    const shareId = randomBytes(16).toString("hex");
    const handle = await createReportServer({ dir, host: "127.0.0.1", port: 0, shareId });
    try {
      expect(handle.url).toBe(`http://127.0.0.1:${handle.port}/s/${shareId}/`);
      expect(handle.port).toBeGreaterThan(0);

      const home = await request(handle.port, `/s/${shareId}/`);
      expect(home.status).toBe(200);
      expect(home.body).toContain("离线首页");
      expect(home.headers["cache-control"]).toBe("no-store");
      expect(home.headers["x-content-type-options"]).toBe("nosniff");
      expect(home.headers["content-type"]).toContain("text/html");
      const csp = String(home.headers["content-security-policy"]);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).toContain("form-action 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("connect-src 'none'");

      const file = await request(handle.port, `/s/${shareId}/data.json`);
      expect(file.status).toBe(200);
      expect(file.body).toBe("{\"ok\":true}");
      expect(file.headers["content-type"]).toContain("application/json");
      expect(file.headers["content-security-policy"]).toBeUndefined();

      const head = await request(handle.port, `/s/${shareId}/index.html`, "HEAD");
      expect(head.status).toBe(200);
      expect(head.body).toBe("");
      expect(head.headers["cache-control"]).toBe("no-store");

      const nested = await request(handle.port, `/s/${shareId}/nested/`);
      expect(nested.status).toBe(200);
      expect(nested.body).toContain("二级页面");

      const noIndex = await request(handle.port, `/s/${shareId}/noindex/`);
      expect(noIndex.status).toBe(404);

      const wrong = await request(handle.port, `/s/${"0".repeat(32)}/index.html`);
      expect(wrong.status).toBe(404);
      const bare = await request(handle.port, "/");
      expect(bare.status).toBe(404);
      const bareExport = await request(handle.port, "/index.html");
      expect(bareExport.status).toBe(404);
      const invalidShare = await request(handle.port, "/s/not-a-share/index.html");
      expect(invalidShare.status).toBe(404);

      for (const traversal of [
        `/s/${shareId}/../secret.txt`,
        `/s/${shareId}/%2e%2e/secret.txt`,
        `/s/${shareId}/..%2Fsecret.txt`,
        `/s/${shareId}/nested/../../secret.txt`,
        `/s/${shareId}/%2e%2e%2fsecret.txt`,
        `/s/${shareId}/..%5csecret.txt`,
      ]) {
        const reply = await request(handle.port, traversal);
        expect(reply.status, traversal).toBe(404);
        expect(reply.body).not.toContain("TOP SECRET");
      }

      const post = await request(handle.port, `/s/${shareId}/index.html`, "POST");
      expect(post.status).toBe(405);
      expect(post.headers.allow).toBe("GET, HEAD");
      expect(post.headers["cache-control"]).toBe("no-store");
      const put = await request(handle.port, `/s/${shareId}/index.html`, "PUT");
      expect(put.status).toBe(405);

      const outside = path.join(root, "secret.txt");
      const link = path.join(dir, "link.txt");
      await symlink(outside, link);
      const viaLink = await request(handle.port, `/s/${shareId}/link.txt`);
      expect(viaLink.status).toBe(404);
    } finally {
      await handle.close();
    }
    await expect(request(handle.port, `/s/${shareId}/index.html`)).rejects.toThrow();
  });

  it("rejects 0.0.0.0, :: and malformed share ids", async () => {
    const { dir } = await exportFixture();
    const shareId = randomBytes(16).toString("hex");
    await expect(createReportServer({ dir, host: "0.0.0.0", port: 0, shareId })).rejects.toThrow(/拒绝/);
    await expect(createReportServer({ dir, host: "::", port: 0, shareId })).rejects.toThrow(/拒绝/);
    await expect(createReportServer({ dir, host: "127.0.0.1", port: 0, shareId: "short" })).rejects.toThrow(/shareId/);
    await expect(createReportServer({ dir: path.join(dir, "missing"), host: "127.0.0.1", port: 0, shareId })).rejects.toThrow(/导出目录不存在/);
  });

  it("reports a clear error when the port is already used", async () => {
    const { dir } = await exportFixture();
    const shareId = randomBytes(16).toString("hex");
    const first = await createReportServer({ dir, host: "127.0.0.1", port: 0, shareId });
    try {
      await expect(createReportServer({ dir, host: "127.0.0.1", port: first.port, shareId })).rejects.toThrow(/端口已被占用/);
    } finally {
      await first.close();
    }
  });
});

describe("createReportHubServer", () => {
  it("binds only the selected LAN address by default, all interfaces only when opted in, and stays loopback-only for --local", async () => {
    // Pick a physical LAN interface: virtual/tunnel addresses (utun, bridge) are not reachable from this machine as a client.
    const lanHost = Object.entries(networkInterfaces())
      .find(([name]) => !/^(utun|tun|tap|ppp|awdl|llw|bridge|vmnet|vboxnet|docker|veth|zt|wg)/i.test(name))?.[1]
      ?.find(entry => entry && !entry.internal && entry.family === "IPv4" && !entry.address.startsWith("169.254."))?.address;
    if (!lanHost) return; // no external IPv4 interface in this environment
    const { root, dir } = await exportFixture();
    const shareId = randomBytes(16).toString("hex");
    const record = { id: "exp-1", dir, title: "导出", scope: "design" as const, createdAt: "2026-01-01T00:00:00.000Z", snapshotAt: "2026-01-01T00:00:00.000Z", shareId, host: lanHost, port: 0, status: "serving" as const };
    await upsertExportRecord(record, { root });

    const hub = await createReportHubServer({ root, host: lanHost, port: 0 });
    try {
      expect(hub.host).toBe(lanHost);
      expect(hub.bindHost).toBe(lanHost);
      expect((await request(hub.port, `/s/${shareId}/index.html`, "GET", lanHost)).status).toBe(200);
      await expect(request(hub.port, `/s/${shareId}/index.html`, "GET", "127.0.0.1")).rejects.toThrow();
    } finally {
      await hub.close();
    }

    const all = await createReportHubServer({ root, host: lanHost, port: 0, allowAllInterfaces: true });
    try {
      expect(all.bindHost).toBe("0.0.0.0");
      expect((await request(all.port, `/s/${shareId}/index.html`, "GET", "127.0.0.1")).status).toBe(200);
      expect((await request(all.port, `/s/${shareId}/index.html`, "GET", lanHost)).status).toBe(200);
    } finally {
      await all.close();
    }

    const local = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    try {
      expect(local.bindHost).toBe("127.0.0.1");
      expect((await request(local.port, `/s/${shareId}/index.html`)).status).toBe(200);
      await expect(request(local.port, `/s/${shareId}/index.html`, "GET", lanHost)).rejects.toThrow();
    } finally {
      await local.close();
    }
  });

  it("resolves share ids through SQLite published_exports and stops serving a record once it is stopped", async () => {
    const { root, dir } = await exportFixture();
    const shareId = randomBytes(16).toString("hex");
    const record = { id: "exp-1", dir, title: "导出", scope: "design" as const, createdAt: "2026-01-01T00:00:00.000Z", snapshotAt: "2026-01-01T00:00:00.000Z", shareId, host: "127.0.0.1", port: 0, status: "serving" as const };
    await upsertExportRecord(record, { root });
    expect(existsSync(path.join(root, "exports.json"))).toBe(false);
    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    try {
      const ok = await request(hub.port, `/s/${shareId}/index.html`);
      expect(ok.status).toBe(200);
      expect(ok.body).toContain("离线首页");
      expect(ok.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

      // Hub root `/`, `/s` (302 -> `/s/`), and `/s/` render the Liquid Glass share directory listing serving shares.
      const sRedirect = await request(hub.port, "/s");
      expect(sRedirect.status).toBe(302);
      expect(sRedirect.headers.location).toBe("/s/");
      const sIndex = await request(hub.port, "/s/");
      expect(sIndex.status).toBe(200);
      expect(sIndex.headers["content-type"]).toContain("text/html");
      expect(sIndex.body).toContain("分享中心");
      expect(sIndex.body).toContain("导出");
      expect(sIndex.body).toContain(`href="${shareId}/?from=hub"`);
      expect(sIndex.body).not.toContain(`href="/s/${shareId}/`);
      const rootIndex = await request(hub.port, "/");
      expect(rootIndex.status).toBe(200);
      expect(rootIndex.body).toContain("分享中心");
      expect(rootIndex.body).toContain(`href="s/${shareId}/?from=hub"`);
      expect(rootIndex.body).not.toContain(`href="/s/${shareId}/`);
      const hubScripts = [...rootIndex.body.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m => m[1]!);
      expect(hubScripts.length).toBeGreaterThan(0);
      for (const s of hubScripts) expect(() => new Function(s)).not.toThrow();
      await mkdir(path.join(dir, "designs", "demo"), { recursive: true });
      await writeFile(path.join(dir, "designs", "demo", "base.css"), "body{color:#123456;}", "utf8");
      await writeFile(path.join(dir, "designs", "demo", "page.html"), '<!doctype html><head><link rel="stylesheet" href="base.css"></head><p>board</p>', "utf8");
      const board = await request(hub.port, `/s/${shareId}/designs/demo/page.html`);
      expect(board.status).toBe(200);
      expect(board.headers["content-security-policy"]).toContain("frame-ancestors 'self'");
      expect(board.body).toContain("<style>body{color:#123456;}</style>");
      expect(board.body).not.toContain('href="base.css"');
      expect((await request(hub.port, `/s/${"1".repeat(32)}/index.html`)).status).toBe(404);

      await updateExportRecord(record.id, { status: "stopped" }, { root });
      expect((await request(hub.port, `/s/${shareId}/index.html`)).status).toBe(404);
    } finally {
      await hub.close();
    }
  });
});

describe("report server port selection and identity", () => {
  it("defaults to 18788 and skips a port occupied on loopback even for a LAN host", async () => {
    expect(DEFAULT_REPORT_PORT).toBe(18788);
    const lanHost = (() => { try { return selectReportHost({}); } catch { return "127.0.0.1"; } })();
    const { dir } = await exportFixture();
    const blocker = await createReportServer({ dir, host: "127.0.0.1", port: 0 });
    try {
      const end = Math.min(65535, blocker.port + 5);
      const picked = await findFreeReportPort(lanHost, blocker.port, end);
      expect(picked).toBeGreaterThan(blocker.port);
      expect(picked).toBeLessThanOrEqual(end);
      await expect(findFreeReportPort("127.0.0.1", blocker.port, blocker.port)).rejects.toThrow(/均已被占用/);
    } finally {
      await blocker.close();
    }
  });

  it("reuses a recorded hub only after its health endpoint confirms this service", async () => {
    const { root } = await exportFixture();
    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    await writeReportServerState(root, { pid: process.pid, host: "127.0.0.1", port: hub.port, startedAt: new Date().toISOString() });
    try {
      await expect(ensureHubServer({ root, host: "127.0.0.1", port: hub.port })).resolves.toMatchObject({ host: "127.0.0.1", port: hub.port, reused: true });
    } finally {
      await hub.close();
    }
  });

  it("identifies only its own listener and rejects a foreign service on the same port", async () => {
    const { root } = await exportFixture();
    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    const foreign = http.createServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "未知路由 GET /s/test" }));
    });
    await new Promise<void>(resolve => foreign.listen(0, "127.0.0.1", resolve));
    try {
      expect(await verifyReportServer("127.0.0.1", hub.port)).toBe(true);
      const address = foreign.address();
      const foreignPort = typeof address === "object" && address ? address.port : 0;
      expect(await verifyReportServer("127.0.0.1", foreignPort)).toBe(false);
    } finally {
      await hub.close();
      await new Promise<void>(resolve => foreign.close(() => resolve()));
    }
  });
});

describe("report server state safety", () => {
  it("rejects unsafe host bindings and pids when writing or reading state", async () => {
    const { root } = await exportFixture();
    const startedAt = "2026-01-01T00:00:00.000Z";
    await expect(writeReportServerState(root, { pid: process.pid, host: "0.0.0.0", port: 18788, startedAt })).rejects.toThrow();
    await expect(writeReportServerState(root, { pid: 1, host: "127.0.0.1", port: 18788, startedAt })).rejects.toThrow();
    setMeta(openUnifiedDb(root), "report_server_state", JSON.stringify({ pid: 999999, host: "::", port: 18788, startedAt }));
    expect(await readReportServerState(root)).toBeNull();
    expect(existsSync(reportServerStateFile(root))).toBe(false);
  });

  it("clears state for our own pid without signalling this process", async () => {
    const { root } = await exportFixture();
    await writeReportServerState(root, { pid: process.pid, host: "127.0.0.1", port: 18788, startedAt: "2026-01-01T00:00:00.000Z" });
    expect((await readReportServerState(root))?.pid).toBe(process.pid);
    await stopHubProcess(root);
    expect(await readReportServerState(root)).toBeNull();
    await clearReportServerState(root);
  });

  it("refuses to signal a recorded pid unless the port answers as this plugin's report server", async () => {
    const { root } = await exportFixture();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      await writeReportServerState(root, { pid: 999_999, host: "127.0.0.1", port: 1, startedAt: "2026-01-01T00:00:00.000Z" });
      await stopHubProcess(root);
      expect(kill).not.toHaveBeenCalled();
      expect(await readReportServerState(root)).toBeNull();
    } finally {
      kill.mockRestore();
    }
  });

  it("computes the desired bind address and rebinds only when configuration diverges from the running hub", async () => {
    expect(desiredHubBindHost("192.168.1.20")).toBe("192.168.1.20");
    expect(desiredHubBindHost("192.168.1.20", true)).toBe("0.0.0.0");
    expect(desiredHubBindHost("127.0.0.1", true)).toBe("127.0.0.1");
    const root = await mkdtemp(path.join(tmpdir(), "pn-rebind-"));
    directories.push(root);
    expect(await rebindHubForConfig(root, { mode: "local" })).toEqual({ changed: false, bindHost: null });
    const lanHost = (() => { try { return selectReportHost({}); } catch { return "192.168.1.20"; } })();
    await writeReportServerState(root, { pid: 4242, host: lanHost, bindHost: lanHost, port: 18788, startedAt: "2026-01-01T00:00:00.000Z" });
    const stopped: string[] = [];
    const started: Array<Record<string, unknown>> = [];
    const deps = {
      stopHub: async (rootPath: string) => { stopped.push(rootPath); },
      ensureHub: async (options: { root: string; host: string; port?: number; allowAllInterfaces?: boolean }) => {
        started.push(options as Record<string, unknown>);
        return { host: options.host, bindHost: desiredHubBindHost(options.host, options.allowAllInterfaces), port: options.port ?? 18788, reused: false };
      },
    };
    expect(await rebindHubForConfig(root, { mode: "lan" }, deps)).toEqual({ changed: false, bindHost: lanHost });
    expect(await rebindHubForConfig(root, { mode: "lan", allowAllInterfaces: true }, deps)).toEqual({ changed: true, bindHost: "0.0.0.0" });
    expect(stopped).toEqual([root]);
    expect(started).toEqual([{ root, host: lanHost, port: 18788, allowAllInterfaces: true }]);
    // Custom mode automatically enables all-interface binding so VPN/virtual/proxy origins can reach the hub.
    expect(await rebindHubForConfig(root, { mode: "custom", customOrigin: "https://share.example.com" }, deps)).toEqual({ changed: true, bindHost: "0.0.0.0" });
  });
});

describe("share address configuration", () => {
  it("persists mode and custom origin in SQLite schema_meta and falls back to LAN on invalid data", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-share-config-"));
    directories.push(root);
    expect(await readShareConfig(root)).toEqual({ mode: "lan" });
    expect(await writeShareConfig(root, { mode: "custom", customOrigin: " https://share.example.com " }))
      .toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    expect(shareConfigFile(root)).toBe(path.join(root, "share-config.json"));
    expect(existsSync(shareConfigFile(root))).toBe(false);
    expect(await readShareConfig(root)).toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    expect(await writeShareConfig(root, { mode: "local" })).toEqual({ mode: "local" });
    expect(await readShareConfig(root)).toEqual({ mode: "local" });
    expect(await writeShareConfig(root, { mode: "lan", allowAllInterfaces: true })).toEqual({ mode: "lan", allowAllInterfaces: true });
    expect(await readShareConfig(root)).toEqual({ mode: "lan", allowAllInterfaces: true });
    setMeta(openUnifiedDb(root), "share_config", "{broken");
    expect(await readShareConfig(root)).toEqual({ mode: "lan" });
    setMeta(openUnifiedDb(root), "share_config", JSON.stringify({ mode: "custom", customOrigin: "has space" }));
    expect(await readShareConfig(root)).toEqual({ mode: "lan" });
  });

  it("lists every non-loopback IPv4 candidate plus loopback with physical LAN first", () => {
    const candidates = listShareHostCandidates({
      en0: [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", mac: "x", internal: false, cidr: "192.168.1.20/24" }],
      utun4: [{ address: "100.64.0.10", netmask: "255.255.255.255", family: "IPv4", mac: "x", internal: false, cidr: "100.64.0.10/32" }],
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "x", internal: true, cidr: "127.0.0.1/8" }],
    } as never);
    expect(candidates.map(candidate => [candidate.address, candidate.kind])).toEqual([
      ["192.168.1.20", "lan"],
      ["100.64.0.10", "virtual"],
      ["127.0.0.1", "local"],
    ]);
    expect(candidates[0]?.label).toContain("en0");
    expect(candidates[2]?.label).toBe("本机");
  });
});

describe("report-server P0 hardening (active non-HTML CSP, DoS caps, exports cache, LAN index protection)", () => {
  it("enforces strict sandboxed CSP on SVG, XHTML, and XML documents and fallback headers in applySecurityHeaders", async () => {
    const { dir } = await exportFixture();
    await writeFile(path.join(dir, "icon.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
    await writeFile(path.join(dir, "doc.xhtml"), '<html xmlns="http://www.w3.org/1999/xhtml"><body>hi</body></html>', "utf8");
    await writeFile(path.join(dir, "feed.xml"), '<?xml version="1.0"?><root/>', "utf8");

    const shareId = randomBytes(16).toString("hex");
    const handle = await createReportServer({ dir, host: "127.0.0.1", port: 0, shareId });
    try {
      for (const fileName of ["icon.svg", "doc.xhtml", "feed.xml"]) {
        const res = await request(handle.port, `/s/${shareId}/${fileName}`);
        expect(res.status, fileName).toBe(200);
        expect(res.headers["content-security-policy"], fileName).toBe(ACTIVE_NON_HTML_CSP);
        expect(res.headers["x-content-type-options"], fileName).toBe("nosniff");
        expect(res.headers["referrer-policy"], fileName).toBe("no-referrer");
      }
    } finally {
      await handle.close();
    }

    const fallbackHeaders = new Headers({ "Content-Type": "text/xml; charset=utf-8" });
    applySecurityHeaders(fallbackHeaders);
    expect(fallbackHeaders.get("Content-Security-Policy")).toBe(ACTIVE_NON_HTML_CSP);
    expect(fallbackHeaders.get("X-Content-Type-Options")).toBe("nosniff");
    expect(fallbackHeaders.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("caps HTML buffering (10MB) and local stylesheet inlining (24 files / 2MB per CSS / 6MB total)", async () => {
    const { dir } = await exportFixture();
    const designFolder = path.join(dir, "designs", "dos");
    await mkdir(designFolder, { recursive: true });

    // 1. > 24 local CSS files: only first 24 are inlined
    const links: string[] = [];
    for (let i = 1; i <= 26; i += 1) {
      await writeFile(path.join(designFolder, `s${i}.css`), `.c${i}{color:#111;}`, "utf8");
      links.push(`<link rel="stylesheet" href="s${i}.css">`);
    }
    const html26 = `<!doctype html><head>${links.join("")}</head><body>ok</body>`;
    const htmlPath = path.join(designFolder, "many.html");
    const inlined26 = await inlineLocalStylesheets(html26, htmlPath, dir);
    expect(MAX_INLINE_CSS_FILES).toBe(24);
    expect(inlined26).toContain(".c24{color:#111;}");
    expect(inlined26).not.toContain(".c25{color:#111;}");
    expect(inlined26).toContain('href="s25.css"');
    expect(inlined26).toContain('href="s26.css"');

    // 2. Single CSS > 2MB skipped, and cumulative > 6MB stops further inlining
    expect(MAX_INLINE_CSS_FILE_BYTES).toBe(2 * 1024 * 1024);
    expect(MAX_INLINE_CSS_TOTAL_BYTES).toBe(6 * 1024 * 1024);
    await writeFile(path.join(designFolder, "oversized.css"), "a".repeat(2048), "utf8");
    await writeFile(path.join(designFolder, "chunk1.css"), "b".repeat(800), "utf8");
    await writeFile(path.join(designFolder, "chunk2.css"), "c".repeat(800), "utf8");
    const htmlSized = '<!doctype html><head><link rel="stylesheet" href="oversized.css"><link rel="stylesheet" href="chunk1.css"><link rel="stylesheet" href="chunk2.css"></head>';
    const inlinedSized = await inlineLocalStylesheets(htmlSized, htmlPath, dir, {
      maxCssFileBytes: 1024,
      maxCssTotalBytes: 1200,
    });
    expect(inlinedSized).toContain('href="oversized.css"');
    expect(inlinedSized).toContain(`<style>${"b".repeat(800)}</style>`);
    expect(inlinedSized).toContain('href="chunk2.css"');

    // 3. Oversized HTML (> 10MB) bypasses readFile buffering/inlining and streams safely with CSP
    expect(MAX_HTML_INLINE_BYTES).toBe(10 * 1024 * 1024);
    const bigHtml = path.join(designFolder, "huge.html");
    await writeFile(bigHtml, '<!doctype html><head><link rel="stylesheet" href="s1.css"></head>', "utf8");
    await truncate(bigHtml, MAX_HTML_INLINE_BYTES + 16);
    const shareId = randomBytes(16).toString("hex");
    const handle = await createReportServer({ dir, host: "127.0.0.1", port: 0, shareId });
    try {
      const head = await request(handle.port, `/s/${shareId}/designs/dos/huge.html`, "HEAD");
      expect(head.status).toBe(200);
      expect(head.headers["content-length"]).toBe(String(MAX_HTML_INLINE_BYTES + 16));
      expect(String(head.headers["content-security-policy"])).toContain("sandbox allow-scripts");
    } finally {
      await handle.close();
    }
  });

  it("queries serving published_exports directly from SQLite and reflects updates/deletions immediately", async () => {
    const { root, dir } = await exportFixture();
    const shareId = randomBytes(16).toString("hex");
    const record = {
      id: "exp-cache-1",
      dir,
      title: "Cached Export",
      scope: "design" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      snapshotAt: "2026-01-01T00:00:00.000Z",
      shareId,
      host: "127.0.0.1",
      port: 0,
      status: "serving" as const,
    };
    clearServingRecordsCache(root);
    expect(await readServingRecordsCached(root)).toEqual([]);
    expect(await resolveServingDirCached(root, shareId)).toBeNull();

    await upsertExportRecord(record, { root });
    const first = await readServingRecordsCached(root);
    const second = await readServingRecordsCached(root);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0]?.shareId).toBe(shareId);
    expect(await resolveServingDirCached(root, shareId)).toBe(dir);

    // Updating status to stopped takes effect immediately
    await updateExportRecord(record.id, { title: "Updated Export Title", status: "stopped" }, { root });
    expect(await readServingRecordsCached(root)).toEqual([]);
    expect(await resolveServingDirCached(root, shareId)).toBeNull();
  });

  it("blocks non-loopback Hub index enumeration by default while allowing loopback index, LAN /s/<shareId>/, and opt-in allowLanIndex", async () => {
    const { root, dir } = await exportFixture();
    const shareId = randomBytes(16).toString("hex");
    const record = {
      id: "exp-lan-1",
      dir,
      title: "机密设计稿标题",
      scope: "design" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      snapshotAt: "2026-01-01T00:00:00.000Z",
      shareId,
      host: "127.0.0.1",
      port: 0,
      status: "serving" as const,
    };
    await upsertExportRecord(record, { root });
    await writeShareConfig(root, { mode: "custom", customOrigin: "https://share.lan.example" });

    // 1. Non-loopback Host header (e.g. reverse proxy or LAN hostname) is rejected on /, /index.html, /s/, /s/index.html
    const localHub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    try {
      for (const indexPath of ["/", "/index.html", "/s/", "/s/index.html", "/s"]) {
        const lanRes = await request(localHub.port, indexPath, "GET", "127.0.0.1", { Host: "share.lan.example" });
        expect(lanRes.status, `lan-host:${indexPath}`).toBe(403);
        expect(lanRes.body, `no-shareId:${indexPath}`).not.toContain(shareId);
        expect(lanRes.body, `no-title:${indexPath}`).not.toContain("机密设计稿标题");
      }

      // Known /s/<shareId>/ link works fine over non-loopback Host
      const directShare = await request(localHub.port, `/s/${shareId}/`, "GET", "127.0.0.1", { Host: "share.lan.example" });
      expect(directShare.status).toBe(200);
      expect(directShare.body).toContain("离线首页");

      // Loopback requests (127.0.0.1 & localhost) continue to see the full Hub index
      for (const loopbackHost of [`127.0.0.1:${localHub.port}`, `localhost:${localHub.port}`]) {
        const okIndex = await request(localHub.port, "/", "GET", "127.0.0.1", { Host: loopbackHost });
        expect(okIndex.status, loopbackHost).toBe(200);
        expect(okIndex.body).toContain(shareId);
      }
    } finally {
      await localHub.close();
    }

    // 2. Explicit allowLanIndex: true opts in to showing the Hub index on non-loopback requests
    const optInHub = await createReportHubServer({ root, host: "127.0.0.1", port: 0, allowLanIndex: true });
    try {
      const allowed = await request(optInHub.port, "/", "GET", "127.0.0.1", { Host: "share.lan.example" });
      expect(allowed.status).toBe(200);
      expect(allowed.body).toContain(shareId);
    } finally {
      await optInHub.close();
    }

    // 3. When a physical LAN IPv4 exists, verify real non-loopback remoteAddress is also blocked (even with spoofed Host: 127.0.0.1)
    const lanHost = Object.entries(networkInterfaces())
      .find(([name]) => !/^(utun|tun|tap|ppp|awdl|llw|bridge|vmnet|vboxnet|docker|veth|zt|wg)/i.test(name))?.[1]
      ?.find(entry => entry && !entry.internal && entry.family === "IPv4" && !entry.address.startsWith("169.254."))?.address;
    if (!lanHost) return;

    const lanHub = await createReportHubServer({ root, host: lanHost, port: 0 });
    try {
      for (const indexPath of ["/", "/index.html", "/s/", "/s/index.html"]) {
        const blocked = await request(lanHub.port, indexPath, "GET", lanHost);
        expect(blocked.status, `lan-ip:${indexPath}`).toBe(403);
        expect(blocked.body).not.toContain(shareId);
      }
      // Spoofing Host: 127.0.0.1 over a non-loopback remoteAddress MUST still be blocked!
      const spoofed = await request(lanHub.port, "/", "GET", lanHost, { Host: `127.0.0.1:${lanHub.port}` });
      expect(spoofed.status).toBe(403);
      expect(spoofed.body).not.toContain(shareId);

      // Direct share URL on LAN remains 100% accessible
      const okShare = await request(lanHub.port, `/s/${shareId}/`, "GET", lanHost);
      expect(okShare.status).toBe(200);
      expect(okShare.body).toContain("离线首页");
    } finally {
      await lanHub.close();
    }
  });
});

describe("E2E-Alpha regressions: share HTML CSS scoping & resolveHubNodeRuntime version gate", () => {
  it("Alpha-P1-1 & P1-5 & P2-6: scopes IOS26 override to single-design share pages, preserves two-row mobile bar, hides duplicate embed badge, and fixes dark contrast", () => {
    const genericSnapshot: ExportSnapshot = {
      version: 1,
      id: "exp-generic-1",
      title: "Sprint Board Report",
      scope: "board",
      generatedAt: "2026-12-30T00:00:00.000Z",
      snapshotAt: "2026-12-30T00:00:00.000Z",
      include: { notes: true, designs: true, comments: false, spacePages: false, launches: false },
      notes: [],
      designs: [],
    };
    const genericReportHtml = renderReportIndexHtml(genericSnapshot);
    const patchedReport = patchEmbedShareIndexHtml(genericReportHtml);
    expect(patchedReport).not.toContain('id="kw-ios26-glass"');
    expect(patchedReport).not.toContain("background:#f2f2f7!important");

    const designSnapshot: ExportSnapshot = {
      version: 1,
      id: "exp-design-1",
      title: "Checkout Share",
      scope: "design",
      generatedAt: "2026-12-30T00:00:00.000Z",
      snapshotAt: "2026-12-30T00:00:00.000Z",
      include: { notes: false, designs: true, comments: false, spacePages: false, launches: false },
      notes: [],
      designs: [
        {
          key: "dsn-1",
          slug: "checkout",
          title: "Checkout Flow",
          snapshotPath: "designs/checkout",
          exportPath: "designs/checkout",
          artboards: [{ id: "main", title: "Main", file: "main.html", width: 1440 }],
        },
      ],
    };
    const shareHtml = renderDesignShareDocument(designSnapshot, designSnapshot.designs[0]!);
    expect(shareHtml).toContain("html.kw-embed .embed-crumb .share-ver-mobile-only{display:none;}");
    expect(shareHtml).toContain('html[data-theme="dark"] .decision-option.chosen .option-dot { color: var(--t-ink-fg); }');
    expect(shareHtml).toContain(".deck-hero .btn-sec { padding: 0 14px; }");

    const patchedShare = patchEmbedShareIndexHtml(shareHtml);
    expect(patchedShare).toContain('id="kw-ios26-glass"');
    expect(IOS26_LIQUID_GLASS_OVERRIDE).not.toContain("left:16px!important");
    expect(IOS26_LIQUID_GLASS_OVERRIDE).not.toContain("right:16px!important");
    expect(IOS26_LIQUID_GLASS_OVERRIDE).not.toContain("padding:5px 8px!important");
    expect(IOS26_LIQUID_GLASS_OVERRIDE).not.toMatch(/\.mobile-bar\{[^}]*border-radius:9999px!important/);

    const legacyDataViewShare = patchEmbedShareIndexHtml(
      '<!doctype html><html><head><title>Legacy</title></head><body data-view="deck">ok</body></html>',
    );
    expect(legacyDataViewShare).toContain('id="kw-ios26-glass"');
  });

  it("Alpha-P1-4: resolveHubNodeRuntime reuses standalone Node 22.13+ directly and skips outdated PATH nodes in Electron mode", async () => {
    expect(isSupportedNodeSqliteVersion("v20.11.0")).toBe(false);
    expect(isSupportedNodeSqliteVersion("v22.4.0")).toBe(false);
    expect(isSupportedNodeSqliteVersion("v22.12.0")).toBe(false);
    expect(isSupportedNodeSqliteVersion("v22.13.0")).toBe(true);
    expect(isSupportedNodeSqliteVersion("v24.0.0")).toBe(true);

    const tmpRoot = await mkdtemp(path.join(tmpdir(), "pn-node-ver-"));
    directories.push(tmpRoot);
    const oldDir = path.join(tmpRoot, "old");
    const newDir = path.join(tmpRoot, "new");
    await mkdir(oldDir, { recursive: true });
    await mkdir(newDir, { recursive: true });
    const binName = process.platform === "win32" ? "node.exe" : "node";
    const oldNode = path.join(oldDir, binName);
    const newNode = path.join(newDir, binName);
    await writeFile(oldNode, "#!/bin/sh\necho v20.11.0\n", "utf8");
    await writeFile(newNode, "#!/bin/sh\necho v22.14.0\n", "utf8");
    await chmod(oldNode, 0o755);
    await chmod(newNode, 0o755);

    // 1. Standalone Node 22.13+ process ignores outdated PATH node and reuses process.execPath directly.
    const standalone = await resolveHubNodeRuntime({ PATH: oldDir }, process.execPath, []);
    expect(standalone.command).toBe(process.execPath);
    expect(standalone.env.ELECTRON_RUN_AS_NODE).toBeUndefined();

    // 2. Electron-style execPath skips old v20.11.0 and picks v22.14.0.
    const electronWithNew = await resolveHubNodeRuntime(
      { PATH: `${oldDir}${path.delimiter}${newDir}` },
      "/Applications/Paseo.app/Contents/MacOS/Paseo",
      [],
    );
    expect(electronWithNew.command).toBe(newNode);
    expect(electronWithNew.env.ELECTRON_RUN_AS_NODE).toBeUndefined();

    // 3. Electron-style execPath with only outdated v20.11.0 falls back to execPath + ELECTRON_RUN_AS_NODE=1.
    const electronFallback = await resolveHubNodeRuntime(
      { PATH: oldDir },
      "/Applications/Paseo.app/Contents/MacOS/Paseo",
      [],
    );
    expect(electronFallback.command).toBe("/Applications/Paseo.app/Contents/MacOS/Paseo");
    expect(electronFallback.env.ELECTRON_RUN_AS_NODE).toBe("1");
  });

  it("exposes buildHash on hub health endpoint and restarts stale hub processes when buildHash diverges", async () => {
    const { root, dir } = await exportFixture();
    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0, buildHash: "build-v1-test" });
    const single = await createReportServer({ dir, host: "127.0.0.1", port: 0, buildHash: "single-v1-test" });
    try {
      expect(hub.buildHash).toBe("build-v1-test");
      expect(single.buildHash).toBe("single-v1-test");
      const hubHealth = await request(hub.port, HEALTH_PATH);
      expect(hubHealth.status).toBe(200);
      expect(JSON.parse(hubHealth.body)).toEqual({
        service: HEALTH_SERVICE,
        pid: process.pid,
        buildHash: "build-v1-test",
      });
      const singleHealth = await request(single.port, HEALTH_PATH);
      expect(singleHealth.status).toBe(200);
      expect(JSON.parse(singleHealth.body)).toEqual({
        service: HEALTH_SERVICE,
        pid: process.pid,
        buildHash: "single-v1-test",
      });

      expect(await verifyReportServer("127.0.0.1", hub.port, 800, { expectedBuildHash: "build-v1-test" })).toBe(true);
      expect(await verifyReportServer("127.0.0.1", hub.port, 800, { expectedBuildHash: "build-v2-test" })).toBe(false);
    } finally {
      await hub.close();
      await single.close();
    }

    // Spawn a real stale hub child answering with an outdated buildHash, then verify `ensureHubServer`
    // gracefully stops the stale process and spawns the new CLI bundle with the updated buildHash.
    const restartRoot = await mkdtemp(path.join(tmpdir(), "pn-hub-restart-"));
    directories.push(restartRoot);
    const staleScript = path.join(restartRoot, "stale-hub.mjs");
    const freshCli = path.join(restartRoot, "fresh-cli.mjs");
    const staleReady = path.join(restartRoot, "stale-ready.json");

    await writeFile(
      staleScript,
      [
        'import http from "node:http";',
        'import { writeFileSync } from "node:fs";',
        `const server = http.createServer((req, res) => {`,
        `  if (req.url === ${JSON.stringify(HEALTH_PATH)}) {`,
        `    res.writeHead(200, { "Content-Type": "application/json" });`,
        `    res.end(JSON.stringify({ service: ${JSON.stringify(HEALTH_SERVICE)}, pid: process.pid, buildHash: "stale-old-hash" }));`,
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        'server.listen(0, "127.0.0.1", () => {',
        "  const addr = server.address();",
        `  writeFileSync(${JSON.stringify(staleReady)}, JSON.stringify({ pid: process.pid, port: addr.port }), "utf8");`,
        "});",
        'const shutdown = () => { server.close(() => process.exit(0)); server.closeAllConnections(); };',
        'process.once("SIGTERM", shutdown);',
        'process.once("SIGINT", shutdown);',
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      freshCli,
      [
        'import http from "node:http";',
        'import { writeFileSync } from "node:fs";',
        "const args = process.argv.slice(2);",
        'const argVal = (flag) => { const idx = args.indexOf(flag); return idx >= 0 ? args[idx + 1] : undefined; };',
        'const port = Number(argVal("--port") ?? "0");',
        'const readyFile = argVal("--ready-file");',
        `const buildHash = process.env[${JSON.stringify(HUB_BUILD_HASH_ENV)}] || "missing";`,
        "const server = http.createServer((req, res) => {",
        `  if (req.url === ${JSON.stringify(HEALTH_PATH)}) {`,
        '    res.writeHead(200, { "Content-Type": "application/json" });',
        `    res.end(JSON.stringify({ service: ${JSON.stringify(HEALTH_SERVICE)}, pid: process.pid, buildHash }));`,
        "    return;",
        "  }",
        "  res.writeHead(404); res.end();",
        "});",
        'server.listen(port, "127.0.0.1", () => {',
        "  const addr = server.address();",
        '  if (readyFile) writeFileSync(readyFile, JSON.stringify({ host: "127.0.0.1", port: addr.port, pid: process.pid }), "utf8");',
        "});",
        'const shutdown = () => { server.close(() => process.exit(0)); server.closeAllConnections(); };',
        'process.once("SIGTERM", shutdown);',
        'process.once("SIGINT", shutdown);',
      ].join("\n"),
      "utf8",
    );

    const expectedFreshHash = resolveHubBuildHash(freshCli);
    expect(expectedFreshHash).toMatch(/^[a-f0-9]{16}$/);
    expect(expectedFreshHash).not.toBe("stale-old-hash");

    const staleChild = spawn(process.execPath, [staleScript], { stdio: "ignore" });
    let staleExited = false;
    staleChild.once("exit", () => { staleExited = true; });
    let freshPid: number | null = null;
    try {
      let staleInfo: { pid: number; port: number } | null = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !staleInfo) {
        const raw = await readFile(staleReady, "utf8").catch(() => null);
        if (raw) {
          try { staleInfo = JSON.parse(raw) as { pid: number; port: number }; } catch { /* retry */ }
        }
        if (!staleInfo) await sleep(30);
      }
      expect(staleInfo).not.toBeNull();
      const { pid: stalePid, port: stalePort } = staleInfo!;
      await writeReportServerState(restartRoot, {
        pid: stalePid,
        host: "127.0.0.1",
        bindHost: "127.0.0.1",
        port: stalePort,
        startedAt: new Date().toISOString(),
      });

      const restarted = await ensureHubServer({
        root: restartRoot,
        host: "127.0.0.1",
        port: stalePort,
        cliPath: freshCli,
        waitMs: 5000,
      });
      expect(restarted).toEqual({
        host: "127.0.0.1",
        bindHost: "127.0.0.1",
        port: stalePort,
        reused: false,
      });

      // Give exit event a brief tick if still propagating after port close.
      const exitDeadline = Date.now() + 2000;
      while (!staleExited && Date.now() < exitDeadline) await sleep(20);
      expect(staleExited).toBe(true);

      const freshHealth = await request(stalePort, HEALTH_PATH);
      expect(freshHealth.status).toBe(200);
      const parsedFresh = JSON.parse(freshHealth.body) as { service: string; pid: number; buildHash: string };
      freshPid = parsedFresh.pid;
      expect(parsedFresh).toEqual({
        service: HEALTH_SERVICE,
        pid: expect.any(Number),
        buildHash: expectedFreshHash,
      });
      expect(freshPid).not.toBe(stalePid);

      // Once state records the fresh pid, subsequent ensureHubServer reuses it cleanly.
      await writeReportServerState(restartRoot, {
        pid: freshPid,
        host: "127.0.0.1",
        bindHost: "127.0.0.1",
        port: stalePort,
        startedAt: new Date().toISOString(),
      });
      await expect(
        ensureHubServer({ root: restartRoot, host: "127.0.0.1", port: stalePort, cliPath: freshCli }),
      ).resolves.toMatchObject({ host: "127.0.0.1", port: stalePort, reused: true });
    } finally {
      if (!staleExited && staleChild.pid) {
        try { process.kill(staleChild.pid, "SIGTERM"); } catch { /* already gone */ }
      }
      if (freshPid && freshPid !== process.pid) {
        try { process.kill(freshPid, "SIGTERM"); } catch { /* already gone */ }
      }
    }
  });

  it("reviveServingHub verifies expectedBuildHash and triggers hot-restart when a running hub has a stale hash", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-revive-hash-"));
    directories.push(root);
    const cliFile = path.join(root, "new-notes.mjs");
    await writeFile(cliFile, "// new bundle v2\n", "utf8");
    const expectedHash = resolveHubBuildHash(cliFile);

    await upsertExportRecord(
      {
        id: "exp-revive-1",
        dir: path.join(root, "exports", "exp-revive-1"),
        title: "Revive Check",
        scope: "board",
        createdAt: "2026-12-30T00:00:00.000Z",
        snapshotAt: "2026-12-30T00:00:00.000Z",
        shareId: "c".repeat(32),
        host: "127.0.0.1",
        port: 18799,
        status: "serving",
      },
      { root },
    );

    // 1. Live hub answering with stale hash -> reviveServingHub MUST NOT reuse it and MUST call ensureHub.
    const staleHub = await createReportHubServer({ root, host: "127.0.0.1", port: 0, buildHash: "stale-hash-0000" });
    try {
      await writeReportServerState(root, {
        pid: process.pid,
        host: "127.0.0.1",
        bindHost: "127.0.0.1",
        port: staleHub.port,
        startedAt: new Date().toISOString(),
      });
      const ensureSpy = vi.fn(async () => ({ host: "127.0.0.1", bindHost: "127.0.0.1", port: staleHub.port, reused: false }));
      const revived = await reviveServingHub({ root, cliPath: cliFile, ensureHub: ensureSpy });
      expect(revived).toBe(true);
      expect(ensureSpy).toHaveBeenCalledTimes(1);
      expect(ensureSpy).toHaveBeenCalledWith(expect.objectContaining({ root, cliPath: cliFile }));
    } finally {
      await staleHub.close();
    }

    // 2. Live hub answering with matching expectedBuildHash -> reviveServingHub reuses it without invoking ensureHub.
    const freshHub = await createReportHubServer({ root, host: "127.0.0.1", port: 0, buildHash: expectedHash });
    try {
      await writeReportServerState(root, {
        pid: process.pid,
        host: "127.0.0.1",
        bindHost: "127.0.0.1",
        port: freshHub.port,
        startedAt: new Date().toISOString(),
      });
      const ensureSpy = vi.fn(async () => ({ host: "127.0.0.1", bindHost: "127.0.0.1", port: freshHub.port, reused: false }));
      const revived = await reviveServingHub({ root, cliPath: cliFile, ensureHub: ensureSpy });
      expect(revived).toBe(true);
      expect(ensureSpy).not.toHaveBeenCalled();
    } finally {
      await freshHub.close();
    }

    // 3. ensureHubServer without explicit cliPath stays hash-consistent even when process.argv[1] is not notes.mjs.
    const defaultHub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    try {
      await writeReportServerState(root, {
        pid: process.pid,
        host: "127.0.0.1",
        bindHost: "127.0.0.1",
        port: defaultHub.port,
        startedAt: new Date().toISOString(),
      });
      await expect(
        ensureHubServer({ root, host: "127.0.0.1", port: defaultHub.port }),
      ).resolves.toMatchObject({ host: "127.0.0.1", port: defaultHub.port, reused: true });
    } finally {
      await defaultHub.close();
    }
  });
});
