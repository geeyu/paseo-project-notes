import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { ActiveAgentDirectory } from "../server/active-agents";
import { DesignStatusService } from "../server/design-status";

type Paseo = PluginHandlerContext["paseo"];

describe("ActiveAgentDirectory (SWR + singleflight + live subscribe)", () => {
  it("deduplicates concurrent refreshes and serves stale snapshot while revalidating", async () => {
    let clock = 10_000;
    let calls = 0;
    const holders: { emit: ((update: unknown) => void) | null } = { emit: null };
    const paseo = {
      agents: {
        list: vi.fn(async () => {
          calls += 1;
          return {
            entries: [{ agent: { id: `agent-${calls}`, archivedAt: null } }],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        }),
        subscribe: vi.fn((cb: (update: unknown) => void) => {
          holders.emit = cb;
          return () => { holders.emit = null; };
        }),
      },
    } as unknown as Paseo;

    const dir = new ActiveAgentDirectory({ ttlMs: 15_000, now: () => clock });
    // Concurrent cold calls share a single list() RPC (singleflight)
    const [a, b] = await Promise.all([dir.list(paseo), dir.list(paseo)]);
    expect(calls).toBe(1);
    expect(a?.has("agent-1")).toBe(true);
    expect(b?.has("agent-1")).toBe(true);

    // Live subscription updates cached set immediately without re-listing
    holders.emit?.({ kind: "upsert", agent: { id: "agent-live", archivedAt: null } });
    const live = await dir.list(paseo);
    expect(calls).toBe(1);
    expect(live?.has("agent-live")).toBe(true);

    holders.emit?.({ kind: "upsert", agent: { id: "agent-live", archivedAt: "2026-12-22T00:00:00Z" } });
    const afterArchive = await dir.list(paseo);
    expect(afterArchive?.has("agent-live")).toBe(false);

    // After TTL expiry, returns stale immediately (SWR) and refreshes in background
    clock += 20_000;
    const stale = await dir.list(paseo);
    expect(stale?.has("agent-1")).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(2);
    const fresh = await dir.list(paseo);
    expect(fresh?.has("agent-2")).toBe(true);
    dir.stop();
  });

  it("skips activeAgentIds and launch record lookups completely when notes have no active baseline", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "pn-lazy-design-status-"));
    try {
      const designDir = path.join(root, "note-item-draft", "draft-slug");
      mkdirSync(designDir, { recursive: true });
      writeFileSync(path.join(designDir, "design.json"), JSON.stringify({ title: "草稿页", artboards: [] }));
      writeFileSync(
        path.join(designDir, "workflow.json"),
        JSON.stringify({
          schemaVersion: 1,
          state: "drafting",
          activeBaseline: null,
          workingVersion: "v0.1",
          baselines: [],
          decisions: [],
          pendingChanges: [],
        }),
      );

      const loadLaunches = vi.fn(async () => []);
      const loadActiveAgents = vi.fn(async () => new Set(["a1"]));
      const service = new DesignStatusService({
        root: () => root,
        noteLaunchRecords: loadLaunches,
      });

      const res = await service.status(["item-empty", "item-draft"], { activeAgentIds: loadActiveAgents });
      expect(res["item-empty"]).toBeNull();
      expect(res["item-draft"]?.lifecycleState).toBe("drafting");
      expect(res["item-draft"]?.needsDevSync).toBe(false);
      // Neither launch records nor daemon agent list was touched
      expect(loadLaunches).not.toHaveBeenCalled();
      expect(loadActiveAgents).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
