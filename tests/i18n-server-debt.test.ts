import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import { readFilePreview } from "../server/files";
import {
  createReportHubServer,
  createReportServer,
  listShareHostCandidates,
  selectReportHost,
} from "../server/report-server";
import { buildExport, readDesignManifest, stopExport } from "../server/report";
import {
  createLibraryDesign,
  DesignLibrary,
  renameLibraryDesign,
  restoreDesignSnapshot,
} from "../server/design-library";
import { registerHandlers } from "../server/canvas/handlers";
import { approveDesign, getDesign, submitReview, syncRevisionToDev } from "../shared/canvas/rpc";
import { runCli, type CliDeps } from "../server/cli";
import { BoardStore } from "../server/store";

const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿！-｠]/;
const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function useEnglish(): void {
  bindTranslator(createTranslator("en", BUILTIN_CATALOGS.en));
}

function useChinese(): void {
  bindTranslator(createTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"]));
}

function httpGet(port: number, reqPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.once("error", reject);
    req.end();
  });
}

afterEach(async () => {
  useChinese();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("server i18n debt regression (English mode & bilingual share pages)", () => {
  it("outputs pure English errors in server/files.ts when switched to English", async () => {
    useEnglish();
    const allowed = await makeTemp("pn-i18n-files-allowed-");
    const outside = await makeTemp("pn-i18n-files-outside-");
    await writeFile(path.join(allowed, ".env"), "SECRET=1\n", "utf8");
    await writeFile(path.join(outside, "note.md"), "# Note\n", "utf8");

    const sensitiveErr = await readFilePreview(path.join(allowed, ".env"), { allowedRoots: [allowed] }).catch((e: Error) => e.message);
    expect(sensitiveErr).toMatch(/sensitive/i);
    expect(sensitiveErr).not.toMatch(CJK);

    const outsideErr = await readFilePreview(path.join(outside, "note.md"), { allowedRoots: [allowed] }).catch((e: Error) => e.message);
    expect(outsideErr).toMatch(/outside allowed roots/i);
    expect(outsideErr).not.toMatch(CJK);
  });

  it("outputs pure English NIC labels and errors in server/report-server.ts", async () => {
    useEnglish();
    const candidates = listShareHostCandidates({
      en0: [{ address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", mac: "x", internal: false, cidr: "192.168.1.20/24" }],
      utun4: [{ address: "100.64.0.10", netmask: "255.255.255.255", family: "IPv4", mac: "x", internal: false, cidr: "100.64.0.10/32" }],
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "x", internal: true, cidr: "127.0.0.1/8" }],
    } as never);
    expect(candidates.map((c) => c.label)).toEqual(["LAN en0", "Virtual utun4", "Local"]);
    for (const candidate of candidates) expect(candidate.label).not.toMatch(CJK);

    for (const fn of [
      () => selectReportHost({ host: "0.0.0.0" }),
      () => selectReportHost({ host: "::" }),
      () => selectReportHost({ host: "127.0.0.1" }),
      () => selectReportHost({ local: true, host: "10.0.0.2" }),
    ]) {
      let msg = "";
      try { fn(); } catch (err) { msg = (err as Error).message; }
      expect(msg.length).toBeGreaterThan(0);
      expect(msg).not.toMatch(CJK);
    }

    const dir = await makeTemp("pn-i18n-rs-");
    await writeFile(path.join(dir, "index.html"), "<!doctype html><h1>OK</h1>", "utf8");
    const missingDirErr = await createReportServer({ dir: path.join(dir, "nope"), host: "127.0.0.1", port: 0 }).catch((e: Error) => e.message);
    expect(missingDirErr).toMatch(/does not exist/i);
    expect(missingDirErr).not.toMatch(CJK);

    const shareIdErr = await createReportServer({ dir, host: "127.0.0.1", port: 0, shareId: "bad" }).catch((e: Error) => e.message);
    expect(shareIdErr).toMatch(/shareId/i);
    expect(shareIdErr).not.toMatch(CJK);

    const first = await createReportServer({ dir, host: "127.0.0.1", port: 0 });
    try {
      const inUseErr = await createReportServer({ dir, host: "127.0.0.1", port: first.port }).catch((e: Error) => e.message);
      expect(inUseErr).toMatch(/already in use/i);
      expect(inUseErr).not.toMatch(CJK);
    } finally {
      await first.close();
    }
  });

  it("switches Hub index language via ?lang=en / ?lang=zh-CN and defaults to currentLanguage()", async () => {
    const root = await makeTemp("pn-i18n-hub-");
    const bundle = path.join(root, "bundle");
    await mkdir(bundle, { recursive: true });
    await writeFile(path.join(bundle, "index.html"), "<!doctype html><h1>Demo</h1>", "utf8");
    const shareId = randomBytes(16).toString("hex");
    await writeFile(path.join(root, "exports.json"), JSON.stringify({
      version: 1,
      exports: [{
        id: "exp-hub-1",
        dir: bundle,
        title: "Demo Design",
        scope: "design",
        createdAt: "2026-01-01T00:00:00.000Z",
        snapshotAt: "2026-01-01T00:00:00.000Z",
        shareId,
        host: "127.0.0.1",
        port: 0,
        status: "serving",
      }],
    }), "utf8");

    const hub = await createReportHubServer({ root, host: "127.0.0.1", port: 0 });
    try {
      // Default translator is zh-CN
      const zhDefault = await httpGet(hub.port, "/");
      expect(zhDefault.status).toBe(200);
      expect(zhDefault.body).toContain('<html lang="zh-CN">');
      expect(zhDefault.body).toContain("分享中心");

      // Explicit ?lang=en overrides zh-CN
      const enOverride = await httpGet(hub.port, "/?lang=en");
      expect(enOverride.status).toBe(200);
      expect(enOverride.body).toContain('<html lang="en">');
      expect(enOverride.body).toContain("Share Hub");

      const enUnderS = await httpGet(hub.port, "/s/?lang=en");
      expect(enUnderS.status).toBe(200);
      expect(enUnderS.body).toContain('<html lang="en">');

      // Explicit ?lang=zh-CN overrides en
      useEnglish();
      const enDefault = await httpGet(hub.port, "/");
      expect(enDefault.status).toBe(200);
      expect(enDefault.body).toContain('<html lang="en">');
      expect(enDefault.body).toContain("Share Hub");

      const zhOverride = await httpGet(hub.port, "/?lang=zh-CN");
      expect(zhOverride.status).toBe(200);
      expect(zhOverride.body).toContain('<html lang="zh-CN">');
      expect(zhOverride.body).toContain("分享中心");
    } finally {
      await hub.close();
    }
  });

  it("renders English design share HTML/demo HTML and English errors in server/report.ts", async () => {
    useEnglish();
    const root = await makeTemp("pn-i18n-report-");
    const source = path.join(root, "source", "checkout");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "design.json"), JSON.stringify({
      version: 1,
      title: "Checkout Flow",
      kind: "prototype",
      artboards: [{ id: "home", title: "Home", file: "home.html", width: 1440 }],
    }), "utf8");
    await writeFile(path.join(source, "home.html"), "<!doctype html><h1>Home</h1>", "utf8");

    const built = await buildExport(
      { scope: "design", designDir: source, key: "dsn-en1", slug: "checkout", include: { notes: false, designs: true, comments: false } },
      { root, library: new DesignLibrary(path.join(root, "designs")) },
    );
    const indexHtml = await readFile(path.join(built.dir, "index.html"), "utf8");
    const demoHtml = await readFile(path.join(built.dir, "demo.html"), "utf8");
    expect(indexHtml).toContain('<html lang="en">');
    expect(demoHtml).toContain('<html lang="en">');
    expect(demoHtml).toContain("Interactive Demo");

    const missingManifestErr = await readDesignManifest(path.join(root, "empty")).catch((e: Error) => e.message);
    expect(missingManifestErr).toMatch(/missing design\.json/i);
    expect(missingManifestErr).not.toMatch(CJK);

    const stopMissingErr = await stopExport("exp-nope", { root }).catch((e: Error) => e.message);
    expect(stopMissingErr).toMatch(/not found/i);
    expect(stopMissingErr).not.toMatch(CJK);
  });

  it("outputs pure English starter HTML and errors in server/design-library.ts", async () => {
    useEnglish();
    const home = await makeTemp("pn-i18n-dl-");
    const env = { PASEO_HOME: home };

    const created = await createLibraryDesign("ws-english", "English Starter", env);
    const dir = path.join(home, "plugin-data", "paseo-project-notes", "designs", created.key, created.slug);
    const html = await readFile(path.join(dir, "index.html"), "utf8");
    const manifest = JSON.parse(await readFile(path.join(dir, "design.json"), "utf8"));
    expect(html).toContain('<html lang="en" data-dc-starter="true">');
    expect(html).not.toMatch(CJK);
    expect(manifest.stages[0].title).toBe("Initial");
    expect(manifest.artboards[0].title).toBe("Blank Artboard");

    const emptyTitleErr = await renameLibraryDesign(created.key, created.slug, "   ", env).catch((e: Error) => e.message);
    expect(emptyTitleErr).toMatch(/empty/i);
    expect(emptyTitleErr).not.toMatch(CJK);

    const badSegmentErr = await renameLibraryDesign("../bad", created.slug, "Valid", env).catch((e: Error) => e.message);
    expect(badSegmentErr).toMatch(/Invalid design library key/i);
    expect(badSegmentErr).not.toMatch(CJK);

    const missingBaselineErr = await restoreDesignSnapshot(
      { key: created.key, slug: created.slug, version: "v1.0", targetDir: dir },
      { root: path.join(home, "plugin-data", "paseo-project-notes", "designs") },
    ).catch((e: Error) => e.message);
    expect(missingBaselineErr).toMatch(/Baseline v1\.0/i);
    expect(missingBaselineErr).not.toMatch(CJK);
  });

  it("outputs pure English errors and sync messages in server/canvas/handlers.ts", async () => {
    useEnglish();
    const prevHome = process.env.PASEO_HOME;
    const home = await makeTemp("pn-i18n-canvas-");
    process.env.PASEO_HOME = home;
    try {
      const key = "note-11111111-1111-4111-8111-111111111111";
      const slug = "demo-en";
      const designDir = path.join(home, "plugin-data", "paseo-project-notes", "designs", key, slug);
      await mkdir(designDir, { recursive: true });
      await writeFile(path.join(designDir, "design.json"), JSON.stringify({
        version: 1,
        title: "English Design",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 1440 }],
      }), "utf8");
      await writeFile(path.join(designDir, "home.html"), "<!doctype html><h1>Home</h1>", "utf8");

      const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
      const sent: Array<{ text: string; source?: string }> = [];
      const paseo = {
        agents: { list: async () => ({ entries: [] }) },
        workspaces: { ref: () => { throw new Error("unexpected"); } },
      } as never;

      registerHandlers(
        { handle: (rpc: { name: string }, fn: (input: unknown, context: unknown) => Promise<unknown>) => handlers.set(rpc.name, fn) } as never,
        () => 1_700_000_000_000,
        {
          launchRecords: async () => [],
          deferredSend: {
            enqueue: async (input) => {
              sent.push({ text: input.text, source: input.source });
              return { messageId: input.messageId, agentId: input.agentId, key: "k", source: input.source ?? "", preview: "", createdAt: 1, at: 1, state: "sent", note: "" };
            },
          },
        },
      );

      const call = async (rpc: { name: string; input: { parse(v: unknown): unknown }; output: { parse(v: unknown): unknown } }, input: unknown) =>
        rpc.output.parse(await handlers.get(rpc.name)!(rpc.input.parse(input), { paseo }));

      const workspaceId = `pn:key:${key}`;
      const missingBaselineErr = await call(getDesign, { workspaceId, slug, baselineVersion: "v9.9" }).catch((e: Error) => e.message);
      expect(missingBaselineErr).toMatch(/Baseline v9\.9 not found/i);
      expect(missingBaselineErr).not.toMatch(CJK);

      await call(submitReview, { workspaceId, slug });
      await call(approveDesign, { workspaceId, slug, requestId: "req-en-approve-1" });

      const noAgentErr = await call(syncRevisionToDev, {
        workspaceId, slug, baselineVersion: "v1.0", requestId: "req-en-sync-noagent",
      }).catch((e: Error) => e.message);
      expect(noAgentErr).toMatch(/No active implementation agent/i);
      expect(noAgentErr).not.toMatch(CJK);

      await call(syncRevisionToDev, {
        workspaceId, slug, baselineVersion: "v1.0", targetAgentId: "agent-dev-1", requestId: "req-en-sync-ok",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.text).toContain("English Design");
      expect(sent[0]!.text).not.toMatch(CJK);
      expect(sent[0]!.source).toBe("Design sync");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("outputs pure English help and errors in server/cli.ts (report --help & subcommands) and cli-admin.ts", async () => {
    useEnglish();
    const root = await makeTemp("pn-i18n-cli-");
    const output: string[] = [];
    const store = new BoardStore(path.join(root, "boards"));
    const deps: CliDeps = {
      store,
      loadProjects: async () => [],
      stdout: (text) => output.push(text),
      readStdin: async () => "",
      cwd: root,
      env: { PASEO_HOME: root },
    };
    const run = async (...argv: string[]) => {
      output.length = 0;
      const code = await runCli(argv, deps);
      return { code, text: output.join("") };
    };
    try {
      const reportHelp = await run("report", "--help");
      expect(reportHelp.code).toBe(0);
      expect(reportHelp.text).toContain("Usage: notes report");
      expect(reportHelp.text).not.toMatch(CJK);

      const listEmpty = await run("report", "list");
      expect(listEmpty.text.trim()).toBe("No export records");
      expect(listEmpty.text).not.toMatch(CJK);

      for (const argv of [
        ["report", "publish"],
        ["report", "stop"],
        ["report", "nope"],
        ["report", "publish", "--dir", root, "--port", "99999"],
        ["project", "unknown-act"],
      ]) {
        const msg = await run(...argv).then(() => "").catch((e: Error) => e.message);
        expect(msg.length, argv.join(" ")).toBeGreaterThan(0);
        expect(msg, argv.join(" ")).not.toMatch(CJK);
      }

      const rootHelp = await run("--help");
      expect(rootHelp.text).toContain("Management API CLI commands");
      expect(rootHelp.text).not.toMatch(CJK);
    } finally {
      store.close();
    }
  });
});
