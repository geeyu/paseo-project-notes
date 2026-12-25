// Captures screenshots of the v0.23.0 fixture preview across desktop (1280×800) and phone (390×844),
// in dark and light themes, for English (`en`) or Simplified Chinese (`zh-CN`).
//
// Usage:
//   npm run preview:build && node scripts/shots.mjs [--lang en|zh-CN] [--out <dir>] [--prefix <name>]
//     [--only board,prompts,designs,canvas,launch] [--device desktop|phone] [--theme dark|light]
//     [--chrome 0|1] [--timezone UTC] [--engine playwright|obscura] [--cdp http://127.0.0.1:9222]
//
// Serves `preview/dist` over a temporary 127.0.0.1 HTTP server so iframes, localStorage, and both
// Playwright and Obscura work identically. Times are pinned to preview/fixtures.js NOW when using Playwright.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(root, "preview", "dist");

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index > 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

function normalizeLang(raw) {
  const value = String(raw || "en").trim().toLowerCase();
  return value === "zh" || value.startsWith("zh-") ? "zh-CN" : "en";
}

const lang = normalizeLang(arg("lang", "en"));
const out = arg("out", join(root, "artifacts", "shots", lang));
const prefix = arg("prefix", "");
const only = arg("only", "")?.split(",").map(s => s.trim()).filter(Boolean) ?? [];
const timezoneId = arg("timezone", "UTC");
const chrome = arg("chrome", "0");
const engine = arg("engine", "playwright");
const cdpUrl = arg("cdp", "");
const explicitExecutable = arg("executable-path", process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || "");
const deviceScaleFactor = Number(arg("scale", "2")) || 2;

