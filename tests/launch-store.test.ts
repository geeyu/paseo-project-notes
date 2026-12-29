import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BoardItem } from "../shared/board";
import type { LaunchInput } from "../shared/launch";
import { LaunchStore, type Journal } from "../server/launch-store";
import { LinkStore } from "../server/links";
import { SpaceStore } from "../server/space-store";
import { SpacesService } from "../server/spaces";
import type { BoardStore } from "../server/store";
import { closeUnifiedDb, listDomainEvents, openUnifiedDb } from "../server/unified-db";

const ITEM_1 = "00000000-0000-4000-8000-000000000101";
const ITEM_2 = "00000000-0000-4000-8000-000000000102";

const sampleJournal = (patch: Partial<Journal> & { launchId: string }): Journal => ({
  inputHash: "hash-1",
  stage: "started",
  workspaceId: "wks_alpha",
  agentId: "ag_alpha",
  error: null,
  itemId: ITEM_1,
  sourceProjectId: "prj_1",
  projectId: "prj_1",
  isolation: "local",
  createdAt: "2026-12-29T08:00:00.000Z",
  ...patch,
});

const sampleLaunchInput = (launchId: string, itemId = ITEM_1): LaunchInput => ({
  launchId,
  sourceProjectId: "prj_1",
  itemId,
  projectId: "prj_1",
  title: "Queued Launch",
  prompt: "Run checks",
  isolation: "local",
  provider: "example",
  model: "default",
});

