#!/usr/bin/env node
/**
 * One-command automated acceptance verifier (`npm run verify:acceptance`).
 * Runs:
 *   1. TypeScript typecheck
 *   2. Acceptance criteria contract & UI structure suite (AC-H1, AC-D1~D4, AC-T1~T5, AC-G1~G5, AC-U1~U4)
 *   3. Bundled CLI `notes doctor --json` smoke check against an isolated workspace
 *   4. Preview fixture build + Obscura dual-viewport (1440x900 + 390x844, dark/light) zero-overflow/zero-error gate (AC-U5)
 *   5. Code-scale telemetry report (AC-E3)
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skipVisual = process.argv.includes("--skip-visual");
const shotsIdx = process.argv.indexOf("--screenshots-dir");
const screenshotsDir = shotsIdx >= 0 && process.argv[shotsIdx + 1] ? path.resolve(process.argv[shotsIdx + 1]) : null;

function countLines(dir) {
  let total = 0;
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "generated" || entry.name.startsWith(".")) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) {
        total += readFileSync(full, "utf8").split("\n").length;
      }
    }
  };
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir);
  return total;
}

function runStep(name, cmd, args, extraEnv = {}) {
  const start = Date.now();
  console.log(`\n=== [STEP] ${name} ===`);
  const res = spawnSync(cmd, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...extraEnv } });
  const ms = Date.now() - start;
  const ok = res.status === 0;
  console.log(`--- [${ok ? "PASS" : "FAIL"}] ${name} (${(ms / 1000).toFixed(1)}s) ---`);
  return { name, ok, ms };
}

function latestMtimeMs(dirs, extraFiles = []) {
  let latest = 0;
  const generatedClientDir = path.join(root, "server", "generated");
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (full === generatedClientDir) continue;
        walk(full);
      } else if (/\.(ts|tsx|json|mjs|cjs)$/.test(entry.name)) {
        const mtime = statSync(full).mtimeMs;
        if (mtime > latest) latest = mtime;
      }
    }
  };
  for (const dir of dirs) {
    if (statSync(dir, { throwIfNoEntry: false })?.isDirectory()) walk(dir);
  }
  for (const file of extraFiles) {
    const st = statSync(file, { throwIfNoEntry: false });
    if (st?.isFile() && st.mtimeMs > latest) latest = st.mtimeMs;
  }
  return latest;
}

function runDoctorCliStep() {
  const name = "CLI Data Doctor (`notes doctor --json`)";
  const start = Date.now();
  console.log(`\n=== [STEP] ${name} ===`);
  const cliBin = path.join(root, "bin", "notes.mjs");
  const cliStat = statSync(cliBin, { throwIfNoEntry: false });
  const newestSourceMtime = latestMtimeMs(
    [path.join(root, "server"), path.join(root, "shared")],
    [path.join(root, "package.json")],
  );
  if (!cliStat?.isFile() || cliStat.mtimeMs < newestSourceMtime) {
    console.log(
      !cliStat?.isFile()
        ? "bin/notes.mjs missing; running `npm run build`..."
        : "bin/notes.mjs is older than server/ or shared/ sources; rebuilding CLI...",
    );
    const buildRes = spawnSync("npm", ["run", "build"], { cwd: root, stdio: "inherit", env: process.env });
    if (buildRes.status !== 0) {
      return { name, ok: false, ms: Date.now() - start };
    }
  }
  const isolatedHome = mkdtempSync(path.join(tmpdir(), "pn-accept-doctor-"));
  const cliEnv = { ...process.env, PASEO_HOME: isolatedHome };
  const runCli = (args) => {
    const res = spawnSync("node", [cliBin, ...args, "--json"], { cwd: root, encoding: "utf8", env: cliEnv });
    if (res.status !== 0) throw new Error(`notes ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
    return JSON.parse(res.stdout);
  };
  try {
    // Seed real multi-entity workspace so all 12 doctor invariants & entity reconcile execute against live rows.
    const proj = runCli(["project", "create", "--name", "Acceptance Fixture"]);
    const poolId = proj.project?.id ?? proj.pool?.id ?? proj.id;
    const task = runCli(["task", "create", "--title", "Acceptance Task", "--pool", poolId, "--status", "doing", "--no-bind-space"]);
    const taskId = task.task?.id ?? task.id;
    runCli(["prompt", "create", "--title", "Acceptance Prompt", "--body", "Verify doctor parity"]);
    const designDir = path.join(isolatedHome, "plugin-data", "paseo-project-notes", "designs", "dsn-acc00001", "acc-demo");
    mkdirSync(designDir, { recursive: true });
    writeFileSync(path.join(designDir, "design.json"), JSON.stringify({
      version: 1, title: "Acceptance Design", kind: "prototype",
      artboards: [{ id: "home", title: "01 Home", file: "home.html", width: 1440, height: 900 }],
    }));
    writeFileSync(path.join(designDir, "home.html"), "<!doctype html><h1>Acceptance</h1>");
    writeFileSync(
      path.join(designDir, "workflow.json"),
      JSON.stringify({
        version: 1,
        state: "approved",
        workingVersion: "v1.0",
        activeBaseline: "v1.0",
        updatedAt: "2026-06-01T00:00:00.000Z",
        decisions: [
          {
            id: "d-accgate1",
            title: "Acceptance Fixture Decision",
            options: [{ id: "opt-a", label: "Keep separated storage", recommended: true }],
            status: "resolved",
            chosenOptionId: "opt-a",
            actor: "user",
            createdAt: "2026-06-01T00:00:00.000Z",
            resolvedAt: "2026-06-01T00:00:00.000Z",
          },
        ],
        pendingChanges: [],
        baselines: [],
      }, null, 2),
      "utf8",
    );
    runCli(["link", "add", "--relation", "design_task", "--from", "dsn-acc00001/acc-demo", "--to", taskId]);
    const rec = runCli(["entity", "reconcile"]);
    const parsed = runCli(["doctor"]);
    const ok = Boolean(
      parsed
      && parsed.dbExists === true
      && parsed.passed === true
      && parsed.summary?.fail === 0
      && (parsed.checks?.length ?? 0) >= 12
      && rec.ok === true
      && rec.ftsCount >= 4
      && rec.edgeCount >= 1,
    );
    console.log(`Doctor JSON verified: dbExists=${parsed.dbExists}, passed=${parsed.passed}, checks=${parsed.checks?.length ?? 0}, reconcile fts=${rec.ftsCount} edges=${rec.edgeCount}`);
    console.log(`--- [${ok ? "PASS" : "FAIL"}] ${name} (${((Date.now() - start) / 1000).toFixed(1)}s) ---`);
    return { name, ok, ms: Date.now() - start };
  } catch (err) {
    console.error(err);
    return { name, ok: false, ms: Date.now() - start };
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}

function resolveObscuraBinary() {
  const localBin = path.join(homedir(), ".local", "bin", "obscura");
  if (existsSync(localBin)) return localBin;
  const whichRes = spawnSync("which", ["obscura"], { encoding: "utf8" });
  if (whichRes.status === 0 && whichRes.stdout.trim()) return whichRes.stdout.trim();
  return null;
}

async function stopChildProcess(proc) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      resolve();
    }, 2000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try { proc.kill("SIGTERM"); } catch { clearTimeout(timer); resolve(); }
  });
}

async function runObscuraVisualGate() {
  const name = "Obscura Dual-Viewport Visual Gate (AC-U5)";
  const start = Date.now();
  console.log(`\n=== [STEP] ${name} ===`);
  const obscuraBin = resolveObscuraBinary();
  const fontDir = path.join(homedir(), ".local", "share", "obscura-fonts");
  if (!obscuraBin) {
    console.error("Obscura binary not found (~/.local/bin/obscura or PATH). Install Obscura or pass --skip-visual explicitly.");
    console.log(`--- [FAIL] ${name} ---`);
    return { name, ok: false, ms: Date.now() - start };
  }
  const distDir = path.join(root, "preview", "dist");
  const { chromium } = createRequire(path.join(root, "package.json"))("@playwright/test");
  const files = new Map([["/", "index.html"], ["/index.html", "index.html"], ["/app.js", "app.js"]]);
  const staticServer = createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    const f = files.get(pathname);
    if (!f) { res.writeHead(404); res.end(); return; }
    const data = readFileSync(path.join(distDir, f));
    res.writeHead(200, { "Content-Type": f.endsWith(".html") ? "text/html; charset=utf-8" : "application/javascript; charset=utf-8" });
    res.end(data);
  });
  await new Promise((resolve) => staticServer.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${staticServer.address().port}`;
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const cdpPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const args = ["serve", "--port", String(cdpPort), "--allow-private-network"];
  if (existsSync(fontDir)) args.push("--font-dir", fontDir);
  const proc = spawn(obscuraBin, args, { stdio: "ignore" });
  const onSignal = () => {
    try { proc.kill("SIGTERM"); } catch {}
    staticServer.closeAllConnections?.();
    staticServer.close();
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let browser;
  try {
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        if (r.ok) { ready = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!ready) throw new Error("Obscura CDP did not become ready within 10s");
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    const views = [
      { id: "desktop-dark-detail", w: 1440, h: 900, url: `${origin}/?lang=zh-CN&theme=dark&viewport=desktop&chrome=0&view=tree&itemId=00000000-0000-4000-8000-000000000005` },
      { id: "desktop-light-designs", w: 1440, h: 900, url: `${origin}/?lang=zh-CN&theme=light&viewport=desktop&chrome=0&view=designs` },
      { id: "desktop-dark-search", w: 1440, h: 900, requireTestId: "global-entity-search-modal", requireItemPrefix: "entity-search-hit-", url: `${origin}/?lang=zh-CN&theme=dark&viewport=desktop&chrome=0&overlay=search` },
      { id: "desktop-light-graph", w: 1440, h: 900, requireTestId: "cross-tree-graph-modal", requireItemPrefix: "graph-task-", url: `${origin}/?lang=zh-CN&theme=light&viewport=desktop&chrome=0&overlay=graph` },
      { id: "phone-dark-detail", w: 390, h: 844, url: `${origin}/?lang=zh-CN&theme=dark&viewport=phone&chrome=0&view=tree&itemId=00000000-0000-4000-8000-000000000005` },
      { id: "phone-light-designs", w: 390, h: 844, url: `${origin}/?lang=zh-CN&theme=light&viewport=phone&chrome=0&view=designs` },
      { id: "phone-dark-search", w: 390, h: 844, requireTestId: "global-entity-search-modal", requireItemPrefix: "entity-search-hit-", url: `${origin}/?lang=zh-CN&theme=dark&viewport=phone&chrome=0&overlay=search` },
      { id: "phone-light-graph", w: 390, h: 844, requireTestId: "cross-tree-graph-modal", requireItemPrefix: "graph-task-", url: `${origin}/?lang=zh-CN&theme=light&viewport=phone&chrome=0&overlay=graph` },
    ];
    if (screenshotsDir) mkdirSync(screenshotsDir, { recursive: true });
    let allOk = true;
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: { width: v.w, height: v.h }, deviceScaleFactor: 2, locale: "zh-CN" });
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(String(e)));
      await page.goto(v.url, { waitUntil: "domcontentloaded" });
      if (v.requireItemPrefix) {
        await page.waitForSelector(`[data-testid^="${v.requireItemPrefix}"]`, { timeout: 15000 }).catch(() => null);
      } else {
        await page.waitForTimeout(750);
      }
      if (screenshotsDir) {
        await page.screenshot({ path: path.join(screenshotsDir, `${v.id}.png`) });
      }
      const metrics = await page.evaluate(({ requireTestId, requireItemPrefix }) => {
        const overflowX = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
        const inputs = [...document.querySelectorAll("input, textarea")];
        const smallInputs = inputs.filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          return parseFloat(getComputedStyle(el).fontSize || "16") < 16;
        }).length;
        const bodyText = document.body.innerText || "";
        const hasAuthorityRefs = bodyText.includes("参考资料") || bodyText.includes("authorityRefs");
        const hasNoteFiles = bodyText.includes("提及文件") || bodyText.includes("NoteFiles");
        const modalPresent = requireTestId ? Boolean(document.querySelector(`[data-testid="${requireTestId}"]`)) : true;
        const itemCount = requireItemPrefix ? document.querySelectorAll(`[data-testid^="${requireItemPrefix}"]`).length : 1;
        return { overflowX, smallInputs, hasAuthorityRefs, hasNoteFiles, textLen: bodyText.trim().length, modalPresent, itemCount };
      }, { requireTestId: v.requireTestId ?? null, requireItemPrefix: v.requireItemPrefix ?? null });
      const ok = pageErrors.length === 0
        && metrics.overflowX === 0
        && metrics.smallInputs === 0
        && !metrics.hasAuthorityRefs
        && !metrics.hasNoteFiles
        && metrics.textLen > 20
        && metrics.modalPresent
        && metrics.itemCount > 0;
      console.log(`  [${ok ? "PASS" : "FAIL"}] ${v.id} (${v.w}x${v.h}): overflowX=${metrics.overflowX} smallInputs=${metrics.smallInputs} modal=${metrics.modalPresent} items=${metrics.itemCount} pageErrors=${pageErrors.length}`);
      if (!ok) allOk = false;
      await ctx.close();
    }
    console.log(`--- [${allOk ? "PASS" : "FAIL"}] ${name} (${((Date.now() - start) / 1000).toFixed(1)}s) ---`);
    return { name, ok: allOk, ms: Date.now() - start };
  } catch (err) {
    console.error(err);
    console.log(`--- [FAIL] ${name} ---`);
    return { name, ok: false, ms: Date.now() - start };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await browser?.close().catch(() => undefined);
    await stopChildProcess(proc);
    staticServer.closeAllConnections?.();
    staticServer.close();
  }
}

const results = [];
results.push(runStep("TypeScript Typecheck", "npm", ["run", "typecheck"]));
results.push(
  runStep("Acceptance Criteria Contract & UI Suite", "npx", [
    "vitest",
    "run",
    "tests/acceptance-criteria.test.ts",
    "tests/acceptance-ui.test.tsx",
    "tests/design-version-tree-and-b2.test.ts",
    "tests/entity-node-projection.test.ts",
    "tests/entity-graph-ui.test.tsx",
    "tests/live-review-feedback.test.ts",
  ]),
);
results.push(runDoctorCliStep());
if (!skipVisual) {
  results.push(runStep("Preview Fixture Build", "npm", ["run", "preview:build"]));
  results.push(await runObscuraVisualGate());
}

const clientLoc = countLines(path.join(root, "client"));
const serverLoc = countLines(path.join(root, "server"));
const sharedLoc = countLines(path.join(root, "shared"));
const totalLoc = clientLoc + serverLoc + sharedLoc;

console.log("\n=== [METRICS] AC-E3 Scale Telemetry ===");
console.log(`Baseline: 144,698 LOC (client=70,660 / server=61,987 / shared=12,051)`);
console.log(`Current:  ${totalLoc.toLocaleString()} LOC (client=${clientLoc.toLocaleString()} / server=${serverLoc.toLocaleString()} / shared=${sharedLoc.toLocaleString()})`);

const failed = results.filter((r) => !r.ok);
console.log(`\n=== [VERDICT] ${failed.length === 0 ? "ALL PASSED" : `${failed.length} STEP(S) FAILED`} ===`);
for (const r of results) {
  console.log(`  [${r.ok ? "PASS" : "FAIL"}] ${r.name}`);
}
process.exit(failed.length === 0 ? 0 : 1);
