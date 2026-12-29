import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDesignLaunchPrompt, inferDesignIntent } from "../shared/canvas/intent";
import { manifestSchema } from "../shared/canvas/design";
import { UI_TOKEN_THEMES } from "../shared/canvas/themes";
import { UI_TOKEN_PRESET_CSS } from "../server/canvas/generated-presets";
import { computeStoryOrder, routeConnection } from "../client/canvas/spatial-flow";
import { injectDesignShareFrameScript, renderDemoRedirectHtml, renderDesignShareHtml } from "../shared/design-share-html";
import { buildSrcdoc } from "../client/canvas/runtime";
import { previewHtml } from "../client/canvas/preview";
import { runDesignQualityGate } from "../server/canvas/gate-runner";
import { designDir, designRoot } from "../server/canvas/paths";
import * as store from "../server/canvas/store";
import { buildExport } from "../server/report";
import { designGuide } from "../server/canvas/guide";

const dirs: string[] = [];
const prevPaseoHome = process.env.PASEO_HOME;
afterEach(async () => {
  if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = prevPaseoHome;
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});
async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("auto-intent routing and scope trimming", () => {
  it("routes natural-language requests to the right archetype and board budget", () => {
    const api = inferDesignIntent("帮我设计一个订单创建和退款 API 接口");
    expect(api.archetype).toBe("spec");
    expect(api.focus).toBe("single-api");
    expect(api.maxArtboards).toBe(1);
    const apiPrompt = buildDesignLaunchPrompt("订单 API", api);
    expect(apiPrompt).toContain("交互式 API Explorer");
    expect(apiPrompt).toContain("authoringGuide");
    expect(apiPrompt).not.toContain("【自动判型");

    const er = inferDesignIntent("帮我做一份会员积分的数据库建表 DDL 设计");
    expect(er.archetype).toBe("spec");
    expect(er.focus).toBe("single-er");
    expect(er.maxArtboards).toBe(1);

    const diagram = inferDesignIntent("画一张支付回调状态机流程图");
    expect(diagram.archetype).toBe("diagram");
    expect(diagram.focus).toBe("diagram");
    expect(diagram.suggestedRepoMode).toBe("none");
    const diagramPrompt = buildDesignLaunchPrompt("支付回调状态机", diagram);
    expect(diagramPrompt).toContain("矢量图");
    expect(diagramPrompt).toContain('design_create(archetype="diagram", bindCurrentSpace=true)');
    expect(diagramPrompt).toContain("authoringGuide");
    expect(diagramPrompt).not.toContain("【自动判型");
    expect(diagramPrompt).not.toContain("≥48px");

    const fullSpec = inferDesignIntent("设计完整的跨服务订单结算技术方案（含表结构和 API）");
    expect(fullSpec.archetype).toBe("spec");
    expect(fullSpec.focus).toBe("full-spec");
    expect(fullSpec.maxArtboards).toBe(4);
    const fullSpecPrompt = buildDesignLaunchPrompt("订单结算方案", fullSpec);
    expect(fullSpecPrompt).toContain("纯内容");
    expect(fullSpecPrompt).toContain("不硬凑 4 板");
    expect(fullSpecPrompt).not.toContain("01 业务流程时序");

    const motion = inferDesignIntent("设计一套按钮微交互和弹窗转场动效");
    expect(motion.archetype).toBe("ui");
    expect(motion.focus).toBe("motion-lab");
    const motionPrompt = buildDesignLaunchPrompt("微交互动效", motion, "obsidian-dark");
    expect(motionPrompt).toContain("--dc-motion-scale");
    expect(motionPrompt).toContain("dc:replay");
    expect(motionPrompt).toContain('theme="obsidian-dark"');
    expect(motionPrompt).not.toContain("design/references/");

    const spatial = inferDesignIntent("做一个无限横屏连线讲解画板，讲清整个订单履约架构");
    expect(spatial.archetype).toBe("diagram");
    expect(spatial.focus).toBe("spatial-flow");
    const spatialPrompt = buildDesignLaunchPrompt("订单履约讲解", spatial);
    expect(spatialPrompt).toContain("connections");
    expect(spatialPrompt).toContain("storyOrder");

    const demo = inferDesignIntent("帮我设计一个订单管理后台");
    expect(demo.archetype).toBe("ui");
    expect(demo.focus).toBe("app-demo");
    const demoPrompt = buildDesignLaunchPrompt("订单管理后台", demo);
    expect(demoPrompt).toContain("app.html");
    expect(demoPrompt).toContain("window.__dcState");
  });

  it("honors explicit user overrides without silent misrouting", () => {
    const overridden = inferDesignIntent("帮我设计一个订单 API", { archetype: "ui", focus: "single-ui" });
    expect(overridden.archetype).toBe("ui");
    expect(overridden.focus).toBe("single-ui");
  });
});

