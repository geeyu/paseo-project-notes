import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { designDocTemplate, issuesForWorkflow, mergeWorkflowConfig, PROMPT_LIMIT, promptWithDesignDoc, renderStageDesignDoc, renderTemplate, resolveStage, resolveStageProfileId, templatePlaceholderCount, WorkflowError, validateWorkflowConfig } from "../shared/workflows";
import { DEFAULT_WORKFLOW_CONFIG, WorkflowStore, formatSkillGuidance, resolveDesignStageSkills, resolveHandoffSkills, resolveSkill } from "../server/workflows";
import { closeUnifiedDb, openUnifiedDb, setMeta, setMetaJson, unifiedDbPath } from "../server/unified-db";
import { handoffPrompt, newDesignPrompt } from "../shared/canvas/prompts";

const roots: string[] = [];
afterEach(async () => {
  closeUnifiedDb();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function temp(prefix = "notes-workflows-") { const value = await mkdtemp(join(tmpdir(), prefix)); roots.push(value); return value; }

describe("workflow templates", () => {
  it("renders placeholders in one pass without re-expanding substituted bodies", () => {
    expect(renderTemplate("【任务】{title}\n{body}", { title: "标题", body: "正文里的 {title} 不再展开" }))
      .toBe("【任务】标题\n正文里的 {title} 不再展开");
    expect(renderTemplate("{{pool.name}}", { "pool.name": "Web 应用" })).toBe("Web 应用");
    expect(() => renderTemplate("未知变量 {nope}", {})).toThrow(WorkflowError);
  });

  it("merges user overrides over the shipped defaults key by key", () => {
    const merged = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { space: { concurrent: 3 }, templates: { task: "任务：{title}" } });
    expect(merged.space).toMatchObject({ mode: "per-task", isolation: "worktree", concurrent: 3 });
    expect(merged.templates.task).toBe("任务：{title}");
    expect(merged.templates.analyze).toBe(DEFAULT_WORKFLOW_CONFIG.templates.analyze);
    expect(merged.workflows.items.direct?.name).toBe("通用直接实现");
  });

  it("ships only generic defaults: no private skill or prompt text", () => {
    const raw = JSON.stringify(DEFAULT_WORKFLOW_CONFIG);
    expect(DEFAULT_WORKFLOW_CONFIG.skills.default).toEqual([]);
    expect(raw).not.toContain("skill://");
    expect(raw).not.toContain("notes.mjs");
    expect(raw).toContain("{cli}");
    expect(raw).toContain("{itemId}");
  });

  it("ships a one-line design brief and auto roles instead of legacy hardcoded presets", () => {
    const doc = DEFAULT_WORKFLOW_CONFIG.templates.designDoc;
    expect(doc).toContain("design_transition");
    expect(doc).not.toContain("V0 概念设计");
    expect(doc).not.toContain("V4 交付与验收");
    expect(doc.split("\n")).toHaveLength(1);
    expect(doc.length).toBeLessThan(120);
    expect(DEFAULT_WORKFLOW_CONFIG.roles).toEqual({ orchestrator: "auto", designer: "auto" });
    expect(DEFAULT_WORKFLOW_CONFIG.roles.reviewer).toBeUndefined();
  });

  it("keeps an already-included design brief whole when clipping an oversized task", () => {
    const doc = "——设计说明结尾文字——";
    expect(doc.length).toBe(12);
    const taskText = "长".repeat(31_990) + "\n\n" + doc;
    const prompt = promptWithDesignDoc(taskText, doc);
    expect(prompt.length).toBeLessThanOrEqual(PROMPT_LIMIT);
    expect(prompt.endsWith(doc)).toBe(true);
    expect(promptWithDesignDoc("短任务", doc)).toBe(`短任务\n\n${doc}`);
  });

  it("renders the design-stage brief only for design stages with a non-blank template", () => {
    const stage = { id: "design", role: "designer", labels: { "design-canvas/enabled": "true" } };
    const vars = { id: "00000000", itemId: "00000000-0000-4000-8000-000000000001", title: "登录流程", body: "正文", pool: "Web 应用", cli: "/bin/notes.mjs" };
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { templates: { designDoc: "设计：{title}/{id}/{pool}/{cli}\n{body}" } });
    expect(designDocTemplate(config, stage)).toBe("设计：{title}/{id}/{pool}/{cli}\n{body}");
    expect(renderStageDesignDoc(config, stage, vars)).toBe("设计：登录流程/00000000/Web 应用//bin/notes.mjs\n正文");
    expect(renderStageDesignDoc(config, { id: "run", role: "orchestrator" }, vars)).toBe("");
    expect(renderStageDesignDoc(mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { templates: { designDoc: "  " } }), stage, vars)).toBe("");
    expect(templatePlaceholderCount("{body} {title} {{body}} {parent.body}", "body")).toBe(2);
  });

  it("resolves stage roles with auto/legacy fallback and rejects only unmapped or missing literal profiles", () => {
    const stage = { id: "run", role: "orchestrator" };
    expect(resolveStageProfileId(stage, { orchestrator: "implementation" })).toBe("implementation");
    expect(resolveStageProfileId(stage, { orchestrator: "implementation" }, ["implementation"])).toBe("implementation");
    expect(() => resolveStageProfileId(stage, {})).toThrow(/角色 orchestrator/);
    // "auto", empty and legacy presets Paseo no longer offers fall back to the first available profile.
    expect(resolveStageProfileId(stage, { orchestrator: "auto" }, ["review", "implementation"])).toBe("review");
    expect(resolveStageProfileId(stage, { orchestrator: "" }, ["review"])).toBe("review");
    expect(resolveStageProfileId(stage, { orchestrator: "implementation" }, ["review"])).toBe("review");
    expect(resolveStageProfileId(stage, { orchestrator: "auto" }, [])).toBeNull();
    expect(() => resolveStageProfileId({ id: "run", agent: "missing" }, {}, ["implementation"])).toThrow(/missing/);
    expect(resolveStage(DEFAULT_WORKFLOW_CONFIG, "design-first").stage).toMatchObject({ id: "design", labels: { "design-canvas/enabled": "true" } });
    expect(resolveStage(DEFAULT_WORKFLOW_CONFIG, "design-first", "implement").stage.after).toBe("design");
    expect(() => resolveStage(DEFAULT_WORKFLOW_CONFIG, "nope")).toThrow(/工作流 nope/);
  });
});

