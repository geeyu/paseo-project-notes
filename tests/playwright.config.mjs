import { chromium, defineConfig } from "@playwright/test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { previewPort } from "../scripts/preview-port.mjs";

function parseRevision(entry) {
  const match = /-(\d+)$/.exec(entry);
  return match ? Number(match[1]) : -1;
}

function archCandidates(arch) {
  if (arch === "x64") {
    return {
      headless: [
        join("chrome-headless-shell-linux64", "chrome-headless-shell"),
        join("chrome-headless-shell-linux", "chrome-headless-shell"),
      ],
      full: [join("chrome-linux64", "chrome"), join("chrome-linux", "chrome")],
    };
  }
  if (arch === "arm64") {
    return {
      headless: [join("chrome-headless-shell-linux-arm64", "chrome-headless-shell")],
      full: [join("chrome-linux-arm64", "chrome")],
    };
  }
  return null;
}

function resolveCachedChromium() {
  // Explicit override takes priority without silent fallback so misconfigured paths surface loudly.
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (explicit) return explicit;

  const headed = process.argv.includes("--headed") || Boolean(process.env.PWDEBUG);
  const candidates = process.platform === "linux" ? archCandidates(process.arch) : null;

  // Prefer Playwright's own version-matched installation whenever present.
  try {
    const defaultExec = chromium.executablePath();
    if (defaultExec && existsSync(defaultExec)) return undefined;
    if (!headed && defaultExec && candidates) {
      const revMatch = /chromium-(\d+)/.exec(defaultExec);
      const browsersRoot = revMatch ? dirname(dirname(dirname(defaultExec))) : null;
      if (revMatch && browsersRoot) {
        for (const rel of candidates.headless) {
          if (existsSync(join(browsersRoot, `chromium_headless_shell-${revMatch[1]}`, rel))) {
            return undefined;
          }
        }
      }
    }
  } catch { /* fall through to Linux cache fallback */ }

  if (!candidates) return undefined;
  const envBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (envBrowsersPath === "0") return undefined;
  const cacheDir = envBrowsersPath || join(homedir(), ".cache", "ms-playwright");

  try {
    const entries = readdirSync(cacheDir).sort((a, b) => parseRevision(b) - parseRevision(a));
    const groups = headed
      ? [{ prefix: "chromium-", rels: candidates.full }]
      : [
          { prefix: "chromium_headless_shell-", rels: candidates.headless },
          { prefix: "chromium-", rels: candidates.full },
        ];
    for (const group of groups) {
      for (const entry of entries) {
        if (!entry.startsWith(group.prefix)) continue;
        for (const rel of group.rels) {
          const candidate = join(cacheDir, entry, rel);
          if (existsSync(candidate)) return candidate;
        }
      }
    }
  } catch { /* fall back to Playwright default */ }
  return undefined;
}

const executablePath = resolveCachedChromium();

// UI flows against the fixture preview (scripts/preview.mjs: synthetic notes, in-memory RPCs, no daemon).
// The browser runs in UTC whatever the host's zone, so dates render the same everywhere.
// The preview server inherits PROJECT_NOTES_PREVIEW_PORT, so both sides use the same port.
const origin = `http://127.0.0.1:${previewPort()}`;
export default defineConfig({
  testDir: ".", testMatch: "ui.spec.ts", fullyParallel: false, workers: 1, timeout: 20_000, retries: 0,
  reporter: "list", outputDir: "../test-results",
  use: {
    baseURL: origin,
    timezoneId: "UTC",
    locale: "zh-CN",
    screenshot: "only-on-failure",
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  webServer: { command: "node scripts/preview.mjs --serve", cwd: new URL("..", import.meta.url).pathname, url: origin, reuseExistingServer: false, timeout: 30_000 },
  projects: [
    { name: "desktop", use: { viewport: { width: 1120, height: 760 } } },
    { name: "mobile", use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
});