describe("LaunchStore (SQLite WAL v2 execution_runs)", () => {
  let root: string;
  let launchesDir: string;
  let store: LaunchStore;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "project-notes-launch-store-v2-"));
    launchesDir = path.join(root, "launches");
    store = new LaunchStore(launchesDir);
  });

  afterEach(() => {
    closeUnifiedDb(root);
    rmSync(root, { recursive: true, force: true });
  });

  it("persists runs in normalized execution_runs with B-tree index queries and zero JSON/lock files", async () => {
    await store.upsert(sampleJournal({ launchId: "launch-idx-001", itemId: ITEM_1, workspaceId: "wks_alpha", stage: "started", createdAt: "2026-12-29T08:00:00.000Z" }));
    await store.upsert(sampleJournal({ launchId: "launch-idx-002", itemId: ITEM_2, workspaceId: "wks_beta", agentId: null, stage: "queued", createdAt: "2026-12-29T09:00:00.000Z" }));
    await store.upsert(sampleJournal({ launchId: "launch-idx-003", itemId: ITEM_1, workspaceId: "wks_beta", agentId: "ag_beta", stage: "started", createdAt: "2026-12-29T10:00:00.000Z" }));

    // Zero launches/*.json, zero *.journal.lock, zero launches directory created on disk
    expect(existsSync(launchesDir)).toBe(false);

    const db = openUnifiedDb(root);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state_documents'").get()).toBeUndefined();

    const itemPlan = (
      db.prepare("EXPLAIN QUERY PLAN SELECT * FROM execution_runs WHERE item_id = ?").all(ITEM_1) as Array<{ detail: string }>
    ).map(r => r.detail).join(" ");
    const wsPlan = (
      db.prepare("EXPLAIN QUERY PLAN SELECT * FROM execution_runs WHERE workspace_id = ?").all("wks_beta") as Array<{ detail: string }>
    ).map(r => r.detail).join(" ");
    const stagePlan = (
      db.prepare("EXPLAIN QUERY PLAN SELECT * FROM execution_runs WHERE stage = ?").all("queued") as Array<{ detail: string }>
    ).map(r => r.detail).join(" ");
    expect(itemPlan).toContain("idx_exec_runs_item");
    expect(wsPlan).toContain("idx_exec_runs_ws");
    expect(stagePlan).toContain("idx_exec_runs_stage");

    // Simulate process restart and verify all indexed queries & batch taskIdsByWorkspaces
    closeUnifiedDb(root);
    const restarted = new LaunchStore(launchesDir);
    expect((await restarted.listByItemId(ITEM_1)).map(r => r.launchId)).toEqual(["launch-idx-003", "launch-idx-001"]);
    expect((await restarted.listByWorkspaceId("wks_beta")).map(r => r.launchId)).toEqual(["launch-idx-003", "launch-idx-002"]);
    expect((await restarted.listByStatus("queued")).map(r => r.launchId)).toEqual(["launch-idx-002"]);
    expect((await restarted.listAll({ limit: 2 })).map(r => r.launchId)).toEqual(["launch-idx-003", "launch-idx-002"]);
    expect((await restarted.getRecordByLaunchId("launch-idx-001"))?.agentId).toBe("ag_alpha");

    const wsTasks = await restarted.taskIdsByWorkspaces(["wks_alpha", "wks_beta"]);
    expect(wsTasks.get("wks_alpha")).toEqual([ITEM_1]);
    expect(wsTasks.get("wks_beta")).toEqual([ITEM_1, ITEM_2]);
  });

  it("stores queued launch inputs inside SQLite execution_runs.queued_input_json (and fallback schema_meta) with zero .queued.json files", async () => {
    const queuedInput = sampleLaunchInput("launch-queued-01", ITEM_1);

    // Case 1: run row already exists -> stored directly in execution_runs.queued_input_json
    await store.save(sampleJournal({ launchId: "launch-queued-01", stage: "queued", agentId: null }));
    await store.saveQueuedInput(queuedInput);

    expect(existsSync(path.join(launchesDir, "launch-queued-01.queued.json"))).toBe(false);
    const db = openUnifiedDb(root);
    const row = db
      .prepare("SELECT queued_input_json FROM execution_runs WHERE launch_id = ?")
      .get("launch-queued-01") as { queued_input_json: string | null } | undefined;
    expect(row?.queued_input_json).toBeTruthy();
    expect(await store.readQueuedInput("launch-queued-01")).toEqual(queuedInput);

    // Updating the journal row preserves queued_input_json until cleared
    await store.updateJournal("launch-queued-01", current => ({ ...current, error: "waiting" }));
    expect(await store.readQueuedInput("launch-queued-01")).toEqual(queuedInput);

    await store.clearQueuedInput("launch-queued-01");
    expect(await store.readQueuedInput("launch-queued-01")).toBeNull();

    // Case 2: queued input saved before run row exists -> stored in schema_meta and auto-promoted on upsert
    const preInput = sampleLaunchInput("launch-queued-02", ITEM_2);
    await store.saveQueuedInput(preInput);
    expect(await store.readQueuedInput("launch-queued-02")).toEqual(preInput);
    await store.upsert(sampleJournal({ launchId: "launch-queued-02", itemId: ITEM_2, stage: "queued", agentId: null }));
    const promoted = db
      .prepare("SELECT queued_input_json FROM execution_runs WHERE launch_id = ?")
      .get("launch-queued-02") as { queued_input_json: string | null } | undefined;
    expect(promoted?.queued_input_json).toBeTruthy();
    expect(await store.readQueuedInput("launch-queued-02")).toEqual(preInput);

    // deleteRecord removes both the execution_runs row and queued input
    await store.deleteRecord("launch-queued-02");
    expect(await store.read("launch-queued-02")).toBeNull();
    expect(await store.readQueuedInput("launch-queued-02")).toBeNull();
  });

  it("preserves archive state & migrated workspace across stale save(), migrateWorkspace(), and markArchivedByWorkspaceId()", async () => {
    await store.save(sampleJournal({ launchId: "launch-mig-001", workspaceId: "wks_old", spaceId: "wks_old", stage: "started" }));
    await store.save(sampleJournal({ launchId: "bind-0000000001", workspaceId: "wks_old", bound: true, stage: "started" }));

    const stale = (await store.read("launch-mig-001"))!;
    await store.markArchived("launch-mig-001", true);
    expect(await store.migrateWorkspace("wks_old", "wks_new")).toBe(1); // bound record is never migrated

    // Stale save preserves archivedAt & migrated workspaceId/spaceId
    await store.save({ ...stale, stage: "agent_ready" });
    const afterStale = await store.read("launch-mig-001");
    expect(afterStale).toMatchObject({
      workspaceId: "wks_new",
      spaceId: "wks_new",
      stage: "agent_ready",
      archivedAt: expect.any(String),
    });

    // Unarchive by workspaceId touches only non-bound runs
    expect(await store.markArchivedByWorkspaceId("wks_new", false)).toBe(1);
    expect((await store.read("launch-mig-001"))?.archivedAt).toBeNull();

    // Bound run stayed on wks_old and untouched
    expect((await store.read("bind-0000000001"))?.workspaceId).toBe("wks_old");

    const db = openUnifiedDb(root);
    expect(listDomainEvents(db, { aggregateType: "execution_run" }).length).toBeGreaterThanOrEqual(3);
  });

  it("eliminates synthetic link-* records from ledgers & ownership while exposing clean linkedWorkspaceIds/linkedTaskIds", async () => {
    const links = new LinkStore({ file: path.join(root, "links.json") });
    const spaceStore = new SpaceStore(root);
    const spaces = new SpacesService(spaceStore);

    // Pure space_task links (no execution_runs for ITEM_2)
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_ext", toType: "task", toId: ITEM_1 });
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_ext", toType: "task", toId: ITEM_2 });

    // One real launch for ITEM_1
    await store.upsert(sampleJournal({ launchId: "launch-real-01", itemId: ITEM_1, workspaceId: "wks_managed", agentId: "ag_1" }));
    await links.link({ relation: "space_task", fromType: "space", fromId: "wks_managed", toType: "task", toId: ITEM_1 });

    const unified = await store.buildUnifiedLedger(links, r => r.stage);
    expect(unified.records.map(r => r.launchId)).toEqual(["launch-real-01"]);
    expect(unified.records.some(r => r.launchId.startsWith("link-"))).toBe(false);
    expect(unified.linkedWorkspaceIdsByItem).toEqual({
      [ITEM_1]: ["wks_ext", "wks_managed"],
      [ITEM_2]: ["wks_ext"],
    });

    const item1Ledger = await store.buildItemLedger(ITEM_1, links, r => r.stage);
    expect(item1Ledger.records.map(r => r.launchId)).toEqual(["launch-real-01"]);
    expect(item1Ledger.linkedWorkspaceIds).toEqual(["wks_ext", "wks_managed"]);

    const item2Ledger = await store.buildItemLedger(ITEM_2, links, r => r.stage);
    expect(item2Ledger.records).toEqual([]);
    expect(item2Ledger.linkedWorkspaceIds).toEqual(["wks_ext"]);

    // Ownership on external space linked purely via space_task: NO fake link-* records, yet archive safety is preserved!
    const extOwnership = await store.inspectWorkspaceOwnership("wks_ext", links, spaces, r => r.stage);
    expect(extOwnership.records).toEqual([]);
    expect(extOwnership.isPluginManaged).toBe(false);
    expect(extOwnership.hasManagedJournal).toBe(false);
    expect(extOwnership.hasBoundRecord).toBe(true);
    expect(extOwnership.linkedTaskIds.sort()).toEqual([ITEM_1, ITEM_2].sort());

    // Ownership on managed space with real execution_run: isPluginManaged=true, hasBoundRecord=false
    const managedOwnership = await store.inspectWorkspaceOwnership("wks_managed", links, spaces, r => r.stage);
    expect(managedOwnership.records.map(r => r.launchId)).toEqual(["launch-real-01"]);
    expect(managedOwnership.isPluginManaged).toBe(true);
    expect(managedOwnership.hasManagedJournal).toBe(true);
    expect(managedOwnership.hasBoundRecord).toBe(false);
    expect(managedOwnership.linkedTaskIds).toEqual([ITEM_1]);

    // loadNotesForWorkspace still merges execution_runs + LinkStore(space_task) cleanly
    const mockItem = (id: string, title: string, updatedAt: string): BoardItem => ({
      id,
      projectId: "prj_1",
      revision: 1,
      kind: "task",
      title,
      body: "",
      status: "doing",
      priority: "normal",
      pinned: false,
      createdAt: updatedAt,
      updatedAt,
      deletedAt: null,
      parentId: null,
    });
    const fakeBoards = {
      getItemsByIds: async (ids: string[]) => {
        const map = new Map<string, { projectId: string; item: BoardItem }>();
        if (ids.includes(ITEM_1)) map.set(ITEM_1, { projectId: "prj_1", item: mockItem(ITEM_1, "Task 1", "2026-12-29T10:00:00.000Z") });
        if (ids.includes(ITEM_2)) map.set(ITEM_2, { projectId: "prj_1", item: mockItem(ITEM_2, "Task 2", "2026-12-29T11:00:00.000Z") });
        return map;
      },
    } as unknown as BoardStore;
    const notes = await store.loadNotesForWorkspace("wks_ext", fakeBoards, links);
    expect(notes.map(n => n.itemId)).toEqual([ITEM_2, ITEM_1]);
  });
});
