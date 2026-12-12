import { describe, expect, it } from "vitest";
import { inferFields, type InferInput } from "../shared/infer";

const pools = [{ id: "pool-ai", name: "AI 伴学" }, { id: "pool-ops", name: "运维" }];
const modules = [{ id: "module-camp", poolId: "pool-ai", name: "训练营" }];

function input(overrides: Partial<InferInput> = {}): InferInput {
  return { body: "", kind: "task", pools, modules, knownTags: [], ...overrides };
}

describe("inferFields", () => {
  it("takes the first Chinese line, without Markdown, as the title", () => {
    const result = inferFields(input({ body: "# 修复登录崩溃\n用户反馈点击就闪退。" }));
    expect(result.title).toBe("修复登录崩溃");
    expect(result.workType).toBe("bug");
    expect(result.priority).toBe("high");
  });

  it("skips leading images and URLs and takes the first real line", () => {
    const result = inferFields(input({ body: "![截图](https://cdn.example.com/a.png)\nhttps://example.com/issue/1\n真正的标题。后面还有一句" }));
    expect(result.title).toBe("真正的标题");
    expect(result.title).not.toContain("http");
  });

  it("keeps a link's text but drops its URL", () => {
    const result = inferFields(input({ body: "[登录页](https://example.com/login) 打不开" }));
    expect(result.title).toBe("登录页 打不开");
  });

  it("classifies bug wording and an urgent priority", () => {
    const result = inferFields(input({ body: "导入配置时全部失败" }));
    expect(result.workType).toBe("bug");
    expect(result.priority).toBe("high");
  });

  it("recognizes failure wording that is not the word 修复", () => {
    const result = inferFields(input({ body: "打开设置页白屏，重启后仍然无法进入" }));
    expect(result.workType).toBe("bug");
  });

  it("classifies a page that does not respond as a bug", () => {
    expect(inferFields(input({ body: "查看详情页没反应，返回后列表也不刷新" })).workType).toBe("bug");
  });

  it("classifies upgrade and cleanup wording as chore", () => {
    const result = inferFields(input({ body: "升级依赖并整理文档" }));
    expect(result.workType).toBe("chore");
    expect(result.priority).toBe("normal");
  });

  it("defaults to requirement", () => {
    expect(inferFields(input({ body: "接入新的数据源" })).workType).toBe("requirement");
  });

  it("fills pool and module on one unique module hit", () => {
    const result = inferFields(input({ body: "训练营里的任务需要排期" }));
    expect(result.moduleId).toBe("module-camp");
    expect(result.poolId).toBe("pool-ai");
  });

  it("does not fill a module whose name is ambiguous", () => {
    const result = inferFields(input({
      body: "训练营里的任务需要排期",
      modules: [
        { id: "module-a", poolId: "pool-ai", name: "训练营" },
        { id: "module-b", poolId: "pool-ops", name: "训练营" },
      ],
    }));
    expect(result.moduleId).toBeNull();
    expect(result.poolId).toBeNull();
  });

  it("classifies from the title when the body is empty", () => {
    const result = inferFields(input({ title: "修复登录页崩溃", body: "" }));
    expect(result.title).toBe("");
    expect(result.workType).toBe("bug");
    expect(result.priority).toBe("high");
  });

  it("returns an empty title and no placement for an empty body", () => {
    const result = inferFields(input());
    expect(result.title).toBe("");
    expect(result.tags).toEqual([]);
    expect(result.poolId).toBeNull();
    expect(result.moduleId).toBeNull();
  });

  it("truncates a long title to 60 characters", () => {
    const result = inferFields(input({ body: "长".repeat(80) }));
    expect(Array.from(result.title)).toHaveLength(60);
  });

  it("collects #tags and at most three known tags present in the text", () => {
    const result = inferFields(input({
      body: "排查 #性能 与 #崩溃，涉及 甲 乙 丙 丁",
      knownTags: ["甲", "乙", "丙", "丁", "性能"],
    }));
    expect(result.tags).toEqual(["性能", "崩溃", "甲", "乙", "丙"]);
  });
});
