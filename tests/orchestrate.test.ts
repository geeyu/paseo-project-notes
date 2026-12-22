import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardItem } from "../shared/board";
import type { LaunchOptions } from "../shared/launch";
import { chooseRepoId, noteLaunchInput, orchestrationInput, resolveNoteRepoId } from "../server/orchestrate";
import { DEFAULT_WORKFLOW_CONFIG, WorkflowStore } from "../server/workflows";
import { mergeWorkflowConfig } from "../shared/workflows";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

const project = { id: "prj_demo", name: "示例项目", path: "/repo/demo", kind: "git" };
const now = "2026-12-03T00:00:00.000Z";
const item = (id: string, title: string, body: string, parentId: string | null = null): BoardItem => ({
  id, projectId: project.id, revision: 1, kind: "task", title, body, status: "todo", priority: "normal", pinned: false,
  createdAt: now, updatedAt: now, deletedAt: null, parentId,
});
const options: LaunchOptions = {
  projects: [project], project,
  providers: [{ id: "omp", label: "omp", status: "ready", error: null, defaultModeId: null,
    models: [{ id: "m", label: "M", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null }], modes: [] }],
  agents: [{ id: "implementation", name: "实现", provider: "omp", model: "m", modeId: null, thinkingOptionId: null }],
};

const childId = "00000000-0000-4000-8000-000000000002";
const parentId = "00000000-0000-4000-8000-000000000001";
const input = { launchId: "launch-0001", sourceProjectId: project.id, itemId: childId, projectId: project.id };

describe("orchestration prompt", () => {
  it("leads a subtask's prompt with its parent title and body", () => {
    const child = item(childId, "补一条重试提示", "子任务正文");
    const parent = item(parentId, "父任务标题", "父任务正文");
    const prompt = orchestrationInput(input, child, options, null, parent).prompt;
    expect(prompt.startsWith("【父任务】父任务标题\n父任务正文\n\n")).toBe(true);
    expect(prompt).toContain("补一条重试提示");
    expect(prompt).toContain("子任务正文");
  });

  it("adds no parent context for a root card or a removed parent", () => {
    const child = item(childId, "根任务", "正文");
    expect(orchestrationInput(input, child, options, null, null).prompt).not.toContain("【父任务】");
  });

  it("keeps a huge parent body from pushing the prompt past the limit", () => {
    const child = item(childId, "子任务", "子任务正文");
    const parent = item(parentId, "父任务", "长".repeat(40_000));
    const prompt = orchestrationInput(input, child, options, null, parent).prompt;
    expect(prompt.length).toBeLessThanOrEqual(32_000);
    expect(prompt.startsWith("【父任务】父任务\n")).toBe(true);
    expect(prompt).toContain("…");
  });
});

