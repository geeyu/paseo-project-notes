import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addManualArtboard,
  forkDesignVersion,
  getDesign,
  saveDesignVersion,
  setPrimaryDesignVersion,
  switchDesignVersion,
} from "../shared/canvas/rpc";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { AdminService } from "../server/admin-service";
import { computeDesignDiffForDir } from "../server/canvas/baseline-diff";
import { registerHandlers } from "../server/canvas/handlers";
import { approveDesign, readWorkflowFromDir } from "../server/canvas/workflow-store";
import {
  captureRevisionSnapshot,
  copyDesignTree,
  createBlankDesignInLibrary,
  designLibraryRoot,
  fingerprintDesignDir,
  forkVersionNode,
  readDesignMeta,
  resolveVersionSnapshotDir,
  restoreDesignSnapshot,
  saveVersionNode,
  setPrimaryVersionNode,
  snapshotDesign,
  switchVersionNode,
} from "../server/design-library";
import { runDataDoctor } from "../server/doctor";
import { buildDesignLibraryView } from "../server/design-library-view";
import { LaunchService } from "../server/launch";
import { LinkStore } from "../server/links";
import { resolveEffectiveDesignArchived } from "../server/projections/design-catalog-projection";
import { DesignWorkflowService } from "../server/services/design-workflow-service";
import { WorkspaceStateBus } from "../server/state-bus";
import { BoardStore, pluginDataRoot } from "../server/store";
import { TaxonomyStore } from "../server/taxonomy";
import { closeUnifiedDb } from "../server/unified-db";

const dirs: string[] = [];

async function makeIsolatedEnv(prefix = "pn-b2-"): Promise<{
  home: string;
  dataRoot: string;
  env: Record<string, string>;
}> {
  const home = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(home);
  const env = { ...process.env, PASEO_HOME: home } as Record<string, string>;
  const dataRoot = pluginDataRoot(env);
  await mkdir(dataRoot, { recursive: true });
  return { home, dataRoot, env };
}

