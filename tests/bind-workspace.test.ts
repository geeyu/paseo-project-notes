import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "../server/store";
import { LaunchService } from "../server/launch";
import type { NoteFields } from "../shared/schema";

let root = "", store: BoardStore, launches: LaunchService;
const fields: NoteFields = { kind: "task", title: "绑定测试", body: "临时", status: "todo", priority: "normal", pinned: false, parentId: null, poolId: "__inbox__", moduleId: null, workType: "requirement" };
const workspace = { id: "wks_external", name: "外部工作区", title: "外部工作区", projectId: "prj_web", projectDisplayName: "web-app", workspaceDirectory: "/tmp/external", status: "running", activityAt: "2026-10-12T01:00:00.000Z", statusEnteredAt: "2026-10-12T00:00:00.000Z", internal: false };
const agent = { id: "agent_1", workspaceId: workspace.id, provider: "claude", status: "idle", title: "外部会话", createdAt: "2026-10-12T00:00:00.000Z", updatedAt: "2026-10-12T01:00:00.000Z", lastUserMessageAt: null, archivedAt: null, background: false, labels: {} };
const paseo = { workspaces: { list: async () => ({ entries: [workspace] }) }, agents: { list: async () => ({ entries: [{ agent }] }) } } as never;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "notes-bind-")); store = new BoardStore(root); launches = new LaunchService(store, undefined, join(root, "launches")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe.sequential("linking an existing workspace", () => {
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

  it("hides workspaces that a launch record already links elsewhere", async () => {
    const created = await store.write({ projectId: "__inbox__", requestId: "create-0002", operation: { type: "create", fields } });
    expect(await launches.bindableWorkspaces(paseo)).toHaveLength(1);
    await launches.bind({ itemId: created.itemId, sourceProjectId: "__inbox__", workspaceId: workspace.id }, paseo);
    expect(await launches.bindableWorkspaces(paseo)).toHaveLength(0);
  });
});