describe("workflow validation and skills", () => {
  it("reports unmapped roles, invalid template variables, empty stages and missing default", () => {
    const broken = {
      ...DEFAULT_WORKFLOW_CONFIG,
      roles: {},
      workflows: {
        default: "missing",
        items: {
          empty: { name: "空", stages: [] },
          bad: { name: "坏", stages: [{ id: "s", role: "orchestrator", template: "x {unknown}" }] },
        },
      },
    };
    const issues = validateWorkflowConfig(broken, ["implementation"]);
    const codes = issues.map(issue => issue.code);
    expect(codes).toEqual(expect.arrayContaining(["workflow.default_missing", "workflow.empty", "role.unmapped", "template.invalid_variable"]));
    // Filtering by workflow keeps global issues and only that workflow's paths.
    const scoped = validateWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, ["implementation"], "direct");
    expect(scoped).toEqual([]);
    const scopedBroken = validateWorkflowConfig(broken, ["implementation"], "direct");
    expect(scopedBroken.map(issue => issue.path)).toEqual(["workflows/default"]);
    expect(issuesForWorkflow([{ code: "workflow.empty", path: "workflows.items.other.stages", message: "x" }, { code: "x", path: "templates.task", message: "y" }], "direct")).toEqual([{ code: "x", path: "templates.task", message: "y" }]);
    // An `agent: "role:x"` stage points its issues at `.agent`; a `role` stage points at `.role`.
    const agentRole = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      roles: { orchestrator: null },
      workflows: { default: "custom", items: { custom: { name: "自定义", stages: [{ id: "run", agent: "role:orchestrator" }] } } },
    });
    expect(validateWorkflowConfig(agentRole).find(issue => issue.code === "role.unmapped" && issue.path.startsWith("workflows.items.custom."))?.path).toBe("workflows.items.custom.stages.0.agent");
    // A legacy preset no longer offered by Paseo falls back at launch time and is not a validation error.
    const agentMapped = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      roles: { orchestrator: "missing" },
      workflows: { default: "custom", items: { custom: { name: "自定义", stages: [{ id: "run", agent: "role:orchestrator" }] } } },
    });
    expect(validateWorkflowConfig(agentMapped, ["implementation"]).filter(issue => issue.path.startsWith("workflows.items.custom."))).toEqual([]);
    const autoRoles = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { roles: { orchestrator: "auto", designer: "" } });
    expect(validateWorkflowConfig(autoRoles, ["other-profile"]).filter(issue => issue.code === "profile.missing")).toEqual([]);
    const roleStage = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      roles: { orchestrator: null },
      workflows: { default: "custom", items: { custom: { name: "自定义", stages: [{ id: "run", role: "orchestrator" }] } } },
    });
    expect(validateWorkflowConfig(roleStage).find(issue => issue.code === "role.unmapped" && issue.path.startsWith("workflows.items.custom."))?.path).toBe("workflows.items.custom.stages.0.role");
  });

  it("finds a skill in the first matching root and reports a missing skill clearly", async () => {
    const root = await temp();
    await mkdir(join(root, "demo"), { recursive: true });
    await writeFile(join(root, "demo", "SKILL.md"), "# Demo skill\nDo the thing.\n");
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      skills: { roots: [join(root, "absent"), root], default: ["demo"] },
      workflows: { default: "direct", items: { direct: { name: "直接", stages: [{ id: "run", role: "orchestrator", skills: ["demo"] }] } } },
    });
    expect(resolveSkill("demo", config).content).toContain("Do the thing.");
    expect(() => resolveSkill("missing", config)).toThrow(WorkflowError);
    const store = new WorkflowStore(await temp());
    const issues = await store.validate(mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { skills: { roots: [root] }, workflows: { default: "direct", items: { direct: { name: "直接", stages: [{ id: "run", role: "orchestrator", skills: ["missing"] }] } } } }), { availableProfiles: ["implementation"] });
    expect(issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: "skill.missing", message: expect.stringContaining("missing") })]));
  });

  it("formats progressive-disclosure skill pointers for handoff and keeps canvas prompts conflict-free", async () => {
    const root = await temp();
    await mkdir(join(root, "architecture"), { recursive: true });
    await writeFile(join(root, "architecture", "SKILL.md"), "# architecture\nG0-G7");
    await mkdir(join(root, "product"), { recursive: true });
    await writeFile(join(root, "product", "SKILL.md"), "# product");
    await mkdir(join(root, "design"), { recursive: true });
    await writeFile(join(root, "design", "SKILL.md"), "# design");
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      skills: { roots: [root], mode: "pointer" },
      workflows: {
        items: {
          "design-first": {
            name: "先设计再实现",
            stages: [
              { id: "design", role: "designer", labels: { "design-canvas/enabled": "true" }, skills: ["product", "design"] },
              { id: "implement", role: "orchestrator", after: "design", skills: ["architecture"] },
            ],
          },
        },
      },
    });
    expect(resolveDesignStageSkills(config).map(skill => skill.name)).toEqual(["product", "design"]);
    const handoffSkills = resolveHandoffSkills(config);
    expect(handoffSkills.map(skill => skill.name)).toEqual(["architecture"]);
    const guidance = formatSkillGuidance(handoffSkills, config.skills.mode);
    expect(guidance).toContain(`- architecture: ${join(root, "architecture", "SKILL.md")}`);
    expect(guidance).not.toContain("G0-G7");
    const prompt = handoffPrompt({
      slug: "demo", directory: "/designs", manifest: null, manifestError: null,
      links: [], comments: [], skillGuidance: guidance,
    });
    expect(prompt).toContain("适用技能");
    expect(prompt).toContain("architecture");
    expect(prompt).toContain("不再重复追问已拍板项");
    expect(prompt).toContain('op="add_reference"');
    expect(prompt).not.toContain("design_add_reference");
    const techPrompt = handoffPrompt({
      slug: "tech-demo",
      directory: "/designs",
      manifest: {
        version: 1,
        title: "技术方案",
        kind: "one-pager",
        stages: [
          { id: "flow", title: "流程", kind: "flow", order: 0 },
          { id: "db", title: "数据库", kind: "structure", order: 1 },
        ],
        artboards: [{ id: "flow", title: "流程图", file: "flow.html", width: 1280, stageId: "flow" }],
      },
      manifestError: null,
      links: [],
      comments: [],
      skillGuidance: guidance,
    });
    expect(techPrompt).toContain("要求（技术方案设计稿）");
    expect(techPrompt).toContain("技术方案稿无需 UI 像素还原");
    expect(techPrompt).not.toContain("按设计的布局、间距、字体和颜色还原");
    const designPrompt = newDesignPrompt("新建设置页", "/designs");
    expect(designPrompt).toContain("默认产出 1 个推荐方向");
    expect(designPrompt).toContain("authoringGuide");
    expect(designPrompt).not.toContain("V0 概念");
  });
});