describe("design stage brief", () => {
  it("appends the rendered designDoc template to design stages and leaves other stages alone", () => {
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      templates: { designDoc: "设计说明：{title}（{pool}）" },
      workflows: { default: "custom", items: { custom: { name: "自定义", stages: [{ id: "run", role: "orchestrator", labels: { "design-canvas/enabled": "true" } }] } } },
    });
    const prompt = orchestrationInput({ ...input, workflow: "custom" }, item(childId, "画流程", "正文"), options, null, null, config, { pool: "Web 应用" }).prompt;
    expect(prompt.endsWith("\n\n设计说明：画流程（Web 应用）")).toBe(true);
    const plain = orchestrationInput({ ...input, workflow: "custom" }, item(childId, "画流程", "正文"), options, null, null, { ...config, templates: { ...config.templates, designDoc: "  " } }).prompt;
    expect(plain).not.toContain("设计说明");
    const direct = orchestrationInput({ ...input, workflow: "direct" }, item(childId, "直接做", "正文"), options, null, null, DEFAULT_WORKFLOW_CONFIG).prompt;
    expect(direct).not.toContain("design_submit_review");
    const designStage = orchestrationInput({ ...input, workflow: "design-first" }, item(childId, "先设计", "正文"), options, null, null, DEFAULT_WORKFLOW_CONFIG).prompt;
    expect(designStage).toContain(DEFAULT_WORKFLOW_CONFIG.templates.designDoc);
    expect(designStage).not.toContain("V0 概念设计");
    expect(DEFAULT_WORKFLOW_CONFIG.templates.designDoc.length).toBeLessThan(120);
  });

  it("budgets every body copy when the design brief also includes {body}", () => {
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      templates: { task: "{title}\n{body}", designDoc: "—— 设计阶段要求 ——\n正文：{body}\n设计说明结尾" },
      workflows: { default: "custom", items: { custom: { name: "自定义", stages: [{ id: "run", role: "orchestrator", labels: { "design-canvas/enabled": "true" } }] } } },
    });
    const prompt = orchestrationInput({ ...input, workflow: "custom" }, item(childId, "长正文", "长".repeat(40_000)), options, null, null, config).prompt;
    expect(prompt.length).toBeLessThanOrEqual(32_000);
    expect(prompt).toContain("—— 设计阶段要求 ——\n正文：");
    expect(prompt.endsWith("\n设计说明结尾")).toBe(true);
  });

  it("keeps the design brief whole when the fixed structure alone exceeds the prompt limit", () => {
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      templates: { task: "长".repeat(33_000) + "\n{title}\n{body}", designDoc: "—— 设计说明结尾 ——" },
      workflows: { default: "custom", items: { custom: { name: "自定义", stages: [{ id: "run", role: "orchestrator", labels: { "design-canvas/enabled": "true" } }] } } },
    });
    const prompt = orchestrationInput({ ...input, workflow: "custom" }, item(childId, "标题", "正文"), options, null, null, config).prompt;
    expect(prompt.length).toBeLessThanOrEqual(32_000);
    expect(prompt.endsWith("\n\n—— 设计说明结尾 ——")).toBe(true);
  });

  it("budgets a prepended sync note so the design brief survives a huge body", () => {
    const syncNote = "先同步手记：{itemId}｜{title}\n";
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      templates: { syncNote, designDoc: "—— 设计阶段要求 ——\n标题：{title}｜池：{pool}\n正文摘要：{body}\n设计说明结尾" },
      workflows: { default: "custom", items: { custom: { name: "自定义", stages: [{ id: "run", role: "orchestrator", syncNote: true, labels: { "design-canvas/enabled": "true" } }] } } },
    });
    const title = "超长正文的任务";
    const prompt = orchestrationInput({ ...input, workflow: "custom" }, item(childId, title, "长".repeat(40_000)), options, "/plugin/bin/notes.mjs", null, config, { pool: "Web 应用" }).prompt;
    expect(prompt.length).toBeLessThanOrEqual(32_000);
    expect(prompt.startsWith(`先同步手记：${childId}｜${title}\n`)).toBe(true);
    expect(prompt).toContain("—— 设计阶段要求 ——\n标题：超长正文的任务｜池：Web 应用\n正文摘要：");
    expect(prompt.endsWith("\n设计说明结尾")).toBe(true);
  });
});

describe("design brief", () => {
  it("appends the brief typed in 新建设计 to the first prompt and keeps it whole under the prompt limit", () => {
    const prompt = orchestrationInput({ ...input, workflow: "design-first", brief: "登录页与注册流程" }, item(childId, "画流程", "正文"), options, null, null, DEFAULT_WORKFLOW_CONFIG).prompt;
    expect(prompt.endsWith("\n\n【设计要求】\n登录页与注册流程")).toBe(true);
    const longBrief = "设计".repeat(1500);
    const long = orchestrationInput({ ...input, workflow: "design-first", brief: longBrief }, item(childId, "长正文", "长".repeat(40_000)), options, null, null, DEFAULT_WORKFLOW_CONFIG).prompt;
    expect(long.length).toBeLessThanOrEqual(32_000);
    expect(long.endsWith(`\n\n【设计要求】\n${longBrief}`)).toBe(true);
  });
});

