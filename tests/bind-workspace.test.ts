import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";
import { LaunchService } from "../server/launch";
import type { NoteFields } from "../shared/schema";

let root = "", store: BoardStore, launches: LaunchService;
const fields: NoteFields = { kind: "task", title: "绑定测试", body: "临时", status: "todo", priority: "normal", pinned: false, parentId: null, poolId: "__inbox__", workType: "requirement" };
const workspace = { id: "wks_external", name: "外部工作区", title: "外部工作区", projectId: "prj_web", projectDisplayName: "web-app", workspaceDirectory: "/tmp/external", status: "running", activityAt: "2026-10-12T01:00:00.000Z", statusEnteredAt: "2026-10-12T00:00:00.000Z", internal: false };
const agent = { id: "agent_1", workspaceId: workspace.id, provider: "claude", status: "idle", title: "外部会话", createdAt: "2026-10-12T00:00:00.000Z", updatedAt: "2026-10-12T01:00:00.000Z", lastUserMessageAt: null, archivedAt: null, background: false, labels: {} };
const paseo = { workspaces: { list: async () => ({ entries: [workspace] }) }, agents: { list: async () => ({ entries: [{ agent }] }) } } as never;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "notes-bind-")); store = new BoardStore(root); launches = new LaunchService(store, undefined, join(root, "launches")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe.sequential("linking an existing workspace", () => {
  it("deduplicates conversation messages and lets AI refine the draft title, type and pool", async () => {
    const raw = "你查一查线上昨天和今天的数据，现在分析一下，看看现在是什么情况。";
    const seen: Array<{ title?: string; body: string; pools: unknown }> = [];
    const fake = {
      agents: {
        ref: () => ({
          refresh: async () => ({ title: "分析线上昨日与今日数据现状" }),
          timeline: { refetch: async () => ({ entries: [
            { item: { type: "user_message", text: raw } },
            { item: { type: "user_message", text: raw } },
            { item: { type: "user_message", text: "补充：看下成功率" } },
            { item: { type: "assistant_message", text: "好的" } },
          ] }) },
        }),
        list: async () => ({ entries: [] }),
      },
    } as never;
    const draft = await launches.draftFromAgent("agent-space", fake, {
      pools: [{ id: "pool-online", name: "线上问题" }],
      analyze: async (input) => {
        seen.push({ title: input.title, body: input.body, pools: input.pools });
        return { source: "ai", suggestion: { title: "分析线上昨日与今日数据现状", workType: "requirement", priority: "normal", tags: [], poolId: "pool-online" } };
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ title: "分析线上昨日与今日数据现状", pools: [{ id: "pool-online", name: "线上问题" }] });
    expect(seen[0]!.body).toBe(`${raw}\n\n补充：看下成功率`);
    expect(draft).toEqual({
      title: "分析线上昨日与今日数据现状",
      body: `${raw}\n\n补充：看下成功率`,
      workType: "requirement",
      poolId: "pool-online",
    });
  });

  it("falls back to a usable agent title instead of truncating the raw message when AI fails", async () => {
    const raw = "你查一查线上昨天和今天的数据，现在分析一下，看看现在是什么情况。";
    const fake = {
      agents: {
        ref: () => ({
          refresh: async () => ({ title: "分析线上昨日与今日数据现状" }),
          timeline: { refetch: async () => ({ entries: [{ item: { type: "user_message", text: raw } }] }) },
        }),
        list: async () => ({ entries: [] }),
      },
    } as never;
    const draft = await launches.draftFromAgent("agent-space", fake, {
      pools: [], analyze: async () => { throw new Error("AI timeout"); },
    });
    expect(draft.title).toBe("分析线上昨日与今日数据现状");

    const placeholder = {
      agents: {
        ref: () => ({
          refresh: async () => ({ title: "新对话" }),
          timeline: { refetch: async () => ({ entries: [{ item: { type: "user_message", text: raw } }] }) },
        }),
        list: async () => ({ entries: [] }),
      },
    } as never;
    const cleaned = await launches.draftFromAgent("agent-space", placeholder, { pools: [] });
    expect(cleaned.title).toBe("线上昨天和今天的数据");
    expect(cleaned.title).not.toBe(raw);
  });
  it("writes one bound record, lists it for the note and removes it on unbind", async () => {
    const created = await store.write({ projectId: "__inbox__", requestId: "create-0001", operation: { type: "create", fields } });
    const record = await launches.bind({ itemId: created.itemId, sourceProjectId: "__inbox__", workspaceId: workspace.id }, paseo);
    expect(record).toMatchObject({ itemId: created.itemId, workspaceId: workspace.id, agentId: agent.id, stage: "started", bound: true });
    const listed = await launches.records({ itemId: created.itemId, paseo });
    expect(listed.records).toHaveLength(1);
    expect(listed.records[0]).toMatchObject({ bound: true, workspaceId: workspace.id });
    expect((await launches.bind({ itemId: created.itemId, sourceProjectId: "__inbox__", workspaceId: workspace.id }, paseo)).launchId).toBe(record.launchId);
    await launches.unbind(record.launchId);
    expect((await launches.records({ itemId: created.itemId, paseo })).records).toHaveLength(0);
  });

  it("allows multiple tasks to share one Space while keeping bind idempotent per task", async () => {
    const first = await store.write({ projectId: "__inbox__", requestId: "create-0002", operation: { type: "create", fields } });
    const second = await store.write({ projectId: "__inbox__", requestId: "create-0003", operation: { type: "create", fields: { ...fields, title: "第二个任务" } } });
    expect(await launches.bindableWorkspaces(paseo)).toHaveLength(1);
    await launches.bind({ itemId: first.itemId, sourceProjectId: "__inbox__", workspaceId: workspace.id }, paseo);
    expect(await launches.bindableWorkspaces(paseo)).toHaveLength(1);
    await launches.bind({ itemId: second.itemId, sourceProjectId: "__inbox__", workspaceId: workspace.id }, paseo);
    const notes = await launches.notesForWorkspace(workspace.id);
    expect(notes.map(n => n.itemId).sort()).toEqual([first.itemId, second.itemId].sort());
  });
});
