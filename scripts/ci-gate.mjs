#!/usr/bin/env node
/**
 * Unified CI & release quality gate (`npm run verify:ci`).
 *
 * Enforces every v0.25 + v0.26 architectural, security, bundle, quality, and visual budget:
 *   1. TypeScript typecheck (`tsc --noEmit`)
 *   2. Server & cold sidecar build (`bin/notes.mjs`, `bin/cold-check.mjs`, `bin/cold-export.mjs`)
 *      + `index.server.ts <= 3.20 MiB`, 0 cold deps in `index.server.ts`, 0 `@getpaseo/*` in CLI/cold bundles
 *   3. Client chunks build + per-chunk byte budgets (every entry in `client-chunks.json` + resident `index.client.tsx`)
 *      + cross-chunk duplicate waste `<= 160 KiB`
 *   4. RN-Web DOM leak AST audit across ALL `client/**\/*.tsx`
 *   5. Full Vitest suite (FTS5 P95 < 30ms, backlink parity, live mobile review < 1s, i18n hard gates)
 *   6. Cold `bin/cold-check.mjs` `design_check` positive + negative fixture gate
 *   7. Seeded CLI `notes entity reconcile --json` + `notes doctor --json` full 12-check parity gate
 *   8. Obscura dual-viewport visual gate (1440x900 & 390x844, dark & light, asserting mounted & populated Search/Graph modals)
 *
 * Flags:
 *   --skip-visual             Explicitly skip headless Obscura visual checks (e.g. GitHub Actions without Obscura)
 *   --skip-tests              Skip `npm test` (useful when re-running bundle/visual gates only)
 *   --screenshots-dir <path>  Save PNG screenshots for every Obscura view for visual inspection
 */
import { build } from "esbuild";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import {
  CANVAS_SHARED_CONSUMERS,
  createPnCoreExternalPlugin,
  HOST_EXTERNALS,
  PN_CANVAS_SHARED_MANIFEST,
  PN_CORE_MANIFEST,
} from "./build-client-chunks.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const skipVisual = argv.includes("--skip-visual");
const skipTests = argv.includes("--skip-tests");
const shotsIdx = argv.indexOf("--screenshots-dir");
const screenshotsDir = shotsIdx >= 0 && argv[shotsIdx + 1] ? path.resolve(argv[shotsIdx + 1]) : null;

const MAX_SERVER_BYTES = 3_355_443; // 3.20 MiB
const MAX_BOOT_CLIENT_BYTES = 340_000;
const MAX_DUPLICATE_WASTE_BYTES = 163_840; // 160 KiB
const COLD_FORBIDDEN_PACKAGES = [
  "parse5",
  "css-tree",
  "culori",
  "apca-w3",
  "svg-pathdata",
  "transformation-matrix",
  "marked",
  "fflate",
  "hono",
  "@hono/node-server",
];
const CHUNK_BYTE_BUDGETS = {
  ui: 280_000,
  gallery: 135_000,
  spaces: 60_000,
  "board-tools": 115_000,
  "entity-graph": 120_000,
  cockpit: 110_000,
  dialogs: 300_000,
  "canvas-shared": 175_000,
  "design-desktop": 280_000,
  "design-desktop-modes": 115_000,
  "design-mobile": 240_000,
  canvas: 120_000,
  prompt: 85_000,
  quick: 10_000,
  "iframe-desktop": 55_000,
  "iframe-preview": 50_000,
};
const RAW_HTML_TAGS = new Set([
  "div", "span", "button", "input", "textarea", "select", "form",
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "table", "a",
]);

function runCmdStep(name, cmd, args) {
  const start = Date.now();
  console.log(`\n=== [GATE] ${name} ===`);
  const res = spawnSync(cmd, args, { cwd: root, stdio: "inherit", env: process.env });
  const ok = res.status === 0;
  const ms = Date.now() - start;
  console.log(`--- [${ok ? "PASS" : "FAIL"}] ${name} (${(ms / 1000).toFixed(1)}s) ---`);
  return { name, ok, ms };
}