afterEach(async () => {
  closeUnifiedDb();
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("B2 Slice: Independent Designs, Version Fork Tree, Zero-AI Creation & Atomic Linking", () => {
  it("AC-G1: never implicitly archives designs when linked tasks are done or deleted; only explicit archived=true archives", () => {
    const doneTask = { kind: "task" as const, status: "done" as const, deletedAt: null };
    const deletedTask = { kind: "task" as const, status: "todo" as const, deletedAt: "2026-12-30T00:00:00.000Z" };
    expect(resolveEffectiveDesignArchived(undefined, [doneTask])).toBe(false);
    expect(resolveEffectiveDesignArchived(undefined, [deletedTask])).toBe(false);
    expect(resolveEffectiveDesignArchived(false, [doneTask, deletedTask])).toBe(false);
    expect(resolveEffectiveDesignArchived(true, [])).toBe(true);
    expect(resolveEffectiveDesignArchived(true, [doneTask])).toBe(true);
  });

  it("AC-G2: DesignLibraryView & AdminService inherit poolId from space_project via poolIdByWs, and design_create auto-links Space active tasks (doing first) & project", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-b2-g2-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const admin = new AdminService({ env, boards, taxonomy, links });

      const createdPool = (await admin.mutateProject({
        action: "create",
        name: "Checkout Platform",
        color: "blue",
        repoIds: [],
      })) as { project?: { id: string } };
      const poolId = createdPool.project!.id;

      const doneTask = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "b2-t-done",
        operation: { type: "create", fields: { kind: "task", title: "Done Task", body: "", status: "done", priority: "normal", pinned: false, poolId } },
      });
      const todoTask = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "b2-t-todo",
        operation: { type: "create", fields: { kind: "task", title: "Todo Task", body: "", status: "todo", priority: "normal", pinned: false, poolId } },
      });
      const doingTask = await boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: "b2-t-doing",
        operation: { type: "create", fields: { kind: "task", title: "Doing Task", body: "", status: "doing", priority: "normal", pinned: false, poolId } },
      });

      const wsId = "wks_checkout_1";
      await links.setSpaceProject(wsId, poolId);
      await links.link({ relation: "space_task", fromType: "space", fromId: wsId, toType: "task", toId: doneTask.itemId });
      await links.link({ relation: "space_task", fromType: "space", fromId: wsId, toType: "task", toId: todoTask.itemId });
      await links.link({ relation: "space_task", fromType: "space", fromId: wsId, toType: "task", toId: doingTask.itemId });

      // 1) Omitting taskIds and projectId auto-links active doing task & inherits space_project!
      const autoLinked = await admin.createDesign(
        { slug: "checkout-v1", title: "Checkout V1", artboards: [{ id: "main", title: "Main" }] },
        { workspaceId: wsId },
      );
      expect(autoLinked.links.taskIds).toEqual([doingTask.itemId]);
      expect(autoLinked.links.projectId).toBe(poolId);

      // 2) Explicit taskIds: [] stays standalone without task binding, while still inheriting poolId via space_project!
      const standalone = await admin.createDesign(
        { slug: "checkout-sketch", title: "Standalone Sketch", taskIds: [], projectId: "unassigned", artboards: [{ id: "s1", title: "Sketch" }] },
        { workspaceId: wsId },
      );
      expect(standalone.links.taskIds).toEqual([]);
      expect(standalone.links.projectId).toBeNull();

      // Now test poolIdByWs fallback when a design has only a design_space edge (no design_project and no entryMeta.poolId).
      const rawKey = "dsn-spacefb1";
      const rawDir = path.join(designLibraryRoot(env), rawKey, "fallback-ui");
      await mkdir(rawDir, { recursive: true });
      await writeFile(path.join(rawDir, "design.json"), JSON.stringify({ version: 1, title: "Fallback UI", kind: "prototype", artboards: [{ id: "a", title: "A", file: "a.html", width: 1440 }] }), "utf8");
      await writeFile(path.join(rawDir, "a.html"), "<!doctype html><h1>A</h1>", "utf8");
      await links.bindDesignToSpace(`${rawKey}/fallback-ui`, wsId);

      const uiView = await buildDesignLibraryView({
        readBoards: () => boards.readAll(),
        readLaunchRecords: async () => ({ records: [] }),
        readPools: async () => (await taxonomy.read()).pools,
        links,
      });
      const uiEntry = uiView.designs.find(d => d.slug === "fallback-ui");
      expect(uiEntry?.poolId).toBe(poolId);
      expect(uiEntry?.poolName).toBe("Checkout Platform");

      const agentDesigns = await admin.query({ entity: "designs", limit: 20 });
      const agentEntry = (agentDesigns.items as Array<{ slug: string; projectId: string | null }>).find(d => d.slug === "fallback-ui");
      expect(agentEntry?.projectId).toBe(poolId);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("AC-G3: supports immutable version tree (save, fork, auto-protect switch, setPrimary, arbitrary diff, never pruned by 20 revisions, approve sync)", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-b2-g3-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const created = await createBlankDesignInLibrary(
        { title: "Billing Flow", archetype: "ui", description: "Initial billing flow" },
        { env, links },
      );
      const dir = created.directory;
      expect(created.versionId).toBe("v1");
      expect((await stat(path.join(dir, "versions", "v1", "board-1.html"))).isFile()).toBe(true);

      // Edit working file and save v2 on main.
      const boardFile = path.join(dir, "board-1.html");
      const v1Html = await readFile(boardFile, "utf8");
      const v2Html = v1Html.replace("Initial billing flow", "V2 updated copy");
      await writeFile(boardFile, v2Html, "utf8");

      const v2 = await saveVersionNode(dir, { note: "Linear v2", env });
      expect(v2.versionNode.id).toBe("v2");
      expect(v2.versionNode.parentId).toBe("v1");
      expect(v2.versionNode.branch).toBe("main");
      expect(v2.workflow.currentVersionId).toBe("v2");

      // Make an unsaved edit on v2, then fork from v1 onto branch "compact":
      // Must auto-save protection node (v3) on main first, then create compact forked from v1 and check it out!
      const dirtyHtml = v2Html.replace("V2 updated copy", "Unsaved work on v2");
      await writeFile(boardFile, dirtyHtml, "utf8");

      const forked = await forkVersionNode(dir, {
        fromVersionId: "v1",
        branch: "compact",
        label: "v2-紧凑方案B",
        note: "Explore compact layout",
        env,
      });
      expect(forked.autoSavedVersion?.id).toBe("v3");
      expect(forked.versionNode.id).toBe("compact");
      expect(forked.versionNode.parentId).toBe("v1");
      expect(forked.versionNode.branch).toBe("compact");
      expect(forked.workflow.currentVersionId).toBe("compact");
      // Working dir should now match v1 content!
      expect(await readFile(boardFile, "utf8")).toBe(v1Html);

      // Modify on compact branch and save -> should increment to compact-2!
      const compact2Html = v1Html.replace("Initial billing flow", "Compact layout edition");
      await writeFile(boardFile, compact2Html, "utf8");
      const compact2 = await saveVersionNode(dir, { env });
      expect(compact2.versionNode.id).toBe("compact-2");
      expect(compact2.versionNode.parentId).toBe("compact");
      expect(compact2.versionNode.branch).toBe("compact");

      // Add a comment file to verify switchVersionNode preserves comments.json and versions/!
      await writeFile(path.join(dir, "comments.json"), JSON.stringify({ version: 1, nextNumber: 2, comments: [] }), "utf8");

      // Make another unsaved edit on compact-2 and switch to v2 -> auto-saves compact-3, restores v2!
      await writeFile(boardFile, compact2Html.replace("Compact layout edition", "Unsaved compact tweak"), "utf8");
      const switched = await switchVersionNode(dir, "v2", { env });
      expect(switched.autoSavedVersion?.id).toBe("compact-3");
      expect(switched.activeVersion.id).toBe("v2");
      expect(switched.workflow.currentVersionId).toBe("v2");
      expect(await readFile(boardFile, "utf8")).toBe(v2Html);
      expect((await stat(path.join(dir, "comments.json"))).isFile()).toBe(true);

      // Set primary version to compact-2.
      const primary = await setPrimaryVersionNode(dir, "compact-2", { env });
      expect(primary.primaryVersionId).toBe("compact-2");
      expect(primary.workflow.primaryVersionId).toBe("compact-2");

      // Arbitrary two-node diff: v1 vs compact-2!
      const diff = await computeDesignDiffForDir(dir, {
        activeBaseline: null,
        availableBaselines: [],
        availableRevisions: [],
        diffFrom: "v1",
        diffTo: "compact-2",
      });
      expect(diff.available).toBe(true);
      if (diff.available) {
        expect(diff.unchanged).toBe(false);
        expect(diff.modifiedFiles.some(f => f.file === "board-1.html")).toBe(true);
      }

      // Copy & fingerprint must NEVER copy versions/ recursively.
      const copyTarget = path.join(home, "copied-design");
      const copied = await copyDesignTree(dir, copyTarget);
      expect(copied.files.some(f => f.startsWith("versions/"))).toBe(false);
      const fp = await fingerprintDesignDir(dir);
      expect(fp.files.some(f => f.startsWith("versions/"))).toBe(false);

      // 25 revision captures (pruned to 20) MUST NOT prune versions/.
      for (let i = 0; i < 22; i += 1) {
        await captureRevisionSnapshot(dir, { trigger: "manual", maxKeep: 5, now: 1_700_000_000_000 + i * 1000 }, env);
      }
      expect(await resolveVersionSnapshotDir(dir, "v1")).toBeTruthy();
      expect(await resolveVersionSnapshotDir(dir, "compact-2")).toBeTruthy();

      // approveDesign syncs an approved version node into workflow.versions[] and updates currentVersionId / primaryVersionId.
      const approved = await approveDesign(
        `pn:key:${created.key}`,
        created.slug,
        { requestId: "req-approve-sync-1", note: "Lock v1.0" },
        "2026-12-30T10:00:00.000Z",
        async () => ({ commit: "1234567890ab" }),
        created.key,
        env,
      );
      const lastVer = approved.workflow.versions?.at(-1);
      expect(lastVer?.approved).toBe(true);
      expect(approved.workflow.currentVersionId).toBe(lastVer?.id);
      expect(approved.workflow.primaryVersionId).toBe(lastVer?.id);
      expect(await resolveVersionSnapshotDir(dir, lastVer!.id)).toBeTruthy();
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("AC-H1 & Canvas RPCs: zero-AI blank creation, manual addManualArtboard (non-overlapping x/y), version RPCs & getDesign(versionId)", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-b2-h1-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const created = await createBlankDesignInLibrary(
        {
          title: "Manual Whiteboard",
          archetype: "diagram",
          poolId: "pool:arch",
          taskIds: ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"],
        },
        { env, links },
      );

      // Verify single-tx SQLite persistence of entity_links & design_records.
      const idx = await links.snapshotIndex();
      const ref = `${created.key}/${created.slug}`;
      expect(idx.projectByDesign.get(ref)).toBe("pool:arch");
      expect((idx.tasksByDesign.get(ref) ?? []).map(t => t.taskId).sort()).toEqual([
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ]);
      const metas = await readDesignMeta(env);
      expect(metas[ref]?.poolId).toBe("pool:arch");
      expect(metas[ref]?.archived).toBe(false);

      // Register canvas RPC handlers and exercise addManualArtboard + version RPCs + getDesign(versionId).
      const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
      const server = {
        handle: (contract: { name: string }, fn: (input: unknown, ctx: unknown) => Promise<unknown>) => {
          handlers.set(contract.name, fn);
        },
      };
      registerHandlers(server as never, () => 1_700_000_000_000, { links, env });
      const wsId = `pn:key:${created.key}`;

      const added = (await handlers.get(addManualArtboard.name)!(
        { workspaceId: wsId, slug: created.slug, title: "Secondary Flow", description: "Step 2 details" },
        { paseo: {} },
      )) as { artboard: { id: string; file: string; x?: number; y?: number; width: number }; version: string };
      expect(added.artboard.id).toBe("secondary-flow");
      expect(added.artboard.x).toBe(1280); // 0 + 1200 + 80 gap -> non-overlapping
      expect(added.artboard.y).toBe(0);

      const savedV2 = (await handlers.get(saveDesignVersion.name)!(
        { workspaceId: wsId, slug: created.slug, label: "v2-two-boards" },
        { paseo: {} },
      )) as { versionNode: { id: string } };
      expect(savedV2.versionNode.id).toBe("v2");

      // Reading v1 via getDesign({ versionId: "v1" }) shows only 1 artboard, while live shows 2!
      const v1View = (await handlers.get(getDesign.name)!(
        { workspaceId: wsId, slug: created.slug, versionId: "v1" },
        { paseo: {} },
      )) as { artboards: unknown[] };
      expect(v1View.artboards).toHaveLength(1);

      const liveView = (await handlers.get(getDesign.name)!(
        { workspaceId: wsId, slug: created.slug },
        { paseo: {} },
      )) as { artboards: unknown[] };
      expect(liveView.artboards).toHaveLength(2);

      // Fork, switch, setPrimary via RPC handlers
      const forkedRpc = (await handlers.get(forkDesignVersion.name)!(
        { workspaceId: wsId, slug: created.slug, fromVersionId: "v1", branch: "alt-b" },
        { paseo: {} },
      )) as { versionNode: { id: string; branch: string } };
      expect(forkedRpc.versionNode.branch).toBe("alt-b");

      const switchedRpc = (await handlers.get(switchDesignVersion.name)!(
        { workspaceId: wsId, slug: created.slug, versionId: "v2" },
        { paseo: {} },
      )) as { activeVersion: { id: string } };
      expect(switchedRpc.activeVersion.id).toBe("v2");

      const primaryRpc = (await handlers.get(setPrimaryDesignVersion.name)!(
        { workspaceId: wsId, slug: created.slug, versionId: "v2" },
        { paseo: {} },
      )) as { primaryVersionId: string };
      expect(primaryRpc.primaryVersionId).toBe("v2");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("AC-D2 & AC-G4: updateMeta atomically updates links + design_records, approves without VALIDATION_ERROR, and allows switching back to drafting/in_review", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-b2-g4-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const stateBus = new WorkspaceStateBus();
      const workflowService = new DesignWorkflowService({ links, stateBus, rootDir: dataRoot, env });

      const created = await createBlankDesignInLibrary(
        { title: "Status Menu Test", archetype: "ui" },
        { env, links },
      );

      // Directly selecting `approved` on a fresh drafting design with no baseline MUST succeed without throwing!
      const approvedMeta = await workflowService.updateMeta({
        key: created.key,
        slug: created.slug,
        lifecycleState: "approved",
        poolId: "pool:prod",
        taskIds: ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"],
      });
      expect(approvedMeta.lifecycleState).toBe("approved");
      expect(approvedMeta.poolId).toBe("pool:prod");

      const wfAfterApprove = await readWorkflowFromDir(created.directory);
      expect(wfAfterApprove.state).toBe("approved");
      expect(wfAfterApprove.activeBaseline).toBeTruthy();
      expect(wfAfterApprove.versions?.some(v => v.approved)).toBe(true);

      const idx = await links.snapshotIndex();
      const ref = `${created.key}/${created.slug}`;
      expect(idx.projectByDesign.get(ref)).toBe("pool:prod");
      expect((idx.tasksByDesign.get(ref) ?? []).map(t => t.taskId).sort()).toEqual([
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      ]);

      // Switching back from approved -> drafting and approved -> in_review both work cleanly!
      const backToDraft = await workflowService.updateMeta({
        key: created.key,
        slug: created.slug,
        lifecycleState: "drafting",
      });
      expect(backToDraft.lifecycleState).toBe("drafting");

      const toReview = await workflowService.updateMeta({
        key: created.key,
        slug: created.slug,
        lifecycleState: "in_review",
      });
      expect(toReview.lifecycleState).toBe("in_review");
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("AC-G2 & AC-G3: design_mutate supports version tree ops (save/fork/switch/set_primary) and startStandaloneDesign passes poolId & noteId in prompt", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-b2-agent-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const boards = new BoardStore(path.join(dataRoot, "boards"));
      const taxonomy = new TaxonomyStore(dataRoot);
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const admin = new AdminService({ env, boards, taxonomy, links });

      const d = await admin.createDesign({
        slug: "agent-tree",
        title: "Agent Version Tree",
        artboards: [{ id: "a1", title: "Screen 1" }],
      });
      const v1 = await admin.mutateDesign({ op: "save_version", designId: d.designId, label: "v1-init" }) as {
        versionNode: { id: string; approved: boolean };
      };
      expect(v1.versionNode.id).toBe("v1");
      expect(v1.versionNode.approved).toBe(false);

      const forked = await admin.mutateDesign({ op: "fork_version", designId: d.designId, branch: "exp-a" }) as {
        versionNode: { id: string; branch: string };
      };
      expect(forked.versionNode.branch).toBe("exp-a");

      const primary = await admin.mutateDesign({ op: "set_primary_version", designId: d.designId, versionId: forked.versionNode.id }) as {
        primaryVersionId: string;
      };
      expect(primary.primaryVersionId).toBe(forked.versionNode.id);

      const switched = await admin.mutateDesign({ op: "switch_version", designId: d.designId, versionId: "v1" }) as {
        activeVersion: { id: string };
      };
      expect(switched.activeVersion.id).toBe("v1");

      // Verify startStandaloneDesign propagates poolId and noteId into AI prompt.
      const createAgentMock = vi.fn().mockResolvedValue({ id: "agt_design_1" });
      const setMetaMock = vi.fn().mockResolvedValue(undefined);
      const fakeWorkspace = {
        id: "wks_standalone_1",
        directory: path.join(home, "scratch-ws"),
        current: () => ({ workspaceDirectory: path.join(home, "scratch-ws") }),
        setMetadata: setMetaMock,
        agents: { create: createAgentMock },
      };
      const fakePaseo = {
        projects: { list: vi.fn().mockResolvedValue({ projects: [] }) },
        workspaces: { create: vi.fn().mockResolvedValue(fakeWorkspace) },
        providers: {
          snapshot: vi.fn().mockResolvedValue({
            entries: [
              {
                provider: "anthropic",
                label: "Anthropic",
                status: "ready",
                enabled: true,
                models: [{ id: "claude-sonnet", label: "Claude", isDefault: true }],
              },
            ],
          }),
          waitForReady: vi.fn(),
        },
        agents: { presets: vi.fn().mockResolvedValue({ presets: [] }) },
        config: { get: vi.fn().mockResolvedValue({}) },
      };
      const launches = new LaunchService(boards, undefined, path.join(dataRoot, "launches"), { links, taxonomy });
      try {
        await launches.startStandaloneDesign(
          {
            launchId: "launch-standalone-pool-1",
            brief: "画一个支付失败重试弹窗",
            poolId: "pool:pay-core",
            noteId: "33333333-3333-4333-8333-333333333333",
            repoMode: "none",
          },
          fakePaseo as never,
        );
        expect(createAgentMock).toHaveBeenCalledTimes(1);
        const promptArg = createAgentMock.mock.calls[0]![0].prompt as string;
        expect(promptArg).toContain("pool:pay-core");
        expect(promptArg).toContain("33333333-3333-4333-8333-333333333333");
      } finally {
        await launches.stop();
      }
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });

  it("P0-1 & P0-3 & P1-4 regression: blocks path traversal in updateMeta, protects unsaved edits under stale currentVersionId, guards reserved branch names across restore, and fails doctor on drift", async () => {
    const { home, dataRoot, env } = await makeIsolatedEnv("pn-b2-p0-");
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = home;
    try {
      const links = new LinkStore({ file: path.join(dataRoot, "links.json"), env });
      const workflowService = new DesignWorkflowService({ links, env, rootDir: dataRoot });

      // P0-1: path traversal in updateMeta must be rejected even on lifecycleState="approved"
      await expect(
        workflowService.updateMeta({ key: "../outside", slug: "evil", lifecycleState: "approved" }),
      ).rejects.toThrow();
      await expect(
        workflowService.updateMeta({ key: "dsn-safe1", slug: "../../etc", lifecycleState: "approved" }),
      ).rejects.toThrow();

      // P0-3A: stale currentVersionId must still auto-save unsaved edits before switching
      const created = await createBlankDesignInLibrary({ title: "Safety Test", archetype: "ui" }, { env, links });
      const dir = created.directory;
      const boardFile = path.join(dir, "board-1.html");
      const v1Html = await readFile(boardFile, "utf8");
      const wfPath = path.join(dir, "workflow.json");
      const rawWf = JSON.parse(await readFile(wfPath, "utf8"));
      rawWf.currentVersionId = "stale-missing-id";
      await writeFile(wfPath, JSON.stringify(rawWf, null, 2), "utf8");
      await writeFile(boardFile, v1Html.replace("Safety Test", "Unsaved Dirty Work"), "utf8");

      const switched = await switchVersionNode(dir, "v1", { env });
      expect(switched.autoSavedVersion).not.toBeNull();
      expect(await readFile(boardFile, "utf8")).toBe(v1Html);
      const savedDir = await resolveVersionSnapshotDir(dir, switched.autoSavedVersion!.snapshotRef);
      expect(savedDir).toBeTruthy();
      expect(await readFile(path.join(savedDir!, "board-1.html"), "utf8")).toContain("Unsaved Dirty Work");

      // P0-3B: reserved branch name ("versions") is sanitized to branch-versions AND preserved across restoreDesignSnapshot
      const reservedFork = await forkVersionNode(dir, { fromVersionId: "v1", branch: "versions", env });
      expect(reservedFork.versionNode.branch).toBe("branch-versions");
      expect(reservedFork.versionNode.id).toBe("branch-versions");
      await snapshotDesign({ key: created.key, slug: created.slug, sourceDir: dir, title: "Safety Test", version: "v1.0" }, { env });
      await restoreDesignSnapshot({ key: created.key, slug: created.slug, version: "v1.0", targetDir: dir }, { env });
      expect(await resolveVersionSnapshotDir(dir, reservedFork.versionNode.snapshotRef)).toBeTruthy();

      // P1-4: doctor detects unindexed disk folder as fail
      const orphanDir = path.join(designLibraryRoot(env), "dsn-orphan1", "unindexed-ui");
      await mkdir(orphanDir, { recursive: true });
      await writeFile(path.join(orphanDir, "design.json"), JSON.stringify({ version: 1, title: "Orphan", kind: "prototype", artboards: [] }), "utf8");
      const doctorAfterOrphan = runDataDoctor(env);
      const driftCheck = doctorAfterOrphan.checks.find(c => c.id === "design-disk-consistency");
      expect(driftCheck?.status).toBe("fail");
      expect(doctorAfterOrphan.passed).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
    }
  });
});
