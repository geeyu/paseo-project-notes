import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
import { runDesignQualityGate } from "../server/canvas/gate-runner";
import { designDir, designRoot } from "../server/canvas/paths";
import { designDecisionSchema } from "../shared/canvas/design";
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
    expect(missingBaselineErr).toMatch(/Official version v1\.0/i);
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
      expect(missingBaselineErr).toMatch(/Official version v9\.9 not found/i);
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

  it("keeps cleaned server modules (including server/reconciler.ts and server/canvas/*) at zero // i18n-ignore debt", async () => {
    const root = path.resolve(import.meta.dirname, "..");
    const zeroDebtFiles = [
      "server/reconciler.ts",
      "server/files.ts",
      "server/report-server.ts",
      "server/report.ts",
      "server/design-library.ts",
      "server/canvas/handlers.ts",
      "server/canvas/workflow-store.ts",
      "server/canvas/gate-runner.ts",
      "server/canvas/store.ts",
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
    expect(findUntranslated(root, [
      path.join(root, "server/reconciler.ts"),
      path.join(root, "server/canvas/workflow-store.ts"),
      path.join(root, "server/canvas/gate-runner.ts"),
      path.join(root, "server/canvas/store.ts"),
    ])).toEqual([]);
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
        await canvasStore.approveDesign(
          d2a.directory,
          "rule2-approved",
          { requestId: `i18n-approve-d2a-${lang}`, note: "Approved for implementation" },
          "2026-12-25T09:00:00.000Z",
          async () => ({ commit: "a1b2c3d4e5f6" }),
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
        await canvasStore.approveDesign(
          d3.directory,
          "rule3-doing",
          { requestId: `i18n-approve-d3-${lang}`, note: "Approved" },
          "2026-12-25T09:00:00.000Z",
          async () => ({ commit: "b2c3d4e5f6a1" }),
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
        await canvasStore.approveDesign(
          dWs.directory,
          "ws-approved",
          { requestId: `i18n-approve-dws-${lang}`, note: "Approved" },
          "2026-12-25T09:00:00.000Z",
          async () => ({ commit: "c3d4e5f6a1b2" }),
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
            if (probeCalls === 1) return { branch: "feat/i18n", headCommit: "1111111", changedFiles: 1, changedPaths: ["a.ts"], repoName: "repo" };
            if (probeCalls === 2) return { branch: "feat/i18n", headCommit: "1111111", changedFiles: 0, changedPaths: [], repoName: "repo" };
            return { branch: "feat/i18n", headCommit: "2222222", changedFiles: 3, changedPaths: ["a.ts", "b.ts", "c.ts"], repoName: "repo" };
          },
          planWithLlm: async () => null,
        });
        const fakePaseo = {
          workspaces: {
            list: async () => ({
              entries: [
                { id: "wks_i18n_det", workspaceDirectory: "/tmp/repo-det", projectId: "prj_1" },
                { id: "wks_i18n_det2", workspaceDirectory: "/tmp/repo-det2", projectId: "prj_1" },
                { id: "wks_i18n_auto", workspaceDirectory: "/tmp/repo-auto", projectId: "prj_1" },
              ],
            }),
          },
          agents: { list: async () => ({ entries: [] }) },
        } as never;
        const wsRep1 = await wsReconciler.reconcileWorkspace({ workspaceId: "wks_i18n_det", paseo: fakePaseo });

        const tWs2 = await admin.mutateTask(
          { action: "create", title: "Todo Two", status: "todo", bindCurrentSpace: true },
          { workspaceId: "wks_i18n_det2" },
        );
        // Seed initial snapshot headCommit on wks_i18n_det2, then advance to a new commit + 3 changed files.
        await wsReconciler.reconcileWorkspace({ workspaceId: "wks_i18n_det2", paseo: fakePaseo });
        const wsRep2 = await wsReconciler.reconcileWorkspace({ workspaceId: "wks_i18n_det2", paseo: fakePaseo });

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
      "Current session has code changes (1 file); automatically moved to in progress",
    );
    expect(en.wsRep1.actions.find((a) => a.id === en.ids.dWs)?.reason).toBe(
      "Coding started in linked session (1 file changed)",
    );
    expect(en.wsRep2.actions.find((a) => a.id === en.ids.tWs2)?.reason).toBe(
      "Current session has code changes (3 files / new commit); automatically moved to in progress",
    );
    expect(en.autoDry.actions).toEqual([]);
    expect(en.autoApplied.actions).toEqual([]);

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
      "当前会话已有代码改动（1 个文件），自动推进为进行中",
    );
    expect(zh.wsRep1.actions.find((a) => a.id === zh.ids.dWs)?.reason).toBe(
      "关联会话已开始编码（1 个文件变更）",
    );
    expect(zh.wsRep2.actions.find((a) => a.id === zh.ids.tWs2)?.reason).toBe(
      "当前会话已有代码改动（3 个文件 / 新提交），自动推进为进行中",
    );
    expect(zh.autoDry.actions).toEqual([]);
    expect(zh.autoApplied.actions).toEqual([]);
  });

  it("outputs bilingual English (zero CJK) and Chinese copy in server/canvas/gate-runner.ts", async () => {
    const cleanHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Clean Screen</title>
<style>
  :root {
    --color-bg-canvas: #f2f4f7;
    --color-bg-surface: #ffffff;
    --color-text-primary: #111827;
    --color-text-secondary: #4b5563;
    --color-text-muted: #5b6472;
    --color-border-subtle: #d8dee6;
    --color-accent-primary: #1d4ed8;
    --color-text-on-accent: #ffffff;
  }
  body { margin: 0; background-color: var(--color-bg-canvas); color: var(--color-text-primary); font: 15px/1.6 system-ui, sans-serif; }
  button { background-color: var(--color-accent-primary); color: var(--color-text-on-accent); border: 0; border-radius: 8px; padding: 10px 16px; transition: transform calc(180ms * var(--dc-motion-scale, 1)) ease-out; }
  button:focus-visible { outline: 2px solid var(--color-accent-primary); outline-offset: 2px; }
  @media (max-width: 820px) { body { padding: 12px; } }
  @media (prefers-reduced-motion: reduce) { * { transition-duration: 0.01ms !important; } }
</style>
</head>
<body>
  <main data-dc-id="main">
    <h1 data-dc-id="title">Checkout</h1>
    <button type="button" data-dc-id="cta">Continue</button>
  </main>
</body>
</html>`;

    const runGateSuite = async (lang: "en" | "zh-CN") => {
      if (lang === "en") useEnglish();
      else useChinese();

      const prevHome = process.env.PASEO_HOME;
      const home = await makeTemp(`pn-i18n-gate-${lang}-`);
      process.env.PASEO_HOME = home;
      try {
        const root = `pn:key:gate-${lang}`;
        await mkdir(designRoot(root), { recursive: true });
        await writeFile(path.join(designRoot(root), "canvas.json"), JSON.stringify({ version: 1 }), "utf8");

        // 1. Clean design (1 artboard) with external ui-gate enabled but no UI_GATE_HOME configured, plus attachReport
        const cleanSlug = "clean-pass";
        const cleanDir = designDir(root, cleanSlug);
        await mkdir(cleanDir, { recursive: true });
        await writeFile(path.join(cleanDir, "design.json"), JSON.stringify({
          version: 1,
          title: "Checkout Flow",
          kind: "prototype",
          archetype: "ui",
          artboards: [{ id: "home", title: "Home", file: "home.html", width: 1440 }],
        }), "utf8");
        await writeFile(path.join(cleanDir, "home.html"), cleanHtml, "utf8");

        const cleanWithExternal = await runDesignQualityGate({
          root,
          slug: cleanSlug,
          store: canvasStore,
          includeExternalUiGate: true,
          attachReport: true,
          env: {},
        });
        const cleanReport = await canvasStore.readReportContent(root, cleanSlug, "r-quality-gate");

        // 2. Clean design with includeExternalUiGate: false
        const cleanBuiltinOnly = await runDesignQualityGate({
          root,
          slug: cleanSlug,
          store: canvasStore,
          includeExternalUiGate: false,
        });

        // 3. Missing artboard + escaped CSS & escaped HTML symlinks + attachReport
        const badSlug = "broken-escape";
        const badDir = designDir(root, badSlug);
        const outsideDir = await makeTemp(`pn-i18n-gate-out-${lang}-`);
        await mkdir(badDir, { recursive: true });
        const outsideCss = path.join(outsideDir, "secret.css");
        const outsideHtml = path.join(outsideDir, "secret.html");
        await writeFile(outsideCss, "body { color: red; }", "utf8");
        await writeFile(outsideHtml, "<!doctype html><html><body><h1>Secret</h1></body></html>", "utf8");
        await symlink(outsideCss, path.join(badDir, "escape.css"));
        await symlink(outsideHtml, path.join(badDir, "escaped.html"));
        await writeFile(path.join(badDir, "design.json"), JSON.stringify({
          version: 1,
          title: "Escape Gate",
          kind: "prototype",
          archetype: "ui",
          artboards: [
            { id: "p1", title: "P1", file: "p1.html", width: 1280 },
            { id: "p2", title: "P2", file: "escaped.html", width: 1280 },
            { id: "p3", title: "P3", file: "missing.html", width: 1280 },
          ],
        }), "utf8");
        await writeFile(
          path.join(badDir, "p1.html"),
          `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="escape.css"><link rel="stylesheet" href="../traversal.css"><style>@media (max-width: 820px){body{padding:8px}}</style></head><body><main data-dc-id="m"><h1>P1</h1></main></body></html>`,
          "utf8",
        );

        const failedGate = await runDesignQualityGate({
          root,
          slug: badSlug,
          store: canvasStore,
          includeExternalUiGate: false,
          attachReport: true,
        });
        const failedReport = await canvasStore.readReportContent(root, badSlug, "r-quality-gate");

        return { cleanWithExternal, cleanReport, cleanBuiltinOnly, failedGate, failedReport };
      } finally {
        if (prevHome === undefined) delete process.env.PASEO_HOME;
        else process.env.PASEO_HOME = prevHome;
      }
    };

    const en = await runGateSuite("en");
    expect(en.cleanWithExternal.passed).toBe(true);
    expect(en.cleanWithExternal.summary).toBe("Design check passed: 1 artboard, 0 errors, 0 notices");
    expect(en.cleanWithExternal.externalUiGate.status).toBe("skipped");
    expect(en.cleanWithExternal.externalUiGate.message).toBe("Using built-in design check (AST / APCA / WCAG / OKLCH)");
    expect(en.cleanBuiltinOnly.externalUiGate.message).toBe("Ran built-in design check only (AST / APCA / OKLCH / SVG)");
    expect(en.cleanReport.meta.title).toBe("Design Check Report (Passed)");
    expect(en.cleanReport.html).toContain('<html lang="en">');
    expect(en.cleanReport.html).toContain("Checkout Flow · Design Check Report");
    expect(en.cleanReport.html).toContain("All design check items passed with 0 errors and 0 notices.");
    expect(en.cleanReport.html).toContain("Built-in");
    expect(en.cleanReport.html).not.toMatch(CJK);

    expect(en.failedGate.passed).toBe(false);
    expect(en.failedGate.summary).toMatch(/^Design check failed: \d+ error/);
    const enMissingIssue = en.failedGate.issues.find((i) => i.code === "missing-file");
    const enCssEscapeIssue = en.failedGate.issues.find((i) => i.code === "path-outside-design" && i.category === "css");
    const enHtmlEscapeIssue = en.failedGate.issues.find((i) => i.code === "path-outside-design" && i.category === "html");
    expect(enMissingIssue?.message).toBe("Artboard file not found: missing.html");
    expect(enCssEscapeIssue?.message).toContain("Path escapes design directory");
    expect(enHtmlEscapeIssue?.message).toBe("Path escapes design directory (symlinks and parent traversal are forbidden): escaped.html");
    expect(en.failedReport.meta.title).toMatch(/^Design Check Report \(\d+ error/);
    expect(en.failedReport.html).toContain('<html lang="en">');
    expect(en.failedReport.html).toContain(">Failed<");
    expect(en.failedReport.html).not.toMatch(CJK);
    for (const text of [
      en.cleanWithExternal.summary,
      en.cleanWithExternal.externalUiGate.message,
      en.cleanBuiltinOnly.externalUiGate.message,
      en.cleanReport.meta.title,
      en.failedGate.summary,
      en.failedReport.meta.title,
      ...en.failedGate.issues.map((i) => i.message),
    ]) {
      expect(text).not.toMatch(CJK);
    }

    const zh = await runGateSuite("zh-CN");
    expect(zh.cleanWithExternal.passed).toBe(true);
    expect(zh.cleanWithExternal.summary).toBe("设计体检通过：1 张画板 0 错误 0 提醒");
    expect(zh.cleanWithExternal.externalUiGate.message).toBe("已使用画布内置设计体检（AST / APCA / WCAG / OKLCH）");
    expect(zh.cleanBuiltinOnly.externalUiGate.message).toBe("仅运行画布内置设计体检（AST / APCA / OKLCH / SVG）");
    expect(zh.cleanReport.meta.title).toBe("设计体检报告（通过）");
    expect(zh.cleanReport.html).toContain('<html lang="zh-CN">');
    expect(zh.cleanReport.html).toContain("设计体检报告");
    expect(zh.cleanReport.html).toContain("内置模式");
    expect(zh.failedGate.summary).toMatch(/^设计体检未通过：\d+ 个错误，\d+ 条提醒$/);
    expect(zh.failedGate.issues.find((i) => i.code === "missing-file")?.message).toBe("找不到画板文件：missing.html");
    expect(zh.failedGate.issues.find((i) => i.code === "path-outside-design" && i.category === "html")?.message).toBe(
      "文件越界（禁止符号链接或目录穿越）：escaped.html",
    );
    expect(zh.failedReport.meta.title).toMatch(/^设计体检报告（\d+ 错误）$/);
  });

  it("outputs bilingual English (zero CJK) and Chinese errors and audit reasons in server/canvas/workflow-store.ts", async () => {
    const runWorkflowSuite = async (lang: "en" | "zh-CN") => {
      if (lang === "en") useEnglish();
      else useChinese();

      const home = await makeTemp(`pn-i18n-wf-${lang}-`);
      const env = { PASEO_HOME: home };
      const root = `pn:key:wf-${lang}`;
      const base = designRoot(root, undefined, env);
      await mkdir(base, { recursive: true });
      await writeFile(path.join(base, "canvas.json"), JSON.stringify({ version: 1 }), "utf8");

      const catchMsg = async (fn: () => Promise<unknown>): Promise<string> =>
        fn().then(() => "").catch((e: Error) => e.message);

      // Empty design (no artboards)
      const emptyDir = designDir(root, "empty", undefined, env);
      await mkdir(emptyDir, { recursive: true });
      await writeFile(path.join(emptyDir, "design.json"), JSON.stringify({
        version: 1,
        title: "Empty Design",
        kind: "prototype",
        artboards: [],
      }), "utf8");

      const noArtboardsSubmit = await catchMsg(() => canvasStore.submitReview(root, "empty", "2026-12-25T09:00:00.000Z", undefined, env));
      const noArtboardsApprove = await catchMsg(() =>
        canvasStore.approveDesign(root, "empty", { requestId: "req-empty" }, "2026-12-25T09:00:00.000Z", async () => ({ commit: "abc" }), undefined, env),
      );

      // Regular design with 1 artboard
      const slug = "checkout";
      const dir = designDir(root, slug, undefined, env);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "design.json"), JSON.stringify({
        version: 1,
        title: "Checkout",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 1440 }],
      }), "utf8");
      await writeFile(path.join(dir, "home.html"), "<!doctype html><h1>Home</h1>", "utf8");

      const noBaselineStart = await catchMsg(() => canvasStore.startRevision(root, slug, undefined, "2026-12-25T09:00:00.000Z", undefined, env));
      const discardInvalid = await catchMsg(() =>
        canvasStore.discardRevision(root, slug, {}, "2026-12-25T09:00:00.000Z", async () => {}, undefined, env),
      );
      const decisionNotFound = await catchMsg(() =>
        canvasStore.resolveDecision(root, slug, { decisionId: "d-missing" }, "2026-12-25T09:00:00.000Z", undefined, env),
      );
      const undoNone = await catchMsg(() => canvasStore.undoLastReconcile(root, slug, {}, "2026-12-25T09:00:00.000Z", undefined, env));
      const recordChangeInvalid = await catchMsg(() =>
        canvasStore.recordRevisionChange(root, slug, { kind: "modified", summary: "Tweaked layout" }, "2026-12-25T09:00:00.000Z", undefined, env),
      );
      const nonOpenDecision = await catchMsg(() =>
        canvasStore.addDecision(
          root,
          slug,
          designDecisionSchema.parse({
            id: "d-closed",
            title: "Already closed",
            blocking: false,
            options: [{ id: "a", label: "A" }],
            status: "resolved",
            createdAt: "2026-12-25T09:00:00.000Z",
          }),
          "2026-12-25T09:00:00.000Z",
          undefined,
          env,
        ),
      );

      // Register two open blocking decisions
      await canvasStore.addDecision(
        root,
        slug,
        designDecisionSchema.parse({
          id: "d-blk01",
          title: "Primary color",
          blocking: true,
          options: [{ id: "blue", label: "Blue", recommended: true }],
          status: "open",
          createdAt: "2026-12-25T09:00:00.000Z",
        }),
        "2026-12-25T09:00:00.000Z",
        undefined,
        env,
      );
      await canvasStore.addDecision(
        root,
        slug,
        designDecisionSchema.parse({
          id: "d-blk02",
          title: "Density",
          blocking: true,
          options: [{ id: "cozy", label: "Cozy", recommended: true }],
          status: "open",
          createdAt: "2026-12-25T09:00:00.000Z",
        }),
        "2026-12-25T09:00:00.000Z",
        undefined,
        env,
      );

      const blockingErr = await catchMsg(() =>
        canvasStore.approveDesign(root, slug, { requestId: "req-block" }, "2026-12-25T09:01:00.000Z", async () => ({ commit: "abc1234" }), undefined, env),
      );

      // Approve with recommended defaults
      const approved = await canvasStore.approveDesign(
        root,
        slug,
        { requestId: "req-ok-1", acceptRecommendedDefaults: true },
        "2026-12-25T09:02:00.000Z",
        async () => ({ commit: "abc1234" }),
        undefined,
        env,
      );
      const adoptedNote = approved.workflow.decisions.find((d) => d.id === "d-blk01")?.resolutionNote ?? "";
      const approveReason = approved.workflow.stateHistory?.at(-1)?.reason ?? "";

      const alreadyApprovedErr = await catchMsg(() =>
        canvasStore.approveDesign(root, slug, { requestId: "req-ok-2" }, "2026-12-25T09:03:00.000Z", async () => ({ commit: "def5678" }), undefined, env),
      );
      const baselineMissingErr = await catchMsg(() =>
        canvasStore.markRevisionSynced(root, slug, { baselineVersion: "v9.9", agentId: "a1", requestId: "req-sync" }, "2026-12-25T09:03:00.000Z", undefined, env),
      );

      // User resolves a decision; agent cannot overwrite it
      await canvasStore.addDecision(
        root,
        slug,
        designDecisionSchema.parse({
          id: "d-user",
          title: "Footer links",
          blocking: false,
          options: [{ id: "compact", label: "Compact" }],
          status: "open",
          createdAt: "2026-12-25T09:04:00.000Z",
        }),
        "2026-12-25T09:04:00.000Z",
        undefined,
        env,
      );
      await canvasStore.resolveDecision(root, slug, { decisionId: "d-user", chosenOptionId: "compact" }, "2026-12-25T09:04:10.000Z", undefined, env);
      const overwriteResolvedErr = await catchMsg(() =>
        canvasStore.convergeDecision(
          root,
          slug,
          { decisionId: "d-user", status: "converged", resolutionNote: "auto", actor: "reconciler" },
          "2026-12-25T09:04:20.000Z",
          undefined,
          env,
        ),
      );

      // Reconciler advances approved -> delivered, then undoLastReconcile restores approved
      await canvasStore.reconcileDesignWorkflow(
        root,
        slug,
        { targetState: "delivered", actor: "reconciler", reason: "Auto delivered" },
        "2026-12-25T09:05:00.000Z",
        undefined,
        env,
      );
      const undone = await canvasStore.undoLastReconcile(root, slug, {}, "2026-12-25T09:06:00.000Z", undefined, env);
      const undoReason = undone.workflow.stateHistory?.at(-1)?.reason ?? "";

      // Start revision with default reason
      const revWf = await canvasStore.startRevision(root, slug, undefined, "2026-12-25T09:07:00.000Z", undefined, env);
      const revReason = revWf.stateHistory?.at(-1)?.reason ?? "";

      return {
        noArtboardsSubmit,
        noArtboardsApprove,
        noBaselineStart,
        discardInvalid,
        decisionNotFound,
        undoNone,
        recordChangeInvalid,
        nonOpenDecision,
        blockingErr,
        adoptedNote,
        approveReason,
        alreadyApprovedErr,
        baselineMissingErr,
        overwriteResolvedErr,
        undoReason,
        revReason,
      };
    };

    const en = await runWorkflowSuite("en");
    expect(en.noArtboardsSubmit).toBe("NO_ARTBOARDS: A design needs at least one artboard before submitting for review");
    expect(en.noArtboardsApprove).toBe("NO_ARTBOARDS: A design needs at least one artboard before approval");
    expect(en.noBaselineStart).toBe("NO_BASELINE: Cannot start a revision before an official version is locked");
    expect(en.discardInvalid).toBe("INVALID_STATE: No active revision to discard in state drafting");
    expect(en.decisionNotFound).toBe("DECISION_NOT_FOUND: Decision d-missing not found");
    expect(en.undoNone).toBe("INVALID_STATE: No automatic state transition to undo");
    expect(en.recordChangeInvalid).toBe("INVALID_STATE: Can only record revision changes while revising; current state is drafting");
    expect(en.nonOpenDecision).toBe("INVALID_DECISION_STATE: Agents can only register open decisions");
    expect(en.blockingErr).toBe("BLOCKING_DECISIONS_OPEN: Open blocking decisions must be resolved first: d-blk01 (Primary color), d-blk02 (Density)");
    expect(en.adoptedNote).toBe("Adopted recommended option");
    expect(en.approveReason).toBe("Locked official version v1.0");
    expect(en.alreadyApprovedErr).toBe("INVALID_STATE: Design is already approved and cannot be approved again");
    expect(en.baselineMissingErr).toBe("BASELINE_NOT_FOUND: Official version v9.9 not found");
    expect(en.overwriteResolvedErr).toBe("DECISION_RESOLVED: Decision d-user was already resolved by the user and cannot be overwritten");
    expect(en.undoReason).toBe("Undid automatic transition (approved → delivered)");
    expect(en.revReason).toBe("Started new revision");
    for (const text of Object.values(en)) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(CJK);
    }

    const zh = await runWorkflowSuite("zh-CN");
    expect(zh.noArtboardsSubmit).toBe("NO_ARTBOARDS: 设计稿至少需要一张画板才能提交待确认");
    expect(zh.blockingErr).toBe("BLOCKING_DECISIONS_OPEN: 存在未拍板的阻塞决策：d-blk01（Primary color）、d-blk02（Density）");
    expect(zh.decisionNotFound).toBe("DECISION_NOT_FOUND: 没有决策 d-missing");
    expect(zh.undoNone).toBe("INVALID_STATE: 没有可撤回的自动状态推进记录");
    expect(zh.undoReason).toBe("撤回自动推进（approved → delivered）");
    expect(zh.approveReason).toBe("锁定正式版 v1.0");
    expect(zh.revReason).toBe("发起新修订");
  });

  it("outputs bilingual English (zero CJK) and Chinese report errors in server/canvas/store.ts", async () => {
    const runStoreReportSuite = async (lang: "en" | "zh-CN") => {
      if (lang === "en") useEnglish();
      else useChinese();

      const home = await makeTemp(`pn-i18n-store-${lang}-`);
      const env = { PASEO_HOME: home };
      const root = `pn:key:store-${lang}`;
      const slug = "reports-check";
      const dir = designDir(root, slug, undefined, env);
      await mkdir(path.join(dir, "reports"), { recursive: true });
      await writeFile(path.join(designRoot(root, undefined, env), "canvas.json"), JSON.stringify({ version: 1 }), "utf8");
      await writeFile(path.join(dir, "design.json"), JSON.stringify({
        version: 1,
        title: "Reports Check",
        kind: "prototype",
        artboards: [{ id: "home", title: "Home", file: "home.html", width: 1440 }],
      }), "utf8");
      await writeFile(path.join(dir, "home.html"), "<!doctype html><h1>Home</h1>", "utf8");

      const catchMsg = async (fn: () => Promise<unknown>): Promise<string> =>
        fn().then(() => "").catch((e: Error) => e.message);

      const badName = await catchMsg(() =>
        canvasStore.addReport(root, slug, {
          id: "r-bad",
          title: "Bad",
          kind: "verify",
          format: "markdown",
          fileName: "../escape.md",
          content: "# x",
        }, "2026-12-25T09:00:00.000Z", undefined, env),
      );
      const extMismatch = await catchMsg(() =>
        canvasStore.addReport(root, slug, {
          id: "r-ext",
          title: "Ext",
          kind: "verify",
          format: "markdown",
          fileName: "r-ext.html",
          content: "# x",
        }, "2026-12-25T09:00:00.000Z", undefined, env),
      );
      const notFound = await catchMsg(() => canvasStore.readReportContent(root, slug, "r-nope", undefined, env));

      // Seed reports.json entries to trigger invalid path, missing file, symlink escape, invalid JSON, and schema error
      const outside = await makeTemp(`pn-i18n-store-out-${lang}-`);
      const secret = path.join(outside, "secret.md");
      await writeFile(secret, "top-secret", "utf8");
      await symlink(secret, path.join(dir, "reports", "escape.md"));
      await writeFile(path.join(dir, "reports", "bad.json"), "{not-json", "utf8");
      await writeFile(path.join(dir, "reports", "bad-schema.json"), JSON.stringify({ verdict: "unknown" }), "utf8");
      await writeFile(path.join(dir, "reports.json"), JSON.stringify({
        version: 1,
        reports: [
          { id: "r-trav01", title: "Trav", kind: "verify", format: "markdown", file: "reports/a..b.md", createdBy: "agent", createdAt: "2026-12-25T09:00:00.000Z", updatedAt: "2026-12-25T09:00:00.000Z" },
          { id: "r-miss01", title: "Miss", kind: "verify", format: "markdown", file: "reports/missing.md", createdBy: "agent", createdAt: "2026-12-25T09:00:00.000Z", updatedAt: "2026-12-25T09:00:00.000Z" },
          { id: "r-sym001", title: "Sym", kind: "verify", format: "markdown", file: "reports/escape.md", createdBy: "agent", createdAt: "2026-12-25T09:00:00.000Z", updatedAt: "2026-12-25T09:00:00.000Z" },
          { id: "r-json01", title: "Json", kind: "verify", format: "compare", file: "reports/bad.json", createdBy: "agent", createdAt: "2026-12-25T09:00:00.000Z", updatedAt: "2026-12-25T09:00:00.000Z" },
          { id: "r-schema1", title: "Schema", kind: "verify", format: "compare", file: "reports/bad-schema.json", createdBy: "agent", createdAt: "2026-12-25T09:00:00.000Z", updatedAt: "2026-12-25T09:00:00.000Z" },
        ],
      }), "utf8");

      const invalidPath = await catchMsg(() => canvasStore.readReportContent(root, slug, "r-trav01", undefined, env));
      const missingFile = await catchMsg(() => canvasStore.readReportContent(root, slug, "r-miss01", undefined, env));
      const symlinkEscape = await catchMsg(() => canvasStore.readReportContent(root, slug, "r-sym001", undefined, env));
      const invalidJson = await catchMsg(() => canvasStore.readReportContent(root, slug, "r-json01", undefined, env));
      const invalidSchema = await catchMsg(() => canvasStore.readReportContent(root, slug, "r-schema1", undefined, env));

      return { badName, extMismatch, notFound, invalidPath, missingFile, symlinkEscape, invalidJson, invalidSchema };
    };

    const en = await runStoreReportSuite("en");
    expect(en.badName).toBe("INVALID_REPORT_FILE: Invalid report filename: ../escape.md");
    expect(en.extMismatch).toBe("INVALID_REPORT_FILE: Report format markdown requires a .md file");
    expect(en.notFound).toBe("REPORT_NOT_FOUND: Report r-nope not found");
    expect(en.invalidPath).toBe("INVALID_REPORT_FILE: Invalid report path: reports/a..b.md");
    expect(en.missingFile).toBe("REPORT_FILE_MISSING: Report file is missing: reports/missing.md");
    expect(en.symlinkEscape).toBe("INVALID_REPORT_FILE: Report path is outside the reports directory: reports/escape.md");
    expect(en.invalidJson).toBe("INVALID_REPORT_CONTENT: Report r-json01 is not valid JSON");
    expect(en.invalidSchema).toMatch(/^INVALID_REPORT_CONTENT: Report r-schema1:/);
    for (const text of Object.values(en)) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(CJK);
    }

    const zh = await runStoreReportSuite("zh-CN");
    expect(zh.badName).toBe("INVALID_REPORT_FILE: 报告文件名不合法：../escape.md");
    expect(zh.extMismatch).toBe("INVALID_REPORT_FILE: format markdown 需要 .md 文件");
    expect(zh.notFound).toBe("REPORT_NOT_FOUND: 没有报告 r-nope");
    expect(zh.invalidPath).toBe("INVALID_REPORT_FILE: 报告路径不合法：reports/a..b.md");
    expect(zh.missingFile).toBe("REPORT_FILE_MISSING: 报告文件缺失：reports/missing.md");
    expect(zh.symlinkEscape).toBe("INVALID_REPORT_FILE: 报告路径越界：reports/escape.md");
    expect(zh.invalidJson).toBe("INVALID_REPORT_CONTENT: 报告 r-json01 不是有效 JSON");
    expect(zh.invalidSchema).toMatch(/^INVALID_REPORT_CONTENT: 报告 r-schema1:/);
  });
});
