import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADMIN_TOOL_DESCRIPTIONS, AdminService } from "../server/admin-service";
import { checkPages } from "../server/canvas/check";
import {
  designAuthoringGuide,
  designGuide,
  GUIDE_START,
  LEGACY_GUIDE_START,
  starterArtboardHtml,
} from "../server/canvas/guide";
import { designRoot } from "../server/canvas/paths";
import { refreshGuide } from "../server/canvas/store-core";
import { pluginDataRoot } from "../server/store";
import { buildAdminSchemaPayload } from "../shared/admin-contract";
import type { DesignArchetype } from "../shared/canvas/design";
import { UI_TOKEN_THEMES } from "../shared/canvas/themes";
import { applyTweaksPrompt, commentsPrompt, handoffPrompt, newDesignPrompt, tweaksPrompt } from "../shared/canvas/prompts";

describe("AI Canvas Authoring Guide, Starter HTML, Tool Feedback & Prompts", () => {
  let home: string;
  let prevHome: string | undefined;
  let env: Record<string, string | undefined>;
  let service: AdminService;

  beforeEach(async () => {
    prevHome = process.env.PASEO_HOME;
    home = await mkdtemp(path.join(tmpdir(), "project-notes-guide-"));
    process.env.PASEO_HOME = home;
    env = { ...process.env, PASEO_HOME: home };
    await mkdir(pluginDataRoot(env), { recursive: true });
    service = new AdminService({ env });
  });

  afterEach(async () => {
    service.boards.close();
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  it("returns archetype-scoped authoringGuide from design_create without leaking unrelated archetypes or stale rules", async () => {
    const diagram = await service.createDesign({
      slug: "pay-flow",
      title: "支付状态机",
      archetype: "diagram",
      artboards: [{ id: "flow", title: "状态流转", width: 1280 }],
    });
    const spec = await service.createDesign({
      slug: "order-api",
      title: "订单接口设计",
      archetype: "spec",
      artboards: [{ id: "api", title: "API 契约", width: 1440 }],
    });
    const ui = await service.createDesign({
      slug: "order-console",
      title: "订单控制台",
      archetype: "ui",
      theme: "minimal-tool",
      artboards: [{ id: "app", title: "主界面", file: "app.html", width: 1440 }],
    });

    // Diagram guide: focused on SVG + spatial flow, no UI tokens/Motion/spec sections.
    expect(diagram.authoringGuide).toContain(diagram.designId);
    expect(diagram.authoringGuide).toContain(diagram.directory);
    expect(diagram.authoringGuide).toContain("flow.html");
    expect(diagram.authoringGuide).toContain("当前形态创作指南（diagram）");
    expect(diagram.authoringGuide).toContain("viewBox");
    expect(diagram.authoringGuide).toContain("storyOrder");
    expect(diagram.authoringGuide).not.toContain("tokens.css");
    expect(diagram.authoringGuide).not.toContain("app.html");
    expect(diagram.authoringGuide).not.toContain("dc:replay");
    expect(diagram.authoringGuide).not.toContain("00 总览与决策");

    // Spec guide: focused on repo conventions, organic splitting & add_decision, no UI/Motion/spatial sections.
    expect(spec.authoringGuide).toContain(spec.designId);
    expect(spec.authoringGuide).toContain("当前形态创作指南（spec）");
    expect(spec.authoringGuide).toContain("不强制 4 板");
    expect(spec.authoringGuide).toContain('design_mutate(op="add_decision")');
    expect(spec.authoringGuide).toContain("00 总览与决策");
    expect(spec.authoringGuide).not.toContain("tokens.css");
    expect(spec.authoringGuide).not.toContain("app.html");
    expect(spec.authoringGuide).not.toContain("dc:replay");
    expect(spec.authoringGuide).not.toContain("storyOrder");

    // UI guide: focused on app.html / tokens.css / motion hooks, no diagram SVG spacing or spec rules.
    expect(ui.authoringGuide).toContain(ui.designId);
    expect(ui.authoringGuide).toContain("tokens.css");
    expect(ui.authoringGuide).toContain("当前形态创作指南（ui）");
    expect(ui.authoringGuide).toContain("app.html");
    expect(ui.authoringGuide).toContain("dc:replay");
    expect(ui.authoringGuide).toContain("--dc-motion-scale");
    expect(ui.authoringGuide).not.toContain("storyOrder");
    expect(ui.authoringGuide).not.toContain("≥48px");
    expect(ui.authoringGuide).not.toContain("不强制 4 板");

    // None of the guides emit stale contradictions or legacy storage names.
    for (const guide of [diagram.authoringGuide, spec.authoringGuide, ui.authoringGuide]) {
      expect(guide).toContain("window.__dcState");
      expect(guide).toContain("design_check");
      expect(guide).not.toContain("defaults to the 电脑 view");
      expect(guide).not.toContain("defaults to 电脑 view");
      expect(guide).not.toContain("links.json");
      expect(guide).not.toContain("comments.json");
    }

    // Without placement context, omits placement section cleanly.
    const minimal = designAuthoringGuide({ archetype: "spec" });
    expect(minimal).not.toContain("本次设计落点");
    expect(minimal).toContain("当前形态创作指南（spec）");
  });

  it("writes README.md on design_create and upgrades legacy English READMEs via refreshGuide without touching user READMEs", async () => {
    const created = await service.createDesign({
      slug: "readme-check",
      title: "README Check",
      archetype: "spec",
      artboards: [{ id: "main", title: "主画板", width: 1440 }],
    });
    const designReadme = await readFile(path.join(created.directory, "README.md"), "utf8");
    expect(designReadme.startsWith(GUIDE_START)).toBe(true);
    expect(designReadme).toContain("当前形态要点（spec");
    expect(designReadme).not.toContain("links.json");
    expect(designReadme).not.toContain("comments.json");

    // 1. Missing README.md -> written with GUIDE_START
    const root1 = "pn:key:guide-fresh";
    const dir1 = designRoot(root1, undefined, env);
    await mkdir(dir1, { recursive: true });
    await refreshGuide(root1, undefined, env);
    const freshReadme = await readFile(path.join(dir1, "README.md"), "utf8");
    expect(freshReadme).toBe(designGuide());
    expect(freshReadme.startsWith(GUIDE_START)).toBe(true);

    // 2. Legacy English README starting with LEGACY_GUIDE_START -> upgraded cleanly
    const root2 = "pn:key:guide-legacy";
    const dir2 = designRoot(root2, undefined, env);
    await mkdir(dir2, { recursive: true });
    await writeFile(path.join(dir2, "README.md"), `${LEGACY_GUIDE_START}\n\nOld English content.\n`, "utf8");
    await refreshGuide(root2, undefined, env);
    const upgradedReadme = await readFile(path.join(dir2, "README.md"), "utf8");
    expect(upgradedReadme.startsWith(GUIDE_START)).toBe(true);
    expect(upgradedReadme).not.toContain("Old English content.");

    // 3. Custom user-authored README -> preserved untouched
    const root3 = "pn:key:guide-custom";
    const dir3 = designRoot(root3, undefined, env);
    await mkdir(dir3, { recursive: true });
    const customText = "# My Team Design Notes\n\nCustom instructions that must not be overwritten.\n";
    await writeFile(path.join(dir3, "README.md"), customText, "utf8");
    await refreshGuide(root3, undefined, env);
    expect(await readFile(path.join(dir3, "README.md"), "utf8")).toBe(customText);
  });

  it("produces 0-error design_check-passing starter HTML across diagram, spec, and ui (with and without theme)", async () => {
    const archetypes: DesignArchetype[] = ["diagram", "spec", "ui"];

    // Verify direct checkPages on every archetype without theme
    for (const archetype of archetypes) {
      const html = starterArtboardHtml({ title: "测试设计", artboardTitle: "主画板", archetype });
      const findings = checkPages([{ file: "main.html", html, reflow: true }], { archetype });
      expect(findings.filter((f) => f.level === "error"), `${archetype} (no theme) errors`).toEqual([]);
      expect(findings, `${archetype} (no theme) findings`).toEqual([]);
    }

    // Verify end-to-end design_create + design_check across archetypes (without theme and with every built-in theme)
    for (const archetype of archetypes) {
      const plain = await service.createDesign({
        slug: `starter-${archetype}-plain`,
        title: `Starter ${archetype}`,
        archetype,
        artboards: [{ id: "main", title: "主画板", width: 1440 }],
      });
      const plainCheck = await service.checkDesign({ designId: plain.designId });
      expect(plainCheck.errors, `${archetype} plain`).toBe(0);
      expect(plainCheck.warnings, `${archetype} plain warnings`).toBe(0);
      expect(plainCheck.fixSummary).toEqual([]);
      expect(plainCheck.nextStep).toContain("submit_review");
    }

    for (const theme of UI_TOKEN_THEMES) {
      const themed = await service.createDesign({
        slug: `starter-ui-${theme}`,
        title: `Themed ${theme}`,
        archetype: "ui",
        theme,
        artboards: [{ id: "app", title: "交互原型", file: "app.html", width: 1440 }],
      });
      const themedCheck = await service.checkDesign({ designId: themed.designId });
      expect(themedCheck.errors, `ui theme=${theme}`).toBe(0);
      expect(themedCheck.warnings, `ui theme=${theme} warnings`).toBe(0);
    }

    const themedDiagram = await service.createDesign({
      slug: "starter-diagram-themed",
      title: "Themed Diagram",
      archetype: "diagram",
      theme: "obsidian-dark",
      artboards: [{ id: "flow", title: "流程图", width: 1280 }],
    });
    const themedDiagramCheck = await service.checkDesign({ designId: themedDiagram.designId });
    expect(themedDiagramCheck.errors).toBe(0);
    expect(themedDiagramCheck.warnings).toBe(0);
  });

  it("attaches archetype-tailored authoringGuide via pm_get(entity='design', include=['guide'])", async () => {
    const created = await service.createDesign({
      slug: "existing-spec",
      title: "支付重构方案",
      archetype: "spec",
      artboards: [
        { id: "arch", title: "系统边界", width: 1440 },
        { id: "api", title: "接口契约", width: 1440 },
      ],
    });

    const guideOnly = await service.get({
      entity: "design",
      id: created.designId,
      include: ["guide"],
    }) as Record<string, unknown>;
    expect(guideOnly.authoringGuide).toEqual(expect.any(String));
    expect(guideOnly.authoringGuide as string).toContain(created.designId);
    expect(guideOnly.authoringGuide as string).toContain(created.directory);
    expect(guideOnly.authoringGuide as string).toContain("arch.html");
    expect(guideOnly.authoringGuide as string).toContain("api.html");
    expect(guideOnly.authoringGuide as string).toContain("当前形态创作指南（spec）");
    expect(guideOnly.manifest).toBeUndefined();

    const withManifest = await service.get({
      entity: "design",
      id: created.designId,
      include: ["guide", "manifest"],
    }) as Record<string, unknown>;
    expect(withManifest.authoringGuide).toEqual(guideOnly.authoringGuide);
    expect(withManifest.manifest).toBeDefined();

    // Omitting "guide" does not attach authoringGuide unnecessarily
    const withoutGuide = await service.get({
      entity: "design",
      id: created.designId,
      include: ["manifest"],
    }) as Record<string, unknown>;
    expect(withoutGuide.authoringGuide).toBeUndefined();
  });

  it("returns sorted fixSummary and actionable nextStep from design_check for clean, warning-only, and error designs", async () => {
    const created = await service.createDesign({
      slug: "check-feedback",
      title: "Check Feedback",
      archetype: "ui",
      artboards: [{ id: "main", title: "主页面", width: 1440 }],
    });

    // 1. Clean (0 errors, 0 warnings)
    const clean = await service.checkDesign({ designId: created.designId });
    expect(clean.errors).toBe(0);
    expect(clean.warnings).toBe(0);
    expect(clean.fixSummary).toEqual([]);
    expect(clean.nextStep).toContain("0 错");
    expect(clean.nextStep).toContain("submit_review");

    // 2. Warnings only (0 errors, >0 warnings)
    await writeFile(
      path.join(created.directory, "main.html"),
      `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Warn Only</title>
<style>
  :root { --bg: #f2f4f7; --ink: #111827; }
  body { margin: 0; background-color: var(--bg); color: var(--ink); font-size: 15px; }
  .hint { font-size: 10px; }
  @media (max-width: 820px) { body { padding: 12px; } }
</style>
</head>
<body>
  <main data-dc-id="root"><p class="hint">小字警告</p></main>
</body>
</html>`,
      "utf8",
    );
    const warnOnly = await service.checkDesign({ designId: created.designId });
    expect(warnOnly.errors).toBe(0);
    expect(warnOnly.warnings).toBeGreaterThan(0);
    expect(warnOnly.fixSummary.some((item) => item.rule === "tiny-text" && item.level === "warn" && item.count === 1)).toBe(true);
    expect(warnOnly.nextStep).toContain("0 个阻塞错误");
    expect(warnOnly.nextStep).toContain("submit_review");

    // 3. Blocking errors + warnings -> errors sorted before warnings in fixSummary and named in nextStep
    await writeFile(
      path.join(created.directory, "main.html"),
      `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Broken Page</title>
<script src="https://cdn.example.com/lib.js"></script>
<style>
  .tiny { font-size: 9px; }
</style>
</head>
<body>
  <main>
    <button type="button"></button>
    <button type="button"></button>
  </main>
</body>
</html>`,
      "utf8",
    );
    const broken = await service.checkDesign({ designId: created.designId });
    expect(broken.errors).toBeGreaterThan(0);
    expect(broken.warnings).toBeGreaterThan(0);
    expect(broken.fixSummary.length).toBeGreaterThan(0);
    const firstWarnIdx = broken.fixSummary.findIndex((item) => item.level === "warn");
    const lastErrorIdx = broken.fixSummary.map((item) => item.level).lastIndexOf("error");
    expect(lastErrorIdx).toBeGreaterThanOrEqual(0);
    expect(firstWarnIdx).toBeGreaterThan(lastErrorIdx);
    const unlabeled = broken.fixSummary.find((item) => item.rule === "unlabeled-control");
    expect(unlabeled).toMatchObject({ rule: "unlabeled-control", level: "error", category: "a11y", count: 2 });
    expect(unlabeled!.hint.length).toBeGreaterThan(0);
    expect(broken.nextStep).toContain("阻塞错误");
    expect(broken.nextStep).toContain("unlabeled-control×2");
    expect(broken.nextStep).toContain("design_check");
  });

  it("never emits broken /README.md or /<slug>/ paths when directory is empty and drops stale comments.json advice", () => {
    const emptyDirPrompt = newDesignPrompt("画个登录页", "");
    expect(emptyDirPrompt).toContain("画个登录页");
    expect(emptyDirPrompt).toContain("design_create");
    expect(emptyDirPrompt).toContain("authoringGuide");
    expect(emptyDirPrompt).toContain("window.__dcState");
    expect(emptyDirPrompt).not.toContain("/README.md");
    expect(emptyDirPrompt).not.toContain("/<slug>/");
    expect(emptyDirPrompt).not.toContain("defaults to the 电脑 view");
    expect(emptyDirPrompt).not.toContain("keep state in memory");

    const commentsEmptyDir = commentsPrompt(
      "login-page",
      null,
      [
        {
          id: "c-1",
          number: 1,
          body: "把主按钮文案改短一点",
          status: "pending",
          createdAt: 1_700_000_000_000,
          anchor: {
            artboardId: "main",
            tag: "button",
            dcId: "submit-btn",
            path: "button",
            text: "立即登录账户",
            html: '<button data-dc-id="submit-btn">立即登录账户</button>',
            rect: { x: 0, y: 0, width: 120, height: 44 },
          },
        },
      ],
      "",
    );
    expect(commentsEmptyDir).toContain("login-page");
    expect(commentsEmptyDir).toContain("window.__dcState");
    expect(commentsEmptyDir).toContain('design_mutate(op="resolve_comments")');
    expect(commentsEmptyDir).not.toContain("/login-page/");
    expect(commentsEmptyDir).not.toContain("comments.json");

    const tweaksEmptyDir = tweaksPrompt("login-page", null, "");
    expect(tweaksEmptyDir).toContain('design_mutate(op="set_tweaks")');
    expect(tweaksEmptyDir).not.toContain("/login-page/");
    expect(tweaksEmptyDir).not.toContain("/README.md");

    const applyEmptyDir = applyTweaksPrompt(
      "login-page",
      {
        version: 1,
        title: "登录页",
        kind: "prototype",
        artboards: [{ id: "main", title: "登录", file: "main.html", width: 1440 }],
        tweaks: [{ id: "accent", label: "主色", var: "--accent", type: "color", default: "#1d4ed8" }],
      },
      { accent: "#0f766e" },
      "",
    );
    expect(applyEmptyDir).toContain('design_mutate(op="set_tweaks")');
    expect(applyEmptyDir).not.toContain("/login-page/");

    // Tool descriptions stay synced with SQLite graph, authoringGuide, include=["guide"], and fixSummary/nextStep.
    expect(ADMIN_TOOL_DESCRIPTIONS.design_create).toContain("authoringGuide");
    expect(ADMIN_TOOL_DESCRIPTIONS.design_create).toContain("README.md");
    expect(ADMIN_TOOL_DESCRIPTIONS.pm_get).toContain('include: ["guide"]');
    expect(ADMIN_TOOL_DESCRIPTIONS.pm_link).toContain("plugin SQLite graph");
    expect(ADMIN_TOOL_DESCRIPTIONS.pm_link).not.toContain("links.json");
    expect(ADMIN_TOOL_DESCRIPTIONS.design_check).toContain("fixSummary");
    expect(ADMIN_TOOL_DESCRIPTIONS.design_check).toContain("nextStep");
  });

  it("never emits fabricated paseo-notes.db or stale links.json / taxonomy.json storage claims across guides, schema manifest, and bundled SKILL.md", async () => {
    const schemaPayload = buildAdminSchemaPayload("paseo-project-notes", "0.24.0");
    const serializedSchema = JSON.stringify(schemaPayload);
    const bundledSkill = await readFile(path.resolve(__dirname, "..", "skills", "project-notes", "SKILL.md"), "utf8");
    const guides = [
      designGuide(),
      designGuide("diagram"),
      designGuide("spec"),
      designGuide("ui"),
      designAuthoringGuide({ archetype: "diagram" }),
      designAuthoringGuide({ archetype: "spec" }),
      designAuthoringGuide({ archetype: "ui" }),
    ];

    for (const text of [...guides, serializedSchema, bundledSkill]) {
      expect(text).not.toContain("paseo-notes.db");
      expect(text).not.toContain("links.json");
      expect(text).not.toContain("taxonomy.json");
    }
    expect(bundledSkill).not.toContain("prompts.json");
    expect(bundledSkill).toContain("boards/boards.sqlite");
    expect(designGuide()).toContain("boards/boards.sqlite");

    for (const entity of ["project", "task", "idea", "prompt", "link"] as const) {
      expect(schemaPayload.entities[entity]?.storage, `entities.${entity}.storage`).toBe("boards/boards.sqlite");
    }
    expect(schemaPayload.entities.space?.storage).toContain("boards/boards.sqlite");
  });

  it("normalizes empty and trailing-slash directories cleanly in handoffPrompt", () => {
    const base = {
      slug: "checkout-flow",
      manifest: null,
      manifestError: null,
      links: [],
      comments: [],
    };

    const emptyDir = handoffPrompt({ ...base, directory: "" });
    expect(emptyDir).toContain("设计标识：checkout-flow");
    expect(emptyDir).not.toContain("/checkout-flow/");
    expect(emptyDir).not.toContain("设计目录：/");

    const whitespaceDir = handoffPrompt({ ...base, directory: "   " });
    expect(whitespaceDir).toContain("设计标识：checkout-flow");
    expect(whitespaceDir).not.toContain("/checkout-flow/");

    const trailingSlash = handoffPrompt({ ...base, directory: "foo/bar/" });
    expect(trailingSlash).toContain("设计目录：foo/bar/checkout-flow/");
    expect(trailingSlash).not.toContain("foo/bar//checkout-flow/");

    const multiTrailingSlash = handoffPrompt({ ...base, directory: "  /designs///  " });
    expect(multiTrailingSlash).toContain("设计目录：/designs/checkout-flow/");
    expect(multiTrailingSlash).not.toContain("/designs//checkout-flow/");
  });
});