describe("workflow store", () => {
  it("falls back to shipped defaults when DB is absent without creating an empty database file", async () => {
    const dir = await temp();
    const store = new WorkflowStore(dir);
    const read = await store.read();
    expect(read.revision).toBe(0);
    expect(read.config).toEqual(DEFAULT_WORKFLOW_CONFIG);
    expect(existsSync(unifiedDbPath(dir))).toBe(false);
  });

  it("reads an override patch with old role presets from SQLite schema_meta without errors", async () => {
    const dir = await temp();
    const db = openUnifiedDb(dir);
    setMetaJson(db, "workflow_config_patch", {
      roles: { orchestrator: "implementation", designer: "implementation", reviewer: "review" },
    });
    setMeta(db, "workflows_revision", "3");
    const store = new WorkflowStore(dir);
    const read = await store.read();
    expect(read.revision).toBe(3);
    expect(read.config.roles.orchestrator).toBe("implementation");
    expect(read.config.templates.designDoc).toBe(DEFAULT_WORKFLOW_CONFIG.templates.designDoc);
    const issues = await store.validate(read.config, { availableProfiles: ["design"], checkSkills: false });
    expect(issues.filter(issue => issue.code === "profile.missing" || issue.code === "role.unmapped")).toEqual([]);
  });

  it("writes and merges user overrides via SQLite schema_meta key by key without creating workflows.json", async () => {
    const dir = await temp();
    const store = new WorkflowStore(dir);
    const written1 = await store.write({ space: { concurrent: 2 } });
    expect(written1.revision).toBe(1);
    expect(written1.config.space.concurrent).toBe(2);
    expect(existsSync(join(dir, "workflows.json"))).toBe(false);

    const written2 = await store.write({ space: { concurrent: 4 } });
    expect(written2.revision).toBe(2);

    const read = await new WorkflowStore(dir).read();
    expect(read.revision).toBe(2);
    expect(read.config.space.concurrent).toBe(4);
    expect(read.config.space.mode).toBe("per-task");
    expect(read.config.space.isolation).toBe("worktree");
  });

  it("falls back safely to shipped defaults if schema_meta contains malformed workflow_config_patch JSON", async () => {
    const dir = await temp();
    setMeta(openUnifiedDb(dir), "workflow_config_patch", "{not-json");
    const read = await new WorkflowStore(dir).read();
    expect(read.config).toEqual(DEFAULT_WORKFLOW_CONFIG);
  });
});
