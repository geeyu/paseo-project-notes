import { describe, expect, it } from "vitest";
import type { BoardItem } from "../shared/board";
import type { LaunchOptions } from "../shared/launch";
import { chooseRepoId, noteLaunchInput, orchestrationInput } from "../server/orchestrate";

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
});
