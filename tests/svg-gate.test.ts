import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AdminService } from "../server/admin-service";
import { diffDesignSnapshots } from "../server/canvas/baseline-diff";
import { checkPages } from "../server/canvas/check";
import { estimateTextWidthPx, liangBarsky, parseSvgCoord, parseTransform, sampleSvgPath } from "../server/canvas/svg-gate";
import * as canvasStore from "../server/canvas/store";
import { snapshotDesign } from "../server/design-library";
import { pluginDataRoot } from "../server/store";

function wrapSvgPage(svgMarkup: string, extraCss = ""): string {
  return [
    "<!doctype html>",
    "<html lang=\"zh-CN\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    "<style>",
    "body { margin: 0; font: 14px/1.5 system-ui, sans-serif; }",
    "@media (max-width: 820px) { body { padding: 8px; } }",
    extraCss,
    "</style>",
    "</head>",
    "<body>",
    "<main data-dc-id=\"diagram-root\">",
    svgMarkup,
    "</main>",
    "</body>",
    "</html>",
  ].join("\n");
}

const tempDirs: string[] = [];
const prevPaseoHome = process.env.PASEO_HOME;

afterEach(async () => {
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("SVG geometry primitives", () => {
  it("parses affine transform chains, samples SVG path commands, and runs Liang-Barsky clipping", () => {
    const m = parseTransform("translate(100, 50) scale(2, 0.5) rotate(90)");
    expect(m[4]).toBeCloseTo(100, 4);
    expect(m[5]).toBeCloseTo(50, 4);

    const subpaths = sampleSvgPath("M 0 0 H 100 V 50 C 120 50 140 80 160 80 Q 180 80 200 100 A 20 20 0 01240 100");
    expect(subpaths).toHaveLength(1);
    expect(subpaths[0]!.closed).toBe(false);
    expect(subpaths[0]!.points.length).toBeGreaterThan(20);
    expect(subpaths[0]!.points.at(-1)!.x).toBeCloseTo(240, 1);
    expect(subpaths[0]!.points.at(-1)!.y).toBeCloseTo(100, 1);

    const hit = liangBarsky({ x: 0, y: 50 }, { x: 200, y: 50 }, { x1: 50, y1: 20, x2: 150, y2: 80 });
    expect(hit).not.toBeNull();
    expect(hit!.chord).toBeCloseTo(100, 4);

    const miss = liangBarsky({ x: 0, y: 10 }, { x: 200, y: 10 }, { x1: 50, y1: 20, x2: 150, y2: 80 });
    expect(miss).toBeNull();

    // CJK width is 1.0em, monospace Latin is 0.60em.
    expect(estimateTextWidthPx("架构设计", 14, "sans-serif")).toBeCloseTo(56, 2);
    expect(estimateTextWidthPx("can-word-server", 12, "monospace")).toBeCloseTo(15 * 0.6 * 12, 2);

    // Percentage coordinate resolution against viewBox span.
    expect(parseSvgCoord("100%", 1200, 0)).toBe(1200);
    expect(parseSvgCoord("50%", 680, 0)).toBe(340);
    expect(parseSvgCoord("100%", 0, 0)).toBe(0);
    expect(parseSvgCoord("180px", 1200, 0)).toBe(180);
  });
});

describe("SVG geometry quality gate (6 deterministic rules)", () => {
  it("reproduces Red Box 2: catches can-word-server connector crossing text and /api/v1 + gate_policy overlapping cards", () => {
    const svg = `<svg viewBox="0 0 720 320" width="720" height="320">
      <rect x="0" y="0" width="720" height="320" fill="#f8fafc"/>
      <!-- Three cards packed with only 30px horizontal gaps -->
      <rect x="40" y="90" width="180" height="84" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="130" y="136" text-anchor="middle" font-size="13" font-family="sans-serif" fill="#0f172a">API Gateway</text>

      <rect x="250" y="90" width="180" height="84" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="340" y="136" text-anchor="middle" font-size="13" font-family="monospace" fill="#0f172a">can-word-server</text>

      <rect x="460" y="90" width="180" height="84" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="550" y="136" text-anchor="middle" font-size="13" font-family="sans-serif" fill="#0f172a">Policy Engine</text>

      <!-- Connector painted after cards slicing straight across can-word-server -->
      <path d="M 130 230 L 340 132 L 550 230" fill="none" stroke="#2563eb" stroke-width="2"/>

      <!-- Floating edge labels jammed into 30px gaps and colliding with neighbor cards -->
      <text x="235" y="132" text-anchor="middle" font-size="12" font-family="monospace" fill="#334155">/api/v1</text>
      <text x="445" y="132" text-anchor="middle" font-size="12" font-family="monospace" fill="#334155">gate_policy</text>
    </svg>`;

    const findings = checkPages([{ file: "arch.html", html: wrapSvgPage(svg), reflow: true }], { archetype: "diagram" });
    const crossText = findings.filter((f) => f.rule === "svg-connector-crosses-text");
    const crossBox = findings.filter((f) => f.rule === "svg-connector-crosses-box");
    const overlaps = findings.filter((f) => f.rule === "svg-label-overlap");

    expect(crossText.some((f) => f.level === "error" && f.category === "svg" && f.message.includes("can-word-server"))).toBe(true);
    expect(crossBox.some((f) => f.level === "warn" && f.category === "svg" && f.message.includes("can-word-server"))).toBe(true);
    expect(overlaps.some((f) => f.level === "error" && f.message.includes("/api/v1"))).toBe(true);
    expect(overlaps.some((f) => f.level === "error" && f.message.includes("gate_policy"))).toBe(true);
    expect(findings.every((f) => Boolean(f.hint))).toBe(true);
  });

  it("enforces svg-missing-viewbox while skipping tiny <=64px icons, button/link icons, and hidden SVGs", () => {
    const html = wrapSvgPage(`
      <svg width="800" height="400">
        <rect x="20" y="20" width="180" height="70" fill="#fff" stroke="#cbd5e1"/>
        <text x="110" y="58" text-anchor="middle" font-size="13">Service A</text>
      </svg>
      <svg width="24" height="24"><path d="M4 4 L20 20" stroke="#334155"/></svg>
      <button data-dc-id="btn-icon" aria-label="Play"><svg><path d="M4 4 L16 10 L4 16 Z"/></svg></button>
      <a href="#top" aria-label="Home"><svg width="80" height="80"><path d="M4 4 L70 70" stroke="#334155"/></svg></a>
      <svg width="600" height="300" style="display: none"><text x="10" y="20" font-size="6">Hidden</text></svg>
    `);

    const findings = checkPages([{ file: "icons.html", html, reflow: true }], { archetype: "diagram" });
    expect(findings.filter((f) => f.rule === "svg-missing-viewbox")).toHaveLength(1);
    expect(findings.some((f) => f.rule === "svg-tiny-text")).toBe(false);
  });

  it("enforces svg-tiny-text (<8px error, <10px warn) across presentation attrs, CSS cascade, and transform scale", () => {
    const svg = `<svg viewBox="0 0 600 300">
      <text x="40" y="40" font-size="7">Micro error</text>
      <text x="40" y="80" class="caption">Warn caption</text>
      <g transform="translate(20, 120) scale(0.5)">
        <text x="40" y="40" font-size="14">Scaled down to 7px</text>
      </g>
      <g transform="rotate(90 400 100)">
        <text x="400" y="100" font-size="12">Rotated legible</text>
      </g>
    </svg>`;

    const findings = checkPages(
      [{ file: "text.html", html: wrapSvgPage(svg, ".caption { font-size: 9px; }"), reflow: true }],
      { archetype: "diagram" },
    );
    const tiny = findings.filter((f) => f.rule === "svg-tiny-text");
    expect(tiny).toHaveLength(3);
    expect(tiny.filter((f) => f.level === "error")).toHaveLength(2);
    expect(tiny.filter((f) => f.level === "warn")).toHaveLength(1);
  });

  it("enforces svg-text-overflow (>6px outside NodeCard or TextPillBg) for Latin & CJK, skipping textLength", () => {
    const svg = `<svg viewBox="0 0 800 300">
      <rect x="40" y="40" width="120" height="60" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="100" y="74" text-anchor="middle" font-size="13">very-long-unwrapped-service-name</text>

      <rect x="240" y="40" width="100" height="60" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="290" y="74" text-anchor="middle" font-size="14">超长中文业务节点名称溢出测试</text>

      <rect x="420" y="40" width="100" height="60" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="470" y="74" text-anchor="middle" font-size="13" textLength="84">compressed-by-text-length</text>

      <rect x="40" y="180" width="44" height="22" rx="11" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="62" y="195" text-anchor="middle" font-size="12">overflow-pill-tag</text>
    </svg>`;

    const findings = checkPages([{ file: "overflow.html", html: wrapSvgPage(svg), reflow: true }], { archetype: "diagram" });
    const overflows = findings.filter((f) => f.rule === "svg-text-overflow");
    expect(overflows).toHaveLength(3);
    expect(overflows.every((f) => f.level === "error" && f.category === "svg")).toBe(true);
    expect(overflows.some((f) => f.message.includes("compressed-by-text-length"))).toBe(false);
  });

  it("enforces svg-connector-crosses-text across curves while skipping opaque after-painted pills, low opacity, endpoints <=8px, short lines, and closed shapes", () => {
    const svg = `<svg viewBox="0 0 900 420">
      <!-- 1. Cubic curve crossing unmasked floating text -> error -->
      <text x="200" y="84" text-anchor="middle" font-size="13">UnmaskedLabel</text>
      <path d="M 40 80 C 120 80 280 80 360 80" fill="none" stroke="#2563eb" stroke-width="2"/>

      <!-- 2. Arc crossing text -> error -->
      <text x="640" y="64" text-anchor="middle" font-size="13">ArcHitText</text>
      <path d="M 520 120 A 120 60 0 0 1 760 120" fill="none" stroke="#2563eb" stroke-width="2"/>

      <!-- 3. Opaque pill painted AFTER connector -> 0 findings -->
      <line x1="40" y1="190" x2="360" y2="190" stroke="#64748b" stroke-width="2"/>
      <rect x="150" y="178" width="100" height="24" rx="12" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="200" y="194" text-anchor="middle" font-size="12">MaskedOK</text>

      <!-- 4. Low opacity background line -> skipped -->
      <text x="200" y="264" text-anchor="middle" font-size="13">GridSafe</text>
      <line x1="40" y1="260" x2="360" y2="260" stroke="#94a3b8" opacity="0.2" stroke-width="1"/>

      <!-- 5. Endpoint within <=8px & short decorative line <24px & closed path shape -> skipped -->
      <text x="200" y="334" text-anchor="middle" font-size="13">EndpointSafe</text>
      <line x1="40" y1="330" x2="165" y2="330" stroke="#64748b" stroke-width="2"/>
      <line x1="195" y1="330" x2="212" y2="330" stroke="#64748b" stroke-width="2"/>
      <path d="M 540 240 L 720 240 L 720 300 L 540 300 Z" fill="#ffffff" stroke="#334155" stroke-width="1.5"/>
      <text x="630" y="274" text-anchor="middle" font-size="13">ClosedPathCard</text>
    </svg>`;

    const findings = checkPages([{ file: "cross-text.html", html: wrapSvgPage(svg), reflow: true }], { archetype: "diagram" });
    const hits = findings.filter((f) => f.rule === "svg-connector-crosses-text");
    expect(hits).toHaveLength(2);
    expect(hits.some((f) => f.message.includes("UnmaskedLabel"))).toBe(true);
    expect(hits.some((f) => f.message.includes("ArcHitText"))).toBe(true);
  });

  it("enforces svg-connector-crosses-box only on non-endpoint NodeCards while ignoring endpoints, internal dividers, and GroupContainers", () => {
    const svg = `<svg viewBox="0 0 900 380">
      <rect x="0" y="0" width="900" height="380" fill="#f8fafc"/>
      <!-- Swimlane GroupContainer -->
      <rect x="20" y="30" width="860" height="300" rx="12" fill="rgba(59,130,246,0.05)" stroke="#93c5fd" stroke-dasharray="6 4"/>

      <!-- Three NodeCards -->
      <rect x="50" y="110" width="160" height="90" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
      <line x1="56" y1="146" x2="204" y2="146" stroke="#e2e8f0" stroke-width="1"/>
      <text x="130" y="134" text-anchor="middle" font-size="13">Source</text>

      <rect x="340" y="110" width="180" height="90" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="430" y="134" text-anchor="middle" font-size="13">MiddleBox</text>

      <rect x="650" y="110" width="160" height="90" rx="8" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="730" y="134" text-anchor="middle" font-size="13">Target</text>

      <!-- Connector cutting across bottom half of MiddleBox (from Source to Target) -->
      <path d="M 210 178 L 650 178" fill="none" stroke="#2563eb" stroke-width="2"/>
    </svg>`;

    const findings = checkPages([{ file: "cross-box.html", html: wrapSvgPage(svg), reflow: true }], { archetype: "diagram" });
    const boxHits = findings.filter((f) => f.rule === "svg-connector-crosses-box");
    expect(boxHits).toHaveLength(1);
    expect(boxHits[0]!.level).toBe("warn");
    expect(boxHits[0]!.message).toContain("MiddleBox");
  });

  it("enforces svg-label-overlap (Case A & Case B), skips halo duplicates & stacked lines, and caps at 6 findings per rule per SVG", () => {
    const svg = `<svg viewBox="0 0 800 400">
      <!-- Case A real overlap -->
      <text x="100" y="60" font-size="13">AlphaService</text>
      <text x="120" y="62" font-size="13">BetaService</text>

      <!-- Halo outline duplicate at identical coordinates -> skipped -->
      <text x="400" y="60" font-size="14" stroke="#ffffff" stroke-width="4">HaloTitle</text>
      <text x="400" y="60" font-size="14" fill="#0f172a">HaloTitle</text>

      <!-- Stacked adjacent title + subtitle -> skipped -->
      <text x="400" y="120" font-size="14">Card Title</text>
      <text x="400" y="136" font-size="12">Card Subtitle</text>

      <!-- 10 tiny texts -> capped at 6 per rule -->
      ${Array.from({ length: 10 }, (_, idx) => `<text x="${40 + idx * 65}" y="340" font-size="7">t${idx}</text>`).join("\n")}
    </svg>`;

    const findings = checkPages([{ file: "overlap-cap.html", html: wrapSvgPage(svg), reflow: true }], { archetype: "diagram" });
    const overlaps = findings.filter((f) => f.rule === "svg-label-overlap");
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]!.message).toContain("AlphaService");
    expect(overlaps[0]!.message).toContain("BetaService");

    const tiny = findings.filter((f) => f.rule === "svg-tiny-text");
    expect(tiny).toHaveLength(6);
  });

  it("produces zero false positives on a clean 6-node architecture diagram with swimlanes, headers, pills, halo title, and grid", () => {
    const cleanArchSvg = `<svg viewBox="0 0 1200 680" width="1200" height="680">
      <defs>
        <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M 0 0 L 10 5 L 0 10 z" fill="#475569"/>
        </marker>
      </defs>
      <!-- CanvasBackdrop + subtle background grid -->
      <rect x="0" y="0" width="1200" height="680" fill="#f8fafc"/>
      <line x1="0" y1="340" x2="1200" y2="340" stroke="#cbd5e1" opacity="0.2" stroke-width="1"/>
      <line x1="600" y1="0" x2="600" y2="680" stroke="#cbd5e1" opacity="0.2" stroke-width="1"/>

      <!-- Diagram Halo Title -->
      <text x="40" y="42" font-size="18" font-weight="700" stroke="#f8fafc" stroke-width="4">Order Platform Architecture</text>
      <text x="40" y="42" font-size="18" font-weight="700" fill="#0f172a">Order Platform Architecture</text>

      <!-- GroupContainer 1: Ingress Swimlane -->
      <rect x="30" y="70" width="1140" height="250" rx="14" fill="rgba(37, 99, 235, 0.04)" stroke="#93c5fd" stroke-dasharray="6 4"/>
      <text x="50" y="96" font-size="12" font-weight="600" fill="#1d4ed8">Ingress &amp; Core Services</text>

      <!-- GroupContainer 2: Data & Async Swimlane -->
      <rect x="30" y="370" width="1140" height="260" rx="14" fill="rgba(16, 185, 129, 0.04)" stroke="#6ee7b7" stroke-dasharray="6 4"/>
      <text x="50" y="396" font-size="12" font-weight="600" fill="#047857">Data &amp; Messaging Layer</text>

      <!-- Connectors drawn cleanly in >=120px channels between cards (clear of swimlane titles) -->
      <path d="M 270 205 L 430 205" fill="none" stroke="#475569" stroke-width="2" marker-end="url(#arrow)"/>
      <path d="M 650 205 L 810 205" fill="none" stroke="#475569" stroke-width="2" marker-end="url(#arrow)"/>
      <path d="M 235 265 L 235 450" fill="none" stroke="#475569" stroke-width="2" marker-end="url(#arrow)"/>
      <path d="M 540 265 L 540 450" fill="none" stroke="#475569" stroke-width="2" marker-end="url(#arrow)"/>
      <path d="M 920 265 L 920 450" fill="none" stroke="#475569" stroke-width="2" marker-end="url(#arrow)"/>

      <!-- Opaque edge label pills painted AFTER connectors inside wide 160px channels -->
      <rect x="308" y="193" width="84" height="24" rx="12" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="350" y="209" text-anchor="middle" font-size="11" fill="#334155">HTTPS / gRPC</text>

      <rect x="688" y="193" width="84" height="24" rx="12" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="730" y="209" text-anchor="middle" font-size="11" fill="#334155">Sync RPC</text>

      <rect x="500" y="338" width="80" height="24" rx="12" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="540" y="354" text-anchor="middle" font-size="11" fill="#334155">SQL Write</text>

      <!-- Row 1: 3 NodeCards (220x120 each, 160px horizontal spacing) -->
      <g transform="translate(50, 145)">
        <rect x="0" y="0" width="220" height="120" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
        <rect x="0" y="0" width="220" height="32" rx="10" fill="#eff6ff"/>
        <rect x="12" y="10" width="6" height="12" rx="3" fill="#2563eb"/>
        <line x1="12" y1="68" x2="208" y2="68" stroke="#e2e8f0" stroke-width="1"/>
        <text x="26" y="21" font-size="13" font-weight="600" fill="#1e3a8a">Edge Gateway</text>
        <text x="16" y="54" font-size="12" fill="#334155">Auth &amp; Rate Limit</text>
        <text x="16" y="92" font-size="11" fill="#64748b">
          <tspan x="16" dy="0">TLS Termination</tspan>
          <tspan x="16" dy="16">Route Dispatch</tspan>
        </text>
      </g>

      <g transform="translate(430, 145)">
        <rect x="0" y="0" width="220" height="120" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
        <rect x="0" y="0" width="220" height="32" rx="10" fill="#eff6ff"/>
        <text x="16" y="21" font-size="13" font-weight="600" fill="#1e3a8a">Order Service</text>
        <text x="16" y="56" font-size="12" fill="#334155">订单状态机核心</text>
        <rect x="148" y="42" width="56" height="20" rx="10" fill="#dcfce7"/>
        <text x="176" y="56" text-anchor="middle" font-size="10" fill="#166534">ACTIVE</text>
        <text x="16" y="94" font-size="11" fill="#64748b">Idempotency Guard</text>
      </g>

      <g transform="translate(810, 145)">
        <rect x="0" y="0" width="220" height="120" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
        <rect x="0" y="0" width="220" height="32" rx="10" fill="#eff6ff"/>
        <text x="16" y="21" font-size="13" font-weight="600" fill="#1e3a8a">Payment Worker</text>
        <text x="16" y="58" font-size="12" fill="#334155">Settlement Ledger</text>
        <text x="16" y="92" font-size="11" fill="#64748b">Retry Queue</text>
      </g>

      <!-- Row 2: 3 NodeCards (220x120 each, 185px vertical gap from Row 1) -->
      <g transform="translate(50, 450)">
        <rect x="0" y="0" width="220" height="120" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
        <text x="110" y="54" text-anchor="middle" font-size="13" font-weight="600" fill="#0f172a">Redis Cluster</text>
        <text x="110" y="82" text-anchor="middle" font-size="11" fill="#64748b">Session &amp; Quota Cache</text>
      </g>

      <g transform="translate(430, 450)">
        <rect x="0" y="0" width="220" height="120" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
        <text x="110" y="54" text-anchor="middle" font-size="13" font-weight="600" fill="#0f172a">PostgreSQL Primary</text>
        <text x="110" y="82" text-anchor="middle" font-size="11" fill="#64748b">Orders &amp; Outbox</text>
      </g>

      <g transform="translate(810, 450)">
        <rect x="0" y="0" width="220" height="120" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
        <text x="110" y="54" text-anchor="middle" font-size="13" font-weight="600" fill="#0f172a">Kafka Event Bus</text>
        <text x="110" y="82" text-anchor="middle" font-size="11" fill="#64748b">Audit &amp; Analytics</text>
      </g>
    </svg>`;

    const findings = checkPages([{ file: "clean-arch.html", html: wrapSvgPage(cleanArchSvg), reflow: true }], { archetype: "diagram" });
    expect(findings).toEqual([]);
  });

  it("handles percentage <rect width='100%' height='100%'> backdrop and <svg width='100%'> without false positives or icon mis-skips", () => {
    // 1. Clean SVG with width="100%", <rect width="100%" height="100%"> backdrop, and a long top-left title
    //    must classify the rect as CanvasBackdrop (not a ghost 100x100 NodeCard causing svg-text-overflow).
    const pctBackdropSvg = `<svg width="100%" viewBox="0 0 1200 600">
      <rect x="0" y="0" width="100%" height="100%" fill="#f8fafc"/>
      <text x="32" y="42" font-size="18" font-weight="700" fill="#0f172a">End-to-End Distributed Order Fulfillment Architecture</text>
      <rect x="60" y="120" width="220" height="90" rx="10" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="170" y="170" text-anchor="middle" font-size="13" fill="#0f172a">API Gateway</text>
      <line x1="25%" y1="50%" x2="75%" y2="50%" stroke="#94a3b8" opacity="0.2" stroke-width="1"/>
      <circle cx="50%" cy="75%" r="4%" fill="#ffffff" stroke="#cbd5e1"/>
      <text x="50%" y="76%" text-anchor="middle" font-size="12" fill="#0f172a">OK</text>
    </svg>`;
    expect(
      checkPages([{ file: "pct-backdrop.html", html: wrapSvgPage(pctBackdropSvg), reflow: true }], { archetype: "diagram" }),
    ).toEqual([]);

    // 2. <svg width="100%"> without viewBox and without <text> must NOT be skipped as a 16px icon.
    const responsiveMissingVb = `<svg width="100%" height="auto">
      <rect x="20" y="20" width="200" height="80" fill="#ffffff" stroke="#cbd5e1"/>
    </svg>`;
    const vbFindings = checkPages(
      [{ file: "pct-no-vb.html", html: wrapSvgPage(responsiveMissingVb), reflow: true }],
      { archetype: "diagram" },
    );
    expect(vbFindings.some((f) => f.rule === "svg-missing-viewbox" && f.level === "error")).toBe(true);
  });
});