async function runFnStep(name, fn) {
  const start = Date.now();
  console.log(`\n=== [GATE] ${name} ===`);
  try {
    const detail = await fn();
    const ms = Date.now() - start;
    if (detail) console.log(detail);
    console.log(`--- [PASS] ${name} (${(ms / 1000).toFixed(1)}s) ---`);
    return { name, ok: true, ms };
  } catch (err) {
    const ms = Date.now() - start;
    console.error(err instanceof Error ? err.message : String(err));
    console.log(`--- [FAIL] ${name} (${(ms / 1000).toFixed(1)}s) ---`);
    return { name, ok: false, ms };
  }
}

async function checkServerAndColdBudgets() {
  for (const rel of ["bin/notes.mjs", "bin/cold-check.mjs", "bin/cold-export.mjs"]) {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) throw new Error(`Missing built bundle: ${rel}`);
    const content = readFileSync(abs, "utf8");
    if (content.includes("@getpaseo/")) {
      throw new Error(`Forbidden @getpaseo/* runtime import found in ${rel}`);
    }
  }

  const res = await build({
    absWorkingDir: root,
    entryPoints: ["index.server.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    external: ["@getpaseo/plugin", "@getpaseo/plugin/*", "sharp"],
    write: false,
    metafile: true,
    logLevel: "silent",
  });

  const bytes = res.outputFiles[0]?.contents.byteLength ?? 0;
  if (bytes > MAX_SERVER_BYTES) {
    throw new Error(`index.server.ts bundle (${(bytes / 1048576).toFixed(2)} MiB) exceeds 3.20 MiB budget`);
  }

  const inputs = Object.keys(res.metafile.inputs);
  const leaked = COLD_FORBIDDEN_PACKAGES.filter((pkg) =>
    inputs.some((input) => input.includes(`node_modules/${pkg}/`)),
  );
  if (leaked.length > 0) {
    throw new Error(`Cold dependencies statically bundled into index.server.ts: ${leaked.join(", ")}`);
  }

  return `index.server.ts=${(bytes / 1048576).toFixed(2)} MiB (<= 3.20 MiB), coldDeps=0, cli/cold @getpaseo/*=0`;
}

async function checkClientBudgetsAndDuplicates() {
  const chunks = JSON.parse(readFileSync(path.join(root, "client-chunks.json"), "utf8"));
  const declaredChunkNames = new Set([...chunks.map((c) => c.name), "iframe-desktop", "iframe-preview"]);
  for (const name of declaredChunkNames) {
    if (typeof CHUNK_BYTE_BUDGETS[name] !== "number") {
      throw new Error(`Chunk "${name}" in client-chunks.json is missing a byte budget in scripts/ci-gate.mjs`);
    }
  }

  const summary = [];
  for (const name of declaredChunkNames) {
    const txtPath = path.join(root, "server", "generated", `${name}-chunk.txt`);
    if (!existsSync(txtPath)) throw new Error(`Missing generated chunk: ${txtPath}`);
    const bytes = statSync(txtPath).size;
    const budget = CHUNK_BYTE_BUDGETS[name];
    if (bytes > budget) {
      throw new Error(`Chunk "${name}" (${bytes} bytes) exceeds budget (${budget} bytes)`);
    }
    summary.push(`${name}=${(bytes / 1000).toFixed(1)}KB`);
  }

  // Enforce resident boot entry bundle size (`index.client.tsx`)
  const bootRes = await build({
    absWorkingDir: root,
    entryPoints: ["index.client.tsx"],
    bundle: true,
    write: false,
    minify: true,
    format: "cjs",
    platform: "neutral",
    mainFields: ["module", "main"],
    target: ["es2020"],
    supported: { "async-await": false },
    jsx: "automatic",
    charset: "utf8",
    external: HOST_EXTERNALS,
    logLevel: "silent",
  });
  const bootBytes = bootRes.outputFiles[0]?.contents.byteLength ?? 0;
  if (bootBytes > MAX_BOOT_CLIENT_BYTES) {
    throw new Error(`Resident index.client.tsx (${bootBytes} bytes) exceeds budget (${MAX_BOOT_CLIENT_BYTES} bytes)`);
  }

  // Compute cross-chunk true duplicate waste across lazy CJS chunks (excluding locales & chunk entry files).
  const modStats = new Map();
  for (const chunk of chunks) {
    const plugins = [
      createPnCoreExternalPlugin(root, PN_CORE_MANIFEST),
      ...(CANVAS_SHARED_CONSUMERS.has(chunk.name)
        ? [createPnCoreExternalPlugin(root, PN_CANVAS_SHARED_MANIFEST)]
        : []),
    ];
    const result = await build({
      absWorkingDir: root,
      entryPoints: [chunk.entry],
      bundle: true,
      write: false,
      format: "cjs",
      platform: "neutral",
      mainFields: ["module", "main"],
      target: ["es2020"],
      supported: { "async-await": false },
      jsx: "automatic",
      charset: "utf8",
      external: HOST_EXTERNALS,
      plugins,
      metafile: true,
      logLevel: "silent",
    });
    const out = Object.values(result.metafile.outputs)[0];
    if (!out) continue;
    for (const [input, info] of Object.entries(out.inputs)) {
      if (input === chunk.entry || input.endsWith(".json") || input.includes("full-translations.ts")) continue;
      const cur = modStats.get(input) ?? { count: 0, maxBytes: 0, totalBytes: 0 };
      cur.count += 1;
      cur.totalBytes += info.bytesInOutput;
      if (info.bytesInOutput > cur.maxBytes) cur.maxBytes = info.bytesInOutput;
      modStats.set(input, cur);
    }
  }
  let duplicateWaste = 0;
  for (const stat of modStats.values()) {
    if (stat.count > 1) duplicateWaste += stat.totalBytes - stat.maxBytes;
  }
  if (duplicateWaste > MAX_DUPLICATE_WASTE_BYTES) {
    throw new Error(
      `Cross-chunk duplicate waste (${(duplicateWaste / 1024).toFixed(1)} KiB) exceeds ${(MAX_DUPLICATE_WASTE_BYTES / 1024).toFixed(0)} KiB budget`,
    );
  }
  return `All ${declaredChunkNames.size} chunks + boot (${(bootBytes / 1000).toFixed(1)}KB) within budget; cross-chunk duplicate waste=${(duplicateWaste / 1024).toFixed(1)} KiB (<= 160 KiB)\n  ${summary.join(" | ")}`;
}

async function checkRnWebDomLeaks() {
  const leaks = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "generated" || entry.name === "node_modules") continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) {
        // Only exempt pure web-DOM iframe/share runtime TS folders (never RN `.tsx` UI files)
        if (rel === "client/canvas/iframe-runtime" || rel === "client/canvas/share-runtime") continue;
        walk(full);
      } else if (entry.name.endsWith(".tsx")) {
        const text = readFileSync(full, "utf8");
        const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        const visit = (node) => {
          if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const tag = node.tagName.getText(sf);
            if (RAW_HTML_TAGS.has(tag)) {
              const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
              leaks.push(`${rel}:${line + 1} <${tag}>`);
            }
          }
          ts.forEachChild(node, visit);
        };
        visit(sf);
      }
    }
  };
  walk(path.join(root, "client"));
  if (leaks.length > 0) {
    throw new Error(`RN-Web raw HTML tag leaks detected:\n  ${leaks.join("\n  ")}`);
  }
  return "0 raw HTML intrinsic JSX tags across ALL client/**/*.tsx (including client/canvas/**/*.tsx)";
}

async function checkColdDesignQualityGate() {
  const coldCheckUrl = pathToFileURL(path.join(root, "bin", "cold-check.mjs")).href;
  const mod = await import(coldCheckUrl);
  const validHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CI Design Check Fixture</title>
  <style>
    :root { --bg: #0f172a; --surface: #1e293b; --fg: #f8fafc; --accent: #38bdf8; }
    body { margin: 0; background: var(--bg); color: var(--fg); font-family: system-ui, sans-serif; }
    main { max-width: 960px; margin: 0 auto; padding: 24px; background: var(--surface); }
    @media (max-width: 640px) { main { padding: 14px; } }
  </style>
</head>
<body>
  <main>
    <h1>Design Quality Gate Fixture</h1>
    <p>Deterministic HTML5, CSS, color contrast, and a11y smoke test.</p>
  </main>
</body>
</html>`;
  const validFindings = mod.checkPages([{ file: "fixture.html", html: validHtml }], { archetype: "spec" });
  const validErrors = validFindings.filter((f) => f.level === "error");
  if (validErrors.length > 0) {
    throw new Error(
      `Cold design_check reported ${validErrors.length} error(s) on valid fixture:\n  ${validErrors.map((e) => `${e.rule}: ${e.message}`).join("\n  ")}`,
    );
  }

  // Negative assertion: broken HTML with external CDN resource MUST trigger error finding(s).
  const brokenHtml = `<!doctype html>
<html><head><link rel="stylesheet" href="https://cdn.example.com/app.css"></head>
<body><script src="https://cdn.example.com/app.js"></script><img src="missing.png"></body></html>`;
  const brokenFindings = mod.checkPages([{ file: "broken.html", html: brokenHtml }], { archetype: "ui" });
  const brokenErrors = brokenFindings.filter((f) => f.level === "error");
  if (brokenErrors.length === 0) {
    throw new Error("Cold design_check negative fixture produced 0 errors — checkPages may be silently broken");
  }

  return `bin/cold-check.mjs passed positive (errors=0) + negative (detected ${brokenErrors.length} errors) assertions`;
}

function runCliJson(cliBin, args, env) {
  const res = spawnSync("node", [cliBin, ...args, "--json"], { cwd: root, encoding: "utf8", env });
  if (res.status !== 0) {
    throw new Error(`CLI \`notes ${args.join(" ")}\` failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout);
}

async function checkCliDoctorAndEntityParity() {
  const cliBin = path.join(root, "bin", "notes.mjs");
  const isolatedHome = mkdtempSync(path.join(tmpdir(), "pn-ci-doctor-"));
  const env = { ...process.env, PASEO_HOME: isolatedHome };
  try {
    // Seed a real non-empty multi-entity workspace so doctor executes ALL 12 checks and reconcile validates real rows/edges.
    const proj = runCliJson(cliBin, ["project", "create", "--name", "CI Fixture Project"], env);
    const poolId = proj.project?.id ?? proj.pool?.id ?? proj.id;
    if (!poolId) throw new Error(`Failed to create fixture project: ${JSON.stringify(proj)}`);

    const task = runCliJson(
      cliBin,
      ["task", "create", "--title", "CI Parity Verification Task", "--pool", poolId, "--status", "doing", "--no-bind-space"],
      env,
    );
    const taskId = task.task?.id ?? task.id;
    if (!taskId) throw new Error(`Failed to create fixture task: ${JSON.stringify(task)}`);

    runCliJson(cliBin, ["prompt", "create", "--title", "CI Audit Prompt", "--body", "Verify FTS5 & backlinks parity"], env);

    const designDir = path.join(isolatedHome, "plugin-data", "paseo-project-notes", "designs", "dsn-ci000001", "ci-demo");
    mkdirSync(designDir, { recursive: true });
    writeFileSync(
      path.join(designDir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "CI Fixture Design",
        kind: "prototype",
        artboards: [{ id: "home", title: "01 Home", file: "home.html", width: 1440, height: 900 }],
      }, null, 2),
      "utf8",
    );
    writeFileSync(path.join(designDir, "home.html"), "<!doctype html><h1>CI Fixture</h1>", "utf8");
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
            id: "d-cigate01",
            title: "CI Fixture Locked Decision",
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

    runCliJson(cliBin, ["link", "add", "--relation", "design_task", "--from", "dsn-ci000001/ci-demo", "--to", taskId], env);

    const rec = runCliJson(cliBin, ["entity", "reconcile"], env);
    if (rec.ok !== true || !Array.isArray(rec.issues) || rec.issues.length !== 0 || rec.ftsCount < 4 || rec.edgeCount < 1) {
      throw new Error(`notes entity reconcile parity drift: ${JSON.stringify(rec)}`);
    }

    const doctor = runCliJson(cliBin, ["doctor"], env);
    if (doctor.dbExists !== true || doctor.passed !== true || (doctor.summary?.fail ?? 1) !== 0 || (doctor.checks?.length ?? 0) < 12) {
      throw new Error(`notes doctor failed or ran incomplete checks: ${JSON.stringify(doctor)}`);
    }

    return `doctor passed (${doctor.checks.length} checks, dbExists=true, 0 fail); entity reconcile 100% parity (fts=${rec.ftsCount}, meta=${rec.metaCount}, edges=${rec.edgeCount})`;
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

async function checkObscuraVisualGate() {
  const obscuraBin = resolveObscuraBinary();
  const fontDir = path.join(homedir(), ".local", "share", "obscura-fonts");
  if (!obscuraBin) {
    throw new Error("Obscura binary not found (~/.local/bin/obscura or PATH). Install Obscura or pass --skip-visual explicitly.");
  }

  const buildRes = spawnSync("npm", ["run", "preview:build"], { cwd: root, stdio: "inherit", env: process.env });
  if (buildRes.status !== 0) throw new Error("npm run preview:build failed");

  if (screenshotsDir) mkdirSync(screenshotsDir, { recursive: true });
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
  // stdio: "ignore" prevents OS pipe buffer deadlock on verbose runs.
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

    const failures = [];
    for (const v of views) {
      const ctx = await browser.newContext({ viewport: { width: v.w, height: v.h }, deviceScaleFactor: 2, locale: "zh-CN" });
      const page = await ctx.newPage();
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(String(e)));
      await page.goto(v.url, { waitUntil: "domcontentloaded" });
      if (v.requireItemPrefix) {
        await page.waitForSelector(`[data-testid^="${v.requireItemPrefix}"]`, { timeout: 15000 }).catch(() => null);
      } else {
        await page.waitForTimeout(850);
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
      if (!ok) failures.push(`${v.id}: ${JSON.stringify({ ...metrics, pageErrors })}`);
      await ctx.close();
    }
    if (failures.length > 0) {
      throw new Error(`Obscura visual gate failed:\n  ${failures.join("\n  ")}`);
    }
    return `Obscura 8/8 dual-viewport views passed (0 overflow, 0 <16px inputs, Search/Graph modals populated, 0 pageErrors)${screenshotsDir ? ` -> ${screenshotsDir}` : ""}`;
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
results.push(runCmdStep("1. TypeScript Typecheck", "npm", ["run", "typecheck"]));
results.push(runCmdStep("2. Server & Cold Sidecar Build", "npm", ["run", "build"]));
results.push(await runFnStep("3. Server & Cold Bundle Budget Gate", checkServerAndColdBudgets));
results.push(runCmdStep("4. Client Chunks Build", "npm", ["run", "build:client"]));
results.push(await runFnStep("5. Client Chunk Budgets & Cross-Chunk Dedup Gate", checkClientBudgetsAndDuplicates));
results.push(await runFnStep("6. RN-Web DOM Leak AST Audit", checkRnWebDomLeaks));
if (!skipTests) {
  results.push(runCmdStep("7. Full Vitest Unit & Integration Suite", "npm", ["test"]));
}
results.push(await runFnStep("8. Cold design_check Quality Gate (Positive + Negative)", checkColdDesignQualityGate));
results.push(await runFnStep("9. Seeded CLI Doctor (12 Checks) & Entity Reconcile Parity Gate", checkCliDoctorAndEntityParity));
if (!skipVisual) {
  results.push(await runFnStep("10. Obscura Dual-Viewport Visual Gate", checkObscuraVisualGate));
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== [CI GATE VERDICT] ${failed.length === 0 ? "ALL GATES PASSED" : `${failed.length} GATE(S) FAILED`} ===`);
for (const r of results) {
  console.log(`  [${r.ok ? "PASS" : "FAIL"}] ${r.name} (${(r.ms / 1000).toFixed(1)}s)`);
}
process.exit(failed.length === 0 ? 0 : 1);
