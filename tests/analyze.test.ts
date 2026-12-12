import { describe, expect, it, vi } from "vitest";
import { analyzeWithDeps, type AnalyzeAgentRequest, type AnalyzeDeps } from "../server/analyze";
import type { AnalyzeInput } from "../shared/analyze";

const pools = [{ id: "pool-ai", name: "AI 伴学" }];
const modules = [{ id: "module-camp", poolId: "pool-ai", name: "训练营" }];

function input(overrides: Partial<AnalyzeInput> = {}): AnalyzeInput {
  return {
    projectId: "project-1",
    body: "线上崩溃：导入配置时全部失败，需要尽快修复这个问题",
    kind: "task",
    pools,
    modules,
    knownTags: [],
    agent: { provider: "anthropic", model: "claude-sonnet-4" },
    ...overrides,
  };
}

function harness(lastMessage: string | null, outcome: { status?: string; error?: string } = {}) {
  const requests: AnalyzeAgentRequest[] = [];
  const createAgent = vi.fn(async (request: AnalyzeAgentRequest) => {
    requests.push(request);
    return { waitForFinish: async () => ({ status: outcome.status ?? "idle", lastMessage, error: outcome.error ?? null }) };
  });
  const deps: AnalyzeDeps = { cwd: "/tmp/project-notes-analyze", createAgent };
  return { deps, requests, createAgent };
}

function aiJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    title: "AI 整理后的标题",
    workType: "chore",
    priority: "normal",
    tags: ["整理"],
    poolName: "AI 伴学",
    moduleName: "训练营",
    ...overrides,
  });
}

describe("analyzeWithDeps", () => {
  it("stays local and never creates an agent without an agent preset", async () => {
    const { deps, createAgent } = harness(aiJson());
    const result = await analyzeWithDeps(input({ agent: undefined }), deps);
    expect(result.source).toBe("local");
    expect(result.error).toBeUndefined();
    expect(result.suggestion?.workType).toBe("bug");
    expect(createAgent).not.toHaveBeenCalled();
  });

  it("uses a title when the body is empty", async () => {
    const { deps, requests } = harness(aiJson());
    const result = await analyzeWithDeps(input({ body: "", title: "修复登录页崩溃并排查 SDK 初始化顺序" }), deps);
    expect(result.source).toBe("ai");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prompt).toContain("修复登录页崩溃并排查 SDK 初始化顺序");
  });

  it("stays local for a body too short to say anything", async () => {
    const { deps, createAgent } = harness(aiJson());
    const result = await analyzeWithDeps(input({ body: "太短" }), deps);
    expect(result.source).toBe("local");
    expect(createAgent).not.toHaveBeenCalled();
  });

  it("uses a valid JSON answer and maps pool and module names back to ids", async () => {
    const { deps, requests } = harness(aiJson());
    const result = await analyzeWithDeps(input(), deps);
    expect(result.source).toBe("ai");
    expect(result.error).toBeUndefined();
    expect(result.suggestion).toEqual({
      title: "AI 整理后的标题",
      workType: "bug",
      priority: "normal",
      tags: ["整理"],
      poolId: "pool-ai",
      moduleId: "module-camp",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      cwd: "/tmp/project-notes-analyze",
      background: true,
      autoArchive: true,
      config: { provider: "anthropic/claude-sonnet-4" },
    });
    expect(requests[0]!.prompt).toContain("只输出");
    expect(Object.keys(requests[0]!.outputSchema.properties as Record<string, unknown>)).toEqual(
      ["title", "workType", "priority", "tags", "poolName", "moduleName"],
    );
  });

  it("lets the matched module's pool win over a mismatched poolName", async () => {
    const { deps } = harness(aiJson({ poolName: "另一个池", moduleName: "训练营" }));
    const result = await analyzeWithDeps(input({
      pools: [{ id: "pool-other", name: "另一个池" }, { id: "pool-ai", name: "AI 伴学" }],
      modules: [{ id: "module-camp", poolId: "pool-ai", name: "训练营" }],
    }), deps);
    expect(result.suggestion).toMatchObject({ poolId: "pool-ai", moduleId: "module-camp" });
  });

  it("accepts a ```json fenced answer", async () => {
    const { deps } = harness("```json\n" + aiJson({ moduleName: null }) + "\n```");
    const result = await analyzeWithDeps(input(), deps);
    expect(result.source).toBe("ai");
    expect(result.suggestion?.moduleId).toBeNull();
    expect(result.suggestion?.title).toBe("AI 整理后的标题");
  });

  it("falls back to local with an error for invalid JSON", async () => {
    const { deps } = harness("这不是 JSON");
    const result = await analyzeWithDeps(input(), deps);
    expect(result.source).toBe("local");
    expect(result.error).toBeTruthy();
    expect(result.suggestion?.workType).toBe("bug");
  });

  it("falls back to local with an error on timeout", async () => {
    const { deps } = harness(null, { status: "timeout" });
    const result = await analyzeWithDeps(input(), deps);
    expect(result.source).toBe("local");
    expect(result.error).toContain("超时");
  });

  it("does not map a pool name that matches more than one pool", async () => {
    const { deps } = harness(aiJson({ poolName: "重名", moduleName: null }));
    const result = await analyzeWithDeps(input({
      pools: [{ id: "pool-a", name: "重名" }, { id: "pool-b", name: "重名" }],
    }), deps);
    expect(result.source).toBe("ai");
    expect(result.suggestion?.poolId).toBeNull();
    expect(result.suggestion?.moduleId).toBeNull();
  });

  it("keeps a defect the text states outright even when the model answers requirement", async () => {
    const { deps } = harness(aiJson({ workType: "requirement" }));
    const result = await analyzeWithDeps(input({ body: "登录页白屏，点登录没反应" }), deps);
    expect(result.source).toBe("ai");
    expect(result.suggestion?.workType).toBe("bug");
  });

  it("takes a bug the model names even when the wording alone does not", async () => {
    const { deps } = harness(aiJson({ workType: "bug" }));
    const result = await analyzeWithDeps(input({ body: "首页统计数字和后台对不上" }), deps);
    expect(result.suggestion?.workType).toBe("bug");
  });

  it("falls back to local with an error when the agent answer misses required fields", async () => {
    const { deps } = harness(JSON.stringify({ title: "缺字段", poolName: null, moduleName: null }));
    const result = await analyzeWithDeps(input(), deps);
    expect(result.source).toBe("local");
    expect(result.error).toBeTruthy();
  });
});
