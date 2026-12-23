import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearReportServerState, createReportHubServer, createReportServer, DEFAULT_REPORT_PORT, desiredHubBindHost, ensureHubServer, findFreeReportPort,
  listShareHostCandidates, readReportServerState, readShareConfig, rebindHubForConfig, reportServerStateFile, selectReportHost, shareConfigFile,
  stopHubProcess, verifyReportServer, writeReportServerState, writeShareConfig,
} from "../server/report-server";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

function request(port: number, requestPath: string, method = "GET", host = "127.0.0.1"): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: requestPath, method }, res => {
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
    const record = { id: "exp-1", dir, title: "导出", scope: "design", createdAt: "2026-01-01T00:00:00.000Z", snapshotAt: "2026-01-01T00:00:00.000Z", shareId, host: lanHost, port: 0, status: "serving" };
    await writeFile(path.join(root, "exports.json"), JSON.stringify({ version: 1, exports: [record] }), "utf8");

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

  it("resolves share ids through exports.json and stops serving a record once it is stopped", async () => {
    const { root, dir } = await exportFixture();
    const shareId = randomBytes(16).toString("hex");
    const recordsFile = path.join(root, "exports.json");
    const record = { id: "exp-1", dir, title: "导出", scope: "design", createdAt: "2026-01-01T00:00:00.000Z", snapshotAt: "2026-01-01T00:00:00.000Z", shareId, host: "127.0.0.1", port: 0, status: "serving" };
    await writeFile(recordsFile, JSON.stringify({ version: 1, exports: [record] }), "utf8");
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

      await writeFile(recordsFile, JSON.stringify({ version: 1, exports: [{ ...record, status: "stopped" }] }), "utf8");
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
    await writeFile(reportServerStateFile(root), JSON.stringify({ pid: 999999, host: "::", port: 18788, startedAt }), "utf8");
    expect(await readReportServerState(root)).toBeNull();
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
  it("persists mode and custom origin in share-config.json and falls back to LAN on a broken file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pn-share-config-"));
    directories.push(root);
    expect(await readShareConfig(root)).toEqual({ mode: "lan" });
    expect(await writeShareConfig(root, { mode: "custom", customOrigin: " https://share.example.com " }))
      .toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    expect(shareConfigFile(root)).toBe(path.join(root, "share-config.json"));
    expect(JSON.parse(await readFile(shareConfigFile(root), "utf8")))
      .toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    expect(await readShareConfig(root)).toEqual({ mode: "custom", customOrigin: "https://share.example.com" });
    expect(await writeShareConfig(root, { mode: "local" })).toEqual({ mode: "local" });
    expect(await readShareConfig(root)).toEqual({ mode: "local" });
    expect(await writeShareConfig(root, { mode: "lan", allowAllInterfaces: true })).toEqual({ mode: "lan", allowAllInterfaces: true });
    expect(await readShareConfig(root)).toEqual({ mode: "lan", allowAllInterfaces: true });
    await writeFile(shareConfigFile(root), "{broken", "utf8");
    expect(await readShareConfig(root)).toEqual({ mode: "lan" });
    await writeFile(shareConfigFile(root), JSON.stringify({ mode: "custom", customOrigin: "has space" }), "utf8");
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