describe("design guide refresh", () => {
  it("uses the unified 12 plugin tools and documents Demo Mode, __dcState and Motion Lab", () => {
    const guide = designGuide();
    expect(guide).not.toContain("design_add_decision");
    expect(guide).not.toContain("design_submit_review");
    expect(guide).not.toContain("design_add_report");
    expect(guide).not.toContain("design_add_reference");
    expect(guide).not.toContain("design_list");
    expect(guide).toContain("design_mutate");
    expect(guide).toContain("design_transition");
    expect(guide).toContain("window.__dcState");
    expect(guide).toContain("dc:replay");
    expect(guide).toContain("demo.html");
    expect(guide).toContain("duplicate-page-shell");
    expect(guide).toContain("svg-connector-crosses-text");
    expect(guide).toContain(">= 48px");
    expect(guide).toContain(">= 80px");
    expect(guide).toContain("unlabeled-control");
    expect(guide).toContain('include=["diff"]');
    expect(guide).toContain('include=["guide"]');
    expect(guide).not.toContain("links.json");
    expect(guide).not.toContain("comments.json");
    expect(guide).not.toContain("defaults to the 电脑 view");
  });
});

describe("cross-board __dcState & live motion bootstrap", () => {
  it("injects synchronous initial state and matchMedia override before runtime in desktop & mobile srcdoc", () => {
    const html = "<!doctype html><html><head><title>T</title></head><body><h1>Hi</h1></body></html>";
    const desktopDoc = buildSrcdoc(html, { initialState: { user: "Alice", count: 3 }, motion: { speed: 0.25, reduced: true } });
    expect(desktopDoc).toContain("window.__dcState=");
    expect(desktopDoc).toContain('"user":"Alice"');
    expect(desktopDoc).toContain("window.__dcSetReducedMotion=");
    expect(desktopDoc).toContain('"speed":0.25');
    expect(desktopDoc).toContain('"reduced":true');

    const mobileDoc = previewHtml(html, { initialState: { tab: "orders" }, motion: { speed: 0.1, reduced: false } });
    expect(mobileDoc).toContain("window.__dcState=");
    expect(mobileDoc).toContain('"tab":"orders"');
    expect(mobileDoc).toContain('"speed":0.1');
  });

  it("instruments exported share HTML idempotently with __dcState, motion controls and demo.html redirect", () => {
    const raw = "<!doctype html><html><head><title>A</title></head><body><main>OK</main></body></html>";
    const once = injectDesignShareFrameScript(raw);
    const twice = injectDesignShareFrameScript(once);
    expect(twice).toBe(once);
    expect(once).toContain("/*design-share-boot/1*/");
    expect(once).toContain("window.__dcState=");
    expect(once).toContain("dc:replay");
    expect(once).toContain("window.__dcSetReducedMotion");

    const redirect = renderDemoRedirectHtml("订单后台");
    expect(redirect).toContain("index.html?mode=demo");
  });
});