describe("prompt and idea launches", () => {
  it("uses the note text as the task and the first ready Agent", () => {
    const prompt = { ...item(childId, "写一条 CHANGELOG", "把 0.20.0 的变化写成 CHANGELOG"), kind: "prompt" as const };
    const launch = noteLaunchInput(input, prompt, options);
    expect(launch).toMatchObject({ projectId: project.id, title: "写一条 CHANGELOG", prompt: "把 0.20.0 的变化写成 CHANGELOG", isolation: "worktree", profileId: "implementation" });
  });

  it("falls back to the title when the body is empty", () => {
    const idea = { ...item(childId, "优化登录流程", ""), kind: "idea" as const };
    expect(noteLaunchInput(input, idea, options).prompt).toBe("优化登录流程");
  });
});

describe("choosing a repository", () => {
  it("prefers the explicit choice, then the note's repository, then the pool's order", () => {
    const valid = new Set(["first", "note", "pool-a", "pool-b"]);
    expect(chooseRepoId(["missing", "note", "pool-a"], valid)).toBe("note");
    expect(chooseRepoId(["missing", "pool-b"], valid)).toBe("pool-b");
    expect(chooseRepoId(["missing"], valid)).toBeNull();
  });

  it("resolves the pool's ordered repositories between the note and the fallbacks", () => {
    const valid = new Set(["explicit", "note", "pool-a", "pool-b", "first"]);
    expect(resolveNoteRepoId({ explicit: "explicit", noteRepoId: "note", poolRepoIds: ["pool-a", "pool-b"], firstProjectId: "first" }, valid)).toBe("explicit");
    expect(resolveNoteRepoId({ noteRepoId: "note", poolRepoIds: ["pool-a", "pool-b"], firstProjectId: "first" }, valid)).toBe("note");
    expect(resolveNoteRepoId({ noteRepoId: null, poolRepoIds: ["missing", "pool-b", "pool-a"], firstProjectId: "first" }, valid)).toBe("pool-b");
    expect(resolveNoteRepoId({ noteRepoId: null, poolRepoIds: [], firstProjectId: "first" }, valid)).toBe("first");
  });
});

