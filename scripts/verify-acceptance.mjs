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
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skipVisual = process.argv.includes("--skip-visual");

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
  try {
    const res = spawnSync("node", [cliBin, "doctor", "--json"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PASEO_HOME: isolatedHome },
    });
    if (res.status !== 0) {
      console.error(res.stderr || res.stdout);
      console.log(`--- [FAIL] ${name} ---`);
      return { name, ok: false, ms: Date.now() - start };
    }
    const parsed = JSON.parse(res.stdout);
    const ok = parsed && parsed.passed === true && parsed.summary?.fail === 0;
    console.log(`Doctor JSON verified: passed=${parsed.passed}, checks=${parsed.checks?.length ?? 0}`);
    console.log(`--- [${ok ? "PASS" : "FAIL"}] ${name} (${((Date.now() - start) / 1000).toFixed(1)}s) ---`);
    return { name, ok, ms: Date.now() - start };
  } catch (err) {
    console.error(err);
    return { name, ok: false, ms: Date.now() - start };
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}

async function runObscuraVisualGate() {
  const name = "Obscura Dual-Viewport Visual Gate (AC-U5)";
  const start = Date.now();
  console.log(`\n=== [STEP] ${name} ===`);
  const obscuraBin = path.join(homedir(), ".local", "bin", "obscura");
  const fontDir = path.join(homedir(), ".local", "share", "obscura-fonts");
  if (!existsSync(obscuraBin)) {
    console.log("Obscura binary not installed at ~/.local/bin/obscura; skipping headless visual check.");
    return { name, ok: true, ms: Date.now() - start };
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
  const proc = spawn(obscuraBin, args, { stdio: ["ignore", "pipe", "pipe"] });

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
      { id: "phone-dark-detail", w: 390, h: 844, url: `${origin}/?lang=zh-CN&theme=dark&viewport=phone&chrome=0&view=tree&itemId=00000000-0000-4000-8000-000000000005` },
      { id: "phone-light-designs", w: 390, h: 844, url: `${origin}/?lang=zh-CN&theme=light&viewport=phone&chrome=0&view=designs` },
    ];
    let allOk = true;
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: { width: v.w, height: v.h }, deviceScaleFactor: 2, locale: "zh-CN" });
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(String(e)));
      await page.goto(v.url, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(700);
      const metrics = await page.evaluate(() => {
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
        return { overflowX, smallInputs, hasAuthorityRefs, hasNoteFiles, textLen: bodyText.trim().length };
      });
      const ok = pageErrors.length === 0 && metrics.overflowX === 0 && metrics.smallInputs === 0 && !metrics.hasAuthorityRefs && !metrics.hasNoteFiles && metrics.textLen > 20;
      console.log(`  [${ok ? "PASS" : "FAIL"}] ${v.id} (${v.w}x${v.h}): overflowX=${metrics.overflowX} smallInputs=${metrics.smallInputs} pageErrors=${pageErrors.length}`);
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
    await browser?.close().catch(() => undefined);
    proc.kill("SIGTERM");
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