describe("design baseline-diff & pm_get(include=['diff'])", () => {
  it("diffs added/removed/modified files (SHA-256 & line deltas), manifest sections, and gateDelta", async () => {
    const dirA = await makeTempDir("pn-diff-a-");
    const dirB = await makeTempDir("pn-diff-b-");

    await writeFile(
      path.join(dirA, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Checkout v1",
        kind: "one-pager",
        archetype: "diagram",
        stages: [{ id: "s1", title: "Flow", kind: "flow", order: 0 }],
        artboards: [
          { id: "a1", title: "Overview", file: "a1.html", width: 1200 },
          { id: "old", title: "Deprecated", file: "old.html", width: 1200 },
        ],
        connections: [{ id: "c1", from: "a1", to: "old", label: "Next" }],
      }),
    );
    await writeFile(path.join(dirA, "a1.html"), wrapSvgPage(`<svg width="800" height="400"><text x="20" y="30" font-size="14">NoViewBox</text></svg>`));
    await writeFile(path.join(dirA, "old.html"), wrapSvgPage(`<svg viewBox="0 0 400 200"><text x="20" y="30" font-size="14">Old</text></svg>`));
    await mkdir(path.join(dirA, "references"), { recursive: true });
    await writeFile(path.join(dirA, "references", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

    await writeFile(
      path.join(dirB, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Checkout v2",
        kind: "one-pager",
        archetype: "diagram",
        stages: [
          { id: "s1", title: "Core Flow", kind: "flow", order: 0 },
          { id: "s2", title: "Data", kind: "structure", order: 1 },
        ],
        artboards: [
          { id: "a1", title: "Overview Revised", file: "a1.html", width: 1440 },
          { id: "a2", title: "Schema", file: "a2.html", width: 1440 },
        ],
        connections: [{ id: "c2", from: "a1", to: "a2", label: "Stores" }],
      }),
    );
    await writeFile(
      path.join(dirB, "a1.html"),
      `${wrapSvgPage(`<svg viewBox="0 0 800 400"><text x="20" y="30" font-size="14">FixedViewBox</text></svg>`)}\n<!-- extra line -->\n`,
    );
    await writeFile(path.join(dirB, "a2.html"), wrapSvgPage(`<svg viewBox="0 0 800 400"><text x="20" y="30" font-size="14">Schema</text></svg>`));
    await mkdir(path.join(dirB, "references"), { recursive: true });
    await writeFile(path.join(dirB, "references", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));

    const diff = await diffDesignSnapshots({
      fromDir: dirA,
      toDir: dirB,
      fromRef: "v1.0",
      toRef: "working",
      includeGateDelta: true,
    });

    expect(diff.available).toBe(true);
    expect(diff.unchanged).toBe(false);
    expect(diff.addedFiles.map((f) => f.file)).toEqual(["a2.html"]);
    expect(diff.removedFiles.map((f) => f.file)).toEqual(["old.html"]);
    expect(diff.modifiedFiles.map((f) => f.file)).toEqual(["a1.html", "design.json", "references/shot.png"]);

    const a1Mod = diff.modifiedFiles.find((f) => f.file === "a1.html")!;
    expect(a1Mod.fromSha256).not.toBe(a1Mod.toSha256);
    expect(a1Mod.linesDelta).toBe(2);

    const pngMod = diff.modifiedFiles.find((f) => f.file === "references/shot.png")!;
    expect(pngMod.fromLines).toBeNull();
    expect(pngMod.toLines).toBeNull();
    expect(pngMod.linesDelta).toBeNull();

    expect(diff.manifest.titleChanged).toBe(true);
    expect(diff.manifest.artboards.added).toEqual(["a2"]);
    expect(diff.manifest.artboards.removed).toEqual(["old"]);
    expect(diff.manifest.artboards.modified).toEqual([{ id: "a1", fields: ["title", "width"] }]);
    expect(diff.manifest.stages.added).toEqual(["s2"]);
    expect(diff.manifest.stages.modified).toEqual([{ id: "s1", fields: ["title"] }]);
    expect(diff.manifest.connections.added).toEqual(["c2"]);
    expect(diff.manifest.connections.removed).toEqual(["c1"]);

    expect(diff.gateDelta).toBeDefined();
    expect(diff.gateDelta!.fromErrors).toBe(1);
    expect(diff.gateDelta!.toErrors).toBe(0);
    expect(diff.gateDelta!.errorsDelta).toBe(-1);
    expect(diff.gateDelta!.resolvedRules).toContain("svg-missing-viewbox");
  });

  it("wires pm_get(entity='design', include=['diff']) gracefully with and without active baseline", async () => {
    const home = await makeTempDir("pn-admin-diff-");
    process.env.PASEO_HOME = home;
    const env = { ...process.env, PASEO_HOME: home };
    await mkdir(pluginDataRoot(env), { recursive: true });
    const service = new AdminService({ env });

    try {
      const created = await service.createDesign({
        slug: "diff-demo",
        title: "Diff Demo",
        archetype: "diagram",
        artboards: [{ id: "main", title: "Main Diagram", width: 1200 }],
      });

      // Before any baseline is approved: returns structured unavailable explanation instead of throwing.
      const before = (await service.get({
        entity: "design",
        id: created.designId,
        include: ["manifest", "diff"],
      })) as { diff: { available: boolean; reason?: string; fromRef?: string | null } };
      expect(before.diff.available).toBe(false);
      expect(before.diff.fromRef).toBeNull();
      expect(before.diff.reason).toContain("No active baseline");

      // Approve baseline v1.0
      await canvasStore.approveDesign(
        created.directory,
        created.slug,
        { requestId: "req-approve-v1", note: "Lock v1.0" },
        new Date().toISOString(),
        async (version) => {
          const snap = await snapshotDesign({
            key: created.key,
            slug: created.slug,
            sourceDir: created.directory,
            version,
          }, { env });
          return { commit: snap.commit };
        },
        created.key,
        env,
      );

      // Modify working copy after v1.0 baseline
      await writeFile(
        path.join(created.directory, "main.html"),
        wrapSvgPage(`<svg viewBox="0 0 800 320"><rect x="40" y="40" width="180" height="80" fill="#fff" stroke="#cbd5e1"/><text x="130" y="84" text-anchor="middle" font-size="13">Updated Node</text></svg>`),
        "utf8",
      );

      const after = (await service.get({
        entity: "design",
        id: created.designId,
        include: ["diff"],
      })) as { diff: { available: boolean; from: { ref: string }; to: { ref: string }; modifiedFiles: Array<{ file: string }> } };
      expect(after.diff.available).toBe(true);
      expect(after.diff.from.ref).toBe("v1.0");
      expect(after.diff.to.ref).toBe("working");
      expect(after.diff.modifiedFiles.map((f) => f.file)).toEqual(["main.html"]);

      // Revision snapshot diff (diffFrom=<revisionId>, diffTo="working") + AdminService.checkDesign filtering
      const rev = await canvasStore.captureRevisionSnapshot(
        created.directory,
        created.slug,
        { trigger: "review" },
        created.key,
        env,
      );
      expect(rev).not.toBeNull();
      await writeFile(
        path.join(created.directory, "main.html"),
        wrapSvgPage(`<svg width="800" height="320"><text x="40" y="60" font-size="13">MissingVB</text></svg><button data-dc-id="b"></button>`),
        "utf8",
      );

      const revDiff = (await service.get({
        entity: "design",
        id: created.designId,
        include: ["diff"],
        diffFrom: rev!.id,
        diffTo: "working",
      })) as { diff: { available: boolean; from: { ref: string }; gateDelta?: { errorsDelta: number; newRules: string[] } } };
      expect(revDiff.diff.available).toBe(true);
      expect(revDiff.diff.from.ref).toBe(rev!.id);
      expect(revDiff.diff.gateDelta?.errorsDelta).toBeGreaterThanOrEqual(2);
      expect(revDiff.diff.gateDelta?.newRules).toContain("svg-missing-viewbox");
      expect(revDiff.diff.gateDelta?.newRules).toContain("unlabeled-control");

      const checkAll = await service.checkDesign({ designId: created.designId });
      expect(checkAll.byCategory.svg).toBe(1);
      expect(checkAll.byCategory.a11y).toBe(1);

      const checkSvgOnly = await service.checkDesign({
        designId: created.designId,
        categories: ["svg"],
        artboardId: "main",
      });
      expect(checkSvgOnly.findings.map((f) => f.rule)).toEqual(["svg-missing-viewbox"]);
    } finally {
      service.boards.close();
    }
  });
});
