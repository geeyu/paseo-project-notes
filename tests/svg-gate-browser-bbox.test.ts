import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditSvgWithBrowserBBox } from "../server/canvas/svg-gate";
import { BROWSER_BBOX_CSP } from "../server/canvas/svg-gate/browser-bbox";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

function wrapSvg(svgMarkup: string): string {
  return [
    "<!doctype html>",
    "<html>",
    "<head><meta charset=\"utf-8\"></head>",
    "<body>",
    svgMarkup,
    "</body>",
    "</html>",
  ].join("\n");
}

describe("auditSvgWithBrowserBBox", () => {
  it("detects real rendered text overflow missed by static width estimation", async () => {
    // Static heuristic estimates narrow uppercase/wide custom font shorter than 110px box,
    // while real getBBox() measures 142px width overflowing both left and right edges.
    const html = wrapSvg(`<svg viewBox="0 0 400 200" width="400" height="200">
      <rect x="0" y="0" width="400" height="200" fill="#ffffff"/>
      <rect x="40" y="50" width="110" height="44" rx="8" fill="#f8fafc" stroke="#cbd5e1"/>
      <text x="95" y="76" text-anchor="middle" font-size="12" font-family="CustomWideFont">WMWMWMWM</text>
    </svg>`);

    const result = await auditSvgWithBrowserBBox(html, "diagram.html", {
      evaluate: async () => ({
        svgs: [
          {
            svgIndex: 0,
            viewBox: { x: 0, y: 0, width: 400, height: 200 },
            shapes: [
              { svgIndex: 0, tag: "rect", bbox: { x: 0, y: 0, width: 400, height: 200 }, paintOrder: 1, hasFill: true, hasStroke: false },
              { svgIndex: 0, tag: "rect", bbox: { x: 40, y: 50, width: 110, height: 44 }, paintOrder: 2, hasFill: true, hasStroke: true },
            ],
            texts: [
              { svgIndex: 0, text: "WMWMWMWM", bbox: { x: 24, y: 64, width: 142, height: 16 }, paintOrder: 3 },
            ],
          },
        ],
      }),
    });

    expect(result.mode).toBe("browser-bbox");
    expect(result.staticFindings.filter((f) => f.rule === "svg-text-overflow")).toHaveLength(0);
    expect(result.browserFindings).toHaveLength(1);
    expect(result.browserFindings[0]).toMatchObject({
      file: "diagram.html",
      rule: "svg-text-overflow",
      level: "error",
      category: "svg",
    });
    expect(result.browserFindings[0]!.message).toContain("getBBox()");
    expect(result.findings.some((f) => f.rule === "svg-text-overflow")).toBe(true);
  });

  it("detects real rendered text-on-text overlap missed by static metrics and skips halo duplicates", async () => {
    const html = wrapSvg(`<svg viewBox="0 0 500 220" width="500" height="220">
      <rect x="0" y="0" width="500" height="220" fill="#ffffff"/>
      <text x="100" y="100" font-size="12">Alpha</text>
      <text x="100" y="100" font-size="12" stroke="#ffffff" stroke-width="3">Alpha</text>
      <text x="152" y="100" font-size="12">BetaLabel</text>
    </svg>`);

    const result = await auditSvgWithBrowserBBox(html, "overlap.html", {
      evaluate: async () => ({
        svgs: [
          {
            svgIndex: 0,
            viewBox: { x: 0, y: 0, width: 500, height: 220 },
            shapes: [],
            texts: [
              { svgIndex: 0, text: "Alpha", bbox: { x: 100, y: 88, width: 70, height: 16 }, paintOrder: 1 },
              { svgIndex: 0, text: "Alpha", bbox: { x: 101, y: 89, width: 70, height: 16 }, paintOrder: 2 },
              { svgIndex: 0, text: "BetaLabel", bbox: { x: 152, y: 88, width: 84, height: 16 }, paintOrder: 3 },
            ],
          },
        ],
      }),
    });

    expect(result.mode).toBe("browser-bbox");
    expect(result.staticFindings.filter((f) => f.rule === "svg-label-overlap")).toHaveLength(0);
    const overlaps = result.findings.filter((f) => f.rule === "svg-label-overlap");
    expect(overlaps.length).toBeGreaterThanOrEqual(1);
    expect(overlaps[0]).toMatchObject({
      file: "overlap.html",
      rule: "svg-label-overlap",
      level: "error",
      category: "svg",
    });
    // Ensure identical halo pair ("Alpha" vs "Alpha") was NOT falsely flagged.
    expect(overlaps.some((f) => f.message.includes('"Alpha"') && !f.message.includes('"BetaLabel"'))).toBe(false);
  });

  it("merges static findings with browser findings without duplicating already-reported issues", async () => {
    const html = wrapSvg(`<svg width="300" height="160">
      <rect x="20" y="30" width="80" height="36" fill="#fff" stroke="#000"/>
      <text x="60" y="52" text-anchor="middle" font-size="14">ExtremelyLongNodeTitle</text>
    </svg>`);

    const result = await auditSvgWithBrowserBBox(html, "merged.html", {
      evaluate: async () => ({
        svgs: [
          {
            svgIndex: 0,
            viewBox: null,
            shapes: [
              { svgIndex: 0, tag: "rect", bbox: { x: 20, y: 30, width: 80, height: 36 }, paintOrder: 1, hasFill: true, hasStroke: true },
            ],
            texts: [
              { svgIndex: 0, text: "ExtremelyLongNodeTitle", bbox: { x: -20, y: 38, width: 160, height: 18 }, paintOrder: 2 },
            ],
          },
        ],
      }),
    });

    expect(result.mode).toBe("browser-bbox");
    // Preserves static-only rule (svg-missing-viewbox).
    expect(result.findings.some((f) => f.rule === "svg-missing-viewbox")).toBe(true);
    // Deduplicates svg-text-overflow reported on the same text/line.
    expect(result.findings.filter((f) => f.rule === "svg-text-overflow")).toHaveLength(1);
  });

  it("silently falls back to static audit when obscura binary is missing", async () => {
    const html = wrapSvg(`<svg width="240" height="120">
      <text x="20" y="40" font-size="6">TooTiny</text>
    </svg>`);

    const result = await auditSvgWithBrowserBBox(html, "missing-bin.html", {
      obscuraBin: "/nonexistent/path/to/obscura-binary",
    });

    expect(result.mode).toBe("static-fallback");
    expect(result.fallbackReason).toBe("obscura-unavailable");
    expect(result.browserFindings).toEqual([]);
    expect(result.findings).toEqual(result.staticFindings);
    expect(result.findings.some((f) => f.rule === "svg-missing-viewbox")).toBe(true);
    expect(result.findings.some((f) => f.rule === "svg-tiny-text")).toBe(true);
  });

  it("silently falls back to static audit on evaluation timeout via AbortSignal.timeout", async () => {
    const html = wrapSvg(`<svg viewBox="0 0 300 120" width="300" height="120">
      <text x="20" y="40" font-size="7">TinyTimedOut</text>
    </svg>`);

    let sawAbort = false;
    const result = await auditSvgWithBrowserBBox(html, "timeout.html", {
      timeoutMs: 40,
      evaluate: (_html, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            sawAbort = true;
          });
          const timer = setTimeout(() => resolve({ svgs: [] }), 5_000);
          (timer as { unref?: () => void }).unref?.();
        }),
    });

    expect(sawAbort).toBe(true);
    expect(result.mode).toBe("static-fallback");
    expect(result.fallbackReason).toBe("timeout");
    expect(result.browserFindings).toEqual([]);
    expect(result.findings).toEqual(result.staticFindings);
    expect(result.findings.some((f) => f.rule === "svg-tiny-text")).toBe(true);
  });

  it("silently falls back to static audit when browser engine returns unmeasured 0x0 bboxes", async () => {
    const html = wrapSvg(`<svg viewBox="0 0 300 120" width="300" height="120">
      <rect x="20" y="20" width="120" height="40" fill="#fff" stroke="#000"/>
      <text x="30" y="45" font-size="12">Stubbed</text>
    </svg>`);

    const result = await auditSvgWithBrowserBBox(html, "zero-bbox.html", {
      evaluate: async () => ({
        svgs: [
          {
            svgIndex: 0,
            viewBox: { x: 0, y: 0, width: 300, height: 120 },
            shapes: [{ svgIndex: 0, tag: "rect", bbox: { x: 0, y: 0, width: 0, height: 0 } }],
            texts: [{ svgIndex: 0, text: "Stubbed", bbox: { x: 0, y: 0, width: 0, height: 0 } }],
          },
        ],
      }),
    });

    expect(result.mode).toBe("static-fallback");
    expect(result.fallbackReason).toBe("unmeasured-bbox");
    expect(result.findings).toEqual(result.staticFindings);
  });

  it("serves loopback HTML with strict Content-Security-Policy and tears down promptly via closeAllConnections", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "svg-bbox-csp-"));
    tempDirs.push(dir);
    const mockObscura = path.join(dir, "mock-obscura.mjs");
    const headerDump = path.join(dir, "csp.txt");

    await writeFile(
      mockObscura,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import http from "node:http";
const url = process.argv.at(-1);
http.get(url, { headers: { connection: "keep-alive" } }, (res) => {
  writeFileSync(${JSON.stringify(headerDump)}, String(res.headers["content-security-policy"] || ""), "utf8");
  res.resume();
  res.on("end", () => {
    process.stdout.write(JSON.stringify({
      svgs: [{
        svgIndex: 0,
        viewBox: { x: 0, y: 0, width: 200, height: 100 },
        shapes: [{ svgIndex: 0, tag: "rect", bbox: { x: 10, y: 10, width: 100, height: 40 }, paintOrder: 1, hasFill: true, hasStroke: true }],
        texts: [{ svgIndex: 0, text: "SafeText", bbox: { x: 20, y: 20, width: 60, height: 16 }, paintOrder: 2 }],
      }],
    }));
  });
});
`,
      "utf8",
    );
    await chmod(mockObscura, 0o755);

    const html = wrapSvg(`<svg viewBox="0 0 200 100" width="200" height="100">
      <rect x="10" y="10" width="100" height="40" fill="#fff" stroke="#000"/>
      <text x="20" y="34" font-size="12">SafeText</text>
    </svg>`);

    const result = await auditSvgWithBrowserBBox(html, "csp-check.html", {
      obscuraBin: mockObscura,
      timeoutMs: 3_000,
    });

    expect(result.mode).toBe("browser-bbox");
    const { readFile } = await import("node:fs/promises");
    const capturedCsp = await readFile(headerDump, "utf8");
    expect(capturedCsp).toBe(BROWSER_BBOX_CSP);
    expect(capturedCsp).toContain("default-src 'none'");
    expect(capturedCsp).toContain("script-src 'none'");
    expect(capturedCsp).toContain("connect-src 'none'");
    expect(capturedCsp).toContain("frame-src 'none'");
  });
});
