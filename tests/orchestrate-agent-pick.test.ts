import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardItem } from "../shared/board";
import type { LaunchOptions } from "../shared/launch";
import { noteLaunchInput, orchestrationInput } from "../server/orchestrate";

let tempHome: string | null = null;
let savedPaseoHome: string | undefined;

beforeAll(async () => {
  savedPaseoHome = process.env.PASEO_HOME;
  tempHome = await mkdtemp(join(tmpdir(), "project-notes-pick-"));
  process.env.PASEO_HOME = tempHome;
});

afterAll(async () => {
  if (savedPaseoHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = savedPaseoHome;
  if (tempHome) {
    await rm(tempHome, { recursive: true, force: true });
    tempHome = null;
  }
});

const project = { id: "prj_demo", name: "示例项目", path: "/repo/demo", kind: "git" };
const now = "2026-12-17T00:00:00.000Z";
const item = (): BoardItem => ({
  id: "00000000-0000-4000-8000-000000000009", projectId: project.id, revision: 1, kind: "task", title: "补证书下载入口", body: "正文", status: "todo", priority: "normal", pinned: false,
  createdAt: now, updatedAt: now, deletedAt: null, parentId: null,
});
const options: LaunchOptions = {
  projects: [project], project,
  providers: [{ id: "omp", label: "omp", status: "ready", error: null, defaultModeId: "full",
    models: [{ id: "m", label: "M", isDefault: true, thinkingOptions: [], defaultThinkingOptionId: null }], modes: [{ id: "full", label: "Full Access" }] }],
  agents: [
    { id: "implementation", name: "实现", provider: "omp", model: "m", modeId: "full", thinkingOptionId: null },
    { id: "review", name: "审查", provider: "omp", model: "m", modeId: "plan", thinkingOptionId: null },
  ],
};
const input = { launchId: "launch-pick-01", sourceProjectId: project.id, itemId: "00000000-0000-4000-8000-000000000009", projectId: project.id };

describe("手工挑选 Agent 配置", () => {
  it("orchestrate 用显式选中的 profileId", () => {
    const launch = orchestrationInput({ ...input, profileId: "review" }, item(), options, null, null);
    expect(launch).toMatchObject({ profileId: "review", modeId: "plan" });
  });
  it("不传时仍是 实现", () => {
    expect(orchestrationInput(input, item(), options, null, null)).toMatchObject({ profileId: "implementation", modeId: "full" });
  });
  it("普通会话同样接受 profileId", () => {
    const prompt = { ...item(), kind: "prompt" as const };
    expect(noteLaunchInput({ ...input, profileId: "review" }, prompt, options).profileId).toBe("review");
    expect(noteLaunchInput(input, prompt, options).profileId).toBe("implementation");
  });
});