describe("one-click quality gate RPC & demo.html export bundle", () => {
  it("runs built-in quality gate, attaches HTML report, and exports demo.html alongside index.html", async () => {
    const home = await tempDir("notes-gate-demo-");
    process.env.PASEO_HOME = home;
    const root = "pn:key:test-gate-demo";
    const slug = "order-demo";
    const dir = designDir(root, slug);
    await mkdir(dir, { recursive: true });
    await writeFile(join(designRoot(root), "canvas.json"), JSON.stringify({ version: 1 }));
    await writeFile(
      join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "订单管理后台 Demo",
        kind: "prototype",
        archetype: "ui",
        artboards: [{ id: "app", title: "交互演示", file: "app.html", width: 1440 }],
      }),
    );
    await writeFile(
      join(dir, "app.html"),
      `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>订单管理后台</title>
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
    <h1 data-dc-id="title">订单管理后台</h1>
    <button type="button" data-dc-id="primary-cta">新建订单</button>
  </main>
</body>
</html>`,
    );

    const gate = await runDesignQualityGate({
      root,
      slug,
      store,
      includeExternalUiGate: false,
      attachReport: true,
    });
    expect(gate.passed).toBe(true);
    expect(gate.errors).toBe(0);
    expect(gate.byCategory).toEqual({ html: 0, css: 0, color: 0, svg: 0, a11y: 0 });
    expect(gate.reportId).toBe("r-quality-gate");
    const savedReport = await store.readReportContent(root, slug, "r-quality-gate");
    expect(savedReport.html).toContain("设计体检报告");

    const exportRoot = await tempDir("notes-export-");
    const built = await buildExport(
      { scope: "design", designDir: dir, key: "dsn-testdemo", slug, title: "订单管理后台 Demo" },
      { root: exportRoot },
    );
    const demoHtml = await readFile(join(built.dir, "demo.html"), "utf8");
    const indexHtml = await readFile(join(built.dir, "index.html"), "utf8");
    expect(demoHtml).toContain("index.html?mode=demo");
    expect(indexHtml).toContain('id="mode-demo"');
    expect(indexHtml).toContain('id="demo-capsule"');
    expect(indexHtml).toContain('data-demo-speed="0.1"');
    expect(renderDesignShareHtml(built.snapshot, built.snapshot.designs[0]!)).toContain('id="view-demo"');
  });

  it("validates all 6 built-in themes, spatial connectors/storyOrder, and offline spatial whiteboard export", async () => {
    expect(UI_TOKEN_THEMES).toHaveLength(6);
    for (const id of UI_TOKEN_THEMES) {
      expect(UI_TOKEN_PRESET_CSS[id]).toContain("--color-bg-canvas");
      expect(UI_TOKEN_PRESET_CSS[id]).toContain("--color-accent-primary");
    }

    const parsed = manifestSchema.parse({
      version: 1,
      title: "连线讲解测试",
      kind: "one-pager",
      archetype: "diagram",
      artboards: [
        { id: "n1", title: "01 痛点", file: "n1.html", width: 900, height: 600, x: 0, y: 80 },
        { id: "n2", title: "02 架构", file: "n2.html", width: 900, height: 600, x: 1120, y: 80 },
        { id: "n3", title: "03 落地", file: "n3.html", width: 900, height: 600, x: 2240, y: 80 },
      ],
      connections: [
        { id: "e1", from: "n1", to: "n2", label: "拆解架构", color: "accent", style: "emphasis" },
        { id: "e2", from: "n2", to: "n3", label: "工程落地", color: "success" },
      ],
      storyOrder: ["n1", "n2", "n3"],
    });
    expect(computeStoryOrder(["n1", "n2", "n3"], parsed.connections, parsed.storyOrder)).toEqual(["n1", "n2", "n3"]);
    const routed = routeConnection(
      parsed.connections![0]!,
      { x: 0, y: 80, width: 900, height: 600 },
      { x: 1120, y: 80, width: 900, height: 600 },
    );
    expect(routed.d).toMatch(/^M 900\.0 380\.0 C /);
    expect(routed.labelX).toBeCloseTo(1010, 0);

    expect(() => manifestSchema.parse({
      ...parsed,
      connections: [{ id: "bad", from: "n1", to: "n1" }],
    })).toThrow();

    const dir = await tempDir("notes-spatial-src-");
    await writeFile(join(dir, "design.json"), JSON.stringify(parsed));
    await writeFile(join(dir, "n1.html"), "<!doctype html><html><body><h1>N1</h1></body></html>");
    await writeFile(join(dir, "n2.html"), "<!doctype html><html><body><h1>N2</h1></body></html>");
    await writeFile(join(dir, "n3.html"), "<!doctype html><html><body><h1>N3</h1></body></html>");
    const exportRoot = await tempDir("notes-spatial-exp-");
    const built = await buildExport(
      { scope: "design", designDir: dir, key: "dsn-spatial", slug: "flow-demo", title: "连线讲解测试" },
      { root: exportRoot },
    );
    const html = await readFile(join(built.dir, "index.html"), "utf8");
    expect(html).toContain('id="view-spatial"');
    expect(html).toContain('id="spatial-edges"');
    expect(html).toContain('id="ink-overlay"');
    expect(html).toContain('"connections":[{"id":"e1"');
  });

  it("reports path-outside-design errors for both escaped CSS and escaped HTML in runDesignQualityGate", async () => {
    const home = await tempDir("notes-gate-escape-");
    process.env.PASEO_HOME = home;
    const root = "pn:key:test-gate-escape";
    const slug = "escape-check";
    const dir = designDir(root, slug);
    await mkdir(dir, { recursive: true });
    await writeFile(join(designRoot(root), "canvas.json"), JSON.stringify({ version: 1 }));

    const outsideDir = await tempDir("notes-gate-outside-");
    const outsideCss = join(outsideDir, "secret.css");
    const outsideHtml = join(outsideDir, "secret.html");
    await writeFile(outsideCss, "body { background: url(https://evil.example/x.png); }", "utf8");
    await writeFile(outsideHtml, "<!doctype html><html><body><script>fetch('/x')</script></body></html>", "utf8");

    await symlink(outsideCss, join(dir, "escape.css"));
    await symlink(outsideHtml, join(dir, "p2.html"));
    await writeFile(
      join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Escape Gate Test",
        kind: "prototype",
        archetype: "ui",
        artboards: [
          { id: "p1", title: "P1", file: "p1.html", width: 1280 },
          { id: "p2", title: "P2", file: "p2.html", width: 1280 },
        ],
      }),
    );
    await writeFile(
      join(dir, "p1.html"),
      `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="escape.css"><link rel="stylesheet" href="../traversal.css"><style>@media (max-width: 820px){body{padding:8px}}</style></head><body><main data-dc-id="m"><h1>P1</h1></main></body></html>`,
      "utf8",
    );

    const gate = await runDesignQualityGate({
      root,
      slug,
      store,
      includeExternalUiGate: false,
    });
    expect(gate.passed).toBe(false);
    expect(gate.issues.some((i) => i.code === "path-outside-design" && i.category === "css" && i.file === "escape.css")).toBe(true);
    expect(gate.issues.some((i) => i.code === "path-outside-design" && i.category === "css" && i.file === "../traversal.css")).toBe(true);
    expect(gate.issues.some((i) => i.code === "path-outside-design" && i.category === "html" && i.artboardId === "p2")).toBe(true);
    expect(gate.byCategory?.css).toBeGreaterThanOrEqual(2);
    expect(gate.byCategory?.html).toBeGreaterThanOrEqual(1);
  });
});