describe("configured workflow stages", () => {
  it("renders the task template, injects stage skills and labels, and maps the role to a profile", async () => {
    const root = await mkdtemp(join(tmpdir(), "notes-skill-")); roots.push(root);
    await mkdir(join(root, "demo"), { recursive: true });
    await writeFile(join(root, "demo", "SKILL.md"), "SKILL_BODY_MARKER");
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      roles: { orchestrator: "review" },
      skills: { roots: [root], default: [] },
      workflows: {
        default: "custom",
        items: {
          custom: {
            name: "定制流程",
            stages: [{
              id: "run", role: "orchestrator", skills: ["demo"], syncNote: true,
              template: "{syncNote}【自定义】{pool} · {title}\n{body}", labels: { "design-canvas/enabled": "true" },
            }],
          },
        },
      },
    });
    const task = item(childId, "实现登录", "详细正文");
    const withReview = { ...options, agents: [...options.agents, { id: "review", name: "审查", provider: "omp", model: "m", modeId: null, thinkingOptionId: null }] };
    const launch = orchestrationInput({ ...input, workflow: "custom" }, task, withReview, "/plugin/bin/notes.mjs", null, config, { pool: "Web 应用", poolId: "pool-ai" });
    expect(launch).toMatchObject({ profileId: "review", defId: "custom", workflowStage: "run", workflowVersion: 1, poolId: "pool-ai", poolName: "Web 应用", labels: { "design-canvas/enabled": "true" } });
    expect(launch.prompt).toContain(`node "/plugin/bin/notes.mjs" update ${childId} --status doing`);
    expect(launch.prompt).toContain("【自定义】Web 应用 · 实现登录\n详细正文");
    // Default skillMode is "pointer" (progressive disclosure): injects the verified SKILL.md path instead of dumping the body.
    expect(launch.prompt).toContain(`- demo: ${join(root, "demo", "SKILL.md")}`);
    expect(launch.prompt).not.toContain("SKILL_BODY_MARKER");
    // Explicit inline mode embeds the full SKILL.md body.
    const inlineConfig = mergeWorkflowConfig(config, { skills: { mode: "inline" } });
    const inlineLaunch = orchestrationInput({ ...input, workflow: "custom" }, task, withReview, "/plugin/bin/notes.mjs", null, inlineConfig, { pool: "Web 应用", poolId: "pool-ai" });
    expect(inlineLaunch.prompt).toContain("[skill: demo]\nSKILL_BODY_MARKER");
  });

  it("lets an explicit profileId win and fails clearly on a missing role or skill", async () => {
    const config = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { roles: { orchestrator: null }, workflows: { default: "direct", items: { direct: { name: "直接", stages: [{ id: "run", role: "orchestrator" }] } } } });
    expect(() => orchestrationInput(input, item(childId, "任务", "正文"), options, null, null, config)).toThrow(/角色 orchestrator/);
    expect(orchestrationInput({ ...input, profileId: "implementation" }, item(childId, "任务", "正文"), options, null, null, config)).toMatchObject({ profileId: "implementation" });
    const missingSkill = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, {
      roles: { orchestrator: "implementation" },
      skills: { roots: [join(tmpdir(), "definitely-absent-skill-root")] },
      workflows: { default: "direct", items: { direct: { name: "直接", stages: [{ id: "run", role: "orchestrator", skills: ["nope"] }] } } },
    });
    expect(() => orchestrationInput(input, item(childId, "任务", "正文"), options, null, null, missingSkill)).toThrow(/技能 nope/);
  });

  it("falls back to the first ready Agent for auto, empty and legacy role presets", () => {
    const note = item(childId, "任务", "正文");
    const auto = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { roles: { orchestrator: "auto" }, workflows: { default: "direct", items: { direct: { name: "直接", stages: [{ id: "run", role: "orchestrator" }] } } } });
    expect(orchestrationInput(input, note, options, null, null, auto)).toMatchObject({ profileId: "implementation" });
    const legacy = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { roles: { orchestrator: "implementation" }, workflows: { default: "direct", items: { direct: { name: "直接", stages: [{ id: "run", role: "orchestrator" }] } } } });
    const renamed = { ...options, agents: [{ ...options.agents[0]!, id: "design", name: "设计" }] };
    expect(orchestrationInput(input, note, renamed, null, null, legacy)).toMatchObject({ profileId: "design" });
    const empty = mergeWorkflowConfig(DEFAULT_WORKFLOW_CONFIG, { roles: { orchestrator: "" }});
    expect(orchestrationInput(input, note, renamed, null, null, empty)).toMatchObject({ profileId: "design" });
    // No Agent 配置 at all: fall back to the first ready provider without a profile.
    const none = { ...options, agents: [] };
    expect(orchestrationInput(input, note, none, null, null, empty)).toMatchObject({ profileId: null, provider: "omp", model: "m" });
    // No ready provider: clear error rather than a silent failure.
    const down = { ...options, providers: options.providers.map(provider => ({ ...provider, status: "error" })) };
    expect(() => orchestrationInput(input, note, down, null, null, empty)).toThrow(/所选 provider 当前不可用/);
  });

  it("loads a stored workflow config and validates revisions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "notes-workflow-store-")); roots.push(dir);
    await writeFile(join(dir, "workflows.json"), JSON.stringify({ revision: 1, workflows: { default: "direct", items: { direct: { name: "改名", stages: [{ id: "run", agent: "implementation" }] } } } }));
    const config = (await new WorkflowStore(dir).read()).config;
    expect(orchestrationInput(input, item(childId, "任务", "正文"), options, null, null, config)).toMatchObject({ profileId: "implementation" });
  });
});