async function findChromiumExecutable(chromium) {
  if (explicitExecutable && existsSync(explicitExecutable)) return explicitExecutable;
  const defaultPath = chromium.executablePath();
  if (defaultPath && existsSync(defaultPath)) return undefined;
  const cacheDir = join(homedir(), ".cache", "ms-playwright");
  try {
    const entries = (await readdir(cacheDir)).sort().reverse();
    for (const entry of entries) {
      if (!entry.startsWith("chromium_headless_shell-")) continue;
      for (const rel of [join("chrome-headless-shell-linux64", "chrome-headless-shell"), join("chrome-headless-shell-linux", "chrome-headless-shell")]) {
        const candidate = join(cacheDir, entry, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
    for (const entry of entries) {
      if (!entry.startsWith("chromium-")) continue;
      for (const rel of [join("chrome-linux64", "chrome"), join("chrome-linux", "chrome")]) {
        const candidate = join(cacheDir, entry, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  } catch { /* no cache dir */ }
  return undefined;
}

const COPY = {
  en: {
    locale: "en-US",
    primaryTask: "Add retry banner for checkout on flaky mobile networks",
    newTask: "New task",
    moreActions: "More actions",
    cardMore: title => `More actions: ${title}`,
    chooseAgent: "Choose Agent to start",
    completed: "Completed",
    trash: "Trash",
    spacePanel: "Space panel",
    shareManager: "Share manager",
  },
  "zh-CN": {
    locale: "zh-CN",
    primaryTask: "弱网时给购物车加上重试提示",
    newTask: "新建任务",
    moreActions: "更多操作",
    cardMore: title => `更多操作：${title}`,
    chooseAgent: "选 Agent 启动",
    completed: "已完成",
    trash: "回收站",
    spacePanel: "Space 面板",
    shareManager: "分享管理",
  },
}[lang];

const devices = {
  desktop: { viewport: { width: 1280, height: 800 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};

const clickButton = (page, name) => page.getByRole("button", { name, exact: true }).first().click();

const views = {
  board: { query: "view=board" },
  prompts: { query: "view=prompts" },
  ideas: { query: "view=ideas" },
  designs: { query: "view=designs" },
  canvas: {
    query: "view=designs&slug=flow&artboardId=flow",
    settleMs: 900,
    act: async (page, device) => {
      if (device !== "desktop") return;
      // Ensure whiteboard mode is active (avoiding the topbar's Overview mode button), then click the
      // whiteboard camera capsule's Overview button inside `.dc-root` to frame all 4 connected artboards.
      const boardRoot = page.locator(".dc-root");
      if (!(await boardRoot.count())) {
        const boardModeBtn = page.getByRole("button", { name: lang === "en" ? "Board" : "白板", exact: true }).first();
        if (await boardModeBtn.count()) {
          await boardModeBtn.click();
          await page.waitForTimeout(350);
        }
      }
      const overviewBtn = boardRoot.getByRole("button", { name: lang === "en" ? "Overview" : "总览", exact: true }).first();
      if (await overviewBtn.count()) {
        await overviewBtn.click();
        await page.waitForTimeout(350);
      }
    },
  },
  "canvas-overview": { query: "view=designs&slug=result-page", settleMs: 700 },
  detail: {
    query: "view=board",
    act: async (page, device) => {
      if (device === "phone") {
        await page.getByRole("tab", { name: lang === "en" ? /^To do/ : /^待办/ }).click();
        await page.waitForTimeout(250);
      }
      await clickButton(page, COPY.primaryTask);
    },
  },
  editor: {
    query: "view=board",
    act: page => clickButton(page, COPY.newTask),
  },
  launch: {
    query: "view=board",
    act: async (page, device) => {
      if (device === "phone") {
        await page.getByRole("tab", { name: lang === "en" ? /^To do/ : /^待办/ }).click();
        await page.waitForTimeout(250);
      }
      await clickButton(page, COPY.cardMore(COPY.primaryTask));
      await clickButton(page, COPY.chooseAgent);
      await page.waitForTimeout(300);
    },
  },
  projects: {
    query: "view=board",
    act: page => page.getByTestId("filter-manage-pools").click(),
  },
  menu: {
    query: "view=board",
    act: page => clickButton(page, COPY.moreActions),
  },
  "space-panel": {
    query: "view=board",
    act: async page => {
      await clickButton(page, COPY.moreActions);
      await clickButton(page, COPY.spacePanel);
    },
  },
  "share-manager": {
    query: "view=board",
    act: async page => {
      await clickButton(page, COPY.moreActions);
      await clickButton(page, COPY.shareManager);
    },
  },
  trash: {
    query: "view=board",
    act: async (page, device) => {
      if (device === "phone") {
        await clickButton(page, COPY.moreActions);
        await clickButton(page, COPY.trash);
      } else {
        await clickButton(page, COPY.completed);
        await page.getByRole("tab", { name: new RegExp(`^${COPY.trash}`) }).click();
      }
    },
  },
  empty: { query: "view=board&scenario=empty" },
  loading: { query: "view=board&scenario=slow" },
  error: { query: "view=board&scenario=error" },
  stale: { query: "view=board&scenario=stale", act: page => page.waitForTimeout(5600) },
};

async function startStaticServer() {
  const files = new Map([["/", "index.html"], ["/index.html", "index.html"], ["/app.js", "app.js"]]);
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url || "/", "http://127.0.0.1").pathname;
      if (pathname === "/favicon.ico") {
        response.writeHead(204);
        response.end();
        return;
      }
      const file = files.get(pathname);
      if (!file) {
        response.writeHead(404);
        response.end();
        return;
      }
      const data = await readFile(join(distDir, file));
      response.writeHead(200, { "Content-Type": file.endsWith(".html") ? "text/html; charset=utf-8" : "application/javascript; charset=utf-8" });
      response.end(data);
    } catch (error) {
      response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(`Preview build missing: ${error.message}\n`);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

function buildUrl(origin, { theme, device, query }) {
  const search = new URLSearchParams();
  search.set("lang", lang);
  search.set("theme", theme);
  search.set("viewport", device);
  search.set("chrome", chrome);
  if (query) {
    for (const [k, v] of new URLSearchParams(query)) search.set(k, v);
  }
  return `${origin}/?${search.toString()}`;
}

function outputFile(name, device, theme) {
  const lead = prefix ? `${prefix}-` : "";
  return join(out, `${lead}${lang}-${name}-${device}-${theme}.png`);
}

await mkdir(out, { recursive: true });
const { server, origin } = await startStaticServer();
let failures = 0;

try {
  if (engine === "obscura") {
    // URL-addressable views captured directly via `obscura fetch --allow-private-network -s <file>`.
    for (const [device] of Object.entries(devices)) {
      if (arg("device") && arg("device") !== device) continue;
      for (const theme of ["dark", "light"]) {
        if (arg("theme") && arg("theme") !== theme) continue;
        for (const [name, view] of Object.entries(views)) {
          if (only.length && !only.includes(name)) continue;
          if (view.act) {
            console.log(`skip ${name} (${device} ${theme}): interactive view requires --engine playwright or --cdp`);
            continue;
          }
          const target = buildUrl(origin, { theme, device, query: view.query });
          const file = outputFile(name, device, theme);
          try {
            await execFileAsync("obscura", ["fetch", "--allow-private-network", "--wait", "2", "-s", file, target]);
            console.log(`captured ${file}`);
          } catch (error) {
            failures++;
            console.error(`failed ${name} ${device} ${theme}:`, error.message);
          }
        }
      }
    }
  } else {
    const { chromium } = await import("@playwright/test");
    const executablePath = cdpUrl ? undefined : await findChromiumExecutable(chromium);
    const browser = cdpUrl
      ? await chromium.connectOverCDP(cdpUrl)
      : await chromium.launch(executablePath ? { executablePath } : undefined);
    try {
      for (const [device, options] of Object.entries(devices)) {
        if (arg("device") && arg("device") !== device) continue;
        for (const theme of ["dark", "light"]) {
          if (arg("theme") && arg("theme") !== theme) continue;
          for (const [name, view] of Object.entries(views)) {
            if (only.length && !only.includes(name)) continue;
            const context = await browser.newContext({
              ...options,
              deviceScaleFactor,
              timezoneId,
              locale: COPY.locale,
            });
            context.setDefaultTimeout(6000);
            const tab = await context.newPage();
            await tab.addInitScript(() => {
              // Pin Date.now()/new Date() to preview/fixtures.js NOW without freezing rAF or timers.
              const fixedNow = Date.parse("2026-09-23T15:00:00Z");
              const RealDate = Date;
              class FixedDate extends RealDate {
                constructor(...args) { super(...(args.length ? args : [fixedNow])); }
                static now() { return fixedNow; }
              }
              globalThis.Date = FixedDate;
              try { localStorage.setItem("project-notes.onboarded", "1"); } catch { /* opaque sandboxed iframe */ }
            });
            const errors = [];
            tab.on("pageerror", error => errors.push(error.message));
            tab.on("console", message => {
              if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
            });
            const target = buildUrl(origin, { theme, device, query: view.query });
            await tab.goto(target);
            await tab.waitForTimeout(view.settleMs ?? 450);
            try {
              await view.act?.(tab, device);
            } catch (error) {
              errors.push(`action failed: ${error.message.split("\n")[0]}`);
            }
            await tab.waitForTimeout(300);
            const file = outputFile(name, device, theme);
            await tab.screenshot({ path: file });
            if (errors.length) {
              failures++;
              console.log(`${name} ${device} ${theme} (${lang}):`, errors.slice(0, 4));
            }
            await context.close();
          }
        }
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise(resolve => server.close(resolve));
}

console.log(`screenshots (${lang}) → ${out}${failures ? ` (${failures} with errors)` : ""}`);
process.exitCode = failures ? 1 : 0;
