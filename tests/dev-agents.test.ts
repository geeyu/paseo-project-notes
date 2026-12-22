import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boundAgentIdsFrom, resolveTaskDevAgentIds, resolveTaskDevAgents } from "../server/dev-agents";
import { DesignStatusService } from "../server/design-status";
import { buildDesignLibraryView } from "../server/design-library-view";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const itemId = "11111111-1111-4111-8111-111111111111";
const key = `note-${itemId}`;

describe("resolveTaskDevAgents", () => {
  it("uses one rule for labelled Paseo agents and launch records", () => {
    const records = [
      { itemId, agentId: "agent-launch", stage: "started", archivedAt: null, bound: false, workflowStage: "implement" },
      { itemId, agentId: "agent-bound", stage: "started", archivedAt: null, bound: true, workflowStage: "implement" },
      { itemId, agentId: "agent-design", stage: "started", archivedAt: null, workflowStage: "design" },
      { itemId, agentId: "agent-old", stage: "started", archivedAt: "2026-01-01T00:00:00.000Z", workflowStage: "implement" },
      { itemId: "other-note", agentId: "agent-other", stage: "started", archivedAt: null, workflowStage: "implement" },
    ];
    const taskAgents = [
      { agent: { id: "agent-launch", title: "实现页", status: "idle", labels: { "project-notes.item-id": itemId } } },
      { agent: { id: "agent-bound", title: "绑定对话", status: "idle", labels: { "project-notes.item-id": itemId } } },
      { agent: { id: "agent-design", title: "设计页", status: "idle", labels: { "project-notes.item-id": itemId, "design-canvas/enabled": "true" } } },
      { agent: { id: "agent-archived", status: "idle", archivedAt: "2026-01-01T00:00:00.000Z", labels: { "project-notes.item-id": itemId } } },
      { agent: { id: "agent-fresh", title: "新实现", status: "running", labels: { "project-notes.item-id": itemId } } },
    ];
    expect([...boundAgentIdsFrom(records, itemId)]).toEqual(["agent-bound"]);
    expect(resolveTaskDevAgents({ itemId, launchRecords: records, taskAgents }).map(agent => agent.agentId).sort())
      .toEqual(["agent-fresh", "agent-launch"]);
    expect(resolveTaskDevAgentIds(records, itemId, new Set(["agent-launch"]))).toEqual(["agent-launch"]);
  });

  it("keeps design status and the library view in agreement on active development agents", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "pn-dev-agents-"));
    directories.push(home);
    const previous = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const designs = path.join(home, "plugin-data", "paseo-project-notes", "designs");
      const dir = path.join(designs, key, "checkout");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "design.json"), JSON.stringify({
        version: 1, title: "结算页", kind: "prototype",
        artboards: [{ id: "home", title: "首页", file: "home.html", width: 390 }],
      }), "utf8");
      await writeFile(path.join(dir, "home.html"), "<h1>首页</h1>", "utf8");
      await writeFile(path.join(dir, "workflow.json"), JSON.stringify({
        version: 1, state: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", pendingChanges: [],
        baselines: [{ version: "v1.0", commit: "abcdef123456", approvedAt: "2026-12-19T00:00:00.000Z", changes: [], syncedAgentIds: [] }],
        decisions: [], updatedAt: "2026-12-19T00:00:00.000Z",
      }), "utf8");
      const records = [
        { launchId: "launch-active01", itemId, agentId: "agent-dev", stage: "started", archivedAt: null, bound: false, workflowStage: "implement", at: "2026-12-19T00:00:00.000Z", workspaceId: "ws-1", error: null },
        { launchId: "launch-bound01", itemId, agentId: "agent-bound", stage: "started", archivedAt: null, bound: true, workflowStage: "implement", at: "2026-12-19T00:01:00.000Z", workspaceId: "ws-2", error: null },
        { launchId: "launch-design1", itemId, agentId: "agent-design", stage: "started", archivedAt: null, workflowStage: "design", at: "2026-12-19T00:02:00.000Z", workspaceId: "ws-3", error: null },
      ];
      const activeAgentIds = new Set(["agent-dev", "agent-bound", "agent-design"]);
      const status = await new DesignStatusService({ root: () => designs, noteLaunchRecords: async () => records })
        .status([itemId], { activeAgentIds });
      expect(status[itemId]?.needsDevSync).toBe(true);
      const view = await buildDesignLibraryView({
        readBoards: async () => [],
        readLaunchRecords: async () => ({ records: records as never }),
        listActiveAgentIds: async () => activeAgentIds,
      });
      expect(view.designs.find(entry => entry.slug === "checkout")?.needsDevSync).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previous;
    }
  });
});
