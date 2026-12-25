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
import { AdminService } from "../server/admin-service";
import * as canvasStore from "../server/canvas/store";
import { LinkStore } from "../server/links";
import { StateReconciler } from "../server/reconciler";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { findUntranslated } from "./i18n-audit";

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

  it("keeps cleaned server modules (including server/reconciler.ts) at zero // i18n-ignore debt", async () => {
    const root = path.resolve(import.meta.dirname, "..");
    const zeroDebtFiles = [
      "server/reconciler.ts",
      "server/files.ts",
      "server/report-server.ts",
      "server/report.ts",
      "server/design-library.ts",
      "server/canvas/handlers.ts",
      "server/cli-admin.ts",
    ];
    for (const rel of zeroDebtFiles) {
      const content = await readFile(path.join(root, rel), "utf8");
      const matches = content.match(/i18n-ignore/g) ?? [];
      expect(matches, `${rel} must remain at zero i18n-ignore annotations`).toHaveLength(0);
    }
    // server/cli.ts retains at most 1 documented legacy Chinese CLI input alias guard.
    const cliContent = await readFile(path.join(root, "server/cli.ts"), "utf8");
    expect((cliContent.match(/i18n-ignore/g) ?? []).length).toBeLessThanOrEqual(1);
    expect(findUntranslated(root, [path.join(root, "server/reconciler.ts")])).toEqual([]);
  });

  it("outputs bilingual English (zero CJK) and Chinese copy in StateReconciler.onTaskCompleted", async () => {
    const runScenario = async (lang: "en" | "zh-CN") => {
      if (lang === "en") useEnglish();
      else useChinese();

      const home = await makeTemp(`pn-i18n-rec-done-${lang}-`);
      const env = { ...process.env, PASEO_HOME: home };
      const pluginData = path.join(home, "plugin-data", "paseo-project-notes");
      const boards = new BoardStore(path.join(pluginData, "boards"));
      const taxonomy = new TaxonomyStore(pluginData);
      const links = new LinkStore({ env });
      const stateBus = new WorkspaceStateBus();
      const admin = new AdminService({ env, boards, taxonomy, links, stateBus });
      const reconciler = new StateReconciler({ boards, taxonomy, links, stateBus, env, debounceMs: 0 });

      try {
        // Case 1: 1 open decision (tests singular pluralization in en)
        const d1 = await admin.createDesign({
          slug: "checkout-single",
          title: "Checkout Single",
          archetype: "ui",
          artboards: [{ id: "home", title: "Home", width: 1440 }],
          bindCurrentSpace: false,
        });
        await admin.mutateDesign({
          op: "add_decision",
          designId: d1.designId,
          id: "d-single",
          title: "Button radius",
          options: [{ id: "r12", label: "12px", recommended: true }],
        });
        await admin.transitionDesign({ designId: d1.designId, action: "submit_review" });
        const t1 = await admin.mutateTask({
          action: "create",
          title: "Ship Checkout Flow",
          status: "done",
          linkDesignIds: [d1.designId],
        });
        const actions1 = await reconciler.onTaskCompleted(t1.task!.id);
        const wf1 = await canvasStore.readWorkflow(d1.directory, "checkout-single", d1.key, env);

        // Case 2: 2 open decisions (tests plural form in en)
        const d2 = await admin.createDesign({
          slug: "checkout-plural",
          title: "Checkout Plural",
          archetype: "ui",
          artboards: [{ id: "home", title: "Home", width: 1440 }],
          bindCurrentSpace: false,
        });
        await admin.mutateDesign({
          op: "add_decision",
          designId: d2.designId,
          id: "d-plur01",
          title: "Layout density",
          options: [{ id: "compact", label: "Compact", recommended: true }],
        });
        await admin.mutateDesign({
          op: "add_decision",
          designId: d2.designId,
          id: "d-plur02",
          title: "Toast timeout",
          options: [{ id: "t3", label: "3s", recommended: true }],
        });
        await admin.transitionDesign({ designId: d2.designId, action: "submit_review" });
        const t2 = await admin.mutateTask({
          action: "create",
          title: "Ship Multi Decision Flow",
          status: "done",
          linkDesignIds: [d2.designId],
        });
        const actions2 = await reconciler.onTaskCompleted(t2.task!.id);

        // Case 3: 0 open decisions
        const d3 = await admin.createDesign({
          slug: "checkout-clean",
          title: "Checkout Clean",
          archetype: "ui",
          artboards: [{ id: "home", title: "Home", width: 1440 }],
          bindCurrentSpace: false,
        });
        await admin.transitionDesign({ designId: d3.designId, action: "submit_review" });
        const t3 = await admin.mutateTask({
          action: "create",
          title: "Ship Clean Flow",
          status: "done",
          linkDesignIds: [d3.designId],
        });
        const actions3 = await reconciler.onTaskCompleted(t3.task!.id);

        return { actions1, wf1, actions2, actions3 };
      } finally {
        boards.close();
      }
    };

    const enRes = await runScenario("en");
    expect(enRes.actions1).toHaveLength(1);
    expect(enRes.actions1[0]!.reason).toBe(
      "Linked task “Ship Checkout Flow” completed; automatically converged to delivered (and settled 1 open decision)",
    );
    expect(enRes.actions2[0]!.reason).toBe(
      "Linked task “Ship Multi Decision Flow” completed; automatically converged to delivered (and settled 2 open decisions)",
    );
    expect(enRes.actions3[0]!.reason).toBe(
      "Linked task “Ship Clean Flow” completed; automatically converged to delivered",
    );
    const enHistoryReason = enRes.wf1.stateHistory?.at(-1)?.reason ?? "";
    const enDeliverySummary = enRes.wf1.delivery?.summary ?? "";
    const enResolutionNote = enRes.wf1.decisions.find((d) => d.id === "d-single")?.resolutionNote ?? "";
    expect(enHistoryReason).toBe("Linked task “Ship Checkout Flow” completed");
    expect(enDeliverySummary).toBe("Automatically marked delivered on completion of task “Ship Checkout Flow”");
    expect(enResolutionNote).toBe("Automatically marked delivered on completion of task “Ship Checkout Flow”");
    for (const text of [
      enRes.actions1[0]!.reason,
      enRes.actions2[0]!.reason,
      enRes.actions3[0]!.reason,
      enHistoryReason,
      enDeliverySummary,
      enResolutionNote,
    ]) {
      expect(text).not.toMatch(CJK);
    }

    const zhRes = await runScenario("zh-CN");
    expect(zhRes.actions1[0]!.reason).toBe(
      "关联任务「Ship Checkout Flow」已完成，自动收敛为已落地（并收敛 1 条待拍板决策）",
    );
    expect(zhRes.actions2[0]!.reason).toBe(
      "关联任务「Ship Multi Decision Flow」已完成，自动收敛为已落地（并收敛 2 条待拍板决策）",
    );
    expect(zhRes.actions3[0]!.reason).toBe("关联任务「Ship Clean Flow」已完成，自动收敛为已落地");
    expect(zhRes.wf1.stateHistory?.at(-1)?.reason).toBe("关联任务「Ship Checkout Flow」已完成");
    expect(zhRes.wf1.delivery?.summary).toBe("随任务「Ship Checkout Flow」完成自动标记已落地");
    expect(zhRes.wf1.decisions.find((d) => d.id === "d-single")?.resolutionNote).toBe(
      "随任务「Ship Checkout Flow」完成自动标记已落地",
    );
  });

  it("outputs bilingual English (zero CJK) and Chinese copy across StateReconciler.reconcileAll and reconcileWorkspace", async () => {
    const runAllScenario = async (lang: "en" | "zh-CN") => {
      if (lang === "en") useEnglish();
      else useChinese();

      const home = await makeTemp(`pn-i18n-rec-all-${lang}-`);
      const env = { ...process.env, PASEO_HOME: home };
      const pluginData = path.join(home, "plugin-data", "paseo-project-notes");
      const boards = new BoardStore(path.join(pluginData, "boards"));
      const taxonomy = new TaxonomyStore(pluginData);
      const links = new LinkStore({ env });
      const stateBus = new WorkspaceStateBus();
      const admin = new AdminService({ env, boards, taxonomy, links, stateBus });
      const reconciler = new StateReconciler({ boards, taxonomy, links, stateBus, env, debounceMs: 0 });

      try {
        // Rule 1a: all linked tasks done + 1 open decision
        const d1a = await admin.createDesign({
          slug: "rule1-tasks",
          title: "Rule1 Tasks",
          archetype: "ui",
          artboards: [{ id: "home", title: "Home", width: 1440 }],
          bindCurrentSpace: false,
        });
        await admin.mutateDesign({
          op: "add_decision",
          designId: d1a.designId,
          id: "d-r1a01",
          title: "Pagination size",
          options: [{ id: "p20", label: "20", recommended: true }],
        });
        await admin.transitionDesign({ designId: d1a.designId, action: "submit_review" });
        await admin.mutateTask({
          action: "create",
          title: "Finalize Payment API",
          status: "done",
          linkDesignIds: [d1a.designId],
        });

        // Rule 1b: passed compare report with blank summary + 2 open decisions
        const d1b = await admin.createDesign({
          slug: "rule1-verify",
          title: "Rule1 Verify",
          archetype: "ui",
          artboards: [{ id: "home", title: "Home", width: 1440 }],
          bindCurrentSpace: false,
        });
        await admin.mutateDesign({
          op: "add_decision",
          designId: d1b.designId,
          id: "d-r1b01",
          title: "Font scale",
          options: [{ id: "m", label: "Medium", recommended: true }],
        });
        await admin.mutateDesign({
          op: "add_decision",
          designId: d1b.designId,
          id: "d-r1b02",
          title: "Badge style",
          options: [{ id: "pill", label: "Pill", recommended: true }],
        });
        await admin.transitionDesign({ designId: d1b.designId, action: "submit_review" });
        await admin.mutateDesign({
          op: "add_report",
          designId: d1b.designId,
          title: "Visual QA",
          kind: "verify",
          format: "compare",
          compare: { verdict: "pass", summary: "   ", pairs: [], checklist: [] },
        });

        // Rule 2a: approved design with open decision having recommended option
        const d2a = await admin.createDesign({
          slug: "rule2-approved",
          title: "Rule2 Approved",
          archetype: "spec",
          artboards: [{ id: "arch", title: "Arch", width: 1440 }],
          bindCurrentSpace: false,
        });
        await canvasStore.reconcileDesignWorkflow(
          d2a.directory,
          "rule2-approved",
          { targetState: "approved", actor: "user", reason: "Approved for implementation" },
          "2026-12-25T09:00:00.000Z",
          d2a.key,
          env,
        );
        await admin.mutateDesign({
          op: "add_decision",
          designId: d2a.designId,
          id: "d-r2a01",
          title: "Storage engine",
          options: [{ id: "sqlite", label: "SQLite", recommended: true }, { id: "pg", label: "PostgreSQL" }],
        });

        // Rule 2b: delivered design with open decision without recommended option
        const d2b = await admin.createDesign({
          slug: "rule2-delivered",
          title: "Rule2 Delivered",
          archetype: "spec",
          artboards: [{ id: "arch", title: "Arch", width: 1440 }],
          bindCurrentSpace: false,
        });
        await admin.transitionDesign({ designId: d2b.designId, action: "mark_delivered", summary: "v1 shipped" });
        await admin.mutateDesign({
          op: "add_decision",
          designId: d2b.designId,
          id: "d-r2b01",
          title: "Cache provider",
          options: [{ id: "redis", label: "Redis" }],
        });

        // Rule 3: approved design with linked doing task
        const d3 = await admin.createDesign({
          slug: "rule3-doing",
          title: "Rule3 Doing",
          archetype: "ui",
          artboards: [{ id: "cart", title: "Cart", width: 1440 }],
          bindCurrentSpace: false,
        });
        await canvasStore.reconcileDesignWorkflow(
          d3.directory,
          "rule3-doing",
          { targetState: "approved", actor: "user", reason: "Approved" },
          "2026-12-25T09:00:00.000Z",
          d3.key,
          env,
        );
        await admin.mutateTask({
          action: "create",
          title: "Build Cart UI",
          status: "doing",
          linkDesignIds: [d3.designId],
        });

        // Rule 4: doing task whose linked design is already delivered with commit proof
        const d4 = await admin.createDesign({
          slug: "rule4-delivered",
          title: "Rule4 Delivered",
          archetype: "ui",
          artboards: [{ id: "hdr", title: "Header", width: 1440 }],
          bindCurrentSpace: false,
        });
        await admin.transitionDesign({
          designId: d4.designId,
          action: "mark_delivered",
          commit: "abc1234",
          summary: "Header shipped",
        });
        const t4 = await admin.mutateTask({
          action: "create",
          title: "Close Out Header",
          status: "doing",
          linkDesignIds: [d4.designId],
        });

        const report = await reconciler.reconcileAll({ dryRun: false });
        const [wf1a, wf1b, wf2a, wf2b, wf3] = await Promise.all([
          canvasStore.readWorkflow(d1a.directory, "rule1-tasks", d1a.key, env),
          canvasStore.readWorkflow(d1b.directory, "rule1-verify", d1b.key, env),
          canvasStore.readWorkflow(d2a.directory, "rule2-approved", d2a.key, env),
          canvasStore.readWorkflow(d2b.directory, "rule2-delivered", d2b.key, env),
          canvasStore.readWorkflow(d3.directory, "rule3-doing", d3.key, env),
        ]);

        // Also test deterministic workspace rules (changedFiles=1, commitChanged, approved->implementing) + auto-register dryRun/applied
        const dWs = await admin.createDesign({
          slug: "ws-approved",
          title: "WS Approved",
          archetype: "ui",
          artboards: [{ id: "main", title: "Main", width: 1440 }],
          workspaceId: "wks_i18n_det",
          bindCurrentSpace: true,
        });
        await canvasStore.reconcileDesignWorkflow(
          dWs.directory,
          "ws-approved",
          { targetState: "approved", actor: "user", reason: "Approved" },
          "2026-12-25T09:00:00.000Z",
          dWs.key,
          env,
        );
        const tWs1 = await admin.mutateTask(
          { action: "create", title: "Todo One", status: "todo", bindCurrentSpace: true },
          { workspaceId: "wks_i18n_det" },
        );
        let probeCalls = 0;
        const wsReconciler = new StateReconciler({
          boards,
          taxonomy,
          links,
          stateBus,
          env,
          debounceMs: 0,
          probeGit: async () => {
            probeCalls += 1;
            return probeCalls === 1
              ? { branch: "feat/i18n", headCommit: "1111111", changedFiles: 1, changedPaths: ["a.ts"], repoName: "repo" }
              : { branch: "feat/i18n", headCommit: "2222222", changedFiles: 3, changedPaths: ["a.ts", "b.ts", "c.ts"], repoName: "repo" };
          },
          planWithLlm: async () => null,
        });
        const fakePaseo = {
          workspaces: {
            list: async () => ({
              entries: [
                { id: "wks_i18n_det", workspaceDirectory: "/tmp/repo-det", projectId: "prj_1" },
                { id: "wks_i18n_auto", workspaceDirectory: "/tmp/repo-auto", projectId: "prj_1" },
              ],
            }),
          },
          agents: { list: async () => ({ entries: [] }) },
        } as never;
        const wsRep1 = await wsReconciler.reconcileWorkspace({ workspaceId: "wks_i18n_det", paseo: fakePaseo });

        const tWs2 = await admin.mutateTask(
          { action: "create", title: "Todo Two", status: "todo", bindCurrentSpace: true },
          { workspaceId: "wks_i18n_det" },
        );
        const wsRep2 = await wsReconciler.reconcileWorkspace({ workspaceId: "wks_i18n_det", paseo: fakePaseo });

        const autoReconciler = new StateReconciler({
          boards,
          taxonomy,
          links,
          stateBus,
          env,
          debounceMs: 0,
          probeGit: async () => ({ branch: "feat/auto", headCommit: "3333333", changedFiles: 3, changedPaths: ["a.ts", "b.ts", "c.ts"], repoName: "repo" }),
          planWithLlm: async () => ({
            shouldRegisterTask: true,
            taskCreate: { title: "Auto Task", workType: "requirement", priority: "normal", summary: "Substantive changes" },
            taskUpdates: [],
            designUpdates: [],
          }),
        });
        const autoDry = await autoReconciler.reconcileWorkspace({ workspaceId: "wks_i18n_auto", paseo: fakePaseo, dryRun: true });
        const autoApplied = await autoReconciler.reconcileWorkspace({ workspaceId: "wks_i18n_auto", paseo: fakePaseo, dryRun: false });

        return {
          ids: { d1a: d1a.designId, d1b: d1b.designId, d2a: d2a.designId, d2b: d2b.designId, d3: d3.designId, t4: t4.task!.id, dWs: dWs.designId, tWs1: tWs1.task!.id, tWs2: tWs2.task!.id },
          report,
          wf1a,
          wf1b,
          wf2a,
          wf2b,
          wf3,
          wsRep1,
          wsRep2,
          autoDry,
          autoApplied,
        };
      } finally {
        boards.close();
      }
    };

    const en = await runAllScenario("en");
    const enAction = (id: string) => en.report.actions.find((a) => a.id === id)!;
    expect(enAction(en.ids.d1a).reason).toBe("All linked tasks completed (latest: “Finalize Payment API”) (also converged 1 open decision)");
    expect(enAction(en.ids.d1b).reason).toBe("Design has a passing verification report (also converged 2 open decisions)");
    expect(enAction(en.ids.d2a).reason).toBe("Design is approved; converging remaining open decisions using recommended/default options");
    expect(enAction(en.ids.d2b).reason).toBe("Design is delivered; converging remaining open decisions");
    expect(enAction(en.ids.d3).reason).toBe("Linked task “Build Cart UI” is in progress");
    expect(enAction(en.ids.t4).reason).toBe("All linked designs are verified and delivered; automatically closing task");

    expect(en.wf1a.stateHistory?.at(-1)?.reason).toBe("All linked tasks completed (latest: “Finalize Payment API”)");
    expect(en.wf1a.delivery?.summary).toBe("All linked tasks completed (latest: “Finalize Payment API”)");
    expect(en.wf1a.decisions.find((d) => d.id === "d-r1a01")?.resolutionNote).toBe("All linked tasks completed (latest: “Finalize Payment API”)");

    expect(en.wf1b.stateHistory?.at(-1)?.reason).toBe("Design has a passing verification report");
    expect(en.wf1b.delivery?.summary).toBe("Design has a passing verification report");
    expect(en.wf1b.decisions.find((d) => d.id === "d-r1b01")?.resolutionNote).toBe("Design has a passing verification report");

    expect(en.wf2a.stateHistory?.at(-1)?.reason).toBe("Design is approved; converging remaining open decisions using recommended/default options");
    expect(en.wf2a.decisions.find((d) => d.id === "d-r2a01")?.resolutionNote).toBe(
      "Design is approved; converging remaining open decisions using recommended/default options: adopted recommended option “SQLite”",
    );
    expect(en.wf2b.stateHistory?.at(-1)?.reason).toBe("Design is delivered; converging remaining open decisions");
    expect(en.wf2b.decisions.find((d) => d.id === "d-r2b01")?.resolutionNote).toBe("Design is delivered; converging remaining open decisions");
    expect(en.wf3.stateHistory?.at(-1)?.reason).toBe("Linked task “Build Cart UI” is in progress");

    expect(en.wsRep1.actions.find((a) => a.id === en.ids.tWs1)?.reason).toBe(
      "Workspace has code changes (1 file); automatically moved to in progress",
    );
    expect(en.wsRep1.actions.find((a) => a.id === en.ids.dWs)?.reason).toBe(
      "Coding started in linked workspace (1 file changed)",
    );
    expect(en.wsRep2.actions.find((a) => a.id === en.ids.tWs2)?.reason).toBe(
      "Workspace has code changes (3 files / new commit); automatically moved to in progress",
    );
    expect(en.autoDry.actions[0]?.reason).toBe(
      "Substantive engineering progress detected; would automatically create task and bind to current workspace",
    );
    expect(en.autoApplied.actions[0]?.reason).toBe(
      "Substantive engineering progress detected; automatically created task and bound to current workspace",
    );

    const allEnglishOutputs = [
      ...en.report.actions.map((a) => a.reason),
      ...en.wsRep1.actions.map((a) => a.reason),
      ...en.wsRep2.actions.map((a) => a.reason),
      ...en.autoDry.actions.map((a) => a.reason),
      ...en.autoApplied.actions.map((a) => a.reason),
      en.wf1a.stateHistory?.at(-1)?.reason ?? "",
      en.wf1a.delivery?.summary ?? "",
      en.wf1a.decisions.find((d) => d.id === "d-r1a01")?.resolutionNote ?? "",
      en.wf1b.stateHistory?.at(-1)?.reason ?? "",
      en.wf1b.delivery?.summary ?? "",
      en.wf1b.decisions.find((d) => d.id === "d-r1b01")?.resolutionNote ?? "",
      en.wf2a.stateHistory?.at(-1)?.reason ?? "",
      en.wf2a.decisions.find((d) => d.id === "d-r2a01")?.resolutionNote ?? "",
      en.wf2b.stateHistory?.at(-1)?.reason ?? "",
      en.wf2b.decisions.find((d) => d.id === "d-r2b01")?.resolutionNote ?? "",
      en.wf3.stateHistory?.at(-1)?.reason ?? "",
    ];
    for (const text of allEnglishOutputs) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(CJK);
    }

    const zh = await runAllScenario("zh-CN");
    const zhAction = (id: string) => zh.report.actions.find((a) => a.id === id)!;
    expect(zhAction(zh.ids.d1a).reason).toBe("关联任务「Finalize Payment API」已全部完成（同时收敛 1 条待拍板决策）");
    expect(zhAction(zh.ids.d1b).reason).toBe("设计稿已附通过验收的报告（同时收敛 2 条待拍板决策）");
    expect(zhAction(zh.ids.d2a).reason).toBe("设计稿已确认定稿，按推荐/默认口径收敛残留待拍板决策");
    expect(zhAction(zh.ids.d2b).reason).toBe("设计稿已落地，收敛残留待拍板决策");
    expect(zhAction(zh.ids.d3).reason).toBe("关联任务「Build Cart UI」正在施工中");
    expect(zhAction(zh.ids.t4).reason).toBe("关联设计稿已全部验收交付，自动收口任务状态");

    expect(zh.wf1a.delivery?.summary).toBe("关联任务「Finalize Payment API」已全部完成");
    expect(zh.wf1b.delivery?.summary).toBe("设计稿已附通过验收的报告");
    expect(zh.wf2a.decisions.find((d) => d.id === "d-r2a01")?.resolutionNote).toBe(
      "设计稿已确认定稿，按推荐/默认口径收敛残留待拍板决策：采纳推荐项「SQLite」",
    );
    expect(zh.wf2b.decisions.find((d) => d.id === "d-r2b01")?.resolutionNote).toBe("设计稿已落地，收敛残留待拍板决策");
    expect(zh.wf3.stateHistory?.at(-1)?.reason).toBe("关联任务「Build Cart UI」正在施工中");

    expect(zh.wsRep1.actions.find((a) => a.id === zh.ids.tWs1)?.reason).toBe(
      "工作区已有代码改动（1 个文件），自动推进为进行中",
    );
    expect(zh.wsRep1.actions.find((a) => a.id === zh.ids.dWs)?.reason).toBe(
      "关联工作区已开始编码（1 个文件变更）",
    );
    expect(zh.wsRep2.actions.find((a) => a.id === zh.ids.tWs2)?.reason).toBe(
      "工作区已有代码改动（3 个文件 / 新提交），自动推进为进行中",
    );
    expect(zh.autoDry.actions[0]?.reason).toBe("检测到实质工程推进，拟自动立项并绑定当前工作区");
    expect(zh.autoApplied.actions[0]?.reason).toBe("检测到实质工程推进，自动立项并绑定当前工作区");
  });
});
